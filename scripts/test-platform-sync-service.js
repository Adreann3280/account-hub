'use strict';
// Disposable in-memory state and fake pages only; never opens a real account.
const assert = require('node:assert/strict');
const { createPlatformSync } = require('../lib/platform-sync');
const { getPlatform, publishRuleFor } = require('../lib/platforms');
const instant = Date.parse('2026-11-06T12:00:00Z');
function fixture({ relation = true, pageRelation = relation, observation = false, previous = false } = {}) {
  let clock = instant;
  const accounts = [
    { id: 'dcd', platform: 'dongchedi', nickname: '同名', platformProfile: { id: '123456' } },
    { id: 'tt', platform: 'toutiao', nickname: '同名', platformProfile: { id: '654321' } },
    { id: 'other', platform: 'toutiao', nickname: '同名', platformProfile: { id: '654322' } },
  ];
  const job = { id: 'fixture', mode: 'submit', contentType: 'video', nativeSyncEnabled: true,
    syncRequestedAccountIds: ['tt', 'dcd'], status: 'running', content: { title: '同步隔离回归标题', desc: '测试' },
    items: ['tt', 'dcd'].map(id => ({ accountId: id, platform: accounts.find(a => a.id === id).platform, status: 'pending' })) };
  const receipt = [], events = [];
  const makeRelation = (enabled = true) => ({ id: 'dcd-tt', sourceAccountId: 'dcd', targetAccountId: 'tt', targetPlatform: 'toutiao',
    status: 'verified', enabled, contentTypes: ['video'], entryUrl: publishRuleFor(getPlatform('dongchedi'), 'video').url,
    // 证据默认永久有效：和 probe 现在的产出保持一致，不带 expiresAt
    checkedAt: new Date(clock).toISOString(),
    sourceIdentity: { namespace: 'dongchedi.user_id', value: '123456' }, targetIdentity: { namespace: 'toutiao.user_id', value: '654321' } });
  const evidence = (id, enabled) => ({ status: enabled ? 'verified' : 'unknown', checkedAt: new Date(clock).toISOString(),
    relations: id === 'dcd' && enabled ? [makeRelation()] : [],
    observations: id === 'dcd' && observation ? [{ targetPlatform: 'toutiao', enabled: true, reason: 'target_identity_unconfirmed' }] : [] });
  if (previous) job.syncPlan = { covered: [{ accountId: 'tt', viaAccountId: 'dcd', relationId: 'dcd-tt' }] };
  // 发布链路不再查询平台：需要覆盖时，证据必须事先就在账号上（等价于账号管理界面
  // 手动刷新留下的缓存）。没有任何证据时按无同步直接发布。
  if (relation || observation) accounts[0].nativeSync = evidence('dcd', relation);
  const store = { listAccounts: () => accounts, getAccount: id => accounts.find(a => a.id === id), load: () => ({ jobs: [job] }),
    updateAccount: (id, patch) => Object.assign(accounts.find(a => a.id === id), patch),
    updateJob: (id, patch) => Object.assign(job, patch),
    updateJobItem: (id, accountId, patch) => Object.assign(job.items.find(i => i.accountId === accountId), patch),
    listContents: () => [{ extId: 'old-work' }], flush: () => events.push('flush') };
  const probe = { queryAccount: async account => { events.push('query:' + account.id); return evidence(account.id, relation); },
    inspectPage: async (page, options) => { events.push('guard:' + options.account.id); return evidence(options.account.id, pageRelation); } };
  const service = createPlatformSync({ store, probe, now: () => clock,
    autoConfirm: () => ({ register: (j, item, options) => { receipt.push({ accountId: item.accountId, options }); return true; } }) });
  const execute = async item => {
    events.push('execute:' + item.accountId); item.status = 'running';
    const guarded = await service.guard(job, item, {});
    if (!guarded.ok) { item.status = 'need_confirm'; item.message = guarded.reason; return; }
    item.status = 'success';
  };
  return { accounts, job, service, events, receipt, execute, makeRelation, probe, clock: value => { clock = value; } };
}
/* 「发布页才发现同步开关」这一类用例验证的是串行编排下的先后顺序判定：
 * 并行编排（默认）下两端会同时开跑，判定结果不同但同样安全，见紧随其后的用例。 */
