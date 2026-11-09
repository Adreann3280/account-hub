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

const CONFIRMABLE = ['need_confirm', 'failed', 'paused'];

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

  const steps = (item.steps || []).concat([{
    name: opts.stepName || '人工确认',
    ok: true,
    detail: String(opts.stepDetail || '').slice(0, 200),
  }]);

  const patch = {
    status: 'success',
    message: String(opts.message || '人工确认已完成（在保留的平台窗口里手动处理）').slice(0, 300),
    confirmedAt: new Date().toISOString(),
    confirmSource: opts.source === 'auto' ? 'auto' : 'manual',
    steps,
  };
  if (opts.platformStatus) patch.platformStatus = opts.platformStatus;
  // 人工接手后断点标记失效：留着 pausedAt 会让条目看起来"还停在某一步"
  if (item.status === 'paused') patch.pausedAt = null;
  if (opts.extra && typeof opts.extra === 'object') Object.assign(patch, opts.extra);

  const updated = db.updateJobItem(job.id, accId, patch);

  // 任务级状态跟着收敛：原本判失败/停在断点上的任务，等所有条目都不再挂着就改回已结束
  const rest = db.getJob(job.id).items || [];
  const hanging = rest.some((it) => ['pending', 'queued', 'running', 'scheduled'].includes(it.status));
  const bad = rest.some((it) => ['failed', 'need_confirm', 'paused'].includes(it.status));
  if (!hanging && !bad && ['failed', 'finished', 'paused'].includes(job.status)) {
    db.updateJob(job.id, { status: 'finished', error: null, finishedAt: new Date().toISOString() });
  }

  return { ok: true, item: updated, jobStatus: db.getJob(job.id).status };
}

module.exports = { confirmItem, CONFIRMABLE };
