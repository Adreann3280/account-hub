'use strict';
/** 界面回归：截三个视图 + 抓控制台报错 */
const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');
const browserMod = require('../lib/browser');

(async () => {
  const out = path.join(__dirname, '..', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const brow = await chromium.launch({ executablePath: browserMod.EXEC.path, headless: true });
  const page = await brow.newPage({ viewport: { width: 1440, height: 940 } });
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

  await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(out, '01-overview.png') });

  await page.click('[data-view="accounts"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(out, '02-accounts.png') });

  await page.click('.name-group-account');
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(out, '03-drawer.png') });
  await page.keyboard.press('Escape');

  await page.click('[data-view="content"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(out, '04-content.png') });

  // 「环境与设置」页已从导航隐藏（v0.5.2），不再截图

  await page.click('#btnNewAccount');
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, '06-modal.png') });

  console.log('console errors:', errors.length ? JSON.stringify(errors, null, 2) : 'none');
  await brow.close();
})();
