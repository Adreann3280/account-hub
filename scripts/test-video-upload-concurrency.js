'use strict';
// In-memory jobs and browser mocks only; no live data, profiles, or platform APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createUploadQueue } = require('../lib/video-upload-queue');
const { engineFixture } = require('./test-distribute-continuation');
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

async function queueTests() {
  const enqueue = createUploadQueue(2), started = [], gates = new Map();
  let active = 0, peak = 0;
  const add = (account, name) => {
    const gate = deferred(); gates.set(name, gate);
    return enqueue(account, async () => {
      started.push(name); peak = Math.max(peak, ++active);
      try { return await gate.promise; } finally { active--; }
    });
  };
  const tasks = [add('a', 'a1'), add('a', 'a2'), add('b', 'b'), add('c', 'c')];
  const done = Promise.allSettled(tasks);
  await flush(); assert.deepEqual(started, ['a1', 'b']);
  gates.get('b').resolve(); await flush();
  assert.deepEqual(started, ['a1', 'b', 'c'], 'a busy account must not block other accounts');
  gates.get('a1').reject(new Error('Fixture upload failed')); await flush();
  assert.deepEqual(started, ['a1', 'b', 'c', 'a2'], 'failure releases both slot and account');
  gates.get('a2').resolve(); gates.get('c').resolve();
  assert.equal((await done)[0].status, 'rejected'); assert.equal(peak, 2);
  await assert.rejects(enqueue('a', () => { throw new Error('Sync failure'); }), /Sync failure/);
  assert.equal(await enqueue('a', () => 'recovered'), 'recovered');
  const serial = createUploadQueue(1), order = [];
  await Promise.all([serial('a', () => order.push('a')), serial('b', () => order.push('b'))]);
  assert.deepEqual(order, ['a', 'b']);

  const source = fs.readFileSync(path.join(__dirname, '../lib/video-upload-queue.js'), 'utf8');
  for (const [value, expected] of [[undefined, 3], ['1', 1], ['6', 6], ['0', 3], ['7', 3], ['2.5', 3], ['bad', 3]]) {
    const sandbox = { module: { exports: {} }, process: { env: { AH_VIDEO_UPLOAD_CONCURRENCY: value } } };
    vm.runInNewContext(source, sandbox); assert.equal(sandbox.module.exports.concurrency, expected);
  }
  console.log('PASS queue: bounded parallelism, account order, no head-of-line blocking, failure recovery, configuration');
}

async function engineTests() {
  const started = [], gates = new Map();
  const f = engineFixture('lib/publish.js', { upload(account) {
    const name = account + '-' + (started.filter(s => s.startsWith(account + '-')).length + 1);
    const gate = deferred(); gates.set(name, gate); started.push(name); return gate.promise;
  } });
  const job = f.create('parallel', 'fill');
  job.items = ['a', 'b', 'c', 'd', 'e'].map(accountId => ({ accountId, status: 'pending' }));
  job.items.push({ accountId: 'sent', status: 'success' }, { accountId: 'manual', status: 'need_confirm' });
  const executing = f.run(job.id);
  assert.equal((await f.run(job.id)).ok, false, 'duplicate job run must be refused');
  await flush(); assert.deepEqual(started, ['a-1', 'b-1', 'c-1']);
  assert.equal(job.items.filter(i => i.status === 'running').length, 3);
  assert.equal(job.uploadConcurrency, 3);

  const next = f.create('other-job', 'fill');
  next.items = ['a', 'z'].map(accountId => ({ accountId, status: 'pending' }));
  const other = f.run(next.id);
  await flush(); assert.equal(started.length, 3, 'jobs must share the concurrency limit');
  gates.get('b-1').reject(new Error('Fixture network failure')); await flush();
  assert.ok(started.includes('d-1'), 'next account starts after a failed upload');
  assert.ok(job.items.find(i => i.accountId === 'b').steps.some(s => s.name === '上传视频' && !s.ok));
  gates.get('c-1').resolve(); await flush(); assert.ok(started.includes('e-1'));
  gates.get('d-1').resolve(); await flush(); assert.ok(started.includes('z-1'));
  assert.ok(!started.includes('a-2'), 'same account in another job must wait');
  gates.get('e-1').resolve(); await flush();
  assert.equal(job.status, 'running', 'job must wait for its slowest account');
  gates.get('a-1').resolve(); await flush(); assert.ok(started.includes('a-2'));
  gates.get('a-2').resolve(); gates.get('z-1').resolve();
  const [result] = await Promise.all([executing, other]);
  assert.equal(result.processed, 5); assert.equal(job.status, 'finished'); assert.equal(next.status, 'finished');
  assert.equal(job.items.find(i => i.accountId === 'sent').status, 'success');
  assert.equal(job.items.find(i => i.accountId === 'manual').status, 'need_confirm');
  assert.equal(started.length, 7, 'completed and manual-confirmation items must never upload again');
  assert.equal((await f.run(job.id)).processed, 0);
  assert.equal(f.closed.length, 0, 'fill editors must remain available for confirmation');
  assert.equal(job.items.find(i => i.accountId === 'b').status, 'failed', 'failed uploads must stop before filling or confirmation');
  assert.ok(job.items.slice(0, 5).filter(i => i.accountId !== 'b').every(i => i.status === 'need_confirm'));
  console.log('PASS engine: concurrent uploads, shared job limit, same-account lock, incremental refill, no duplicate upload');
}

