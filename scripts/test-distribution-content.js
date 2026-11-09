'use strict';

// Temporary database only. No browser, credentials or platform requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-distribution-content-'));
process.env.AH_DATA_DIR = directory;
const store = require('../lib/store');

const account = store.createAccount({ platform: 'yidian', nickname: '隔离测试账号' });
const second = store.createAccount({ platform: 'yidian', nickname: '隔离同步账号' });
let sequence = 0;
function job(options = {}) {
  return store.createJob({
    id: 'test-job-' + (++sequence), mode: options.mode || 'submit',
    contentType: options.contentType || 'video',
    content: { title: options.title || '隔离测试视频标题' + sequence, desc: '测试简介',
      video: { name: 'fixture.mp4', path: path.join(directory, 'fixture.mp4') }, ...options.content },
    items: [{ accountId: options.accountId || account.id, platform: 'yidian', status: 'pending', ...options.item }],
  });
}
const update = (value, patch) => store.updateJobItem(value.id, value.items[0].accountId, patch);
const rowFor = value => store.listContents({ accountId: value.items[0].accountId })
  .find(row => row.distributionJobId === value.id || row.distributionJobIds?.includes(value.id));
const actual = (title, extId, at) => ({ title, extId, publishedAt: at || new Date().toISOString(),
  url: 'https://example.invalid/video/' + extId, stats: { views: 19, likes: 2 } });

function registrationTests() {
  store.listContents(); // Finish the one-time legacy backfill before live events.
  for (const options of [{ mode: 'preview' }, { contentType: 'article' }, { contentType: 'imageText' }]) {
    const value = job(options); update(value, { videoUpload: 'ready', status: 'success' });
    assert.equal(rowFor(value), undefined);
  }
  const failed = job(); update(failed, { videoUpload: 'failed', status: 'failed' });
  assert.equal(rowFor(failed), undefined);
  const pending = job(); update(pending, { videoUpload: 'uploading' });
  assert.equal(rowFor(pending), undefined);

  const value = job({ content: { title: '标'.repeat(60), desc: '简'.repeat(400),
    cover: { path: path.join(directory, 'uploads', '封面.png') } } });
  update(value, { videoUpload: 'ready' });
  const first = rowFor(value);
  assert.equal(first.source, 'distribution');
  assert.equal(first.publicationStatus, 'uploaded');
  assert.equal(first.publishedAt, null);
  assert.equal(first.collectedAt, null);
  assert.equal(first.extId, '');
  assert.deepEqual(first.stats, {});
  assert.equal(Array.from(first.title).length, 30);
  assert.equal(Array.from(first.desc).length, 200);
  assert.equal(first.cover, '/uploads/' + encodeURIComponent('封面.png'));
  assert.ok(Number.isFinite(Date.parse(first.uploadedAt)));
  const date = new Date(Date.parse(first.uploadedAt) + 8 * 3600000).toISOString().slice(0, 10);
  assert.ok(store.listContents({ accountId: account.id, from: date, to: date }).some(row => row.id === first.id));
  assert.equal(store.accountSummary(account.id).postCount, 0, 'uploaded drafts do not count as published works');

  update(value, { videoUpload: 'ready', status: 'need_confirm' });
  assert.equal(rowFor(value).id, first.id);
  assert.equal(rowFor(value).uploadedAt, first.uploadedAt);
  update(value, { status: 'failed' });
  assert.equal(rowFor(value).publicationStatus, 'failed');
  update(value, { status: 'success', platformStatus: 'reviewing', publishedExtId: 'real-work-1' });
  assert.equal(rowFor(value).publicationStatus, 'reviewing');
  assert.ok(rowFor(value).publishedAt);
  assert.equal(rowFor(value).id, first.id);
  assert.equal(store.accountSummary(account.id).postCount, 1);

  store.load().contents.find(row => row.id === first.id).screenshot = { url: '/uploads/real-capture.png' };
  store.upsertContents(account.id, 'yidian', [actual(first.title, 'real-work-1')], 'live');
  update(value, { shareUrl: 'https://example.invalid/share' });
  const live = rowFor(value);
  assert.equal(live.id, first.id);
  assert.equal(live.source, 'live');
  assert.equal(live.publicationStatus, 'published');
  assert.equal(live.stats.views, 19);
  assert.equal(live.screenshot.url, '/uploads/real-capture.png');
  assert.equal(live.url, 'https://example.invalid/video/real-work-1');
  assert.equal(live.shareUrl, 'https://example.invalid/share');
  update(value, { status: 'failed' });
  assert.equal(rowFor(value).publicationStatus, 'published', 'collected evidence survives later local task changes');

  const draft = job({ mode: 'fill' }); update(draft, { status: 'success', extId: 'real-draft-id' });
  assert.equal(rowFor(draft).publicationStatus, 'uploaded', 'API saved drafts are upload completions');
  assert.equal(rowFor(draft).publishedAt, null);
  assert.equal(rowFor(draft).extId, 'real-draft-id');
  const overridden = job({ content: { overrides: { yidian: { title: '2026', desc: '第一行\n第二行', topics: '甲,乙' } } } });
  update(overridden, { videoUpload: 'ready' });
  assert.equal(rowFor(overridden).title, '2026', 'numeric-looking text overrides do not change platform limits');
  assert.ok(rowFor(overridden).desc.includes('第一行\n第二行'));
  assert.ok(rowFor(overridden).desc.includes('#甲 #乙'));
  const failure = job();
  const registration = require('../lib/distribution-content');
  const register = registration.registerContent, report = console.error;
  let reported = false;
  try {
    registration.registerContent = () => { throw Error('fixture registration failure'); };
    console.error = () => { reported = true; };
    assert.equal(update(failure, { videoUpload: 'ready' }).videoUpload, 'ready');
  } finally { registration.registerContent = register; console.error = report; }
  assert.equal(reported, true);
  update(failure, { status: 'need_confirm' });
  assert.equal(rowFor(failure).publicationStatus, 'uploaded');
  console.log('PASS registration: upload evidence, platform adaptation, idempotence, dates, API drafts and published aggregates');
}

