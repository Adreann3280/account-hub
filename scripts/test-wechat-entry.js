'use strict';
// Pure fixtures only: no real accounts, browser operations, network or user tokens.
const assert = require('node:assert/strict');
const { LOGIN_URL, CONTENT_URL, resolveContentUrl, classifyUrl, redactUrl } = require('../lib/wechat-entry');
const ORIGIN = 'https://mp.weixin.qq.com';
const A = '111111111', B = '222222222';
const home = token => ORIGIN + '/cgi-bin/home?t=home/index&token=' + token;
const content = token => ORIGIN + '/cgi-bin/appmsgpublish?sub=list&token=' + token;
function contextFor(urls) {
  const context = { pages: () => pages, cookies() { throw Error('Never read cookies'); }, request: new Proxy({}, { get() { throw Error('Never request a remote API'); } }) };
  const pages = urls.map(url => ({ url: () => url, isClosed: () => false, context: () => context }));
  return context;
}
function expectsLogin(context) {
  const result = resolveContentUrl(context);
  assert.equal(result.kind, 'login');
  assert.equal(result.url, LOGIN_URL);
  assert.equal(result.requiresLogin, true);
  assert.equal(new URL(result.url).searchParams.has('token'), false);
}

assert.equal(new URL(LOGIN_URL).pathname, '/cgi-bin/loginpage');
assert.equal(new URL(CONTENT_URL).pathname, '/cgi-bin/appmsgpublish');
assert.equal(new URL(CONTENT_URL).searchParams.has('token'), false);
const accountA = contextFor([LOGIN_URL, home(A), content(A)]);
const accountB = contextFor([home(B)]);
for (const [context, token] of [[accountA, A], [accountB, B], [accountA, A]]) {
  const result = resolveContentUrl(context);
  const target = new URL(result.url);
  assert.equal(result.kind, 'official-content'); assert.equal(result.requiresLogin, false);
  assert.equal(target.origin, ORIGIN);
  assert.equal(target.pathname, '/cgi-bin/appmsgpublish');
  assert.deepEqual([...target.searchParams], [['sub', 'list'], ['begin', '0'], ['count', '10'], ['lang', 'zh_CN'], ['token', token]]);
}
expectsLogin(contextFor([home(A), home(B)]));
for (const ctx of [null, {}, { pages() { throw Error('closed'); } }, { pages: () => null }, contextFor([]), contextFor([LOGIN_URL])]) expectsLogin(ctx);
for (const token of ['', '0', '0000', '-123', 'abc', '12x', '1.2', '1e9', '9'.repeat(65)]) expectsLogin(contextFor([home(token)]));
for (const path of ['/cgi-bin/wx', '/wxamp/home', '/wxopen/home', '/s/fixture', '/cgi-bin/loginpage']) {
  expectsLogin(contextFor([ORIGIN + path + '?token=' + A]));
}
for (const origin of ['http://mp.weixin.qq.com', 'https://mp.weixin.qq.com.evil.test', 'https://evilmp.weixin.qq.com', 'https://evil.test', 'https://mp.weixin.qq.com:444', 'https://user:pass@mp.weixin.qq.com']) {
  const url = origin + '/cgi-bin/home?token=' + A;
  expectsLogin(contextFor([url])); assert.equal(classifyUrl(url), 'unknown');
}
for (const url of [home(A) + '&token=' + A, home(A) + '&token=' + B]) expectsLogin(contextFor([url]));
expectsLogin(contextFor([home(A), home('invalid')]));
const contextWithClosedPage = contextFor([home(A)]);
contextWithClosedPage.pages()[0].isClosed = () => true;
expectsLogin(contextWithClosedPage);
const wrongContext = { pages: () => accountA.pages() };
expectsLogin(wrongContext);
const canonical = resolveContentUrl(contextFor([home(A) + '&redirect_url=https://evil.test/&action=delete&sub=draft']));
assert.equal(new URL(canonical.url).searchParams.has('redirect_url'), false);
assert.equal(new URL(canonical.url).searchParams.has('action'), false);
assert.equal(new URL(canonical.url).searchParams.get('sub'), 'list');
assert.equal(classifyUrl(canonical.url), 'official-content');
assert.equal(classifyUrl(content(A)), 'official-content');
assert.equal(classifyUrl(ORIGIN + '/cgi-bin/appmsgpublish?sub=draft&token=' + A), 'unknown');
assert.equal(classifyUrl(ORIGIN + '/cgi-bin/appmsgpublish?sub=list'), 'unknown');
assert.equal(classifyUrl(content(A) + '&token=' + A), 'unknown');
assert.equal(classifyUrl(LOGIN_URL), 'login');
assert.equal(classifyUrl(ORIGIN + '/'), 'login');
for (const path of ['/cgi-bin/wx', '/wxamp/home', '/wxopen/home']) assert.equal(classifyUrl(ORIGIN + path), 'mini-program');
assert.equal(classifyUrl('not a URL'), 'unknown');
for (const raw of [content(A), content(A) + '&token=' + B, ORIGIN + '/?%74oken=' + A, ORIGIN + '/?TOKEN=' + A, ORIGIN + '/#token=' + A, 'goto failed: ' + content(A), 'goto failed: ' + ORIGIN + '/?%74oken=' + A]) {
  const redacted = redactUrl(raw);
  assert.ok(!redacted.includes(A) && !redacted.includes(B), 'token must never survive redaction');
}
const metadata = JSON.stringify({ reason: canonical.reason, url: redactUrl(canonical.url) });
assert.ok(!metadata.includes(A));
console.log('PASS wechat entry: isolated account contexts, canonical navigation, exact origin, missing/conflicting sessions, mini-program exclusions, redacted metadata; no real accounts touched');
