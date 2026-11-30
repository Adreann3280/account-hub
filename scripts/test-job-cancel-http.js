'use strict';
// HTTP-level regression for POST /api/jobs/cancel (what the 「刷新」button calls).
// A freshly booted fixture server has no running job to stop (startup recovery
// settles those), so this drives the route through the states it can prove over
// HTTP: nothing to cancel, a soon-to-fire scheduled job that must survive a plain
// refresh, the explicit includeScheduled opt-in, and the finished/missing guards.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');

(async () => {
  const root = path.resolve(__dirname, '..');
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-job-cancel-http-'));
  const later = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
  const earlier = new Date(Date.now() - 3600 * 1000).toISOString();

  const scheduledJob = {
    id: 'fixture-scheduled', status: 'scheduled', contentType: 'video', mode: 'fill',
    title: '明早的分发', scheduledAt: later, createdAt: earlier,
    items: [
      { accountId: 'fixture-acc-1', platform: 'douyin', status: 'pending', executionStatus: 'queued', platformStatus: 'none' },
      { accountId: 'fixture-acc-2', platform: 'douyin', status: 'pending', executionStatus: 'queued', platformStatus: 'none' },
    ],
  };
  const finishedJob = {
    id: 'fixture-finished', status: 'finished', contentType: 'video', mode: 'fill',
    title: '早就发完的分发', createdAt: earlier, finishedAt: earlier,
    items: [{ accountId: 'fixture-acc-1', platform: 'douyin', status: 'success', platformStatus: 'published', at: earlier }],
  };

  fs.writeFileSync(path.join(isolated, 'db.json'), JSON.stringify({
    version: 1,
    accounts: [
      { id: 'fixture-acc-1', platform: 'douyin', nickname: 'Fixture One' },
      { id: 'fixture-acc-2', platform: 'douyin', nickname: 'Fixture Two' },
    ],
    contents: [], metrics: [], logs: [], ipLabels: {}, accountMerges: [],
    jobs: [scheduledJob, finishedJob],
  }));

  const port = await new Promise(resolve => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const p = server.address().port;
      server.close(() => resolve(p));
    });
  });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: isolated, AH_PORT: String(port), AH_NO_SEED: '1', YICHEN_VAULT_DIR: path.join(isolated, 'vault') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', b => { logs += b; });
  child.stderr.on('data', b => { logs += b; });
  const base = 'http://127.0.0.1:' + port;
  const json = async (url, method = 'GET', body) => {
    const r = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, value: await r.json() };
  };
  const jobOf = async id => (await json('/api/jobs/' + id)).value.job;

  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('Fixture server stopped: ' + logs);
      try { if ((await json('/api/storage/cleanup')).status === 200) { ready = true; break; } } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);

    // A refresh with nothing running is a no-op, and it never eats future work.
    const idle = await json('/api/jobs/cancel', 'POST', { reason: '刷新' });
    assert.equal(idle.status, 200, JSON.stringify(idle.value));
    assert.equal(idle.value.ok, true);
    assert.equal(idle.value.count, 0);
    assert.deepEqual(idle.value.cancelled, []);
    // It also reports what it deliberately left alone, so nobody thinks a refresh
    // quietly dropped tomorrow's queue.
    assert.equal(idle.value.scheduled, 1);
    const stillScheduled = await jobOf('fixture-scheduled');
    assert.equal(stillScheduled.status, 'scheduled');
    assert.deepEqual(stillScheduled.items.map(item => item.status), ['pending', 'pending']);

    // Finished work is not something a cancel can rewrite.
    const finishedCancel = await json('/api/jobs/cancel', 'POST', { jobId: 'fixture-finished' });
    assert.equal(finishedCancel.status, 409, JSON.stringify(finishedCancel.value));
    assert.equal(finishedCancel.value.code, 'NOT_ACTIVE');
    assert.match(finishedCancel.value.error, /不需要终止/);
    assert.equal((await json('/api/jobs/cancel', 'POST', { jobId: 'fixture-missing' })).status, 404);

    // Opting into scheduled work stops the queue the user explicitly asked to stop.
    const cancelled = await json('/api/jobs/cancel', 'POST', { reason: '手动停止定时分发', includeScheduled: true });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.value));
    assert.equal(cancelled.value.count, 1);
    assert.equal(cancelled.value.scheduled, 0, 'nothing is left scheduled once it was explicitly stopped');
    assert.deepEqual(cancelled.value.cancelled.map(row => row.id), ['fixture-scheduled']);
    assert.equal(cancelled.value.cancelled[0].cancelReason, '手动停止定时分发');
    assert.equal(cancelled.value.cancelled[0].cancelled, 2);
    assert.equal(cancelled.value.cancelled[0].kept, 0);

    const after = await jobOf('fixture-scheduled');
    assert.equal(after.status, 'cancelled');
    assert.ok(after.cancelledAt, 'cancelled job records when it stopped');
    assert.equal(after.cancelReason, '手动停止定时分发');
    assert.deepEqual(after.items.map(item => item.status), ['cancelled', 'cancelled']);
    assert.deepEqual(after.items.map(item => item.executionStatus), ['cancelled', 'cancelled']);
    assert.ok(after.items.every(item => /已终止/.test(item.message)));
    assert.equal(after.summary && after.summary.cancelled, 2);

    // The content of the job is untouched — cancelling stops work, it does not delete input.
    assert.equal(after.title, '明早的分发');
    assert.equal(after.contentType, 'video');
    const stillFinished = await jobOf('fixture-finished');
    assert.equal(stillFinished.status, 'finished');
    assert.equal(stillFinished.items[0].status, 'success');
    assert.equal(stillFinished.items[0].platformStatus, 'published');

    // A double click (or a second refresh) stays a no-op instead of erroring.
    const again = await json('/api/jobs/cancel', 'POST', { reason: '刷新', includeScheduled: true });
    assert.equal(again.status, 200);
    assert.equal(again.value.count, 0);

    // The cancelled job is still listed and still retryable, so a refresh is recoverable.
    const listed = ((await json('/api/jobs')).value.jobs || []).find(row => row.id === 'fixture-scheduled');
    assert.ok(listed, 'cancelled job stays in the task list');
    assert.equal(listed.status, 'cancelled');

    console.log('PASS: /api/jobs/cancel stops queued work, spares finished work and keeps the job content');
  } finally {
    child.kill();
    try { fs.rmSync(isolated, { recursive: true, force: true }); } catch (_) {}
  }
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
