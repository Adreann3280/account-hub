'use strict';
/**
 * 账号环境租约（跨模块共用）。
 *
 * 改造前每个模块各自为政：
 *   - lib/browser.js 的 `opening` Promise 链只覆盖"启动浏览器"那一段，open() 返回就释放
 *   - lib/video-upload-queue.js 的 activeAccounts 只管视频上传
 *   - lib/platform-sync.js 的 locks 只管平台同步
 *   - 采集（lib/collect.js）完全没有账号级互斥
 * 于是"同一账号同时采集 + 上传 + 核验"是允许的：三个流程各自 open() 拿到同一个
 * persistent context，互相把页面导航走。profile 本身是同一个目录，Playwright 只能起一个实例，
 * 所以表现是随机的——有时报错，有时更糟：A 的填写被 B 的导航清掉，A 还以为自己填好了。
 *
 * 这里给"账号"一个显式的租约：谁想动这个账号的浏览器环境，先拿租约；
 * 拿到之后才有资格 open()。粒度是账号，不是任务、不是平台。
 *
 * 三个必须的性质：
 *  1. **可重入**：同一个 owner 重复 acquire 不排队、不递增代次，只续租。
 *     否则 publish.js 外层拿了租约、内层 auto-confirm 再拿一次就自己把自己锁死。
 *  2. **有 TTL**：进程崩溃 / 忘记 release 时租约自动过期，不会永久占死账号。
 *  3. **有代次**：每次换持有者 generation+1。工作进程重启后交回的旧回报带着旧代次，
 *     写入前比对代次即可丢弃，不会覆盖新执行的结果。
 *
 * 纯内存实现：租约不需要跨进程。同一账号的 profile 目录本来也只能被一个进程占用，
 * 跨进程竞争会先被 Playwright / 浏览器启动失败挡住。
 */

/** @typedef {{ id:string, accountId:string, owner:string, generation:number, ttlMs:number, expiresAt:number, acquiredAt:number, reason:string, timer:any }} Lease */

const DEFAULT_TTL_MS = 10 * 60 * 1000;      // 单次租约 10 分钟，跑长任务要定期 renew
const MAX_TTL_MS = 60 * 60 * 1000;
const DEFAULT_WAIT_MS = 120 * 1000;

const held = new Map();        // accountId -> Lease
const waiters = new Map();     // accountId -> Array<{ owner, reason, resolve, reject, timer, seq }>
const generations = new Map(); // accountId -> number（只增不减，进程生命周期内）
let seq = 0;
let leaseSeq = 0;

function leaseError(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  e.isLeaseError = true;
  if (extra && typeof extra === 'object') Object.assign(e, extra);
  return e;
}

