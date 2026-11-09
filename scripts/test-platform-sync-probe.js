'use strict';
// Isolated Chromium DOM + fixture profile replies. All browser requests are
// fulfilled/blocked locally; no real profile, platform API or account is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { getPlatform, publishRuleFor } = require('../lib/platforms');
const { inspectPage } = require('../lib/platform-sync-probe');
const { buildSyncPlan } = require('../lib/platform-sync-plan');
const NOW = Date.parse('2026-11-06T09:00:00.000Z');
const dcd = { id: 'dcd-source', platform: 'dongchedi', nickname: 'same name', platformProfile: { id: '8000001' } };
const tt = { id: 'tt-target', platform: 'toutiao', nickname: 'same name', platformProfile: { id: '9000001', homeId: 'TTToken_A1' } };
const dy = { id: 'dy-other', platform: 'douyin', platformProfile: { id: '7000001', homeId: 'MS4wLjAB0123456789abcdefgh' } };
const accounts = [dcd, tt, dy];
const row = (label, attrs = 'data-toutiao-user-id="9000001"', control = '<input type="checkbox" checked>') =>
  '<div class="sync-setting" ' + attrs + '><label>' + control + '<span>' + label + '</span></label></div>';
const from = path.resolve(__dirname, '../lib/platform-sync-probe.js');
const moduleRequire = createRequire(from);
function withBrowser(browser) {
  const sandbox = { module: { exports: {} }, URL, Date,
    require(name) { if (name === './browser') return browser; return moduleRequire(name); } };
  vm.runInNewContext(fs.readFileSync(from, 'utf8'), sandbox, { filename: from });
  return sandbox.module.exports;
}

