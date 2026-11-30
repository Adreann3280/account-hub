'use strict';
/**
 * 任务条目的统一「收口」入口。
 *
 * `need_confirm` / 人工修好的 `failed` 都是"引擎已退出、等人在保留窗口里接手"的终态。
 * 把条目收敛成 success 这件事必须只有一条实现：
 * 手动点「确认已完成」和后台自动核验（lib/auto-confirm.js）走的是同一段逻辑，
 * 否则很容易出现「每个账号=成功、任务=失败」这种自相矛盾的展示。
 */
const store = require('./store');
const { executionStatusOf } = require('./job-status');

const CONFIRMABLE = ['need_confirm', 'failed', 'paused'];

/**
 * 任务级收敛：所有条目都不再挂着（没有排队/执行中，也没有 failed/need_confirm/paused）时
 * 把任务改成 finished。
 *
 * 两条判定并存：
 *  - 旧口径看 status（successes/skipped 混着也算结束）；
 *  - 新口径看 executionStatus：所有条目都是 completed/cancelled 且没有 blocked/failed 也算结束。
 *    这条是为 upload / preview 目标准备的 —— 它们的 status 可能停在 need_confirm（等人接手窗口），
 *    但本次目标已经达成，任务不该永远显示"进行中"。
 */
function convergeJob(db, jobId) {
  const job = db.getJob(jobId);
  if (!job) return null;
  const rest = job.items || [];
  const hanging = rest.some((it) => ['pending', 'queued', 'running', 'scheduled'].includes(it.status));
  const bad = rest.some((it) => ['failed', 'need_confirm', 'paused'].includes(it.status));
  const execAllDone = rest.length > 0 && rest.every((it) => {
    const e = executionStatusOf(it);
    return e === 'completed' || e === 'cancelled';
  });
  const execStuck = rest.some((it) => {
    const e = executionStatusOf(it);
    return e === 'blocked' || e === 'failed';
  });
  const converged = (!hanging && !bad) || (execAllDone && !execStuck);
  if (!converged) return job.status;
  if (!['failed', 'finished', 'paused'].includes(job.status)) return job.status;
  db.updateJob(job.id, { status: 'finished', error: null, finishedAt: new Date().toISOString() });
  return db.getJob(job.id).status;
}

/**
 * 把一条任务条目标记为成功，并顺手收敛任务级状态。
 * @param {string} jobId
 * @param {string} accountId
 * @param {object} opts
 * @param {string} opts.message   写进条目的说明文案（前端任务表直接展示）
 * @param {'manual'|'auto'} opts.source 结论来源，用于事后区分"人点的"和"机器核验的"
 * @param {string} [opts.platformStatus] success | reviewing | unknown
 * @param {string} [opts.stepName] 追加到步骤列表里的名字
 * @param {string} [opts.stepDetail]
 * @param {object} [opts.extra] 额外写入条目的字段（如 shareUrl / publishedExtId）
 * @param {object} [deps] 仅供测试注入假 store，运行时不传
 * @returns {{ok:boolean, code?:number, error?:string, item?:object, jobStatus?:string}}
 */
