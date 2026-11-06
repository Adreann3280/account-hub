'use strict';
// Pure in-memory regression: no profiles, live database, or platform requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getPlatform } = require('../lib/platforms');
const { reconcile } = require('../lib/manual-publishing');
const notice = getPlatform('xiaohongshu').publishingNotice;
const accounts = [
  { id: 'red', platform: 'xiaohongshu' },
  { id: 'other', platform: 'douyin' },
];
const background = status => ({ status, attempts: 2, nextAttemptAt: Date.now() + 86400000, expectedTexts: ['title'] });
const item = (status = 'pending', extra = {}) => ({ accountId: 'red', platform: 'xiaohongshu', status, steps: [{ name: '旧步骤', ok: true }], ...extra });
const jobs = [
  ...['pending', 'queued', 'running', 'scheduled'].map(status => ({ id: status, status,
    scheduledAt: '2030-11-06T01:00:00Z', items: [item(status, { autoConfirm: background('pending') })] })),
  { id: 'mixed', status: 'scheduled', scheduledAt: '2030-11-06T01:00:00Z',
    items: [item(), item('pending', { accountId: 'other', platform: 'douyin' })] },
  { id: 'history', status: 'finished', items: [item('success', {
    message: '发布成功', shareUrl: 'https://www.xiaohongshu.com/explore/old', publishedExtId: 'old',
    autoConfirm: background('pending'), shareLink: background('retrying'),
  })] },
  { id: 'confirm', status: 'finished', items: [item('need_confirm', { autoConfirm: background('pending') })] },
  { id: 'saved', status: 'finished', items: [item('success', { shareLink: background('saved'), autoConfirm: background('saved') })] },
  { id: 'deleted', status: 'pending', items: [item('pending', { accountId: 'deleted' })] },
  { id: 'changed', status: 'pending', items: [item('pending', { accountId: 'other' })] },
];
const originalAccounts = JSON.stringify(accounts);
let flushes = 0;
const store = {
  DATA_DIR: '/unused-test-memory', load: () => ({ jobs }),
  getAccount: id => accounts.find(acc => acc.id === id),
  updateJobItem(id, accountId, patch) {
    Object.assign(jobs.find(job => job.id === id).items.find(row => row.accountId === accountId), patch);
  },
  updateJob(id, patch) { Object.assign(jobs.find(job => job.id === id), patch); },
  flush() { flushes++; }, addLog() {},
};
const result = reconcile({ store, getPlatform });
assert.equal(result.jobs, 9);
assert.equal(result.items, 9);
assert.equal(result.backgroundTasks, 3);
for (const status of ['pending', 'queued', 'running', 'scheduled']) {
  const job = jobs.find(row => row.id === status);
  assert.equal(job.status, 'finished');
  assert.ok(job.finishedAt);
  assert.equal(job.items[0].status, 'need_confirm');
  assert.equal(job.items[0].manualPublishing, true);
  assert.equal(job.items[0].autoConfirm, null);
  assert.equal(job.items[0].message, notice);
  assert.equal(job.items[0].steps.length, 2);
}
const mixed = jobs.find(job => job.id === 'mixed');
assert.equal(mixed.status, 'scheduled');
assert.equal(mixed.scheduledAt, '2030-11-06T01:00:00Z');
assert.equal(mixed.items[1].status, 'pending');
const historical = jobs.find(job => job.id === 'history').items[0];
assert.equal(historical.status, 'success');
assert.equal(historical.message, '发布成功');
assert.equal(historical.shareUrl, 'https://www.xiaohongshu.com/explore/old');
assert.equal(historical.publishedExtId, 'old');
for (const state of [historical.autoConfirm, historical.shareLink]) {
  assert.equal(state.status, 'manual'); assert.equal(state.nextAttemptAt, null); assert.equal(state.error, notice);
}
const confirmed = jobs.find(job => job.id === 'confirm').items[0];
assert.equal(confirmed.status, 'need_confirm'); assert.equal(confirmed.manualPublishing, true);
assert.equal(confirmed.autoConfirm.status, 'manual');
const saved = jobs.find(job => job.id === 'saved').items[0];
assert.equal(saved.shareLink.status, 'saved'); assert.equal(saved.autoConfirm.status, 'saved');
for (const id of ['deleted', 'changed']) assert.equal(jobs.find(job => job.id === id).items[0].status, 'need_confirm');
assert.equal(JSON.stringify(accounts), originalAccounts);
assert.equal(flushes, 1);
assert.deepEqual(reconcile({ store, getPlatform }), { jobs: 0, items: 0, backgroundTasks: 0 });
assert.equal(flushes, 1);
console.log('PASS: startup migration is idempotent; queued/running XHS work becomes manual; mixed schedules and historical successes remain intact.');

// Exercise the production auto-share code with an in-memory store. Even future
// retries and records without their original account must never call resolve.
const fixtureJobs = [
  { id: 'new', mode: 'submit', contentType: 'video', items: [item('success')] },
  { id: 'future', status: 'finished', items: [item('success', { shareLink: background('pending') })] },
  { id: 'retry', status: 'finished', items: [item('success', { accountId: 'deleted', shareLink: background('retrying') })] },
  { id: 'control', mode: 'submit', contentType: 'video', status: 'finished',
    items: [item('success', { accountId: 'other', platform: 'douyin' })] },
];
const shareStore = { ...store, load: () => ({ jobs: fixtureJobs }), updateJobItem(id, accountId, patch) {
  Object.assign(fixtureJobs.find(job => job.id === id).items.find(row => row.accountId === accountId), patch);
} };
const dependencies = {
  fs: {}, path, './store': shareStore, './platforms': { getPlatform },
  './account-name': { accountDisplayName: () => 'fixture' }, './auto-confirm': { isBusy: () => false },
};
const sandbox = { module: { exports: {} }, Date, console, require(id) {
  assert.ok(Object.hasOwn(dependencies, id), 'Unexpected dependency/network path: ' + id);
  return dependencies[id];
} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/auto-share.js'), 'utf8'), sandbox);
const auto = sandbox.module.exports;
auto.enqueue(fixtureJobs[0], fixtureJobs[0].items[0], {});
assert.equal(fixtureJobs[0].items[0].shareLink, undefined);
auto.enqueue(fixtureJobs[3], fixtureJobs[3].items[0], { expectedTexts: ['title'] });
assert.equal(fixtureJobs[3].items[0].shareLink.status, 'pending');
(async () => {
  let calls = 0;
  await auto.tick({ resolve: async acc => {
    assert.equal(acc.platform, 'douyin'); calls++; throw Error('fixture retry');
  } });
  assert.equal(calls, 1);
  for (const job of fixtureJobs.slice(1, 3)) {
    assert.equal(job.items[0].status, 'success');
    assert.equal(job.items[0].shareLink.status, 'manual');
    assert.equal(job.items[0].shareLink.nextAttemptAt, null);
    assert.equal(job.items[0].shareLink.error, notice);
  }
  assert.equal(fixtureJobs[3].items[0].shareLink.status, 'retrying');
  console.log('PASS: auto-share rejects new manual-platform work, cancels future/old retries without resolver calls, and preserves other-platform retries.');
})().catch(error => { console.error(error); process.exitCode = 1; });
