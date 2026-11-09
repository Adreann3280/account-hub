'use strict';
// Disposable filesystem + in-memory store only. Never loads the live account store.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resetContentScreenshots } = require('../lib/content-screenshot-routes');

const tempRoot = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(tempRoot, 'ah-shot-reset-'));
const managedName = '11111111-1111-4111-8111-111111111111.png';
const managedDirectoryName = '22222222-2222-4222-8222-222222222222.png';
const symlinkName = '33333333-3333-4333-8333-333333333333.png';
try {
  const data = path.join(root, 'data'), images = path.join(data, 'content-screenshots');
  const profiles = path.join(data, 'profiles', 'fixture');
  fs.mkdirSync(images, { recursive: true }); fs.mkdirSync(profiles, { recursive: true });
  fs.writeFileSync(path.join(images, managedName), 'generated screenshot');
  fs.writeFileSync(path.join(images, 'keep.txt'), 'unmanaged file');
  fs.mkdirSync(path.join(images, managedDirectoryName));
  fs.writeFileSync(path.join(images, managedDirectoryName, 'keep.txt'), 'directory must be left alone');
  fs.writeFileSync(path.join(profiles, 'profile.json'), 'profile must be preserved');
  fs.writeFileSync(path.join(data, 'credentials.json'), 'credentials must be preserved');
  const external = path.join(root, 'external.png'); fs.writeFileSync(external, 'external file');
  let symlink = false;
  try { fs.symlinkSync(external, path.join(images, symlinkName), 'file'); symlink = true; }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) throw error; }
  const contents = [
    { id: 'one', title: '保留作品', stats: { views: 7 }, dataScreenshot: { url: '/content-screenshots/' + managedName },
      screenshotError: 'old error', screenshotAttemptedAt: '2026-01-01T00:00:00Z' },
    { id: 'two', screenshotError: '只有失败状态', screenshotAttemptedAt: '2026-01-01T00:00:00Z' },
    { id: 'three', title: '无截图的作品', stats: { likes: 3 } },
  ];
  const accounts = [{ id: 'fixture', nickname: 'fixture account', token: 'preserved fixture secret' }];
  const db = { accounts, contents, jobs: [{ id: 'job', screenshot: 'publish-job.png' }] };
  const before = structuredClone(db);
  let saves = 0;
  const store = { DATA_DIR: data, load: () => db, save: () => { saves++; } };
  resetContentScreenshots(store);
  const expected = structuredClone(before);
  for (const row of expected.contents) {
    delete row.dataScreenshot; delete row.screenshotError; delete row.screenshotAttemptedAt;
  }
  assert.deepEqual(db, expected, 'reset affects only content screenshot metadata, including old failure-only rows');
  assert.equal(saves, 1, 'cleared metadata is flushed once');
  assert.equal(fs.existsSync(path.join(images, managedName)), false);
  assert.equal(fs.readFileSync(path.join(images, 'keep.txt'), 'utf8'), 'unmanaged file');
  assert.equal(fs.readFileSync(path.join(images, managedDirectoryName, 'keep.txt'), 'utf8'), 'directory must be left alone');
  assert.equal(fs.readFileSync(path.join(profiles, 'profile.json'), 'utf8'), 'profile must be preserved');
  assert.equal(fs.readFileSync(path.join(data, 'credentials.json'), 'utf8'), 'credentials must be preserved');
  assert.equal(fs.readFileSync(external, 'utf8'), 'external file');
  if (symlink) assert.equal(fs.lstatSync(path.join(images, symlinkName)).isSymbolicLink(), true, 'reset skips symbolic links');
  resetContentScreenshots(store);
  assert.deepEqual(db, expected, 'repeated startup cleanup is idempotent');

  const missingData = path.join(root, 'empty-data'); fs.mkdirSync(missingData);
  const empty = { contents: [], accounts: [{ id: 'still-here' }] };
  assert.doesNotThrow(() => resetContentScreenshots({ DATA_DIR: missingData, load: () => empty, save() {} }));
  assert.deepEqual(empty, { contents: [], accounts: [{ id: 'still-here' }] });
  console.log('PASS: startup clears content screenshot metadata and managed direct PNG files, preserves all work/account/job data, profiles, credentials, unmanaged files, directories and symlink targets; repeated/missing-directory cleanup works. No live data accessed.');
} finally {
  const cleanup = fs.realpathSync(root);
  assert.equal(path.dirname(cleanup), tempRoot);
  assert.ok(path.basename(cleanup).startsWith('ah-shot-reset-'));
  fs.rmSync(cleanup, { recursive: true, force: true });
}
