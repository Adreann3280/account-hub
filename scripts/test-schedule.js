'use strict';
/**
 * 定时 / 排期发布 回归脚本（纯逻辑，**不启动浏览器**、不碰账号数据）
 *
 * 跑法：node scripts/test-schedule.js
 * 失败任意一项 → process.exitCode = 1
 *
 * 注意：本脚本会往真实库 data/db.json 里临时写任务，结束时必须全部删掉并落盘，
 * 绝不能留下测试数据（库里有真实账号）。
 */
const store = require('../lib/store');
const scheduler = require('../lib/scheduler');

let pass = 0;
let fail = 0;

const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log('  ✓ ' + msg);
  } else {
    fail++;
    console.log('  ✗ ' + msg);
    process.exitCode = 1;
  }
};
const section = (title) => console.log('\n' + title);

const MIN = 60 * 1000;
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

// 跑之前的现场快照：结束时用来验证"没留垃圾"
const db = store.load();
const baseJobCount = db.jobs.length;
const baseLogIds = new Set(db.logs.map((l) => l.id));
const testJobIds = new Set();

/** 造一个任务并把 id 记进待清理清单 */
function makeJob(job) {
  const row = store.createJob(
    Object.assign(
      {
        title: '【测试】定时发布',
        mode: 'preview',
        content: { title: '测试内容', desc: '测试正文', topics: [] },
        items: [],
      },
      job
    )
  );
  testJobIds.add(row.id);
  return row;
}

