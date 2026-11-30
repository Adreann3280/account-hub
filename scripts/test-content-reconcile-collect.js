'use strict';

// Fake browser contexts and an in-memory store only. No platform, account,
// profile, credential or live database access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const NOW = Date.parse('2026-11-09T12:00:00+08:00');
const platform = { id: 'fixture', homeUrl: 'https://fixture.invalid' };
const account = { id: 'fixture-account', platform: 'fixture' };
const work = (id, publishedAt = '2026-11-09T09:00:00+08:00') => ({
  extId: id, title: '视频 ' + id, publishedAt, stats: { views: 8 },
});
const old = id => work(id, '2026-11-01T09:00:00+08:00');
const ids = items => Array.from(items, item => item.extId);
const response = (list, extra = {}) => ({ code: 0, list, more: false, ...extra });

function fixture(handler = () => response([])) {
  const filename = path.join(__dirname, '../lib/collect.js');
  const localRequire = createRequire(filename);
  const calls = [], writes = [], reconciliations = [], patches = [], logs = [], saved = [];
  const ctx = { close: async () => {}, request: { get: async url => {
    const target = new URL(url);
    assert.equal(target.origin, platform.homeUrl, 'only the fake platform can be requested');
    calls.push(target.pathname + target.search);
    const value = await handler(target);
    const json = Object.hasOwn(value, 'json') ? value.json : value;
    return { status: () => value.httpStatus || 200, headers: () => ({}),
      text: async () => JSON.stringify(json) };
  } } };
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
    static now() { return NOW; }
  }
  const dependencies = {
    './content-interaction': { scrollContentPage: page => page.evaluate(() => {}) },
    './browser': { open: async () => ({ context: ctx, reused: false,
      page: { close: async () => {} } }), checkLogin: async () => ({ state: 'logged_in' }) },
    './platforms': { getPlatform: () => platform },
    './store': {
      listContents: () => saved,
      upsertContents: (accountId, type, items) => {
        assert.equal(accountId, account.id); assert.equal(type, account.platform);
        writes.push(...items); return { added: items.length, updated: 0 };
      },
      reconcileContents: (accountId, type, items, options) => {
        assert.equal(accountId, account.id); assert.equal(type, account.platform);
        reconciliations.push({ items, options });
        return { removed: options.complete ? 2 : 0 };
      },
      updateAccount: (id, patch) => patches.push(patch),
      addLog: (...args) => logs.push(args),
    },
    './collect-policy': { ...localRequire('./collect-policy'),
      policy: { ...localRequire('./collect-policy').policy, pageGapMs: 0 } },
  };
  const sandbox = { module: { exports: {} }, require: id => dependencies[id] || localRequire(id),
    Date: FixedDate, URL, AbortController, setTimeout, clearTimeout, console };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\nmodule.exports.saveItems = saveItems;', sandbox, { filename });
  const collect = sandbox.module.exports;
  return { collect, ctx, calls, writes, reconciliations, patches, logs, saved };
}

function offsetProbe(extra = {}) {
  return { name: 'fixture-offset', pages: 6, pageSize: 2,
    pageUrl: page => platform.homeUrl + '/list?page=' + page,
    parse: json => json.list || [], listOf: json => json.list,
    validate: json => Array.isArray(json.list), totalOf: json => json.total,
    ...extra };
}
function cursorProbe(extra = {}) {
  return offsetProbe({ name: 'fixture-cursor',
    cursorUrl: cursor => platform.homeUrl + '/list?page=' + cursor,
    cursorOf: json => json.cursor, hasMore: json => json.more,
    endOf: json => json.more === false, ...extra });
}
async function refresh(f, probes, options = { refreshScope: 'all' }) {
  f.collect.ADAPTERS.fixture = { probes };
  return f.collect.collectAccount(account, options);
}
function confirmed(f, result, observedIds) {
  assert.equal(result.ok, true);
  assert.equal(f.reconciliations.length, 1, 'successful complete collection is reconciled once');
  const { items, options } = f.reconciliations[0];
  assert.equal(options.complete, true, 'only verified complete listing can authorize deletion');
  assert.deepEqual(ids(items), observedIds);
  assert.equal(Date.parse(options.startedAt), NOW, 'refresh start is frozen before collection');
  assert.equal(result.removed, 2, 'removed count must reach the collect response');
  assert.equal(result.reconciliationComplete, true);
}
function protectedRows(f, result) {
  assert.ok(f.reconciliations.every(call => call.options.complete !== true), 'uncertain listing cannot authorize deletion');
  assert.ok(!result.removed, 'failed or incomplete refresh cannot report deletions');
  if (result.ok) assert.equal(result.reconciliationComplete, false, 'successful collection must disclose that existence checks remain incomplete');
}

