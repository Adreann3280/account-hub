'use strict';
// Disposable browser + static-only server; every API is intercepted. No live accounts.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const express = require('express');
const { chromium } = require('playwright-core');
const { policy } = require('../lib/collect-policy');
const { PLATFORMS } = require('../lib/platforms');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const app = express(); app.use(express.static(path.join(__dirname, '../public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, acceptDownloads: true });
    const errors = [], downloads = [], started = [], active = new Set(), gates = new Map();
    page.on('pageerror', e => errors.push(e.message)); page.on('download', d => downloads.push(d));
    const accounts = ['toutiao', 'toutiao', 'toutiao', 'bilibili', 'douyin', 'kuaishou'].map((platform, i) => ({
      id: 'fixture-' + i, platform, nickname: '测试账号' + i, summary: {}, loginState: 'logged_in',
    }));
    let mode = 'gated', peak = 0, refreshed = false;
    await page.addInitScript(() => {
      const original = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => original(fn, window.__shortRefreshTimeout && ms === 135000 ? 200 : ms, ...args);
    });
    const fulfill = (route, value) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url()), pathname = url.pathname;
      if (pathname === '/api/meta') return fulfill(route, { ok: true, platforms: PLATFORMS, collectPolicy: policy, adapters: [{ platform: 'douyin', version: 2 }] });
      if (pathname === '/api/accounts') return fulfill(route, { ok: true, accounts });
      if (pathname === '/api/analytics') return fulfill(route, { ok: true, totals: {}, series: [], platforms: [], top: [] });
      if (pathname === '/api/contents') {
        const contents = accounts.map((a, i) => ({ id: 'row-' + i, extId: String(i), accountId: a.id, accountName: a.nickname,
          platform: a.platform, title: (refreshed ? '新作品' : '旧作品') + i, source: 'live', publishedAt: new Date().toISOString(), stats: { views: refreshed ? 99 : 1 } }));
        return fulfill(route, { ok: true, total: contents.length, contents });
      }
      if (pathname.endsWith('/collect')) {
        const a = accounts.find(a => pathname.includes('/' + a.id + '/'));
        assert.ok(a, 'only fixtures may be collected');
        if (mode !== 'hang') assert.ok(!active.has(a.platform), 'frontend must not overlap same-platform accounts');
        started.push(a.id); active.add(a.platform); peak = Math.max(peak, active.size);
        try {
          if (mode === 'gated' || (mode === 'hang' && a.id === 'fixture-1')) await new Promise(resolve => gates.set(a.id, resolve));
          active.delete(a.platform); // Response is now available to the browser.
          if (mode === 'risk' && a.id === 'fixture-0') return await fulfill(route, { ok: false, riskLimited: true, reason: '平台要求安全验证，冷却中' });
          if (mode === 'login' && a.id === 'fixture-1') return await fulfill(route, { ok: false, needLogin: true, reason: '账号需重新登录' });
          refreshed = true;
          return await fulfill(route, { ok: true, added: 1 });
        } catch (e) { if (mode !== 'hang') throw e; }
        finally { active.delete(a.platform); }
      }
      return fulfill(route, { ok: true, jobs: [], logs: [], items: [], accounts: [], contents: [] });
    });
    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'networkidle' });
    await page.click('[data-view="content"]'); await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 6);
    await page.check('[data-content-select="row-1"]'); await page.click('#btnContentExportSelected');
    await page.click('#csvExportConfirm');
    while (started.length < 3) await sleep(10);
    assert.deepEqual(started, ['fixture-0', 'fixture-3', 'fixture-4']); assert.equal(peak, 3);
    await page.waitForFunction(() => document.querySelector('#csvExportStatus').textContent.includes('处理中 3'));
    assert.match(await page.locator('#csvExportStatus').innerText(), /测试账号0.*测试账号3.*测试账号4/);
    gates.get('fixture-3')();
    while (!started.includes('fixture-5')) await sleep(10);
    assert.ok(!started.includes('fixture-1'), 'same platform waits while unrelated platforms refill');
    gates.get('fixture-0')(); gates.get('fixture-4')(); gates.get('fixture-5')();
    while (!started.includes('fixture-1')) await sleep(10); gates.get('fixture-1')();
    while (!started.includes('fixture-2')) await sleep(10); gates.get('fixture-2')();
    await page.waitForFunction(() => !S.contentRefreshing && document.querySelector('#csvExportMask').classList.contains('hidden'));
    while (!downloads.length) await sleep(10);
    const csv = fs.readFileSync(await downloads[0].path(), 'utf8');
    assert.match(csv, /新作品1/); assert.ok(!csv.includes('新作品0')); assert.equal(started.length, 6);
    assert.equal(await page.locator('[data-content-select="row-1"]').isChecked(), true);

    // The second account never responds. Other platforms finish, the request is aborted,
    // controls recover, and stale data is not exported.
    mode = 'hang'; started.length = 0;
    await page.evaluate(() => { window.__shortRefreshTimeout = true; });
    await page.click('#btnContentExport'); await page.click('#csvExportConfirm');
    await page.waitForFunction(() => !S.contentRefreshing && !document.querySelector('#csvExportConfirm').disabled);
    assert.match(await page.locator('#csvExportStatus').innerText(), /刷新未全部成功.*测试账号1.*超时/);
    assert.ok(started.includes('fixture-5')); assert.equal(downloads.length, 1);
    assert.equal(await page.locator('#csvExportCancel').isDisabled(), false);
    gates.get('fixture-1')(); await sleep(50); await page.click('#csvExportCancel');
    await page.evaluate(() => { window.__shortRefreshTimeout = false; });

    mode = 'risk'; started.length = 0;
    await page.click('#btnContentExport'); await page.click('#csvExportConfirm');
    await page.waitForFunction(() => !S.contentRefreshing && !document.querySelector('#csvExportConfirm').disabled);
    assert.ok(!started.includes('fixture-1') && !started.includes('fixture-2'), 'risk response skips remaining same-platform accounts');
    assert.match(await page.locator('#csvExportStatus').innerText(), /安全验证/); assert.equal(downloads.length, 1);
    const out = process.env.AH_TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ah-refresh-test-'));
    fs.mkdirSync(out, { recursive: true }); await page.screenshot({ path: path.join(out, 'content-refresh-risk.png') });
    await page.click('#csvExportCancel');

    mode = 'login';
    await page.click('#btnContentExport'); await page.click('#csvExportConfirm');
    await page.waitForFunction(() => !S.contentRefreshing && !document.querySelector('#csvExportConfirm').disabled);
    assert.match(await page.locator('#csvExportStatus').innerText(), /需登录 1 个/); assert.equal(downloads.length, 1);
    await page.uncheck('#csvRefreshFirst'); await page.click('#csvExportConfirm');
    await page.waitForFunction(() => document.querySelector('#csvExportMask').classList.contains('hidden'));
    assert.deepEqual(errors, []);
    console.log('PASS UI: 3 parallel platforms, same-platform serialization, incremental refill, live progress in export dialog, selected IDs preserved, second-account hang times out without stale download, captcha skips platform, login errors counted, optional cached export. All APIs mocked.');
    console.log('Screenshot: ' + path.join(out, 'content-refresh-risk.png'));
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(e => { console.error(e); process.exitCode = 1; });
