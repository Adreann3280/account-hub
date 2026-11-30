'use strict';

// Temporary store only: no real accounts, credentials, browsers or platform requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-content-reconcile-'));
process.env.AH_DATA_DIR = directory;
const store = require('../lib/store');

const account = store.createAccount({ platform: 'yidian', nickname: '隔离校验账号' });
const second = store.createAccount({ platform: 'yidian', nickname: '其他隔离账号' });
const AT = '2026-11-08T12:00:00+08:00';
const START = '2026-11-09T12:00:00+08:00';
const AFTER = '2026-11-09T12:00:00.001+08:00';
const all = { refreshScope: 'all' };
const recent = { refreshScope: 'recent', since: Date.parse('2026-11-02T00:00:00+08:00'),
  until: Date.parse('2026-11-09T00:00:00+08:00') };
const options = window => ({ complete: true, startedAt: START, window: window || all });
const observed = (extId, overrides = {}) => ({ extId, title: extId, publishedAt: AT, stats: { views: 12 }, ...overrides });
const row = (id, overrides = {}) => ({ id, extId: id, accountId: account.id, platform: account.platform,
  source: 'live', title: id, publishedAt: AT, collectedAt: AT, stats: { views: 8 }, ...overrides });
store.listContents(); // Finish legacy backfill before constructing independent cases.
const db = store.load();
const reset = (...rows) => { db.contents = rows; db.jobs = []; };
const ids = () => db.contents.map(item => item.id).sort();
const reconcile = (items, config = options()) => store.reconcileContents(account.id, account.platform, items, config);

function scopeTests() {
  reset(row('present', { extId: '001', title: '旧标题' }), row('missing'),
    row('other-account', { accountId: second.id }), row('other-platform', { platform: 'douyin' }),
    row('demo', { source: 'demo' }), row('article', { contentType: 'article' }),
    row('image-text', { contentType: 'imageText' }));
  assert.equal(reconcile([observed('001', { title: '平台已修改标题' })]).removed, 3);
  assert.deepEqual(ids(), ['demo', 'other-account', 'other-platform', 'present']);
  assert.equal(reconcile([observed('001')]).removed, 0, 'repeating the same refresh is idempotent');

  const guarded = [
    { ...options(), complete: false }, { ...options(), complete: undefined },
    { ...options(), startedAt: undefined }, { ...options(), startedAt: 'invalid' },
    { ...options(), window: undefined }, { ...options(), window: { refreshScope: 'search' } },
    options({ refreshScope: 'recent' }), options({ ...recent, until: recent.since }),
  ];
  for (const config of guarded) {
    reset(row('preserved'));
    assert.equal(reconcile([], config).removed, 0, 'incomplete or invalid evidence cannot remove records');
    assert.deepEqual(ids(), ['preserved']);
  }
  reset(row('preserved'));
  assert.equal(reconcile(null).removed, 0);
  assert.deepEqual(ids(), ['preserved']);
  console.log('PASS scope: exact IDs, account/platform boundaries, all content types, demo protection, invalid/incomplete evidence and idempotence');
}

function linkAndDayTests() {
  reset(row('work-link', { url: 'https://example.invalid/work/1' }),
    row('share-link', { source: 'distribution', extId: '', shareUrl: 'https://example.invalid/share/1' }),
    row('both-links', { url: 'https://example.invalid/work/2', shareUrl: 'https://example.invalid/share/2' }),
    row('empty-link', { url: '  ', shareUrl: '' }),
    row('invalid-link', { url: 'javascript:void(0)', shareUrl: '-' }),
    row('linked-article', { contentType: 'article', url: 'https://example.invalid/article/1' }));
  assert.equal(reconcile([]).removed, 2, 'only unbound records can be deleted');
  assert.deepEqual(ids(), ['both-links', 'linked-article', 'share-link', 'work-link']);

  const pending = (id, date) => row(id, { source: 'distribution', extId: '', publishedAt: null,
    uploadedAt: date, collectedAt: null });
  reset(pending('same-day-long-gap', '2026-11-08T00:01:00+08:00'),
    pending('same-utc-day', '2026-11-07T16:00:00Z'),
    pending('previous-day', '2026-11-07T23:59:59.999+08:00'),
    pending('midnight-crossing', '2026-11-08 23:59:59'),
    pending('local-date', '2026-11-08'),
    pending('missing-platform-date', '2026-11-08T12:00:00+08:00'));
  const items = [
    observed('long-gap', { title: 'same-day-long-gap', publishedAt: '2026-11-08T23:59:59.999+08:00' }),
    observed('utc', { title: 'same-utc-day', publishedAt: '2026-11-08T15:59:59.999Z' }),
    observed('previous', { title: 'previous-day', publishedAt: '2026-11-08T00:00:00+08:00' }),
    observed('midnight', { title: 'midnight-crossing', publishedAt: '2026-11-09 00:00:00' }),
    observed('local', { title: 'local-date', publishedAt: '2026-11-08 23:59:59' }),
    observed('undated', { title: 'missing-platform-date', publishedAt: null }),
  ];
  assert.equal(reconcile(items).removed, 3);
  assert.deepEqual(ids(), ['local-date', 'same-day-long-gap', 'same-utc-day'],
    'matching uses the entire Beijing calendar day, including legacy unzoned dates');
  assert.equal(reconcile(items).removed, 0, 'repeated traversal is idempotent');
  reset(row('dated-id', { extId: 'same-id', publishedAt: '2026-11-07T23:59:59+08:00' }));
  assert.equal(reconcile([observed('same-id', { publishedAt: '2026-11-08T00:00:00+08:00' })]).removed, 1,
    'ID matches also belong to the requested Beijing day');
  console.log('PASS links/days: work/share links, invalid placeholders, same-day long gaps, UTC/Beijing midnight boundaries and legacy dates');
}

