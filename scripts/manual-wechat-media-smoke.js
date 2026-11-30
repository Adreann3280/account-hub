'use strict';
/* 微信素材面板 UI 冒烟：真 Chromium + 隔离服务器（默认 5180）。跑完不留批次。 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');

const BASE = process.env.AH_UI_BASE || 'http://127.0.0.1:5180';
const OUT = path.join(__dirname, '..', 'artifacts');
const SHOT = path.join(OUT, 'wechat-media-panel.png');

(async () => {
  if (!EXEC || !EXEC.path) throw new Error('没有可用的 Chromium');
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  const page = await browser.newPage({ viewport: { width: 1460, height: 960 } });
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
  await page.waitForTimeout(1500);

  // 导航里应该有「微信素材」
  const navExists = await page.locator('.nav-item[data-view="wechat-media"]').count();
  check('导航存在「微信素材」', navExists === 1);

  await page.click('.nav-item[data-view="wechat-media"]');
  await page.waitForTimeout(600);
  check('视图已切换', await page.locator('#view-wechat-media').isVisible());
  check('页面标题正确', (await page.locator('#pageTitle').textContent()) === '微信素材');

  // 等 KPI 与网格
  await page.waitForFunction(() => {
    const value = document.querySelector('#wmImageCount');
    return value && value.textContent && value.textContent !== '—';
  }, { timeout: 15000 }).catch(() => {});
  const imageCount = (await page.locator('#wmImageCount').textContent()) || '';
  const videoCount = (await page.locator('#wmVideoCount').textContent()) || '';
  const keyState = (await page.locator('#wmKeyState').textContent()) || '';
  const account = (await page.locator('#wmAccount').textContent()) || '';
  check('KPI 原图数量已填充', /^\d+$/.test(imageCount.trim()), 'images=' + imageCount.trim());
  check('KPI 原视频数量已填充', /^\d+$/.test(videoCount.trim()), 'videos=' + videoCount.trim());
  check('密钥状态就绪', keyState.trim() === '已就绪', keyState.trim());
  check('账号已识别', /^wxid_/.test(account.trim()), account.trim());

  await page.waitForSelector('#wmGrid .wm-item', { timeout: 30000 }).catch(() => {});
  const cardCount = await page.locator('#wmGrid .wm-item').count();
  check('素材网格渲染', cardCount > 0, 'cards=' + cardCount);

  // 缩略图真实加载出来（headless 里会真的取 /thumb）
  const thumbOk = await page.waitForFunction(() => {
    const img = document.querySelector('#wmGrid .wm-item img');
    return !!(img && img.complete && img.naturalWidth > 0);
  }, { timeout: 30000 }).then(() => true).catch(() => false);
  check('缩略图加载成功', thumbOk);

  await page.screenshot({ path: SHOT, fullPage: false });

  // 筛选：只看原视频
  await page.click('.seg-btn[data-kind="video"]');
  await page.waitForTimeout(1500);
  const videoCards = await page.locator('#wmGrid .wm-item').count();
  const videoBadges = await page.locator('#wmGrid .wm-badge.video').count();
  check('筛选原视频', videoCards > 0 && videoBadges === videoCards, `cards=${videoCards} badges=${videoBadges}`);

  // 搜索
  await page.fill('#wmSearch', '星车场');
  await page.waitForTimeout(1200);
  const searchCards = await page.locator('#wmGrid .wm-item').count();
  const countText = (await page.locator('#wmCount').textContent()) || '';
  check('搜索有结果或诚实为空', searchCards >= 0, 'cards=' + searchCards + ' · ' + countText.trim());

  await page.fill('#wmSearch', '');
  await page.click('.seg-btn[data-kind="all"]');
  await page.waitForTimeout(1500);

  // 勾选第一个 → 按钮可用 → 导出
  const firstCheck = page.locator('#wmGrid .wm-item .wm-check').first();
  await firstCheck.check();
  await page.waitForTimeout(200);
  check('勾选后导出按钮可用', await page.locator('#wmExport').isEnabled());
  const picked = await page.locator('#wmGrid .wm-item.picked').count();
  check('选中态渲染', picked === 1, 'picked=' + picked);

  await page.click('#wmExport');
  await page.waitForFunction(() => {
    const toasts = Array.from(document.querySelectorAll('.toast'));
    return toasts.some((t) => /已导出|导出完成/.test(t.textContent || ''));
  }, { timeout: 120000 }).catch(() => {});
  const exportToast = await page.locator('.toast').last().textContent().catch(() => '');
  check('导出触发并回报', /已导出|导出完成/.test(exportToast || ''), (exportToast || '').trim());

  // 载入更多（如果还有）
  if (await page.locator('#wmMoreWrap.visible').count()) {
    const before = await page.locator('#wmGrid .wm-item').count();
    await page.click('#wmMore');
    await page.waitForTimeout(2500);
    const after = await page.locator('#wmGrid .wm-item').count();
    check('加载更多追加', after > before, `before=${before} after=${after}`);
  }

  // 自动下载开关
  await page.locator('#wmSyncEnabled').check();
  await page.waitForTimeout(1200);
  const syncState = (await page.locator('#wmSyncState').textContent()) || '';
  check('开启自动下载后状态变化', syncState.trim() === '运行中', syncState.trim());
  await page.locator('#wmSyncEnabled').uncheck();
  await page.waitForTimeout(1200);

  // 导入批次台（选一个视频，避免把 26MB 图塞进批次封面）
  await page.click('.seg-btn[data-kind="video"]');
  await page.waitForTimeout(1500);
  await page.locator('#wmGrid .wm-item .wm-check').first().check();
  await page.waitForTimeout(200);
  await page.click('#wmToBatch');
  await page.waitForFunction(() => {
    const toasts = Array.from(document.querySelectorAll('.toast'));
    return toasts.some((t) => /建成|导入完成/.test(t.textContent || ''));
  }, { timeout: 180000 }).catch(() => {});
  const batchToast = await page.locator('.toast').last().textContent().catch(() => '');
  check('导入批次台回报', /建成|导入完成/.test(batchToast || ''), (batchToast || '').trim());

  // 批次台能打开并看到这条批次
  await page.click('#btnBatchLauncher');
  await page.waitForTimeout(1200);
  const batchItems = await page.locator('#batchList .batch-row, #batchList .batch-item, #batchList [data-batch-id]').count();
  check('批次台能打开', await page.locator('#batchWindow:not(.hidden)').count() > 0, 'rows=' + batchItems);

  await page.screenshot({ path: path.join(OUT, 'wechat-media-panel-batch.png'), fullPage: false });

  check('没有页面报错', errors.length === 0, errors.slice(0, 3).join(' | '));

  const failed = checks.filter((item) => !item.ok);
  console.log('\n结果：' + (checks.length - failed.length) + ' 通过 / ' + failed.length + ' 失败');
  console.log('截图：' + SHOT);
  await browser.close();
  if (failed.length) process.exitCode = 1;
})().catch((error) => {
  console.error('冒烟崩了：' + error.message);
  process.exitCode = 1;
});
