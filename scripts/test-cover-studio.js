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
assert.equal(coverResolve.resolve(onlyLandscape, 'douyin', {}).fallback, false, '缺竖版时用横版兜底并标记');
assert.equal(coverResolve.autoSlot('toutiao', { width: 1080, height: 1920 }), 'portrait', '头条竖版视频的封面框是竖版');
assert.equal(coverResolve.autoRatio('toutiao', { width: 1080, height: 1920 }), '9:16', '头条竖版视频用 9:16 封面');
assert.equal(coverResolve.autoSlot('toutiao', { width: 1920, height: 1080 }), 'landscape', '头条横版视频仍用横版');
assert.equal(coverResolve.autoSlot('bilibili', { width: 1080, height: 1920 }), 'landscape', 'B 站封面位不随视频方向');
assert.equal(coverResolve.resolve(bothCovers, 'toutiao', {}, { width: 1080, height: 1920 }).slot, 'portrait', '头条竖版视频拿竖封面');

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
      const url = new URL(req.url());
      // Sync planning is a read-only POST, performed when account selection
      // changes. Keep all actual account/publishing mutations forbidden.
      if (url.pathname === '/api/distribute/sync-plan' && req.method() === 'POST') {
        const ids = req.postDataJSON().accountIds || [];
        return route.fulfill({ json: { ok: true, plan: { requestedAccountIds: ids, directAccountIds: ids, covered: [], unknown: [], conflicts: [] } } });
      }
      if (req.method() !== 'GET') writes.push(req.method() + ' ' + req.url());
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

    /* ② 只放竖版 → 勾了要横版的平台后自动裁出横版 */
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
    // 还没勾任何平台：不知道要不要横版，就先不凭空裁一张
    assert.equal(await page.evaluate(() => document.querySelector('#distCoverLandscape').files.length), 0, '没有要横版的平台时不该自动裁');

    await page.locator('#distAccounts input[data-acc="test-douyin"]').check();
    await page.locator('#distAccounts input[data-acc="test-bilibili"]').check();
    await page.waitForFunction(() => document.querySelectorAll('#distCoverRoute .cover-route-chip').length === 2);
    // B 站要横版、当前只有竖版 → 本地识图取景现场裁一张，不用回去另找图
    await page.waitForFunction(() => S.coversMeta.landscape && S.coversMeta.landscape.width > 0);
    const autoMeta = await page.evaluate(() => ({ ...S.coversMeta.landscape }));
    assert.equal(autoMeta.width, 1080, '1080 宽的竖图不该被放大：' + autoMeta.width);
    assert.equal(autoMeta.height, 608, '16:9 高度应为 608：' + autoMeta.height);
    const autoName = await page.evaluate(() => document.querySelector('#distCoverLandscape').files[0].name);
    assert.match(autoName, /^portrait-16x9-1080x608\.jpg$/, '自动裁的图名要带来源与像素：' + autoName);
    const routeText = await page.locator('#distCoverRoute').innerText();
    assert.match(routeText, /抖音[^]*竖版封面/, '抖音走竖版：' + routeText);
    assert.equal(await page.locator('#distCoverRoute .cover-route-chip.empty').count(), 0, '自动补上后不该再有缺口');
    assert.equal(await page.locator('#distCoverBadge').innerText(), '横竖齐备', '自动补齐后徽标要变成横竖齐备');
    await page.screenshot({ path: path.join(OUT, '20-cover-slots.png'), fullPage: true });
    console.log('PASS ② 只放竖版时，勾选要横版的平台后自动裁出横版 ' + autoName);

    /* ③ 想自己重裁：清掉自动生成的那张，再进裁剪器手动裁一张 */
    await page.click('#distCoverSlots [data-cover-clear="landscape"]');
    await page.waitForFunction(() => !S.coversMeta.landscape);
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
    assert.equal(await page.locator('#distCoverRoute .cover-route-chip.empty').count(), 0, '横版补上后不再有兜底提示');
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

    /* ⑥ 本地识图取景：主体偏下时，自动裁的横版要把主体框进来，而不是居中硬裁 */
    assert.equal(await page.evaluate(() => typeof (window.CoverFocus && window.CoverFocus.pickFrame)), 'function', '识图引擎要真的加载到页面里');
    const framed = await page.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 1080; c.height = 1920;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#808080'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#c79170'; ctx.fillRect(300, 1500, 480, 320); // 主体偏下
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const file = new File([blob], 'subject.png', { type: 'image/png' });
      const made = await window.CoverStudio.autoCrop(file, '16:9');
      return {
        name: made.file.name, outW: made.plan.outW, outH: made.plan.outH,
        sy: made.plan.sy, sw: made.plan.sw, improved: !!(made.focus && made.focus.improved),
        summary: made.focus ? window.CoverFocus.describe(made.focus) : '',
      };
    });
    assert.equal(framed.outW, 1080, '不放大：' + JSON.stringify(framed));
    assert.equal(framed.outH, 608, '16:9 → 1080×608：' + framed.outH);
    assert.equal(framed.sw, 1080, '竖图裁横版：宽度铺满、只在上下滑动');
    assert.equal(framed.improved, true, '主体明显偏下时要挪窗口：' + JSON.stringify(framed));
    assert.ok(framed.sy > 0, '窗口要往下移：' + framed.sy);
    assert.match(framed.summary, /向下偏移/, '取景说明要讲清往哪挪：' + framed.summary);
    assert.ok(framed.sy <= 1500 && framed.sy + 608 >= 1820, '主体要完整落在窗口里：sy=' + framed.sy);
    console.log('PASS ⑥ 识图取景把偏下的主体框进横版：' + framed.summary + '（sy=' + framed.sy + '）');

    assert.deepEqual(errors, [], '不应有页面脚本错误：' + errors.join(' | '));
    assert.deepEqual(writes, [], '本用例不应发起任何写请求：' + writes.join(' | '));
    console.log('\nALL PASS: 封面双槽 + 裁剪器');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