function windowAndConcurrencyTests() {
  reset(row('before', { publishedAt: '2026-11-01T23:59:59.999+08:00' }),
    row('start', { publishedAt: '2026-11-02T00:00:00+08:00' }),
    row('last', { publishedAt: '2026-11-08T23:59:59.999+08:00' }),
    row('end', { publishedAt: '2026-11-09T00:00:00+08:00' }),
    row('unknown', { publishedAt: null }),
    row('uploaded', { source: 'distribution', extId: '', publishedAt: null, uploadedAt: AT }));
  assert.equal(reconcile([], options(recent)).removed, 3, 'only the completed half-open Beijing window is reconciled');
  assert.deepEqual(ids(), ['before', 'end', 'unknown']);
  assert.equal(reconcile([]).removed, 3, 'full completed refresh can remove old and undated records');

  const keys = ['createdAt', 'updatedAt', 'collectedAt', 'uploadedAt', 'publishedAt'];
  reset(...keys.map(key => row(key, { [key]: AFTER })), row('absent-before-start'));
  assert.equal(reconcile([]).removed, 1, 'a snapshot cannot disprove concurrent local changes');
  assert.deepEqual(ids(), keys.slice().sort());

  reset(row('job-running', { distributionJobId: 'running-job' }),
    row('item-running', { distributionJobIds: ['item-job'] }), row('finished', { distributionJobId: 'finished-job' }));
  db.jobs = [
    { id: 'running-job', status: 'running', items: [{ accountId: account.id, status: 'need_confirm' }] },
    { id: 'item-job', status: 'pending', items: [{ accountId: account.id, status: 'running' }] },
    { id: 'finished-job', status: 'finished', items: [{ accountId: account.id, status: 'success' }] },
  ];
  assert.equal(reconcile([]).removed, 1, 'active upload/submission jobs must retain their records');
  assert.deepEqual(ids(), ['item-running', 'job-running']);
  assert.ok(db.jobs[2].items[0].contentRemovedAt);
  console.log('PASS windows/concurrency: Beijing boundaries, unknown dates, full empty account, post-start changes and running jobs');
}

function matchingTests() {
  reset(row('local-unique', { source: 'distribution', extId: '', title: '可合并的作品',
    publishedAt: null, uploadedAt: AT, collectedAt: null }));
  const incoming = observed('actual-unique', { title: '可合并的作品' });
  assert.equal(store.upsertContents(account.id, account.platform, [incoming], 'live').updated, 1);
  assert.equal(reconcile([incoming]).removed, 0);
  assert.equal(db.contents[0].id, 'local-unique', 'collection preserves the original local record ID');
  assert.equal(db.contents[0].extId, 'actual-unique');

  reset(row('local-a', { source: 'distribution', extId: '', title: '同名作品', collectedAt: null }),
    row('local-b', { source: 'distribution', extId: '', title: '同名作品', collectedAt: null }));
  const ambiguous = observed('actual-ambiguous', { title: '同名作品' });
  assert.equal(store.upsertContents(account.id, account.platform, [ambiguous], 'live').added, 1);
  assert.equal(reconcile([ambiguous]).removed, 0, 'same-title local ambiguity is insufficient absence evidence');
  assert.ok(db.contents.some(item => item.id === 'local-a'));
  assert.ok(db.contents.some(item => item.id === 'local-b'));

  reset(row('ambiguous-observed', { source: 'distribution', extId: '', title: '多个平台候选', collectedAt: null }));
  assert.equal(reconcile([observed('a', { title: '多个平台候选' }), observed('b', { title: '多个平台候选' })]).removed, 0);

  reset(row('normalized', { source: 'distribution', extId: '', title: '  标题\n   间距  ', collectedAt: null }));
  assert.equal(reconcile([observed('normalized-actual', { title: '标题 间距' })]).removed, 0);

  reset(row('different-id', { extId: 'deleted-id', title: '同名作品' }),
    row('old-title', { source: 'distribution', extId: '', title: '同名作品', publishedAt: '2026-10-01T12:00:00+08:00', collectedAt: null }),
    row('no-counterpart', { source: 'distribution', extId: '', title: '从未发布的草稿', publishedAt: null, uploadedAt: AT, collectedAt: null }));
  assert.equal(reconcile([observed('actual-other', { title: '同名作品' })]).removed, 3,
    'exact IDs and publication dates prevent another same-title video from shielding missing content');
  assert.deepEqual(ids(), []);
  console.log('PASS matching: unique upload reconciliation, stable IDs, ambiguous-title protection and exclusion of unrelated same-title videos');
}

