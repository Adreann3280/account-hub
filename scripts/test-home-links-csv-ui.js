'use strict';
/**
 * 导出主页链接 CSV 的 UI 回归（不起真实账号浏览器，接口全 mock）
 *
 * 盯的是两个真实踩过的坑：
 *   1. 导出前不补全 → 抖音/头条等行的链接还是"作品代替/空"，看着像 CSV 没更新；
 *   2. 文件名只到分钟 → 同一分钟导两次，浏览器存成「…(1).csv」，点开的是旧文件。
 * 覆盖：确认弹窗 → 调用补全接口 → **重新拉一次** rows → CSV 里是新链接，
 *       以及文件名带秒、来源列显示「浏览器读取」。
 *
 * 跑法：node scripts/test-home-links-csv-ui.js
 * 需要 server.js 起着（只用到静态页面；/api/accounts* 全部拦截）。
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const ORIGIN = process.env.AH_TEST_ORIGIN || 'http://127.0.0.1:5178';

const base = {
  group: '默认分组', fingerprintSummary: 'fixture', createdAt: '2026-01-01T00:00:00.000Z',
  summary: {}, running: false, dataSource: 'live',
};
const accounts = [
  Object.assign({}, base, {
    id: 'acc_dy', platform: 'douyin', platformName: '抖音', nickname: '星车场抖音',
    platformProfile: { id: '2893503067850855', name: '星车场抖音' },
  }),
  Object.assign({}, base, {
    id: 'acc_wb', platform: 'weibo', platformName: '微博', nickname: '星车场微博',
    platformProfile: { id: '1234567890', name: '星车场微博' },
  }),
];

const rowOf = (accountId, patch) => Object.assign({
  accountId, nickname: '', group: '默认分组', platform: '', platformName: '',
  profileName: '', platformAccountId: '', url: '', source: '', reason: 'no_home_page',
  workTitle: '', workPublishedAt: '', workViews: 0, note: '', probeable: false,
}, patch);

const DY_PROBED = 'https://www.douyin.com/user/MS4wLjABAAAALGVHcjGHrFwLmGCw5cNImSe_8wjMsQOqLY8eyNcAPAg';
let probed = false;
let probeCalls = 0;

(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (d) => d.accept());

    await page.route('**/api/accounts', (route) => route.fulfill({
      contentType: 'application/json', body: JSON.stringify({ ok: true, accounts }),
    }));
    await page.route('**/api/accounts/home-links/probe', (route) => {
      probeCalls += 1;
      probed = true;
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, total: 1, succeeded: 1, failed: 0, skipped: 1, results: [], rows: [] }),
      });
    });
    await page.route('**/api/accounts/home-links', (route) => {
      // 补全前后返回不同结果，模拟服务端落库后的第二次查询
      const rows = [
        rowOf('acc_dy', probed
          ? { platform: 'douyin', platformName: '抖音', nickname: '星车场抖音', profileName: '星车场抖音', url: DY_PROBED, source: 'probe', reason: 'ok', note: '浏览器进主页读到的链接', probeable: false }
          : { platform: 'douyin', platformName: '抖音', nickname: '星车场抖音', profileName: '星车场抖音', url: 'https://www.douyin.com/video/7699412212250692905', source: 'work', reason: 'work_fallback', note: '抖音主页标识没取到，已用代表作品代替', probeable: true }),
        rowOf('acc_wb', { platform: 'weibo', platformName: '微博', nickname: '星车场微博', profileName: '星车场微博', url: 'https://weibo.com/u/1234567890', source: 'derived', reason: 'ok', note: '按平台规则生成的主页链接' }),
      ];
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, rows, total: rows.length, missing: 0, probeable: rows.filter((r) => r.probeable).length }),
      });
    });

    await page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnExportHome', { state: 'attached', timeout: 20000 });
    await page.click('[data-view="accounts"]');
    await page.waitForFunction(() => document.querySelectorAll('input[data-pick]').length >= 1, { timeout: 15000 });

    // 勾选两个账号 → 导出按钮可用
    for (const id of ['acc_dy', 'acc_wb']) {
      await page.evaluate((accountId) => toggleAccountPick(accountId, true), id);
    }
    await page.waitForFunction(() => { const b = document.querySelector('#btnExportHome'); return b && !b.disabled; });

    const downloadPromise = context.waitForEvent('download', { timeout: 30000 });
    await page.click('#btnExportHome');
    const download = await downloadPromise;

    const file = path.join(require('node:os').tmpdir(), 'home-links-' + Date.now() + '.csv');
    await download.saveAs(file);
    const csv = fs.readFileSync(file, 'utf8');

    assert.equal(probeCalls, 1, '导出前必须调用一次补全接口');
    assert.match(download.suggestedFilename(), /^账号主页链接_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.csv$/,
      '文件名必须精确到秒（否则同一分钟两次导出会存成 (1).csv，看起来没更新）');
    assert.ok(csv.includes(DY_PROBED), 'CSV 必须是补全后的抖音主页链接');
    assert.ok(!csv.includes('https://www.douyin.com/video/'), 'CSV 里不应再出现被顶掉的作品链接');
    assert.ok(csv.includes('浏览器读取'), '来源列要显示「浏览器读取」');
    assert.ok(csv.includes('https://weibo.com/u/1234567890'), '按规则推导的行照常在');
    assert.equal(errors.length, 0, '页面不应有 JS 报错：' + errors.join(' | '));
    console.log('✓ 导出 CSV：自动补全 + 秒级文件名 + 内容更新 全部通过');
    console.log('  ' + download.suggestedFilename());
  } finally {
    await browser.close().catch(() => {});
  }
})().catch((e) => {
  console.error('✗ ' + e.message);
  process.exit(1);
});
