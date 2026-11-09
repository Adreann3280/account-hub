'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR');
fs.mkdirSync(process.env.AH_TEST_DATA_DIR, { recursive: true });
process.env.AH_DATA_DIR = fs.mkdtempSync(path.join(process.env.AH_TEST_DATA_DIR, 'account-merge-store-'));
const store = require('../lib/store');

const original = store.createAccount({ platform: 'xiaohongshu', nickname: '', group: '默认分组' });
original.createdAt = '2026-01-01T00:00:00.000Z';
store.updateAccount(original.id, { platformProfile: { id: 'user-123', name: '原昵称', avatar: '/avatars/original.png', at: '2026-01-01T00:00:00.000Z' } });
store.upsertContents(original.id, original.platform, [{ extId: 'same-post', title: '同一作品', publishedAt: '2026-01-02T00:00:00.000Z', shareUrl: 'https://example.invalid/saved', stats: { views: 1 } }], 'live');
store.listContents({ accountId: original.id })[0].collectedAt = '2026-01-02T00:00:00.000Z';
store.upsertMetrics(original.id, [{ date: '2026-01-02', views: 1 }]);

const duplicate = store.createAccount({ platform: 'xiaohongshu', nickname: '', group: '新分组', note: '重复添加时补充的备注' });
duplicate.createdAt = '2026-01-03T00:00:00.000Z';
store.updateAccount(duplicate.id, { platformProfile: { id: ' user-123 ', name: '最新昵称', avatar: '/avatars/duplicate.png', at: '2026-01-03T00:00:00.000Z' } });
store.upsertContents(duplicate.id, duplicate.platform, [
  { extId: 'same-post', title: '同一作品', publishedAt: '2026-01-02T00:00:00.000Z', stats: { views: 9 } },
  { extId: 'duplicate-only', title: '重复记录独有作品', publishedAt: '2026-01-03T00:00:00.000Z', stats: { views: 2 } },
], 'live');
for (const content of store.listContents({ accountId: duplicate.id })) content.collectedAt = '2026-01-03T00:00:00.000Z';
store.upsertMetrics(duplicate.id, [{ date: '2026-01-02', views: 9 }, { date: '2026-01-03', views: 2 }]);
store.createJob({ title: '合并任务', status: 'finished', items: [
  { accountId: original.id, status: 'success', message: '已发布', steps: [{ name: '原账号', ok: true }] },
  { accountId: duplicate.id, status: 'pending', message: '待执行', steps: [{ name: '重复账号', ok: true }] },
] });
store.createInboxItem({ sourceMsgId: 'merge-message', accountIds: [original.id, duplicate.id] });
fs.writeFileSync(path.join(process.env.AH_DATA_DIR, 'share-links.json'), JSON.stringify([
  { jobId: 'job-a', accountId: original.id, extId: 'same-post', savedAt: '2026-01-02T00:00:00.000Z' },
  { jobId: 'job-a', accountId: duplicate.id, extId: 'same-post', savedAt: '2026-01-03T00:00:00.000Z' },
], null, 2));

const otherPlatform = store.createAccount({ platform: 'douyin', nickname: '' });
store.updateAccount(otherPlatform.id, { platformProfile: { id: 'user-123', name: '其他平台同 ID' } });
const otherId = store.createAccount({ platform: 'xiaohongshu', nickname: '' });
store.updateAccount(otherId.id, { platformProfile: { id: 'user-456', name: '同平台不同 ID' } });
const blankId = store.createAccount({ platform: 'xiaohongshu', nickname: '' });
store.updateAccount(blankId.id, { platformProfile: { id: ' ', name: '空 ID 不参与合并' } });

const result = store.mergeDuplicateAccounts(duplicate.id);
assert.equal(result.merged, true);
assert.equal(result.account.id, original.id, '保留最早添加的账号');
assert.deepEqual(result.mergedAccountIds, [duplicate.id]);
assert.equal(store.getAccount(duplicate.id), null);
assert.equal(store.listAccounts().length, 4, '只合并同平台同 ID 的两条记录');
assert.equal(result.account.nickname, '最新昵称');
assert.equal(result.account.note, '重复添加时补充的备注');
assert.equal(result.account.group, '新分组');
assert.equal(result.event.platformAccountId, 'user-123');

const contents = store.listContents({ accountId: original.id });
assert.equal(contents.length, 2, '相同作品去重，独有作品保留');
const samePost = contents.find(c => c.extId === 'same-post');
assert.equal(samePost.stats.views, 9, '保留较新的采集数据');
assert.equal(samePost.shareUrl, 'https://example.invalid/saved', '新数据缺链接时保留旧链接');
assert.equal(store.listMetrics({ accountId: original.id }).length, 2, '同日指标去重，其他日期保留');
const job = store.load().jobs[0];
assert.equal(job.items.length, 1, '同一任务不会保留两个相同账号目标');
assert.equal(job.items[0].accountId, original.id);
assert.equal(job.items[0].status, 'success', '合并不让已成功任务回退');
assert.equal(job.items[0].steps.length, 2, '保留双方执行步骤');
assert.deepEqual(store.load().inbox[0].accountIds, [original.id], '收件箱目标重映射并去重');
const archive = JSON.parse(fs.readFileSync(path.join(process.env.AH_DATA_DIR, 'share-links.json'), 'utf8'));
assert.equal(archive.length, 1);
assert.equal(archive[0].accountId, original.id);
assert.equal(archive[0].savedAt, '2026-01-03T00:00:00.000Z');
assert.equal(store.listAccountMergeEvents().length, 1);
assert.equal(store.mergeDuplicateAccounts(blankId.id).merged, false, '空平台 ID 不会误并');
assert.equal(store.mergeDuplicateAccounts(otherPlatform.id).merged, false, '不同平台不会误并');
assert.equal(store.mergeDuplicateAccounts(otherId.id).merged, false, '不同平台账号 ID 不会误并');
store.flush();
console.log('PASS: same platform + same external ID merges into earliest account; contents, metrics, jobs, inbox, logs/share archive and merge notice retained; cross-platform/different/blank IDs untouched.');
