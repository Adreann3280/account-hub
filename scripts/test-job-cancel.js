'use strict';
/* 「一键分发」右上角刷新的后端语义：终止手上这批分发，但什么都不删。
 *
 * 这个用例只测 lib/job-cancel.js 这一层（纯逻辑，不碰浏览器、不碰磁盘），
 * 重点是把几条"看起来该取消、其实不能碰"的边界钉住：
 *   - 定时任务（scheduled）不是"正在跑"，刷新不该顺手取消明天的稿子；
 *   - 已经往平台写过东西的条目不能假装没发生（取消 ≠ 撤回）；
 *   - 已经结束的任务不许被改写成「已终止」；
 *   - 取消之后执行器不许再把它翻回「进行中」，重试前必须清掉标志。
 */
const assert = require('node:assert/strict');
const control = require('../lib/task-control');
const jobCancel = require('../lib/job-cancel');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* 内存版 store：只实现 job-cancel 用到的那几个方法，行为和 lib/store.js 对齐
 * （updateJobItem 找不到条目返回 null，updateJob 找不到任务返回 null）。 */
function makeStore(seed) {
  const jobs = new Map(seed.map((job) => [job.id, JSON.parse(JSON.stringify(job))]));
  return {
    load: () => ({ jobs: Array.from(jobs.values()) }),
    getJob: (id) => jobs.get(id) || null,
    listJobs: () => Array.from(jobs.values()),
    updateJob(id, patch) {
      const job = jobs.get(id);
      if (!job) return null;
      Object.assign(job, patch);
      return job;
    },
    updateJobItem(id, accountId, patch) {
      const job = jobs.get(id);
      const item = job && (job.items || []).find((row) => row.accountId === accountId);
      if (!item) return null;
      Object.assign(item, patch);
      return item;
    },
  };
}

const item = (accountId, status, extra) => Object.assign({ accountId, status, platformStatus: 'none' }, extra || {});
const job = (id, status, items, extra) => Object.assign({ id, status, items }, extra || {});

/* ---------------- 1) 只停该停的 ---------------- */
{
  const store = makeStore([
    job('running-job', 'running', [
      item('acc-running', 'running', { executionStatus: 'running' }),
      item('acc-waiting', 'pending'),
      item('acc-paused', 'paused'),
      item('acc-done', 'success', { publishedExtId: 'bili-123', platformStatus: 'published' }),
      item('acc-submitted', 'need_confirm', { platformStatus: 'submitted' }),
      item('acc-failed', 'failed'),
    ]),
    job('pending-job', 'pending', [item('acc-queued', 'pending')]),
    job('scheduled-job', 'scheduled', [item('acc-later', 'pending')], { scheduledAt: '2030-01-01T00:00:00.000Z' }),
    job('finished-job', 'finished', [item('acc-old', 'success')]),
  ]);

  const result = jobCancel.cancelActive(store, { reason: '刷新' });
  assert.equal(result.count, 2, '只有 running/pending 两个任务该被终止：' + JSON.stringify(result.cancelled.map((r) => r.id)));
  assert.deepEqual(result.cancelled.map((r) => r.id).sort(), ['pending-job', 'running-job']);

  const runningJob = store.getJob('running-job');
  assert.equal(runningJob.status, 'cancelled');
  assert.equal(runningJob.error, null, '终止不是失败，error 必须清空');
  assert.ok(runningJob.cancelledAt, '要记下什么时候被终止的');
  assert.equal(runningJob.finishedAt, runningJob.cancelledAt, '终止即结束');

  const byId = (accountId) => runningJob.items.find((row) => row.accountId === accountId);
  assert.equal(byId('acc-running').status, 'cancelled', '正在跑的账号标已终止');
  assert.equal(byId('acc-running').executionStatus, 'cancelled');
  assert.match(byId('acc-running').message, /正在执行/, '正在跑的账号要提示去平台核对');
  assert.equal(byId('acc-waiting').status, 'cancelled', '还没开跑的账号标已终止');
  assert.match(byId('acc-waiting').message, /还没开始/);
  assert.equal(byId('acc-paused').status, 'cancelled', '停在断点上的也算没写出去');
  assert.equal(byId('acc-done').status, 'success', '已经发成功的不许改');
  assert.equal(byId('acc-done').platformStatus, 'published');
  assert.equal(byId('acc-submitted').status, 'need_confirm', '已提交平台的条目不动：取消不是撤回');
  assert.equal(byId('acc-failed').status, 'failed', '本来就失败的不用改成已终止');

  assert.equal(runningJob.summary.cancelled, 3);
  assert.equal(runningJob.summary.success, 1);

  const pendingJob = store.getJob('pending-job');
  assert.equal(pendingJob.status, 'cancelled');
  assert.equal(pendingJob.items[0].status, 'cancelled');

  assert.equal(store.getJob('scheduled-job').status, 'scheduled', '定时任务不归刷新管');
  assert.equal(store.getJob('scheduled-job').items[0].status, 'pending');
  assert.equal(store.getJob('finished-job').status, 'finished', '已结束的任务不许被改写');

  assert.deepEqual(jobCancel.activeJobs(store).map((row) => row.id), [], '终止之后再问就是没有在跑的了');
  assert.equal(jobCancel.activeJobs(store, { includeScheduled: true }).length, 1, '显式要求时才把定时任务算进来');
}

