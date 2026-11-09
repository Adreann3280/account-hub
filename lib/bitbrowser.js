'use strict';

// BitBrowser owns its profiles, proxy credentials and fingerprint settings.
// Only the Local API connection settings are stored by AccountHub here.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const store = require('./store');

const SETTINGS_FILE = path.join(store.DATA_DIR, 'bitbrowser-settings.json');
const DEFAULT_API_URL = 'http://127.0.0.1:54345';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const API_PATHS = new Set(['/health', '/browser/list', '/browser/detail', '/browser/open', '/browser/close', '/browser/pids/alive']);

function error(message, code) {
  return Object.assign(new Error(message), { code });
}

function normalizeApiUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw error('比特浏览器 Local API 地址须为本机 HTTP 地址，例如 http://127.0.0.1:54345', 'BITBROWSER_INVALID_URL');
  }
  return url.origin;
}

function readSettings() {
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (failure) {
    if (failure.code === 'ENOENT') return { apiUrl: DEFAULT_API_URL, token: '' };
    throw error('无法读取比特浏览器连接设置，请检查本地配置文件', 'BITBROWSER_SETTINGS_READ_FAILED');
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)
    || typeof settings.token !== 'string' || /[\r\n]/.test(settings.token)) {
    throw error('比特浏览器连接设置格式无效', 'BITBROWSER_SETTINGS_INVALID');
  }
  return { apiUrl: normalizeApiUrl(settings.apiUrl), token: settings.token };
}

function publicSettings(settings) {
  return { apiUrl: settings.apiUrl, tokenConfigured: !!settings.token };
}

function getSettings() {
  return publicSettings(readSettings());
}

function saveSettings(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw error('比特浏览器连接设置格式无效', 'BITBROWSER_SETTINGS_INVALID');
  }
  const current = readSettings();
  const apiUrl = patch.apiUrl === undefined ? current.apiUrl : normalizeApiUrl(patch.apiUrl);
  if (patch.token !== undefined && (typeof patch.token !== 'string' || patch.token.length > 8192 || /[\r\n]/.test(patch.token))) {
    throw error('比特浏览器 API Token 格式无效', 'BITBROWSER_INVALID_TOKEN');
  }
  const token = patch.token?.trim() || current.token;
  const next = { apiUrl, token };
  const temporary = SETTINGS_FILE + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.mkdirSync(store.DATA_DIR, { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, SETTINGS_FILE);
  } catch (_) {
    throw error('保存比特浏览器连接设置失败', 'BITBROWSER_SETTINGS_WRITE_FAILED');
  } finally {
    try { fs.unlinkSync(temporary); } catch (_) {}
  }
  return publicSettings(next);
}

async function request(apiPath, body = {}, options = {}) {
  if (!API_PATHS.has(apiPath)) throw error('不支持的比特浏览器接口', 'BITBROWSER_INVALID_PATH');
  options.signal?.throwIfAborted();
  const settings = readSettings();
  const timeoutMs = options.timeoutMs ?? 15000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw error('比特浏览器请求超时参数无效', 'BITBROWSER_INVALID_TIMEOUT');
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response;
  let result;
  try {
    response = await fetch(settings.apiUrl + apiPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(settings.token ? { 'x-api-key': settings.token } : {}) },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    if (response.ok) result = await response.json();
  } catch (failure) {
    options.signal?.throwIfAborted();
    if (timeout.aborted) throw error('比特浏览器 Local API 请求超时', 'BITBROWSER_TIMEOUT');
    if (failure instanceof SyntaxError) throw error('比特浏览器接口返回了无效 JSON', 'BITBROWSER_INVALID_RESPONSE');
    throw error('无法连接比特浏览器 Local API，请检查客户端是否运行及接口地址是否正确', 'BITBROWSER_UNREACHABLE');
  }
  if (response.status === 401 || response.status === 403) {
    throw error('比特浏览器 Local API 鉴权失败，请检查 Token 与接口权限', 'BITBROWSER_AUTH_FAILED');
  }
  if (!response.ok) throw error('比特浏览器 Local API 返回 HTTP ' + response.status, 'BITBROWSER_HTTP_FAILED');
  if (!result || result.success !== true) {
    // Upstream messages can include proxy passwords, cookies or API tokens.
    const denied = /token|auth|鉴权|权限|认证/i.test(String(result?.msg || ''));
    throw error(denied ? '比特浏览器 Local API 鉴权失败，请检查 Token 与接口权限' : '比特浏览器接口执行失败，请在客户端检查窗口状态与接口权限',
      denied ? 'BITBROWSER_AUTH_FAILED' : 'BITBROWSER_API_FAILED');
  }
  if (apiPath === '/browser/pids/alive' && (!result.data || typeof result.data !== 'object' || Array.isArray(result.data)
    || Object.values(result.data).some(pid => !Number.isSafeInteger(pid) || pid < 0))) {
    throw error('无法确认比特浏览器窗口是否关闭，进程状态响应无效', 'BITBROWSER_INVALID_RESPONSE');
  }
  return result.data;
}