function confirmItem(jobId, accountId, opts = {}, deps = {}) {
  const db = deps.store || store;
  const job = db.getJob(jobId);
  if (!job) return { ok: false, code: 404, error: '任务不存在' };

  const accId = String(accountId);
  const item = (job.items || []).find((it) => it.accountId === accId);
  if (!item) return { ok: false, code: 404, error: '该账号不在这个任务里' };

  // 只收"人还能接手"的状态：已成功的重复收口会覆盖原有结论，执行中的由引擎自己写
  if (!CONFIRMABLE.includes(item.status)) {
    return {
      ok: false,
      code: 409,
      error: item.status === 'success' ? '该条目已是成功状态' : '该条目由引擎执行中，等它自己结束',
    };
  }

  /* 「点过发布但结果不明」不许被一句"确认已完成"悄悄写成成功。
   * 这种条目最需要人真的去平台后台看一眼：说不出结果就再点一次发布 = 重复投稿。
   * 人工确认仍然允许，但必须带 allowUnknown 显式表态（前端那个二次确认弹窗就是表态），
   * 并且平台状态保持 submit_unknown 不变 —— 记录里要留下"当时其实不确定"这个事实。 */
  const platformUnknown = String(item.platformStatus || '') === 'submit_unknown';
  if (platformUnknown && opts.allowUnknown !== true) {
    return {
      ok: false,
      code: 409,
      error: '该条目上次发布的结果没有确认。请先到平台后台确认内容是否真的发出去了，再显式确认。',
      errorCode: 'PLATFORM_STATUS_UNKNOWN',
    };
  }

  const steps = (item.steps || []).concat([{
    name: opts.stepName || '人工确认',
    ok: true,
    detail: String(opts.stepDetail || '').slice(0, 200),
  }]);

  const patch = {
    status: 'success',
    // 本次目标已达成。与 platformStatus 正交：这里只说明"不用再跑"，
    // "平台上到底公开了没有"由 platformStatus 单独回答。
    executionStatus: 'completed',
    message: String(opts.message || '人工确认已完成（在保留的平台窗口里手动处理）').slice(0, 300),
    confirmedAt: new Date().toISOString(),
    confirmSource: opts.source === 'auto' ? 'auto' : 'manual',
    steps,
  };
  if (opts.platformStatus) patch.platformStatus = opts.platformStatus;
  /* 结果未明时，人工确认只确认"人已经看到平台结果"，不抹掉平台状态本身。
   * 抹掉就等于用一句"他说确认了"覆盖"其实不确定"，下一次 decideResume 会把这条当 done。 */
  if (platformUnknown && !patch.platformStatus) patch.platformStatus = 'submit_unknown';
  // 人工接手后断点标记失效：留着 pausedAt 会让条目看起来"还停在某一步"
  if (item.status === 'paused') patch.pausedAt = null;
  if (opts.extra && typeof opts.extra === 'object') Object.assign(patch, opts.extra);

  const updated = db.updateJobItem(job.id, accId, patch);

  // 任务级状态跟着收敛：原本判失败/停在断点上的任务，等所有条目都不再挂着就改回已结束
  convergeJob(db, job.id);

  return { ok: true, item: updated, jobStatus: db.getJob(job.id).status };
}

/**
 * 把条目标记为"卡住等人"，并同样收敛任务级状态。
 *
 * 为什么需要独立入口：blocked 是新的执行状态，但**不是**新的 status ——
 * status 仍然是 need_confirm（前端历史逻辑按它渲染「待确认」按钮）。
 * 两者分开写是有意的：executionStatus 回答"为什么停下"，status 回答"前端怎么显示"。
 *
 * @param {string} jobId
 * @param {string} accountId
 * @param {{reason?:string, message?:string, platformStatus?:string, stepName?:string,
 *          stepDetail?:string, extra?:object}} [opts]
 * @param {object} [deps] 仅供测试注入假 store
 * @returns {{ok:boolean, code?:number, error?:string, item?:object, jobStatus?:string}}
 */
function markBlocked(jobId, accountId, opts = {}, deps = {}) {
  const db = deps.store || store;
  const job = db.getJob(jobId);
  if (!job) return { ok: false, code: 404, error: '任务不存在' };
  const accId = String(accountId);
  const item = (job.items || []).find((it) => it.accountId === accId);
  if (!item) return { ok: false, code: 404, error: '该账号不在这个任务里' };

  const reason = String(opts.reason || opts.message || '需要人工处理').slice(0, 300);
  const steps = (item.steps || []).concat([{
    name: opts.stepName || '等待人工',
    ok: false,
    detail: String(opts.stepDetail || reason).slice(0, 200),
  }]);
  const patch = {
    status: 'need_confirm',
    executionStatus: 'blocked',
    message: reason,
    reason,
    steps,
    blockedAt: new Date().toISOString(),
  };
  if (opts.platformStatus) patch.platformStatus = opts.platformStatus;
  if (opts.extra && typeof opts.extra === 'object') Object.assign(patch, opts.extra);

  const updated = db.updateJobItem(job.id, accId, patch);
  convergeJob(db, job.id);
  return { ok: true, item: updated, jobStatus: db.getJob(job.id).status };
}

module.exports = { confirmItem, markBlocked, convergeJob, CONFIRMABLE };