function durableDeletionTests() {
  reset();
  const first = store.createJob({ id: 'tombstone-first', mode: 'submit', contentType: 'video',
    status: 'finished', createdAt: AT, finishedAt: AT, content: { title: '已从平台删除的视频' },
    items: [{ accountId: account.id, platform: account.platform, status: 'pending' },
      { accountId: second.id, platform: second.platform, status: 'pending' }] });
  store.updateJobItem(first.id, account.id, { status: 'success', videoUpload: 'ready',
    publishedExtId: 'deleted-platform-video', publishedAt: AT, uploadedAt: AT });
  store.updateJobItem(first.id, second.id, { status: 'success', videoUpload: 'ready',
    publishedExtId: 'other-account-video', publishedAt: AT, uploadedAt: AT });
  const removed = db.contents.find(item => item.accountId === account.id);
  const other = db.contents.find(item => item.accountId === second.id);
  assert.ok(removed && other);
  const secondJob = store.createJob({ id: 'tombstone-second', mode: 'submit', contentType: 'video',
    status: 'finished', createdAt: AT, finishedAt: AT, content: { title: first.content.title },
    items: [{ accountId: account.id, platform: account.platform, status: 'success',
      publishedAt: AT, uploadedAt: AT, publishedExtId: 'deleted-platform-video' }] });
  // Exercise all distributionJobIds, including a row already merged from multiple tasks.
  removed.distributionJobIds = [first.id, secondJob.id];
  assert.equal(reconcile([]).removed, 1);
  assert.ok(first.items[0].contentRemovedAt);
  assert.ok(secondJob.items[0].contentRemovedAt);
  assert.equal(first.items[1].contentRemovedAt, undefined, 'another account in the same job remains independent');
  assert.ok(!store.listContents().some(item => item.id === removed.id));
  store.updateJobItem(first.id, account.id, { status: 'success', shareUrl: 'https://example.invalid/stale-share' });
  assert.ok(!store.listContents({ accountId: account.id }).length, 'late task updates cannot recreate removed content');
  assert.ok(store.listContents({ accountId: second.id }).some(item => item.id === other.id));

  store.flush();
  const code = `
    const assert = require('node:assert/strict');
    const store = require('./lib/store');
    const accountId = ${JSON.stringify(account.id)};
    assert.equal(store.listContents({ accountId }).length, 0, 'restart backfill must respect tombstones');
    store.updateJobItem('tombstone-second', accountId, { status: 'success', videoUpload: 'ready' });
    assert.equal(store.listContents({ accountId }).length, 0, 'restart plus late updates must remain suppressed');
    assert.ok(store.getJob('tombstone-first').items[0].contentRemovedAt);
    store.flush();
  `;
  const child = spawnSync(process.execPath, ['-e', code], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, AH_DATA_DIR: directory },
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const snapshot = JSON.parse(fs.readFileSync(store.DB_FILE, 'utf8'));
  assert.equal(snapshot.contents.filter(item => item.accountId === account.id).length, 0);
  assert.equal(snapshot.contents.filter(item => item.accountId === second.id).length, 1);

  const live = observed('deleted-platform-video', { title: first.content.title });
  store.upsertContents(account.id, account.platform, [live], 'live');
  store.updateJobItem(first.id, account.id, { status: 'success' });
  const restored = store.listContents({ accountId: account.id });
  assert.equal(restored.length, 1, 'later actual platform evidence can restore one real work');
  assert.equal(restored[0].source, 'live');
  assert.equal(restored[0].stats.views, 12);
  assert.equal(restored[0].distributionJobId, first.id);
  console.log('PASS durability: all task links tombstoned, other account preserved, no resurrection on reads/status updates/restart, later live evidence restored');
}

try { scopeTests(); linkAndDayTests(); windowAndConcurrencyTests(); matchingTests(); durableDeletionTests(); }
finally {
  store.flush();
  const resolved = path.resolve(directory);
  assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(resolved, { recursive: true, force: true });
}
