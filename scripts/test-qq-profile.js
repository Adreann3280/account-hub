'use strict';
// Offline regression: all browser, request, account, merge and avatar I/O is mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseIdentity, readIdentity } = require('../lib/qq-profile');
const { getPlatform } = require('../lib/platforms');
const platform = getPlatform('qq');
const readerSource = fs.readFileSync(path.join(__dirname, '../lib/qq-profile.js'), 'utf8');
const profileSource = fs.readFileSync(path.join(__dirname, '../lib/profile.js'), 'utf8');
const creatorUrl = 'https://om.qq.com/';
const identity = { mediaName: ' 测试企鹅号 ', mediaId: '1234567890123456789',
  header: '//fixture.invalid/creator.jpg', nick: 'QQ登录昵称', nickname: '推荐作者' };

function pageFixture(user, options = {}) {
  const calls = { evaluates: 0, waits: [], navigations: [], closes: 0, clock: 0 };
  let currentUrl = options.url || creatorUrl;
  const page = {
    url: () => currentUrl,
    goto: async url => {
      calls.navigations.push(url);
      if (options.navigationError) throw Error('Fixture navigation failed');
      currentUrl = options.landedUrl || url;
    },
    waitForTimeout: async ms => { calls.waits.push(ms); calls.clock += ms; },
    close: async () => { calls.closes++; },
    evaluate: async fn => {
      calls.evaluates++;
      if (options.evaluateError) throw Error('Fixture evaluation failed');
      const currentUser = options.readyAfter && calls.evaluates < options.readyAfter ? null : user;
      const result = vm.runInNewContext('(' + fn.toString() + ')()', {
        location: new URL(options.innerUrl || currentUrl),
        window: { g_userInfo: currentUser },
        URL,
        // Deliberately omit document: selectors, avatar siblings and feed authors are not identity.
      });
      if (options.redirectAfterEvaluate) currentUrl = options.redirectAfterEvaluate;
      return result;
    },
  };
  const readerSandbox = { module: { exports: {} }, URL, Date: { now: () => calls.clock } };
  vm.runInNewContext(readerSource, readerSandbox, { filename: 'lib/qq-profile.js' });
  return { page, calls, read: opts => readerSandbox.module.exports.readIdentity(page, opts),
    readFromPage: readerSandbox.module.exports.readIdentity };
}

async function fetchFixture(user, options = {}) {
  const calls = { newPages: 0, browserOpens: 0, browserCloses: 0, updates: [], downloads: [],
    existingNavigations: 0, existingCloses: 0, merges: 0 };
  const fixture = pageFixture(user, options);
  const account = { id: 'fixture-qq', platform: 'qq', nickname: '保留原昵称',
    platformProfile: { name: '保留原昵称', id: 'previous-id' } };
  const existing = {
    goto: async () => { calls.existingNavigations++; throw Error('Existing editor must not navigate'); },
    close: async () => { calls.existingCloses++; throw Error('Existing editor must not close'); },
  };
  const context = {
    pages: () => [existing],
    cookies: () => { throw Error('Cookie access forbidden'); },
    newPage: async () => { calls.newPages++; return fixture.page; },
    request: { get: async url => {
      calls.downloads.push(url);
      assert.equal(url, 'https://fixture.invalid/creator.jpg', 'Only the selected creator avatar may be requested');
      return { ok: () => false }; // No download or file write can succeed.
    } },
  };
  const configured = { ...platform, profile: { ...platform.profile, readFromPage: fixture.readFromPage } };
  const dependencies = {
    fs: new Proxy({}, { get: () => () => { throw Error('Filesystem operations forbidden'); } }), path,
    './platforms': { getPlatform: () => configured },
    './browser': {
      isRunning: () => !options.temporaryContext,
      sessions: new Map([[account.id, { context }]]),
      open: async (_, opts) => { calls.browserOpens++; assert.equal(opts.headless, true); },
      close: async () => { calls.browserCloses++; },
    },
    './store': { updateAccount: (_, patch) => { calls.updates.push(patch); Object.assign(account, patch); }, addLog() {} },
    './account-merge': {
      mergeDuplicates: async () => { calls.merges++; return { merged: false, account, mergedAccountIds: [] }; },
      responseFields: () => ({ merged: false, mergedAccountIds: [] }),
    },
  };
  const sandbox = { module: { exports: {} }, require: id => {
    assert.ok(id in dependencies, 'Unexpected dependency: ' + id);
    return dependencies[id];
  } };
  vm.runInNewContext(profileSource, sandbox, { filename: 'lib/profile.js' });
  const result = await sandbox.module.exports.fetchProfile(account);
  assert.equal(calls.existingNavigations, 0, 'Existing account pages must retain their content');
  assert.equal(calls.existingCloses, 0, 'Existing account pages must stay open');
  assert.equal(fixture.calls.closes, calls.newPages, 'Temporary identity tabs must close');
  return { result, calls, fixture, account };
}

