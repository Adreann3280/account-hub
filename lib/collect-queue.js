'use strict';
const { policy } = require('./collect-policy');
const platformRisk = require('./platform-risk');

// One shared queue for refresh, export and individual collections, including other tabs.
function createCollectQueue(run, options = {}) {
  const settings = { ...policy, ...options };
  const pending = [], activePlatforms = new Set(), tasks = new Map(), recent = new Map();
  const nextStart = new Map();
  let active = 0, wake;
  // 冷却状态不再放在本模块闭包里：发布链、巡检链、回查链也要读同一份，
  // 所以统一交给 lib/platform-risk.js 的模块级单例（跨链共享）。
  const blocked = platform => {
    const risk = platformRisk.blocked(platform);
    return {
      ok: false, riskLimited: true, kind: 'risk',
      retryAt: risk.retryAt ? Date.parse(risk.retryAt) : undefined,
      reason: platformRisk.describe(platform) || '该平台处于验证 / 限流冷却期，本次未请求平台，请稍后重试',
    };
  };
  const isPaused = platform => platformRisk.blocked(platform).blocked;

  function pump() {
    clearTimeout(wake);
    for (let i = 0; i < pending.length;) {
      const task = pending[i];
      if (isPaused(task.acc.platform)) {
        pending.splice(i, 1); task.finish(blocked(task.acc.platform));
      } else i++;
    }
    while (active < settings.concurrency) {
      const index = pending.findIndex(t => !activePlatforms.has(t.acc.platform) && (nextStart.get(t.acc.platform) || 0) <= Date.now());
      if (index < 0) break;
      const task = pending.splice(index, 1)[0];
      clearTimeout(task.timer);
      active++; activePlatforms.add(task.acc.platform);
      Promise.resolve().then(() => run(task.acc, task.opts)).catch(e => ({ ok: false, reason: e.message })).then(result => {
        // 命中风控 → 写入跨链冷却，发布 / 巡检 / 回查都会因此被挡住
        if (result.riskLimited) platformRisk.tripFromResult(task.acc.platform, result, 'collect');
        if (result.ok && task.opts.cache !== false) recent.set(task.key, { at: Date.now(), result });
        nextStart.set(task.acc.platform, Date.now() + settings.platformGapMs);
        active--; activePlatforms.delete(task.acc.platform);
        task.finish(result); pump();
      });
    }
    const waits = pending.filter(t => !activePlatforms.has(t.acc.platform)).map(t => Math.max(1, (nextStart.get(t.acc.platform) || 0) - Date.now()));
    if (active < settings.concurrency && waits.length) wake = setTimeout(pump, Math.min(...waits));
  }

  return function enqueue(acc, opts = {}) {
    // Screenshot tasks share platform locks/cooldowns with collection, but have
    // their own identity and must never reuse a collection result or its cache.
    const key = opts.taskKey || acc.id + '::' + (opts.refreshScope === 'all' ? 'all' : 'recent');
    if (isPaused(acc.platform)) return Promise.resolve(blocked(acc.platform));
    if (tasks.has(key)) return tasks.get(key);
    const cached = opts.cache === false ? null : recent.get(key);
    if (cached && Date.now() - cached.at < settings.cacheMs) return Promise.resolve({ ...cached.result, added: 0, updated: 0, removed: 0, cached: true, refreshedAt: new Date(cached.at).toISOString() });
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    tasks.set(key, promise);
    const task = { acc, opts, key, finish(result) { clearTimeout(task.timer); tasks.delete(key); resolve(result); } };
    task.timer = setTimeout(() => {
      const i = pending.indexOf(task);
      if (i >= 0) { pending.splice(i, 1); task.finish({ ok: false, kind: 'busy', reason: '采集队列繁忙，尚未请求平台，请稍后重试' }); pump(); }
    }, settings.queueTimeoutMs);
    pending.push(task); pump();
    return promise;
  };
}

module.exports = { createCollectQueue };
