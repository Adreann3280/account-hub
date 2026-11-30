'use strict';
// Memory-only regression: no live database, browser profiles or platform traffic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const home = 'https://channels.weixin.qq.com/platform';
const editorUrl = 'https://channels.weixin.qq.com/platform/post/create?draft=unsaved';
const shortUrl = 'https://weixin.qq.com/s/fixture';
const account = { id: 'fixture-account', platform: 'channels' };
const platform = { id: 'channels', homeUrl: home };
const post = { extId: 'fixture-post', nonceId: 'fixture-nonce', title: 'Fixture video', publishedAt: new Date().toISOString() };

function load(file, dependencies) {
  const sandbox = { module: { exports: {} }, console, URL, AbortController, setTimeout, clearTimeout,
    require(id) {
      if (!(id in dependencies)) throw Error('Unexpected dependency: ' + id);
      return dependencies[id];
    } };
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}

function browserFixture(options = {}) {
  let sessionExists = options.reused !== false;
  const state = { opened: [], created: [], navigated: [], pageCloses: 0, contextCloses: 0, posts: 0, evaluations: 0 };
  const pages = [];
  function newPage(manual = false) {
    const page = { manual, url: manual ? editorUrl : 'about:blank', closed: false,
      async goto(url) { page.url = url; state.navigated.push(page); },
      async evaluate() {
        assert.equal(page.manual, false, 'page.fetch must never run in a human editor');
        assert.match(page.url, /^https:\/\/channels\.weixin\.qq\.com\//, 'fallback page must be same origin');
        state.evaluations++;
        if (options.fetchError) throw Error('Fixture page fetch failed');
        return { status: 200, text: JSON.stringify({ data: { shortUrl } }) };
      },
      async close() {
        assert.equal(page.manual, false, 'human editor must stay open');
        if (options.closeError) throw Error('Fixture page close failed');
        page.closed = true; state.pageCloses++;
        pages.splice(pages.indexOf(page), 1);
      } };
    pages.push(page);
    if (!manual) state.created.push(page);
    return page;
  }
  const manual = sessionExists ? newPage(true) : null;
  const context = { pages: () => pages.slice(),
    async close() { assert.equal(pages.length, 0, 'only an empty owned context may close'); state.contextCloses++; },
    request: { async post(url) {
      state.posts++;
      if (options.onRequest) options.onRequest({ newPage, state });
      if (url.endsWith('/post_list')) return { status: () => 200, json: async () => ({ data: { list: options.missingPost ? [] : [{ objectId: post.extId, nonceId: post.nonceId }] } }) };
      if (options.requestError) throw Error('Fixture API unavailable');
      const body = options.fallback ? { errCode: 300333 } : { data: { shortUrl } };
      return { status: () => 200, text: async () => JSON.stringify(body) };
    } } };
  const browser = {
    async open(acc, opts) {
      assert.equal(acc.id, account.id);
      state.opened.push(opts);
      const reused = sessionExists; sessionExists = true;
      // Match the production browser's reuse semantics: the old bug selected
      // and navigated the last user page when newPage was absent.
      const page = opts.newPage || !pages.length ? newPage() : pages[pages.length - 1];
      if (opts.url && (!reused || opts.navigateIfReused !== false)) await page.goto(opts.url);
      return { reused, page, context };
    },
    async close() { throw Error('Closing by account ID could terminate a replacement session'); } };
  function assertPreserved() {
    if (manual) { assert.equal(manual.url, editorUrl); assert.equal(manual.closed, false); }
    assert.equal(state.navigated.some(page => page.manual), false);
    for (const opts of state.opened) { assert.equal(opts.newPage, true); assert.equal(opts.navigateIfReused, false); }
  }
  return { browser, state, context, manual, assertPreserved };
}

function fixture(options = {}) {
  const browser = browserFixture(options);
  const files = new Map();
  const item = { accountId: account.id, platform: account.platform, status: 'success',
    shareLink: { status: 'pending', attempts: 0, nextAttemptAt: 0, submittedAt: post.publishedAt,
      expectedTexts: [post.title], knownExtIds: [] } };
  const job = { id: 'fixture-job', status: 'finished', items: [item] };
  const store = { DATA_DIR: 'fixture-data', getAccount: () => account, load: () => ({ jobs: [job] }),
    updateJobItem: (id, accId, patch) => Object.assign(item, patch), upsertContents() {}, addLog() {}, flush() {} };
  const platformModule = { getPlatform: () => platform };
  const share = load('lib/share.js', { './store': store, './browser': browser.browser, './platforms': platformModule,
    './collect-policy': require('../lib/collect-policy'), './platform-risk': require('../lib/platform-risk'), './account-lease': require('../lib/account-lease') });
  const reconcile = {
    matchContent(items, state, claimed = new Set()) {
      const matches = items.filter(item => !claimed.has(item.extId) && state.expectedTexts.includes(item.title));
      return matches.length === 1 ? matches[0] : null;
    },
    stateOfItem(job, item, state) { return { ...state, queryKey: job.id, contentType: 'video' }; },
    classifyContent() { return { platformStatus: 'submitted' }; },
  };
  const query = load('lib/work-query.js', {
    './platforms': platformModule, './work-record': require('../lib/work-record'),
    './collect-policy': require('../lib/collect-policy'), './platform-risk': require('../lib/platform-risk'),
    './account-lease': require('../lib/account-lease'), './browser': browser.browser, './job-reconcile': reconcile,
    './collect': { ADAPTERS: { channels: { probes: [{}] } },
      probeAll: async () => ({ ok: true, items: options.noMatch ? [] : [{ ...post, ...(options.noNonce ? { nonceId: '' } : {}) }] }) },
  });
  reconcile.lookupPublished = query.lookup;
  const auto = load('lib/auto-share.js', {
    fs: { existsSync: file => files.has(file), readFileSync: file => files.get(file), mkdirSync() {},
      writeFileSync: (file, data) => files.set(file, data), renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); } },
    path, './store': store, './platforms': platformModule, './account-name': { accountDisplayName: () => 'Fixture account' },
    './platform-risk': require('../lib/platform-risk'),
    './account-lease': require('../lib/account-lease'), './job-reconcile': reconcile,
    './browser': browser.browser, './share': share, './auto-confirm': { isBusy: () => false },
    './collect': { ADAPTERS: { channels: { probes: [{}] } },
      probe: async () => ({ ok: true, items: options.noMatch ? [] : [{ ...post, ...(options.noNonce ? { nonceId: '' } : {}) }] }) } });
  return { ...browser, share, auto, item };
}

