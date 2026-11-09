'use strict';
const storeDefault = require('./store');
const platformsDefault = require('./platforms');
const plannerDefault = require('./platform-sync-plan');
const probeDefault = require('./platform-sync-probe');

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

function createPlatformSync({ store = storeDefault, platforms = platformsDefault,
  planner = plannerDefault, probe = probeDefault, now = Date.now, autoConfirm = () => require('./auto-confirm') } = {}) {
  const checks = new Map(), locks = new Map(); let tail = Promise.resolve(), timer;
  const typeOf = job => job.contentType || job.content?.contentType || 'video';
  const idsOf = job => job.syncRequestedAccountIds || (job.items || []).map(item => item.accountId);
  const error = (message, code = 'PLATFORM_SYNC_CHANGED') => Object.assign(new Error(message), { status: 409, code });
  const all = () => store.listAccounts();
  function status() {
    return all().map(account => ({ accountId: account.id, platform: account.platform,
      ...(account.nativeSync || { status: 'unknown', checkedAt: null, relations: [], reason: '尚未查询关联同步' }),
      byType: account.nativeSyncByType || {},
      checking: checks.has(account.id) }));
  }
  function isBusy(id) {
    return (store.load().jobs || []).some(job => job.status === 'running' && (job.items || []).some(item =>
      item.accountId === id && item.status === 'running'));
  }
  function saveEvidence(accountId, result, contentType) {
    const account = store.getAccount(accountId), profile = account?.platformProfile || {};
    const additions = {};
    for (const field of ['id', 'homeId']) if (result.currentProfile?.[field] && !String(profile[field] || '').trim()) {
      additions[field] = result.currentProfile[field];
    }
    const attemptedAt = result.checkedAt || new Date(now()).toISOString(), incoming = result.status || 'unknown';
    // 旧数据只有 nativeSync、没有 byType（plan 读证据时也有同样的回退），
    // 但必须确认那份证据属于同一种内容形态，否则保留下来会被 plan 判 contentTypes 不符。
    const legacy = account?.nativeSync;
    const previous = account?.nativeSyncByType?.[contentType]
      || (legacy && (!legacy.contentType || legacy.contentType === contentType) ? legacy : null);
    // 只读检查没跑通（页面打不开、登录失效、账号正忙）不代表平台同步关系已经消失。
    // 证据只在手动刷新时产生并永久有效；一次失败就把 verified 覆盖成空，会让下一次
    // 发布把「本该由源账号同步」的目标当成直发账号，重复投递。所以失败时保留旧证据
    // （checkedAt 仍是证据的产生时间），只额外记录本次尝试的时间、状态和原因。
    // 旧证据必须真的覆盖当前内容形态才谈得上「沿用」（relations 自带 contentTypes，
    // 旧式 nativeSync 还可能整个没有 contentType），否则这次查的形态就是没证据。
    const sameShape = (previous?.relations || []).some(relation =>
      !Array.isArray(relation.contentTypes) || relation.contentTypes.includes(contentType));
    const keep = incoming !== 'verified' && previous?.status === 'verified' && sameShape ? previous : null;
    const safe = keep
      ? { ...keep, contentType, attemptedAt, attemptStatus: incoming, attemptReason: result.reason || '',
          // 本次读到的告警比旧证据新，不能因为保留 relations 就把它吞掉；
          // 本次什么都没读到（页面打不开）时才沿用旧观察。
          observations: (result.observations || []).length ? result.observations : (keep.observations || []) }
      : { status: incoming, checkedAt: attemptedAt, contentType, relations: result.relations || [],
          observations: result.observations || [], reason: result.reason || '' };
    const byType = { ...(account?.nativeSyncByType || {}) };
    // 旧式 nativeSync（byType 时期之前的数据）先按它自己的 contentType 搬进 byType，
    // 否则下面写 nativeSync 会把整块冲掉，那个内容形态的 covered 关系就丢了。
    if (legacy && legacy.contentType && !byType[legacy.contentType]) byType[legacy.contentType] = legacy;
    byType[contentType] = safe;
    // 旧式证据连 contentType 都没有时无法归位：本次写的若不是它，就原样留着，别覆盖。
    const nativeSyncNext = legacy && !legacy.contentType && legacy.status === 'verified'
      && (legacy.relations || []).length && !keep ? legacy : safe;
    store.updateAccount(accountId, { nativeSync: nativeSyncNext, nativeSyncByType: byType,
      ...(Object.keys(additions).length ? { platformProfile: { ...profile, ...additions } } : {}) }); return safe;
  }
  function refreshOne(id, contentType) {
    if (checks.has(id)) return checks.get(id).then(result => result.contentType === contentType ? result : refreshOne(id, contentType));
    const run = tail.catch(() => {}).then(async () => {
      const account = store.getAccount(id);
      if (!account) return { accountId: id, contentType, status: 'unknown', attemptedStatus: 'unknown', relations: [], reason: '账号已删除' };
      if (isBusy(id)) return { accountId: id, ...saveEvidence(id, { status: 'busy', relations: [], reason: '账号正在发布，稍后再查询同步关系' }, contentType), attemptedStatus: 'busy' };
      let result;
      try { result = await probe.queryAccount(account, all(), { contentType }); }
      catch (e) { result = { status: 'unknown', relations: [], reason: '同步关系未能读取：' + e.message }; }
      // 返回值必须反映本次尝试的 observations：refresh() 靠它判断要不要在身份补全后重试一次。
      // attemptedStatus 是「本次真正读到了什么」，和落库后可能沿用旧证据的 status 分开，
      // 账号管理界面的成功/失败计数只能用这一个。
      return { accountId: id, ...saveEvidence(id, result, contentType),
        attemptedStatus: result.status || 'unknown', observations: result.observations || [] };
    });
    checks.set(id, run); tail = run;
    run.finally(() => { if (checks.get(id) === run) checks.delete(id); }).catch(() => {});
    return run;
  }
  async function refresh(ids, contentType) {
    const unique = [...new Set(ids)];
    const identities = () => JSON.stringify(all().map(account => [account.id, planner.accountIdentities(account)]));
    const before = identities();
    const results = await Promise.all(unique.map(id => refreshOne(id, contentType)));
    // A first query can safely populate a missing current-user id. Resolve
    // earlier rows against those exact ids once, rather than guessing by name.
    if (before !== identities()) {
      const retry = results.filter(row => row.observations?.some(observation => observation.reason === 'target_identity_unconfirmed'));
      for (const row of retry) {
        const updated = await refreshOne(row.accountId, contentType);
        results[results.findIndex(result => result.accountId === row.accountId)] = updated;
      }
    }
    return results;
  }
  function plan(requestedAccountIds, contentType) {
    const accounts = all();
    return planner.buildSyncPlan({ accounts, requestedAccountIds, contentType, now: now(),
      relations: accounts.flatMap(account => (account.nativeSyncByType?.[contentType] || account.nativeSync)?.relations || []) });
  }
  function assertPlan(value) {
    if (value.conflicts?.length || value.unknown?.some(row => row.code === 'SYNC_CONFLICT')) {
      throw error('检测到平台同步环或多个源会重复同步同一账号，请先调整平台同步开关或首发账号', 'PLATFORM_SYNC_CONFLICT');
    }
  }
  function planForJob(job) {
    const accounts = all();
    const sources = new Set((job.items || []).filter(item => !item.syncFromAccountId &&
      ['pending', 'running'].includes(item.status)).map(item => item.accountId));
    return planner.buildSyncPlan({ accounts, requestedAccountIds: idsOf(job), contentType: typeOf(job), now: now(),
      relations: accounts.flatMap(account => (account.nativeSyncByType?.[typeOf(job)] || account.nativeSync)?.relations || []).filter(relation => sources.has(relation.sourceAccountId)) });
  }
  function assertNoHandledTargets(job, sourceId, value) {
    const sourceAccount = store.getAccount(sourceId);
    const evidence = sourceAccount?.nativeSyncByType?.[typeOf(job)] || sourceAccount?.nativeSync;
    const possible = [...(value.covered || []), ...(value.unselectedSyncTargets || [])].filter(row => row.viaAccountId === sourceId);
    for (const row of possible) {
      const target = (job.items || []).find(item => item.accountId === row.accountId);
      if (target && (target.status === 'success' || target.syncSubmitAttemptedAt)) throw error('目标账号已有提交或成功记录，已停止源账号提交以防重复同步');
      if (target && target.syncFromAccountId !== sourceId && target.status !== 'pending') {
        throw error('目标账号已开始处理，继续发布源账号可能重复同步；已停止本次提交');
      }
      if (target?.syncFromAccountId && target.syncFromAccountId !== sourceId) throw error('另一个源账号已负责该目标同步，已停止提交以防重复');
    }
    // A relation to an already handled requested target can disappear from the
    // graph's covered set when its source is covered by a different source.
    for (const relation of evidence?.relations || []) if (relation.enabled && relation.status === 'verified' &&
        relation.contentTypes?.includes(typeOf(job)) && relation.sourceAccountId === sourceId) {
      const target = (job.items || []).find(item => item.accountId === relation.targetAccountId);
      if (target && (target.status === 'success' || target.syncSubmitAttemptedAt)) throw error('目标账号已有提交或成功记录，已停止源账号提交以防重复同步');
      if (target && target.syncFromAccountId !== sourceId && target.status !== 'pending') throw error('目标账号已开始处理，继续发布源账号可能重复同步；已停止本次提交');
    }
  }
  function cover(job, targetId, sourceId, relationId) {
    const target = (job.items || []).find(item => item.accountId === targetId);
    if (!target) return;
    if (target.status === 'success' || target.syncSubmitAttemptedAt) throw error('目标账号已有提交或成功记录，已停止源账号提交以防重复同步');
    if (target.syncFromAccountId === sourceId) return;
    if (target.status !== 'pending') throw error('目标账号已开始处理，继续发布源账号可能重复同步；已停止本次提交');
    const knownExtIds = store.listContents({ accountId: targetId }).filter(row => row.extId != null).map(row => String(row.extId));
    store.updateJobItem(job.id, targetId, { status: 'need_confirm', syncFromAccountId: sourceId,
      syncRelationId: relationId, syncState: 'waiting-source', syncKnownExtIds: knownExtIds,
      message: '由关联平台同步，本次不直接发送；等待源账号完成', autoConfirm: null });
  }
  function applyPlan(job, value) {
    assertPlan(value);
    for (const row of value.covered || []) cover(job, row.accountId, row.viaAccountId, row.relationId);
    store.updateJob(job.id, { syncPlan: value });
  }
  async function guard(job, item, page) {
    if (!job.nativeSyncEnabled || job.mode === 'preview') return { ok: true };
    const account = store.getAccount(item.accountId);
    if (!account) return { ok: false, reason: '同步检查时账号已删除' };
    try {
      const contentType = typeOf(job), platform = platforms.getPlatform(account.platform);
      const entryUrl = platforms.publishRuleFor(platform, contentType)?.url || platform?.publish?.url;
      const current = await probe.inspectPage(page, { account, accounts: all(), contentType, entryUrl, now: now() });
      saveEvidence(account.id, current, contentType);
      const expected = (job.items || []).filter(target => target.syncFromAccountId === account.id);
      for (const target of expected) {
        if (!(current.relations || []).some(relation => relation.enabled && relation.status === 'verified' && relation.targetAccountId === target.accountId)) {
          throw error('本次发布页未能确认原定的同步开关和目标账号，已停止提交；请重新查询同步关系');
        }
      }
      const others = (job.items || []).filter(target => target.accountId !== account.id);
      for (const observation of current.observations || []) {
        if (observation.enabled === true && others.some(target => target.platform === observation.targetPlatform) &&
            !(current.relations || []).some(relation => relation.enabled && relation.status === 'verified' && relation.targetPlatform === observation.targetPlatform)) {
          throw error('按上次核对结果读到已开启的平台同步，但无法确认目标账号；已停止自动提交以防重发，请先核对账号身份');
        }
      }
      const value = planForJob(job); assertPlan(value); assertNoHandledTargets(job, account.id, value);
      if (!value.directAccountIds.includes(account.id)) throw error('当前账号将由其他源平台同步，已停止本次直接提交，请重新核对发布计划');
      // Do not rewrite already handled sources when a late-reading editor adds
      // an edge. Only this currently verified source may reserve pending targets.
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
      const source = (job.items || []).find(row => row.accountId === item.syncFromAccountId);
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
    // 发布链路不再查询平台：一次查询要为一个账号开一次无头浏览器，几十个账号就是
    // 几十分钟，不能挂在发布路径上。这里只使用账号管理界面手动刷新留下的证据；
    // 某个账号没有证据就当作「无同步」直接发布（用户明确选择的放行策略），
    // 平台上的真实同步开关仍由 guard 在已经打开的发布页上实时核对。
    const previousCoverage = [...(job.syncPlan?.covered || []), ...(job.items || []).filter(item => item.syncFromAccountId)
      .map(item => ({ accountId: item.accountId, viaAccountId: item.syncFromAccountId, relationId: item.syncRelationId }))];
    if (queue.some(item => item.status === 'pending' && item.syncSubmitAttemptedAt)) throw error('账号已有提交记录，请先核对两端作品，不能自动重发');
    // 这里只做本地计算，不再有「查询平台」阶段，所以绝不写 syncChecking 或
    // 「正在核对…」这类中间态：串行队列里排在后面的账号会长时间挂着一条并不存在的进度，
    // 一旦 plan/assertPlan 抛错，那条 message 还会永久留在条目上。
    const busyIds = idsOf(job).filter(id => isBusy(id));
    if (busyIds.length) throw error('账号正在其他任务中发布，已暂停本次任务以防同步重复', 'PLATFORM_SYNC_BUSY');
    const value = planForJob(job); assertPlan(value);
    for (const row of value.covered) {
      const target = (job.items || []).find(item => item.accountId === row.accountId);
      if (target?.status === 'pending' && !queue.some(item => item.accountId === row.viaAccountId && item.status === 'pending' && !item.syncFromAccountId)) {
        throw error('同步源不在本轮执行队列中，已暂停任务；请核对已有提交结果');
      }
    }
    for (const row of previousCoverage) {
      const source = (job.items || []).find(item => item.accountId === row.viaAccountId);
      if (source?.status === 'pending' && !value.covered.some(current => current.accountId === row.accountId && current.viaAccountId === row.viaAccountId)) {
        throw error('原定平台同步关系已变化或无法核实，已暂停本次任务；请到账号管理刷新同步关系后再核对发布计划');
      }
    }
    for (const sourceId of value.directAccountIds) {
      const source = (job.items || []).find(item => item.accountId === sourceId);
      if (!source || source.status !== 'pending' || source.syncFromAccountId) continue;
      assertNoHandledTargets(job, sourceId, value);
      const sourceAccount = store.getAccount(sourceId);
      const evidence = sourceAccount?.nativeSyncByType?.[typeOf(job)] || sourceAccount?.nativeSync;
      for (const row of evidence?.observations || []) if (row.enabled === true &&
          (job.items || []).some(item => item.accountId !== sourceId && item.platform === row.targetPlatform) &&
          !(evidence.relations || []).some(relation => relation.enabled && relation.status === 'verified' && relation.targetPlatform === row.targetPlatform)) {
        throw error('按上次核对结果读到已开启的平台同步，但无法确认目标账号；已暂停本次任务以防重发，请先核对账号身份');
      }
    }
    applyPlan(job, value);
    const ordered = value.directAccountIds.map(id => queue.find(item => item.accountId === id)).filter(Boolean);
    /* 一个账号 = 一次「锁 → 执行 → 收敛」。每条道、每次派发都走同一个入口，
     * 这样串行/并行两种编排下的账号级互斥与同步状态收敛完全一致。 */
    const runOne = async (item) => {
      if (item.status !== 'pending' || item.syncFromAccountId) return;
      const previous = locks.get(item.accountId) || Promise.resolve();
      const task = previous.catch(() => {}).then(() => execute(item)); locks.set(item.accountId, task);
      try { await task; } finally { if (locks.get(item.accountId) === task) locks.delete(item.accountId); }
      reconcile(job);
    };
    const runnable = ordered.filter(item => item.status === 'pending' && !item.syncFromAccountId);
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
      const failure = settled.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    reconcile(job);
  }
  // 账号管理界面的「刷新同步关系」：一次性把需要的账号 × 内容形态查完。
  // 一轮要几十分钟（每个账号都要开一次无头浏览器），所以这里同步返回、后台串行跑，
  // 前端只轮询 GET /api/platform-sync 的 progress 看进度。
  let refreshing = null, lastRefresh = null;
  function progress() { return { ...(refreshing || lastRefresh || { total: 0, done: 0, verified: 0, failed: 0, current: '', startedAt: null, finishedAt: null, error: '' }), active: !!refreshing }; }
  function refreshAll({ accountIds = null, contentTypes = null } = {}) {
    if (refreshing) return { started: false, reason: '上一轮同步关系刷新还没跑完', progress: progress() };
    // 入参去重：重复的账号/形态会让同一个账号被查多次，每次都开一个无头浏览器。
    const types = [...new Set(Array.isArray(contentTypes) && contentTypes.length ? contentTypes : ['video', 'imageText', 'article'])]
      .filter(type => ['video', 'imageText', 'article'].includes(type));
    // 平台不支持某形态时 probe 会在开浏览器前就返回 unsupported，这里不做过滤。
    const ids = [...new Set((Array.isArray(accountIds) && accountIds.length ? accountIds.map(String) : all().map(account => account.id))
      .filter(id => store.getAccount(id)))];
    const state = { total: ids.length * types.length, done: 0, verified: 0, failed: 0, current: '', startedAt: new Date(now()).toISOString(), finishedAt: null, error: '' };
    if (!state.total) return { started: false, reason: '没有可查询的账号', progress: progress() };
    refreshing = state;
    (async () => {
      try {
        for (const id of ids) for (const type of types) {
          state.current = id + ' · ' + type;
          const row = await refreshOne(id, type);
          // 只按本次真正读到的结果计数：失败时沿用旧证据（status 仍是 verified），
          // 不能算成本轮核对成功。
          if (row.attemptedStatus === 'verified') state.verified++;
          else state.failed++;
          state.done++;
        }
      } catch (e) { state.error = e.message; }
      finally { state.finishedAt = new Date(now()).toISOString(); lastRefresh = state; refreshing = null; }
    })();
    return { started: true, progress: progress() };
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => { try { for (const job of store.load().jobs || []) if (job.nativeSyncEnabled && job.status !== 'running') reconcile(job); } catch (e) { console.error('[platform-sync]', e.message); } }, 20000);
    timer.unref?.();
  }
  return { status, plan, assertPlan, refresh, refreshAll, progress,
    guard, runItems, reconcile, start, stop: () => { clearInterval(timer); timer = null; }, checking: ids => ids.some(id => checks.has(id)) };
}
const service = createPlatformSync();
// 两个节律判定函数只给回归用例直接断言用，运行时由 runItems 内部调用。
module.exports = Object.assign(service, { createPlatformSync, parallelPublishEnabled, parallelPublishLanes });
