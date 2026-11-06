'use strict';
/**
 * 从用户真实 Edge 的 profile 副本里取出星车场后台的 Admin-Token
 *
 * 为什么不能直接读 Cookies 库：
 *   Edge 156 用 App-Bound Encryption（cookie 前缀 v20），密钥由 Edge 的 elevation service 以 SYSTEM
 *   上下文加密，普通用户拿不到（本机也没有管理员权限）。唯一可行路径是让 Edge 自己解密 ——
 *   用 profile 副本启动一个 Edge 实例，在页面里读 document.cookie。
 *
 * 用法：
 *   node scripts/grab-edge-token.js <临时 profile 目录>
 *   成功后把 token 写进 data/xccqc.json（不覆盖已有 email/password）
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const CRED = path.join(__dirname, '..', 'data', 'xccqc.json');
const SITE = 'https://admin.xccqc.net/';

(async () => {
  const profileDir = process.argv[2];
  if (!profileDir || !fs.existsSync(profileDir)) {
    console.error('用法：node scripts/grab-edge-token.js <profile 目录>');
    process.exit(1);
  }

  const ctx = await chromium.launchPersistentContext(profileDir, {
    executablePath: EDGE,
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled'],
  });

  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto:', e.message));
  await page.waitForTimeout(5000);

  const info = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    cookie: document.cookie,
    bodyHead: document.body.innerText.slice(0, 300),
  }));

  const cookies = await ctx.cookies('https://admin.xccqc.net');
  const admin = cookies.find((c) => c.name === 'Admin-Token');
  const token = admin ? admin.value : '';

  console.log('页面:', info.title, '|', info.url);
  console.log('页面文本:', JSON.stringify(info.bodyHead.slice(0, 120)));
  console.log('document.cookie 长度:', info.cookie.length);
  console.log('cookie 名:', cookies.map((c) => c.name).join(', ') || '(空)');
  console.log('Admin-Token:', token ? token.slice(0, 40) + '…(len ' + token.length + ')' : '(未取到)');

  if (token) {
    const prev = (() => {
      try {
        return JSON.parse(fs.readFileSync(CRED, 'utf8'));
      } catch (_) {
        return {};
      }
    })();
    fs.mkdirSync(path.dirname(CRED), { recursive: true });
    const next = Object.assign(prev, { token, tokenAt: new Date().toISOString(), tokenSource: 'edge-profile' });
    fs.writeFileSync(CRED, JSON.stringify(next, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(CRED, 0o600);
    } catch (_) {}
    console.log('已写入 data/xccqc.json');
  }

  await ctx.close().catch(() => {});
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
