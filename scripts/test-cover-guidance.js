'use strict';
// Static UI + intercepted APIs only. No account/profile/store or publishing code is used.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const express = require('express');
const { chromium } = require('playwright-core');
const guide = require('../public/cover-guidance');
const core = require('../public/media-spec-core');
const { PLATFORMS } = require('../lib/platforms');

assert.deepEqual(Object.keys(guide.RULES).sort(), PLATFORMS.map(p => p.id).sort());
assert.deepEqual(guide.cropFor(1920, 1080, '4:3'), { width: 1440, height: 1080, axis: '左右', percent: 25 });
assert.deepEqual(guide.cropFor(1080, 1920, '3:4'), { width: 1080, height: 1440, axis: '上下', percent: 25 });
assert.equal(guide.cropFor(1080, 608, '16:9'), null);
assert.equal(guide.cropFor(null, 1920, '3:4'), null);
assert.deepEqual(guide.assess('bilibili', { width: 1080, height: 1920 }, null).slots.map(s => s.ratio), ['4:3', '16:9']);
assert.equal(guide.assess('unknown', {}, null).slots.length, 0);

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

(async () => {
  const app = express();
  app.use(express.static(path.join(__dirname, '../public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: executable(), headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    const unexpectedWrites = [];
    page.on('pageerror', e => errors.push(e.message));
    const accounts = ['bilibili', 'xiaohongshu', 'douyin'].map(id => ({ id: 'test-' + id, platform: id, nickname: '测试' + id, group: '测试', summary: {}, platformProfile: { id: 'test-' + id, name: '测试' + id }, createdAt: '2026-11-04' }));
    await page.route('**/api/**', route => {
      const req = route.request();
      // 平台同步是独立的正常业务流：勾选账号就会重算同步计划并刷新，与封面弹窗无关。
      // 这里只关心「封面交互有没有触发同步之外的意外写请求」，所以把同步相关列入白名单。
      const SYNC_WRITES = ['/api/tencent-sync/close', '/api/distribute/sync-plan', '/api/platform-sync/refresh'];
      if (req.method() !== 'GET' && !SYNC_WRITES.some(p => req.url().endsWith(p))) unexpectedWrites.push(req.method() + ' ' + req.url());
      const url = new URL(req.url());
      const body = url.pathname === '/api/meta' ? { ok: true, platforms: PLATFORMS, mediaSpecs: Object.fromEntries(Object.keys(core.SPECS).map(id => [id, core.specSummary(id)])) }
        : url.pathname === '/api/accounts' ? { ok: true, accounts }
        : { ok: true, accounts: [], items: [], jobs: [], total: 0, logs: [], groups: [], series: [], overview: {}, totals: {}, top: [], platforms: [], sync: { enabled: false }, chats: [] };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => S.meta && S.accounts.length === 3);
    await page.click('[data-view="distribute"]');
    // 进入分发视图时，平台同步管理器会主动发 refresh / sync-plan（正常业务写请求），
    // 与「封面弹窗」无关。等这波初始请求过去再开始计数，
    // 否则这个断言测的其实是页面初始化，而不是封面交互。
    await page.waitForTimeout(1500);
    unexpectedWrites.length = 0;
    await page.evaluate(() => { S.distAccountIds = []; renderDistAccounts(); revalidateMedia(); });
    assert.equal(await page.locator('#distCoverGuidance, #distCoverRulesDetails').count(), 0);
    assert.equal(await page.locator('#distCoverSlots #distCoverPortrait').count(), 1, '封面拆成竖版/横版两个槽');
    assert.equal(await page.locator('[data-cover-reminder]').count(), 0, 'no reminder before an operation');
    assert.equal((await page.locator('#view-distribute').innerText()).includes('横竖视频与封面展示位分别判断'), false);

    // Browser codec availability varies; stub only its metadata probe, exercising real file-change events.
    // Container probing is covered with synthetic MP4/PNG files in test-media-spec.js.
    await page.evaluate(() => {
      probeVideoFile = async file => file ? { fileName: file.name, ...JSON.parse(await file.text()), sizeMB: 1 } : null;
    });
    async function video(width, height) {
      return { name: width + 'x' + height + '.mp4', mimeType: 'video/mp4', buffer: Buffer.from(JSON.stringify({ width, height, durationSec: 30 })) };
    }
    await page.locator('#distVideo').setInputFiles(await video(1280, 720));
    try { await page.waitForFunction(() => S.videoMeta && S.videoMeta.width === 1280, null, { timeout: 12000 }); }
    catch (e) { console.log('Metadata probe failed', errors); throw e; }
    assert.equal(await page.locator('[data-cover-reminder]').count(), 0, 'no irrelevant warning without target accounts');
    await page.locator('#distAccounts input[data-acc="test-bilibili"]').check();
    await page.waitForSelector('[data-cover-reminder]');
    assert.match(await page.locator('[data-cover-reminder]').innerText(), /B 站.*25%/);
    await page.locator('#distAccounts input[data-acc="test-xiaohongshu"]').check();
    assert.match(await page.locator('[data-cover-reminder]').innerText(), /小红书.*裁左右/);
    assert.equal(await page.locator('[data-cover-reminder]').count(), 1, 'replace earlier reminder rather than stacking warnings');
    await page.evaluate(() => revalidateMedia());
    assert.equal(await page.locator('[data-cover-reminder]').count(), 1, 'passive validation does not add reminders');
    assert.equal(await page.evaluate(() => S.mediaCheck.blocked), false);

    const image = await page.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 1080; c.height = 1440;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#f3d4a4'; ctx.fillRect(0, 0, c.width, c.height);
      return c.toDataURL('image/png').split(',')[1];
    });
    await page.locator('#distCoverPortrait').setInputFiles({ name: 'portrait-cover.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
    await page.waitForFunction(() => S.coverMeta && S.coverMeta.width === 1080);
    assert.match(await page.locator('[data-cover-reminder]').innerText(), /当前封面.*B 站/);
    assert.equal((await page.locator('[data-cover-reminder]').innerText()).includes('小红书'), false, 'matching cover does not warn for that platform');
    assert.equal(await page.evaluate(() => S.mediaCheck.blocked), false, 'landscape video can use portrait cover');
    await page.locator('#distAccounts input[data-acc="test-bilibili"]').uncheck();
    assert.equal(await page.locator('[data-cover-reminder]').count(), 0, 'all relevant ratios match, so the reminder clears');

    await page.locator('#distCoverPortrait').setInputFiles([]);
    await page.locator('#distVideo').setInputFiles(await video(720, 1280));
    await page.waitForFunction(() => S.videoMeta && S.videoMeta.width === 720 && !S.coverMeta);
    assert.match(await page.locator('[data-cover-reminder]').innerText(), /裁上下约 25%/);
    await page.locator('#distAccounts input[data-acc="test-xiaohongshu"]').uncheck();
    await page.locator('#distAccounts input[data-acc="test-douyin"]').check();
    assert.equal((await page.locator('[data-cover-reminder]').innerText()).includes('小红书'), false);
    await page.evaluate(() => { S.coversMeta.portrait = { fileName: 'unreadable.png' }; syncPrimaryCover(); revalidateMedia(); notifyCoverGuidance(); });
    assert.match(await page.locator('[data-cover-reminder]').innerText(), /无法读取封面尺寸/);
    await page.evaluate(() => { S.coversMeta.portrait = null; syncPrimaryCover(); revalidateMedia(); });

    // Exercise the existing submit confirmation, dismissing it before any publishing request.
    await page.locator('#distTitle').fill('测试标题');
    await page.evaluate(() => { S.distMode = 'submit'; S.distBusy = false; S.distJob = null; });
    assert.deepEqual(await page.evaluate(() => distGuardReasons()), []);
    const dialogMessage = new Promise(resolve => page.once('dialog', async dialog => { resolve(dialog.message()); await dialog.dismiss(); }));
    await page.evaluate(() => runDistribute());
    assert.match(await dialogMessage, /封面.*裁上下约 25%/);
    await page.evaluate(() => { S.distType = 'imageText'; renderMediaReport(); notifyCoverGuidance(); });
    assert.equal(await page.locator('[data-cover-reminder]').count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpectedWrites, []);
    console.log('PASS: no persistent cover instructions; operation-only crop reminders; file/account changes; matching-ratio silence; no repeated passive alerts; submit reminder; no live APIs or publishing.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
