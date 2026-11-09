'use strict';
// 回归：检索完成后「导出表格 / 导出勾选」不能被后台补分享链接卡成灰色。
// 全部内容 / 采集接口都被拦截，只连 5178 上真实服务取页面与 meta。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR');
(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, acceptDownloads: true });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const accounts = [
      { id: 'ub-a', nickname: '账号甲', platform: 'channels', platformName: '视频号' },
      { id: 'ub-b', nickname: '账号乙', platform: 'toutiao', platformName: '今日头条' },
    ].map(a => ({ ...a, summary: {}, running: false, createdAt: new Date().toISOString() }));
    const base = { source: 'live', publishedAt: new Date().toISOString(), stats: { views: 10, likes: 1 } };
    const rows = [
      { ...base, id: 'ub-1', accountId: 'ub-a', accountName: '账号甲', platform: 'channels', title: '视频号作品一', url: '' },
      { ...base, id: 'ub-2', accountId: 'ub-a', accountName: '账号甲', platform: 'channels', title: '视频号作品二', url: '' },
      { ...base, id: 'ub-3', accountId: 'ub-b', accountName: '账号乙', platform: 'toutiao', title: '头条作品一', url: 'https://www.toutiao.com/article/3' },
      { ...base, id: 'ub-4', accountId: 'ub-b', accountName: '账号乙', platform: 'toutiao', title: '头条作品二', url: 'https://www.toutiao.com/article/4' },
    ];
    const shareLinks = [], collects = [];
    await page.route('**/api/accounts', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, accounts }) }));
    await page.route('**/api/contents?**', route => {
      const q = new URL(route.request().url()).searchParams.get('q') || '';
      const found = rows.filter(c => !q || c.title.includes(q));
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, total: found.length, contents: found }) });
    });
    // 补分享链接要拉起浏览器：这里模拟 20 秒才返回，正常实现下导出按钮不能等它
    await page.route('**/api/contents/*/share-link', async route => {
      shareLinks.push(route.request().url().split('/').slice(-2)[0]);
      await new Promise(resolve => { const timer = setTimeout(resolve, 20000); if (timer.unref) timer.unref(); });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, shortUrl: 'https://weixin.qq.com/s/ubfixture' }) }).catch(() => {});
    });
    await page.route('**/api/accounts/*/collect', route => {
      collects.push(route.request().url().split('/').slice(-2)[0]);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, added: 0, updated: 0 }) });
    });

    await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
    await page.click('[data-view="content"]');

    // 1. 首次加载：表格数据到齐后 1.5 秒内导出按钮必须可用
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 4, null, { timeout: 10000 });
    await page.waitForFunction(() => !document.querySelector('#btnContentExport').disabled, null, { timeout: 1500 });
    // 确认后台补链接确实已经在跑（否则这条断言没验证到「不被阻塞」）
    await page.waitForFunction(() => !!S.contentsLinksPending, null, { timeout: 1500 });
    for (let i = 0; i < 80 && !shareLinks.length; i++) await page.waitForTimeout(25);
    assert.ok(shareLinks.length >= 1, '补分享链接应当在后台启动');
    assert.equal(await page.locator('#btnContentExport').isDisabled(), false, '补链接期间导出表格必须可用');

    // 2. 检索：输入关键词后重新查询，检索完成后 1.5 秒内按钮状态正常
    await page.fill('#contentSearch', '视频号');
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 2, null, { timeout: 10000 });
    await page.waitForFunction(() => !document.querySelector('#btnContentExport').disabled, null, { timeout: 1500 });
    assert.equal(await page.locator('#btnContentExportSelected').isDisabled(), true, '没有勾选时导出勾选要禁用');
    assert.equal(await page.locator('[data-content-select]:checked').count(), 0);
    await page.check('[data-content-select="ub-1"]');
    assert.equal(await page.locator('#btnContentExportSelected').isDisabled(), false, '勾选后导出勾选必须可用');

    // 3. 导出弹窗默认不刷新
    await page.click('#btnContentExport');
    assert.equal(await page.locator('#csvExportMask').isVisible(), true);
    assert.equal(await page.locator('#csvRefreshFirst').isChecked(), false, '导出弹窗默认不刷新账号数据');
    assert.equal(await page.locator('#csvExportConfirm').innerText(), '导出 CSV');

    // 4. 直接确认就能下载，且一次采集都不发
    const downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm');
    const download = await downloading;
    assert.ok(download.suggestedFilename().endsWith('.csv'), '应当导出 CSV：' + download.suggestedFilename());
    const csv = fs.readFileSync(await download.path(), 'utf8');
    // 补齐没跑完就导出：链接状态必须是「分享链接获取中」或已带上分享链接，不能诬告平台没提供
    assert.ok(!csv.includes('平台暂未提供链接'), '补齐未完成时导出，「链接状态」不能写成平台暂未提供：' + csv);
    assert.ok(csv.includes('分享链接获取中') || /weixin\.qq\.com\/s\//.test(csv), '链接未补齐时应标注「分享链接获取中」或有分享链接：' + csv);
    let toastText = await page.locator('#toasts').innerText().catch(() => '');
    for (let i = 0; i < 40 && !toastText.includes('仍在后台补齐'); i++) {
      await page.waitForTimeout(25);
      toastText = await page.locator('#toasts').innerText().catch(() => '');
    }
    assert.ok(toastText.includes('仍在后台补齐'), '导出提示要说明还有链接在后台补齐：' + toastText);
    assert.deepEqual(collects, [], '不勾刷新时不能触发账号采集');

    assert.deepEqual(errors, []);
    console.log('PASS: 检索后导出按钮不再被分享链接阻塞（首屏 + 检索各 1.5s 内可用）；导出弹窗默认不刷新，直接导出返回下载且零采集请求。');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
