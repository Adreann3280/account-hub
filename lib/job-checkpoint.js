'use strict';
/**
 * 检查点与"提交不明"防护。
 *
 * 要解决的问题很具体：点了"发布"之后，如果进程崩了、网断了、页面被关了，
 * 我们**不知道平台收没收到**。这时唯一安全的动作是**回查**，不是再点一次。
 * 改造前的做法是全靠 `item.status === 'need_confirm'` + 人工判断，
 * 而 `job-finalize.js` 的 confirmItem 会把 need_confirm 直接记成 success ——
 * 于是"不知道发没发"变成了"已发布"。
 *
 * 这里用写前意图（write-ahead intent）：
 *   1. 点发布**之前**先落盘 { action:'submit', attemptedAt, attempt, generation }
 *   2. 写盘失败就**不点**（宁可失败，也不能出现"点了但没记录"）
 *   3. 点到之后落盘平台返回的标识
 * 重启后只要看到 submit 意图存在、但没有结果记录，就判 submit_unknown，只许回查。
 *
 * 平台一般不提供端到端幂等。所以这里**不承诺**"恰好一次"，
 * 只承诺"绝不盲目重发"——这是两件不同的事，不能混。
 */

const crypto = require('crypto');

const CHECKPOINT_FIELDS = [
  'lastVerifiedStage',
  'platformContentId',
  'draftId',
  'submissionAttemptedAt',
  'submissionSettledAt',
  'saveDraftAttemptedAt',
  'attempt',
  'generation',
  'operationKey',
  'baselineIds',
  'contentRevision',
  'nextRunAt',
  'lastReconcileAt',
];

/** 结果状态：已确认写出去了，不用再试 */
const SETTLED_STATUSES = new Set(['submitted', 'reviewing', 'published', 'scheduled', 'rejected']);
/** 结果状态：可能已经写出去了，只许回查 */
const UNKNOWN_STATUSES = new Set(['submit_unknown']);

function nowIso() {
  return new Date().toISOString();
}

function readCheckpoint(item) {
  const cp = (item && item.checkpoint && typeof item.checkpoint === 'object') ? item.checkpoint : {};
  const out = {};
  for (const k of CHECKPOINT_FIELDS) {
    if (cp[k] !== undefined) out[k] = cp[k];
  }
  return out;
}

function mergeCheckpoint(item, patch) {
  const cur = readCheckpoint(item);
  const next = Object.assign({}, cur);
  for (const k of CHECKPOINT_FIELDS) {
    if (patch && patch[k] !== undefined) next[k] = patch[k];
  }
  return next;
}

/**
 * 稳定的操作键。重试复用同一个键（不产生新任务），
 * 但用户新建的独立任务键不同 —— 所以"同一条内容发两次到同一账号"不会被误当成重复。
 */
function operationKey(job, item) {
  const jobId = String((job && job.id) || '');
  const accId = String((item && item.accountId) || '');
  const rev = (item && item.contentRevision) || (job && job.contentRevision) || '';
  const goal = (job && job.goal) || (job && job.mode) || '';
  return [jobId, accId, String(rev).slice(0, 48), String(goal)].join('|');
}

function revisionOf(content) {
  try {
    const text = JSON.stringify(content || {});
    return 'sha256:' + crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
  } catch (e) {
    return '';
  }
}

/**
 * 落一条"我要做这个动作"的意图。**必须在动作之前调用，且必须等它返回**。
 *
 * @param {object} store
 * @param {object} job
 * @param {object} item
 * @param {{action:'submit'|'save_draft', stage?:string, baselineIds?:string[], generation?:number, extra?:object}} opts
 * @returns {{ok:boolean, checkpoint?:object, error?:string}}
 */
function markIntent(store, job, item, opts = {}) {
  const action = opts.action === 'save_draft' ? 'save_draft' : 'submit';
  const cur = readCheckpoint(item);
  const attempt = Number(cur.attempt || 0) + 1;
  const at = nowIso();
  const patch = {
    attempt,
    operationKey: operationKey(job, item),
    generation: Number.isFinite(Number(opts.generation)) ? Number(opts.generation) : (cur.generation || 0),
    baselineIds: Array.isArray(opts.baselineIds) ? opts.baselineIds.map(String).slice(0, 500) : (cur.baselineIds || []),
  };
  if (action === 'submit') patch.submissionAttemptedAt = at;
  else patch.saveDraftAttemptedAt = at;
  if (opts.stage) patch.lastVerifiedStage = String(opts.stage);
  if (opts.extra && typeof opts.extra === 'object') Object.assign(patch, opts.extra);

  const checkpoint = mergeCheckpoint(item, patch);
  try {
    // updateJobItem 内部走 store.save()（120ms 防抖 + 原子 rename）。
    // 这里要的是"动作前已经落盘"，所以显式 flush。
    const written = store.updateJobItem(job.id, item.accountId, { checkpoint });
    if (!written) return { ok: false, error: '条目已不存在，无法写入检查点' };
    if (typeof store.flush === 'function') store.flush();
  } catch (e) {
    return { ok: false, error: '检查点写盘失败：' + (e && e.message) };
  }
  // 同步内存对象，后续读取不必再查库
  if (item && typeof item === 'object') item.checkpoint = checkpoint;
  return { ok: true, checkpoint };
}

