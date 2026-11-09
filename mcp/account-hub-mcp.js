#!/usr/bin/env node
'use strict';
/**
 * account-hub MCP server（stdio 传输，零依赖）
 *
 * 协议层自己实现：stdin 按 \n 分帧，每行一条 JSON-RPC 2.0 消息；
 * stdout **只**输出协议消息，任何日志一律走 stderr —— 否则 WorkBuddy 解析器会当场崩。
 *
 * 支持的方法：
 *   initialize / notifications/initialized / ping / tools/list / tools/call
 * 未知 method → -32601；解析失败的行 → 忽略并写 stderr（绝不 crash）。
 */
const { TOOLS, ToolError } = require('./lib/tools');
const { ApiError, log, BASE_URL, HOST_LABEL } = require('./lib/http-client');

const SERVER_INFO = { name: 'account-hub', version: '1.0.0' };
// 自己真正支持的协议版本（新 → 旧）。客户端要的版本在这个白名单里才回显，
// 否则一律回到最新版 —— 按 MCP 规范，server 不能把客户端随口给的版本当自己的版本回回去。
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-30', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const INSTRUCTIONS =
  'account-hub 本地账号管理平台的工具集（服务地址 ' + BASE_URL + '）。' +
  '涉及账号/作品/分发/任务时优先调用 ah_* 工具，不要凭空编造账号 id 或平台 id。' +
  '真发前必须先跑 ah_distribute_preview；ah_distribute_run 需要用户明确同意，默认 mode=fill。';

// stdout 是协议通道：把任何误用 console.log 的输出重定向到 stderr，防止污染帧
console.log = (...args) => process.stderr.write(args.map(String).join(' ') + '\n');
console.info = console.log;
console.warn = console.log;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: '2.0', id: id === undefined ? null : id, error });
}

function initializeResult(params) {
  const p = params && typeof params === 'object' ? params : {};
  const requested = typeof p.protocolVersion === 'string' ? p.protocolVersion.trim() : '';
  return {
    // 白名单命中才回显客户端版本；未知/缺失/乱填（如 "1.0"）一律回自己支持的最新版
    protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: SERVER_INFO,
    instructions: INSTRUCTIONS,
  };
}

/** 业务失败一律走 result.isError，让模型能读到原因；只有协议层问题才用 JSON-RPC error */
function describeError(error) {
  const e = error || {};
  const code = typeof e.code === 'string' ? e.code : '';
  const prefix = code ? '[' + code + (e.status ? ' HTTP ' + e.status : '') + '] ' : (e.status ? '[HTTP ' + e.status + '] ' : '');
  let text = prefix + String(e.message || e);
  if (e.detail) {
    try { text += '\n详情：' + JSON.stringify(e.detail); } catch (_) { /* 忽略不可序列化细节 */ }
  }
  return text;
}

async function callTool(params) {
  const p = params && typeof params === 'object' ? params : {};
  const name = typeof p.name === 'string' ? p.name : '';
  const args = p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments) ? p.arguments : {};
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return {
      content: [{ type: 'text', text: '未知工具：' + (name || '(空)') + '。可用工具：' + TOOLS.map((t) => t.name).join(', ') }],
      isError: true,
    };
  }
  try {
    const result = await tool.handler(args);
    const text = typeof result === 'string' ? result : JSON.stringify(result);
    return { content: [{ type: 'text', text }] };
  } catch (error) {
    if (!(error instanceof ToolError) && !(error instanceof ApiError)) {
      log('工具 ' + name + ' 抛出未预期异常：' + (error && error.stack ? error.stack : error));
    }
    return { content: [{ type: 'text', text: describeError(error) }], isError: true };
  }
}

async function dispatch(message) {
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = message.id;
  const method = typeof message.method === 'string' ? message.method : '';

  // 通知（无 id）不回任何东西
  if (!hasId) {
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method && !method.startsWith('notifications/')) log('收到无 id 的请求，按通知忽略：' + method);
    return;
  }

  switch (method) {
    case 'initialize':
      reply(id, initializeResult(message.params));
      return;
    case 'ping':
      reply(id, {});
      return;
    case 'tools/list':
      reply(id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
      return;
    case 'tools/call':
      reply(id, await callTool(message.params));
      return;
    default:
      replyError(id, -32601, 'Method not found: ' + (method || '(missing method)'));
  }
}

/** 一行的处理入口：任何异常都在这里吃掉，绝不因单行坏数据退出进程 */
async function handleLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch (error) {
    log('无法解析的 JSON 行，已忽略：' + line.slice(0, 200));
    return;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    log('不是合法的 JSON-RPC 消息（非对象），已忽略：' + line.slice(0, 200));
    return;
  }
  try {
    await dispatch(message);
  } catch (error) {
    log('处理消息失败：' + (error && error.stack ? error.stack : error));
    if (Object.prototype.hasOwnProperty.call(message, 'id')) {
      replyError(message.id, -32603, 'Internal error: ' + (error && error.message ? error.message : String(error)));
    }
  }
}

function start() {
  let buffer = '';
  process.stdin.setEncoding('utf8');

  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      track(handleLine(line));
    }
  });

  process.stdin.on('end', () => {
    // 收尾：最后一行可能没有换行符
    const rest = buffer;
    buffer = '';
    if (rest.trim()) track(handleLine(rest));
    waitDrained().then(() => gracefulExit(0));
  });

  process.stdin.on('error', (error) => {
    log('stdin 读取失败：' + (error && error.message));
    gracefulExit(0);
  });
}

/* ---------------- 未完成请求计数：stdin 关了最多再等 5s 让在飞响应落地，然后退出 ----------------
 * 不等到全部请求跑完的原因：分发类请求最长可以跑到 600s（LONG_TIMEOUT_MS），
 * 真等下去上游早就断了管道，进程会变成僵尸。5s 足够把已经算完的响应写完。
 */

let inflight = 0;
const drainWaiters = [];

function track(promise) {
  inflight += 1;
  Promise.resolve(promise)
    .catch((error) => log('处理消息失败：' + (error && error.message)))
    .finally(() => {
      inflight -= 1;
      if (inflight === 0) {
        while (drainWaiters.length) drainWaiters.shift()();
      }
    });
}

function waitDrained(maxMs) {
  if (inflight === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    drainWaiters.push(finish);
    const timer = setTimeout(finish, maxMs || 5000);
    if (timer.unref) timer.unref();
  });
}

let exiting = false;
function gracefulExit(code) {
  if (exiting) return;
  exiting = true;
  // 给已排队的 stdout 写入一点时间落地，再退出
  const timer = setTimeout(() => process.exit(code), 120);
  if (timer.unref) timer.unref();
  process.exitCode = code;
  try {
    process.stdout.write('', () => process.exit(code));
  } catch (_) { process.exit(code); }
}

process.on('SIGTERM', () => gracefulExit(0));
process.on('SIGINT', () => gracefulExit(0));
// 上游管道被关掉时不要炸栈
process.stdout.on('error', () => process.exit(0));
process.on('uncaughtException', (error) => {
  log('未捕获异常（已忽略并继续）：' + (error && error.stack ? error.stack : error));
});
process.on('unhandledRejection', (error) => {
  log('未处理的 Promise 拒绝（已忽略并继续）：' + (error && error.stack ? error.stack : error));
});

log('server 启动：' + SERVER_INFO.name + ' v' + SERVER_INFO.version + ' → ' + HOST_LABEL + '（工具 ' + TOOLS.length + ' 个）');
start();