async function unexpectedFailureTest() {
  const slow = deferred();
  const f = engineFixture('lib/publish.js', {
    upload: account => account === 'slow' ? slow.promise : Promise.resolve(),
    updateItem(job, account, patch) {
      if (account === 'broken' && patch.status === 'need_confirm') throw new Error('Fixture storage failure');
    },
  });
  const job = f.create('cleanup-failure', 'fill');
  job.items = ['broken', 'slow'].map(accountId => ({ accountId, status: 'pending' }));
  const outcome = assert.rejects(f.run(job.id), /Fixture storage failure/);
  await flush(); assert.equal(job.status, 'running', 'fatal error must wait for other active accounts');
  slow.resolve(); await outcome; assert.equal(job.status, 'failed');
  assert.equal(job.items[1].status, 'need_confirm');
  console.log('PASS engine: unexpected error waits for other accounts before finalizing job');
}

function progressTest() {
  const raw = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = raw.indexOf('function renderDistJob('), end = raw.indexOf('\n}\n', start) + 2;
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { style: {}, classList: { add() {}, remove() {} } });
    return elements.get(id);
  };
  const sandbox = { $, jobStatusOf: () => ['执行中', ''], distStatusOf: () => ['执行中', ''],
    fmtNum: String, fmtDate: String, DIST_MODES: {}, PLATFORM_STATUS: {}, autoPendingItems: () => [],
    // renderDistJob 现在会经过 displayItemMessage 展示说明列；这里给同语义的桩
    displayItemMessage: item => String((item && item.message) || '—'),
    platformOf: () => ({ name: 'Fixture' }), platIcon: () => '', shotUrl: () => '', esc: String,
    /* 新增的「目标 / 运行」与「自校验」两列各自查一张映射表，原表格没有这两列。
     * 本用例只关心进度条文案与百分比，两列桩成固定值即可。 */
    goalStatusOf: () => ['后台上传', 'pill-gray'],
    validationSummaryOf: () => ['—', 'pill-gray'],
    modeToGoal: (m) => ({ preview: 'preview', fill: 'upload', submit: 'submit' }[m] || 'upload'),
    stageLabelOf: () => '' };
  vm.runInNewContext(raw.slice(start, end), sandbox);
  sandbox.renderDistJob({ status: 'running', items: [
    { accountId: 'a', accountName: '账号甲', status: 'running' },
    { accountId: 'b', accountName: '账号乙', status: 'running' },
    { accountId: 'c', accountName: '账号丙', status: 'pending' },
    { accountId: 'd', status: 'success' },
  ] }, 'history');
  assert.match($('#historyProgressText').textContent, /1\/4 已处理（25%）.*并行处理中 2 个账号：账号甲、账号乙/);
  assert.equal($('#historyProgressFill').style.width, '25%');
  console.log('PASS progress: all active accounts shown with accurate completion percentage');
}

(async () => { await queueTests(); await engineTests(); await unexpectedFailureTest(); progressTest(); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
