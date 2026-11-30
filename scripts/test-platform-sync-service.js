'use strict';
// 内存状态 + 假关联表：不打开的浏览器、不请求平台、不读真实数据目录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPlatformSync } = require('../lib/platform-sync');

const instant = Date.parse('2026-11-07T12:00:00Z');
function relation(sourceAccountId = 'dcd', targetAccountId = 'tt', patch = {}) {
  return { id: 'rel_' + sourceAccountId + '_' + targetAccountId, sourceAccountId, targetAccountId,
    contentTypes: ['video'], enabled: true, note: '', ...patch };
}
function fixture({ relations: initial = [], contentType = 'video', mode = 'submit' } = {}) {
  let clock = instant, relations = initial.slice();
  const accounts = [
    { id: 'dcd', platform: 'dongchedi', nickname: '同名' },
    { id: 'tt', platform: 'toutiao', nickname: '同名' },
    { id: 'other', platform: 'toutiao', nickname: '同名' },
    { id: 'wb', platform: 'weibo', nickname: '同名' },
  ];
  const job = { id: 'fixture', mode, contentType, nativeSyncEnabled: true,
    syncRequestedAccountIds: ['tt', 'dcd'], status: 'running', content: { title: '同步隔离回归标题', desc: '测试' },
    items: ['tt', 'dcd'].map((id) => ({ accountId: id, platform: accounts.find((a) => a.id === id).platform, status: 'pending' })) };
  const events = [], receipt = [];
  const store = {
    listAccounts: () => accounts,
    getAccount: (id) => accounts.find((a) => a.id === id),
    load: () => ({ jobs: [job] }),
    updateJob: (id, patch) => Object.assign(job, patch),
    updateJobItem: (id, accountId, patch) => Object.assign(job.items.find((i) => i.accountId === accountId), patch),
    listContents: () => [{ extId: 'old-work' }],
    flush: () => events.push('flush'),
  };
  const associations = { list: () => relations.map((row) => ({ ...row })) };
  const service = createPlatformSync({ store, associations, now: () => clock,
    autoConfirm: () => ({ register: (j, item, options) => { receipt.push({ accountId: item.accountId, options }); return true; } }) });
  const item = (id) => job.items.find((row) => row.accountId === id);
  const execute = async (target) => {
    events.push('execute:' + target.accountId); target.status = 'running';
    const guarded = await service.guard(job, target, {});
    if (!guarded.ok) { target.status = 'need_confirm'; target.message = guarded.reason; return; }
    target.status = 'success';
  };
  return { accounts, job, service, events, receipt, execute, item,
    setRelations: (next) => { relations = next.slice(); }, clock: (value) => { clock = value; }, relations: () => relations };
}
async function serialMode(fn) {
  const saved = process.env.AH_PUBLISH_PARALLEL;
  process.env.AH_PUBLISH_PARALLEL = 'false';
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.AH_PUBLISH_PARALLEL;
    else process.env.AH_PUBLISH_PARALLEL = saved;
  }
}
/** 任何属性访问都抛错的页面对象：证明 guard 完全不看发布页 */
const hostilePage = new Proxy({}, { get() { throw new Error('guard 不得访问发布页'); } });

