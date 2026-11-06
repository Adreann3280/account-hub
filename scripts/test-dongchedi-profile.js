'use strict';
// Isolated regression: browser, requests, avatars, account writes and merges are mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PROFILE_URL, parseProfile, readIdentity } = require('../lib/dongchedi');
const { getPlatform } = require('../lib/platforms');
const platform = getPlatform('dongchedi');
const source = fs.readFileSync(path.join(__dirname, '../lib/profile.js'), 'utf8');
const creatorUrl = 'https://mp.dcdapp.com/profile_v2/';
const response = { status: 0, data: {
  user: { screen_name: ' 测试懂车号 ', id: '1234567890123456789', https_avatar_url: '//fixture.invalid/creator.jpg' },
  media: { name: '不能使用的媒体字段', id: '999', avatar_url: 'https://fixture.invalid/wrong.jpg' },
  recommendations: [{ screen_name: '推荐作者', https_avatar_url: 'https://fixture.invalid/feed.jpg' }],
} };

function pageFixture(json, options = {}) {
  const calls = { evaluates: 0, fetches: 0, navigations: [], closes: 0 };
  let currentUrl = options.url || creatorUrl;
  const page = {
    url: () => currentUrl,
    goto: async url => { calls.navigations.push(url); currentUrl = url; },
    waitForTimeout: async () => {},
    close: async () => { calls.closes++; },
    evaluate: async fn => {
      calls.evaluates++;
      if (options.evaluateError) throw Error('Fixture browser context unavailable');
      return vm.runInNewContext('(' + fn.toString() + ')()', {
        location: new URL(options.innerUrl || currentUrl),
        AbortController, setTimeout, clearTimeout,
        fetch: async (url, init) => {
          calls.fetches++;
          assert.equal(url, '/motor/mp_index/api/user/info');
          assert.equal(init.credentials, 'include');
          assert.equal(init.headers.accept, 'application/json');
          return { ok: !options.httpError, json: async () => json };
        },
        // No document is supplied: generic DOM scraping fails the fixture.
      });
    },
  };
  return { page, calls };
}

async function fetchFixture(json, options = {}) {
  const calls = { newPages: 0, updates: [], downloads: [], requests: [], existingNavigations: 0, existingCloses: 0 };
  const fallback = pageFixture(options.pageJson === undefined ? null : options.pageJson, options);
  const existing = {
    goto: async () => { calls.existingNavigations++; throw Error('Existing editor must not navigate'); },
    close: async () => { calls.existingCloses++; throw Error('Existing editor must not close'); },
  };
  const context = {
    pages: () => [existing],
    newPage: async () => { calls.newPages++; return fallback.page; },
    request: { get: async url => {
      calls.requests.push(url);
      if (url === PROFILE_URL) return { ok: () => !options.httpError, status: () => options.httpError ? 500 : 200, json: async () => json };
      if (url === platform.verify.url) return { status: () => 200, json: async () => ({ has_login: false }) };
      calls.downloads.push(url);
      return { ok: () => false }; // Never write an avatar file.
    } },
  };
  const account = { id: 'fixture-dongchedi', platform: 'dongchedi', nickname: '旧昵称' };
  const dependencies = {
    fs: new Proxy({}, { get: () => () => { throw Error('Filesystem operations forbidden'); } }), path,
    './platforms': { getPlatform: () => platform },
    './browser': { isRunning: () => true, sessions: new Map([[account.id, { context }]]) },
    './store': { updateAccount: (_, patch) => calls.updates.push(patch), addLog() {} },
    './account-merge': {
      mergeDuplicates: async () => ({ merged: false, account, mergedAccountIds: [] }),
      responseFields: () => ({ merged: false, mergedAccountIds: [] }),
    },
  };
  const sandbox = { module: { exports: {} }, require: id => {
    assert.ok(id in dependencies, 'Unexpected dependency: ' + id);
    return dependencies[id];
  } };
  vm.runInNewContext(source, sandbox, { filename: 'lib/profile.js' });
  const result = await sandbox.module.exports.fetchProfile(account);
  assert.equal(calls.existingNavigations, 0);
  assert.equal(calls.existingCloses, 0);
  assert.equal(fallback.calls.closes, calls.newPages, 'Disposable identity tabs must close');
  return { result, calls, fallback };
}

