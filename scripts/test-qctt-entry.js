'use strict';
// In-memory browser/request fixtures exercise the actual account-open route.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const entry = require('../lib/qctt-entry');
const { getPlatform, supportedContentTypes } = require('../lib/platforms');
const { detectPlatform } = require('../lib/detect');

assert.equal(getPlatform('qctt').loginUrl, entry.LOGIN_URL);
assert.deepEqual(supportedContentTypes('qctt'), []);
assert.equal(getPlatform('qctt').loginDetection, 'manual');
for (const text of ['汽车头条', '头条客', 'qctt', 'qichetoutiao', 'https://www.qctt.cn/login/']) {
  assert.equal(detectPlatform(text).platform, 'qctt', text);
}
assert.equal(detectPlatform('今日头条').platform, 'toutiao');
assert.equal(entry.creatorTarget({ status: 3, msg: '/login/index.php' }), 'https://www.qctt.cn/login/index.php');
assert.equal(entry.creatorTarget({ status: '1', msg: 'https://creator.qctt.cn/fixture' }), 'https://creator.qctt.cn/fixture');
for (const result of [null, {}, { status: 1 }, { status: 1, msg: '' },
  { status: 1, msg: 'javascript:alert(1)' }, { status: 1, msg: 'https://qctt.cn.evil.test/' },
  { status: 1, msg: 'https://qctt.cn@evil.test/' }]) {
  assert.throws(() => entry.creatorTarget(result));
}
assert.throws(() => entry.creatorTarget({ status: 2, msg: '认证待处理' }), /认证待处理/);

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf("app.post('/api/accounts/:id/open'");
const end = source.indexOf("\napp.post('/api/accounts/:id/close'", start);
assert.ok(start >= 0 && end > start);

function fixture(options = {}) {
  const account = { id: options.id || 'qctt-fixture', platform: options.platform || 'qctt' };
  const calls = [];
  let current = entry.HOME_URL;
  const context = { request: { async get(url) {
    calls.push(['gate', url, account.id]);
    return { ok: () => options.requestOk !== false, status: () => 503,
      json: async () => options.result || { status: 3, msg: '/login/index.php' } };
  } } };
  const page = { context: () => context, url: () => current, async goto(url) {
    calls.push(['goto', url]); current = options.landing || url;
    return { ok: () => options.navigationOk !== false, status: () => 500 };
  } };
  let handler;
  vm.runInNewContext(source.slice(start, end), {
    app: { post: (url, fn) => { handler = fn; } }, wrap: fn => fn, getPlatform,
    browser: { async open(acc, options) {
      calls.push(['open', options.url, acc.id]); current = options.url;
      return { page, context, reused: true };
    }, checkLogin: async () => ({ state: 'unknown', source: 'manual' }) },
    store: { getAccount: () => account, updateAccount() {}, addLog() {} },
    require: name => { assert.equal(name, './lib/qctt-entry'); return entry; },
    switchToQrTab: async () => '',
    accountMerge: { mergeDuplicates: async () => ({ merged: false }), responseFields: () => ({}) },
    decorate: value => value,
  });
  return { calls, async open(body = { entry: 'creator', qrcode: false }) {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ params: { id: account.id }, body }, res);
    return res.body;
  } };
}

(async () => {
  const login = fixture();
  const response = await login.open();
  assert.equal(response.navigation.requiresLogin, true);
  assert.equal(response.login.state, 'unknown');
  assert.equal(login.calls[0][1], entry.HOME_URL, 'creator entry preserves the authenticated session before resolving its backend');
  assert.equal(login.calls[1][1], entry.CREATOR_GATE_URL);

  const accounts = ['qctt-a', 'qctt-b'].map(id => fixture({ id,
    result: { status: 1, msg: 'https://www.qctt.cn/fixture/' + id + '?session=private' } }));
  const results = await Promise.all(accounts.map(f => f.open()));
  results.forEach(r => {
    assert.equal(r.navigation.kind, 'creator');
    assert.ok(!JSON.stringify(r).includes('session=private'), 'backend session URLs stay inside the account browser');
  });
  assert.ok(accounts[0].calls.some(call => call[0] === 'goto' && call[1].includes('qctt-a')));
  assert.ok(!accounts[0].calls.some(call => call[0] === 'goto' && call[1].includes('qctt-b')));

  const redirected = fixture({ result: { status: 1, msg: '/fixture/backend' }, landing: entry.LOGIN_URL });
  assert.equal((await redirected.open()).navigation.kind, 'login');
  for (const options of [{ requestOk: false }, { navigationOk: false }, { result: { status: 2, msg: '认证待处理' } }]) {
    await assert.rejects(fixture(options).open());
  }
  const manualLogin = fixture();
  assert.equal((await manualLogin.open({ entry: 'login', qrcode: false })).navigation, undefined);
  assert.equal(manualLogin.calls[0][1], entry.LOGIN_URL);
  assert.equal(manualLogin.calls.length, 1);
  const defaultEntry = fixture();
  assert.equal((await defaultEntry.open({ qrcode: false })).navigation.kind, 'login');
  assert.equal(defaultEntry.calls[0][1], entry.HOME_URL, 'default open resolves the creator entry without discarding an existing session');
  const other = fixture({ platform: 'netease' });
  assert.equal((await other.open()).navigation, undefined);
  assert.equal(other.calls.length, 1, 'other platforms retain their existing open behavior');
  console.log('PASS qctt entry: platform detection, account-bound routing, login fallback, certification/errors, URL boundaries and other platforms');
})().catch(error => { console.error(error); process.exitCode = 1; });
