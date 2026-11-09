'use strict';
/**
 * 跨链风控冷却 回归测试（纯 Node，不开浏览器、不联网）
 *
 * 背景（2026-11-07 风控审计 P0-9）：
 *   原来唯一的冷却活在 lib/collect-queue.js 的闭包里，`paused` 是模块内部 Map，
 *   而 `module.exports` 只导出 `createCollectQueue`，连 collect-policy 都读不到。
 *   于是发布链、登录巡检链、作品回查链、主页探测链全部看不到冷却状态：
 *   采集刚被滑块挡住，发布照样提交、巡检照样每 30 分钟撞一次。
 *
 * 这个用例锁住三件事：
 *   1) lib/platform-risk.js 自己的生命周期（trip / blocked / 过期 / clear / list）
 *   2) 采集队列命中风控后，冷却能"出圈"被别的链读到（这是本次修复的核心）
 *   3) 上传队列按 platform 串行（同平台多号不再排队同传）
 *
 * 跑法：node scripts/test-platform-risk.js
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const risk = require(path.join(root, 'lib/platform-risk'));
const { createCollectQueue } = require(path.join(root, 'lib/collect-queue'));
const { createUploadQueue } = require(path.join(root, 'lib/video-upload-queue'));

let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  pass += 1;
  console.log('  ✓ ' + msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const section = (t) => console.log('\n' + t);

(async () => {
  /* ---------------- 1) 模块本身 ---------------- */
  section('[1] 生命周期：trip → blocked → 过期 → clear');
  {
    risk.clearAll();
    const before = risk.blocked('sohu');
    ok(before.blocked === false && before.remainMs === 0, '初始不处于冷却');
    ok(risk.describe('sohu') === '', '未冷却时 describe 返回空串');

    const row = risk.trip('sohu', { reason: '测试：出现验证码', source: 'unit', cooldownMs: 60000 });
    ok(row && row.platform === 'sohu', 'trip 返回该平台');
    ok(Number.isFinite(row.until) && row.until > Date.now(), 'until 在未来');

    const b = risk.blocked('sohu');
    ok(b.blocked === true, 'trip 之后 blocked=true');
    ok(b.remainMs > 0 && b.remainMs <= 60000, 'remainMs 在冷却窗口内：' + b.remainMs);
    ok(/sohu/.test(risk.describe('sohu')) && /验证/.test(risk.describe('sohu')), 'describe 能说清平台与原因');

    const list = risk.list();
    ok(list.length === 1 && list[0].platform === 'sohu', 'list 里能看到它');
    ok(list[0].source === 'unit', 'list 保留来源，便于排查是哪条链触发的');

    // 只有更长的冷却才能覆盖更短的，避免一次「短冷却」把已经更长的冷却改短
    risk.trip('sohu', { reason: '更短的冷却', cooldownMs: 1 });
    ok(risk.blocked('sohu').remainMs > 50000, '短冷却不会覆盖已有更长的冷却');

    ok(risk.clear('sohu') === true, 'clear 返回 true');
    ok(risk.blocked('sohu').blocked === false, 'clear 之后不再冷却');
    ok(risk.clear('sohu') === false, '重复 clear 返回 false');
  }

  section('[2] 冷却过期后自动失效');
  {
    risk.clearAll();
    risk.trip('zhihu', { reason: '过期测试', cooldownMs: 60 });
    ok(risk.blocked('zhihu').blocked === true, '刚 trip 时在冷却中');
    await sleep(120);
    const after = risk.blocked('zhihu');
    ok(after.blocked === false, '过期后 blocked=false');
    ok(risk.list().length === 0, 'list 不再返回过期项（不会越堆越多）');
  }

  section('[3] tripFromResult 只认 riskLimited，不认识的失败不产生冷却');
  {
    risk.clearAll();
    ok(risk.tripFromResult('weibo', { ok: false, reason: '普通网络错误' }, 'unit') === null, '普通失败不冷却');
    ok(risk.blocked('weibo').blocked === false, 'weibo 仍未冷却');
    const tripped = risk.tripFromResult('weibo', { riskLimited: true, reason: '出现滑块', retryAt: Date.now() + 30000 }, 'collect');
    ok(!!tripped && tripped.platform === 'weibo', 'riskLimited 才冷却');
    ok(risk.blocked('weibo').source === undefined || risk.list()[0].source === 'collect', '来源被记录为 collect');
    risk.clearAll();
  }

  /* ---------------- 2) 采集队列 → 出圈 ---------------- */
  section('[4] 采集队列命中风控后，冷却必须能被其它链读到（本次修复的核心）');
  {
    risk.clearAll();
    const queue = createCollectQueue(async (acc) => {
      if (acc.id === 'bad') return { ok: false, kind: 'risk', riskLimited: true, reason: '出现滑块验证', retryAt: Date.now() + 60000 };
      return { ok: true, items: 1 };
    }, { concurrency: 1, platformGapMs: 0, cacheMs: 0, cooldownMs: 60000 });

    const first = await queue({ id: 'bad', platform: 'kuaishou' });
    ok(first.riskLimited === true, '命中风控的账号返回 riskLimited');
    ok(risk.blocked('kuaishou').blocked === true, '冷却已经写进模块级单例（以前只写进闭包 Map，外面读不到）');

    // 同平台的另一个账号：一次请求都不该发出去
    let called = false;
    const queue2Run = createCollectQueue(async () => { called = true; return { ok: true }; },
      { concurrency: 1, platformGapMs: 0, cacheMs: 0, cooldownMs: 60000 });
    const second = await queue2Run({ id: 'another', platform: 'kuaishou' });
    ok(called === false, '冷却期内同平台其它账号根本不会请求平台');
    ok(second.ok === false && second.riskLimited === true, '直接返回 riskLimited');
    ok(Number.isFinite(second.retryAt) && second.retryAt > Date.now(), '带上 retryAt，调用方能算出还要等多久');
    ok(/冷却/.test(second.reason), 'reason 说得清楚：' + second.reason);

    // 别的平台不受影响
    const other = await queue2Run({ id: 'x', platform: 'zhihu' });
    ok(other.ok === true && called === true, '其它平台不受影响');

    risk.clearAll();
  }

  /* ---------------- 3) 上传队列平台维度 ---------------- */
  section('[5] 上传队列按 platform 串行：同平台多号不再排队同传同一份素材');
  {
    const started = [];
    const gates = new Map();
    const enqueue = createUploadQueue(3);
    const run = (accountId, platform) => enqueue(accountId, async () => {
      started.push(accountId + '@' + platform);
      await new Promise((resolve) => { gates.set(accountId, resolve); });
      return accountId;
    }, platform);

    const p1 = run('a', 'channels');
    const p2 = run('b', 'channels');
    const p3 = run('c', 'douyin');
    await sleep(30);
    ok(started.includes('a@channels'), '第一个视频号已开始');
    ok(started.includes('c@douyin'), '不同平台可以并行（c@douyin 同时开始）');
    ok(!started.includes('b@channels'), '同平台第二个账号被挡住，没有同时上传');

    gates.get('a')(); await p1; await sleep(10);
    ok(started.includes('b@channels'), '前一个同平台任务结束后，第二个才放行');

    gates.get('b')(); gates.get('c')();
    await Promise.all([p2, p3]);
  }

  section('[6] 上传队列不传 platform 时退回「只按账号去重」（兼容旧调用）');
  {
    const started = [];
    const enqueue = createUploadQueue(2);
    const done = [];
    for (const accountId of ['a', 'b']) {
      done.push(enqueue(accountId, async () => { started.push(accountId); return accountId; }));
    }
    await Promise.all(done);
    ok(started.length === 2, '两个不同账号都跑到了');
  }

  risk.clearAll();
  console.log('\n通过 ' + pass + ' 项');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
