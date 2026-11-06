'use strict';
/**
 * 星车场视频发布页结构探测（注入 token cookie，跳过登录）
 *
 * 用法：node scripts/probe-xccqc-video-page.js
 * 产出：logs/xccqc-video-page-*.png + 控制台 dump（inputs / 按钮 / 关键文案）
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const x = require('../lib/xccqc');

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));

(async () => {
  const token = await x.ensureToken();
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN' });
  await ctx.addCookies([
    { name: 'Admin-Token', value: token, domain: 'admin.xccqc.net', path: '/', httpOnly: false, secure: false },
  ]);
  const page = await ctx.newPage();

  const reqs = [];
  page.on('request', (r) => {
    const u = r.url();
    if (/star-admin-api|aliyuncs|video2/.test(u)) reqs.push({ m: r.method(), u, hasCallback: !!(r.headers()['x-oss-callback'] || r.headers()['x-oss-callback-var']) });
  });

  await page.goto('https://admin.xccqc.net/#/video/RelealeVideo', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(4000);

  // cookie 注入经常被守卫拒掉（读得到 token 但 user/info 判无效），兜底走 UI 登录
  if (/\/login/.test(page.url())) {
    console.log('token 注入未通过守卫，改走 UI 登录');
    const cred = x.readCred();
    await page.fill('input[placeholder*="邮箱"]', cred.email);
    await page.fill('input[placeholder*="密码"]', cred.password);
    await page.click('button:has-text("登")');
    await page.waitForTimeout(6000);
    if (/\/login/.test(page.url())) throw new Error('登录失败：' + page.url());
    console.log('登录成功:', page.url());
    // 登录后要先跑完 getInfo → addRoutes，动态路由没注册前 goto 发布页会白屏
    await page.waitForSelector('.el-menu, .sidebar-container, .app-container', { timeout: 40000 }).catch(() => {});
    await page.waitForTimeout(4000);
    console.log('菜单已渲染，当前:', page.url());
    await page.goto('https://admin.xccqc.net/#/video/RelealeVideo', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(10000);
  }

  const dump = await page.evaluate(() => {
    const q = (sel) => [...document.querySelectorAll(sel)];
    return {
      url: location.href,
      title: document.title,
      inputs: q('input').map((e) => ({ type: e.type, ph: e.placeholder, accept: e.accept, cls: String(e.className).slice(0, 60), visible: !!(e.offsetWidth || e.offsetHeight) })),
      texts: q('.el-form-item__label').map((e) => e.innerText.trim()),
      buttons: q('button').map((e) => e.innerText.trim()).filter(Boolean),
      uploadArea: q('.el-upload').map((e) => e.innerText.trim().slice(0, 80)),
      bodyHead: document.body.innerText.slice(0, 600),
    };
  });

  console.log('URL:', dump.url);
  console.log('title:', dump.title);
  console.log('\n表单 label:', JSON.stringify(dump.texts));
  console.log('\n按钮:', JSON.stringify(dump.buttons));
  console.log('\ninput:', JSON.stringify(dump.inputs, null, 1));
  console.log('\n上传区:', JSON.stringify(dump.uploadArea));
  console.log('\n页面文本:', JSON.stringify(dump.bodyHead.slice(0, 400)));

  const outDir = path.join(__dirname, '..', 'logs');
  fs.mkdirSync(outDir, { recursive: true });
  const shot = path.join(outDir, `xccqc-video-page-${Date.now()}.png`);
  await page.screenshot({ path: shot, fullPage: true });
  console.log('\n截图:', shot);
  console.log('请求数:', reqs.length);
  console.log(JSON.stringify(reqs.slice(0, 12), null, 1));

  await browser.close();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