async function cursorTests() {
  const full = fixture(url => Number(url.searchParams.get('page')) === 0
    ? response([work('a'), work('b')], { total: 3, more: true, cursor: 1 })
    : response([work('c')], { total: 3 }));
  confirmed(full, await refresh(full, [cursorProbe()]), ['a', 'b', 'c']);

  const empty = fixture(() => response([], { total: 0 }));
  confirmed(empty, await refresh(empty, [cursorProbe()]), []);
  assert.equal(empty.writes.length, 0, 'empty verified listing still reconciles stale local rows');

  const repeated = fixture(() => response([work('a')], { more: true, cursor: 1, total: 7 }));
  protectedRows(repeated, await refresh(repeated, [cursorProbe()]));

  const capped = fixture(url => {
    const page = Number(url.searchParams.get('page'));
    return response([work('page-' + page)], { more: true, cursor: page + 1, total: 8 });
  });
  protectedRows(capped, await refresh(capped, [cursorProbe({ pages: 2 })]));
  assert.equal(capped.calls.length, 2);

  for (const failure of [
    { httpStatus: 500, json: { code: 500, message: 'fixture failure' } },
    { httpStatus: 401, json: { code: -101, message: 'not login' } },
    { httpStatus: 429, json: { message: 'too many requests' } },
  ]) {
    const f = fixture(url => Number(url.searchParams.get('page')) === 0
      ? response([work('a')], { total: 4, more: true, cursor: 1 }) : failure);
    protectedRows(f, await refresh(f, [cursorProbe()]));
  }
  console.log('PASS reconciliation cursor: complete/empty, repeated cursor, page cap, HTTP/auth/risk failures');
}

async function offsetTests() {
  const full = fixture(url => Number(url.searchParams.get('page')) === 0
    ? response([work('a'), work('b')], { total: 3 }) : response([work('c')], { total: 3 }));
  confirmed(full, await refresh(full, [offsetProbe()]), ['a', 'b', 'c']);

  const empty = fixture(() => response([], { total: 0 }));
  confirmed(empty, await refresh(empty, [offsetProbe()]), []);

  const mismatch = fixture(() => response([work('a')], { total: 10 }));
  protectedRows(mismatch, await refresh(mismatch, [offsetProbe()]));

  const repeated = fixture(() => response([work('a'), work('b')], { total: 10 }));
  protectedRows(repeated, await refresh(repeated, [offsetProbe()]));

  const capped = fixture(url => {
    const page = Number(url.searchParams.get('page'));
    return response([work('p' + page + '-a'), work('p' + page + '-b')], { total: 20 });
  });
  protectedRows(capped, await refresh(capped, [offsetProbe({ pages: 2 })]));

  const failedMiddle = fixture(url => {
    const page = Number(url.searchParams.get('page'));
    if (page === 0) return response([work('a'), work('b')], { total: 3 });
    if (page === 1) return { httpStatus: 500, json: { code: 500 } };
    return response([work('c')], { total: 3 });
  });
  protectedRows(failedMiddle, await refresh(failedMiddle, [offsetProbe()]));

  const noShape = fixture(() => response([work('a')], { total: 1 }));
  protectedRows(noShape, await refresh(noShape, [offsetProbe({ listOf: undefined })]));
  const broken = fixture(() => ({ code: 0, renamedList: [] }));
  protectedRows(broken, await refresh(broken, [offsetProbe()]));

  const recent = fixture(() => response([old('old-a'), old('old-b')], { total: 20 }));
  const result = await refresh(recent, [offsetProbe()], {});
  confirmed(recent, result, ['old-a', 'old-b']);
  assert.equal(recent.reconciliations[0].options.window.refreshScope, 'recent');
  assert.equal(recent.reconciliations[0].options.window.from, '2026-11-03');
  assert.equal(recent.calls.length, 1, 'a validated old page completes only the recent window');
  console.log('PASS reconciliation offset: complete/empty totals, mismatch/repeat/cap/failure protection, shape guard and recent boundary');
}

