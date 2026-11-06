'use strict';
/**
 * 一键分发界面端到端回归（截图为证，不会真正发布）
 * 用法： node scripts/shot-dist.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const browserMod = require('../lib/browser');

const OUT = path.join(__dirname, '..', 'shots');
const SAMPLES = path.join(__dirname, '..', 'data', 'samples');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const brow = await chromium.launch({ executablePath: browserMod.EXEC.path, headless: true });
  const page = await brow.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });

  await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
  await page.click('[data-view="distribute"]');
  await page.waitForTimeout(600);

  // 1) 空表单
  await page.screenshot({ path: path.join(OUT, '10-dist-empty.png') });

  // 2) 填内容 + 选账号
  await page.setInputFiles('#distVideo', path.join(SAMPLES, 'test-vertical.mp4'));
  // 封面是竖版/横版两个槽，3:4 的样图进竖版槽
  await page.setInputFiles('#distCoverPortrait', path.join(SAMPLES, 'cover-3x4.png'));
  await page.fill('#distTitle', '实习生管36个账号是什么体验');
  await page.fill('#distDesc', '三个人的小团队，一天要发 40 条内容。把重复劳动交给工具之后，我终于能按时下班了。');
  await page.fill('#distTopics', '自媒体,矩阵运营,效率工具');
  await page.waitForTimeout(400);

  // 3) 适配预览
  await page.click('#btnDistPreview');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(OUT, '11-dist-preview.png'), fullPage: true });
  const cards = await page.locator('#distPreview .dist-card').count();
  console.log('适配预览卡片：' + cards + ' 个');

  // 4) 执行（默认 preview 模式）
  const runBtn = page.locator('#btnDistRun');
  console.log('开始分发按钮可用：' + (await runBtn.isEnabled()));
  await runBtn.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: path.join(OUT, '12-dist-running.png'), fullPage: true });

  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(1500);
    const state = await page.locator('#distRunState').innerText().catch(() => '');
    if (/完成|已结束|失败/.test(state)) break;
  }
  await page.screenshot({ path: path.join(OUT, '13-dist-result.png'), fullPage: true });
  console.log('运行状态：' + (await page.locator('#distRunState').innerText().catch(() => '?')));

  // 展开步骤 + 现场截图
  const stepBtn = page.locator('[data-steps]').first();
  if (await stepBtn.count()) {
    await stepBtn.click();
    await page.waitForTimeout(1200);
    const imgOk = await page
      .locator('.job-shot img')
      .first()
      .evaluate((el) => (el.complete ? el.naturalWidth > 0 : false))
      .catch(() => false);
    console.log('现场截图可加载：' + imgOk);
    await page.evaluate(() => {
      const el = document.querySelector('.job-shot');
      if (el) el.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, '15-dist-steps.png') });
  }

  // 5) 新建账号：自动识别平台 + 回填名称
  await page.click('#btnNewAccount');
  await page.waitForTimeout(300);
  await page.fill('#fDetect', '抖音 新号测试');
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(OUT, '14-delect-detect.png') });
  const pickActive = await page.locator('.pp.active .pp-name').innerText().catch(() => '(无)');
  const nick = await page.locator('#fNickname').inputValue().catch(() => '');
  console.log('自动识别平台：' + pickActive + ' | 回填名称：' + nick);
  await page.click('#modalCancel');

  console.log('console errors: ' + (errors.length ? JSON.stringify(errors.slice(0, 6), null, 1) : 'none'));
  await brow.close();
})();
