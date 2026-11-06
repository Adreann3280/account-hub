'use strict';
/* 临时截图脚本：拍「一键分发」页面，用于排版对比 */
const { chromium } = require('playwright-core');

(async () => {
  const exe = 'C:\\Users\\79869\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe';
  const browser = await chromium.launch({ executablePath: exe });
  const widths = [
    { w: 1440, h: 900, tag: 'wide' },
    { w: 1280, h: 800, tag: 'narrow' },
  ];
  for (const { w, h, tag } of widths) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `shots/dist-${tag}-top.png` });
    await page.screenshot({ path: `shots/dist-${tag}-full.png`, fullPage: true });
    // 量一下几个关键区块的盒子，便于判断留白/对齐
    const boxes = await page.evaluate(() => {
      const out = {};
      for (const id of ['view-distribute', 'distContent', 'distTypes', 'distVideoBox', 'distTitle', 'distDesc', 'distAccounts', 'distPreview', 'distModes', 'distRun']) {
        const el = document.getElementById(id);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        out[id] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      }
      out.dpr = window.devicePixelRatio;
      out.scrollW = document.documentElement.scrollWidth;
      out.innerW = window.innerWidth;
      return out;
    });
    console.log(tag, JSON.stringify(boxes));
    if (errors.length) console.log(tag, 'ERRORS', errors);
    await page.close();
  }
  await browser.close();
})();