(async () => {
  for (const fallback of [false, true]) {
    const f = fixture({ fallback });
    await f.auto.tick();
    assert.equal(f.item.shareLink.status, 'saved');
    assert.equal(f.item.shareUrl, shortUrl);
    assert.equal(f.state.created.length, 2, 'auto lookup and channel short-link lookup each own their tab');
    assert.equal(f.state.pageCloses, 2);
    assert.equal(f.state.contextCloses, 0, 'existing human browser remains open');
    assert.equal(f.state.evaluations, fallback ? 1 : 0);
    f.assertPreserved();
  }
  console.log('PASS: automatic channel lookup and page.fetch fallback preserve the human editor; only owned tabs close');

  for (const options of [{ noMatch: true }, { noNonce: true, missingPost: true }, { fallback: true, fetchError: true }]) {
    const f = fixture(options);
    await f.auto.tick();
    assert.equal(f.item.shareLink.status, 'retrying', 'lookup errors retain the retry workflow');
    assert.equal(f.item.status, 'success', 'lookup errors never resubmit published content');
    assert.equal(f.state.pageCloses, f.state.created.length, 'failed lookups also release their own tabs');
    assert.equal(f.state.contextCloses, 0);
    f.assertPreserved();
  }
  console.log('PASS: unmatched content, missing nonce and failed fallback all clean up without touching user tabs');

  for (const fallback of [false, true]) {
    const f = fixture({ fallback });
    const result = await f.share.getShareLink(account, { objectId: post.extId });
    assert.equal(result.ok, true);
    assert.equal(result.objectNonce, post.nonceId);
    assert.equal(f.state.pageCloses, 1);
    assert.equal(f.state.contextCloses, 0);
    f.assertPreserved();
  }
  console.log('PASS: direct short-link requests and nonce lookup preserve the retained editor too');

  for (const nested of [false, true]) {
    const empty = fixture({ reused: false });
    if (nested) await empty.auto.tick();
    else assert.equal((await empty.share.getShareLink(account, { objectId: post.extId, objectNonce: post.nonceId })).ok, true);
    assert.equal(empty.state.contextCloses, 1, 'new, empty headless contexts are reclaimed');
    empty.assertPreserved();
  }
  const active = fixture({ reused: false, onRequest: ({ newPage, state }) => {
    if (!state.addedPage) { state.addedPage = newPage(true); }
  } });
  await active.auto.tick();
  assert.equal(active.state.contextCloses, 1, 'the empty list-query context closes before short-link lookup, while new activity remains open');
  assert.equal(active.state.addedPage.closed, false);
  assert.equal(active.state.addedPage.url, editorUrl);
  active.assertPreserved();
  const closeFailure = fixture({ reused: false, closeError: true });
  assert.equal((await closeFailure.share.getShareLink(account, { objectId: post.extId, objectNonce: post.nonceId })).ok, true);
  assert.equal(closeFailure.state.contextCloses, 0, 'a page that failed to close must not cause the context to close');
  console.log('PASS: captured contexts are reclaimed only when new and empty; concurrent activity and cleanup failure preserve sessions');
})().catch(error => { console.error(error); process.exitCode = 1; });
