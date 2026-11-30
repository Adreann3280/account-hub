'use strict';
const storeDefault = require('./store');
const platformsDefault = require('./platforms');
const plannerDefault = require('./platform-sync-plan');

/* ---------------- 派发节律：不同平台并行、同平台串行 ---------------- */

/**
 * 一键分发（视频 / 图文 / 文章三条链）共用的发送编排。
 *
 * 上一版为了压低风控把整个任务压成一条串行队列，代价是「8 个平台各一个号」
 * 也要排队一个个跑完（单账号动辄 5–10 分钟）。现在按平台分道：
 * 一条道只放同一平台的账号，同平台仍然严格逐个执行；不同道之间并发。
 * 并发道数默认取视频上传槽位（AH_VIDEO_UPLOAD_CONCURRENCY，默认 3），
 * 可用 AH_PUBLISH_LANES=1..6 单独调整；AH_PUBLISH_PARALLEL=false 退回严格串行。
 *
 * 注意：这里并行的是「不同平台」这一层；同一平台的多号永远排队，
 * 因为同平台多号同 IP 同素材才是真正会被聚成一簇的形态。
 */
function parallelPublishEnabled() {
  const raw = typeof process !== 'undefined' && process.env ? process.env.AH_PUBLISH_PARALLEL : '';
  return String(raw || '').trim().toLowerCase() !== 'false';
}

function parallelPublishLanes(total) {
  const raw = typeof process !== 'undefined' && process.env ? Number(process.env.AH_PUBLISH_LANES) : NaN;
  const configured = Number.isInteger(raw) && raw >= 1 && raw <= 6
    ? raw
    : require('./video-upload-queue').concurrency;
  return Math.max(1, Math.min(configured, total));
}

/**
 * 平台同步防重发。
 *
 * 同步关系**只来自账号管理界面手工维护的关联表**（lib/associations.js）：
 * 不再开无头浏览器读发布页、不再把证据写回账号、不再有「刷新/进度/正在查询」。
 * 因此 guard 是纯本地计算，发布链路上没有任何网络开销；
 * 关联表说「A 发布后会同步到 B」，B 就不直接发送，等 A 发完再核验 B 的同步结果。
 *
 * associations：必须能定位到用户真实配置才叫「读了关联表」。默认按 store.DATA_DIR 读
 * （生产 store 一定有）；测试夹具的假 store 往往没有 DATA_DIR，这时**不猜数据目录**，
 * 直接报错要求显式注入 associations —— 否则夹具会读到 data/associations.json 里用户真实的关联配置。
 */
