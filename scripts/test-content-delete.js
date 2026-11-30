'use strict';
/*
 * 「内容与流量」无链接记录删除按钮。
 *   1) 只有「作品链接 + 分享链接都为空」的行才出现行内「删除」
 *   2) 工具栏「删除无链接」只对勾选里的无链接行亮起
 *   3) 确认后只 POST 这些无链接 id，并提示删除数
 * 全部 API 都是 mock，不碰真实内容库。
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');

(async () => {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '../public')));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    const contents = [
      { id: 'cnt_linkless', accountId: 'acc1', platform: 'toutiao', title: '无链接文章', url: '', shareUrl: '', stats: {} },
      { id: 'cnt_linkful', accountId: 'acc1', platform: 'toutiao', title: '有链接文章', url: 'https://example.com/a', stats: {} },
    ];
    const accounts = [{ id: 'acc1', platform: 'toutiao', nickname: '测试号', platformName: '今日头条', loginState: 'logged_in', summary: {} }];
    const fulfill = (route, value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    let deletedPayload = null;

    const page = await (browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true }))
      .newPage({ viewport: { width: 1500, height: 1000 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p === '/api/meta') return fulfill(route, { ok: true, platforms: PLATFORMS, collectPolicy: {}, adapters: [] });
      if (p === '/api/accounts') return fulfill(route, { ok: true, accounts });
      if (p === '/api/analytics') return fulfill(route, { ok: true, totals: {}, series: [], platforms: [], top: [] });
      if (p === '/api/contents/delete') {
        deletedPayload = JSON.parse(route.request().postData() || '{}');
        return fulfill(route, { ok: true, removed: 1, skipped: [] });
      }
      if (p === '/api/contents') return fulfill(route, { ok: true, total: contents.length, contents });
      return fulfill(route, { ok: true });
    });

    await page.goto('http://127.0.0.1:' + server.address().port + '/', { waitUntil: 'domcontentloaded' });
    await page.click('.nav-item[data-view="content"]');
    await page.waitForSelector('[data-content-select="cnt_linkless"]');

    // 1) 行内按钮：只有无链接行有
    assert.equal(await page.locator('[data-content-delete="cnt_linkless"]').count(), 1, '无链接行应有删除按钮');
    assert.equal(await page.locator('[data-content-delete="cnt_linkful"]').count(), 0, '有链接行不该有删除按钮');

    // 2) 工具栏按钮：没勾选时禁用，勾选无链接行后可用
    assert.equal(await page.locator('#btnContentDeleteLinkless').isDisabled(), true, '未勾选时工具栏按钮应禁用');
    await page.locator('[data-content-select="cnt_linkless"]').check();
    await page.waitForFunction(() => !document.querySelector('#btnContentDeleteLinkless').disabled, null, { polling: 50 });

    // 3) 点行内删除 → 确认文案点名标题 → 只提交无链接 id
    let dialogText = '';
    page.once('dialog', async (dialog) => { dialogText = dialog.message(); await dialog.accept(); });
    await page.locator('[data-content-delete="cnt_linkless"]').click();
    await page.waitForFunction(() => document.querySelector('#toasts').textContent.includes('已删除'), null, { polling: 50 });
    assert.match(dialogText, /无链接文章/, '确认框应列出要删除的标题：' + dialogText);
    assert.match(dialogText, /只删本地内容库记录/, '确认框应说明只删本地记录');
    assert.deepEqual(deletedPayload, { ids: ['cnt_linkless'] }, '只提交无链接 id');
    assert.match(await page.textContent('#toasts'), /已删除 1 条无链接记录/);

    assert.deepEqual(errors, [], '页面不应有脚本错误');
    console.log('test-content-delete: ok');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((e) => { console.error(e); process.exit(1); });
