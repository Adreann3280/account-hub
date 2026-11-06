'use strict';
/* 前端回归：封面双槽 + 裁剪器（不连真实服务、不写任何数据）
 *
 * 覆盖：
 *   ① 发布界面是「竖版 / 横版」两个槽，不再是一个笼统的封面框
 *   ② 竖版图放进去后，平台路由清单按展示位分配（抖音竖版 / B 站横版）
 *   ③ 用竖版裁出横版：裁剪器出 JPG，宽高是 16:9，且不会放大原图
 *   ④ 手动对调某个平台的封面槽位，规则写进 S.coverRoute 并同步到规格校验
 *   ⑤ 规格面板按槽位分别显示，不再只显示一个"封面"
 *
 * 跑法：node scripts/test-cover-studio.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const core = require('../public/media-spec-core');
const coverResolve = require('../public/cover-resolve');
const { PLATFORMS } = require('../lib/platforms');

const OUT = path.join(__dirname, '..', 'shots');

function executable() {
  const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
  if (fs.existsSync(pw)) {
    for (const d of fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort().reverse()) {
      for (const sub of ['chrome-win64', 'chrome-win']) {
        const p = path.join(pw, d, sub, 'chrome.exe');
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
}

/* ---------- 纯规则断言：竖版/横版该发给谁 ---------- */
assert.equal(coverResolve.autoSlot('douyin'), 'portrait');
assert.equal(coverResolve.autoSlot('channels'), 'portrait');
assert.equal(coverResolve.autoSlot('bilibili'), 'landscape');
assert.equal(coverResolve.autoSlot('toutiao'), 'landscape');
assert.equal(coverResolve.slotOfImage(1080, 1920), 'portrait');
assert.equal(coverResolve.slotOfImage(1920, 1080), 'landscape');
const bothCovers = { portrait: { width: 1080, height: 1920 }, landscape: { width: 1920, height: 1080 } };
assert.equal(coverResolve.resolve(bothCovers, 'douyin', {}).slot, 'portrait');
assert.equal(coverResolve.resolve(bothCovers, 'bilibili', {}).slot, 'landscape');
assert.equal(coverResolve.resolve(bothCovers, 'douyin', { douyin: 'landscape' }).slot, 'landscape', '人为指定优先于平台默认');
const onlyLandscape = { landscape: { width: 1920, height: 1080 } };
assert.equal(coverResolve.resolve(onlyLandscape, 'douyin', {}).fallback, true, '缺竖版时用横版兜底并标记');

/* 逐平台校验只看自己那张：竖图放抖音不该被 B 站比例报错 */
const v = { fileName: 'v.mp4', width: 1080, height: 1920, sizeMB: 20, durationSec: 20 };
const check = core.validateMedia({ video: v, covers: bothCovers, platforms: [{ id: 'douyin', name: '抖音' }, { id: 'bilibili', name: 'B 站' }] });
assert.equal(check.errors.length, 0, '双封面齐备时不该有硬性错误：' + JSON.stringify(check.errors.map(e => e.id)));
assert.deepEqual(check.assignments.douyin.slot, 'portrait');
assert.deepEqual(check.assignments.bilibili.slot, 'landscape');

