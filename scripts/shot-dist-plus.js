'use strict';
/**
 * 分发增强能力界面回归：图文 / 分平台微调 / 定时 / 平台终态列
 * 用法： node scripts/shot-dist-plus.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const browserMod = require('../lib/browser');

const OUT = path.join(__dirname, '..', 'shots');
const S = path.join(__dirname, '..', 'data', 'samples');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const brow = await chromium.launch({ executablePath: browserMod.EXEC.path, headless: true });
  const page = await brow.newPage({ viewport: { width: 1440, height: 1000 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errs.push(m.text());
  });

  await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
  await page.click('[data-view="distribute"]');
  await page.waitForTimeout(600);

  // 定时队列角标
  console.log('队列角标：' + (await page.locator('#distQueueBadge').innerText().catch(() => '?')));

  // 切到图文
  await page.click('#distTypes .mode-card:nth-child(2)');
  await page.waitForTimeout(300);
  const imgBoxVisible = await page.locator('#distImageBox').isVisible();
  const vidBoxVisible = await page.locator('#distVideoBox').isVisible();
  console.log('图文模式：图片框可见=' + imgBoxVisible + ' 视频框可见=' + vidBoxVisible);

  await page.setInputFiles('#distImages', [
    path.join(S, 'cover-3x4.png'),
    path.join(S, 'cover-16x9.png'),
  ]);
  await page.fill('#distTitle', '三个人的小团队怎么管36个账号');
  await page.fill('#distDesc', '这篇讲我们踩过的坑：账号怎么隔离、内容怎么分发、数据怎么回收。');
  await page.fill('#distTopics', '矩阵运营,效率工具');
  await page.waitForTimeout(400);
  console.log('图片提示：' + (await page.locator('#distImagesName').innerText().catch(() => '?')));

  // 只选小红书 + 头条两个账号
  const accs = page.locator('#distAccounts input[type=checkbox]');
  const n = await accs.count();
  for (let i = 0; i < n; i++) {
    const on = await accs.nth(i).isChecked();
    if (on) await accs.nth(i).uncheck();
  }
  await accs.nth(0).check();
  await page.waitForTimeout(200);

  // 预览
  await page.click('#btnDistPreview');
  await page.waitForTimeout(2000);
  const cards = await page.locator('#distPreview .dist-card').count();
  console.log('适配卡片：' + cards + ' 个');
  const before = await page.locator('.dist-adapted-title').first().innerText().catch(() => '');

  // 打开微调并保存
  await page.locator('[data-ov-toggle]').first().click();
  await page.waitForTimeout(300);
  const ovVisible = await page.locator('.dist-override').first().isVisible();
  await page.locator('.dist-override [data-ov-field="title"]').first().fill('微调后的标题（仅这个平台）');
  await page.locator('[data-ov-save]').first().click();
  await page.waitForTimeout(2200);
  const after = await page.locator('.dist-adapted-title').first().innerText().catch(() => '');
  console.log('微调编辑区可见=' + ovVisible + ' | 原名「' + before + '」→ 现名「' + after + '」');
  console.log('微调是否生效：' + (after.includes('微调后的标题') ? '是' : '否'));

  await page.evaluate(() => document.querySelector('#distPreview').scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '20-dist-imagetext-override.png') });

  // 定时提示
  await page.evaluate(() => window.scrollTo(0, 0));
  const when = new Date(Date.now() + 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  const localStr =
    when.getFullYear() + '-' + pad(when.getMonth() + 1) + '-' + pad(when.getDate()) + 'T' + pad(when.getHours()) + ':' + pad(when.getMinutes());
  await page.fill('#distSchedule', localStr);
  await page.dispatchEvent('#distSchedule', 'change');
  await page.waitForTimeout(400);
  console.log('定时提示：' + (await page.locator('#distScheduleHint').innerText().catch(() => '?')));

  await page.evaluate(() => document.querySelector('#distTypes').scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '21-dist-type-schedule.png') });

  console.log('console errors: ' + (errs.length ? JSON.stringify(errs.slice(0, 5)) : 'none'));
  await brow.close();
})();
