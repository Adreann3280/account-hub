'use strict';
/**
 * 等待抖动 回归测试（纯 Node，不开浏览器）
 *
 * 背景（风控审计 PAC-07）：全库 44 处 `waitForTimeout` 全是固定整数，
 * 让整个操作序列的耗时分布完全可预测。修复方式是在浏览器出口统一包一层，
 * 避免逐个改调用点漏掉新增的那些。
 *
 * 这个用例锁三件事：
 *   1) 抖动只往长的一侧走（拉长不会让超时变得不够用，抖动本身仍非确定）
 *   2) 多次调用结果不同（真的在抖，而不是恒定 1.2 倍）
 *   3) 幂等：同一个 page 反复套壳不会叠成 1.4×1.4×…
 *
 * 跑法：node scripts/test-human-pacing.js
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const { jitterMs, humanizeWaits, MAX_EXTRA_MS } = require(path.resolve(__dirname, '../lib/human-pacing.js'));

let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  pass += 1;
  console.log('  ✓ ' + msg);
}
const section = (t) => console.log('\n' + t);

(async () => {
  section('[1] 取值范围：只拉长、不缩短');
  {
    const samples = [];
    for (let i = 0; i < 500; i += 1) samples.push(jitterMs(1000));
    ok(samples.every((v) => v >= 1000), '从不变短（最短 ' + Math.min(...samples) + 'ms）');
    ok(samples.every((v) => v <= 1000 + MAX_EXTRA_MS), '绝对增量封顶 ' + MAX_EXTRA_MS + 'ms（最长 ' + Math.max(...samples) + 'ms）');
    ok(new Set(samples).size > 50, '确实在抖：500 次里出现 ' + new Set(samples).size + ' 个不同取值');
  }

  section('[2] 边界：0 / 负数 / 非数字不进抖动');
  {
    ok(jitterMs(0) === 0, '0 保持 0');
    ok(jitterMs(-5) === 0, '负数归 0（不允许出现负等待）');
    ok(jitterMs('abc') === 0, '非数字归 0');
    ok(jitterMs(null) === 0, 'null 归 0');
    ok(jitterMs(undefined) === 0, 'undefined 归 0');
  }

  section('[3] 小值按比例、大值按封顶');
  {
    const small = jitterMs(100, () => 1);
    ok(small === 140, '100ms × 上限 1.4 = 140ms（实际 ' + small + '）');
    const big = jitterMs(30000, () => 1);
    ok(big === 30000 + MAX_EXTRA_MS, '30s 只加到封顶 ' + MAX_EXTRA_MS + 'ms（实际 ' + big + '）');
  }

  section('[4] humanizeWaits：包住 page.waitForTimeout 且幂等');
  {
    const calls = [];
    const page = { waitForTimeout: async (ms) => { calls.push(ms); } };
    humanizeWaits(page);
    await page.waitForTimeout(1000);
    ok(calls.length === 1, '原方法被调用一次');
    ok(calls[0] >= 1000 && calls[0] <= 1000 + MAX_EXTRA_MS, '传下去的是抖动后的值：' + calls[0]);

    // 幂等：再套两层不应叠加
    humanizeWaits(page);
    humanizeWaits(page);
    calls.length = 0;
    await page.waitForTimeout(30000);
    ok(calls[0] <= 30000 + MAX_EXTRA_MS + 1, '重复套壳不叠加（实际 ' + calls[0] + '）');
  }

  section('[5] 对残缺对象容错（页面关闭 / 桩对象）');
  {
    ok(humanizeWaits(null) === null, 'null 直接返回');
    ok(humanizeWaits(undefined) === undefined, 'undefined 直接返回');
    const bare = { id: 1 };
    ok(humanizeWaits(bare) === bare, '没有 waitForTimeout 的对象原样返回，不抛错');
  }

  console.log('\n通过 ' + pass + ' 项');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
