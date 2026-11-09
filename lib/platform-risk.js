'use strict';
/**
 * 平台级风控冷却（全进程单例）
 *
 * 为什么必须是模块级单例：原来唯一的冷却活在 lib/collect-queue.js 的闭包里
 * （`const paused = new Map()`），只约束采集队列内部。发布链、登录巡检链、
 * 作品回查链、主页探测链**根本读不到它**，于是「撞了 429 之后 10 分钟内不许
 * 再打这个平台」这条规则在发布和巡检上完全不存在 —— 采集刚被滑块挡住，
 * 15 分钟后巡检照样去校验，发布照样去提交，把「需要验证」升级成「账号异常」。
 *
 * 所以这里把「哪个平台、到什么时候、为什么」提到模块级，所有链统一读写。
 *
 * 纪律：
 *   - 只按 **platform** 维度，不按账号 —— 平台风控是按平台+IP 聚合的，
 *     同平台的另一个账号撞上来只会加重，不会更安全。
 *   - 命中即冷却，**不做重试退避**：冷却期内任何链都直接返回 blocked，
 *     一次请求都不发。
 *   - 只写日志、不改登录态。绝不能把它接进 verify.required 之类的判定，
 *     publish.js 里非 logged_in 一律判发布失败，会把冷却误判成掉线。
 */

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

function cooldownMs() {
  // 单测沙箱里没有 process，容错一次（否则一次性把整个引擎测试打挂）
  const raw = typeof process !== 'undefined' && process.env ? Number(process.env.AH_RISK_COOLDOWN_MS) : NaN;
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_COOLDOWN_MS;
}

/** platformId -> { until, reason, at, source } */
const state = new Map();

function keyOf(platform) {
  return String(platform || '').trim();
}

/**
 * 把某平台置入冷却。
 * @param {string} platform 平台 id
 * @param {{reason?:string, until?:number, cooldownMs?:number, source?:string}} [opts]
 * @returns {{platform:string, retryAt:string, until:number, reason:string, source:string}}
 */
function trip(platform, opts) {
  const o = opts || {};
  const key = keyOf(platform);
  if (!key) return null;
  const ms = Number.isFinite(o.cooldownMs) && o.cooldownMs > 0 ? o.cooldownMs : cooldownMs();
  // 取较晚的那个：已有更长的冷却就不要被一次短冷却覆盖掉
  const until = Math.max(Number(o.until) || 0, Date.now() + ms, (state.get(key) || {}).until || 0);
  const row = {
    until,
    at: new Date().toISOString(),
    reason: String(o.reason || '平台要求验证或限制访问'),
    source: String(o.source || ''),
  };
  state.set(key, row);
  return { platform: key, retryAt: new Date(until).toISOString(), until, reason: row.reason, source: row.source };
}

/**
 * 查询某平台是否在冷却中。返回结构固定，调用方不需要判空。
 * @returns {{blocked:boolean, platform:string, retryAt:string|null, remainMs:number, reason:string}}
 */
function blocked(platform) {
  const key = keyOf(platform);
  const row = key ? state.get(key) : null;
  if (!row) return { blocked: false, platform: key, retryAt: null, remainMs: 0, reason: '' };
  const remain = row.until - Date.now();
  if (remain <= 0) {
    state.delete(key);
    return { blocked: false, platform: key, retryAt: null, remainMs: 0, reason: '' };
  }
  return {
    blocked: true,
    platform: key,
    retryAt: new Date(row.until).toISOString(),
    remainMs: remain,
    reason: row.reason,
  };
}

/** 给调用方用的一句话提示 */
function describe(platform) {
  const b = blocked(platform);
  if (!b.blocked) return '';
  const mins = Math.ceil(b.remainMs / 60000);
  return '平台「' + b.platform + '」处于验证 / 限流冷却期（' + b.reason + '），约 ' + mins + ' 分钟后可重试；本次未向平台发出任何请求';
}

/** 命中风控的统一入口：internal 的 riskResult/riskLimited 结果都往这里落 */
function tripFromResult(platform, result, source) {
  if (!result) return null;
  if (!result.riskLimited) return null;
  return trip(platform, { reason: String(result.reason || '平台要求验证或限制访问').slice(0, 160), until: Number(result.retryAt) || 0, source });
}

function clear(platform) {
  const key = keyOf(platform);
  return key ? state.delete(key) : false;
}

function clearAll() {
  state.clear();
}

function list() {
  const out = [];
  for (const [platform, row] of state.entries()) {
    const b = blocked(platform);
    if (!b.blocked) continue;
    out.push({ platform, retryAt: b.retryAt, remainMs: b.remainMs, reason: row.reason, source: row.source, at: row.at });
  }
  return out;
}

module.exports = { trip, blocked, describe, tripFromResult, clear, clearAll, list, cooldownMs };
