'use strict';

// In-memory collectors, responses and stores only. No account or platform access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createCollectQueue } = require('../lib/collect-queue');
const NOW = Date.parse('2026-11-08T12:00:00+08:00');
const platform = { id: 'fixture', homeUrl: 'https://fixture.invalid' };
const work = (id, date) => ({ extId: id, title: id, publishedAt: date, stats: { views: 5 } });
const recent = id => work(id, '2026-11-08T01:00:00+08:00');
const old = id => work(id, '2026-11-01T23:59:59.999+08:00');
const boundary = work('boundary', '2026-11-02T00:00:00+08:00');

function fixture(pages = []) {
  const file = path.join(__dirname, '../lib/collect.js');
  const localRequire = createRequire(file);
  const requests = [], writes = [], logs = [], accountPatches = [];
  const saved = [];
  const ctx = { request: { get: async url => {
    const index = Number(new URL(url).searchParams.get('page')) || 0;
    requests.push(index);
    const json = { code: 0, list: pages[index] || [], more: index < pages.length - 1, cursor: index + 1, total: 50 };
    return { status: () => 200, text: async () => JSON.stringify(json), headers: () => ({}) };
  } }, close: async () => {} };
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
    static now() { return NOW; }
  }
  const overrides = {
    './content-interaction': { scrollContentPage: page => page.evaluate(() => {}) },
    './browser': { open: async () => ({ context: ctx, page: { close: async () => {} }, reused: false }),
      checkLogin: async () => ({ state: 'logged_in' }) },
    './platforms': { getPlatform: () => platform },
    './store': { listContents: () => saved, upsertContents: (id, type, items) => {
      writes.push(...items); return { added: items.length, updated: 0 };
    }, updateAccount: (id, patch) => accountPatches.push(patch), addLog: (...args) => logs.push(args) },
    './collect-policy': { ...localRequire('./collect-policy'),
      policy: { ...localRequire('./collect-policy').policy, pageGapMs: 0 } },
  };
  const sandbox = { module: { exports: {} }, require: id => overrides[id] || localRequire(id),
    Date: FixedDate, URL, AbortController, setTimeout, clearTimeout, console };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  const collect = sandbox.module.exports;
  return { collect, ctx, requests, writes, logs, saved, accountPatches };
}

const offsetProbe = { name: 'fixture', pages: 8, pageSize: 2,
  pageUrl: page => 'https://fixture.invalid/?page=' + page,
  totalOf: json => json.total, parse: json => json.list };
const cursorProbe = { ...offsetProbe, cursorUrl: offsetProbe.pageUrl,
  hasMore: json => json.more, cursorOf: json => json.cursor };
const ids = result => Array.from(result.items, item => item.extId);

async function windowTests() {
  const { collect } = fixture();
  const window = collect.refreshWindow({}, Date.parse('2026-11-08T15:59:59.999Z'));
  assert.equal(window.from, '2026-11-02'); assert.equal(window.to, '2026-11-08');
  assert.equal(window.since, Date.parse('2026-11-02T00:00:00+08:00'));
  assert.equal(window.until, Date.parse('2026-11-09T00:00:00+08:00'));
  assert.equal(collect.refreshWindow({}, Date.parse('2026-11-08T16:00:00Z')).from, '2026-11-03');
  assert.equal(collect.refreshWindow({ refreshScope: 'all' }).refreshScope, 'all');

  for (const probe of [offsetProbe, cursorProbe]) {
    const f = fixture([[old('pinned'), recent('new')], [boundary, old('old')], [old('older'), old('oldest')], [old('unrequested')]]);
    const r = await f.collect.probeAll(f.ctx, probe, platform, undefined, undefined, f.collect.refreshWindow());
    assert.deepEqual(f.requests, [0, 1, 2], 'stop after a complete old page, not a pinned item');
    assert.deepEqual(ids(r), ['new', 'boundary']); assert.equal(r.ok, true);
    assert.equal(r.partial, undefined, 'an intentional date boundary is a completed refresh');

    const noRecent = fixture([[old('old1'), old('old2')], [old('do-not-fetch')]]);
    const empty = await noRecent.collect.probeAll(noRecent.ctx, probe, platform, undefined, undefined, noRecent.collect.refreshWindow());
    assert.deepEqual(noRecent.requests, [0]); assert.equal(empty.ok, true); assert.equal(empty.items.length, 0);

    const unknown = fixture([[work('undated', null), old('old')], [recent('later'), recent('later2')], [old('end'), old('end2')]]);
    const unknownResult = await unknown.collect.probeAll(unknown.ctx, probe, platform, undefined, undefined, unknown.collect.refreshWindow());
    assert.deepEqual(unknown.requests, [0, 1, 2], 'unknown dates cannot stop paging');
    assert.deepEqual(ids(unknownResult), ['undated', 'later', 'later2']);

    const all = fixture([[old('a'), old('b')], [old('c'), old('d')]]);
    const full = await all.collect.probeAll(all.ctx, probe, platform, undefined, undefined, all.collect.refreshWindow({ refreshScope: 'all' }));
    assert.deepEqual(all.requests.slice(0, 2), [0, 1]); assert.deepEqual(ids(full), ['a', 'b', 'c', 'd']);
  }
  console.log('PASS windows: Beijing day boundaries, offset/cursor early stop, mixed pinned pages, unknown dates, explicit all history');
}