(async () => {
  const app = express();
  app.use(express.static(path.join(__dirname, '../public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: executable(), headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    const writes = [];
    page.on('pageerror', e => errors.push(e.message));

    const accounts = ['douyin', 'bilibili'].map(id => ({
      id: 'test-' + id,
      platform: id,
      nickname: '测试' + id,
      group: '测试',
      summary: {},
      platformProfile: { id: 'test-' + id, name: '测试' + id },
      createdAt: '2026-11-05',
    }));

    await page.route('**/api/**', route => {
      const req = route.request();
      if (req.method() !== 'GET') writes.push(req.method() + ' ' + req.url());
      const url = new URL(req.url());
      const body = url.pathname === '/api/meta'
        ? { ok: true, platforms: PLATFORMS, mediaSpecs: Object.fromEntries(Object.keys(core.SPECS).map(id => [id, core.specSummary(id)])) }
        : url.pathname === '/api/accounts'
          ? { ok: true, accounts }
          : { ok: true, accounts: [], items: [], jobs: [], total: 0, logs: [], groups: [], series: [], overview: {}, totals: {}, top: [], platforms: [], sync: { enabled: false }, chats: [] };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });

    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => S.meta && S.accounts.length === 2);
    await page.click('[data-view="distribute"]');
    await page.waitForSelector('#distCoverSlots');

    /* ① 两个槽都在，且比例不同 */
    assert.equal(await page.locator('#distCoverSlots [data-cover-slot]').count(), 2, '竖版 + 横版两个槽');
    assert.equal(await page.locator('#distCoverPortrait').count(), 1);
    assert.equal(await page.locator('#distCoverLandscape').count(), 1);
    const ratios = await page.evaluate(() => ({
      portrait: getComputedStyle(document.querySelector('[data-cover-frame="portrait"]')).aspectRatio,
      landscape: getComputedStyle(document.querySelector('[data-cover-frame="landscape"]')).aspectRatio,
    }));
    assert.equal(ratios.portrait.replace(/\s/g, ''), '9/16');
    assert.equal(ratios.landscape.replace(/\s/g, ''), '16/9');
    console.log('PASS ① 发布界面是竖版 / 横版两个槽，框位比例正确');

    // 浏览器解不出这段伪视频，给它一份固定元数据（这里只关心封面链路）
    await page.evaluate(() => { probeVideoFile = async () => ({ fileName: 'v.mp4', width: 1080, height: 1920, durationSec: 20, sizeMB: 20 }); });
    await page.locator('#distVideo').setInputFiles({ name: 'v.mp4', mimeType: 'video/mp4', buffer: Buffer.from('x') });
    await page.waitForFunction(() => S.videoMeta && S.videoMeta.height === 1920);

    /* ② 放竖版图 → 平台路由清单 */
    const portraitPng = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 1080; c.height = 1440;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#f0d9b5'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#8c5a2b'; ctx.font = '120px sans-serif'; ctx.fillText('竖', 380, 760);
      return c.toDataURL('image/png').split(',')[1];
    });
    await page.locator('#distCoverPortrait').setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: Buffer.from(portraitPng, 'base64') });
    await page.waitForFunction(() => S.coversMeta.portrait && S.coversMeta.portrait.width === 1080);
    assert.equal(await page.evaluate(() => document.querySelector('#distCoverSlots [data-cover-slot="portrait"]').classList.contains('has-cover')), true);
    assert.match(await page.locator('[data-cover-name="portrait"]').innerText(), /1080×1440/);

    await page.locator('#distAccounts input[data-acc="test-douyin"]').check();
    await page.locator('#distAccounts input[data-acc="test-bilibili"]').check();
    await page.waitForFunction(() => document.querySelectorAll('#distCoverRoute .cover-route-chip').length === 2);
    const routeText = await page.locator('#distCoverRoute').innerText();
    assert.match(routeText, /抖音[^]*竖版封面/, '抖音走竖版：' + routeText);
    const fallbackChip = page.locator('#distCoverRoute .cover-route-chip.fallback');
    assert.equal(await fallbackChip.count(), 1, '缺横版时只有 B 站一个平台标兜底');
    assert.match(await fallbackChip.innerText(), /B 站[^]*竖版封面/, 'B 站暂时拿竖版兜底并标出来');
    assert.match(routeText, /1 个平台在用另一方向的封面兜底/, '缺图要有汇总提醒：' + routeText);
    await page.screenshot({ path: path.join(OUT, '20-cover-slots.png'), fullPage: true });
    console.log('PASS ② 平台路由清单按展示位分配，缺图时标出兜底');

    /* ③ 用竖版裁出横版 */
    await page.click('#distCoverSlots [data-cover-crop="landscape"]');
    await page.waitForSelector('#coverStudioDialog[open]');
    assert.equal(await page.locator('#coverStudioRatios [data-ratio="16:9"]').count(), 1);
    assert.equal(await page.locator('#coverStudioRatios [data-ratio="16:9"]').getAttribute('aria-pressed'), 'true', '横版槽裁剪默认 16:9');
    await page.screenshot({ path: path.join(OUT, '21-cover-studio.png') });
    await page.click('#coverStudioApply');
    await page.waitForFunction(() => !document.querySelector('#coverStudioDialog').open);
    await page.waitForFunction(() => S.coversMeta.landscape && S.coversMeta.landscape.width > 0);
    const outMeta = await page.evaluate(() => ({ ...S.coversMeta.landscape }));
    assert.equal(outMeta.width, 1080, '1080 宽的竖图裁 16:9 不该被放大到 1920：' + outMeta.width);
    assert.equal(outMeta.height, 608, '16:9 高度应为 608：' + outMeta.height);
    const outName = await page.evaluate(() => document.querySelector('#distCoverLandscape').files[0].name);
    assert.match(outName, /cover-16x9-1080x608\.jpg/, '文件名带比例与像素：' + outName);
    assert.equal(await page.evaluate(() => document.querySelector('#distCoverLandscape').files[0].type), 'image/jpeg');
    assert.equal(await page.locator('#distCoverRoute .cover-route-chip.fallback').count(), 0, '横版补上后不再有兜底提示');
    await page.screenshot({ path: path.join(OUT, '22-cover-cropped.png'), fullPage: true });
    console.log('PASS ③ 竖版裁出横版：' + outName + '（' + outMeta.width + '×' + outMeta.height + '）');

    /* ④ 手动对调平台槽位 */
    await page.click('#distCoverRoute [data-cover-flip="douyin"]');
    await page.waitForFunction(() => S.coverRoute.douyin === 'landscape');
    assert.match(await page.locator('#distCoverRoute [data-cover-flip="douyin"]').innerText(), /横版封面/);
    const assigns = await page.evaluate(() => S.mediaCheck.assignments);
    assert.equal(assigns.douyin.slot, 'landscape', '手动指定要落到规格校验里');
    await page.click('#distCoverRoute [data-cover-flip="douyin"]');
    await page.waitForFunction(() => !S.coverRoute.douyin);
    console.log('PASS ④ 手动对调封面槽位，回到平台默认后自动清除');

    /* ⑤ 规格面板按槽位显示 */
    const chips = await page.locator('#distMediaFiles .media-chip b').allInnerTexts();
    assert.ok(chips.includes('竖版封面') && chips.includes('横版封面'), '规格面板要分槽显示：' + chips.join('/'));
    assert.equal(await page.locator('#distCoverBadge').innerText(), '横竖齐备');
    console.log('PASS ⑤ 规格面板分槽显示，横竖齐备徽标正确');

    assert.deepEqual(errors, [], '不应有页面脚本错误：' + errors.join(' | '));
    assert.deepEqual(writes, [], '本用例不应发起任何写请求：' + writes.join(' | '));
    console.log('\nALL PASS: 封面双槽 + 裁剪器');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