function reconciliationTests() {
  const value = job(); update(value, { videoUpload: 'ready' });
  const first = rowFor(value);
  const result = store.upsertContents(account.id, 'yidian', [actual(first.title, 'collected-later')], 'live');
  assert.equal(result.updated, 1);
  assert.equal(rowFor(value).id, first.id);
  assert.equal(rowFor(value).extId, 'collected-later');
  assert.equal(rowFor(value).source, 'live');

  const ambiguousBatch = job(); update(ambiguousBatch, { videoUpload: 'ready' });
  const title = rowFor(ambiguousBatch).title;
  store.upsertContents(account.id, 'yidian', [actual(title, 'batch-a'), actual(title, 'batch-b')], 'live');
  assert.equal(rowFor(ambiguousBatch).extId, '', 'multiple observed same-title works remain ambiguous');
  const one = job({ title: '同名但不同上传的作品' }), two = job({ title: '同名但不同上传的作品' });
  update(one, { videoUpload: 'ready' }); update(two, { videoUpload: 'ready' });
  store.upsertContents(account.id, 'yidian', [actual(one.content.title, 'two-local-candidates')], 'live');
  assert.equal(rowFor(one).extId, ''); assert.equal(rowFor(two).extId, '');

  const old = job(); update(old, { videoUpload: 'ready' });
  store.upsertContents(account.id, 'yidian', [actual(old.content.title, 'yesterday', new Date(Date.now() - 86400000).toISOString())], 'live');
  assert.equal(rowFor(old).extId, '', 'an old same-title post cannot confirm a new upload');

  const before = job();
  store.upsertContents(account.id, 'yidian', [actual(before.content.title, 'collected-first')], 'live');
  const existing = store.listContents().find(row => row.extId === 'collected-first');
  update(before, { status: 'success', publishedExtId: 'collected-first' });
  assert.equal(rowFor(before).id, existing.id);
  assert.equal(rowFor(before).stats.views, 19);
  store.upsertContents(account.id, 'yidian', [{ title: before.content.title, extId: 'collected-first' }], 'live');
  assert.equal(rowFor(before).stats.views, 19, 'partial verification preserves existing collected metrics');
  assert.equal(rowFor(before).url, existing.url);
  assert.equal(rowFor(before).publishedAt, existing.publishedAt);
  const again = job(); update(again, { status: 'success', publishedExtId: 'collected-first' });
  assert.equal(rowFor(again).id, existing.id);
  assert.ok(rowFor(again).distributionJobIds.includes(before.id));

  const local = job(); update(local, { videoUpload: 'ready' });
  const localId = rowFor(local).id;
  const observed = actual('平台修改过的实际标题', 'canonical-existing');
  store.upsertContents(account.id, 'yidian', [observed], 'live');
  const canonical = store.listContents().find(row => row.extId === observed.extId);
  update(local, { status: 'success', publishedExtId: observed.extId });
  assert.equal(rowFor(local).id, canonical.id);
  assert.equal(rowFor(local).title, observed.title);
  assert.ok(!store.listContents().some(row => row.id === localId));
  console.log('PASS reconciliation: real IDs/stats/evidence retained, collection before/after, ambiguity and old-work exclusion');
}

function syncAndLegacyTests() {
  const source = job(); update(source, { videoUpload: 'ready' });
  const target = job({ accountId: second.id, item: { syncFromAccountId: account.id } });
  update(target, { status: 'need_confirm', videoUpload: 'ready' });
  assert.equal(rowFor(target), undefined, 'source upload cannot invent a target-platform work');
  update(target, { status: 'success', confirmSource: 'auto', publishedExtId: 'verified-target' });
  assert.equal(rowFor(target).syncFromAccountId, account.id);
  assert.equal(rowFor(target).publicationStatus, 'published');

  const legacyDirectory = path.join(directory, 'legacy');
  fs.mkdirSync(legacyDirectory);
  const snapshot = { accounts: [{ id: 'legacy-account', platform: 'yidian' }], contents: [], jobs: [{
    id: 'legacy-job', mode: 'fill', contentType: 'video', createdAt: new Date().toISOString(),
    content: { title: '旧任务上传成功的视频' },
    items: [{ accountId: 'legacy-account', videoUpload: 'ready', status: 'need_confirm' }],
  }] };
  fs.writeFileSync(path.join(legacyDirectory, 'db.json'), JSON.stringify(snapshot));
  const code = `const assert=require('node:assert/strict');const store=require('./lib/store');
    const first=store.listContents();assert.equal(first.length,1);assert.equal(first[0].publishedAt,null);
    const again=store.listContents();assert.equal(again.length,1);assert.equal(again[0].id,first[0].id);store.flush();`;
  const child = spawnSync(process.execPath, ['-e', code], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, AH_DATA_DIR: legacyDirectory },
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(legacyDirectory, 'db.json'))).contents.length, 1);
  console.log('PASS sync/backfill: target confirmation required and historical jobs registered once');
}

try { registrationTests(); reconciliationTests(); syncAndLegacyTests(); }
finally {
  store.flush();
  assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(directory, { recursive: true, force: true });
}
