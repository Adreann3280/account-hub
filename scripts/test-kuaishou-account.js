'use strict';
// Offline account regression: mocked browser context, no live store/profile/network access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getPlatform } = require('../lib/platforms');
const { detectPlatform } = require('../lib/detect');
const kuaishou = getPlatform('kuaishou');

function loadBrowser(platform) {
  const dependencies = {
    fs: { existsSync: () => false }, path, os: require('node:os'),
    'playwright-core': { chromium: {} }, './inject': {}, './fingerprint': {},
    './platforms': { getPlatform: () => platform }, './authlike': require('../lib/authlike'), './store': {},
    './collect-policy': require('../lib/collect-policy'),
    // 浏览器出口统一套的等待抖动（真实实现，纯函数）
    './human-pacing': require('../lib/human-pacing'),
  };
  const sandbox = { module: { exports: {} }, process: { env: {} }, console,
    require(id) { if (!(id in dependencies)) throw new Error('Unexpected dependency: ' + id); return dependencies[id]; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/browser.js'), 'utf8'), sandbox);
  return sandbox.module.exports;
}
function context(status, body, cookies = [], throws = false) {
  let calls = 0;
  return {
    request: { get: async () => {
      calls++;
      if (throws) throw new Error('Fixture disconnected');
      return { status: () => status, text: async () => typeof body === 'string' ? body : JSON.stringify(body) };
    } },
    cookies: async () => cookies,
    calls: () => calls,
  };
}
// 2026-11-04 实测：cp 站真实下发的会话 Cookie 是 kuaishou.web.cp.api_st / _ph
const strong = [{ name: 'kuaishou.web.cp.api_st', value: 'fixture-session-cookie' }];
const userId = [{ name: 'userId', value: '123456789' }];
const account = { id: 'fixture', platform: 'kuaishou' };

(async () => {
  /* 登录态以会话 Cookie 为准，接口只作兜底：
   * 快手的 /rest/cp 接口对"非站点自身请求"统一返回 500002/10001（请稍后重试/网络不畅），
   * 若把它当未登录判据，已登录账号会被判成未登录（本次 bug 的根因）。 */
  assert.notEqual(kuaishou.verify.required, true, 'verify 不再要求接口必须确认（否则误判未登录）');
  assert.equal(kuaishou.verify.strict, true);
  assert.equal(kuaishou.sessionCookies.includes('userId'), false, 'userId 不是会话凭据');
  assert.deepEqual(kuaishou.sessionCookies, ['kuaishou.web.cp.api_st', 'kuaishou.web.cp.api_ph']);
  for (const text of ['快手', 'kuaishou', '快手：星车场', 'https://cp.kuaishou.com/profile', 'https://v.kuaishou.com/abc', 'https://www.gifshow.com/profile/123']) {
    assert.equal(detectPlatform(text).platform, 'kuaishou');
  }
  assert.equal(detectPlatform('快手：星车场').name, '星车场');

  const browser = loadBrowser(kuaishou);
  const unknown = [
    [200, '<html>Welcome</html>'], [404, '<html>Not Found</html>'],
    [404, { result: 1, data: { list: [] } }], [302, { result: 1, data: { list: [] } }],
    [200, {}], [200, []], [200, null], [200, { result: 999, message: 'try later' }],
    [200, { result: 1, data: {} }], [200, { result: 1, data: { list: 'changed' } }],
    [200, { result: 1, success: false, data: { list: [] } }],
    [200, { result: 1, code: 500, data: { list: [] } }],
    [200, { result: 1, error_code: 999, data: { list: [] } }],
    [500, { result: 1, data: { list: [] } }],
    // 快手风控/限流专用码：语义是"稍后重试"，不是未登录
    [200, { result: 500002, message: '请稍后重试' }],
    [200, { result: 10001, message: '网络不畅，稍等一下刷新试试' }],
  ];
  for (const [status, body] of unknown) {
    assert.equal(await browser.verifyByApi(context(status, body), kuaishou), null, 'Unknown response must not authenticate');
    // 没有会话 Cookie：只能靠接口，接口说不清 → 没有凭据就是未登录（不能凭设备 Cookie 冒充）
    for (const cookies of [[], userId]) {
      const ctx = context(status, body, cookies);
      browser.sessions.set(account.id, { context: ctx });
      const result = await browser.checkLogin(account);
      assert.equal(result.state, 'logged_out', '没有会话凭据且接口说不清 → 未登录');
      assert.equal(ctx.calls(), 1, '无 Cookie 时接口只请求一次');
      assert.ok(/需要登录|设备环境/.test(result.reason), 'reason 说明缺凭据：' + result.reason);
      if (cookies === userId) assert.equal(result.cookies.length, 0);
    }
    // 有会话 Cookie：登录结论直接由 Cookie 给出，接口最多再补一次"当前是谁"（不影响结论）
    const strongCtx = context(status, body, strong);
    browser.sessions.set(account.id, { context: strongCtx });
    const strongResult = await browser.checkLogin(account);
    assert.equal(strongResult.state, 'logged_in', '会话 Cookie 存在即视为已登录');
    assert.equal(strongResult.source, 'cookie');
    assert.ok(strongCtx.calls() <= 1, '命中会话 Cookie 后不再多次请求接口');
  }
  for (const [status, body] of [[401, {}]]) {
    for (const cookies of [[], userId]) {
      const ctx = context(status, body, cookies);
      browser.sessions.set(account.id, { context: ctx });
      const result = await browser.checkLogin(account);
      assert.equal(result.state, 'logged_out', 'API rejection must override cookies');
      assert.equal(result.verify, 'out');
      assert.equal(ctx.calls(), 1);
    }
  }
  const limited = await browser.verifyByApi(context(403, {}), kuaishou);
  assert.equal(limited.riskLimited, true, '403 pauses collection instead of retrying other probes');
  assert.equal(limited.verdict, null, 'an access restriction does not prove logout');
  for (const body of [{ result: 1, data: { list: [] } }, { result: 1, data: { feed: [] } }, { result: 1, list: [] }]) {
    // 没有 Cookie 时靠接口确认（source=api）
    const ctx = context(200, body, []);
    browser.sessions.set(account.id, { context: ctx });
    const result = await browser.checkLogin(account);
    assert.equal(result.state, 'logged_in', 'Recognized empty list is a valid authenticated response');
    assert.equal(result.source, 'api');
    assert.equal(ctx.calls(), 1);

    // 有 Cookie 时 Cookie 先赢，不请求接口
    const ctx2 = context(200, body, strong);
    browser.sessions.set(account.id, { context: ctx2 });
    const result2 = await browser.checkLogin(account);
    assert.equal(result2.state, 'logged_in');
    assert.equal(result2.source, 'cookie');
    assert.ok(ctx2.calls() <= 1);
  }
  // 接口完全连不上也照样能用：Cookie 已经证明登录态，不该因为网络抖动判未登录
  const offline = context(0, '', strong, true);
  browser.sessions.set(account.id, { context: offline });
  assert.equal((await browser.checkLogin(account)).state, 'logged_in');
  assert.ok(offline.calls() <= 1, '接口挂了也不影响 Cookie 判定的结论');

  // The strict checks are opt-in; other platforms retain their pre-existing behavior.
  const legacy = { homeUrl: 'https://fixture.invalid', sessionCookies: ['session'], verify: { url: 'https://fixture.invalid/verify' } };
  const legacyBrowser = loadBrowser(legacy);
  assert.equal((await legacyBrowser.verifyByApi(context(200, '<html>Welcome</html>'), legacy)).verdict, 'in');
  legacyBrowser.sessions.set(account.id, { context: context(401, {}, [{ name: 'session', value: 'fixture-cookie' }]) });
  assert.equal((await legacyBrowser.checkLogin(account)).state, 'logged_in');
  console.log('PASS: Kuaishou detection, cookie-first login (cp api_st/_ph), 500002/10001 treated as inconclusive, malformed response/network unknown, single request, legacy compatibility.');
})().catch(e => { console.error(e); process.exitCode = 1; });
