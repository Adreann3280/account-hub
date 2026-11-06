'use strict';
/*
 * 「内容与流量」里失效账号必须点名到「平台 · 昵称」。
 * 覆盖三条路径：
 *   1) 本地搜索结果提示（筛选范围内有 logged_out 账号）
 *   2) 空结果页的失效清单
 *   3) 到平台搜索失败时，状态行逐个列出失效账号 + 原因
 * 全部 API 都是 mock，不碰真实账号与平台。
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { policy } = require('../lib/collect-policy');
const { PLATFORMS } = require('../lib/platforms');

(async () => {
  const app = express();
  app.use(express.static(path.join(__dirname, '../public')));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    const accounts = [
      { id: 'acc-sohu', platform: 'sohu', nickname: '星车场测试号', platformName: '搜狐号', loginState: 'logged_out', summary: {}, watchAlert: { at: new Date().toISOString(), reason: '服务端 session 失效' } },
      { id: 'acc-douyin', platform: 'douyin', nickname: '抖音测试号', platformName: '抖音', loginState: 'logged_in', summary: {} },
    ];
    const fulfill = (route, value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });

    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p === '/api/meta') return fulfill(route, { ok: true, platforms: PLATFORMS, collectPolicy: policy, adapters: [{ platform: 'douyin', version: 2 }] });
      if (p === '/api/accounts') return fulfill(route, { ok: true, accounts });
      if (p === '/api/analytics') return fulfill(route, { ok: true, totals: {}, series: [], platforms: [], top: [] });
      if (p === '/api/contents') return fulfill(route, { ok: true, total: 0, contents: [] });
      if (p === '/api/account-watch') return fulfill(route, { ok: false, error: 'off' }, 404);
      if (/^\/api\/accounts\/[^/]+\/fetch-search$/.test(p)) {
        const id = decodeURIComponent(p.split('/')[3]);
        if (id === 'acc-sohu') return fulfill(route, { ok: false, needLogin: true, reason: '账号未登录 —— 未检测到登录 Cookie' });
        return fulfill(route, { ok: true, matched: 2, fetched: 5, items: [] });
      }
      return fulfill(route, { ok: true });
    });

    await page.goto('http://127.0.0.1:' + server.address().port + '/', { waitUntil: 'domcontentloaded' });
    await page.click('.nav-item[data-view="content"]');
    await page.waitForSelector('#contentHint');

    // 1) 本地搜索命中为空 + 范围里有失效账号 → 必须点名
    await page.waitForFunction(() => /登录失效/.test(document.querySelector('#contentHint').textContent), null, { polling: 100 });
    const hint = await page.textContent('#contentHint');
    assert.match(hint, /1 个账号登录失效/, 'hint 要报出失效数量：' + hint);
    assert.match(hint, /搜狐号 · 星车场测试号/, 'hint 要报出「平台 · 昵称」：' + hint);
    assert.doesNotMatch(hint, /抖音测试号/, '正常账号不该出现在失效清单：' + hint);

    // 2) 空结果页
    const empty = await page.textContent('#contentTable');
    assert.match(empty, /没有匹配的内容/);
    assert.match(empty, /搜狐号 · 星车场测试号/, '空结果页要列出失效账号：' + empty);

    // 3) 到平台搜索：一个成功一个登录失效
    await page.fill('#contentSearch', '上市');
    await page.click('#btnPlatformSearch');
    await page.waitForFunction(() => /登录失效/.test(document.querySelector('#contentRefreshStatus').textContent), null, { polling: 100 });
    const status = await page.textContent('#contentRefreshStatus');
    assert.match(status, /平台搜索「上市」/, '状态行要带上关键词：' + status);
    assert.match(status, /成功 1 个账号/);
    assert.match(status, /失败 1 个/);
    assert.match(status, /登录失效（1 个，需打开对应平台窗口重新扫码）：搜狐号 · 星车场测试号/, '失效清单要精确到平台与昵称：' + status);
    assert.match(status, /未检测到登录 Cookie|账号未登录/, '要保留后端原因：' + status);

    assert.deepEqual(errors, [], '页面不应有 JS 报错：' + errors.join(' | '));
    console.log('PASS 内容与流量：失效账号点名到「平台 · 昵称」（本地提示 / 空结果页 / 平台搜索状态行）');
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
