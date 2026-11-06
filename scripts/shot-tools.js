'use strict';
/** 截图「工具箱」视图，用于确认侧边栏入口与卡片布局 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const PORT = process.argv[2] || '5199';

(async () => {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-proxy-server', '--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, locale: 'zh-CN' });
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2500);
  await page.click('.nav-item[data-view="tools"]');
  await page.waitForTimeout(4000);

  const info = await page.evaluate(() => ({
    title: document.getElementById('pageTitle').textContent,
    desc: document.getElementById('pageDesc').textContent,
    visible: !document.getElementById('view-tools').classList.contains('hidden'),
    kpis: ['xcState', 'xcIdentity', 'xcLiveCount', 'xcVideoCount', 'xcNewsCount'].map((id) => {
      const el = document.getElementById(id);
      return id + '=' + (el ? el.textContent.trim() : 'MISSING');
    }),
    cards: [...document.querySelectorAll('#xcToolGrid .tool-card')].map((c) => c.querySelector('h3').innerText.trim()),
    overlow: document.body.scrollWidth > window.innerWidth,
  }));
  console.log(JSON.stringify(info, null, 1));

  const out = path.join(__dirname, '..', 'logs', 'tools-view.png');
  await page.screenshot({ path: out, fullPage: true });
  console.log('截图:', out);
  await browser.close();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
