'use strict';
// Offline regression. Browser sessions, account writes, downloads and merge I/O are mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getPlatform } = require('../lib/platforms');
const { readIdentity } = require('../lib/qctt-profile');
const platform = getPlatform('qctt');
const readerSource = fs.readFileSync(path.join(__dirname, '../lib/qctt-profile.js'), 'utf8');
const profileSource = fs.readFileSync(path.join(__dirname, '../lib/profile.js'), 'utf8');
const homeUrl = 'https://www.qctt.cn/';

function fixture(options = {}) {
  const calls = { evaluations: 0, clock: 0, navigations: [], updates: [], downloads: [], closes: 0 };
  let currentUrl = options.url || homeUrl;
  const page = {
    url: () => currentUrl,
    goto: async url => { calls.navigations.push(url); currentUrl = options.landing || url; },
    waitForTimeout: async ms => { calls.clock += ms; },
    close: async () => { calls.closes++; },
    evaluate: async fn => {
      calls.evaluations++;
      if (options.evaluateError) throw Error('Fixture page unavailable');
      const root = {
        getAttribute: key => { assert.equal(key, 'data-id'); return options.id || ''; },
        querySelector: selector => {
          if (selector === 'a.username') return options.missingName ? null : {
            href: options.link || homeUrl + 'personalcenter/info', innerText: options.name ?? ' 星车场 ',
          };
          assert.equal(selector, 'a.avatar img');
          return options.missingAvatar ? null : { currentSrc: '', src: 'https://fixture.invalid/own-avatar.png' };
        },
      };
      const result = vm.runInNewContext('(' + fn.toString() + ')()', {
        URL, location: new URL(currentUrl), document: { querySelector: selector => {
          assert.equal(selector, '#userName', 'Feed authors such as 直播车市 must never be selected');
          return options.missingHeader || calls.evaluations < (options.readyAfter || 0) ? null : root;
        } },
      });
      if (options.redirectAfterRead) currentUrl = options.redirectAfterRead;
      return result;
    },
  };
  const readerSandbox = { module: { exports: {} }, URL,
    Date: { now: () => calls.clock }, require: name => {
      assert.equal(name, './qctt-entry'); return { HOME_URL: homeUrl };
    } };
  vm.runInNewContext(readerSource, readerSandbox);
  const account = { id: 'qctt-fixture', platform: 'qctt', nickname: '直播车市',
    platformProfile: { name: '直播车市', source: 'dom' } };
  const context = { newPage: async () => page, request: { get: async url => {
    calls.downloads.push(url); return { ok: () => false };
  } } };
  const configured = { ...platform, profile: { ...platform.profile, readFromPage: readerSandbox.module.exports.readIdentity } };
  const dependencies = {
    fs: new Proxy({}, { get: () => () => { throw Error('Real filesystem access forbidden'); } }), path,
    './store': { updateAccount: (_, patch) => { calls.updates.push(patch); Object.assign(account, patch); }, addLog() {} },
    './browser': { isRunning: () => true, sessions: new Map([[account.id, { context }]]) },
    './platforms': { getPlatform: () => configured },
    './account-merge': { mergeDuplicates: async () => ({ account, merged: false }), responseFields: () => ({}) },
  };
  const sandbox = { module: { exports: {} }, require: name => {
    assert.ok(name in dependencies, 'Unexpected dependency ' + name); return dependencies[name];
  } };
  vm.runInNewContext(profileSource, sandbox);
  return { account, calls, read: () => readerSandbox.module.exports.readIdentity(page),
    fetch: () => sandbox.module.exports.fetchProfile(account) };
}

(async () => {
  assert.equal(platform.profile.readFromPage, readIdentity);
  assert.equal(platform.profile.allowDom, false);
  assert.equal(platform.profile.pageUrl, homeUrl);
  const good = fixture({ id: '1234567890123456789' });
  const result = await good.fetch();
  assert.equal(result.ok, true);
  assert.equal(result.name, '星车场');
  assert.equal(result.id, '1234567890123456789');
  assert.equal(result.source, 'page-config');
  assert.equal(good.account.nickname, '星车场');
  assert.equal(good.account.platformProfile.name, '星车场');
  assert.deepEqual(good.calls.navigations, [homeUrl]);
  assert.deepEqual(good.calls.downloads, ['https://fixture.invalid/own-avatar.png']);
  assert.equal(good.calls.closes, 1);

  const partial = await fixture({ missingAvatar: true }).fetch();
  assert.equal(partial.ok, true);
  assert.equal(partial.name, '星车场');
  assert.equal(partial.id, '');
  assert.equal(partial.avatar, '');
  const another = await fixture({ name: '另一汽车账号' }).fetch();
  assert.equal(another.name, '另一汽车账号', 'Names must come from the account, without a hardcoded correction');
  const delayed = fixture({ readyAfter: 4 });
  assert.equal((await delayed.read()).name, '星车场');
  assert.equal(delayed.calls.evaluations, 4);

  for (const options of [{ missingHeader: true }, { missingName: true }, { name: ' ' },
    { link: homeUrl + 'news/123' }, { link: 'https://other.invalid/personalcenter/info' },
    { landing: homeUrl + 'login/' }, { landing: 'https://www.qctt.cn.evil.invalid/' },
    { landing: 'https://other.invalid/' }, { evaluateError: true },
    { redirectAfterRead: homeUrl + 'login/' }]) {
    const bad = fixture(options);
    const failure = await bad.fetch();
    assert.equal(failure.ok, false, JSON.stringify(options));
    assert.equal(bad.calls.updates.length, 0);
    assert.equal(bad.calls.downloads.length, 0);
    assert.equal(bad.account.platformProfile.name, '直播车市');
    assert.equal(bad.calls.closes, 1);
    assert.ok(bad.calls.evaluations < 30, 'Identity polling must finish within its timeout');
  }
  console.log('PASS qctt identity: own header name/avatar, stored-name correction, delayed rendering, missing identity, redirects and feed-author exclusion');
})().catch(error => { console.error(error); process.exitCode = 1; });
