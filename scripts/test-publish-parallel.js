'use strict';
// 纯内存 fixture：不碰真实账号、真实浏览器或真实 data/（同步关系用空的手工关联表桩注入）。
//
// 一键分发的发送编排（lib/platform-sync.js 的 runItems）：
//   - 不同平台分道并行（默认 3 条道，取视频上传槽位）
//   - 同一平台严格逐个，绝不并发
//   - AH_PUBLISH_PARALLEL=false 退回严格串行；AH_PUBLISH_LANES=1..6 单独调道数
//   - 一条道抛错时等其余道收敛后再抛，不留「任务已判失败、账号还在跑」
//   - 「谁不直发」只由账号管理页手工维护的关联表决定，这里注入空表，全部直发
const assert = require('node:assert/strict');
const { createPlatformSync, parallelPublishEnabled, parallelPublishLanes } = require('../lib/platform-sync');
const { itemStillDispatchable } = require('../lib/publish-common');
const { engineFixture } = require('./test-distribute-continuation');

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition, label = 'condition') {
  for (let i = 0; i < 500; i++) { if (condition()) return; await tick(); }
  throw new Error('等待超时：' + label);
}

function fixture(pairs) {
  const accounts = pairs.map(([id, platform]) => ({ id, platform, nickname: id }));
  const job = {
    id: 'job-parallel-fixture', mode: 'submit', contentType: 'video', nativeSyncEnabled: true,
    status: 'running', content: { title: '并行派发回归标题', desc: '测试' },
    syncRequestedAccountIds: accounts.map((account) => account.id),
    items: accounts.map((account) => ({ accountId: account.id, platform: account.platform, status: 'pending' })),
  };
  const store = {
    listAccounts: () => accounts,
    getAccount: (id) => accounts.find((account) => account.id === id),
    load: () => ({ jobs: [job] }),
    updateAccount: (id, patch) => Object.assign(accounts.find((account) => account.id === id), patch),
    updateJob: (id, patch) => Object.assign(job, patch),
    updateJobItem: (id, accountId, patch) => Object.assign(job.items.find((item) => item.accountId === accountId), patch),
    listContents: () => [],
    flush: () => {},
  };
  // 手工关联表桩：空表 = 没有任何「源账号 → 目标账号」的同步关系，全部账号直发。
  // 必须显式注入：假 store 没有 DATA_DIR，不注入就会去读真实 data/associations.json。
  const associations = { list: () => [] };
  const service = createPlatformSync({
    store, associations, now: () => Date.now(), autoConfirm: () => ({ register: () => false }),
  });
  return { accounts, job, service };
}

/* 执行器探针：记录谁先开跑、同时有几个在跑、峰值并发，并让用例控制放行时机。 */
function tracker() {
  let active = 0, peak = 0;
  const started = [], gates = new Map();
  return {
    started,
    get peak() { return peak; },
    release(id) { const gate = gates.get(id); if (gate) { gates.delete(id); gate(); } },
    releaseAll() { for (const [id, gate] of [...gates.entries()]) { gates.delete(id); gate(); } },
    async execute(item) {
      started.push(item.accountId);
      active++; peak = Math.max(peak, active);
      await new Promise((resolve) => gates.set(item.accountId, resolve));
      active--; item.status = 'success';
    },
  };
}

/* 收尾：后续账号可能一条接一条地开跑（每条开跑时才建闸门），
 * 所以循环放行新出现的闸门，直到任务真的结束；否则漏放一条会直接卡死。 */
async function drain(run, t) {
  let settled = false;
  run.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 500 && !settled; i++) { t.releaseAll(); await tick(); }
  await run;
}

