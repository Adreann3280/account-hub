'use strict';
const { policy } = require('./collect-policy');

// One shared queue for refresh, export and individual collections, including other tabs.
function createCollectQueue(run, options = {}) {
  const settings = { ...policy, ...options };
  const pending = [], activePlatforms = new Set(), tasks = new Map(), recent = new Map();
  const nextStart = new Map(), paused = new Map();
  let active = 0, wake;
  const blocked = platform => ({ ok: false, riskLimited: true, kind: 'risk', retryAt: paused.get(platform), reason: '该平台处于验证 / 限流冷却期，本次未请求平台，请稍后重试' });

  function pump() {
    clearTimeout(wake);
    for (let i = 0; i < pending.length;) {
      const task = pending[i];
      if ((paused.get(task.acc.platform) || 0) > Date.now()) {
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
        if (result.riskLimited) paused.set(task.acc.platform, Math.max(Date.now() + settings.cooldownMs, result.retryAt || 0));
        if (result.ok && task.opts.cache !== false) recent.set(task.acc.id, { at: Date.now(), result });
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
    const key = opts.taskKey || acc.id;
    if ((paused.get(acc.platform) || 0) > Date.now()) return Promise.resolve(blocked(acc.platform));
    if (tasks.has(key)) return tasks.get(key);
    const cached = opts.cache === false ? null : recent.get(acc.id);
    if (cached && Date.now() - cached.at < settings.cacheMs) return Promise.resolve({ ...cached.result, added: 0, updated: 0, cached: true, refreshedAt: new Date(cached.at).toISOString() });
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    tasks.set(key, promise);
    const task = { acc, opts, finish(result) { clearTimeout(task.timer); tasks.delete(key); resolve(result); } };
    task.timer = setTimeout(() => {
      const i = pending.indexOf(task);
      if (i >= 0) { pending.splice(i, 1); task.finish({ ok: false, kind: 'busy', reason: '采集队列繁忙，尚未请求平台，请稍后重试' }); pump(); }
    }, settings.queueTimeoutMs);
    pending.push(task); pump();
    return promise;
  };
}

module.exports = { createCollectQueue };