/** 动作之后落结果。draftId / platformContentId 一旦拿到就写，重启后靠它关联记录。 */
function markResult(store, job, item, patch = {}) {
  const checkpoint = mergeCheckpoint(item, Object.assign({ submissionSettledAt: nowIso() }, patch));
  try {
    const written = store.updateJobItem(job.id, item.accountId, { checkpoint });
    if (written && typeof store.flush === 'function') store.flush();
    if (item && typeof item === 'object') item.checkpoint = checkpoint;
    return { ok: !!written, checkpoint };
  } catch (e) {
    return { ok: false, error: '检查点写盘失败：' + (e && e.message) };
  }
}

/**
 * 重启/重试时决定下一步。**这是防重复发布的唯一决策点**。
 *
 * @returns {{action:'recheck'|'resume'|'retry'|'forbid'|'done', fromStage?:string, reason:string, safe:boolean}}
 *   recheck  = 只读回查平台事实，绝不执行写操作
 *   resume   = 从 fromStage 之后继续（已有可验证的检查点）
 *   retry    = 从安全位置重跑（确认没产生平台写入）
 *   forbid   = 禁止自动处理，交人工
 *   done     = 已达目标，无需动作
 */
function decideResume(job, item) {
  const cp = readCheckpoint(item);
  const plat = String((item && item.platformStatus) || '');
  const status = String((item && item.status) || '');
  const exec = String((item && item.executionStatus) || '');

  if (UNKNOWN_STATUSES.has(plat)) {
    return {
      action: 'recheck',
      reason: '已点过发布但结果未明（' + (cp.submissionAttemptedAt || '时间未知') + '），只回查，不再点发布',
      safe: true,
    };
  }
  if (SETTLED_STATUSES.has(plat)) {
    if (plat === 'rejected') {
      return { action: 'forbid', reason: '平台已拒绝该内容，重发同一条大概率仍被拒，需先改内容', safe: false };
    }
    return { action: 'done', reason: '平台状态已经是「' + plat + '」，无需再执行', safe: true };
  }
  if (status === 'success' || exec === 'completed') {
    // 旧数据里 status=success 可能只是"页面有成功文案"，没有平台标识时仍要回查确认
    if (!cp.platformContentId) {
      return { action: 'recheck', reason: '记为成功但没有平台记录标识，需回查确认', safe: true };
    }
    return { action: 'done', reason: '已完成且有平台记录标识', safe: true };
  }
  if (cp.submissionAttemptedAt && !cp.submissionSettledAt) {
    return {
      action: 'recheck',
      reason: '提交动作已发出但没有结果记录（' + cp.submissionAttemptedAt + '），先回查',
      safe: true,
    };
  }
  /* 意图 settled 了、平台状态却是空的：说明"点完了但没记下平台说了什么"。
   * 这个窗口里既不能 resume（没有可续的阶段）也不能 retry（可能已经发出去了），
   * 只能回查。改造前这里会落进最后的 retry，等于再点一次发布。 */
  if (cp.submissionSettledAt && (!plat || plat === 'none')) {
    return {
      action: 'recheck',
      reason: '提交已落定但平台状态为空（' + cp.submissionSettledAt + '），先回查确认再决定',
      safe: true,
    };
  }
  if (cp.lastVerifiedStage) {
    return {
      action: 'resume',
      fromStage: cp.lastVerifiedStage,
      reason: '可从已验证阶段「' + cp.lastVerifiedStage + '」之后继续，不必整条重跑',
      safe: true,
    };
  }
  return { action: 'retry', reason: '没有平台写入意图，可安全重跑', safe: true };
}

/**
 * 租约代次校验：工作进程重启后，旧的回调可能还在路上。
 * 代次比当前小 → 丢弃，避免覆盖新执行结果。
 */
function isStaleReport(item, incomingGeneration) {
  const cp = readCheckpoint(item);
  const cur = Number(cp.generation || 0);
  const inc = Number(incomingGeneration);
  if (!Number.isFinite(inc) || inc <= 0) return false;
  return inc < cur;
}

/** 下一次回查时间（递增退避）。默认 8s → 20 → 40 → 90 → 180，上限 15 分钟。 */
const BACKOFF_MS = [8000, 20000, 40000, 90000, 180000, 300000, 600000, 900000];

function nextBackoffMs(attempt) {
  const i = Math.max(0, Math.min(BACKOFF_MS.length - 1, Number(attempt || 0)));
  return BACKOFF_MS[i];
}

function scheduleNextReconcile(store, job, item, attempt, opts = {}) {
  const ms = opts.fixedMs != null ? Number(opts.fixedMs) : nextBackoffMs(attempt);
  const at = new Date(Date.now() + Math.max(1000, ms)).toISOString();
  const checkpoint = mergeCheckpoint(item, { nextRunAt: at, attempt: Number(attempt || 0) });
  try {
    store.updateJobItem(job.id, item.accountId, { checkpoint });
    if (item && typeof item === 'object') item.checkpoint = checkpoint;
  } catch (e) { /* 定时只是提示，写不进去不影响主流程 */ }
  return at;
}

module.exports = {
  CHECKPOINT_FIELDS,
  SETTLED_STATUSES,
  UNKNOWN_STATUSES,
  BACKOFF_MS,
  readCheckpoint,
  mergeCheckpoint,
  operationKey,
  revisionOf,
  markIntent,
  markResult,
  decideResume,
  isStaleReport,
  nextBackoffMs,
  scheduleNextReconcile,
};
