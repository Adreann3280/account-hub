'use strict';
/**
 * 一次性工具：抓取单条作品链接的标题（不登录态渲染）
 * 用法: node scripts/fetch-titles.js urls.txt
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

async function pick(page) {
  return page.evaluate(() => {
    const m = (sel, attr) => {
      const el = document.querySelector(sel);
      return el ? (el.getAttribute(attr) || el.content || el.textContent || '').trim() : '';
    };
    return {
      title: (document.title || '').trim(),
      ogTitle: m('meta[property="og:title"]', 'content'),
      ogDesc: m('meta[property="og:description"]', 'content'),
      desc: m('meta[name="description"]', 'content'),
      h1: (document.querySelector('h1') ? document.querySelector('h1').innerText.trim() : ''),
      bodyLen: (document.body ? document.body.innerText.length : 0),
      bodyHead: (document.body ? document.body.innerText.slice(0, 400) : ''),
      url: location.href,
    };
  });
}

(async () => {
  const file = process.argv[2];
  const urls = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 430, height: 900 },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
  });
  const out = [];
  for (const u of urls) {
    const page = await ctx.newPage();
    let info = { url: u, ok: false };
    try {
      await page.goto(u, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(4000);
      info = Object.assign(info, await pick(page));
      info.ok = true;
    } catch (e) {
      info.error = e.message.slice(0, 160);
    }
    const slug = Buffer.from(u).toString('base64url').slice(0, 24);
    try {
      fs.writeFileSync(path.join(__dirname, '..', 'tmp-titles', slug + '.html'), await page.content());
      await page.screenshot({ path: path.join(__dirname, '..', 'tmp-titles', slug + '.png') });
    } catch (e) { /* ignore */ }
    await page.close().catch(() => {});
    out.push(info);
    console.log(JSON.stringify(info, null, 1));
  }
  fs.writeFileSync(path.join(__dirname, '..', 'tmp-titles', 'result.json'), JSON.stringify(out, null, 2));
  await browser.close();
})();