(async () => {
  let browser;
  const fixtures = new Map();
  try {
    assert.ok(EXEC, 'Local Chromium/Edge is required');
    browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
    const context = await browser.newContext();
    let network = 0;
    await context.route('**/*', route => {
      network++;
      const key = new URL(route.request().url()).origin;
      const html = fixtures.get(key);
      return html ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' + html + '<script>window.changes=0;window.clicks=0;document.addEventListener("change",()=>window.changes++);document.addEventListener("click",()=>window.clicks++);</script>' }) : route.abort();
    });
    async function pageFor(account, html, options = {}) {
      const platform = getPlatform(account.platform), entryUrl = publishRuleFor(platform, 'video').url;
      fixtures.set(new URL(entryUrl).origin, html);
      const real = await context.newPage();
      if (!options.blank) await real.goto(options.pageUrl || entryUrl);
      const calls = { requests: [], disposed: 0, pageCloses: 0, navigations: [] };
      const fakeContext = { request: { get: async (url, requestOptions) => {
        calls.requests.push(url); assert.equal(requestOptions.maxRedirects, 0);
        if (options.profileError) throw Error('Fixture API unavailable');
        assert.equal(url, platform.profile.url, 'Only an already configured current-user endpoint may be requested');
        const id = options.currentId ?? account.platformProfile?.id;
        const json = account.platform === 'dongchedi' ? { status: 0, data: { user: { id, screen_name: 'same name' } } }
          : account.platform === 'toutiao' ? { data: { user_id: id, user_name: 'same name', media_id: options.currentHome } }
            : { user: { uid: id, nickname: 'same name', sec_uid: account.platformProfile?.homeId } };
        return { ok: () => true, json: async () => {
          if (options.redirect) await real.goto(options.redirect);
          return json;
        }, dispose: async () => { calls.disposed++; } };
      } } };
      const page = new Proxy(real, { get(target, name) {
        if (name === 'context') return () => fakeContext;
        if (name === 'close') return async () => { calls.pageCloses++; if (options.closeError) throw Error('Fixture tab close failed'); await real.close(); };
        if (name === 'goto') return async (url, opts) => { calls.navigations.push(url); if (options.navigationError) throw Error('Fixture navigation failed'); return real.goto(url, opts); };
        if (name === 'waitForLoadState') return async () => {};
        if (name === 'evaluate' && options.domError) return async () => { throw Error('Fixture DOM unavailable'); };
        const value = target[name]; return typeof value === 'function' ? value.bind(target) : value;
      } });
      return { real, page, calls, entryUrl };
    }
    async function inspect(account, html, options = {}, selected = accounts) {
      const fixture = await pageFor(account, html, options);
      try {
        const before = await fixture.real.locator('body').innerHTML();
        const result = await inspectPage(fixture.page, { account, accounts: selected, contentType: options.contentType || 'video', entryUrl: options.entryUrl || fixture.entryUrl, now: NOW });
        assert.equal(await fixture.real.locator('body').innerHTML(), before, 'Probe cannot edit labels, values, switches or page content');
        assert.equal(await fixture.real.evaluate(() => window.changes + window.clicks), 0, 'No click/change side effects are allowed');
        return { result, calls: fixture.calls };
      } finally { await fixture.real.close(); }
    }
    const native = await inspect(dcd, row('同步发布到今日头条'));
    assert.equal(native.result.status, 'verified'); assert.equal(native.result.relations.length, 1);
    const relation = native.result.relations[0];
    assert.equal(relation.sourceAccountId, dcd.id); assert.equal(relation.targetAccountId, tt.id);
    assert.equal(relation.enabled, true); assert.equal(relation.sourceIdentity.namespace, 'dongchedi.user_id');
    assert.equal(relation.targetIdentity.namespace, 'toutiao.user_id');
    assert.equal(relation.entryUrl, publishRuleFor('dongchedi', 'video').url);
    assert.deepEqual(relation.contentTypes, ['video']); assert.equal(relation.checkedAt, new Date(NOW).toISOString());
    assert.equal('expiresAt' in relation, false, '默认证据永久有效，probe 不再写 expiresAt');
    assert.equal(native.calls.disposed, 1);
    const disabled = await inspect(dcd, row('同步发布到今日头条', undefined, '<input type="checkbox">'));
    assert.equal(disabled.result.relations[0].enabled, false, 'An unchecked switch is evidence of off, never auto delivery');
    const reverseHtml = row('同步发布到懂车帝', '', '<button role="switch" aria-checked="true" aria-label="同步发布到懂车帝"></button>')
      .replace('</label>', '<a href="https://www.dongchedi.com/user/8000001">target</a></label>');
    const reverse = await inspect(tt, reverseHtml);
    assert.equal(reverse.result.relations[0].sourceAccountId, tt.id); assert.equal(reverse.result.relations[0].targetAccountId, dcd.id);
    assert.equal(reverse.result.relations[0].targetIdentity.namespace, 'dongchedi.user_id');
    const plan = buildSyncPlan({ accounts, requestedAccountIds: [dcd.id, tt.id], contentType: 'video',
      relations: [relation, reverse.result.relations[0]], now: NOW });
    assert.equal(plan.directAccountIds.length, 1, 'A real two-way relation must not suppress every source');
    console.log('PASS sync probe: exact DCD→Toutiao and independent reverse video evidence; off states, freshness, identity namespaces and cycle planning.');

    const noId = { ...tt, platformProfile: { name: 'cached nickname only' } };
    const bootstrapped = await inspect(noId, reverseHtml, { currentId: '9000001' });
    assert.equal(bootstrapped.result.status, 'verified');
    assert.deepEqual(bootstrapped.result.currentProfile, { id: '9000001' }, 'A verified current-user endpoint may initialize a missing public identifier');
    assert.equal(bootstrapped.result.relations[0].sourceIdentity.value, '9000001');
    assert.deepEqual(noId.platformProfile, { name: 'cached nickname only' }, 'Probe never mutates or merges the account');
    const onlyHome = { ...tt, platformProfile: { homeId: 'TTToken_A1' } };
    const partial = await inspect(onlyHome, reverseHtml, { currentId: '9000001' });
    assert.deepEqual(partial.result.currentProfile, { id: '9000001' }, 'A cached homeId is not returned as if freshly verified');
    const sameHome = await inspect(onlyHome, reverseHtml, { currentId: '9000001', currentHome: 'TTToken_A1' });
    assert.deepEqual(sameHome.result.currentProfile, { id: '9000001', homeId: 'TTToken_A1' });
    assert.equal(sameHome.result.relations[0].sourceIdentity.namespace, 'toutiao.user_token', 'Prefer a matched cached identifier when it is also present in current profile evidence');
    const numericMedia = await inspect(noId, reverseHtml, { currentId: '9000001', currentHome: '1234567890' });
    assert.deepEqual(numericMedia.result.currentProfile, { id: '9000001' }, 'Numeric media_id cannot become a public user-token identity');
    const noControl = await inspect(noId, '<div>Publishing editor without a readable sync option</div>', { currentId: '9000001' });
    assert.equal(noControl.result.status, 'unknown'); assert.deepEqual(noControl.result.currentProfile, { id: '9000001' }, 'Verified profile enrichment is independent of whether a sync row is available');
    for (const [account, options] of [
      [onlyHome, { currentId: '9000001', currentHome: 'DifferentToken_A2' }],
      [{ ...tt, platformProfile: { id: '9000001', user_id: '9000002' } }, { currentId: '9000001' }],
      [noId, { currentId: Number.MAX_SAFE_INTEGER + 1 }],
      [noId, { profileError: true }],
      [noId, {}],
    ]) {
      const unconfirmed = await inspect(account, reverseHtml, options);
      assert.equal(unconfirmed.result.status, 'unknown'); assert.equal(unconfirmed.result.relations.length, 0);
      assert.equal(unconfirmed.result.currentProfile, undefined, 'Mismatched, conflicting, unsafe or missing identity must never be offered for persistence');
    }
    console.log('PASS sync identity enrichment: missing ids may be initialized from current-user evidence only; cached home ids are not re-certified, numeric media ids and conflicts are rejected.');

    const staticRow = '<div class="sync-setting" data-toutiao-user-id="9000001">本次内容将自动同步至今日头条</div>';
    const staticSync = await inspect(dcd, staticRow);
    assert.equal(staticSync.result.relations[0].evidence.kind, 'native-syndication');
    assert.equal(staticSync.result.relations[0].enabled, true);
    const unknownStatic = await inspect(dcd, '<div class="sync-setting">本次内容将自动同步至今日头条</div>');
    assert.equal(unknownStatic.result.relations.length, 0); assert.equal(unknownStatic.result.observations[0].enabled, true);
    for (const html of ['<main>内容会自动同步至今日头条</main>', '<div class="sync-setting">开启后将自动同步至今日头条</div>', '<div class="sync-setting">本次内容不会自动同步至今日头条</div>', '<div class="sync-setting">若开启将自动同步至今日头条</div>', row('同步头像和昵称到今日头条'), row('同步粉丝数量到今日头条'), row('已绑定今日头条账号')]) {
      const { result } = await inspect(dcd, html);
      assert.equal(result.relations.length, 0); assert.equal(result.observations.length, 0, html);
    }
    console.log('PASS sync scope: current native-syndication setting is supported; tutorials, conditional instructions, binding/avatar/fan sync are not publishing evidence.');

    for (const [html, options, local] of [
      [row('同步发布到今日头条', ''), {}, accounts],
      [row('同步发布到今日头条', 'data-user-id="9000001"'), {}, accounts],
      [row('同步发布到今日头条', 'data-sync-target-namespace="toutiao.media_id" data-sync-target-id="9000001"'), {}, accounts],
      [row('同步发布到今日头条', 'data-toutiao-user-id="8000001"'), {}, accounts],
      [row('同步发布到今日头条'), { currentId: '8000002' }, accounts],
      [row('同步发布到今日头条'), {}, [...accounts, { ...tt, id: 'duplicate-uid' }]],
      [row('同步发布到今日头条').replace('</label>', '<a data-toutiao-user-id="9000002">other target</a></label>'), {}, accounts],
      [row('同步发布到今日头条', undefined, '<input type="checkbox" checked disabled>'), {}, accounts],
      [row('同步发布到今日头条', undefined, '<button role="switch" aria-checked="mixed"></button>'), {}, accounts],
      [row('不同步到今日头条'), {}, accounts],
    ]) {
      const { result } = await inspect(dcd, html, options, local);
      assert.equal(result.relations.length, 0, JSON.stringify(result));
      assert.ok(result.observations.length, 'An actual unverified content switch must remain an explicit observation');
    }
    const sameName = await inspect(dcd, row('同步发布到今日头条'), {}, [...accounts, { ...tt, id: 'same-name-other-id', platformProfile: { id: '9000002' } }]);
    assert.equal(sameName.result.relations[0].targetAccountId, tt.id, 'Same nickname cannot override an exact account id');
    const failed = await inspect(dy, row('同步发布到今日头条'), { profileError: true });
    assert.equal(failed.result.relations.length, 0); assert.equal(failed.result.observations[0].reason, 'source_identity_unconfirmed');
    assert.equal((await inspect(dcd, row('同步发布到今日头条'), { contentType: 'article' })).result.status, 'unsupported');
    assert.equal((await inspect(dcd, row('同步发布到今日头条'), { domError: true })).result.status, 'unknown');
    assert.equal((await inspect(dcd, row('同步发布到今日头条'), { entryUrl: 'https://mp.dcdapp.com/profile_v2/publish/article' })).result.status, 'unknown');
    for (const pageUrl of ['https://mp.dcdapp.com/', 'https://mp.dcdapp.com/profile_v2/publish/article',
      'https://mp.dcdapp.com/profile_v2/publish/video#other-editor', 'https://mp.dcdapp.com/profile_v2/publish/video?type=article']) {
      const wrongRoute = await inspect(dcd, row('同步发布到今日头条'), { pageUrl });
      assert.equal(wrongRoute.result.status, 'unknown'); assert.equal(wrongRoute.result.relations.length, 0);
      assert.equal(wrongRoute.calls.requests.length, 0, 'A different route must not even request current identity');
    }
    const redirected = await inspect(dcd, row('同步发布到今日头条'), { redirect: 'https://mp.dcdapp.com/profile_v2/publish/article' });
    assert.equal(redirected.result.status, 'unknown'); assert.equal(redirected.result.relations.length, 0);
    assert.equal(redirected.result.currentProfile, undefined, 'A redirected page cannot supply an identity update');
    assert.equal((await inspect(dcd, row('同步发布到今日头条'), { pageUrl: 'https://mp.dcdapp.com/profile_v2/publish/video?token=redacted&utm_source=fixture' })).result.status, 'verified');
    console.log('PASS sync safety: missing/ambiguous/generic ids, same names, mismatched login, disabled/unknown controls, errors and unsupported article entry never auto-cover a target.');

    for (const options of [{ reused: true }, { reused: false }, { reused: false, otherPage: true },
      { reused: false, closeError: true }, { reused: true, domError: true }, { reused: true, navigationError: true }]) {
      const owned = await pageFor(dcd, row('同步发布到今日头条'), { blank: true, ...options });
      let contextCloses = 0, oldPageCloses = 0;
      const old = { url: () => 'https://mp.dcdapp.com/profile_v2/publish/video?draft=keep', close: () => { oldPageCloses++; throw Error('Old page may not close'); } };
      const opening = { reused: options.reused, page: owned.page, context: {
        pages: () => [...(options.reused || options.otherPage ? [old] : []), ...(owned.real.isClosed() ? [] : [owned.page])],
        close: async () => { contextCloses++; },
      } };
      const probe = withBrowser({ open: async (_, config) => {
        assert.equal(config.headless, true); assert.equal(config.newPage, true); assert.equal(config.navigateIfReused, false);
        return opening;
      }, close() { throw Error('Never close by account id'); } });
      try {
        const result = await probe.queryAccount(dcd, accounts, { contentType: 'video' });
        assert.equal(result.status, options.domError || options.navigationError ? 'unknown' : 'verified');
        assert.equal(owned.calls.pageCloses, 1); assert.equal(oldPageCloses, 0);
        assert.equal(contextCloses, !options.reused && !options.otherPage ? 1 : 0, 'Only the new context with no other pages can close, using its reference');
        assert.equal(owned.calls.navigations.length, 1, 'Only the newly owned blank page is navigated');
      } finally { if (!owned.real.isClosed()) await owned.real.close(); }
    }
    let opens = 0;
    const unsupported = withBrowser({ open: async () => { opens++; throw Error('Fixture browser cannot open a real page'); } });
    assert.equal((await unsupported.queryAccount({ id: 'manual', platform: 'xiaohongshu' }, accounts)).status, 'unknown',
      '小红书恢复自动发布后按普通平台查询，页面打不开时如实回 unknown');
    assert.equal(opens, 1, '小红书同步查询应当走发布页，不再被人工发布策略拦在开页之前');
    assert.equal((await unsupported.queryAccount(dcd, accounts, { contentType: 'article' })).status, 'unsupported',
      '没有文章发布入口的平台仍然 unsupported');
    assert.equal(opens, 1, 'unsupported 的平台一条页面都不许开');
    assert.ok(network > 0, 'The tests exercised an actual DOM in isolated Chromium');
    console.log('PASS sync lifecycle: only owned tabs close on success/error; reused editors/context stay open; empty new context closes by reference even on tab-close failure; unsupported content types never open a page.');
  } finally { if (browser) await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
