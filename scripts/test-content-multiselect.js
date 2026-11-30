'use strict';
// Fixture-based UI test: all content/account operations are intercepted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR');
(async () => {
 const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
 try {
  const page = await browser.newPage({ viewport: { width: 1550, height: 1050 }, acceptDownloads: true });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const accounts = [
   { id: 'ms-a', nickname: '账号甲', platform: 'toutiao', platformName: '今日头条' },
   { id: 'ms-b', nickname: '账号乙', platform: 'xiaohongshu', platformName: '小红书' },
   { id: 'ms-c', nickname: '账号丙', platform: 'toutiao', platformName: '今日头条' },
   { id: 'ms-d', nickname: '账号丁', platform: 'douyin', platformName: '抖音' },
  ].map(a => ({ ...a, summary: {}, running: false, createdAt: new Date().toISOString() }));
  const rows = [ ['ms-1', 'ms-a'], ['ms-2', 'ms-b'], ['ms-3', 'ms-a'], ['ms-4', 'ms-c'], ['ms-5', 'ms-d'] ].map(([id, aid]) => {
   const a = accounts.find(a => a.id === aid);
   return { id, extId: id, accountId: aid, accountName: a.nickname, platform: a.platform, title: '共同作品 ' + id, publishedAt: new Date().toISOString(), stats: { views: 10 }, url: 'https://example.com/' + id, source: 'live' };
  });
  const queries = [], collects = [], searches = []; let fail = false;
  await page.route('**/api/accounts', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, accounts }) }));
  await page.route('**/api/contents?**', async route => {
   const p = new URL(route.request().url()).searchParams;
   queries.push(Object.fromEntries(p));
   assert.equal(p.has('accountIds'), false); assert.equal(p.has('platformIds'), false);
   // fail 支持三种模式：false 全部成功 / 'one' 只让一个账号分片失败（降级渲染）/ 'all' 全部分片失败（加载失败兜底）
   if (fail === 'all') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Fixture query failed' }) });
   if (fail === 'one' && p.get('accountId') === 'ms-b') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Fixture query failed' }) });
   const found = rows.filter(c => (!p.get('accountId') || c.accountId === p.get('accountId')) && (!p.get('platform') || c.platform === p.get('platform')) && (!p.get('q') || c.title.includes(p.get('q'))));
   return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, total: found.length, contents: found }) });
  });
  await page.route('**/api/accounts/*/collect', route => { collects.push(route.request().url().split('/').slice(-2)[0]); return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, added: 0, updated: 0 }) }); });
  await page.route('**/api/accounts/*/fetch-search', route => { searches.push(route.request().url().split('/').slice(-2)[0]); assert.equal(route.request().postDataJSON().q, '共同'); return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, fetched: 3, matched: 2 }) }); });
  await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
  await page.click('[data-view="content"]');
  async function ready(count) { await page.waitForFunction(n => !S.contentsLoading && S.contents.length === n, count); }
  async function open(id) { if (!await page.locator('#' + id).evaluate(el => el.open)) await page.locator('#' + id + ' summary').click(); }
  async function ids() { return page.locator('[data-content-select]').evaluateAll(list => list.map(x => x.dataset.contentSelect).sort()); }
  await ready(5);
  assert.equal(await page.locator('#btnContentExportSelected').isDisabled(), true);
  await page.check('#selectAllContents');
  assert.equal(await page.locator('[data-content-select]:checked').count(), 5);
  await page.uncheck('[data-content-select="ms-5"]');
  assert.equal(await page.locator('#selectAllContents').evaluate(el => el.indeterminate), true);
  let download = page.waitForEvent('download'); await page.click('#btnContentExportSelected'); await page.uncheck('#csvRefreshFirst'); await page.click('#csvExportConfirm');
  const selected = await download;
  assert.match(selected.suggestedFilename(), /^勾选作品_/);
  const selectedFile = path.join(process.env.AH_TEST_DATA_DIR, 'multiselect-selected.csv'); await selected.saveAs(selectedFile);
  const csv = fs.readFileSync(selectedFile, 'utf8');
  assert.match(csv, /共同作品 ms-1/); assert.ok(!csv.includes('共同作品 ms-5'));
  download = page.waitForEvent('download'); await page.click('#btnContentExport'); await page.uncheck('#csvRefreshFirst');
  // 有勾选时弹窗默认「仅导出勾选」，整表导出要在弹窗里显式切到「全部」
  assert.equal(await page.locator('#csvExportMask input[name="csvExportScope"][value="selected"]').isChecked(), true);
  await page.check('#csvExportMask input[name="csvExportScope"][value="all"]');
  await page.click('#csvExportConfirm');
  const fullFile = path.join(process.env.AH_TEST_DATA_DIR, 'multiselect-all.csv'); await (await download).saveAs(fullFile);
  assert.match(fs.readFileSync(fullFile, 'utf8'), /共同作品 ms-5/);
  await open('filterAccount'); await page.uncheck('[data-content-filter-all="account"]'); await ready(0);
  assert.equal(await page.locator('#btnContentExport').isDisabled(), true);
  // 空结果不清勾选（m7）：ms-1..ms-4 这 4 条还在，两个导出入口都是灰的 —— 勾选留着但不能导
  assert.equal(await page.locator('#btnContentExportSelected').isDisabled(), true);
  assert.equal(await page.evaluate(() => S.contentSelected.size), 4);
  // 0 结果时不能还宣称「可导出」，也不能再输出「已勾选 4 / 0 条」这种读不通的文案
  assert.ok(!(await page.locator('#contentHint').innerText()).includes('可导出'));
  assert.match(await page.locator('#contentSelectionHint').innerText(), /已勾选 4 条（当前结果为空，导出勾选不可用）/);
  assert.equal(await page.locator('[data-content-clear-selection]').isVisible(), true);
  const noSelectionQueries = queries.length;
  await page.check('[data-content-filter="account"][value="ms-a"]'); await ready(2);
  await page.check('[data-content-filter="account"][value="ms-b"]'); await ready(3);
  assert.deepEqual(await ids(), ['ms-1', 'ms-2', 'ms-3']);
  // 空结果不再清空跨页勾选（m7）：ready(0) 之后 ms-1..ms-4 仍然保留；
  // 但非空结果一定裁剪 —— 先勾 ms-a 拿到 ms-1/ms-3 时 ms-2、ms-4 就被裁掉，再勾 ms-b 补回 ms-2 也不会自动恢复勾选
  assert.deepEqual(await page.locator('[data-content-select]:checked').evaluateAll(list => list.map(x => x.dataset.contentSelect).sort()), ['ms-1', 'ms-3']);
  assert.equal(await page.evaluate(() => S.contentSelected.has('ms-4')), false, '不在新结果里的勾选要被裁剪');
  assert.equal(await page.locator('#filterAccountSummary').innerText(), '已选 2 个账号');
  assert.ok(queries.length > noSelectionQueries);
  await open('filterPlatform'); await page.uncheck('[data-content-filter-all="platform"]'); await ready(0);
  await page.check('[data-content-filter="platform"][value="toutiao"]'); await ready(3);
  await page.check('[data-content-filter="platform"][value="xiaohongshu"]'); await ready(4);
  await open('filterAccount'); await page.uncheck('[data-content-filter="account"][value="ms-c"]'); await ready(3);
  assert.deepEqual(await ids(), ['ms-1', 'ms-2', 'ms-3']);
  await page.evaluate(() => refreshSilently());
  assert.equal(await page.locator('[data-content-filter="account"]:checked').count(), 2);
  assert.equal(await page.locator('[data-content-filter="platform"]:checked').count(), 2);
  await page.click('#pageTitle');
  await page.fill('#contentSearch', '共同'); await ready(3);
  await page.selectOption('#filterRange', '7'); await ready(3);
  assert.ok(queries.some(p => p.from && p.q === '共同' && p.accountId === 'ms-a'));
  await page.click('#btnContentRefreshAll');
  await page.waitForFunction(() => !document.querySelector('#btnContentRefreshAll').disabled);
  await ready(3); assert.deepEqual(collects.sort(), ['ms-a', 'ms-b']);
  await page.click('#btnPlatformSearch');
  await page.waitForFunction(() => !document.querySelector('#btnPlatformSearch').disabled);
  await ready(3); assert.deepEqual(searches.sort(), ['ms-a', 'ms-b']);
  await page.check('[data-content-select="ms-1"]');
  await page.check('[data-content-select="ms-2"]');
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'content-multiselect.png') });
  fail = 'all';
  await page.evaluate(() => loadContents());
  await page.locator('#contentTable .empty b').waitFor();
  assert.match(await page.locator('#contentTable').innerText(), /Fixture query failed/);
  assert.equal(await page.locator('#btnContentExport').isDisabled(), true);
  fail = false;
  // 部分账号查询失败只降级：已取回的内容照常渲染，并在提示里点明是哪个账号缺了
  fail = 'one';
  await page.evaluate(() => loadContents());
  await page.waitForFunction(() => !S.contentsLoading);
  assert.ok(await page.locator('#contentTable tbody tr').count() > 0, 'partial query failure must still render the fetched rows');
  assert.match(await page.locator('#contentHint').innerText(), /1 个账号查询失败/);
  assert.match(await page.locator('#contentHint').innerText(), /账号乙/);
  assert.equal(await page.locator('#contentTable .empty').count(), 0);
  fail = false;
  // A platform-only selection must query the chosen platforms, not all accounts.
  await open('filterAccount'); await page.check('[data-content-filter-all="account"]'); await ready(4);
  assert.ok(queries.some(p => p.platform === 'toutiao'));
  assert.deepEqual(await ids(), ['ms-1', 'ms-2', 'ms-3', 'ms-4']);
  // Cascading linkage: available accounts always belong to selected platforms.
  assert.equal(await page.locator('[data-content-filter="platform"][value="channels"]').count(), 0);
  assert.equal(await page.locator('[data-content-filter="account"][value="ms-d"]').count(), 0);
  assert.equal(await page.locator('.content-filter-platform-head').count(), 2);
  await open('filterAccount'); await page.uncheck('[data-content-filter-all="account"]'); await ready(0);
  await page.check('[data-content-filter="account"][value="ms-b"]'); await ready(1);
  await open('filterPlatform'); await page.uncheck('[data-content-filter="platform"][value="xiaohongshu"]'); await ready(3);
  assert.equal(await page.locator('[data-content-filter="account"]').count(), 2);
  assert.equal(await page.locator('[data-content-filter="account"][value="ms-b"]').count(), 0);
  assert.equal(await page.locator('#filterAccountSummary').innerText(), '全部账号（2）');
  await page.uncheck('[data-content-filter="platform"][value="toutiao"]'); await ready(0);
  assert.equal(await page.locator('[data-content-filter="account"]').count(), 0);
  await page.check('[data-content-filter="platform"][value="douyin"]'); await ready(1);
  assert.deepEqual(await ids(), ['ms-5']);
  assert.equal(await page.locator('[data-content-filter="account"]').count(), 1);
  assert.equal(await page.locator('[data-content-filter="account"]').getAttribute('data-account-platform'), 'douyin');
  // Fresh synchronized names replace old content aliases without clearing checked rows.
  await page.click('#pageTitle'); await page.check('[data-content-select="ms-5"]');
  accounts[3].platformProfile = { name: '丁的新平台昵称' };
  await page.evaluate(() => refreshSilently());
  assert.match(await page.locator('#contentTable').innerText(), /丁的新平台昵称/);
  assert.equal(await page.locator('[data-content-select="ms-5"]').isChecked(), true);
  download = page.waitForEvent('download'); await page.click('#btnContentExportSelected'); await page.uncheck('#csvRefreshFirst'); await page.click('#csvExportConfirm');
  const linkedFile = path.join(process.env.AH_TEST_DATA_DIR, 'content-linked-selected.csv'); await (await download).saveAs(linkedFile);
  assert.match(fs.readFileSync(linkedFile, 'utf8'), /丁的新平台昵称/);
  assert.ok(!fs.readFileSync(linkedFile, 'utf8').includes('账号丁'));
  await page.locator('#filterAccount summary').click();
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'content-linked-filters.png') });
  assert.deepEqual(errors, []);
  console.log('PASS: multiple account/platform filters, intersection, dates/keyword, empty selection, polling preservation, row select/all/partial, selected/full CSV, scoped collect/search, fail closed only when every scope errors, partial scope failure degrades and names the missing account, legacy service compatibility.');
 } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
