'use strict';
// Frontend regression with intercepted fixture APIs; never changes live accounts.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR');
(async () => {
 const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
 try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const common = { accountId: 'fixture-account', accountName: '测试账号', source: 'live', collectedAt: '2026-11-02T10:00:00Z', publishedAt: '2026-11-01T10:00:00Z', stats: { views: 1234, likes: 23, comments: 4, shares: 5, favs: 6 } };
  const rows = [
   { ...common, id: 'fixture-1', extId: '12345678901234567890', platform: 'toutiao', title: '中文标题, "引号"\n第二行', url: 'https://www.toutiao.com/article/123', shareUrl: 'https://www.toutiao.com/share/123' },
   { ...common, id: 'fixture-2', extId: '456', platform: 'channels', title: '自动获取链接作品', url: '' },
   { ...common, id: 'fixture-3', extId: '789', platform: 'channels', title: '=HYPERLINK("unsafe")', url: '' },
   { ...common, id: 'fixture-4', extId: 'bad', platform: 'douyin', title: '无链接作品', url: 'javascript:alert(1)' },
  ];
  const requests = [];
  await page.route('**/api/contents?**', async route => {
   const q = new URL(route.request().url()).searchParams.get('q') || '';
   if (q === '慢查询') await new Promise(r => setTimeout(r, 400));
   const result = q === '慢查询' ? [rows[0]] : rows.filter(c => c.title.includes(q));
   await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, total: result.length, contents: result }) });
  });
  await page.route('**/api/contents/*/share-link', async route => {
   requests.push(route.request().url());
   const success = route.request().url().includes('fixture-2');
   await route.fulfill({ status: success ? 200 : 400, contentType: 'application/json', body: JSON.stringify(success ? { ok: true, shortUrl: 'https://weixin.qq.com/s/fixture' } : { ok: false, error: '平台仍在审核' }) });
  });
  await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
  await page.click('[data-view="content"]');
  await page.waitForFunction(() => !document.querySelector('#btnContentExport').disabled);
  // 补分享链接已改为后台执行（不再阻塞导出按钮），这里等它补完再断言链接列
  await page.waitForFunction(() => !S.contentsLinksPending);
  assert.equal(await page.locator('#contentTable tbody tr').count(), 4);
  assert.match(await page.locator('[data-content-links="fixture-1"]').innerText(), /https:\/\/www.toutiao.com\/article\/123/);
  assert.match(await page.locator('[data-content-links="fixture-1"]').innerText(), /https:\/\/www.toutiao.com\/share\/123/);
  assert.match(await page.locator('[data-content-links="fixture-2"]').innerText(), /https:\/\/weixin.qq.com\/s\/fixture/);
  assert.match(await page.locator('[data-content-links="fixture-3"]').innerText(), /平台仍在审核/);
  assert.equal(requests.length, 2);
  assert.equal(await page.locator('#contentTable a[href^="javascript:"]').count(), 0);
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'content-links.png') });
  let copied = '';
  await page.exposeFunction('captureCopy', value => { copied = value; });
  await page.evaluate(() => { copyText = async value => { await window.captureCopy(value); return true; }; });
  await page.locator('[data-content-links="fixture-1"] [data-copy-link]').first().click();
  await page.waitForFunction(() => document.querySelector('#toasts').innerText.includes('链接已复制'));
  assert.equal(copied, rows[0].url);
  let downloadPromise = page.waitForEvent('download');
  await page.click('#btnContentExport'); await page.uncheck('#csvRefreshFirst'); await page.click('#csvExportConfirm');
  const download = await downloadPromise;
  assert.ok(download.suggestedFilename().endsWith('.csv'));
  const out = path.join(process.env.AH_TEST_DATA_DIR, 'content-export.csv');
  await download.saveAs(out);
  const csv = fs.readFileSync(out, 'utf8');
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.match(csv, /"中文标题, ""引号""\n第二行"/);
  assert.match(csv, /"'=HYPERLINK/);
  assert.match(csv, /https:\/\/weixin.qq.com\/s\/fixture/);
  assert.match(csv, /"1234","23","4","5","6"/);
  assert.ok(!csv.includes('javascript:'));
  await page.fill('#contentSearch', '中文标题');
  await page.waitForFunction(() => !document.querySelector('#btnContentExport').disabled && document.querySelectorAll('#contentTable tbody tr').length === 1);
  downloadPromise = page.waitForEvent('download'); await page.click('#btnContentExport'); await page.uncheck('#csvRefreshFirst'); await page.click('#csvExportConfirm');
  await (await downloadPromise).saveAs(path.join(process.env.AH_TEST_DATA_DIR, 'content-export-filtered.csv'));
  // Older search responses must not replace newer results or their export dataset.
  await page.evaluate(() => { document.querySelector('#contentSearch').value = '慢查询'; loadContents(); document.querySelector('#contentSearch').value = '无链接作品'; loadContents(); });
  await page.waitForFunction(() => !document.querySelector('#btnContentExport').disabled && document.querySelector('#contentTable').innerText.includes('无链接作品'));
  await page.waitForTimeout(600);
  assert.equal(await page.locator('#contentTable tbody tr').count(), 1);
  assert.match(await page.locator('#contentTable').innerText(), /无链接作品/);
  await page.fill('#contentSearch', '不存在的作品');
  await page.locator('#contentTable .empty b').waitFor();
  assert.equal(await page.locator('#btnContentExport').isDisabled(), true);
  assert.deepEqual(errors, []);
  console.log('PASS: every row displays/copies all available URLs; channel links fetched automatically; failures explicit; current-filter CSV download with BOM/quotes/newlines/formula protection; empty state; stale responses ignored; no live data modified.');
 } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
