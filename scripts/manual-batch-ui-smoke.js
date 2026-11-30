'use strict';
/* 批次台 UI 冒烟：隔离服务器 5199 + 真 Chromium。跑完不留批次。 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');

const BASE = process.env.AH_UI_BASE || 'http://127.0.0.1:5199';
const OUT = path.join(__dirname, '..', 'artifacts');
const SHOT = path.join(OUT, 'batch-ui-smoke.png');

(async () => {
  if (!EXEC || !EXEC.path) throw new Error('没有可用的 Chromium');
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('dialog', (dialog) => dialog.accept());
  const errors = [];
  page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });

  const checks = [];
  const check = (name, ok, extra) => {
    checks.push({ name, ok, extra });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : ''));
  };

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);

  await page.click('#btnBatchLauncher');
  await page.waitForSelector('#batchWindow:not(.hidden)', { timeout: 5000 });
  check('点击顶部按钮打开小窗', true);

  const before = await page.evaluate(() => document.querySelectorAll('.batch-item').length);

  // 拖入视频：用 input change 走同一条 handleFiles 路径
  await page.setInputFiles('#batchVideoInput', path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4'));
  await page.waitForFunction((n) => document.querySelectorAll('.batch-item').length > n, before, { timeout: 20000 });
  await page.waitForSelector('#batchWindow.batchWindow #batchDetail:not(.hidden)', { timeout: 10000 }).catch(() => {});
  check('拖入视频生成新批次', (await page.locator('.batch-item').count()) === before + 1);

  await page.waitForFunction(() => {
    const video = document.querySelector('#batchVideo');
    return video && video.getAttribute('src') && video.getAttribute('src').includes('/video');
  }, null, { timeout: 20000 });
  const vinfo = await page.evaluate(() => {
    const v = document.querySelector('#batchVideo');
    return { src: v.getAttribute('src'), poster: v.getAttribute('poster'), w: v.videoWidth, h: v.videoHeight };
  });
  check('视频可播放源与海报', !!vinfo.src && !!vinfo.poster, JSON.stringify(vinfo));

  await page.setInputFiles('#batchCoverInput', path.join(__dirname, '..', 'data', 'samples', 'cover-3x4.png'));
  await page.waitForFunction(() => {
    const img = document.querySelector('#batchCoverImg');
    return img && !img.classList.contains('hidden') && img.naturalWidth > 0;
  }, null, { timeout: 15000 });
  check('上传封面并显示', true);

  const firstRow = page.locator('#batchPlatforms .batch-row').first();
  await firstRow.locator('[data-field="title"]').fill('UI冒烟标题');
  await firstRow.locator('[data-field="desc"]').fill('UI冒烟正文 #测试');
  await page.waitForTimeout(1200);
  await page.waitForFunction(() => document.querySelector('#batchSaveState').textContent.includes('已保存'), null, { timeout: 8000 }).catch(() => {});
  check('逐平台文案自动保存', (await page.locator('#batchSaveState').textContent()).includes('已保存'), await page.locator('#batchSaveState').textContent());

  // 平台选择：只留抖音 / B站 / 小红书
  await page.click('#batchManagePlatforms');
  await page.waitForSelector('#batchPlatformModal:not(.hidden)');
  const optionCount = await page.locator('.batch-platform-option').count();
  await page.click('#batchPlatformNone');
  for (const id of ['douyin', 'bilibili', 'xiaohongshu']) {
    await page.locator('.batch-platform-option[data-platform="' + id + '"] input').check();
  }
  await page.click('#batchPlatformApply');
  await page.waitForFunction(() => document.querySelectorAll('#batchPlatforms .batch-row').length === 3, null, { timeout: 8000 });
  check('管理平台：15 个可选、应用后只留 3 行', optionCount === 15 && (await page.locator('#batchPlatforms .batch-row').count()) === 3, 'options=' + optionCount);
  check('平台弹层已关闭', await page.locator('#batchPlatformModal').evaluate((el) => el.classList.contains('hidden')));

  // 校验 tab（link-check 可能尚未就绪，503 也应给出可读错误而不是崩溃）
  await page.click('.batch-tab[data-batch-tab="check"]');
  check('切换到链接校验页', await page.locator('#batchCheckPanel').isVisible());
  await page.fill('#batchCheckText', 'B站 https://www.bilibili.com/video/BV1xx411c7mD');
  await page.click('#batchCheckRun');
  await page.waitForTimeout(1500);
  const checkState = await page.locator('#batchCheckState').textContent();
  check('校验请求有结果或友好错误', !!checkState.trim(), checkState);

  // 拖动小窗
  const head = await page.locator('#batchHead').boundingBox();
  const beforeBox = await page.locator('#batchWindow').boundingBox();
  await page.mouse.move(head.x + 40, head.y + 20);
  await page.mouse.down();
  await page.mouse.move(head.x + 140, head.y + 90, { steps: 8 });
  await page.mouse.up();
  const afterBox = await page.locator('#batchWindow').boundingBox();
  check('拖动小窗位置变化', Math.abs(afterBox.x - beforeBox.x) > 40 || Math.abs(afterBox.y - beforeBox.y) > 30,
    JSON.stringify({ before: beforeBox, after: afterBox }));

  await page.click('.batch-tab[data-batch-tab="batches"]');
  await page.waitForFunction(() => {
    const video = document.querySelector('#batchVideo');
    return video && video.readyState >= 2;
  }, null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(700);
  await page.screenshot({ path: SHOT, fullPage: false });
  await page.locator('#batchPlatforms').scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, 'batch-ui-rows.png'), fullPage: false });

  // 清理：删除 UI 测试批次
  const cleanup = await page.evaluate(async () => {
    const data = await (await fetch('/api/batches')).json();
    const ids = (data.batches || []).map((b) => b.id);
    for (const id of ids) await fetch('/api/batches/' + id, { method: 'DELETE' });
    return ids;
  });
  check('清理测试批次', cleanup.length >= 1, cleanup.length + ' 个');

  await browser.close();
  const failed = checks.filter((item) => !item.ok);
  console.log('\n==== ' + (checks.length - failed.length) + '/' + checks.length + ' 项通过 ====');
  if (errors.length) console.log('页面错误:\n' + errors.join('\n'));
  if (failed.length) process.exitCode = 1;
})().catch((error) => {
  console.error('SMOKE ERROR', error);
  process.exitCode = 1;
});