async function health(options) {
  await request('/health', {}, options);
  return { ok: true };
}

function profileId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) {
    throw error('比特浏览器窗口 ID 无效', 'BITBROWSER_INVALID_PROFILE');
  }
  return value;
}

function profileSummary(profile) {
  const port = Number(profile.port);
  const seq = Number(profile.seq);
  const host = String(profile.host || '').trim();
  return {
    id: profileId(profile.id),
    name: String(profile.name || '').slice(0, 200),
    seq: Number.isSafeInteger(seq) && seq > 0 ? seq : null,
    proxyType: ['noproxy', 'http', 'https', 'socks5', '911s5'].includes(profile.proxyType) ? profile.proxyType : '',
    host: validProxyHost(host) ? host : '',
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
  };
}

async function listProfiles({ page = 0, pageSize = 100, name = '' } = {}, options) {
  if (!Number.isInteger(page) || page < 0 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw error('比特浏览器窗口分页参数无效', 'BITBROWSER_INVALID_PAGE');
  }
  const data = await request('/browser/list', { page, pageSize, ...(name ? { name: String(name).slice(0, 200) } : {}) }, options);
  const rows = Array.isArray(data) ? data : data?.list;
  if (!Array.isArray(rows)) throw error('比特浏览器窗口列表响应无效', 'BITBROWSER_INVALID_RESPONSE');
  const total = Number(data?.totalNum ?? data?.total ?? rows.length);
  return { list: rows.map(profileSummary), total: Number.isSafeInteger(total) && total >= 0 ? total : rows.length };
}

async function detail(id, options) {
  const data = await request('/browser/detail', { id: profileId(id) }, options);
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.id !== id) {
    throw error('比特浏览器窗口详情响应无效', 'BITBROWSER_INVALID_RESPONSE');
  }
  // Internal use only. Callers must return a summary to the frontend.
  return data;
}

function validProxyHost(host) {
  const unwrapped = host.replace(/^\[|\]$/g, '');
  return !!net.isIP(unwrapped) || (host.length <= 253 && /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(host));
}

function validateProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw error('比特浏览器窗口详情无效', 'BITBROWSER_INVALID_PROFILE');
  }
  if (Number(profile.proxyMethod) !== 2 || !['http', 'https', 'socks5'].includes(profile.proxyType)
    || [true, 1, '1', 'true'].includes(profile.isGlobalProxyInfo)) {
    throw error('请为比特浏览器窗口配置独立的固定 HTTP、HTTPS 或 SOCKS5 代理', 'BITBROWSER_PROXY_REQUIRED');
  }
  const host = String(profile.host || '').trim();
  const port = Number(profile.port);
  if (!validProxyHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw error('比特浏览器窗口的代理主机或端口无效', 'BITBROWSER_INVALID_PROXY');
  }
  if (!['0', '2'].includes(String(profile.browserFingerPrint?.webRTC ?? ''))) {
    throw error('请将比特浏览器窗口的 WebRTC 设置为替换或禁止', 'BITBROWSER_WEBRTC_REQUIRED');
  }
  return { ...profileSummary(profile), host, port };
}

async function open(id, options = {}) {
  if (options.args !== undefined && (!Array.isArray(options.args) || options.args.some(value => typeof value !== 'string'))) {
    throw error('比特浏览器启动参数格式无效', 'BITBROWSER_INVALID_ARGS');
  }
  const data = await request('/browser/open', { id: profileId(id), extractIp: false,
    ignoreDefaultUrls: true, newPageUrl: 'about:blank', queue: true,
    ...(options.args ? { args: options.args } : {}) },
    { ...options, timeoutMs: options.timeoutMs ?? 60000 });
  if (!data || typeof data !== 'object' || (!data.ws && !data.http)) {
    throw error('比特浏览器未返回调试连接地址', 'BITBROWSER_INVALID_RESPONSE');
  }
  return { ws: data.ws, http: data.http, coreVersion: data.coreVersion };
}

async function close(id, options) {
  await request('/browser/close', { id: profileId(id) }, options);
  return { ok: true };
}

module.exports = { getSettings, saveSettings, request, health, listProfiles, detail, validateProfile, open, close };
