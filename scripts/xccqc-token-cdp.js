'use strict';
/**
 * 从已开放的 Edge 调试端口（CDP）里取星车场后台的 Admin-Token，并写入 data/xccqc.json
 *
 * 用法：node scripts/xccqc-token-cdp.js [http://127.0.0.1:9222]
 *
 * 前提：Edge 以 --remote-debugging-port=<port> 启动（本机由 scripts/start-edge-debug.ps1 负责）。
 * 之所以走 CDP：cookie 是 App-Bound(v20) 加密的，离线解密不可行，必须让 Edge 自己读出来。
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const CRED = path.join(__dirname, '..', 'data', 'xccqc.json');
const SITE = 'https://admin.xccqc.net/';

(async () => {
  const endpoint = process.argv[2] || 'http://127.0.0.1:9222';
  const browser = await chromium.connectOverCDP(endpoint);
  const ctx = browser.contexts()[0];
  if (!ctx) throw new Error('CDP 没有可用的浏览器上下文');

  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto:', e.message));
  await page.waitForTimeout(4000);

  const info = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    cookieLen: document.cookie.length,
    text: document.body.innerText.slice(0, 200),
  }));

  const all = await ctx.cookies();
  const target = all.filter((c) => /xccqc\.net$/.test(c.domain));
  const admin = target.find((c) => c.name === 'Admin-Token');

  console.log('页面:', info.title, '|', info.url);
  console.log('页面文本:', JSON.stringify(info.text.slice(0, 100)));
  console.log('xccqc cookie:', target.map((c) => c.name).join(', ') || '(空)');
  console.log('Admin-Token:', admin ? admin.value.slice(0, 40) + '… (len ' + admin.value.length + ')' : '(未取到)');

  if (admin && admin.value) {
    let prev = {};
    try {
      prev = JSON.parse(fs.readFileSync(CRED, 'utf8'));
    } catch (_) {}
    fs.mkdirSync(path.dirname(CRED), { recursive: true });
    fs.writeFileSync(
      CRED,
      JSON.stringify(Object.assign(prev, { token: admin.value, tokenAt: new Date().toISOString(), tokenSource: 'edge-cdp' }), null, 2),
      { mode: 0o600 }
    );
    try {
      fs.chmodSync(CRED, 0o600);
    } catch (_) {}
    console.log('已写入 data/xccqc.json');
  }

  await browser.close().catch(() => {});
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
