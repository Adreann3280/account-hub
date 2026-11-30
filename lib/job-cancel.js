'use strict';
/* 终止还在跑的发布任务 —— 「一键分发」右上角那个「刷新」按钮的语义就是它：
 *
 *   刷新 = 把这次分发停下来，但控制台里已经填好的视频和文案原样留着。
 *
 * 三层落点，少任何一层都会留下洞：任务显示已终止、浏览器还在点；或者
 * 条目被取消之后又被执行器收尾时改回「失败」。
 *
 * 1) 任务级：job.status 收敛到 'cancelled'。
 *    这个词表全仓早就预留好了 —— lib/job-status.js 的 LEGACY_STATUS_TO_EXECUTION
 *    把 skipped/cancelled 折成 'cancelled'，store.isFinishedHistory、
 *    job-finalize.convergeJob（只在 failed/finished/paused 上收口）、
 *    前端 isJobDone 都认它。缺的只是「真的有人去写它」。
 *
 * 2) 条目级：还没往平台写过东西的条目（platformWroteOut 为假）标 'cancelled'。
 *    已经提交/已发布的不动 —— 取消是"别再继续"，不是"把平台上已有的作品撤回"。
 *
 * 3) 线程级：正在跑的账号立刻中断。直接复用人工接管那条中止链路
 *    （lib/task-control.js）：它在每次 Playwright 动作前 assertOpen，
 *    被取消的条目之后所有的状态回写都会被 store.updateJobItem 里的
 *    task-control.cancelled() 守卫静默丢弃，不会把「已取消」翻回去。
 *
 * 另外留一个进程内的 stop 标志：执行器每派发一个账号前问一次
 * （isCancelled），保证点过刷新之后不会有新账号接着开跑 ——
 * 否则队列里排着的十几个账号会一个接一个开始，取消就形同虚设。
 */
const control = require('./task-control');
const jobStatus = require('./job-status');

/* 只停「已经在跑 / 在排队」的任务。scheduled（定时还没到点）不在此列 ——
 * 定时是用户给未来排的队，刷新页面不该顺手把明天的稿子一起取消。 */
const ACTIVE_JOB_STATUS = ['pending', 'queued', 'running'];

/* 还"活着"的条目状态：这些才值得改成已取消。已经 failed / need_confirm 的
 * 本来就不会再跑，改它对用户没有任何信息增量。 */
const OPEN_ITEM_STATUS = ['pending', 'queued', 'running', 'paused', 'retry_wait'];

const DEFAULT_REASON = '刷新已终止本次分发';

const stamp = () => new Date().toISOString();
const text = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 200);

/* 进程内「这批任务该停」的标志。命中的任务 id 会一直留着直到有人重试它
 * （clear）；任务 id 全局唯一，不会误伤后来的任务。 */
const stopped = new Set();

function jobsOf(store) {
  if (!store) return [];
  if (typeof store.load === 'function') {
    const db = store.load();
    return (db && Array.isArray(db.jobs) ? db.jobs : []).filter(Boolean);
  }
  if (typeof store.listJobs === 'function') return (store.listJobs(1000) || []).filter(Boolean);
  return [];
}

/** 这个任务是不是已经被终止（进程内标志，或库里已经是 cancelled） */
function isCancelled(jobId, store) {
  const id = String(jobId || '');
  if (!id) return false;
  if (stopped.has(id)) return true;
  if (store && typeof store.getJob === 'function') {
    const job = store.getJob(id);
    if (job && (job.status === 'cancelled' || job.status === 'canceled')) return true;
  }
  return false;
}

/** 重试前必须清掉「已终止」标志，否则执行器会以为这条任务还在被取消状态里 */
function clear(jobId) {
  return stopped.delete(String(jobId || ''));
}

/* 执行器开跑前用这个代替直接写 status:'running'：
 * 万一用户正好在"点了开始分发 → 引擎还没起来"的缝里点了刷新，
 * 引擎不能再把已经终止的任务翻回「进行中」。返回是否真的跑起来了。 */
function markRunning(store, jobId, extra) {
  if (isCancelled(jobId, store)) return false;
  store.updateJob(jobId, Object.assign({ status: 'running', finishedAt: null, error: null }, extra || {}));
  return true;
}

/** 这条条目是不是已经往平台上写过东西（写了就不能假装它没发生） */
function wroteOut(item) {
  if (!item) return false;
  if (item.status === 'success') return true;
  if (item.publishedExtId || item.extId) return true;
  try { return !!jobStatus.platformWroteOut(item.platformStatus || ''); } catch (_) { return false; }
}

/**
 * 给单条打「已取消」。
 * 返回 true 表示这一条真的被改成取消了（false = 本来就不用动 / 平台上已有痕迹）。
 */
