'use strict';
/**
 * 真机验收：用真实已登录视频号账号，验证
 *   1) 登录页 → 创作者后台（enterPlatformHome）
 *   2) 后台首页 → 发布页（enterPublishPage，应用内「发表视频」入口）
 *   node scripts/verify-channels-entry.js <accountId>
 */
const path = require('path');
const store = require('../lib/store');
const { EXEC } = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { enterPublishPage, enterPlatformHome } = require('../lib/publish-entry');
const { chromium } = require('playwright-core');

const accId = process.argv[2];
if (!accId) { console.error('用法：node scripts/verify-channels-entry.js <accountId>'); process.exit(2); }
const platform = getPlatform('channels');

(async () => {
  const context = await chromium.launchPersistentContext(path.join(store.PROFILES_DIR, accId), {
    executablePath: EXEC.path,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
    viewport: { width: 1600, height: 1000 },
  });
  try {
    const page = context.pages()[0] || (await context.newPage());

    // 1) 从登录页进后台
    await page.goto(platform.loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    console.log('登录页停留：', page.url());
    const home = await enterPlatformHome(page, platform);
    console.log('enterPlatformHome →', JSON.stringify(home));

    // 2) 从后台进发布页
    const entry = await enterPublishPage(page, platform, platform.publish.url);
    console.log('enterPublishPage →', JSON.stringify(entry));
    console.log('最终 URL：', page.url());
    // 发布页是异步挂载的：等一下再看表单元素
    await page.waitForTimeout(6000);
    console.log('页面标题：', await page.title().catch(() => ''));
    for (const sel of ['input[type=file]', 'div.input-editor', 'textarea']) {
      console.log('   ' + sel + ' →', await page.locator(sel).count());
    }
    const body = await page.evaluate(() => (document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 160) : ''));
    console.log('正文：', body);
  } finally {
    await context.close().catch(() => {});
  }
})();
