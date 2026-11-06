'use strict';
// Temporary account store and avatar files only; all network/browser work mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-profile-avatar-cache-'));
process.env.AH_DATA_DIR = tmp;
const store = require('../lib/store');
const source = fs.readFileSync(path.join(__dirname, '../lib/profile.js'), 'utf8');
const avatarUrl = 'https://fixture.invalid/avatar';
const platform = { id: 'fixture', homeUrl: 'https://fixture.invalid/', profile: {
  url: 'https://fixture.invalid/profile', name: 'name', id: 'id', avatar: 'avatar', allowDom: false,
} };

async function fetchFixture(account, identity, reply = {}) {
  const calls = { bodies: 0, downloads: 0 };
  const context = {
    newPage: async () => { throw Error('DOM is forbidden in this test'); },
    request: { get: async url => {
      if (url === platform.profile.url) return { ok: () => true, json: async () => identity };
      assert.equal(url, avatarUrl);
      calls.downloads++;
      return {
        ok: () => reply.ok !== false,
        headers: () => ({ 'content-type': reply.mime === undefined ? 'image/png' : reply.mime }),
        body: async () => { calls.bodies++; return reply.body || Buffer.alloc(240, 42); },
      };
    } },
  };
  const dependencies = {
    fs, path, './store': store, './platforms': { getPlatform: () => platform },
    './browser': { isRunning: () => true, sessions: new Map([[account.id, { context }]]) },
    './account-merge': { mergeDuplicates: async () => ({ account: store.getAccount(account.id) }), responseFields: () => ({}) },
  };
  const sandbox = { module: { exports: {} }, require: id => {
    assert.ok(id in dependencies, 'Unexpected dependency: ' + id);
    return dependencies[id];
  } };
  vm.runInNewContext(source, sandbox, { filename: 'lib/profile.js' });
  return { result: await sandbox.module.exports.fetchProfile(account), calls };
}

(async () => {
  const account = store.createAccount({ platform: 'dongchedi', nickname: '旧昵称' });
  const oldFile = path.join(tmp, 'avatars', account.id + '.jpg');
  const oldUrl = '/avatars/' + account.id + '.jpg?v=1';
  const original = Buffer.alloc(256, 7);
  fs.mkdirSync(path.dirname(oldFile), { recursive: true });
  fs.writeFileSync(oldFile, original);
  store.updateAccount(account.id, { platformProfile: { name: '旧昵称', id: '123', avatar: oldUrl } });
  for (const mime of ['text/html; charset=utf-8', 'application/json', '', 'application/octet-stream']) {
    const bad = await fetchFixture(account, { name: '平台昵称', id: '123', avatar: avatarUrl }, {
      mime, body: Buffer.from('<html>CDN error page</html>'.repeat(20)),
    });
    assert.equal(bad.result.ok, true, 'A failed avatar download may retain the known identity');
    assert.equal(bad.calls.bodies, 0, 'Non-image responses must not be read or cached');
    assert.equal(store.getAccount(account.id).platformProfile.avatar, oldUrl);
    assert.deepEqual(fs.readFileSync(oldFile), original);
  }
  const image = Buffer.alloc(300, 99);
  const good = await fetchFixture(account, { name: '平台昵称', id: '123', avatar: avatarUrl }, { mime: 'image/webp; charset=binary', body: image });
  const saved = store.getAccount(account.id).platformProfile;
  assert.equal(good.result.ok, true);
  assert.equal(good.calls.bodies, 1);
  assert.match(saved.avatar, new RegExp('^/avatars/' + account.id + '\\.webp\\?v=\\d+$'));
  assert.equal(fs.existsSync(oldFile), false, 'Old extension is replaced only after a valid image response');
  assert.deepEqual(fs.readFileSync(path.join(tmp, 'avatars', account.id + '.webp')), image);

  const savedUrl = saved.avatar;
  const partial = await fetchFixture(account, { name: '更新后的昵称', id: '123' });
  assert.equal(partial.calls.downloads, 0);
  assert.equal(store.getAccount(account.id).platformProfile.name, '更新后的昵称');
  assert.equal(store.getAccount(account.id).platformProfile.avatar, savedUrl);
  const empty = await fetchFixture(account, null);
  assert.equal(empty.result.ok, false);
  assert.equal(empty.calls.downloads, 0);
  assert.equal(store.getAccount(account.id).platformProfile.name, '更新后的昵称');
  assert.equal(store.getAccount(account.id).platformProfile.avatar, savedUrl);
  console.log('PASS: HTML200/non-image avatar rejection, valid image cache/extension replacement, partial and empty identity preservation; unique temporary store, all network/browser I/O mocked.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  store.flush();
  const resolved = path.resolve(tmp);
  assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
  assert.ok(path.basename(resolved).startsWith('ah-profile-avatar-cache-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});