async function collectorTests() {
  const f = fixture([[recent('new'), old('old')], [old('stop'), old('stop2')]]);
  f.collect.ADAPTERS.fixture = { probes: [offsetProbe] };
  const result = await f.collect.collectAccount({ id: 'account', platform: 'fixture' });
  assert.equal(result.refreshScope, 'recent'); assert.equal(result.from, '2026-11-02');
  assert.deepEqual(f.writes.map(row => row.extId), ['new']);
  assert.ok(!f.logs.some(row => String(row[2]).includes('可能存在截断')), 'all-time totals cannot report a recent-window truncation');

  const dates = fixture([[work('known-recent', null), work('unknown', null)], [old('end'), old('end2')]]);
  dates.saved.push(recent('known-recent'));
  dates.collect.ADAPTERS.fixture = { probes: [offsetProbe] };
  await dates.collect.collectAccount({ id: 'account', platform: 'fixture' });
  assert.deepEqual(dates.writes.map(row => row.extId), ['known-recent']);
  assert.equal(dates.writes[0].publishedAt, '2026-11-08T01:00:00+08:00', 'known timestamps are preserved, undated rows cannot be stamped as today');

  const empty = fixture([[old('old'), old('old2')], [old('stop')]]);
  empty.collect.ADAPTERS.fixture = { probes: [offsetProbe] };
  const none = await empty.collect.collectAccount({ id: 'account', platform: 'fixture' });
  assert.equal(none.ok, true); assert.equal(none.items, 0); assert.match(none.message, /最近 7 天/);
  assert.equal(empty.writes.length, 0);

  const all = fixture([[old('a'), old('b')], [old('c'), old('d')]]);
  all.collect.ADAPTERS.fixture = { probes: [offsetProbe] };
  assert.equal((await all.collect.collectAccount({ id: 'account', platform: 'fixture' }, { refreshScope: 'all' })).refreshScope, 'all');
  assert.equal(all.writes.length, 4);
  console.log('PASS collector: default recent persistence, honest zero results, known-date fallback, no invented recent dates, explicit all');
}

async function pageTests() {
  for (const scope of ['recent', 'all']) {
    const f = fixture();
    let handler, scrolls = 0;
    const page = { goto: async () => { await handler(response([old('old'), recent('new')])); },
      waitForTimeout: async () => {}, evaluate: async () => { scrolls++; await handler(response([old('past1'), old('past2')])); },
      mouse: { wheel: async () => {} }, close: async () => {},
      on: (name, fn) => { handler = fn; }, off: () => {} };
    const response = items => ({ url: () => 'https://fixture.invalid/list', status: () => 200,
      headers: () => ({}), json: async () => ({ items }) });
    const ctx = { newPage: async () => page };
    const adapter = { pageUrl: 'https://fixture.invalid', match: /\/list$/, parse: json => json.items };
    const r = await f.collect.collectViaPage(ctx, adapter, undefined, f.collect.refreshWindow({ refreshScope: scope }));
    assert.equal(r.hasItems, true);
    if (scope === 'recent') { assert.equal(scrolls, 1); assert.deepEqual(ids(r), ['new']); }
    else { assert.ok(scrolls > 1); assert.deepEqual(ids(r), ['old', 'new', 'past1', 'past2']); }
  }
  console.log('PASS page sniff: scrolling ends at old response page, full scope retains historical traversal');
}

async function queueTests() {
  const started = [], release = [];
  const enqueue = createCollectQueue((account, opts) => new Promise(resolve => {
    started.push(opts.refreshScope || 'recent'); release.push(() => resolve({ ok: true, scope: opts.refreshScope || 'recent' }));
  }), { platformGapMs: 0, cacheMs: 10000 });
  const account = { id: 'scope-account', platform: 'scope-fixture' };
  const recent = enqueue(account);
  assert.strictEqual(enqueue(account, { refreshScope: 'recent' }), recent);
  const full = enqueue(account, { refreshScope: 'all' });
  assert.notStrictEqual(full, recent, 'all cannot coalesce into an active recent refresh');
  await new Promise(resolve => setImmediate(resolve)); release.shift()(); await recent;
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(started, ['recent', 'all']);
  release.shift()(); await full;
  assert.equal((await enqueue(account)).scope, 'recent');
  assert.equal((await enqueue(account, { refreshScope: 'all' })).scope, 'all');
  assert.equal(started.length, 2, 'scope caches remain separate');
  console.log('PASS queue: scope-aware coalescing and caches, full requests cannot reuse recent results');
}

(async () => { await windowTests(); await collectorTests(); await pageTests(); await queueTests(); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