function clampTtl(ttlMs) {
  const n = Number(ttlMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_MS;
  // 下限 1 秒：真实租约是分钟级，留 1 秒是为了让过期让位这条路径可被测到。
  // 上限 1 小时：再长就该靠 renew 显式续，而不是一次租到底。
  return Math.min(MAX_TTL_MS, Math.max(1000, Math.round(n)));
}

function generationOf(accountId) {
  return generations.get(String(accountId)) || 0;
}

function isExpired(lease) {
  return !lease || lease.expiresAt <= Date.now();
}

function clearTimer(lease) {
  if (lease && lease.timer) {
    try { clearTimeout(lease.timer); } catch (e) { /* ignore */ }
    lease.timer = null;
  }
}

/** 过期即释放，并把名额让给下一个等待者。懒判定：每次操作顺手清一遍。 */
function sweep() {
  for (const [accId, lease] of [...held.entries()]) {
    if (isExpired(lease)) {
      held.delete(accId);
      clearTimer(lease);
      drain(accId);
    }
  }
}

function publicView(lease) {
  if (!lease) return null;
  return {
    id: lease.id,
    accountId: lease.accountId,
    owner: lease.owner,
    generation: lease.generation,
    ttlMs: lease.ttlMs,
    expiresAt: lease.expiresAt,
    acquiredAt: lease.acquiredAt,
    reason: lease.reason,
  };
}

function inspect(accountId) {
  sweep();
  const accId = String(accountId);
  const lease = held.get(accId);
  const queue = waiters.get(accId) || [];
  return {
    accountId: accId,
    held: !!lease,
    lease: publicView(lease),
    generation: generationOf(accId),
    waiting: queue.length,
    waiters: queue.map((w) => ({ owner: w.owner, reason: w.reason })),
  };
}

/**
 * 拿到一把租约。同一 owner 重入直接返回原租约（续期），不排队。
 *
 * @param {string} accountId
 * @param {{owner?:string, ttlMs?:number, waitMs?:number, reason?:string}} [opts]
 * @returns {Promise<Lease>} 失败抛 { code:'LEASE_TIMEOUT'|'LEASE_HELD' }
 */
function acquire(accountId, opts = {}) {
  const accId = String(accountId);
  if (!accId) return Promise.reject(leaseError('LEASE_INVALID', '账号 ID 为空'));
  const owner = String(opts.owner || 'anonymous');
  const ttlMs = clampTtl(opts.ttlMs);
  const waitMs = Number.isFinite(Number(opts.waitMs)) ? Math.max(0, Number(opts.waitMs)) : DEFAULT_WAIT_MS;
  const reason = String(opts.reason || '').slice(0, 120);

  sweep();
  const current = held.get(accId);

  // 重入：同一个 owner 已经有租约 → 只续期。绝不能再往下走排队，
  // 否则"外层已持有、内层再取"会自己等自己，直到 waitMs 超时。
  if (current && current.owner === owner && !isExpired(current)) {
    current.expiresAt = Date.now() + ttlMs;
    current.ttlMs = ttlMs;
    if (reason) current.reason = reason;
    armTimer(accId, current);
    return Promise.resolve(current);
  }

  if (!current) {
    return Promise.resolve(grant(accId, owner, ttlMs, reason));
  }

  // 已被别人持有
  if (waitMs <= 0) {
    return Promise.reject(leaseError(
      'LEASE_HELD',
      '账号环境正被占用（' + current.owner + '）',
      { holder: publicView(current) },
    ));
  }

  return new Promise((resolve, reject) => {
    const entry = { owner, reason, ttlMs, resolve, reject, seq: ++seq, timer: null };
    entry.timer = setTimeout(() => {
      const list = waiters.get(accId) || [];
      const i = list.indexOf(entry);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) waiters.delete(accId);
      const holder = held.get(accId);
      reject(leaseError(
        'LEASE_TIMEOUT',
        '等待账号环境超时（' + Math.round(waitMs / 1000) + 's），当前占用者：' + (holder ? holder.owner : '未知'),
        { holder: publicView(holder) },
      ));
    }, waitMs);
    // 这里**不能** unref：有一个调用方正 await 这个 Promise。
    // unref 之后如果进程里没有别的句柄，Node 会直接退出，Promise 永远不 settle，
    // 表现出来就是"测试静默通过、任务静默卡死"。
    const list = waiters.get(accId) || [];
    list.push(entry);
    waiters.set(accId, list);
  });
}

function grant(accId, owner, ttlMs, reason) {
  const generation = generationOf(accId) + 1;
  generations.set(accId, generation);
  const lease = {
    id: 'L' + (++leaseSeq),
    accountId: accId,
    owner,
    generation,
    ttlMs,
    expiresAt: Date.now() + ttlMs,
    acquiredAt: Date.now(),
    reason,
    timer: null,
  };
  held.set(accId, lease);
  armTimer(accId, lease);
  return lease;
}

/** TTL 到期自动让位。unref 保证它不会拖住进程退出。 */
function armTimer(accId, lease) {
  clearTimer(lease);
  const ttl = Math.max(1000, lease.expiresAt - Date.now());
  lease.timer = setTimeout(() => {
    const cur = held.get(accId);
    if (cur && cur.id === lease.id && isExpired(cur)) {
      held.delete(accId);
      clearTimer(cur);
      drain(accId);
    }
  }, ttl);
  if (lease.timer.unref) lease.timer.unref();
}

