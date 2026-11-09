'use strict';
const { request } = require('playwright-core');

function requestError(message, code = 'BITBROWSER_REQUEST_FAILED') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function profileProxy(detail) {
  const type = String(detail.proxyType || '').toLowerCase();
  const host = String(detail.host || '').trim();
  const port = Number(detail.port);
  if (Number(detail.proxyMethod) !== 2 || !['http', 'https', 'socks5'].includes(type) ||
      !host || /[\s/@?#\\]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw requestError('比特环境需要有效的固定代理，已阻止接口请求', 'BITBROWSER_PROXY_REQUIRED');
  }
  let url;
  try {
    const authority = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
    url = new URL(type + '://' + authority + ':' + port);
    if (!url.hostname || url.pathname && url.pathname !== '/') throw new Error('host');
  } catch {
    throw requestError('比特环境的代理地址无效，已阻止接口请求', 'BITBROWSER_PROXY_REQUIRED');
  }
  // Playwright's standalone request SOCKS agent reads authentication from the URL.
  // Its HTTP agent instead uses the separate username and password options.
  const username = String(detail.proxyUserName || '');
  const password = String(detail.proxyPassword || '');
  if (type === 'socks5') {
    url.username = encodeURIComponent(username);
    url.password = encodeURIComponent(password);
    return { server: url.href };
  }
  return { server: url.origin, username: username || undefined, password: password || undefined };
}

function cookieKey(cookie) {
  return JSON.stringify([cookie.name, cookie.domain, cookie.path, cookie.partitionKey || '']);
}

function cookieValue(cookie) {
  return JSON.stringify([cookie.value, cookie.expires, cookie.httpOnly, cookie.secure, cookie.sameSite]);
}

async function synchronizeCookies(context, before, after) {
  const oldCookies = new Map(before.map(cookie => [cookieKey(cookie), cookie]));
  const newCookies = new Map(after.map(cookie => [cookieKey(cookie), cookie]));
  const changed = after.filter(cookie => {
    const previous = oldCookies.get(cookieKey(cookie));
    return !previous || cookieValue(previous) !== cookieValue(cookie);
  });
  for (const [key, cookie] of oldCookies) {
    if (!newCookies.has(key)) {
      await context.clearCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
    }
  }
  if (changed.length) await context.addCookies(changed);
}

async function bufferedResponse(response) {
  let body = Buffer.from(await response.body());
  const metadata = {
    url: response.url(), status: response.status(), statusText: response.statusText(),
    headers: response.headers(), headersArray: response.headersArray(),
  };
  return {
    ok: () => metadata.status >= 200 && metadata.status < 300,
    url: () => metadata.url,
    status: () => metadata.status,
    statusText: () => metadata.statusText,
    headers: () => ({ ...metadata.headers }),
    headersArray: () => metadata.headersArray.map(header => ({ ...header })),
    async body() {
      if (!body) throw requestError('响应内容已释放', 'BITBROWSER_RESPONSE_DISPOSED');
      return body;
    },
    async text() { return (await this.body()).toString('utf8'); },
    async json() { return JSON.parse(await this.text()); },
    async dispose() { body = null; },
  };
}

/**
 * CDP-attached contexts do not inherit the remote browser's proxy in context.request.
 * Route their API requests through the same explicit proxy and synchronize cookies.
 * Each request owns a short-lived cookie jar and returns a buffered APIResponse.
 */
async function attachProxyRequests(context, detail) {
  const proxy = profileProxy(detail);
  let userAgent = String(detail.browserFingerPrint?.userAgent || '');
  const firstPage = context.pages()[0];
  if (firstPage) {
    userAgent = await firstPage.evaluate(() => navigator.userAgent).catch(() => userAgent);
  }
  let disposed = false;
  let pending = Promise.resolve();
  const active = new Set();

  async function execute(url, options) {
    if (disposed) throw requestError('比特环境已关闭，已阻止接口请求', 'BITBROWSER_REQUEST_CLOSED');
    let requestContext;
    try {
      const cookies = await context.cookies();
      if (disposed) throw new Error('closed');
      requestContext = await request.newContext({
        proxy,
        ...(userAgent ? { userAgent } : {}),
        storageState: { cookies, origins: [] },
        timeout: 30000,
      });
      active.add(requestContext);
      if (disposed) throw new Error('closed');
      try {
        const response = await requestContext.fetch(url, options);
        return await bufferedResponse(response);
      } finally {
        if (!disposed) {
          const state = await requestContext.storageState();
          await synchronizeCookies(context, cookies, state.cookies);
        }
      }
    } catch {
      // Playwright errors can include request bodies, Cookie headers and credentials.
      throw requestError(disposed ? '比特环境已关闭，已阻止接口请求' :
        '比特代理接口请求失败，请检查代理连通性、授权和目标服务',
      disposed ? 'BITBROWSER_REQUEST_CLOSED' : 'BITBROWSER_REQUEST_FAILED');
    } finally {
      if (requestContext) {
        active.delete(requestContext);
        await requestContext.dispose().catch(() => {});
      }
    }
  }

  function fetch(url, options = {}) {
    const task = pending.catch(() => {}).then(() => execute(url, { ...options }));
    pending = task.then(() => undefined, () => undefined);
    return task;
  }

  async function cleanup() {
    disposed = true;
    await Promise.allSettled([...active].map(requestContext => requestContext.dispose()));
    // Keep the closed facade and page listener installed so stale callers cannot
    // create another page and recover the original direct request implementation.
  }

  const facade = { fetch, dispose: cleanup,
    storageState: options => context.storageState(options),
    cookies: urls => context.cookies(urls),
    addCookies: cookies => context.addCookies(cookies),
    clearCookies: options => context.clearCookies(options),
  };
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head']) {
    facade[method] = (url, options = {}) => fetch(url, { ...options, method: method.toUpperCase() });
  }
  function attachPage(page) { page.request = facade; }
  context.request = facade;
  for (const page of context.pages()) attachPage(page);
  context.on('page', attachPage);
  return cleanup;
}

module.exports = { attachProxyRequests };
