'use strict';
/**
 * account-hub 本地 HTTP 客户端的零依赖实现（只用 global fetch / FormData / Blob）
 *
 * 两条硬纪律：
 *   1. 绝不自己设置 Origin / Sec-Fetch-Site 头。服务端 lib/upload-safety.js#localRequestsOnly
 *      对非 GET 请求校验 Origin、对所有请求校验 Sec-Fetch-Site，跨站一律 403。
 *      Node 的 fetch 默认不发这两个头，正好等价于"同源本机访问"。
 *   2. 只认 127.0.0.1/localhost。base 由 AH_BASE_URL 覆盖，但默认值就是本机。
 *
 * 错误体结构（server.js 的 wrap / 各路由自行 resolve）：
 *   { ok:false, error:"人话错误信息", code?: "机器码", errors?/unsupported?/manualTargets?/byPlatform? }
 *   注意 error 是**字符串**，不是对象；少数路径会额外带 relogin/missing 等字段。
 */
const fs = require('node:fs');
const path = require('node:path');

const BASE_URL = (process.env.AH_BASE_URL || 'http://127.0.0.1:5178').replace(/\/+$/, '');
const HOST_LABEL = BASE_URL.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const DEFAULT_TIMEOUT_MS = 60000;
const LONG_TIMEOUT_MS = 600000;

const NOT_RUNNING_MESSAGE =
  'account-hub 服务未启动（' + HOST_LABEL + ' 拒绝连接）。请先双击项目根目录的 重启.bat 或运行 node server.js';

class ApiError extends Error {
  constructor(message, options) {
    super(message);
    const o = options || {};
    this.name = 'ApiError';
    this.code = o.code || '';
    this.status = o.status || 0;
    this.detail = o.detail || null;
  }
}

function log(message) {
  process.stderr.write('[account-hub-mcp] ' + message + '\n');
}

/** fetch 层异常 → 可读错误（区分"没启动"和"超时"，模型才能给出正确动作） */
function networkError(error, timeoutMs) {
  const err = error || {};
  const causeCode = (err.cause && err.cause.code) || err.code || '';
  const message = String(err.message || err);
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || causeCode === 'ABORT_ERR' ||
    causeCode === 'ETIMEDOUT' || /timed out|timeout/i.test(message)) {
    return new ApiError('account-hub 请求超时（' + Math.round(timeoutMs / 1000) + 's 未返回）：' + BASE_URL +
      '。服务可能正在处理大文件或卡住，可减少账号数量后重试。', { code: 'TIMEOUT' });
  }
  if (causeCode === 'ECONNREFUSED' || causeCode === 'ENOTFOUND' || causeCode === 'EHOSTUNREACH' ||
    causeCode === 'EAI_AGAIN' || (!causeCode && /fetch failed/i.test(message))) {
    return new ApiError(NOT_RUNNING_MESSAGE, { code: 'SERVICE_NOT_RUNNING' });
  }
  return new ApiError('连接 account-hub 失败：' + message + (causeCode ? '（' + causeCode + '）' : ''),
    { code: causeCode || 'NETWORK' });
}

/** 服务端错误体 → ApiError（code + message 一起回给模型，另外带上 arrays 里的关键细节） */
function apiError(body, status, rawText) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const raw = b.error;
  let message = '';
  let code = typeof b.code === 'string' ? b.code : '';
  if (typeof raw === 'string') message = raw;
  else if (raw && typeof raw === 'object') {
    message = String(raw.message || '');
    if (!code && raw.code != null) code = String(raw.code);
  }
  if (!message && typeof b.message === 'string') message = b.message;
  if (!message) message = rawText ? String(rawText).slice(0, 400) : 'HTTP ' + status;

  const detail = {};
  for (const key of ['errors', 'unsupported', 'manualTargets', 'byPlatform']) {
    if (Array.isArray(b[key]) && b[key].length) detail[key] = b[key];
  }
  if (b.missing !== undefined) detail.missing = b.missing;
  if (b.relogin) detail.relogin = true;

  return new ApiError(message, {
    code, status, detail: Object.keys(detail).length ? detail : null,
  });
}

/**
 * 发一次请求并返回解析后的 JSON。
 * @param {string} pathname '/api/...'
 * @param {{method?:string, json?:any, form?:FormData, timeoutMs?:number}} [options]
 */
async function request(pathname, options) {
  const o = options || {};
  const timeoutMs = o.timeoutMs || DEFAULT_TIMEOUT_MS;
  const init = { method: o.method || 'GET', signal: AbortSignal.timeout(timeoutMs) };
  if (o.form) {
    // 不设 content-type：交给 fetch 自己带 boundary
    init.body = o.form;
  } else if (o.json !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(o.json);
  }

  let res;
  try {
    res = await fetch(BASE_URL + pathname, init);
  } catch (error) {
    throw networkError(error, timeoutMs);
  }

  let text = '';
  try {
    text = await res.text();
  } catch (error) {
    throw networkError(error, timeoutMs);
  }

  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch (_) { body = null; }
  }
  if (!res.ok || (body && typeof body === 'object' && body.ok === false)) {
    throw apiError(body, res.status, text);
  }
  if (body === null) {
    throw new ApiError('account-hub 返回了无法解析的响应（HTTP ' + res.status + '）：' + String(text).slice(0, 300),
      { code: 'BAD_RESPONSE', status: res.status });
  }
  return body;
}

const get = (pathname, options) => request(pathname, options);
const post = (pathname, json, options) =>
  request(pathname, Object.assign({ method: 'POST', json }, options));

function query(params) {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    usp.set(key, String(value));
  }
  const text = usp.toString();
  return text ? '?' + text : '';
}

/** 表单文本值：数组用逗号连接（服务端 parseTopicsInput/parseAccountIds 都按逗号切），对象转 JSON */
function formValue(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map((v) => String(v)).join(',');
  if (value && typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const text = String(value);
  return text === '' ? null : text;
}

/** 把对象塞进 FormData（普通字段一律字符串） */
function buildForm(fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields || {})) {
    const text = formValue(value);
    if (text !== null) form.append(key, text);
  }
  return form;
}

/**
 * 追加本地文件。字段名必须与 server.js#multipartFields 完全一致：
 * video / cover / coverPortrait / coverLandscape / images
 */
async function appendFile(form, field, filePath) {
  const abs = path.resolve(String(filePath));
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (_) {
    throw new ApiError('文件不存在：' + abs, { code: 'FILE_NOT_FOUND' });
  }
  if (!stat.isFile()) throw new ApiError('不是文件：' + abs, { code: 'FILE_NOT_FOUND' });
  let blob;
  if (typeof fs.openAsBlob === 'function') {
    blob = await fs.openAsBlob(abs); // Node 22：流式，不吃内存
  } else {
    blob = new Blob([await fs.promises.readFile(abs)]); // 回退：整读进内存
  }
  form.append(field, blob, path.basename(abs));
  return { field, path: abs, sizeMB: Number((stat.size / 1048576).toFixed(2)) };
}

module.exports = {
  BASE_URL,
  HOST_LABEL,
  DEFAULT_TIMEOUT_MS,
  LONG_TIMEOUT_MS,
  NOT_RUNNING_MESSAGE,
  ApiError,
  log,
  request,
  get,
  post,
  query,
  buildForm,
  appendFile,
};
