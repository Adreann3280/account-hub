#!/usr/bin/env node
'use strict';
/**
 * AI 发布监控「本机 Agent」CLI
 * ============================================================================
 * 面板把异常发布任务写成工单入队（provider=agent），本机 Agent 用这个 CLI 领单、
 * 读上下文、回写诊断报告。零依赖、纯 Node，所有输出都是 JSON，失败非 0 退出码。
 *
 * 用法（默认连 http://127.0.0.1:5178）：
 *   node scripts/ai-monitor-agent.js status
 *   node scripts/ai-monitor-agent.js inbox [--status pending] [--cursor 0] [--wait 25]
 *   node scripts/ai-monitor-agent.js context --id req_xxx
 *   node scripts/ai-monitor-agent.js claim --ids req_a,req_b
 *   node scripts/ai-monitor-agent.js report --id req_xxx --file result.json
 *   node scripts/ai-monitor-agent.js report --id req_xxx --text "…" --verdict 已提交待审
 *   node scripts/ai-monitor-agent.js watch [--wait 25] [--idle-exit 1200] [--by workbuddy]
 *
 * 退出码：0 成功 / 1 调用失败 / 2 连不上服务 / 3 watch 空闲超时（无工单）
 * 详见 docs/ai-monitor-agent.md
 */

const fs = require('node:fs');
const { parseArgs } = require('node:util');

const HELP = `AI 发布监控 · 本机 Agent CLI（输出 JSON）

命令：
  status                                    面板状态（settings / 待处理工单 / 任务 / 报告）
  inbox [--status pending] [--cursor 0] [--wait 25]
                                            取工单；--wait 走长轮询（0..25 秒）
  context --id <requestId>                  取工单原文 + 任务/账号上下文（已脱敏）
  claim --ids req_a,req_b [--by workbuddy]  认领工单（同一 by 重复 claim 幂等）
  report --id <requestId> (--file <json|-> | --text "…")
         [--verdict …] [--cause …] [--next …] [--needs-check] [--force]
                                            回写诊断报告（工单置完成）
  watch [--wait 25] [--idle-exit 1200] [--by workbuddy]
                                            循环心跳 + 长轮询领单，拿到工单即输出并退出 0
                                            （多个 watcher 请用不同 --by，否则会互相抢同一单）

通用参数：
  --base <url>   服务地址（默认 env AH_BASE，否则 http://127.0.0.1:5178）
  --json         输出压成单行（便于管道/机器解析；默认是缩进 JSON）
  --help         显示本帮助

退出码：0 成功 · 1 调用失败 · 2 连不上服务 · 3 watch 空闲超时
`;

const CONNECTION_CODES = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'EPIPE', 'ECONNABORTED'];
const DEFAULT_BASE = process.env.AH_BASE || 'http://127.0.0.1:5178';
let asJson = false;