function cancelItem(store, jobId, item, opts) {
  const options = opts || {};
  if (!item || !item.accountId || !store) return false;
  if (wroteOut(item)) return false;
  const open = OPEN_ITEM_STATUS.includes(item.status)
    || !!jobStatus.isExecutionActive(item.executionStatus || '');
  if (!open) return false;
  store.updateJobItem(jobId, item.accountId, {
    status: 'cancelled',
    executionStatus: 'cancelled',
    message: options.message || '已终止：刷新时还没开始',
    cancelledAt: stamp(),
  });
  return true;
}

function summarize(items) {
  const rows = Array.isArray(items) ? items : [];
  const count = (state) => rows.filter((it) => it && it.status === state).length;
  return {
    success: count('success'),
    failed: count('failed'),
    needConfirm: count('need_confirm'),
    paused: count('paused'),
    cancelled: count('cancelled'),
  };
}

/**
 * 终止一个任务：中断正在跑的账号、给没写过平台的条目打取消、把任务收敛到 cancelled。
 * jobRef 可以是 job 对象或 id。返回给接口/日志用的摘要，任务不存在返回 null。
 */
function cancelJob(store, jobRef, opts) {
  if (!store) return null;
  const options = opts || {};
  const job = typeof jobRef === 'string' ? store.getJob(jobRef) : jobRef;
  if (!job || !job.id) return null;
  /* 已经结束的不再改写：并发下执行器可能刚好收敛完，
   * 把一条 finished 的任务盖成 cancelled 是凭空造出来的"取消"。
   * 定时任务是特例：它不算"正在跑"，只有调用方明确要连定时一起停
   * （includeScheduled）或强制（force）时才收。 */
  const forced = !!options.force || (!!options.includeScheduled && job.status === 'scheduled');
  if (!ACTIVE_JOB_STATUS.includes(job.status) && !forced) return null;

  const reason = text(options.reason || DEFAULT_REASON, 120);
  /* 顺序要紧：先立"该停了"的事实（进程内标志 + 中断正在跑的账号），再写库。
   * 执行器在 catch/finally 里回头写终态时，读到的已经是被取消的任务。 */
  stopped.add(String(job.id));
  const items = Array.isArray(job.items) ? job.items.slice() : [];
  for (const item of job.items || []) {
    if (item && item.accountId) control.cancel(job.id, item.accountId, reason);
  }
  let cancelled = 0;
  for (const item of items) {
    const inFlight = item && item.status === 'running';
    const message = inFlight
      ? '已终止：刷新时正在执行，平台若已收到提交请人工核对'
      : '已终止：刷新时还没开始';
    if (cancelItem(store, job.id, item, { message })) cancelled += 1;
  }
  const after = store.getJob(job.id) || job;
  const summary = summarize(after.items);
  store.updateJob(job.id, {
    status: 'cancelled',
    finishedAt: stamp(),
    cancelledAt: stamp(),
    cancelReason: reason,
    error: null,
    summary,
  });
  return {
    id: job.id,
    title: text(job.title || (job.content && job.content.title) || '', 80),
    contentType: job.contentType || (job.content && job.content.contentType) || 'video',
    status: 'cancelled',
    cancelReason: reason,
    cancelled,
    kept: Math.max(0, (after.items || []).length - cancelled),
    summary,
  };
}

/** 当前还在跑/排队的任务（刷新前用它知道要停几个） */
function activeJobs(store, opts) {
  const options = opts || {};
  const allowed = options.includeScheduled ? ACTIVE_JOB_STATUS.concat('scheduled') : ACTIVE_JOB_STATUS;
  return jobsOf(store).filter((job) => allowed.includes(job.status));
}

/**
 * 终止所有还在跑/排队的任务 —— 「刷新」按钮背后就是这一句。
 * includeScheduled: true 才会连定时未到点的任务一起停（默认不动）。
 */
function cancelActive(store, opts) {
  const options = opts || {};
  const jobs = activeJobs(store, options);
  const cancelled = [];
  for (const job of jobs) {
    const row = cancelJob(store, job, options);
    if (row) cancelled.push(row);
  }
  /* 定时任务默认不动，但要如实告诉调用方"还有几条在排队"，
   * 免得用户以为刷新把明天的稿子也一起停了（或者反过来，以为没停干净）。 */
  const scheduled = options.includeScheduled
    ? 0
    : jobsOf(store).filter((job) => job.status === 'scheduled').length;
  return { count: cancelled.length, cancelled, skipped: jobs.length - cancelled.length, scheduled };
}

module.exports = {
  ACTIVE_JOB_STATUS,
  DEFAULT_REASON,
  isCancelled,
  clear,
  markRunning,
  cancelItem,
  cancelJob,
  cancelActive,
  activeJobs,
  summarize,
  wroteOut,
};