function drain(accId) {
  const list = waiters.get(accId);
  if (!list || !list.length) return;
  if (held.get(accId)) return;
  const next = list.shift();
  if (!list.length) waiters.delete(accId);
  if (next.timer) { try { clearTimeout(next.timer); } catch (e) { /* ignore */ } }
  next.resolve(grant(accId, next.owner, next.ttlMs, next.reason));
}

function renew(lease, ttlMs) {
  if (!lease) return null;
  const accId = String(lease.accountId);
  const cur = held.get(accId);
  if (!cur || cur.id !== lease.id) return null;
  cur.ttlMs = clampTtl(ttlMs || cur.ttlMs);
  cur.expiresAt = Date.now() + cur.ttlMs;
  armTimer(accId, cur);
  return cur;
}

/**
 * 释放租约。传 lease 对象、lease.id 或 accountId 都行。
 * 释放后立刻把名额交给等待队列里的下一个。
 */
function release(target) {
  if (!target) return false;
  let accId = '';
  let leaseId = '';
  if (typeof target === 'string') {
    if (/^L\d+$/.test(target)) leaseId = target;
    else accId = target;
  } else {
    accId = String(target.accountId || '');
    leaseId = target.id || '';
  }
  if (!accId && leaseId) {
    for (const [id, lease] of held.entries()) {
      if (lease.id === leaseId) { accId = id; break; }
    }
  }
  if (!accId) return false;
  const cur = held.get(accId);
  if (!cur) return false;
  if (leaseId && cur.id !== leaseId) return false; // 代次不符：不是这把，不释放别人的
  held.delete(accId);
  clearTimer(cur);
  drain(accId);
  return true;
}

/** 进程重启 / 任务取消时按 owner 批量清。只清自己那把，不误伤别人。 */
function releaseAllByOwner(owner) {
  const o = String(owner || '');
  if (!o) return 0;
  let n = 0;
  for (const [accId, lease] of [...held.entries()]) {
    if (lease.owner !== o) continue;
    held.delete(accId);
    clearTimer(lease);
    drain(accId);
    n += 1;
  }
  return n;
}

/**
 * 带租约执行。fn 抛出时也保证释放。
 *
 * 重入用租约上的深度计数解决：同一 owner 嵌套两次 acquire 拿到的是同一个 lease 对象，
 * 内层只把 depth 加到 2，退出时减回 1 —— 只有最外层退出才真正 release。
 * 用"是不是刚创建的"来判断重入是不可靠的（两次 acquire 可能在同一毫秒），
 * 那样会在内层提前释放，外层还在跑但租约已经给了别人。
 */
async function withLease(accountId, opts, fn) {
  const lease = await acquire(accountId, opts);
  lease.depth = (lease.depth || 0) + 1;
  try {
    return await fn(lease);
  } finally {
    lease.depth -= 1;
    if (lease.depth <= 0) release(lease);
  }
}

function isBusy(accountId) {
  sweep();
  return held.has(String(accountId));
}

function holderOf(accountId) {
  sweep();
  const lease = held.get(String(accountId));
  return lease ? lease.owner : '';
}

/** 诊断快照：给 /api/system/info 或日志用 */
function snapshot() {
  sweep();
  const out = [];
  for (const [accId, lease] of held.entries()) {
    out.push({
      accountId: accId,
      owner: lease.owner,
      generation: lease.generation,
      reason: lease.reason,
      msLeft: Math.max(0, lease.expiresAt - Date.now()),
    });
  }
  return out;
}

/** 仅供测试：清空所有状态，避免用例互相污染 */
function _reset() {
  for (const lease of held.values()) clearTimer(lease);
  for (const list of waiters.values()) for (const w of list) { if (w.timer) clearTimeout(w.timer); }
  held.clear();
  waiters.clear();
  generations.clear();
}

module.exports = {
  DEFAULT_TTL_MS,
  acquire,
  release,
  renew,
  withLease,
  inspect,
  isBusy,
  holderOf,
  releaseAllByOwner,
  generationOf,
  snapshot,
  _reset,
};
