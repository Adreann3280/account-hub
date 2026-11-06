'use strict';
/** 排查发布页白屏：记录所有请求的失败/非 200 与 console 错误 */
const fs = require('fs');
const { chromium } = require('playwright-core');
const x = require('../lib/xccqc');

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));

(async () => {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN' });
  const page = await ctx.newPage();

  const bad = [];
  const cons = [];
  page.on('requestfailed', (r) => bad.push({ fail: r.failure() && r.failure().errorText, url: r.url().slice(0, 140) }));
  page.on('response', (r) => {
    if (r.status() >= 400) bad.push({ status: r.status(), url: r.url().slice(0, 140) });
  });
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') cons.push(m.type() + ': ' + m.text().slice(0, 200));
  });
  page.on('pageerror', (e) => cons.push('pageerror: ' + e.message.slice(0, 300)));

  await page.goto('https://admin.xccqc.net/#/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  const cred = x.readCred();
  await page.fill('input[placeholder*="邮箱"]', cred.email);
  await page.fill('input[placeholder*="密码"]', cred.password);
  await page.click('button:has-text("登")');
  await page.waitForTimeout(8000);
  console.log('登录后 URL:', page.url());

  await page.goto('https://admin.xccqc.net/#/video/RelealeVideo', { waitUntil: 'domcontentloaded' });
  // hash 路由靠 hashchange 驱动，goto 不一定触发；整页 reload 最可靠（此时 cookie 已在）
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(3000);
    const len = await page.evaluate(() => {
      const app = document.getElementById('app');
      return { appLen: app ? app.innerHTML.length : -1, bodyLen: document.body.innerText.length, url: location.href };
    });
    console.log(`[${(i + 1) * 3}s]`, JSON.stringify(len));
    if (len.bodyLen > 50) break;
  }

  console.log('\n失败/异常请求:', JSON.stringify(bad.slice(0, 20), null, 1));
  console.log('\nconsole:', JSON.stringify(cons.slice(0, 15), null, 1));

  const dump = await page.evaluate(() => {
    const q = (sel) => [...document.querySelectorAll(sel)];
    return {
      inputs: q('input').map((e) => ({ type: e.type, ph: e.placeholder, accept: e.accept, vis: !!(e.offsetWidth || e.offsetHeight) })),
      labels: q('.el-form-item__label').map((e) => e.innerText.trim()),
      buttons: q('button').map((e) => e.innerText.trim()).filter(Boolean),
      uploads: q('.el-upload').map((e) => e.innerText.trim().slice(0, 100)),
      text: document.body.innerText.slice(0, 800),
    };
  });
  console.log('\n=== 页面结构 ===');
  console.log('labels:', JSON.stringify(dump.labels));
  console.log('buttons:', JSON.stringify(dump.buttons));
  console.log('inputs:', JSON.stringify(dump.inputs, null, 1));
  console.log('uploads:', JSON.stringify(dump.uploads));
  console.log('text:', JSON.stringify(dump.text));

  await page.screenshot({ path: 'logs/xccqc-blank.png', fullPage: true });
  await browser.close();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