function createPlatformSync({ store = storeDefault, platforms = platformsDefault,
  planner = plannerDefault, associations = null, now = Date.now,
  autoConfirm = () => require('./auto-confirm') } = {}) {
  if (!associations && !(store && store.DATA_DIR)) {
    throw new Error('createPlatformSync：store 没有 DATA_DIR，必须显式注入 associations');
  }
  const relations = associations
    || require('./associations').createAssociations({ store, dataDir: store.DATA_DIR });
  const locks = new Map(); let timer;
  const typeOf = (job) => job.contentType || job.content?.contentType || 'video';
  const idsOf = (job) => job.syncRequestedAccountIds || (job.items || []).map((item) => item.accountId);
  const error = (message, code = 'PLATFORM_SYNC_CHANGED') => Object.assign(new Error(message), { status: 409, code });
  const all = () => store.listAccounts();
  function isBusy(id) {
    return (store.load().jobs || []).some((job) => job.status === 'running' && (job.items || []).some((item) =>
      item.accountId === id && item.status === 'running'));
  }
  function plan(requestedAccountIds, contentType) {
    return planner.buildSyncPlan({ accounts: all(), requestedAccountIds, contentType,
      relations: relations.list() });
  }
  /** 只给调用方看的提醒，绝不抛错：同步环/多源指向同一账号只会重复投递，不该阻断发送 */
  function assertPlan(value) {
    return (value.conflicts || []).map((row) => row.reason).filter(Boolean);
  }
  function planForJob(job) {
    const sources = new Set((job.items || []).filter((item) => !item.syncFromAccountId &&
      ['pending', 'running'].includes(item.status)).map((item) => item.accountId));
    return planner.buildSyncPlan({ accounts: all(), requestedAccountIds: idsOf(job), contentType: typeOf(job),
      relations: relations.list().filter((relation) => sources.has(relation.sourceAccountId)) });
  }
  function assertNoHandledTargets(job, sourceId, value) {
    const possible = [...(value.covered || []), ...(value.unselectedSyncTargets || [])]
      .filter((row) => row.viaAccountId === sourceId);
    for (const row of possible) {
      const target = (job.items || []).find((item) => item.accountId === row.accountId);
      if (target && (target.status === 'success' || target.syncSubmitAttemptedAt)) throw error('目标账号已有提交或成功记录，已停止源账号提交以防重复同步');
      if (target && target.syncFromAccountId !== sourceId && target.status !== 'pending') {
        throw error('目标账号已开始处理，继续发布源账号可能重复同步；已停止本次提交');
      }
      if (target?.syncFromAccountId && target.syncFromAccountId !== sourceId) throw error('另一个源账号已负责该目标同步，已停止提交以防重复');
    }
  }
  function cover(job, targetId, sourceId, relationId) {
    const target = (job.items || []).find((item) => item.accountId === targetId);
    if (!target) return;
    if (target.status === 'success' || target.syncSubmitAttemptedAt) throw error('目标账号已有提交或成功记录，已停止源账号提交以防重复同步');
    if (target.syncFromAccountId === sourceId) return;
    if (target.status !== 'pending') throw error('目标账号已开始处理，继续发布源账号可能重复同步；已停止本次提交');
    const knownExtIds = store.listContents({ accountId: targetId }).filter((row) => row.extId != null).map((row) => String(row.extId));
    store.updateJobItem(job.id, targetId, { status: 'need_confirm', syncFromAccountId: sourceId,
      syncRelationId: relationId, syncState: 'waiting-source', syncKnownExtIds: knownExtIds,
      message: '由关联平台同步，本次不直接发送；等待源账号完成', autoConfirm: null });
  }
  function applyPlan(job, value) {
    for (const row of value.covered || []) cover(job, row.accountId, row.viaAccountId, row.relationId);
    store.updateJob(job.id, { syncPlan: value });
  }
  /**
   * 提交前闸门：纯本地。签名保留 page 参数（三个发布引擎都按这个签名调用），
   * 但不再读发布页 —— 平台同步关系由账号管理界面的关联表说了算。
   */
  async function guard(job, item, page) {
    if (!job.nativeSyncEnabled || job.mode === 'preview') return { ok: true };
    const account = store.getAccount(item.accountId);
    if (!account) return { ok: false, reason: '同步检查时账号已删除' };
    try {
      const value = planForJob(job);
      if (!value.directAccountIds.includes(account.id)) {
        throw error('当前账号将由其他源账号同步，已停止本次直接提交，请重新核对发布计划');
      }
      assertNoHandledTargets(job, account.id, value);
      // 只让当前这个源账号预约 pending 目标，已处理过的源账号不再改写条目
      for (const row of value.covered || []) if (row.viaAccountId === account.id) {
        cover(job, row.accountId, row.viaAccountId, row.relationId);
      }
      store.updateJob(job.id, { syncPlan: value });
      if (job.mode === 'submit') store.updateJobItem(job.id, item.accountId, { syncSubmittedAt: new Date(now()).toISOString() });
      store.flush(); return { ok: true };
    } catch (e) { return { ok: false, reason: e.message }; }
  }
  function reconcile(job) {
    for (const item of job.items || []) {
      if (!item.syncFromAccountId || item.status === 'success') continue;
      const source = (job.items || []).find((row) => row.accountId === item.syncFromAccountId);
      if (!source) continue;
      if (source.status === 'failed' || source.status === 'skipped') {
        if (item.syncState !== 'source-failed') store.updateJobItem(job.id, item.accountId, { syncState: 'source-failed', message: '源账号未完成发布，目标同步未确认；不会自动补发以免重复' });
      } else if (source.status === 'success' && item.syncState !== 'verifying' && item.syncState !== 'awaiting-confirmation') {
        const account = store.getAccount(item.accountId);
        const adapter = require('./adapt'); const platform = platforms.getPlatform(account?.platform || item.platform);
        const adapt = typeOf(job) === 'article' ? adapter.adaptArticle : typeOf(job) === 'imageText' ? adapter.adaptImageText : adapter.adapt;
        const adapted = adapt(job.content || {}, typeOf(job) === 'video' ? item.platform : platform, {});
        const expectedTexts = [adapted.title, job.content?.title].filter(Boolean);
        const registered = job.mode === 'submit' && autoConfirm().register(job, item, {
          submittedAt: source.syncSubmittedAt || source.at || new Date(now()).toISOString(), expectedTexts, knownExtIds: item.syncKnownExtIds || [] });
        store.updateJobItem(job.id, item.accountId, { syncState: registered ? 'verifying' : 'awaiting-confirmation',
          message: registered ? '源账号已提交，正在核验目标平台是否同步成功（本次未直接发送）' : '源账号已完成，等待核对平台同步结果（本次未直接发送）' });
      }
    }
  }
  async function runItems(job, mode, queue, execute) {
    // 这里只做本地计算：同步关系读的是账号管理界面的关联表，不查询任何平台。
    const previousCoverage = [...(job.syncPlan?.covered || []), ...(job.items || []).filter((item) => item.syncFromAccountId)
      .map((item) => ({ accountId: item.accountId, viaAccountId: item.syncFromAccountId, relationId: item.syncRelationId }))];
    if (queue.some((item) => item.status === 'pending' && item.syncSubmitAttemptedAt)) throw error('账号已有提交记录，请先核对两端作品，不能自动重发');
    // 绝不写 syncChecking 或「正在核对…」这类中间态：串行队列里排在后面的账号会长时间挂着一条并不存在的进度
    const busyIds = idsOf(job).filter((id) => isBusy(id));
    if (busyIds.length) throw error('账号正在其他任务中发布，已暂停本次任务以防同步重复', 'PLATFORM_SYNC_BUSY');
    const value = planForJob(job);
    for (const row of value.covered) {
      const target = (job.items || []).find((item) => item.accountId === row.accountId);
      if (target?.status === 'pending' && !queue.some((item) => item.accountId === row.viaAccountId && item.status === 'pending' && !item.syncFromAccountId)) {
        throw error('同步源不在本轮执行队列中，已暂停任务；请核对已有提交结果');
      }
    }
    for (const row of previousCoverage) {
      const source = (job.items || []).find((item) => item.accountId === row.viaAccountId);
      if (source?.status === 'pending' && !value.covered.some((current) => current.accountId === row.accountId && current.viaAccountId === row.viaAccountId)) {
        throw error('原定的平台同步关联已变更或已停用，已暂停本次任务；请到账号管理核对关联关系后再核对发布计划');
      }
    }
    for (const sourceId of value.directAccountIds) {
      const source = (job.items || []).find((item) => item.accountId === sourceId);
      if (!source || source.status !== 'pending' || source.syncFromAccountId) continue;
      assertNoHandledTargets(job, sourceId, value);
    }
    applyPlan(job, value);
    const ordered = value.directAccountIds.map((id) => queue.find((item) => item.accountId === id)).filter(Boolean);
    /* 一个账号 = 一次「锁 → 执行 → 收敛」。每条道、每次派发都走同一个入口，
     * 这样串行/并行两种编排下的账号级互斥与同步状态收敛完全一致。 */
    const runOne = async (item) => {
      if (item.status !== 'pending' || item.syncFromAccountId) return;
      const previous = locks.get(item.accountId) || Promise.resolve();
      const task = previous.catch(() => {}).then(() => execute(item)); locks.set(item.accountId, task);
      try { await task; } finally { if (locks.get(item.accountId) === task) locks.delete(item.accountId); }
      reconcile(job);
    };
    const runnable = ordered.filter((item) => item.status === 'pending' && !item.syncFromAccountId);
    if (!parallelPublishEnabled() || runnable.length < 2) {
      for (const item of runnable) await runOne(item);
    } else {
      // 按平台分道：item.platform 缺失时每条自成一道（不能把无关账号串起来）
      const lanes = new Map();
      for (const item of runnable) {
        const key = item.platform ? 'platform:' + item.platform : 'account:' + item.accountId;
        if (!lanes.has(key)) lanes.set(key, []);
        lanes.get(key).push(item);
      }
      const laneQueue = [...lanes.values()];
      let cursor = 0;
      const workLane = async () => {
        while (cursor < laneQueue.length) {
          const lane = laneQueue[cursor++];
          // 同一平台严格逐个执行：上一个账号没走完，绝不开下一个
          for (const item of lane) await runOne(item);
        }
      };
      /* 一条道抛错（多见于落盘失败这类非账号级异常）时，其余道可能正在跑：
       * 等它们全部收敛再抛，避免出现「任务已判失败、账号还在后台跑」。 */
      const settled = await Promise.allSettled(
        Array.from({ length: parallelPublishLanes(laneQueue.length) }, () => workLane()));
      const failure = settled.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    reconcile(job);
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => { try { for (const job of store.load().jobs || []) if (job.nativeSyncEnabled && job.status !== 'running') reconcile(job); } catch (e) { console.error('[platform-sync]', e.message); } }, 20000);
    timer.unref?.();
  }
  return { plan, planForJob, guard, runItems, reconcile, cover, applyPlan, start,
    stop: () => { clearInterval(timer); timer = null; } };
}
const service = createPlatformSync();
// 两个节律判定函数只给回归用例直接断言用，运行时由 runItems 内部调用。
module.exports = Object.assign(service, { createPlatformSync, parallelPublishEnabled, parallelPublishLanes });