(async () => {
  assert.equal(platform.profile.url, PROFILE_URL);
  assert.equal(platform.profile.parse, parseProfile);
  assert.equal(platform.profile.readFromPage, readIdentity);
  assert.equal(platform.profile.pageUrl, creatorUrl);
  assert.equal(platform.profile.allowDom, false);
  assert.deepEqual(parseProfile(response), { name: '测试懂车号', id: '1234567890123456789', avatar: 'https://fixture.invalid/creator.jpg' });
  for (const marker of [{ status: 'success' }, { message: 'success' }]) {
    assert.equal(parseProfile({ ...marker, data: response.data }).name, '测试懂车号');
  }
  const good = await fetchFixture(response);
  assert.equal(good.result.ok, true);
  assert.equal(good.result.name, '测试懂车号');
  assert.equal(good.result.id, '1234567890123456789');
  assert.equal(good.result.source, 'profile-api');
  assert.equal(good.calls.newPages, 0, 'Complete API identity must not open a page');
  assert.equal(good.calls.updates[0].nickname, '测试懂车号');
  assert.deepEqual(good.calls.downloads, ['https://fixture.invalid/creator.jpg']);

  const invalid = [null, {}, [], { status: 1, data: response.data }, { status: '0', data: response.data },
    { status: 0, data: { media: response.data.media } }, { status: 0, data: { user: [] } },
    { status: 0, data: { user: { screen_name: {}, id: {}, https_avatar_url: {} } } },
    { status: 0, data: { user: { screen_name: 'bad\nname', id: '123' } } },
    { status: 0, data: { user: { screen_name: 'x'.repeat(101), id: '123' } } },
    { status: 0, data: { user: { https_avatar_url: 'https://fixture.invalid/avatar-only.jpg' } } }];
  for (const json of invalid) {
    assert.equal(parseProfile(json), null);
    const bad = await fetchFixture(json);
    assert.equal(bad.result.ok, false);
    assert.equal(bad.calls.updates.length, 0);
    assert.equal(bad.calls.downloads.length, 0);
    assert.equal(bad.fallback.calls.fetches, 1, 'Only the own-user API may be retried in the page');
  }
  for (const avatar of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://name:secret@fixture.invalid/a.jpg', 'https://fixture.invalid/a b.jpg', {}]) {
    const partial = parseProfile({ status: 0, data: { user: { screen_name: '部分身份', https_avatar_url: avatar } } });
    assert.equal(partial.name, '部分身份');
    assert.equal(partial.avatar, '');
  }
  assert.deepEqual(parseProfile({ status: 0, data: { user: { id: 123 } } }), { name: '', id: '123', avatar: '' });
  const badHttp = await fetchFixture(response, { httpError: true, pageJson: response });
  assert.equal(badHttp.result.ok, false);
  assert.equal(badHttp.calls.updates.length, 0);
  const pageFallback = await fetchFixture(null, { pageJson: response });
  assert.equal(pageFallback.result.name, '测试懂车号');
  assert.equal(pageFallback.result.source, 'page-config');
  assert.deepEqual(pageFallback.fallback.calls.navigations, [creatorUrl]);
  const partialFallback = await fetchFixture({ status: 0, data: { user: { screen_name: '接口昵称', id: '1234567890123456789' } } }, { pageJson: response });
  assert.equal(partialFallback.result.name, '接口昵称');
  assert.equal(partialFallback.result.avatar, 'https://fixture.invalid/creator.jpg');
  for (const url of ['https://mp.dcdapp.com/entrance/', 'https://mp.dcdapp.com/profile_v20/', 'https://mp.dcdapp.com.evil.invalid/profile_v2/', 'https://example.invalid/profile_v2/']) {
    const gated = pageFixture(response, { url });
    assert.equal(await readIdentity(gated.page), null);
    assert.equal(gated.calls.evaluates, 0);
  }
  const redirected = pageFixture(response, { innerUrl: 'https://mp.dcdapp.com/entrance/' });
  assert.equal(await readIdentity(redirected.page), null);
  assert.equal(redirected.calls.fetches, 0, 'A redirect during evaluation must not read another page identity');
  assert.equal(await readIdentity(pageFixture(response, { evaluateError: true }).page), null);
  console.log('PASS: Dongchedi explicit current-user identity, HTTPS avatar, error/HTTP rejection, same-origin API fallback, no DOM guesses and existing editor preservation; all I/O mocked.');
})().catch(error => { console.error(error); process.exitCode = 1; });