(async () => {
  {
    // 1) 关联表说 dcd → tt：只发 dcd，tt 转「等同步」，并写入任务计划
    const f = fixture({ relations: [relation()] });
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    assert.deepEqual(f.events.filter((e) => e.startsWith('execute:')), ['execute:dcd']);
    assert.equal(f.item('tt').status, 'need_confirm');
    assert.equal(f.item('tt').syncFromAccountId, 'dcd');
    assert.equal(f.item('tt').syncRelationId, 'rel_dcd_tt');
    assert.equal(f.item('tt').syncState, 'verifying');
    assert.deepEqual(f.item('tt').syncKnownExtIds, ['old-work']);
    assert.deepEqual(f.job.syncPlan.covered.map((row) => [row.accountId, row.viaAccountId]), [['tt', 'dcd']]);
    assert.equal(f.receipt.length, 1); assert.equal(f.receipt[0].accountId, 'tt');
    assert.equal(f.receipt[0].options.submittedAt, new Date(instant).toISOString());
    f.service.reconcile(f.job);
    assert.equal(f.receipt.length, 1, '核验状态不能被重复重置');
  }
  {
    // 2) 没有关联：两个账号都直接发
    const f = fixture();
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    assert.deepEqual(f.events.filter((e) => e.startsWith('execute:')).sort(), ['execute:dcd', 'execute:tt']);
    assert.deepEqual(f.job.syncPlan.covered, []);
  }
  {
    // 3) guard 纯本地：不看发布页、不发请求，submit 模式写 syncSubmittedAt
    const f = fixture();
    const guarded = await f.service.guard(f.job, f.item('dcd'), hostilePage);
    assert.deepEqual(guarded, { ok: true });
    assert.equal(typeof f.item('dcd').syncSubmittedAt, 'string');
    assert.ok(f.events.includes('flush'));
  }
  {
    // 4) 被别的源账号覆盖的账号不能直接提交
    const f = fixture({ relations: [relation()] });
    const guarded = await f.service.guard(f.job, f.item('tt'), hostilePage);
    assert.equal(guarded.ok, false);
    assert.match(guarded.reason, /其他源账号同步/);
  }
  {
    // 5) 目标已经发过：源账号必须停下来
    const f = fixture({ relations: [relation()] });
    f.item('tt').status = 'success';
    const guarded = await f.service.guard(f.job, f.item('dcd'), hostilePage);
    assert.equal(guarded.ok, false);
    assert.match(guarded.reason, /已有提交或成功记录/);
  }
  {
    // 6) fill 模式不写提交时间；preview 模式完全不过闸门
    const f = fixture({ mode: 'fill' });
    assert.deepEqual(await f.service.guard(f.job, f.item('dcd'), hostilePage), { ok: true });
    assert.equal(f.item('dcd').syncSubmittedAt, undefined);
    f.job.mode = 'preview';
    assert.deepEqual(await f.service.guard(f.job, f.item('dcd'), hostilePage), { ok: true });
  }
  {
    // 7) 关联表被停用后，原定的覆盖关系就没了 → 暂停任务，不自动补发
    const f = fixture({ relations: [relation()] });
    f.job.syncPlan = { covered: [{ accountId: 'tt', viaAccountId: 'dcd', relationId: 'rel_dcd_tt' }] };
    f.setRelations([]);
    await assert.rejects(f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute), /原定的平台同步关联/);
    assert.deepEqual(f.events.filter((e) => e.startsWith('execute:')), []);
  }
  {
    // 8) 覆盖目标但源账号不在本轮执行队列里 → 暂停
    const f = fixture({ relations: [relation()] });
    await assert.rejects(f.service.runItems(f.job, 'submit', [f.item('tt')], f.execute), /同步源不在本轮执行队列中/);
    assert.deepEqual(f.events.filter((e) => e.startsWith('execute:')), []);
  }
  {
    // 9) 账号上遗留的 nativeSync/nativeSyncByType（旧自动探测数据）一律不读：不再据此拦发布
    const f = fixture();
    f.accounts[0].nativeSync = { status: 'verified', observations: [{ targetPlatform: 'toutiao', enabled: true }], relations: [] };
    f.accounts[0].nativeSyncByType = { video: { status: 'verified', observations: [{ targetPlatform: 'toutiao', enabled: true }], relations: [] } };
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    assert.deepEqual(f.events.filter((e) => e.startsWith('execute:')).sort(), ['execute:dcd', 'execute:tt'], '旧探测数据不再阻断，也不再生成覆盖');
    assert.deepEqual(f.job.syncPlan.covered, []);
  }
  {
    // 10) 已有提交记录不许自动重发
    const f = fixture();
    f.item('dcd').syncSubmitAttemptedAt = new Date(instant).toISOString();
    await assert.rejects(f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute), /不能自动重发/);
    assert.deepEqual(f.events, []);
  }
  {
    // 11) 源账号失败 → 目标同步未确认，不自动补发
    const f = fixture({ relations: [relation()] });
    await f.service.runItems(f.job, 'submit', f.job.items.slice(), async (target) => { target.status = 'failed'; });
    assert.equal(f.item('tt').syncState, 'source-failed');
    assert.equal(f.item('tt').status, 'need_confirm');
    assert.equal(f.receipt.length, 0);
  }
  {
    // 12) fill 模式：源账号完成后等人工核对
    const f = fixture({ relations: [relation()], mode: 'fill' });
    await f.service.runItems(f.job, 'fill', f.job.items.slice(), async (target) => { target.status = 'need_confirm'; });
    assert.equal(f.item('tt').syncState, 'waiting-source');
    f.item('dcd').status = 'success'; f.service.reconcile(f.job);
    assert.equal(f.item('tt').syncState, 'awaiting-confirmation');
    assert.match(f.item('tt').message, /等待核对平台同步结果/);
  }
  {
    // 13) plan / planForJob 都只读关联表；planForJob 过滤掉不在待发集合里的源
    const f = fixture({ relations: [relation(), relation('wb', 'other')] });
    const plan = f.service.plan(['dcd', 'tt', 'wb', 'other'], 'video');
    assert.deepEqual(plan.directAccountIds, ['dcd', 'wb']);
    assert.deepEqual(plan.covered.map((row) => row.accountId), ['tt', 'other']);
    const forJob = f.service.planForJob(f.job);
    assert.deepEqual(forJob.covered.map((row) => row.accountId), ['tt'], '未在待发集合里的源不参与本次计划');
  }
  {
    // 14) 内容形态独立：视频关联不影响图文
    const f = fixture({ relations: [relation()] });
    assert.deepEqual(f.service.plan(['dcd', 'tt'], 'imageText').covered, []);
    assert.deepEqual(f.service.plan(['dcd', 'tt'], 'video').covered.map((row) => row.accountId), ['tt']);
  }
  {
    // 15) 串行编排：两个同平台账号只能一个个跑，覆盖目标不执行
    const f = fixture({ relations: [relation()] });
    f.job.syncRequestedAccountIds = ['tt', 'dcd']; f.job.items.reverse();
    await serialMode(() => f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute));
    assert.deepEqual(f.events.filter((e) => e.startsWith('execute:')), ['execute:dcd']);
    assert.equal(f.item('tt').status, 'need_confirm');
  }
  {
    // 16) 并行编排按平台分道，每个账号只执行一次
    const f = fixture();
    f.job.items.push({ accountId: 'wb', platform: 'weibo', status: 'pending' });
    f.job.syncRequestedAccountIds = ['tt', 'dcd', 'wb'];
    const saved = process.env.AH_PUBLISH_PARALLEL; delete process.env.AH_PUBLISH_PARALLEL;
    try {
      await f.service.runItems(f.job, 'submit', f.job.items.slice(), f.execute);
    } finally {
      if (saved === undefined) delete process.env.AH_PUBLISH_PARALLEL;
      else process.env.AH_PUBLISH_PARALLEL = saved;
    }
    assert.deepEqual(f.events.filter((e) => e.startsWith('execute:')).sort(), ['execute:dcd', 'execute:tt', 'execute:wb']);
  }
  {
    // 17) 自动探测相关的对外接口已经彻底消失
    const f = fixture();
    for (const name of ['status', 'progress', 'refresh', 'refreshAll', 'checking', 'saveEvidence']) {
      assert.equal(f.service[name], undefined, '不应再导出 ' + name);
    }
    assert.equal(fs.existsSync(path.join(__dirname, '../lib/platform-sync-probe.js')), false, '自动探测模块必须删掉');
  }
  console.log('PASS: 17 platform-sync service scenarios; 手工关联表 + 纯本地 guard，无账号/浏览器访问');
})().catch((error) => { console.error(error); process.exitCode = 1; });
