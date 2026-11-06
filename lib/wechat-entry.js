'use strict';

// Session parameters are resolved from one account's live context, never config.
const ORIGIN = 'https://mp.weixin.qq.com';
const LOGIN_URL = ORIGIN + '/cgi-bin/loginpage?t=wxm2-login&lang=zh_CN';
const CONTENT_URL = ORIGIN + '/cgi-bin/appmsgpublish?sub=list&begin=0&count=10&lang=zh_CN';
const BACKEND_PATHS = new Set(['/cgi-bin/appmsgpublish', '/cgi-bin/home']);

function officialUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.origin !== ORIGIN || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function sessionToken(url) {
  const values = url.searchParams.getAll('token');
  if (values.length !== 1 || !/^\d{1,64}$/.test(values[0]) || /^0+$/.test(values[0])) return '';
  return values[0];
}

function classifyUrl(value) {
  const url = officialUrl(value);
  if (!url) return 'unknown';
  if (url.pathname === '/cgi-bin/wx' || /^\/(?:wxamp|wxopen)(?:\/|$)/.test(url.pathname)) return 'mini-program';
  if (url.pathname === '/' || url.pathname === '/cgi-bin/loginpage') return 'login';
  if (url.pathname === '/cgi-bin/appmsgpublish' && url.searchParams.get('sub') === 'list' && sessionToken(url)) {
    return 'official-content';
  }
  return 'unknown';
}

function loginResult(reason) {
  return { kind: 'login', url: LOGIN_URL, requiresLogin: true, reason };
}

function resolveContentUrl(context) {
  // The caller must pass browser.sessions.get(account.id).context. This helper
  // never imports the session registry, reads cookies, or remembers a token.
  if (!context || typeof context.pages !== 'function') return loginResult('请先打开该公众号账号并扫码登录');
  let pages;
  try { pages = context.pages(); } catch { return loginResult('账号浏览器不可用，请重新打开并登录'); }
  if (!Array.isArray(pages)) return loginResult('账号浏览器不可用，请重新打开并登录');
  const tokens = new Set();
  let malformed = false;
  for (const page of pages) {
    try {
      if (!page || typeof page.url !== 'function' || (page.isClosed && page.isClosed())) continue;
      if (page.context && page.context() !== context) continue;
      const url = officialUrl(page.url());
      if (!url || !BACKEND_PATHS.has(url.pathname)) continue;
      const token = sessionToken(url);
      if (token) tokens.add(token);
      else if (url.searchParams.has('token')) malformed = true;
    } catch {
      // Closed/detached pages cannot supply session evidence.
    }
  }
  if (malformed) return loginResult('当前账号后台会话参数无效，请重新登录');
  if (tokens.size > 1) return loginResult('当前账号存在不同会话页面，请关闭旧页面后重新登录');
  if (!tokens.size) return loginResult('未找到该账号的公众号后台会话，请扫码登录公众号');
  const target = new URL(CONTENT_URL);
  target.searchParams.set('token', tokens.values().next().value);
  return { kind: 'official-content', url: target.href, requiresLogin: false, reason: '使用当前账号的公众号后台会话' };
}

function maskTokenFields(value) {
  return value.replace(/([?&#](?:amp;)?)([^=&#\s]+)=([^&#\s]*)/gi, (match, separator, key) => {
    let name = key;
    try { name = decodeURIComponent(key); } catch { /* Invalid names are not tokens. */ }
    return name.toLowerCase() === 'token' ? separator + key + '=[redacted]' : match;
  });
}

function redactUrl(value) {
  const raw = String(value || '');
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase() === 'token') url.searchParams.set(key, '[redacted]');
    }
    if (url.hash) url.hash = maskTokenFields(url.hash);
    return url.href;
  } catch {
    // Also safe for a navigation error containing an embedded URL.
    return maskTokenFields(raw);
  }
}

module.exports = { LOGIN_URL, CONTENT_URL, resolveContentUrl, classifyUrl, redactUrl };