async function serialMode(fn) {
  const saved = process.env.AH_PUBLISH_PARALLEL;
  process.env.AH_PUBLISH_PARALLEL = 'false';
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.AH_PUBLISH_PARALLEL;
    else process.env.AH_PUBLISH_PARALLEL = saved;
  }
}
(async () => {
  {
    const f = fixture(); await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    assert.deepEqual(f.events.filter(e => e.startsWith('execute:')), ['execute:dcd']);
    assert.equal(f.job.items[0].status, 'need_confirm'); assert.equal(f.job.items[0].syncFromAccountId, 'dcd');
    assert.equal(f.job.items[0].syncState, 'verifying'); assert.equal(f.receipt.length, 1);
    assert.equal(f.receipt[0].accountId, 'tt'); assert.deepEqual(f.receipt[0].options.knownExtIds, ['old-work']);
    assert.equal(f.receipt[0].options.submittedAt, new Date(instant).toISOString());
    assert.equal(f.events.filter(e => e.startsWith('query:')).length, 0, '发布链路不再查询平台同步关系');
    f.service.reconcile(f.job); assert.equal(f.receipt.length, 1, 'must not repeatedly reset target verification');
  }
  {
    const f = fixture({ relation: false });
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    assert.deepEqual(f.events.filter(e => e.startsWith('execute:')), ['execute:tt', 'execute:dcd']);
  }
  {
    const f = fixture({ relation: false, pageRelation: true }); f.job.syncRequestedAccountIds.reverse(); f.job.items.reverse();
    await serialMode(() => f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute));
    assert.deepEqual(f.events.filter(e => e.startsWith('execute:')), ['execute:dcd']);
    assert.equal(f.job.items.find(i => i.accountId === 'tt').syncFromAccountId, 'dcd');
  }
  {
    /* 并行编排 +「发布页才发现同步」：两端同时开跑，两边的 guard 都会判定
     * 「另一端正在处理 / 本账号将由源平台同步」，于是**两端都停下来等人**。
     * 宁可需要人工刷新同步关系后重发，也绝不允许源账号同步一次、目标账号再直发一次。 */
    const saved = process.env.AH_PUBLISH_PARALLEL;
    delete process.env.AH_PUBLISH_PARALLEL;
    try {
      const f = fixture({ relation: false, pageRelation: true });
      await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
      /* 谁先读到页面证据谁就赢：目标先读到 → 目标直发、源账号转人工；
       * 源先读到 → 源账号看到目标正在处理、也转人工。两种顺序都只允许最多一端直发。 */
      const published = f.job.items.filter(i => i.status === 'success');
      assert.ok(published.length <= 1, '发布页才发现同步时最多只允许一端直发，绝不能两端都发');
      for (const item of f.job.items.filter(i => i.status !== 'success')) {
        assert.equal(item.status, 'need_confirm', '没直发的那一端必须转人工确认');
        assert.match(item.message || '', /同步|正在处理|开始处理/, '转人工的理由必须指向平台同步');
      }
    } finally {
      if (saved === undefined) delete process.env.AH_PUBLISH_PARALLEL;
      else process.env.AH_PUBLISH_PARALLEL = saved;
    }
  }
  {
    const f = fixture({ relation: true, pageRelation: false });
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    assert.equal(f.job.items.find(i => i.accountId === 'dcd').status, 'need_confirm');
    assert.equal(f.receipt.length, 0); assert.equal(f.job.items.find(i => i.accountId === 'tt').status, 'need_confirm');
  }
  {
    const f = fixture({ relation: false, observation: true });
    await assert.rejects(f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute), /无法确认目标账号/);
    assert.ok(!f.events.some(e => e.startsWith('execute:')));
  }
  {
    const f = fixture({ relation: false, previous: true });
    await assert.rejects(f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute), /原定平台同步关系/);
    assert.ok(!f.events.some(e => e.startsWith('execute:')));
  }
  {
    const f = fixture();
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), async item => { item.status = 'failed'; });
    const target = f.job.items.find(i => i.accountId === 'tt');
    assert.equal(target.syncState, 'source-failed'); assert.equal(target.status, 'need_confirm'); assert.equal(f.receipt.length, 0);
  }
  {
    const f = fixture(); f.job.mode = 'fill';
    await f.service.runItems(f.job, 'fill', f.job.items.slice(), async item => { item.status = 'need_confirm'; });
    assert.equal(f.job.items.find(i => i.accountId === 'tt').syncState, 'waiting-source'); assert.equal(f.receipt.length, 0);
    f.job.items.find(i => i.accountId === 'dcd').status = 'success'; f.service.reconcile(f.job);
    assert.equal(f.job.items.find(i => i.accountId === 'tt').syncState, 'awaiting-confirmation'); assert.equal(f.receipt.length, 0);
  }
  {
    const f = fixture(); f.accounts[0].nativeSync = { relations: [f.makeRelation()] }; f.clock(instant + 3600 * 1000);
    assert.equal(f.service.plan(['dcd', 'tt'], 'video').covered.length, 1, '证据永久有效：一小时前的证据仍然覆盖');
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    assert.equal(f.job.syncPlan.covered.length, 1, '发布按已有证据覆盖，不重新查询');
    assert.equal(f.events.filter(e => e.startsWith('query:')).length, 0, '发布链路一次都不查平台');
  }
  {
    const f = fixture(); f.job.syncRequestedAccountIds = ['dcd', 'other'];
    f.job.items = [{ accountId: 'dcd', platform: 'dongchedi', status: 'pending' }, { accountId: 'other', platform: 'toutiao', status: 'pending' }];
    let sideEffect;
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), async item => {
      if (item.accountId === 'dcd') sideEffect = f.job.syncPlan.unselectedSyncTargets[0]?.accountId;
      await f.execute(item);
    });
    assert.deepEqual(f.events.filter(e => e.startsWith('execute:')), ['execute:dcd', 'execute:other']);
    assert.equal(sideEffect, 'tt');
  }
  {
    const f = fixture({ relation: false, pageRelation: true });
    // 串行编排下才存在「目标账号已经发完、源账号才开跑」这个先后判定
    await serialMode(() => f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute));
    assert.equal(f.job.items.find(i => i.accountId === 'dcd').status, 'need_confirm', 'late source must stop if target already sent');
    assert.match(f.job.items.find(i => i.accountId === 'dcd').message, /已有提交或成功记录/);
  }
  {
    const f = fixture(); let release;
    const gate = new Promise(resolve => { release = resolve; }); let calls = 0;
    f.probe.queryAccount = async () => { if (++calls === 1) await gate; return { status: 'unknown', relations: [] }; };
    const first = f.service.refresh(['dcd'], 'video'); const second = f.service.refresh(['dcd'], 'article');
    assert.equal(f.service.checking(['dcd']), true); release(); await Promise.all([first, second]);
    assert.equal(calls, 2); assert.equal(f.accounts[0].nativeSync.contentType, 'article');
  }
  {
    const f = fixture(); f.job.items.find(i => i.accountId === 'dcd').status = 'success';
    await f.service.runItems(f.job, 'submit', f.job.items.filter(i => i.status === 'pending'), f.execute);
    assert.deepEqual(f.events.filter(e => e.startsWith('execute:')), ['execute:tt'], 'a completed source cannot newly cover a retry');
    assert.equal(f.job.items.find(i => i.accountId === 'tt').syncFromAccountId, undefined);
  }
  {
    const f = fixture(); f.job.items.find(i => i.accountId === 'tt').status = 'success';
    await assert.rejects(f.service.runItems(f.job, 'submit', f.job.items.filter(i => i.status === 'pending'), f.execute), /已有提交或成功记录/);
    assert.ok(!f.events.some(e => e.startsWith('execute:')));
  }
  {
    const f = fixture(); f.job.items[0].syncSubmitAttemptedAt = new Date(instant).toISOString();
    await assert.rejects(f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute), /不能自动重发/);
    assert.ok(!f.events.some(e => e.startsWith('query:')));
  }
  {
    const f = fixture(); delete f.accounts[1].platformProfile.id; f.accounts[1].platformProfile.name = '原有名称';
    let dcdReads = 0;
    f.probe.queryAccount = async account => {
      if (account.id === 'tt') return { status: 'unknown', currentProfile: { id: '654321' }, relations: [] };
      dcdReads++;
      return f.accounts[1].platformProfile.id
        ? { status: 'verified', relations: [f.makeRelation()] }
        : { status: 'unknown', relations: [], observations: [{ targetPlatform: 'toutiao', enabled: true, reason: 'target_identity_unconfirmed' }] };
    };
    await f.service.refresh(['dcd', 'tt'], 'video');
    assert.equal(dcdReads, 2, 'first identity lookup resolves an earlier exact-id binding once');
    assert.equal(f.service.plan(['dcd', 'tt'], 'video').covered.length, 1);
    assert.equal(f.accounts[1].platformProfile.name, '原有名称');
    f.probe.queryAccount = async () => ({ status: 'unknown', currentProfile: { id: 'wrong-new-id' }, relations: [] });
    await f.service.refresh(['tt'], 'video'); assert.equal(f.accounts[1].platformProfile.id, '654321', 'query must not replace an existing identity');
  }
  {
    const f = fixture(); await f.service.refresh(['dcd', 'tt'], 'video');
    assert.equal(f.service.plan(['dcd', 'tt'], 'video').covered.length, 1);
    f.probe.queryAccount = async () => ({ status: 'unsupported', relations: [], observations: [] });
    await f.service.refresh(['dcd', 'tt'], 'article');
    assert.equal(f.service.plan(['dcd', 'tt'], 'article').covered.length, 0);
    assert.equal(f.service.plan(['dcd', 'tt'], 'video').covered.length, 1, 'changing content types must preserve independent evidence');
    assert.equal(f.service.status()[0].byType.video.status, 'verified');
    assert.equal(f.service.status()[0].byType.article.status, 'unsupported');
  }
  {
    // 防「抖动清空证据」和「真实关掉同步被旧证据掩盖」两种反向错误
    const f = fixture();
    await f.service.refresh(['dcd'], 'video');
    const first = f.service.status()[0];
    assert.equal(first.status, 'verified'); assert.equal(first.relations.length, 1);
    const producedAt = first.checkedAt;
    // 1) 没跑通的只读检查（页面打不开/登录失效/账号忙）不能把 verified 证据清空：
    //    清空后 runItems 会把「本该由源账号同步」的目标当成直发账号，重复投递。
    f.clock(instant + 3600 * 1000);
    f.probe.queryAccount = async () => ({ status: 'unknown', relations: [], reason: '页面打不开' });
    await f.service.refresh(['dcd'], 'video');
    const kept = f.service.status()[0];
    assert.equal(kept.status, 'verified', '失败的检查不能把证据降级');
    assert.equal(kept.relations.length, 1, '旧的 verified 关系必须保留');
    assert.equal(kept.checkedAt, producedAt, 'checkedAt 是证据产生时间，不能被失败尝试改写');
    assert.equal(kept.attemptStatus, 'unknown'); assert.match(kept.attemptReason, /页面打不开/);
    assert.equal(kept.attemptedAt, new Date(instant + 3600 * 1000).toISOString());
    assert.equal(f.service.plan(['dcd', 'tt'], 'video').covered.length, 1, '保留的证据仍然覆盖目标账号');
    // 2) 真的读到「同步开关已关闭」时必须覆盖旧证据，不能被旧的 enabled:true 掩盖
    f.probe.queryAccount = async () => ({ status: 'verified', relations: [f.makeRelation(false)] });
    await f.service.refresh(['dcd'], 'video');
    const replaced = f.service.status()[0];
    assert.equal(replaced.relations[0].enabled, false, '新的 verified 结果必须覆盖旧的 enabled:true');
    assert.equal(replaced.checkedAt, new Date(instant + 3600 * 1000).toISOString(), '真实结果写入新的 checkedAt');
    assert.equal(replaced.attemptStatus, undefined, '成功写入时不再带上一次的尝试标注');
  }
  console.log('PASS: 18 native-sync service scenarios; no live account access');
})().catch(error => { console.error(error); process.exitCode = 1; });