async function main() {
  section('[0] 导入不产生副作用');
  ok(scheduler.isRunning() === false, 'require(lib/scheduler) 后 isRunning() = false（不自动 start）');
  ok(typeof scheduler.tick === 'function' && typeof scheduler.start === 'function', '导出 tick / start');

  // ---------------------------------------------------------------- 1
  section('[1] createJob 透传 scheduledAt');
  {
    const at = iso(10 * MIN);
    const job = makeJob({ scheduledAt: at, status: 'scheduled' });
    const back = store.getJob(job.id);
    ok(!!back, 'createJob 后可读回');
    ok(back.scheduledAt === at, `scheduledAt 原样保留（${back.scheduledAt}）`);
    ok(back.status === 'scheduled', `status = ${back.status}（期望 scheduled）`);

    const plain = makeJob({});
    const p = store.getJob(plain.id);
    ok(p.scheduledAt === null, `未传 scheduledAt 时默认 null（实际 ${String(p.scheduledAt)}）`);
    ok(p.status === 'pending', '未传 status 时仍是 pending（默认行为未变）');

    // 下面几个用例要干净的现场，先让这两个任务退出"队列"
    store.updateJob(job.id, { status: 'archived' });
    store.updateJob(plain.id, { status: 'archived' });
  }

  // ---------------------------------------------------------------- 2
  section('[2] listDueJobs 只捞到点任务');
  let pastJob = null;
  {
    pastJob = makeJob({ title: '【测试】已到点', status: 'scheduled', scheduledAt: iso(-5 * MIN) });
    const futureJob = makeJob({ title: '【测试】未到点', status: 'scheduled', scheduledAt: iso(30 * MIN) });
    const pendingJob = makeJob({ title: '【测试】立即任务', status: 'pending', scheduledAt: null });

    const due = store.listDueJobs();
    const dueIds = due.map((j) => j.id);
    ok(dueIds.indexOf(pastJob.id) >= 0, '过去时间的 scheduled 任务被捞起');
    ok(dueIds.indexOf(futureJob.id) < 0, '未来时间的任务未被捞起');
    ok(dueIds.indexOf(pendingJob.id) < 0, 'status=pending 的任务未被捞起（只认 scheduled）');
    ok(due.filter((j) => testJobIds.has(j.id)).length === 1, '本次构造的三个任务里只命中 1 个');
    ok(due.length <= 50, `返回条数 ${due.length} ≤ 50`);

    // 升序：越早到期越靠前
    const ts = due.map((j) => new Date(j.scheduledAt).getTime());
    ok(ts.every((t, i) => i === 0 || ts[i - 1] <= t), '结果按 scheduledAt 升序');
  }

  // ---------------------------------------------------------------- 3
  section('[3] scheduledAt 非法时不崩、不被捡起');
  {
    let threw = null;
    let badJob = null;
    try {
      badJob = makeJob({ title: '【测试】脏时间', status: 'scheduled', scheduledAt: 'not-a-date' });
    } catch (e) {
      threw = e;
    }
    ok(!threw, 'createJob 接受非法 scheduledAt（不抛错）');

    let due = null;
    try {
      due = store.listDueJobs(new Date());
    } catch (e) {
      due = null;
    }
    ok(Array.isArray(due), 'listDueJobs 遇到非法时间不抛异常');
    ok(due && due.every((j) => j.id !== badJob.id), '非法时间的任务不会被捡起');

    // 传一个坏基准时间也不该崩
    let safe = true;
    try {
      store.listDueJobs(new Date('not-a-date'));
    } catch (e) {
      safe = false;
    }
    ok(safe, 'now 参数非法时降级为当前时间，不抛异常');
  }

  // ---------------------------------------------------------------- 4
  section('[4] countScheduled');
  {
    const expect = store.load().jobs.filter((j) => j.status === 'scheduled').length;
    ok(store.countScheduled() === expect, `countScheduled() = ${store.countScheduled()}（期望 ${expect}）`);
    ok(expect >= 3, '现场至少 3 个 scheduled 任务（过去/未来/非法时间）');

    const before = store.countScheduled();
    const tmp = makeJob({ title: '【测试】计数', status: 'scheduled', scheduledAt: iso(60 * MIN) });
    ok(store.countScheduled() === before + 1, '新增 scheduled 后计数 +1');
    store.updateJob(tmp.id, { status: 'archived' });
    ok(store.countScheduled() === before, '移出队列后计数还原');
  }

  // ---------------------------------------------------------------- 5
  section('[5] start 幂等 / isRunning / stop');
  {
    // 先把现场所有测试任务的 scheduled 状态撤掉，避免 start 的立即 tick 真去跑任务
    for (const id of testJobIds) {
      const j = store.getJob(id);
      if (j && j.status === 'scheduled') store.updateJob(id, { status: 'archived' });
    }

    const noop = async () => {};
    const first = scheduler.start({ intervalMs: 60 * 1000, runner: noop });
    const second = scheduler.start({ intervalMs: 60 * 1000, runner: noop });
    ok(first === true, '首次 start 返回 true');
    ok(second === false, '已启动时再次 start 返回 false（幂等）');
    ok(scheduler.isRunning() === true, 'isRunning() = true');
    ok(scheduler.stop() === true, 'stop 返回 true');
    ok(scheduler.isRunning() === false, 'stop 后 isRunning() = false');
    ok(scheduler.stop() === false, '重复 stop 返回 false');
  }

  // ---------------------------------------------------------------- 6
  section('[6] tick 注入假 runner');
  {
    const job = makeJob({ title: '【测试】tick', status: 'scheduled', scheduledAt: iso(-1 * MIN) });
    const calls = [];
    let statusInRunner = null;
    const fake = async (jobId) => {
      calls.push(jobId);
      const j = store.getJob(jobId);
      statusInRunner = j ? j.status : null;
    };

    let r = null;
    try {
      r = await scheduler.tick({ runner: fake });
    } catch (e) {
      r = null;
    }
    ok(!!r, 'tick 正常返回');
    ok(r && r.picked === 1, `picked = ${r && r.picked}（期望 1，只捞到本用例任务）`);
    ok(r && r.ok === 1 && r.failed === 0, `ok/failed = ${r && r.ok}/${r && r.failed}（期望 1/0）`);
    ok(calls.length === 1 && calls[0] === job.id, `runner 被调用 1 次且 jobId 匹配（${calls.length} 次）`);
    ok(statusInRunner === 'pending', `runner 内看到的 status = ${statusInRunner}（期望 pending，先抢占再执行）`);

    // 第二轮：任务已被抢走（pending），不应再被捞起
    const r2 = await scheduler.tick({ runner: fake });
    ok(r2.picked === 0, `再次 tick 不会重复执行（picked = ${r2.picked}）`);
  }

  // ---------------------------------------------------------------- 7
  section('[7] 单个任务异常不影响整批');
  {
    const bad = makeJob({ title: '【测试】会炸的任务', status: 'scheduled', scheduledAt: iso(-3 * MIN) });
    const good = makeJob({ title: '【测试】正常任务', status: 'scheduled', scheduledAt: iso(-2 * MIN) });
    const calls = [];
    const fake = async (jobId) => {
      calls.push(jobId);
      if (jobId === bad.id) throw new Error('模拟浏览器启动失败');
    };

    let r = null;
    let threw = false;
    try {
      r = await scheduler.tick({ runner: fake });
    } catch (e) {
      threw = true;
    }
    ok(!threw, 'runner 抛错时 tick 不向外抛');
    ok(r && r.picked === 2, `picked = ${r && r.picked}（期望 2）`);
    ok(r && r.failed === 1 && r.ok === 1, `ok/failed = ${r && r.ok}/${r && r.failed}（期望 1/1）`);

    const badAfter = store.getJob(bad.id);
    ok(badAfter.status === 'failed', `失败任务 status = ${badAfter.status}（期望 failed）`);
    ok(!!badAfter.error && badAfter.error.indexOf('模拟浏览器启动失败') >= 0, `失败任务带 error 字段（「${badAfter.error}」）`);

    const goodAfter = store.getJob(good.id);
    ok(goodAfter.status === 'pending', `后续任务仍被执行（status = ${goodAfter.status}）`);
    ok(calls.length === 2, `两个任务都进过 runner（${calls.length} 次）`);
    ok(calls[0] === bad.id, '按 scheduledAt 升序执行：先炸的那个在前');
  }

  // ---------------------------------------------------------------- 8
  section('[8] 清理测试数据');
  {
    db.jobs = db.jobs.filter((j) => !testJobIds.has(j.id));
    // 调度器写的 schedule 日志（accountId 为 null）也一并清掉，别污染日志页
    db.logs = db.logs.filter((l) => baseLogIds.has(l.id) || l.action !== 'schedule');
    store.save();
    store.flush();

    const after = store.load();
    ok(after.jobs.every((j) => !testJobIds.has(j.id)), '所有测试任务已从 db.jobs 删除');
    ok(after.jobs.length === baseJobCount, `任务总数还原：${after.jobs.length} / 跑之前 ${baseJobCount}`);
    ok(after.logs.every((l) => baseLogIds.has(l.id) || l.action !== 'schedule'), '测试产生的 schedule 日志已清除');
    ok(after.logs.length <= 500, `日志条数 ${after.logs.length}（未超上限）`);
  }

  section('结果');
  console.log(`  结果：${pass} 通过 / ${fail} 失败`);
  if (fail) process.exitCode = 1;
}

main().catch((e) => {
  // 兜底：任何未预料的异常都要尽量把测试数据清掉，再报失败
  console.log('  ✗ 脚本异常：' + (e && e.message ? e.message : e));
  try {
    db.jobs = db.jobs.filter((j) => !testJobIds.has(j.id));
    db.logs = db.logs.filter((l) => baseLogIds.has(l.id) || l.action !== 'schedule');
    store.save();
    store.flush();
  } catch (e2) {}
  process.exitCode = 1;
});
