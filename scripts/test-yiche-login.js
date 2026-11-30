'use strict';
// No real browser, account store or publishing operations.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loginBody, parseLogin } = require('../lib/yiche');
const platform = require('../lib/platforms').getPlatform('yiche');
const { verifyByApi } = require('../lib/browser');
const payload = loginBody(1793700000123);
assert.equal(payload.t, 1793700000); assert.equal(payload.cid, 500);
assert.equal(payload.ver, '1.0.0'); assert.equal(payload.sign.length, 32);
assert.equal(parseLogin({ status: '10002' }).verdict, 'out');
for (const data of [{}, { mediaName: '' }, { mediaName: '   ' }, { mediaName: {} }, { mediaName: false }]) assert.equal(parseLogin({ status: 1, data }), null);
for (const status of [10005, 500, 0]) assert.equal(parseLogin({ status, data: { mediaName: '旧缓存' } }), null);
assert.equal(parseLogin({ status: 1, data: { mediaName: ' 测试账号 ', avator: 'https://fixture.invalid/avatar.jpg' } }).profile.name, '测试账号');
(async () => {
  let calls = 0;
  const ctx = (status, raw) => ({ request: { get() { throw Error('Yiche must use signed POST'); }, post: async (url, options) => {
    calls++; assert.equal(url, platform.verify.url); assert.equal(options.headers.encryptType, '2');
    assert.equal(typeof options.data.sign, 'string'); assert.ok(options.data.t > 0); assert.deepEqual(options.data.param, {});
    return { status: () => status, text: async () => raw };
  } } });
  assert.equal((await verifyByApi(ctx(200, JSON.stringify({ status: 1, data: { mediaName: '测试账号' } })), platform)).verdict, 'in');
  assert.equal((await verifyByApi(ctx(200, '{"status":10002}'), platform)).verdict, 'out');
  assert.equal(await verifyByApi(ctx(500, '{"status":1,"data":{"mediaName":"旧缓存"}}'), platform), null);
  assert.equal(await verifyByApi(ctx(200, '<html>error</html>'), platform), null);
  assert.equal(calls, 4);
  const raw = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = raw.indexOf("app.get('/api/accounts/:id/login'");
  const end = raw.indexOf('\n}));', start) + 6;
  let handler, login; const account = { id: 'fixture', loginState: 'logged_in' };
  vm.runInNewContext(raw.slice(start, end), { app: { get: (_, fn) => { handler = fn; } }, wrap: fn => fn,
    store: { getAccount: () => account, updateAccount: (_, patch) => Object.assign(account, patch),
      // 路由在「掉线 → 重新登录」这一步会调 loginTtl.logRefresh(account, 来源, store)，
      // 真实现只写一条日志（store.addLog），与本文件断言的状态流转无关，给个空实现即可。
      addLog: () => {} },
    browser: { isRunning: () => true, checkLogin: async () => login },
    // 登录 24 小时计时器：server.js 里是模块级 require('./lib/login-ttl')，vm 只截取路由片段拿不到。
    // 注入真实现（纯逻辑 + 显式传入 store），别在这里手抄一份。
    loginTtl: require('../lib/login-ttl'),
    accountMerge: { mergeDuplicates: async () => ({ merged: false, account: null }), responseFields: () => ({}) } });
  for (const state of ['unknown', 'logged_out', 'logged_in']) {
    login = { state, reason: 'fixture result' };
    await handler({ params: { id: 'fixture' } }, { json() {} });
    assert.equal(account.loginState, state); assert.equal(account.loginReason, 'fixture result'); assert.ok(account.lastLoginCheckAt);
  }
  console.log('PASS: signed POST/header, positive identity, explicit logout vs unknown, HTTP errors and persisted status transitions.');
})().catch(error => { console.error(error); process.exitCode = 1; });
