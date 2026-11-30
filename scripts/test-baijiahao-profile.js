'use strict';
// Offline regression: no real accounts, network, browser profiles or store writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getPlatform } = require('../lib/platforms');
const { parseProfile } = require('../lib/baijiahao');
const platform = getPlatform('baijiahao');
const response = { errno: 0, data: { user: { name: '测试创作者', id: 123456,
  avatar: '//pic.rmb.bdstatic.com/bjh/user/fixture.jpeg' } } };

async function fetchFixture(json, status = 200) {
  const calls = { updates: [], downloads: [], pages: 0, merges: [] };
  const context = {
    newPage: async () => { calls.pages++; throw Error('Recommendation DOM must never be used'); },
    request: { get: async url => {
      if (url === platform.profile.url) return { ok: () => status === 200, status: () => status, json: async () => json };
      calls.downloads.push(url);
      return { ok: () => false }; // No files written; retain the normalized remote URL.
    } },
  };
  const dependencies = {
    fs: {}, path,
    './platforms': { getPlatform: () => platform },
    './browser': { isRunning: () => true, sessions: new Map([['fixture', { context }]]) },
    './store': { updateAccount: (_, patch) => calls.updates.push(patch), addLog() {}, getAccount: () => null },
    /* 身份写回后 lib/profile.js 会合并重复账号（账号库里同一个人只留一条）。
     * 这个用例只验证昵称/头像/站内号的解析，永远只有一个账号，所以打桩成「没有重复」。 */
    './account-merge': {
      mergeDuplicates: async (accId) => { calls.merges.push(accId); return { account: null, merged: false, mergedAccountIds: [] }; },
      responseFields: () => ({ duplicate: false, merged: false, mergedAccountIds: [] }),
    },
  };
  const sandbox = { module: { exports: {} }, require: id => {
    assert.ok(id in dependencies, 'Unexpected dependency: ' + id);
    return dependencies[id];
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/profile.js'), 'utf8'), sandbox);
  const result = await sandbox.module.exports.fetchProfile({ id: 'fixture', platform: 'baijiahao', nickname: '推荐作者' });
  assert.equal(calls.pages, 0);
  return { result, calls };
}

(async () => {
  const good = await fetchFixture(response);
  assert.equal(good.result.ok, true);
  assert.equal(good.result.name, '测试创作者');
  assert.equal(good.result.id, '123456');
  assert.equal(good.result.source, 'profile-api');
  assert.equal(good.calls.updates[0].nickname, '测试创作者');
  /* 身份写回之后一定会走一次重复合并；失败/无身份的分支不该走到那一步 */
  assert.deepEqual(good.calls.merges, ['fixture']);
  assert.deepEqual(good.calls.downloads, ['https://pic.rmb.bdstatic.com/bjh/user/fixture.jpeg']);
  assert.equal(platform.verify.parse(response).profile.name, '测试创作者');
  for (const json of [null, {}, { errno: 1, data: response.data }, { errno: 0, data: { name: '推荐作者', avatar: 'https://fixture.invalid/wrong.png' } },
    { errno: 0, data: { user: [] } }, { errno: 0, data: { user: { name: {}, id: {}, avatar: {} } } }]) {
    assert.equal(parseProfile(json), null);
    assert.equal(platform.verify.parse(json), null);
    const bad = await fetchFixture(json);
    assert.equal(bad.result.ok, false);
    assert.equal(bad.calls.updates.length, 0);
    assert.equal(bad.calls.downloads.length, 0);
    assert.equal(bad.calls.merges.length, 0);
  }
  const badHttp = await fetchFixture(response, 500);
  assert.equal(badHttp.result.ok, false);
  assert.equal(badHttp.calls.updates.length, 0);
  const partial = await fetchFixture({ errno: '0', data: { user: { name: '部分身份', avatar: 'javascript:wrong' } } });
  assert.equal(partial.result.name, '部分身份');
  assert.equal(partial.result.avatar, '');
  assert.equal(parseProfile({ errno: 0, data: { user: { id: 1, avatar_unify: '//fixture.invalid/a.jpg' } } }).avatar, 'https://fixture.invalid/a.jpg');
  console.log('PASS: Baijiahao nested creator identity, HTTPS avatar, error/HTTP rejection, partial identity and no recommendation DOM fallback; all I/O mocked.');
})().catch(error => { console.error(error); process.exitCode = 1; });
