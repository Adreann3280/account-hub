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
    let exportHook, failExport = false;
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/meta') return fulfill(route, { ok: true, platforms: PLATFORMS, contentScreenshots: { enabled: true, maxRows: 500, exportFormat: 'xlsx' } });
      if (url.pathname === '/api/accounts') return fulfill(route, { ok: true, accounts });
      if (url.pathname === '/api/analytics') return fulfill(route, { ok: true, totals: {}, series: [], platforms: [], top: [] });
      if (url.pathname === '/api/contents') return fulfill(route, { ok: true, contents: rows, total: rows.length });
      assert.ok(!/\/screenshot$/.test(url.pathname), 'standalone screenshot requests are forbidden: export must own capture');
      if (url.pathname === '/api/contents/export-xlsx') {
        const request = route.request().postDataJSON();
        exports.push(request);
        assert.equal(Object.hasOwn(request, 'screenshotResults'), false, 'browser cannot submit screenshot status');
        if (failExport) return fulfill(route, { ok: false, error: '测试导出失败' }, 500);
        if (exportHook) await exportHook(request);
        let failed = 0;
        for (const id of request.ids) {
          const row = rows.find(row => row.id === id);
          assert.ok(row, 'exports must target fixture works');
          captures.push(id);
          row.screenshotAttemptedAt = shot.capturedAt;
          delete row.dataScreenshot;
          if (id === 'fixture-1') { row.screenshotError = '请重新登录后台'; failed++; }
          else { row.screenshotError = ''; row.dataScreenshot = { ...shot, url: '/content-screenshots/' + id + '.png' }; }
        }
        return route.fulfill({ contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          headers: { 'X-Content-Screenshot-Success': String(request.ids.length - failed), 'X-Content-Screenshot-Failed': String(failed) },
          body: Buffer.from('fixture-xlsx') });
      }
      assert.ok(!/\/collect$/.test(url.pathname), 'this test must never refresh accounts');
      return fulfill(route, { ok: true, jobs: [], logs: [], items: [], accounts: [], contents: [] });
    });
    const settle = () => page.waitForFunction(() => csvExportState === null && !S.contentsLoading);
    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'networkidle' });
    await page.click('[data-view="content"]');
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 3);
    assert.equal(await page.locator('[data-content-screenshot="fixture-1"] img').count(), 1);

    // No selection: screenshot control is disabled; opening and cancelling creates nothing.
    await page.click('#btnContentExport');
    assert.equal(await page.locator('#csvCaptureScreenshots').isDisabled(), true);
    assert.match(await page.locator('#csvCaptureHint').innerText(), /点击导出后才.*重启.*清空/);
    await page.click('#csvExportCancel');
    assert.deepEqual(captures, []); assert.deepEqual(exports, []);

    // Selected CSV is the default and never requests screenshots.
    await page.check('[data-content-select="fixture-0"]');
    await page.click('#btnContentExportSelected');
    assert.equal(await page.locator('#csvCaptureScreenshots').isChecked(), false);
    assert.equal(await page.locator('#csvCaptureScreenshots').isDisabled(), false);
    let downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm');
    assert.ok((await downloading).suggestedFilename().endsWith('.csv'));
    await settle();
    assert.deepEqual(captures, []); assert.deepEqual(exports, []);

    // One selected export request owns capture; partial failure replaces stale metadata.
    await page.check('[data-content-select="fixture-1"]');
    await page.click('#btnContentExportSelected');
    await page.check('#csvCaptureScreenshots');
    assert.equal(await page.locator('#csvExportConfirm').innerText(), '导出 Excel');
    assert.deepEqual(captures, []); assert.deepEqual(exports, []);
    await page.screenshot({ path: path.join(output, 'content-screenshot-options.png') });
    exportHook = async () => {
      assert.equal(await page.locator('#csvExportClose').isDisabled(), true);
      assert.equal(await page.locator('#csvCaptureScreenshots').isDisabled(), true);
      // Changes made after submitting cannot alter the server's selected snapshot.
      await page.evaluate(() => { S.contentSelected = new Set(['fixture-2']); $$('[data-content-select]').forEach(el => { el.checked = S.contentSelected.has(el.dataset.contentSelect); }); updateContentSelection(); });
    };
    downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm');
    assert.ok((await downloading).suggestedFilename().endsWith('.xlsx'));
    await settle();
    assert.deepEqual(captures, ['fixture-0', 'fixture-1']);
    assert.deepEqual(exports[0].ids, ['fixture-0', 'fixture-1']);
    assert.equal(await page.locator('[data-content-screenshot="fixture-0"] img').getAttribute('src'), '/content-screenshots/fixture-0.png');
    assert.equal(await page.locator('[data-content-screenshot="fixture-1"] img').count(), 0);
    assert.match(await page.locator('[data-content-screenshot="fixture-1"]').innerText(), /请重新登录后台/);
    assert.match(await page.locator('#toasts').innerText(), /截图 1 条.*1 条未完成/);

    // Switching to all-table scope clears and disables screenshot opt-in; CSV still exports all.
    exportHook = null;
    await page.click('#btnContentExport');
    await page.check('#csvCaptureScreenshots');
    await page.check('input[name="csvExportScope"][value="all"]');
    assert.equal(await page.locator('#csvCaptureScreenshots').isChecked(), false);
    assert.equal(await page.locator('#csvCaptureScreenshots').isDisabled(), true);
    downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm');
    assert.ok((await downloading).suggestedFilename().endsWith('.csv'));
    await settle();
    assert.equal(exports.length, 1); assert.equal(captures.length, 2);

    // The third sample is captured only when explicitly selected and exported.
    await page.click('#btnContentExportSelected');
    await page.check('#csvCaptureScreenshots');
    downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm'); await downloading; await settle();
    assert.deepEqual(exports[1].ids, ['fixture-2']);
    assert.deepEqual(captures, ['fixture-0', 'fixture-1', 'fixture-2']);
    await page.screenshot({ path: path.join(output, 'content-screenshots.png') });

    // Failed export does not trigger a browser-side fallback capture or download.
    failExport = true;
    await page.click('#btnContentExportSelected'); await page.check('#csvCaptureScreenshots');
    await page.click('#csvExportConfirm');
    await page.waitForFunction(() => !document.querySelector('#csvExportConfirm').disabled);
    assert.match(await page.locator('#csvExportStatus').innerText(), /测试导出失败/);
    assert.equal(captures.length, 3); assert.equal(downloads.length, 4);
    await page.click('#csvExportCancel'); failExport = false;

    // Server restart clears screenshot metadata without changing any metrics.
    // The existing local poll must notice this and remove already-rendered thumbnails.
    for (const row of rows) { delete row.dataScreenshot; delete row.screenshotError; delete row.screenshotAttemptedAt; }
    await page.evaluate(() => refreshRecordedContents());
    assert.equal(await page.locator('[data-content-screenshot] img').count(), 0);
    assert.equal(await page.locator('.content-screenshot-error').count(), 0);
    assert.equal(captures.length, 3);

    // 501 selected rows are rejected before a capture/export request; ordinary all-table CSV remains available.
    for (let i = rows.length; i < 501; i++) rows.push({ ...rows[0], id: 'fixture-' + i, title: '测试作品' + i });
    await page.evaluate(async () => { S.contentSelected.clear(); await loadContents(); });
    // 表头全选是「本页全选」：逐页勾选累积出 501 条，仍然走真实的勾选导出路径
    await page.evaluate(() => { S.contentsPageSize = 200; S.contentsPage = 1; reRenderContentPage(); });
    for (let p = 1; p <= 3; p++) {
      await page.evaluate(n => { S.contentsPage = n; reRenderContentPage(); }, p);
      await page.check('#selectAllContents');
    }
    assert.equal(await page.evaluate(() => S.contentSelected.size), 501);
    await page.click('#btnContentExportSelected');
    await page.check('#csvCaptureScreenshots');
    const limitedExports = exports.length;
    await page.click('#csvExportConfirm');
    await page.waitForFunction(() => !document.querySelector('#csvExportConfirm').disabled);
    assert.match(await page.locator('#csvExportStatus').innerText(), /最多导出 500 条作品.*501 条.*减少勾选作品/);
    assert.equal(captures.length, 3); assert.equal(exports.length, limitedExports);
    await page.check('input[name="csvExportScope"][value="all"]');
    downloading = page.waitForEvent('download'); await page.click('#csvExportConfirm');
    const csvFile = await downloading; await settle();
    assert.ok(csvFile.suggestedFilename().endsWith('.csv'));
    const csv = fs.readFileSync(await csvFile.path(), 'utf8');
    assert.equal(csv.split('\r\n').filter(Boolean).length, 502);
    assert.equal(captures.length, 3); assert.equal(exports.length, limitedExports);
    assert.equal(downloads.length, 5); assert.deepEqual(errors, []);
    console.log('PASS: export-only screenshot request, selected-scope gating, CSV/default/cancel without captures, three sample works, partial-failure metadata refresh, selected snapshot, export failure, restart metadata clearing, 501-row limit and all-table CSV; APIs fully mocked.');
    console.log('Screenshot: ' + path.join(output, 'content-screenshots.png'));
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
