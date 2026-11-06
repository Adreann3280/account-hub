'use strict';
/**
 * 星车场后台（admin.xccqc.net）接口侦查
 *
 * 用法：
 *   node scripts/probe-xccqc.js                # 打开登录页，记录全部 xhr/fetch
 *   node scripts/probe-xccqc.js --headed       # 有头，方便手动登录
 *   node scripts/probe-xccqc.js --wait 180000  # 有头模式下等待时长（默认 120s）
 *
 * 输出：logs/xccqc-probe-<ts>.json（全部请求/响应摘要）+ 控制台摘要
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const LOGIN_URL = 'https://admin.xccqc.net/#/login?redirect=%2FliveManage%2FliveList';

const args = process.argv.slice(2);
const headed = args.includes('--headed');
const waitIdx = args.indexOf('--wait');
const waitMs = waitIdx >= 0 ? Number(args[waitIdx + 1]) || 120000 : 120000;

(async () => {
  const outDir = path.join(__dirname, '..', 'logs');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(outDir, `xccqc-probe-${stamp}.json`);

  const browser = await chromium.launch({
    executablePath: EDGE,
    headless: !headed,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    locale: 'zh-CN',
  });
  const page = await ctx.newPage();

  const records = [];
  const byId = new Map();

  page.on('request', (req) => {
    const url = req.url();
    if (!/xccqc\.net/.test(url)) return;
    const rt = req.resourceType();
    if (rt !== 'xhr' && rt !== 'fetch' && rt !== 'document') return;
    const rec = {
      method: req.method(),
      url,
      resourceType: rt,
      headers: req.headers(),
      postData: req.postData() || null,
      startedAt: Date.now(),
    };
    records.push(rec);
    byId.set(req, rec);
  });

  page.on('response', async (res) => {
    const rec = byId.get(res.request());
    if (!rec) return;
    rec.status = res.status();
    rec.respHeaders = res.headers();
    try {
      const ct = res.headers()['content-type'] || '';
      if (ct.includes('json')) {
        const body = await res.text();
        rec.body = body.slice(0, 4000);
      }
    } catch (_) {}
  });

  page.on('console', (m) => {
    if (m.type() === 'error') console.log('[console]', m.text().slice(0, 200));
  });

  console.log('→ 打开', LOGIN_URL);
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('goto:', e.message));
  await page.waitForTimeout(4000);

  if (headed) {
    console.log(`→ 有头模式：请在窗口里手动登录，脚本等待 ${Math.round(waitMs / 1000)}s，期间会持续记录请求`);
    const start = Date.now();
    while (Date.now() - start < waitMs) {
      await page.waitForTimeout(3000);
      const href = page.url();
      if (/liveManage|dashboard|#\/index/.test(href) && !/login/.test(href)) {
        console.log('→ 检测到已离开登录页：', href);
        await page.waitForTimeout(6000);
        break;
      }
    }
  }

  // 页面结构
  const info = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input')].map((el) => ({
      type: el.type,
      placeholder: el.placeholder,
      name: el.name,
    }));
    const buttons = [...document.querySelectorAll('button')].map((el) => el.innerText.trim()).filter(Boolean).slice(0, 20);
    const cookies = document.cookie;
    let ls = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        ls[k] = String(localStorage.getItem(k)).slice(0, 300);
      }
    } catch (_) {}
    return { url: location.href, title: document.title, inputs, buttons, bodyText: document.body.innerText.slice(0, 3000), cookies, ls };
  });

  await page.screenshot({ path: path.join(outDir, `xccqc-login-${stamp}.png`), fullPage: false }).catch(() => {});

  fs.writeFileSync(outFile, JSON.stringify({ info, records }, null, 2), 'utf8');

  console.log('\n=== 页面 ===');
  console.log('title:', info.title, '| url:', info.url);
  console.log('inputs:', JSON.stringify(info.inputs));
  console.log('buttons:', JSON.stringify(info.buttons));
  console.log('cookies:', info.cookies);
  console.log('localStorage keys:', Object.keys(info.ls));

  console.log('\n=== 接口调用 ===');
  for (const r of records.filter((x) => x.resourceType !== 'document')) {
    console.log(`${r.method} ${r.url}  [${r.status || '-'}]`);
    if (r.postData) console.log('   body:', String(r.postData).slice(0, 300));
    if (r.body) console.log('   resp:', String(r.body).replace(/\s+/g, ' ').slice(0, 300));
  }
  console.log('\n写入', outFile);

  await browser.close();
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