function numberOr(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isConnectionError(error) {
  const code = error?.cause?.code || error?.code || '';
  return CONNECTION_CODES.includes(code) || /fetch failed|socket hang up|other side closed/i.test(String(error?.message || ''));
}

/** 统一请求：连不上服务映射成退出码 2，业务错误用服务端中文文案。 */
async function call(base, pathname, { method = 'GET', body, timeoutMs = 40000 } = {}) {
  let response;
  try {
    response = await fetch(base + pathname, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (isConnectionError(error)) {
      const failure = Error('连不上 account-hub 服务（' + base + '）：' + (error.message || 'connect failed'));
      failure.exitCode = 2;
      throw failure;
    }
    throw error;
  }
  let data;
  try { data = await response.json(); }
  catch (_) {
    const failure = Error('服务返回的不是 JSON（HTTP ' + response.status + '），检查 --base 是否指向 account-hub');
    throw failure;
  }
  if (!response.ok || data.ok === false) throw Error(data.error || ('接口返回 HTTP ' + response.status));
  return data;
}

function emit(value, code) {
  const text = (asJson ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + '\n';
  process.stdout.write(text, () => process.exit(code));
}

function fail(error, fallbackCode = 1) {
  const message = error && error.message ? error.message : String(error);
  const text = JSON.stringify({ ok: false, error: message }) + '\n';
  process.stderr.write(text, () => process.exit(error?.exitCode || fallbackCode));
}

function reportBody(values) {
  const body = {};
  if (values.file) {
    const raw = values.file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(values.file, 'utf8');
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (error) { throw Error('--file 不是合法 JSON：' + error.message); }
    Object.assign(body, parsed);
  }
  for (const key of ['id', 'text', 'verdict', 'cause', 'next', 'source']) {
    if (values[key] !== undefined) body[key] = values[key];
  }
  if (values['needs-check'] !== undefined) body.needsCheck = values['needs-check'];
  if (values.force !== undefined) body.force = values.force;
  return body;
}

/** watch：心跳 + 长轮询；拿到工单就 claim + context 后输出并退出 0，空闲超时退出 3。 */
async function watch(base, values) {
  const wait = Math.min(25, Math.max(1, Math.round(numberOr(values.wait, 25))));
  const idleExit = Math.max(5, Math.round(numberOr(values['idle-exit'], 1200)));
  // 每个 watcher 用各自的 --by：claim 对「同一 by」是幂等的，两个 watcher 同名会重复领同一单并互相 409
  const by = String(values.by || 'workbuddy').trim().slice(0, 80) || 'workbuddy';
  let cursor = Math.max(0, Math.round(numberOr(values.cursor, 0)));
  const startedAt = Date.now();
  for (;;) {
    await call(base, '/api/ai-monitor/heartbeat', { method: 'POST', body: { by } });
    const inbox = await call(base, '/api/ai-monitor/inbox?status=pending&wait=' + wait + '&cursor=' + cursor,
      { timeoutMs: (wait + 20) * 1000 });
    cursor = Math.max(cursor, Math.round(numberOr(inbox.cursor, cursor)));   // 更新本地 cursor，避免重复输出同一批
    if (inbox.items && inbox.items.length) {
      const ids = inbox.items.map(row => row.id);
      const claimed = await call(base, '/api/ai-monitor/claim', { method: 'POST', body: { ids, by } });
      const items = [];
      for (const row of claimed.claimed || []) {
        const detail = await call(base, '/api/ai-monitor/context?id=' + encodeURIComponent(row.id));
        items.push({ request: detail.request, context: detail.context });
      }
      if (items.length) { emit({ ok: true, items }, 0); return; }
      continue;   // 全被别的 Agent 抢走了，继续等
    }
    if ((Date.now() - startedAt) / 1000 >= idleExit) { emit({ ok: true, idle: true, cursor }, 3); return; }
  }
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      base: { type: 'string' }, id: { type: 'string' }, ids: { type: 'string' },
      status: { type: 'string' }, cursor: { type: 'string' }, wait: { type: 'string' },
      'idle-exit': { type: 'string' }, text: { type: 'string' }, file: { type: 'string' },
      verdict: { type: 'string' }, cause: { type: 'string' }, next: { type: 'string' },
      'needs-check': { type: 'boolean' }, source: { type: 'string' }, force: { type: 'boolean' },
      by: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  asJson = values.json === true;
  if (values.help || !positionals.length) {
    process.stdout.write(HELP, () => process.exit(values.help ? 0 : 1));
    return;
  }
  const base = String(values.base || DEFAULT_BASE).replace(/\/+$/, '');
  const command = positionals[0];
  if (command === 'status') return emit(await call(base, '/api/ai-monitor/status'), 0);
  if (command === 'inbox') {
    const query = ['cursor=' + Math.max(0, Math.round(numberOr(values.cursor, 0)))];
    if (values.status) query.push('status=' + encodeURIComponent(values.status));
    const wait = Math.min(25, Math.max(0, Math.round(numberOr(values.wait, 0))));
    if (wait) query.push('wait=' + wait);
    return emit(await call(base, '/api/ai-monitor/inbox?' + query.join('&'), { timeoutMs: (wait + 20) * 1000 }), 0);
  }
  if (command === 'context') {
    if (!values.id) throw Error('用法：context --id <requestId>');
    return emit(await call(base, '/api/ai-monitor/context?id=' + encodeURIComponent(values.id)), 0);
  }
  if (command === 'claim') {
    const ids = String(values.ids || '').split(',').map(row => row.trim()).filter(Boolean);
    if (!ids.length) throw Error('用法：claim --ids req_a,req_b');
    return emit(await call(base, '/api/ai-monitor/claim', { method: 'POST',
      body: { ids, by: String(values.by || 'workbuddy') } }), 0);
  }
  if (command === 'report') {
    const body = reportBody(values);
    if (!body.id) throw Error('用法：report --id <requestId> (--file <json|-> | --text "…")');
    return emit(await call(base, '/api/ai-monitor/report', { method: 'POST', body }), 0);
  }
  if (command === 'watch') { await watch(base, values); return; }
  throw Error('未知命令：' + command + '（可用：status / inbox / context / claim / report / watch）');
}

main(process.argv.slice(2)).catch(error => fail(error));
