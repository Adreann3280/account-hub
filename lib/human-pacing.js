'use strict';
/**
 * 人化节律：给「固定等待」加抖动
 *
 * 现状（2026-11-07 风控审计 PAC-07）：全库 44 处 `waitForTimeout` 全是写死的整数
 * （1200×5、3500×4、2500×4…），执行节奏因此完全可预测。平台只要统计
 * 「打开页面到输入标题」的时间差，就能看出这是一台机器而不是一个人。
 *
 * 做法：在浏览器层统一包一层 page.waitForTimeout，而不是去改 44 个调用点 ——
 * 调用点会不断增加，逐个改一定会漏；包在出口上则一次覆盖全部（含以后新增的）。
 *
 * 为什么只往长的一侧抖：拉长等待只会更慢，不会让原本够用的超时变成不够用；
 * 如果按 ±20% 抖，某些「等上传完成」的等待可能被缩短，反而制造 flaky 失败。
 * 所以取 [1.0, 1.4) 倍，并且绝对增量封顶，避免一个 30s 的等待被拉到 42s。
 */

const MIN_FACTOR = 1.0;
const MAX_FACTOR = 1.4;
const MAX_EXTRA_MS = 2500;

/** 纯函数，便于单测：给出加了抖动的毫秒数 */
function jitterMs(ms, rand = Math.random) {
  const base = Number(ms);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const factor = MIN_FACTOR + rand() * (MAX_FACTOR - MIN_FACTOR);
  const extra = Math.min(base * (factor - MIN_FACTOR), MAX_EXTRA_MS);
  return Math.round(base + extra);
}

/**
 * 给一个 page 的 waitForTimeout 套上抖动。幂等：重复调用不会叠加多层。
 * 只用本地对象属性做标记（不写进页面 DOM / window），不影响被检测面。
 */
function humanizeWaits(page) {
  if (!page || typeof page.waitForTimeout !== 'function') return page;
  if (page.__ahHumanizedWaits) return page;
  const original = page.waitForTimeout.bind(page);
  page.waitForTimeout = function waitForTimeoutJittered(ms) {
    return original(jitterMs(ms));
  };
  try {
    Object.defineProperty(page, '__ahHumanizedWaits', { value: true, enumerable: false, configurable: true });
  } catch (e) {
    page.__ahHumanizedWaits = true;
  }
  return page;
}

/** 批量处理 context 里已有的页面 */
function humanizeContext(context) {
  if (!context || typeof context.pages !== 'function') return context;
  try {
    for (const p of context.pages()) humanizeWaits(p);
  } catch (e) { /* 忽略：页面可能正在关闭 */ }
  return context;
}

module.exports = { jitterMs, humanizeWaits, humanizeContext, MIN_FACTOR, MAX_FACTOR, MAX_EXTRA_MS };