async function withEnv(patch, fn) {  const saved = {};
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key];
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try { return await fn(); } finally {
    for (const key of Object.keys(patch)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/* [1] 四个平台：最多 3 条道同时跑，空出一条道才补下一条 */
async function laneParallelism() {
  await withEnv({ AH_PUBLISH_PARALLEL: undefined, AH_PUBLISH_LANES: undefined }, async () => {
    const f = fixture([['a', 'douyin'], ['b', 'xiaohongshu'], ['c', 'kuaishou'], ['d', 'bilibili']]);
    const t = tracker();
    const run = f.service.runItems(f.job, 'submit', f.job.items.slice(), (item) => t.execute(item));
    await until(() => t.started.length === 3, '三条平台道同时开跑');
    assert.equal(t.peak, 3, '默认并发道数取视频上传槽位');
    assert.deepEqual([...t.started].sort(), ['a', 'b', 'c']);
    t.release('a');
    await until(() => t.started.length === 4, '空出的道要补上第四个平台');
    assert.equal(t.peak, 3, '补位后总并发仍不超过 3');
    await drain(run, t);
    assert.ok(f.job.items.every((item) => item.status === 'success'), '四个平台全部执行完成');
  });
  console.log('PASS lanes: 不同平台并行，并发道数受上限约束，空槽补位');
}

/* [2] 同一平台两个号 + 另一个平台：同平台严格排队，跨平台并行 */
async function samePlatformSerial() {
  await withEnv({ AH_PUBLISH_PARALLEL: undefined, AH_PUBLISH_LANES: undefined }, async () => {
    const f = fixture([['a1', 'douyin'], ['a2', 'douyin'], ['b', 'xiaohongshu']]);
    const t = tracker();
    const run = f.service.runItems(f.job, 'submit', f.job.items.slice(), (item) => t.execute(item));
    await until(() => t.started.length === 2, '两个平台各开一个');
    assert.deepEqual(t.started, ['a1', 'b'], '同平台的第二个号必须等第一个号跑完');
    assert.equal(t.peak, 2);
    t.release('a1');
    await until(() => t.started.includes('a2'), '同平台第一个号结束后才轮到第二个');
    await drain(run, t);
    assert.ok(f.job.items.every((item) => item.status === 'success'));
  });
  console.log('PASS lanes: 同平台严格串行（同 IP 多号不同时开跑）');
}

/* [3] AH_PUBLISH_PARALLEL=false：退回整任务严格串行 */
async function parallelDisabled() {
  await withEnv({ AH_PUBLISH_PARALLEL: 'false', AH_PUBLISH_LANES: undefined }, async () => {
    const f = fixture([['a', 'douyin'], ['b', 'xiaohongshu'], ['c', 'kuaishou']]);
    const t = tracker();
    const run = f.service.runItems(f.job, 'submit', f.job.items.slice(), (item) => t.execute(item));
    await until(() => t.started.length === 1, '关闭并行后只开一个');
    assert.deepEqual(t.started, ['a']);
    assert.equal(t.peak, 1, '严格串行时峰值并发必须是 1');
    t.release('a');
    await until(() => t.started.length === 2, '第一个账号结束后再派下一个');
    await drain(run, t);
    assert.equal(t.peak, 1);
  });
  console.log('PASS lanes: AH_PUBLISH_PARALLEL=false 恢复严格串行');
}

/* [4] AH_PUBLISH_LANES=1：即使开着并行也只跑一条道 */
async function laneLimitOne() {
  await withEnv({ AH_PUBLISH_PARALLEL: undefined, AH_PUBLISH_LANES: '1' }, async () => {
    const f = fixture([['a', 'douyin'], ['b', 'xiaohongshu']]);
    const t = tracker();
    const run = f.service.runItems(f.job, 'submit', f.job.items.slice(), (item) => t.execute(item));
    await until(() => t.started.length === 1, '道数=1 时只开一个');
    assert.equal(t.peak, 1);
    t.release('a');
    await until(() => t.started.includes('b'), '前一条道跑完再开下一条');
    await drain(run, t);
  });
  console.log('PASS lanes: AH_PUBLISH_LANES=1 限成单道');
}

/* [5] 一条道抛错：等其余道收敛后再把异常交给上层 */
async function failureWaitsForOtherLanes() {
  await withEnv({ AH_PUBLISH_PARALLEL: undefined, AH_PUBLISH_LANES: undefined }, async () => {
    const f = fixture([['a', 'douyin'], ['b', 'xiaohongshu']]);
    const started = [];
    let releaseB;
    const gateB = new Promise((resolve) => { releaseB = resolve; });
    let settled = false;
    const run = f.service.runItems(f.job, 'submit', f.job.items.slice(), async (item) => {
      started.push(item.accountId);
      if (item.accountId === 'a') throw new Error('落盘失败（fixture）');
      await gateB;
    }).then(() => null, (error) => error);
    run.then(() => { settled = true; });
    await until(() => started.length === 2, '两条道都开跑');
    await tick();
    assert.equal(settled, false, '一条道抛错时，其余道还在跑，不能提前判任务失败');
    releaseB();
    const error = await run;
    assert.equal(error instanceof Error, true);
    assert.match(error.message, /落盘失败/);
  });
  console.log('PASS lanes: 单道异常等其余道收敛后再上抛');
}

/* [6] 环境变量解析：默认值、非法值回退、上限与总数取小 */
function laneConfig() {
  const videoConcurrency = require('../lib/video-upload-queue').concurrency;
  return withEnv({ AH_PUBLISH_PARALLEL: undefined, AH_PUBLISH_LANES: undefined }, async () => {
    assert.equal(parallelPublishEnabled(), true, '默认开启不同平台并行');
    assert.equal(parallelPublishLanes(10), videoConcurrency, '未配置时跟随视频上传槽位');
    assert.equal(parallelPublishLanes(1), 1, '道数不能超过账号总数');
    for (const [value, expected] of [['2', 2], ['6', 6], ['1', 1]]) {
      await withEnv({ AH_PUBLISH_LANES: value }, async () => {
        assert.equal(parallelPublishLanes(10), expected, 'AH_PUBLISH_LANES=' + value);
      });
    }
    for (const value of ['0', '7', '2.5', 'bad', '-1']) {
      await withEnv({ AH_PUBLISH_LANES: value }, async () => {
        assert.equal(parallelPublishLanes(10), videoConcurrency, '非法道数回退默认：' + value);
      });
    }
    for (const value of ['false', 'FALSE', ' false ']) {
      await withEnv({ AH_PUBLISH_PARALLEL: value }, async () => {
        assert.equal(parallelPublishEnabled(), false, '关闭开关的大小写与空格容错：' + value);
      });
    }
    await withEnv({ AH_PUBLISH_PARALLEL: 'true' }, async () => {
      assert.equal(parallelPublishEnabled(), true);
    });
  });
}

/* [7] 派发已经排进队列、排队期间才被同步计划（手工关联表）覆盖：三条链都不许再直接发一次 */
async function coveredItemNeverPublishes() {
  for (const file of ['lib/publish.js', 'lib/publish-image.js', 'lib/publish-article.js']) {
    const uploads = [];
    const f = engineFixture(file, {
      upload: (account) => { uploads.push(account); },
      platformSync: {
        runItems: async (job, mode, queue, execute) => {
          const target = queue.find(item => item.accountId === 'target');
          // 模拟另一个平台道按关联表把「目标由源账号同步」写进条目：
          // 目标立刻变成「由源账号同步」，但它的派发已经排进队列。
          target.status = 'need_confirm'; target.syncFromAccountId = 'source'; target.syncState = 'waiting-source';
          await execute(target);
        },
      },
    });
    const job = f.create('covered-' + file.replace(/[^a-z]+/gi, '-'), 'fill');
    job.nativeSyncEnabled = true;
    job.items = [{ accountId: 'target', status: 'pending', platform: 'fixture' }];
    await f.run(job.id);
    const item = job.items[0];
    assert.equal(item.status, 'need_confirm', file + '：被同步覆盖的条目不能被改成别的状态');
    assert.equal(item.syncFromAccountId, 'source', file);
    assert.deepEqual(uploads, [], file + '：被同步覆盖的条目一个文件都不许上传');
    assert.notEqual(job.status, 'failed', file);
  }
  console.log('PASS covered: 排队期间被平台同步覆盖的条目不会重复直发');
}

/* [8] 复核函数本身：只有仍为 pending 且未被覆盖的条目才允许开跑 */
function dispatchableHelper() {
  const job = { items: [
    { accountId: 'pending', status: 'pending' },
    { accountId: 'covered', status: 'need_confirm', syncFromAccountId: 'source' },
    { accountId: 'done', status: 'success' },
  ] };
  const store = { getJob: () => job };
  assert.equal(itemStillDispatchable(store, 'j', 'pending'), true);
  assert.equal(itemStillDispatchable(store, 'j', 'covered'), false, '被同步覆盖的条目必须让出');
  assert.equal(itemStillDispatchable(store, 'j', 'done'), false, '已完成的条目不能重发');
  assert.equal(itemStillDispatchable(store, 'j', 'missing'), false);
  assert.equal(itemStillDispatchable({ getJob: () => null }, 'j', 'pending'), false);
  console.log('PASS dispatchable: 只有仍为 pending 且未被同步覆盖的条目才允许开跑');
}

(async () => {
  await laneParallelism();
  await samePlatformSerial();
  await parallelDisabled();
  await laneLimitOne();
  await failureWaitsForOtherLanes();
  await laneConfig();
  await coveredItemNeverPublishes();
  dispatchableHelper();
  console.log('PASS: 一键分发「不同平台并行、同平台串行」派发节律；无真实账号访问');
})().catch((error) => { console.error(error); process.exitCode = 1; });
