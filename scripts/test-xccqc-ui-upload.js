'use strict';
/**
 * 星车场视频「页面上传」实测：填标题 → setInputFiles → SDK 上传 VOD → 抓 /v1/video/create → 存草稿 → 抓 replace
 *
 * 目的：
 *   1. 确认 SDK 上传时到底带了什么（对比纯 OSS 上传为什么 VOD 不认）
 *   2. 拿到真实 /v1/video/replace 的请求体，校准 API 引擎字段
 *
 * 用法：node scripts/test-xccqc-ui-upload.js [视频路径]
 * 产出：logs/xccqc-ui-upload-*.png
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const x = require('../lib/xccqc');

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const ROOT = path.resolve(__dirname, '..');

(async () => {
  const file = path.resolve(ROOT, process.argv[2] || 'data/samples/ks-test.mp4');
  const title = '联调测试' + Date.now().toString().slice(-6);
  if (!fs.existsSync(file)) throw new Error('视频不存在: ' + file);
  console.log('上传文件:', path.basename(file), (fs.statSync(file).size / 1048576).toFixed(2) + 'MB', '| 标题:', title);

  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN' });
  const page = await ctx.newPage();

  const netlog = [];
  page.on('request', (r) => {
    const u = r.url();
    if (!/star-admin-api|oss-cn-shanghai|aliyuncs/.test(u)) return;
    const h = r.headers();
    netlog.push({
      m: r.method(),
      u: u.replace(/^https?:\/\//, '').slice(0, 120),
      ct: h['content-type'] || '',
      cb: h['x-oss-callback'] ? 'x-oss-callback' : h['x-oss-callback-var'] ? 'x-oss-callback-var' : '',
      sec: (h['x-oss-security-token'] || h.authorization || '').slice(0, 18),
    });
  });
  const apiCalls = [];
  page.on('response', async (res) => {
    const u = res.url();
    if (!/\/v1\/video\/(create|replace)/.test(u)) return;
    const req = res.request();
    let body = '';
    try {
      body = await res.text();
    } catch (_) {}
    apiCalls.push({ url: u.replace(/^https?:\/\//, ''), reqBody: (req.postData() || '').slice(0, 800), resBody: body.slice(0, 300) });
  });

  // 1) 登录
  await page.goto('https://admin.xccqc.net/#/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);
  const cred = x.readCred();
  await page.fill('input[placeholder*="邮箱"]', cred.email);
  await page.fill('input[placeholder*="密码"]', cred.password);
  await page.click('button:has-text("登")');
  await page.waitForTimeout(7000);
  console.log('登录后:', page.url());

  // 2) 发布页（hash 路由必须整页 reload 才可靠）
  await page.goto('https://admin.xccqc.net/#/video/RelealeVideo', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForSelector('input[accept=".mp4,.flv,.mov"]', { timeout: 40000, state: 'attached' });
  await page.waitForTimeout(2000);
  console.log('发布页就绪');

  // 3) 标题（上传前必须有 ≥6 字，否则 SDK 不会启动）
  await page.fill('input[placeholder*="6 ~ 30个汉字"]', title);
  await page.waitForTimeout(500);

  // 4) 塞文件
  const t0 = Date.now();
  await page.setInputFiles('input[accept=".mp4,.flv,.mov"]', file);
  console.log('已选择文件，等待上传…');

  // 5) 等上传完成（页面出现「上传成功」或 create 返回）
  let done = false;
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(3000);
    const state = await page.evaluate(() => ({
      text: document.body.innerText,
      bodyLen: document.body.innerText.length,
    }));
    if (/上传成功/.test(state.text)) {
      console.log(`上传成功（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      done = true;
      break;
    }
    if (i % 3 === 0) console.log(`  …${(i + 1) * 3}s 仍在进行`);
  }
  if (!done) console.log('未检测到「上传成功」文案，继续尝试后续步骤');

  console.log('\n=== 接口调用 ===');
  apiCalls.forEach((c) => console.log(c.url, '\n  req:', c.reqBody, '\n  res:', c.resBody));

  console.log('\n=== 上传相关请求（前 12 条） ===');
  netlog.slice(0, 12).forEach((n) => console.log(`${n.m} ${n.u} ct=${n.ct.slice(0, 30)} cb=${n.cb} sec=${n.sec}`));

  await page.screenshot({ path: path.join(ROOT, `logs/xccqc-ui-upload-${Date.now()}.png`), fullPage: true });

  // 6) 存草稿（拿到真实 replace 请求体）
  const draftBtn = page.locator('button:has-text("存为草稿")');
  if (await draftBtn.count()) {
    console.log('\n点击「存为草稿」…');
    await draftBtn.first().click().catch((e) => console.log('点击失败:', e.message));
    await page.waitForTimeout(6000);
    const last = apiCalls.filter((c) => /replace/.test(c.url));
    if (last.length) {
      const r = last[last.length - 1];
      console.log('真实 replace 请求体:', r.reqBody);
      console.log('真实 replace 响应 :', r.resBody);
    } else {
      console.log('没有捕获到 replace 请求');
    }
    const toast = await page.evaluate(() => [...document.querySelectorAll('.el-message, .el-message-box__message')].map((e) => e.innerText.trim()).join(' | '));
    console.log('页面提示:', JSON.stringify(toast));
    console.log('页面 URL:', page.url());
  }

  await browser.close();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
