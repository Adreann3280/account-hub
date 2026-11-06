'use strict';
const storeDefault = require('./store');
const platformsDefault = require('./platforms');
const plannerDefault = require('./platform-sync-plan');
const probeDefault = require('./platform-sync-probe');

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
    const safe = { status: result.status || 'unknown', checkedAt: result.checkedAt || new Date(now()).toISOString(),
      contentType, relations: result.relations || [], observations: result.observations || [], reason: result.reason || '' };
    store.updateAccount(accountId, { nativeSync: safe, nativeSyncByType: { ...(account?.nativeSyncByType || {}), [contentType]: safe },
      ...(Object.keys(additions).length ? { platformProfile: { ...profile, ...additions } } : {}) }); return safe;
  }
  function refreshOne(id, contentType) {
    if (checks.has(id)) return checks.get(id).then(result => result.contentType === contentType ? result : refreshOne(id, contentType));
    const run = tail.catch(() => {}).then(async () => {
      const account = store.getAccount(id);
      if (!account) return { accountId: id, contentType, status: 'unknown', relations: [], reason: '账号已删除' };
      if (isBusy(id)) return { accountId: id, ...saveEvidence(id, { status: 'busy', relations: [], reason: '账号正在发布，稍后再查询同步关系' }, contentType) };
      let result;
      try { result = await probe.queryAccount(account, all(), { contentType }); }
      catch (e) { result = { status: 'unknown', relations: [], reason: '同步关系未能读取：' + e.message }; }
      return { accountId: id, ...saveEvidence(id, result, contentType) };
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
          throw error('读到已开启的平台同步，但无法确认目标账号；已停止自动提交以防重发，请先核对账号身份');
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
    // Scheduled tasks and retries must not rely on the selection-time cache.
    // Query all requested sources before deciding which account goes first.
    const previousCoverage = [...(job.syncPlan?.covered || []), ...(job.items || []).filter(item => item.syncFromAccountId)
      .map(item => ({ accountId: item.accountId, viaAccountId: item.syncFromAccountId, relationId: item.syncRelationId }))];
    if (queue.some(item => item.status === 'pending' && item.syncSubmitAttemptedAt)) throw error('账号已有提交记录，请先核对两端作品，不能自动重发');
    store.updateJob(job.id, { syncChecking: true });
    for (const item of queue) if (item.status === 'pending') store.updateJobItem(job.id, item.accountId, { message: '正在只读查询平台同步关系，尚未直接发送' });
    let refreshed;
    try { refreshed = await refresh(idsOf(job), typeOf(job)); }
    finally { store.updateJob(job.id, { syncChecking: false }); }
    if (refreshed.some(row => row.status === 'busy')) throw error('账号正在其他任务中发布，已暂停本次任务以防同步重复');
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
        throw error('原定平台同步关系已变化或无法核实，已暂停本次任务；请重新查询后核对发布计划');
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
        throw error('读到已开启的平台同步，但无法确认目标账号；已暂停本次任务以防重发，请先核对账号身份');
      }
    }
    applyPlan(job, value);
    const ordered = value.directAccountIds.map(id => queue.find(item => item.accountId === id)).filter(Boolean);
    for (const item of ordered) {
      if (item.status !== 'pending' || item.syncFromAccountId) continue;
      const previous = locks.get(item.accountId) || Promise.resolve();
      const task = previous.catch(() => {}).then(() => execute(item)); locks.set(item.accountId, task);
      try { await task; } finally { if (locks.get(item.accountId) === task) locks.delete(item.accountId); }
      reconcile(job);
    }
    reconcile(job);
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => { try { for (const job of store.load().jobs || []) if (job.nativeSyncEnabled && job.status !== 'running') reconcile(job); } catch (e) { console.error('[platform-sync]', e.message); } }, 20000);
    timer.unref?.();
  }
  return { status, plan, assertPlan, refresh,
    guard, runItems, reconcile, start, stop: () => { clearInterval(timer); timer = null; }, checking: ids => ids.some(id => checks.has(id)) };
}
const service = createPlatformSync();
module.exports = Object.assign(service, { createPlatformSync });
