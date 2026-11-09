'use strict';
// Fully isolated: no platform traffic, credentials, profiles or live database.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createCollectQueue } = require('../lib/collect-queue');
const { policy, riskResult } = require('../lib/collect-policy');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(r => setImmediate(r));
const account = (id, platform = id) => ({ id, platform });

async function queueTest() {
  const started = [], gates = new Map(), platforms = new Set();
  let running = 0, peak = 0;
  const enqueue = createCollectQueue(async a => {
    assert.ok(!platforms.has(a.platform), 'one operation per platform');
    platforms.add(a.platform); peak = Math.max(peak, ++running); started.push(a.id);
    const gate = deferred(); gates.set(a.id, gate); await gate.promise;
    running--; platforms.delete(a.platform); return { ok: true, added: 1, removed: 2 };
  }, { platformGapMs: 5, queueTimeoutMs: 1000 });
  const a = enqueue(account('a', 'same'));
  assert.strictEqual(enqueue(account('a', 'same')), a, 'duplicate clicks share the same operation');
  const b = enqueue(account('b', 'same'));
  const c = enqueue(account('c')), d = enqueue(account('d')), e = enqueue(account('e'));
  await tick(); assert.deepEqual(started, ['a', 'c', 'd']); assert.equal(peak, 3);
  gates.get('c').resolve(); await tick(); assert.ok(started.includes('e'), 'refill slots without waiting for slow first account');
  gates.get('a').resolve(); await a;
  await new Promise(r => setTimeout(r, 15)); assert.ok(started.includes('b'));
  gates.get('b').resolve(); gates.get('d').resolve(); gates.get('e').resolve();
  await Promise.all([b, c, d, e]);
  const cached = await enqueue(account('a', 'same'));
  assert.equal(cached.cached, true);
  assert.equal(cached.removed, 0, 'a cached result must not count previous deletions again');
  assert.equal(started.filter(id => id === 'a').length, 1);

  let calls = 0;
  const limited = createCollectQueue(async a => { calls++; return a.platform === 'risk' ? { ok: false, riskLimited: true } : { ok: true }; }, { platformGapMs: 1 });
  const results = await Promise.all([limited(account('r1', 'risk')), limited(account('r2', 'risk')), limited(account('normal'))]);
  assert.equal(calls, 2); assert.ok(results[0].riskLimited && results[1].riskLimited && results[2].ok);
  assert.ok((await limited(account('r3', 'risk'))).riskLimited); assert.equal(calls, 2);

  const busyGate = deferred();
  const busy = createCollectQueue(() => busyGate.promise, { concurrency: 1, queueTimeoutMs: 15 });
  const first = busy(account('busy'));
  assert.equal((await busy(account('waiting'))).kind, 'busy');
  busyGate.resolve({ ok: true }); await first;
  console.log('PASS queue: global cap 3, platform serialization, refill, deduplication, cache, cooldown skips queued requests, bounded queue wait');
}

function collectorFixture(options = {}) {
  const file = path.join(__dirname, '../lib/collect.js'), localRequire = createRequire(file);
  const calls = { saves: 0, closes: 0, pageCloses: 0, requests: 0 };
  const ctx = { close: async () => { calls.closes++; if (options.stuckClose) await new Promise(() => {}); }, request: { get: async () => {
    calls.requests++;
    if (options.request) return options.request();
    return { status: () => 200, text: async () => '{"code":0}' };
  } } };
  const opening = deferred(), login = deferred();
  const dependencies = {
    './store': { updateAccount() { calls.saves++; }, addLog() {}, upsertContents() { calls.saves++; return { added: 1, updated: 0 }; } },
    './browser': {
      open: async (a, opts) => { assert.equal(opts.newPage, true); assert.equal(opts.navigateIfReused, false); return options.slowOpen ? opening.promise : opened; },
      checkLogin: () => options.slowLogin ? login.promise : Promise.resolve({ state: 'logged_in' }),
      close: async () => { calls.closes++; },
    },
  };
  const opened = { reused: !options.temporary, context: ctx, page: { close: async () => { calls.pageCloses++; } } };
  const sandbox = { module: { exports: {} }, AbortController, clearTimeout,
    setTimeout: (fn, ms) => setTimeout(fn, ms === policy.timeoutMs ? 30 : ms),
    require: id => dependencies[id] || localRequire(id) };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  const collect = sandbox.module.exports;
  collect.ADAPTERS.bilibili.probes = [{ name: 'fixture', url: 'https://fixture.invalid/', parse: () => [{ extId: '1', title: 'fixture', stats: {} }] }];
  return { calls, opened, opening, login, collect };
}

async function collectorTest() {
  const normal = collectorFixture();
  assert.equal((await normal.collect.collectAccount(account('a', 'bilibili'))).ok, true);
  assert.equal(normal.calls.closes, 0, 'reused user browser stays open'); assert.equal(normal.calls.pageCloses, 1);
  for (const setting of ['slowOpen', 'slowLogin']) {
    const f = collectorFixture({ [setting]: true });
    const result = await f.collect.collectAccount(account('a', 'bilibili'));
    assert.equal(result.kind, 'timeout'); assert.equal(f.calls.saves, 0);
    f.opening.resolve(f.opened); f.login.resolve({ state: 'logged_in' });
    await tick(); await tick(); assert.equal(f.calls.saves, 0, 'late completion must not save or send probes');
    assert.equal(f.calls.requests, 0); assert.equal(f.calls.pageCloses, 1);
  }
  const slowRequest = deferred();
  const f = collectorFixture({ request: () => slowRequest.promise });
  assert.equal((await f.collect.collectAccount(account('a', 'bilibili'))).kind, 'timeout');
  slowRequest.resolve({ status: () => 200, text: async () => '{"code":0}' });
  await tick(); assert.equal(f.calls.saves, 0);
  const risk = collectorFixture({ request: () => ({ status: () => 429, text: async () => '{"message":"too many requests"}', headers: () => ({ 'retry-after': '1200' }) }) });
  const result = await risk.collect.collectAccount(account('a', 'bilibili'));
  assert.ok(result.riskLimited); assert.equal(risk.calls.saves, 0); assert.equal(risk.calls.requests, 1);
  assert.ok(result.retryAt > Date.now() + 1190000);
  assert.ok(riskResult(200, { message: '请完成安全验证' }, '').riskLimited);
  assert.equal(riskResult(401, { message: '请先登录' }, ''), null);
  const stuck = collectorFixture({ temporary: true, stuckClose: true });
  const timeout = setTimeout(() => { throw new Error('Browser cleanup must have a deadline'); }, policy.cleanupMs + 2000);
  try { assert.equal((await stuck.collect.collectAccount(account('a', 'bilibili'))).ok, true); }
  finally { clearTimeout(timeout); }
  assert.equal(stuck.calls.closes, 1, 'a stuck browser close must not block subsequent accounts');
  console.log('PASS collector: timeout during launch/login/request, late responses never saved, reused window preserved, 429/captcha stop without fallback, Retry-After respected');
}

(async () => { await queueTest(); await collectorTest(); })().catch(e => { console.error(e); process.exitCode = 1; });