async function mergeTests() {
  const probes = ['video', 'article'].map(kind => offsetProbe({ name: kind, merge: true, pages: 1,
    pageUrl: () => platform.homeUrl + '/' + kind }));
  const all = fixture(url => response([work(url.pathname.slice(1))], { total: 1 }));
  confirmed(all, await refresh(all, probes), ['video', 'article']);

  for (const firstFail of [true, false]) {
    const partial = fixture(url => (url.pathname === '/video') === firstFail
      ? { httpStatus: 500, json: { code: 500 } } : response([work('survivor')], { total: 1 }));
    protectedRows(partial, await refresh(partial, probes));
  }
  const emptyThenFail = fixture(url => url.pathname === '/video'
    ? response([], { total: 0 }) : { httpStatus: 500, json: { code: 500 } });
  protectedRows(emptyThenFail, await refresh(emptyThenFail, probes));
  console.log('PASS reconciliation merged lists: all sources required, including failures before/after a successful or empty source');
}

function pageFixture(payloads, options = {}) {
  const f = fixture();
  const perPage = !Array.isArray(payloads);
  f.pageScrolls = {};
  let handler, index = 0, currentPage = '';
  const emitNext = async () => {
    const queue = perPage ? payloads[currentPage] || [] : payloads;
    if (index >= queue.length) return;
    const value = queue[index++];
    await handler({ url: () => value.responseUrl || platform.homeUrl + '/list',
      status: () => value.httpStatus || 200, headers: () => ({}),
      json: async () => {
        if (value.failJson) throw Error('fixture interrupted response');
        return Object.hasOwn(value, 'json') ? value.json : value;
      } });
  };
  const page = { goto: async url => {
    currentPage = new URL(url).pathname;
    if (perPage) index = 0;
    await emitNext();
  },
    on: (name, fn) => { assert.equal(name, 'response'); handler = fn; }, off: () => {},
    waitForTimeout: async () => {}, evaluate: async () => {
      f.pageScrolls[currentPage] = (f.pageScrolls[currentPage] || 0) + 1;
      await emitNext();
    },
    mouse: { wheel: async () => {} }, close: async () => {} };
  f.ctx.newPage = async () => page;
  f.ctx.on = () => { throw Error('context-wide responses may belong to a different account tab'); };
  f.ctx.off = () => { throw Error('page listener must be removed from its own page'); };
  f.collect.ADAPTERS.fixture = { mode: 'page', pageUrl: platform.homeUrl + '/manage', match: /\/list$/,
    parse: json => json.list || [], listOf: json => json.list,
    validate: json => Array.isArray(json.list), totalOf: json => json.total,
    endOf: json => json.more === false, probes: [], ...options };
  return f;
}

async function pageTests() {
  const full = pageFixture([
    response([work('a')], { total: 2, more: true }), response([work('b')], { total: 2 }),
  ]);
  confirmed(full, await full.collect.collectAccount(account, { refreshScope: 'all' }), ['a', 'b']);

  const empty = pageFixture([response([], { total: 0 })]);
  confirmed(empty, await empty.collect.collectAccount(account, { refreshScope: 'all' }), []);

  // Exhausting idle scrolls has no bearing on whether the list is complete.
  const idle = pageFixture([{ code: 0, list: [work('a')] }]);
  protectedRows(idle, await idle.collect.collectAccount(account, { refreshScope: 'all' }));

  const contradictory = pageFixture([response([work('a')], { total: 10 })]);
  protectedRows(contradictory, await contradictory.collect.collectAccount(account, { refreshScope: 'all' }));

  const repeated = pageFixture([
    response([work('a')], { total: 2, more: true }), response([work('a')], { total: 2 }),
  ]);
  protectedRows(repeated, await repeated.collect.collectAccount(account, { refreshScope: 'all' }));

  for (const failure of [
    { httpStatus: 500, json: { code: 500 } },
    { httpStatus: 401, json: { code: -101, message: 'not login' } },
    { httpStatus: 429, json: { message: 'too many requests' } },
    { failJson: true },
  ]) {
    const failed = pageFixture([response([work('a')], { total: 1 }), failure]);
    protectedRows(failed, await failed.collect.collectAccount(account, { refreshScope: 'all' }));
  }

  const recent = pageFixture([
    response([work('recent')], { total: 10, more: true }), response([old('old')], { total: 10, more: true }),
  ]);
  confirmed(recent, await recent.collect.collectAccount(account), ['recent', 'old']);
  assert.deepEqual(ids(recent.writes), ['recent'], 'old boundary IDs only serve as presence evidence');
  assert.equal(recent.reconciliations[0].options.window.refreshScope, 'recent');

  const missingEntrance = pageFixture([response([work('a')], { total: 1 })], {
    pageUrls: [platform.homeUrl + '/videos', platform.homeUrl + '/articles'],
  });
  protectedRows(missingEntrance, await missingEntrance.collect.collectAccount(account, { refreshScope: 'all' }));
  console.log('PASS reconciliation page sniff: full/empty totals, idle/repeat/mismatched total/error protection, recent boundary and missing entrance');
}