(async () => {
  assert.equal(platform.profile.readFromPage, readIdentity);
  assert.equal(platform.profile.allowDom, false);
  assert.equal(platform.profile.pageUrl, creatorUrl);
  assert.equal(platform.profile.url, undefined, 'No guessed authenticated endpoint');
  assert.deepEqual(parseIdentity(identity), { name: '测试企鹅号', id: identity.mediaId,
    avatar: 'https://fixture.invalid/creator.jpg' });
  assert.equal(parseIdentity({ mediaName: 'A', mediaId: 123 }).name, 'A',
    'A legitimate short creator name must work when it comes from the own-user config');
  assert.equal(parseIdentity({ mediaName: '创作者', mediaId: 'creator_123' }).id, 'creator_123',
    'String creator IDs are opaque and must retain their exact value');

  const good = await fetchFixture(identity);
  assert.equal(good.result.ok, true);
  assert.equal(good.result.name, '测试企鹅号', 'Use mediaName, never nick or recommendation text');
  assert.equal(good.result.id, identity.mediaId, 'Large string IDs must not lose precision');
  assert.equal(good.result.source, 'page-config');
  assert.equal(good.calls.updates[0].nickname, '测试企鹅号');
  assert.equal(good.calls.updates[0].platformProfile.name, '测试企鹅号');
  assert.equal(good.calls.merges, 1);
  assert.deepEqual(good.calls.downloads, ['https://fixture.invalid/creator.jpg']);
  assert.deepEqual(good.fixture.calls.navigations, [creatorUrl]);

  // A missing creator config must not be replaced with a generic DOM guess such as "A".
  const invalid = [null, {}, [], { name: 'A', id: '123', avatar: 'https://fixture.invalid/wrong.jpg' },
    { nick: 'QQ登录昵称', mediaId: '123', header: identity.header },
    { mediaName: '创作者', header: identity.header }, { mediaName: ' ', mediaId: '123' },
    { mediaName: {}, mediaId: '123' }, { mediaName: 7, mediaId: '123' },
    ...['', '0', '000', '-1', 'null', 'undefined', 'NaN', {}, [], 0, -1, NaN,
      Number.MAX_SAFE_INTEGER + 1].map(mediaId => ({ mediaName: '创作者', mediaId, header: identity.header }))];
  for (const user of invalid) {
    assert.equal(parseIdentity(user), null);
    const bad = await fetchFixture(user);
    assert.equal(bad.result.ok, false);
    assert.equal(bad.calls.updates.length, 0, 'Failed identity must not overwrite a saved nickname');
    assert.equal(bad.account.nickname, '保留原昵称');
    assert.equal(bad.account.platformProfile.name, '保留原昵称');
    assert.equal(bad.calls.downloads.length, 0);
    assert.equal(bad.calls.merges, 0);
    assert.ok(bad.fixture.calls.evaluates < 30, 'Identity polling must be bounded');
  }

  for (const header of ['', {}, 'javascript:alert(1)', 'data:image/png;base64,AAAA',
    'https://name:secret@fixture.invalid/avatar.jpg']) {
    const partial = await fetchFixture({ ...identity, header });
    assert.equal(partial.result.ok, true, 'A missing avatar must not discard a reliable name');
    assert.equal(partial.result.name, '测试企鹅号');
    assert.equal(partial.result.avatar, '');
    assert.equal(partial.calls.downloads.length, 0);
  }

  for (const url of ['https://om.qq.com/userAuth/index', 'https://om.qq.com/userAuth/',
    'https://om.qq.com/login', 'https://om.qq.com/signin', 'https://passport.qq.com/',
    'https://om.qq.com.evil.invalid/', 'https://evil.invalid/om.qq.com/',
    'http://om.qq.com/', 'https://name:secret@om.qq.com/']) {
    const gated = pageFixture(identity, { url });
    assert.equal(await gated.read(), null, url);
    assert.equal(gated.calls.evaluates, 0, 'Do not evaluate login or foreign pages');
  }
  for (const innerUrl of ['https://om.qq.com/userAuth/index', 'https://om.qq.com.evil.invalid/']) {
    const redirected = pageFixture(identity, { innerUrl });
    assert.equal(await redirected.read({ timeout: 0 }), null,
      'A redirect during evaluation must not read the wrong page identity');
  }
  const afterReadRedirect = pageFixture(identity, { redirectAfterEvaluate: 'https://evil.invalid/' });
  assert.equal(await afterReadRedirect.read({ timeout: 0 }), null);
  const delayed = pageFixture(identity, { readyAfter: 3 });
  assert.equal((await delayed.read()).name, '测试企鹅号');
  assert.equal(delayed.calls.evaluates, 3, 'Wait for delayed own-user config');
  for (const options of [{ evaluateError: true }, { navigationError: true },
    { landedUrl: 'https://om.qq.com/userAuth/index' }]) {
    const failed = await fetchFixture(identity, options);
    assert.equal(failed.result.ok, false);
    assert.equal(failed.calls.updates.length, 0);
    assert.equal(failed.calls.downloads.length, 0);
  }
  const temporary = await fetchFixture(identity, { temporaryContext: true });
  assert.equal(temporary.calls.browserOpens, 1);
  assert.equal(temporary.calls.browserCloses, 1);

  // Only explicitly selected public identity fields may cross the page boundary.
  const selected = new Proxy(identity, { get(target, key) {
    assert.ok(['mediaName', 'mediaId', 'header'].includes(key), 'Unexpected own-user field: ' + String(key));
    return target[key];
  } });
  assert.equal((await pageFixture(selected).read()).name, '测试企鹅号');
  console.log('PASS: Penguin own-creator config, no placeholder/QQ nickname guesses, exact creator IDs, delayed identity, login/foreign-page rejection, old-name preservation and temporary-tab cleanup; all I/O mocked.');
})().catch(error => { console.error(error); process.exitCode = 1; });
