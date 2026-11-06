'use strict';
// Offline regression: isolated page/API fixtures; no real account/profile/store I/O.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PROFILE_URL, parseProfile, parseVerification, readIdentity } = require('../lib/autohome-profile');
const { getPlatform } = require('../lib/platforms');

const response = { returncode: 0, result: { userid: 123456, nickname: ' 测试车家号 ',
  role: 2, headimage: '//i2.autoimg.cn/userscenter/fixture.jpg' } };
const expected = { name: '测试车家号', id: '123456', avatar: 'https://i2.autoimg.cn/userscenter/fixture.jpg' };

async function pageFixture(json, options = {}) {
  const calls = [];
  const page = {
    url: () => options.url || 'https://creator.autohome.com.cn/web/home',
    evaluate: async (fn, args) => {
      const sandbox = {
        location: new URL(options.innerUrl || page.url()),
        localStorage: { getItem: key => { assert.equal(key, '__CREATRO_OA_TOKEN__'); return options.token || null; } },
        AbortController, setTimeout, clearTimeout,
        fetch: async (url, config) => {
          calls.push({ url, config });
          if (options.error) throw Error('Network fixture');
          return { ok: options.status === undefined || options.status === 200, json: async () => json };
        },
      };
      const evaluate = vm.runInNewContext('(' + fn.toString() + ')', sandbox);
      return evaluate(args);
    },
  };
  return { profile: await readIdentity(page, { timeout: 100 }), calls };
}

async function fetchFixture(json, status = 200) {
  const platform = getPlatform('autohome');
  const calls = { updates: [], downloads: [], pages: 0 };
  const context = {
    newPage: async () => { calls.pages++; throw Error('No generic homepage DOM'); },
    request: { get: async url => {
      if (url === PROFILE_URL) return { ok: () => status === 200, status: () => status, json: async () => json };
      calls.downloads.push(url);
      return { ok: () => false };
    } },
  };
  const account = { id: 'autohome-fixture', platform: 'autohome', nickname: '错误的推荐作者' };
  const dependencies = {
    fs: {}, path,
    './platforms': { getPlatform: () => platform },
    './browser': { isRunning: () => true, sessions: new Map([[account.id, { context }]]) },
    './store': { updateAccount: (_, patch) => calls.updates.push(patch), addLog() {}, getAccount: () => account },
    './account-merge': { mergeDuplicates: async () => ({ account }), responseFields: () => ({}) },
  };
  const sandbox = { module: { exports: {} }, require: id => {
    assert.ok(id in dependencies, 'Unexpected dependency: ' + id);
    return dependencies[id];
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/profile.js'), 'utf8'), sandbox);
  return { result: await sandbox.module.exports.fetchProfile(account), calls };
}

(async () => {
  assert.deepEqual(parseProfile(response), expected);
  assert.equal(parseVerification(response).verdict, 'in');
  assert.equal(parseVerification({ returncode: 401, result: response.result }).verdict, 'out');
  assert.equal(parseVerification({ returncode: 403, result: response.result }).verdict, 'out');
  assert.equal(parseProfile({ returncode: '0', result: { userid: '42', nickname: '部分身份', headimage: 'javascript:bad' } }).avatar, '');
  for (const json of [null, {}, [], { returncode: 500, result: response.result },
    { returncode: 0, success: false, result: response.result }, { returncode: 0, result: [] },
    { returncode: 0, data: { nickname: '推荐作者', userid: '9', headimage: 'https://fixture.invalid/wrong.jpg' } },
    { returncode: 0, result: { userName: '推荐作者', id: 9, avatar: 'https://fixture.invalid/wrong.jpg' } },
    { returncode: 0, result: { nickname: {}, userid: {}, headimage: {} } }]) assert.equal(parseProfile(json), null);
  for (const headimage of [{}, 'javascript:bad', 'data:image/png;base64,AAAA', 'https://user:password@fixture.invalid/a.jpg']) {
    assert.equal(parseProfile({ ...response, result: { ...response.result, headimage } }).avatar, '');
  }
  const page = await pageFixture(response, { token: 'fixture-only-token' });
  assert.deepEqual(page.profile, expected);
  assert.equal(page.calls.length, 1);
  assert.equal(page.calls[0].url, PROFILE_URL);
  assert.equal(page.calls[0].config.credentials, 'include');
  assert.equal(page.calls[0].config.headers.Authorization, 'fixture-only-token');
  assert.ok(page.calls[0].config.signal instanceof AbortSignal);
  assert.equal((await pageFixture(response, { status: 500 })).profile, null);
  assert.equal((await pageFixture(response, { error: true })).profile, null);
  assert.equal((await pageFixture({ returncode: 401 })).profile, null);
  for (const url of ['https://chejiahao.autohome.com.cn/', 'https://creator.autohome.com.cn.evil.invalid/web/home',
    'https://creator.autohome.com.cn/web-login', 'https://account.autohome.com.cn/']) {
    const wrong = await pageFixture(response, { url });
    assert.equal(wrong.profile, null); assert.equal(wrong.calls.length, 0);
  }
  const redirected = await pageFixture(response, { innerUrl: 'https://account.autohome.com.cn/' });
  assert.equal(redirected.profile, null); assert.equal(redirected.calls.length, 0);

  const platform = getPlatform('autohome');
  assert.equal(platform.profile.url, PROFILE_URL);
  assert.equal(platform.profile.allowDom, false);
  assert.equal(platform.profile.readFromPage, readIdentity);
  const good = await fetchFixture(response);
  assert.equal(good.result.ok, true);
  assert.equal(good.result.name, expected.name);
  assert.equal(good.result.id, expected.id);
  assert.equal(good.result.avatar, expected.avatar);
  assert.equal(good.calls.updates[0].nickname, expected.name);
  assert.equal(good.calls.pages, 0);
  assert.deepEqual(good.calls.downloads, [expected.avatar]);
  for (const [json, status] of [[{ returncode: 401, result: response.result }, 200], [response, 500],
    [{ returncode: 0, data: { nickname: '推荐作者', userid: '99' } }, 200]]) {
    const bad = await fetchFixture(json, status);
    assert.equal(bad.result.ok, false);
    assert.equal(bad.calls.updates.length, 0);
    assert.equal(bad.calls.downloads.length, 0);
  }
  console.log('PASS: Autohome creator identity API, exact fields, same-origin page fetch, HTTP/auth/error rejection, no recommendation DOM; all I/O mocked.');
})().catch(error => { console.error(error); process.exitCode = 1; });