async function pageEntranceIsolationTests() {
  const newsUrl = platform.homeUrl + '/manage/newslist';
  const videoUrl = platform.homeUrl + '/manage/videolist';
  const adapter = {
    pageUrls: [platform.homeUrl + '/articles', platform.homeUrl + '/videos'],
    match: /\/(?:newslist|videolist)$/,
    matchPage: (pageUrl, responseUrl) => /\/videos$/.test(pageUrl)
      ? /\/videolist$/.test(responseUrl || '') : /\/newslist$/.test(responseUrl || ''),
  };
  const article = response([old('article-old')], { total: 1, responseUrl: newsUrl });
  const delayedArticle = response([old('article-delayed')], { total: 1, responseUrl: newsUrl });

  const missingVideo = pageFixture({
    '/articles': [article], '/videos': [delayedArticle],
  }, adapter);
  protectedRows(missingVideo, await missingVideo.collect.collectAccount(account));
  assert.ok(missingVideo.pageScrolls['/videos'] >= 1,
    'a delayed old article response cannot stop scrolling the video entrance');

  const actualVideo = pageFixture({
    '/articles': [article],
    '/videos': [delayedArticle,
      response([work('video-current')], { total: 2, more: true, responseUrl: videoUrl }),
      response([old('video-old')], { total: 2, more: true, responseUrl: videoUrl })],
  }, adapter);
  confirmed(actualVideo, await actualVideo.collect.collectAccount(account),
    ['article-old', 'article-delayed', 'video-current', 'video-old']);
  assert.equal(actualVideo.pageScrolls['/videos'], 2,
    'only a response from the video endpoint can complete its recent window');
  assert.deepEqual(ids(actualVideo.writes), ['video-current']);
  console.log('PASS reconciliation entrance isolation: delayed article response cannot complete or stop the video entrance; actual video evidence is required');
}

function saveTests() {
  const partial = fixture();
  const window = partial.collect.refreshWindow({ refreshScope: 'all' });
  window.startedAt = new Date(NOW).toISOString();
  const result = partial.collect.saveItems(account, 'fixture', [work('a')], [], {
    window, complete: true, partial: true, total: 1,
  });
  protectedRows(partial, result);

  const unobservedShape = fixture();
  protectedRows(unobservedShape, unobservedShape.collect.saveItems(account, 'fixture', [
    work('good'), { extId: 'bad', title: '' },
  ], [], { window, complete: true, total: 2 }));

  const cap = fixture();
  const many = Array.from({ length: 2001 }, (_, index) => work(String(index)));
  protectedRows(cap, cap.collect.saveItems(account, 'fixture', many, [], { window, complete: true, total: many.length }));

  const undated = fixture(() => response([{ extId: 'undated', title: '有条目但平台未回时间' }], { total: 1 }));
  return refresh(undated, [cursorProbe()], {}).then(result => {
    assert.equal(undated.writes.length, 0, 'unconfirmed date must not invent a current publication date');
    const call = undated.reconciliations[0];
    assert.ok(call, 'even an undated observed ID must reach reconciliation');
    assert.deepEqual(ids(call.items), ['undated'], 'presence evidence is retained before display/date filtering');
    assert.equal(result.removed, call.options.complete ? 2 : 0);
    console.log('PASS reconciliation save: partial/parse/cap guard, undated observed IDs retained before filtering');
  });
}

(async () => {
  await cursorTests(); await offsetTests(); await mergeTests(); await pageTests();
  await pageEntranceIsolationTests(); await saveTests();
})()
  .catch(error => { console.error(error); process.exitCode = 1; });
