'use strict';
// Disposable static-only server and fully intercepted APIs. Never opens live accounts.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');

(async () => {
  const app = express();
  app.use(express.static(path.join(__dirname, '../public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1560, height: 1000 }, acceptDownloads: true });
    const output = process.env.AH_TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ah-screenshot-ui-'));
    fs.mkdirSync(output, { recursive: true });
    const errors = [], captures = [], exports = [], downloads = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('download', download => downloads.push(download));
    const fixturePage = await browser.newPage({ viewport: { width: 720, height: 200 } });
    await fixturePage.setContent('<main style="font:18px sans-serif;background:#f1f5fb;padding:24px;width:650px"><b>测试作品 · 后台数据（模拟）</b><hr><div>播放 100　　点赞 20　　评论 3　　分享 5</div></main>');
    const png = await fixturePage.locator('main').screenshot();
    await fixturePage.close();
    const accounts = [{ id: 'fixture-account', platform: 'toutiao', nickname: '测试账号', summary: {} }];
    const shot = { url: '/content-screenshots/fixture-new.png', capturedAt: '2026-11-05T10:30:00Z', kind: 'list-row', backendUrl: 'https://mp.toutiao.com/profile_v4/graphic/articles' };
    const rows = [0, 1, 2].map(i => ({ id: 'fixture-' + i, extId: String(100 + i), accountId: accounts[0].id,
      accountName: accounts[0].nickname, platform: accounts[0].platform, title: '测试作品' + i, source: 'live', stats: { views: i + 10 } }));
    rows[1].dataScreenshot = { ...shot, url: '/content-screenshots/fixture-old.png', capturedAt: '2026-11-04T10:00:00Z' };
    const fulfill = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await page.route('**/content-screenshots/*.png', route => route.fulfill({ contentType: 'image/png', body: png }));
    let captureHook;
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/meta') return fulfill(route, { ok: true, platforms: PLATFORMS, contentScreenshots: { enabled: true, maxRows: 500, exportFormat: 'xlsx' } });
      if (url.pathname === '/api/accounts') return fulfill(route, { ok: true, accounts });
      if (url.pathname === '/api/analytics') return fulfill(route, { ok: true, totals: {}, series: [], platforms: [], top: [] });
      if (url.pathname === '/api/contents') return fulfill(route, { ok: true, contents: rows, total: rows.length });
      if (/\/screenshot$/.test(url.pathname)) {
        const id = url.pathname.split('/').at(-2);
        assert.ok(rows.some(row => row.id === id), 'screenshots must target fixture works');
        captures.push(id);
        if (captureHook) await captureHook(id);
        if (id === 'fixture-1') return fulfill(route, { ok: false, error: '请重新登录后台' }, 400);
        return fulfill(route, { ok: true, screenshot: { ...shot, url: '/content-screenshots/' + id + '.png' } });
      }
      if (url.pathname === '/api/contents/export-xlsx') {
        exports.push(route.request().postDataJSON());
        return route.fulfill({ contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: Buffer.from('fixture-xlsx') });
      }
      assert.ok(!/\/collect$/.test(url.pathname), 'this test must never refresh accounts');
      return fulfill(route, { ok: true, jobs: [], logs: [], items: [], accounts: [], contents: [] });
    });
    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'networkidle' });
    await page.click('[data-view="content"]');
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 3);
    assert.equal(await page.locator('[data-content-screenshot="fixture-1"] img').count(), 1);

    // CSV remains the default and never requests screenshots.
    await page.check('[data-content-select="fixture-0"]');
    await page.click('#btnContentExportSelected');
    assert.equal(await page.locator('#csvCaptureScreenshots').isChecked(), false);
    await page.uncheck('#csvRefreshFirst');
    let downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm');
    assert.ok((await downloading).suggestedFilename().endsWith('.csv'));
    assert.deepEqual(captures, []); assert.deepEqual(exports, []);

    // Selected snapshot, partial failure, correct per-work result and no stale image.
    await page.check('[data-content-select="fixture-1"]');
    await page.click('#btnContentExportSelected');
    await page.uncheck('#csvRefreshFirst');
    await page.check('#csvCaptureScreenshots');
    assert.match(await page.locator('#csvExportConfirm').innerText(), /Excel.*截图/);
    await page.screenshot({ path: path.join(output, 'content-screenshot-options.png') });
    captureHook = async id => {
      if (id !== 'fixture-0') return;
      assert.equal(await page.locator('#csvExportClose').isDisabled(), true);
      assert.equal(await page.locator('#csvCaptureScreenshots').isDisabled(), true);
      // Changing table selection while exporting cannot change the captured scope.
      await page.evaluate(() => { S.contentSelected = new Set(['fixture-2']); $$('[data-content-select]').forEach(el => { el.checked = S.contentSelected.has(el.dataset.contentSelect); }); updateContentSelection(); });
    };
    downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm');
    assert.ok((await downloading).suggestedFilename().endsWith('.xlsx'));
    assert.deepEqual(captures, ['fixture-0', 'fixture-1']);
    assert.deepEqual(exports[0].ids, ['fixture-0', 'fixture-1']);
    assert.deepEqual(exports[0].screenshotResults, { 'fixture-0': { ok: true }, 'fixture-1': { ok: false, error: '请重新登录后台' } });
    assert.equal(await page.locator('[data-content-screenshot="fixture-0"] img').getAttribute('src'), '/content-screenshots/fixture-0.png');
    assert.equal(await page.locator('[data-content-screenshot="fixture-1"] img').count(), 0);
    assert.match(await page.locator('[data-content-screenshot="fixture-1"]').innerText(), /请重新登录后台/);
    assert.match(await page.locator('#toasts').innerText(), /截图 1 条.*1 条未完成/);

    // All-table scope explicitly includes every row, even if some work is selected.
    captureHook = null;
    await page.click('#btnContentExport');
    assert.equal(await page.locator('#csvCaptureScreenshots').isChecked(), false);
    await page.uncheck('#csvRefreshFirst');
    await page.check('#csvCaptureScreenshots');
    await page.check('input[name="csvExportScope"][value="all"]');
    downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm'); await downloading;
    assert.deepEqual(exports[1].ids, ['fixture-0', 'fixture-1', 'fixture-2']);
    assert.deepEqual(captures.slice(2), ['fixture-0', 'fixture-1', 'fixture-2']);
    await page.screenshot({ path: path.join(output, 'content-screenshots.png') });

    // A changed query stops remaining work and prevents exporting the old scope.
    await page.click('#btnContentExport');
    await page.uncheck('#csvRefreshFirst'); await page.check('#csvCaptureScreenshots');
    await page.check('input[name="csvExportScope"][value="all"]');
    const beforeCapture = captures.length, beforeExports = exports.length;
    captureHook = async () => page.evaluate(() => { document.querySelector('#contentSearch').value = '新筛选'; });
    await page.click('#csvExportConfirm');
    await page.waitForFunction(() => !document.querySelector('#csvExportConfirm').disabled);
    assert.match(await page.locator('#csvExportStatus').innerText(), /筛选范围发生变化/);
    assert.equal(captures.length, beforeCapture + 1); assert.equal(exports.length, beforeExports);
    await page.click('#csvExportCancel');

    // Fan-out queries may merge more than 500 works: reject before any screenshot,
    // while preserving ordinary CSV support for the entire current table.
    captureHook = null;
    for (let i = rows.length; i < 501; i++) rows.push({ ...rows[0], id: 'fixture-' + i, title: '测试作品' + i });
    await page.evaluate(async () => { document.querySelector('#contentSearch').value = ''; S.contentSelected.clear(); await loadContents(); });
    await page.click('#btnContentExport');
    await page.uncheck('#csvRefreshFirst'); await page.check('#csvCaptureScreenshots');
    const limitedCaptureCount = captures.length, limitedExportCount = exports.length;
    await page.click('#csvExportConfirm');
    await page.waitForFunction(() => !document.querySelector('#csvExportConfirm').disabled);
    assert.match(await page.locator('#csvExportStatus').innerText(), /最多导出 500 条作品.*501 条.*减少勾选作品/);
    assert.equal(captures.length, limitedCaptureCount); assert.equal(exports.length, limitedExportCount);
    assert.equal(downloads.length, 3);
    await page.uncheck('#csvCaptureScreenshots');
    downloading = page.waitForEvent('download'); await page.click('#csvExportConfirm');
    const csvFile = await downloading;
    assert.ok(csvFile.suggestedFilename().endsWith('.csv'));
    const csv = fs.readFileSync(await csvFile.path(), 'utf8');
    assert.equal(csv.split('\r\n').filter(Boolean).length, 502);
    assert.equal(captures.length, limitedCaptureCount); assert.equal(exports.length, limitedExportCount);
    assert.equal(downloads.length, 4);
    assert.deepEqual(errors, []);
    console.log('PASS: screenshot opt-in, CSV default, selected snapshot, all-table scope, sequential capture, partial failures, per-row thumbnail/status, stale image hidden, filter-change stop, 501-row screenshots blocked before capture while CSV remains supported; APIs fully mocked.');
    console.log('Screenshot: ' + path.join(output, 'content-screenshots.png'));
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
