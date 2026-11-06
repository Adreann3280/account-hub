'use strict';
// Execute the real route handler against in-memory accounts/pages only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const entry = require('../lib/wechat-entry');
const A = '111111111', B = '222222222';
const home = token => 'https://mp.weixin.qq.com/cgi-bin/home?token=' + token;
const content = token => 'https://mp.weixin.qq.com/cgi-bin/appmsgpublish?sub=list&begin=0&count=10&token=' + token + '&lang=zh_CN';
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf("app.post('/api/accounts/:id/open'");
const end = source.indexOf("\napp.post('/api/accounts/:id/close'", start);
assert.ok(start >= 0 && end > start);
const route = source.slice(start, end);

function fixture(options = {}) {
  const account = { id: 'wechat-fixture', platform: options.platform || 'wechat' };
  let current = options.initial || entry.LOGIN_URL, waits = 0;
  const calls = [], logs = [];
  const page = { url: () => current, context: () => context, isClosed: () => false,
    waitForLoadState: async () => {}, waitForTimeout: async () => { if (options.delayedLanding && ++waits >= 3) current = options.delayedLanding; },
    goto: async url => { calls.push(['goto', url]); if (options.gotoFailure) throw Error('Navigation failed ' + url); current = url; },
  };
  const context = { pages: () => [page] };
  // This other account's token must never be selected.
  const otherContext = { pages: () => [{ url: () => home(B) }] };
  const browser = {
    sessions: new Map([['wechat-fixture', { context }], ['other-account', { context: otherContext }]]),
    open: async (acc, args) => { calls.push(['open', args.url]); current = options.landing || args.url; return { reused: true, context, page }; },
    checkLogin: async () => ({ state: 'unknown', source: 'manual', reason: 'manual fixture' }),
  };
  let handler;
  vm.runInNewContext(route, {
    app: { post: (url, fn) => { handler = fn; } }, wrap: fn => fn, browser,
    store: { getAccount: () => account, updateAccount() {}, addLog: (...args) => logs.push(args) },
    getPlatform: () => ({ loginUrl: entry.LOGIN_URL, homeUrl: entry.LOGIN_URL }),
    require: id => { assert.equal(id, './lib/wechat-entry'); return entry; },
    switchToQrTab: async () => '',
    accountMerge: { mergeDuplicates: async () => ({ merged: false }), responseFields: () => ({}) },
    decorate: value => value,
  });
  return { calls, logs, async open(body = { qrcode: false }) {
    const response = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ params: { id: account.id }, body }, response);
    return response;
  } };
}

(async () => {
  const existing = fixture({ initial: home(A) });
  const response = await existing.open();
  assert.equal(response.body.ok, true);
  assert.equal(response.body.navigation.kind, 'official-content');
  assert.equal(new URL(existing.calls[0][1]).searchParams.get('token'), A);
  assert.ok(!JSON.stringify(response.body).includes(A)); assert.ok(!JSON.stringify(existing.logs).includes(A));
  assert.ok(!existing.calls.some(call => call[1].includes(B)), 'never navigate with another account token');

  const pasted = fixture({ initial: home(A) });
  const pasteResponse = await pasted.open({ url: content(B), qrcode: false });
  assert.equal(pasteResponse.code, 200);
  assert.equal(new URL(pasted.calls[0][1]).searchParams.get('token'), A, 'replace pasted token with selected account session');
  assert.ok(!pasted.calls.some(call => call[1].includes(B)));
  for (const url of ['https://mp.weixin.qq.com/cgi-bin/wx', 'https://evil.test/cgi-bin/appmsgpublish?sub=list&token=' + B]) {
    const invalid = fixture({ initial: home(A) });
    assert.equal((await invalid.open({ url })).code, 400);
    assert.equal(invalid.calls.length, 0, 'reject a wrong requested entry before opening');
  }

  const fresh = fixture(); const login = await fresh.open();
  assert.equal(login.body.navigation.requiresLogin, true);
  assert.equal(login.body.navigation.kind, 'login');
  assert.equal(login.body.login.state, 'unknown', 'a URL alone does not prove authentication');

  for (const landing of ['https://mp.weixin.qq.com/cgi-bin/wx', 'https://mp.weixin.qq.com/wxamp/home', 'about:blank', 'https://evil.test/cgi-bin/appmsgpublish?sub=list&token=' + A]) {
    const f = fixture({ landing }); const result = await f.open({ url: content(A), qrcode: false });
    assert.equal(result.code, 502, landing); assert.equal(result.body.ok, false);
    assert.ok(!JSON.stringify(result.body).includes(A)); assert.ok(!JSON.stringify(f.logs).includes(A));
  }
  const redirected = fixture({ initial: home(A), delayedLanding: 'https://mp.weixin.qq.com/cgi-bin/wx' });
  assert.equal((await redirected.open()).code, 502, 'late mini-program redirect cannot be reported as success');
  const failed = fixture({ initial: home(A), landing: home(A), gotoFailure: true });
  const failure = await failed.open();
  assert.equal(failure.code, 502); assert.ok(!JSON.stringify(failure.body).includes(A));

  const generic = fixture({ platform: 'netease' });
  const original = await generic.open({ qrcode: false });
  assert.equal(original.body.ok, true); assert.equal(original.body.navigation, undefined, 'other platforms retain current behavior');
  console.log('PASS open route: same-account token, actual landing, login fallback, mini-program/foreign/error rejection, delayed redirects, redaction, other platforms');
})().catch(error => { console.error(error); process.exitCode = 1; });