/* ---------------- 2) 单个任务 / 已经结束的任务 ---------------- */
{
  const store = makeStore([
    job('a', 'running', [item('acc-a', 'pending')]),
    job('b', 'finished', [item('acc-b', 'failed')]),
  ]);

  const row = jobCancel.cancelJob(store, 'a', { reason: '单个终止' });
  assert.ok(row, '在跑的任务能被单独终止');
  assert.equal(row.id, 'a');
  assert.equal(row.cancelled, 1);
  assert.equal(row.kept, 0);
  assert.equal(store.getJob('a').cancelReason, '单个终止');

  assert.equal(jobCancel.cancelJob(store, 'b'), null, '已结束的任务不会被改写');
  assert.equal(store.getJob('b').status, 'finished');
  assert.ok(jobCancel.cancelJob(store, 'b', { force: true }), '显式 force 才允许改写');
  assert.equal(store.getJob('b').status, 'cancelled');
  assert.equal(store.getJob('b').items[0].status, 'failed', 'force 也不把失败的条目假装成取消');

  assert.equal(jobCancel.cancelJob(store, 'missing'), null, '任务不存在返回 null');
}

/* ---------------- 3) isCancelled / clear / markRunning ---------------- */
{
  const store = makeStore([job('c', 'running', [item('acc-c', 'pending')])]);
  assert.equal(jobCancel.isCancelled('c', store), false);
  jobCancel.cancelJob(store, 'c');
  assert.equal(jobCancel.isCancelled('c', store), true, '进程内标志要立刻生效（执行器每条派发前都问）');

  // 库里已经是 cancelled 的任务，即使进程内标志没了（重启后）也要认
  jobCancel.clear('c');
  assert.equal(jobCancel.isCancelled('c', store), true, '重启后靠库里的 status 认出来');

  // 重试：清标志 + 状态回到 pending，执行器不能再被"该停了"拦住
  store.updateJob('c', { status: 'pending', cancelledAt: null, cancelReason: null });
  jobCancel.clear('c');
  assert.equal(jobCancel.isCancelled('c', store), false);

  const store2 = makeStore([job('d', 'running', [item('acc-d', 'pending')])]);
  assert.equal(jobCancel.markRunning(store2, 'd', { goal: 'submit' }), true);
  assert.equal(store2.getJob('d').status, 'running');
  assert.equal(store2.getJob('d').goal, 'submit', '额外字段要原样带过去');
  jobCancel.cancelJob(store2, 'd');
  assert.equal(jobCancel.markRunning(store2, 'd'), false, '已终止的任务不许被翻回进行中');
  assert.equal(store2.getJob('d').status, 'cancelled');
}

/* ---------------- 4) 条目级判定 ---------------- */
{
  const store = makeStore([job('e', 'running', [])]);
  assert.equal(jobCancel.wroteOut({ status: 'success' }), true);
  assert.equal(jobCancel.wroteOut({ status: 'pending', publishedExtId: 'x' }), true);
  assert.equal(jobCancel.wroteOut({ status: 'pending', platformStatus: 'submitted' }), true);
  assert.equal(jobCancel.wroteOut({ status: 'pending', platformStatus: 'draft_saved' }), false);
  assert.equal(jobCancel.wroteOut({ status: 'pending' }), false);

  assert.equal(jobCancel.cancelItem(store, 'e', { accountId: 'x', status: 'failed' }), false, '失败的条目不用改成取消');
  assert.equal(jobCancel.cancelItem(store, 'e', { accountId: 'x', status: 'pending', platformStatus: 'published' }), false);
  assert.equal(jobCancel.cancelItem(store, 'e', null), false);

  assert.deepEqual(jobCancel.summarize([
    { status: 'success' }, { status: 'cancelled' }, { status: 'cancelled' }, { status: 'need_confirm' },
  ]), { success: 1, failed: 0, needConfirm: 1, paused: 0, cancelled: 2 });
  assert.deepEqual(jobCancel.summarize(null), { success: 0, failed: 0, needConfirm: 0, paused: 0, cancelled: 0 });
}

/* ---------------- 5) 中止链路真的会打断正在跑的账号 ---------------- */
(async () => {
  const store = makeStore([job('live', 'running', [item('acc-live', 'running')])]);
  const seen = {};
  const task = control.run('live', 'acc-live', async () => {
    const current = control.current();
    await sleep(40);
    seen.cancelled = control.cancelled();
    seen.aborted = !!(current && current.controller.signal.aborted);
    seen.reason = current && current.controller.signal.reason ? current.controller.signal.reason.message : '';
    return 'done';
  });

  await sleep(10);
  jobCancel.cancelJob(store, 'live', { reason: '刷新' });
  await task;

  assert.equal(seen.cancelled, true, '任务内必须能读到"被取消了"');
  assert.equal(seen.aborted, true, 'AbortController 要真的被中止（浏览器动作靠它断掉）');
  assert.equal(seen.reason, '刷新', '中止理由原样传下去，而不是那句人工接管的话');

  // 人工接管那条链还得是原来的文案（改动只加了可选参数，不能把既有语义换掉）
  const manualTask = control.run('live', 'acc-manual', async () => {
    const current = control.current();
    await sleep(30);
    return current && current.controller.signal.reason ? current.controller.signal.reason.message : '';
  });
  await sleep(10);
  control.cancel('live', 'acc-manual');
  assert.match(await manualTask, /人工接管/, '不传 reason 时保持原提示');

  console.log('PASS: job-cancel stops active work without touching content or 已提交 entries');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
