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

// 封面规则要和平台清单同步：规则不能指向不存在的平台；可分发平台必须都有封面规则。
// 账号侧新增的平台（qctt/xigua 这类没接分发的）不要求封面规则，避免把账号清单当成发布清单。
const ruleIds = Object.keys(guide.RULES).sort();
const platformIds = PLATFORMS.map(p => p.id).sort();
assert.deepEqual(ruleIds.filter((id) => !platformIds.includes(id)), [], '封面规则里有平台清单中不存在的 id');
assert.deepEqual(
  PLATFORMS.filter((p) => p.publish && !ruleIds.includes(p.id)).map((p) => p.id),
  [],
  '可分发平台都必须有封面规则',
);
assert.deepEqual(guide.cropFor(1920, 1080, '4:3'), { width: 1440, height: 1080, axis: '左右', percent: 25 });
assert.deepEqual(guide.cropFor(1080, 1920, '3:4'), { width: 1080, height: 1440, axis: '上下', percent: 25 });
assert.equal(guide.cropFor(1080, 608, '16:9'), null);
assert.equal(guide.cropFor(null, 1920, '3:4'), null);
assert.deepEqual(guide.assess('bilibili', { width: 1080, height: 1920 }, null).slots.map(s => s.ratio), ['4:3', '16:9']);
assert.equal(guide.assess('unknown', {}, null).slots.length, 0);

// 封面方向必须来自 SPECS：旧版 REFERENCE_RATIOS 把 16:9 同时塞给横/竖两个槽，无法判断"需要横版"。
const req = (id) => guide.requirement(id);
assert.equal(req('baijiahao').direction, 'landscape');
assert.equal(req('baijiahao').primary, '16:9');
assert.deepEqual(req('baijiahao').ratios, ['16:9', '3:4'], '百家号行内是 16:9 + 3:4 两个槽');
assert.equal(req('baijiahao').needsLandscape, true);
assert.equal(req('baijiahao').needsPortrait, true);
assert.equal(req('baijiahao').ratioText, '16:9 + 3:4');
assert.equal(req('yidian').needsLandscape, true, '一点号只给竖版会弹「请选择横版封面」');
assert.equal(req('autohome').needsLandscape, true);
assert.equal(req('autohome').needsPortrait, true, '汽车之家另有 960×1280 竖版槽');
assert.equal(req('dongchedi').direction, 'portrait');
assert.equal(req('dongchedi').primary, '3:4', '懂车帝封面实测 1080×1440（建议 534×712），不是 9:16');
assert.deepEqual(req('dongchedi').ratios, ['3:4']);
assert.equal(req('dongchedi').needsLandscape, false, '懂车帝不得要求横版封面');
assert.equal(req('dongchedi').needsPortrait, true);
// 知乎：封面框随视频画幅（2026-11-14 真机 job_03aa7c034eae 实测）——竖版视频只要求竖版 9:16，
// 不再把用户的竖版原图逼着裁成 16:9 横图；横版视频才要 16:9。
const zhPortrait = guide.requirement('zhihu', { width: 1080, height: 1920 });
assert.equal(zhPortrait.slot, 'portrait');
assert.equal(zhPortrait.ratioText, '9:16');
assert.equal(zhPortrait.needsPortrait, true);
assert.equal(zhPortrait.needsLandscape, false);
const zhLandscape = guide.requirement('zhihu', { width: 1920, height: 1080 });
assert.equal(zhLandscape.slot, 'landscape');
assert.equal(zhLandscape.ratioText, '16:9');
assert.equal(zhLandscape.needsLandscape, true);
assert.equal(zhLandscape.needsPortrait, false);
const zhAssess = guide.assess('zhihu', { width: 1080, height: 1920 }, { width: 1080, height: 1920 });
assert.equal(zhAssess.slots.length, 1, '竖版视频只评估竖版槽');
assert.equal(zhAssess.slots[0].ratio, '9:16');
assert.equal(zhAssess.slots[0].crop, null, '9:16 封面与竖版视频同比例，不该再报裁剪');
const zhOnlyLandscape = guide.selection([{ id: 'zhihu', name: '知乎' }], { landscape: { width: 1920, height: 1080 } }, {}, { width: 1080, height: 1920 });
assert.equal(zhOnlyLandscape.state, 'missing-portrait', '竖版视频 + 只有横版封面 → 提示补竖版');
const zhOnlyPortrait = guide.selection([{ id: 'zhihu', name: '知乎' }], { portrait: { width: 1080, height: 1920 } }, {}, { width: 1080, height: 1920 });
assert.equal(zhOnlyPortrait.state, 'ready', '竖版封面就够用');
assert.equal(req('wechat').known, false, '没有 SPECS 的平台不能假装有封面要求');
for (const id of Object.keys(core.SPECS)) {
  assert.equal(req(id).primary, core.SPECS[id].cover.primary, id + ' 主比例必须与 SPECS 一致');
  assert.equal(req(id).slot, core.coverSlotId(id), id + ' 封面槽位必须与 SPECS 一致');
  assert.deepEqual(req(id).ratios, core.SPECS[id].cover.ratios, id + ' 可选比例必须与 SPECS 一致');
}
for (const id of ['weibo', 'zhihu', 'toutiao']) {
  assert.equal(req(id).followsVideo, true, id + ' 封面框随视频方向');
  assert.deepEqual(req(id).slots.map(s => s.direction + ':' + s.ratio), ['landscape:16:9', 'portrait:9:16'], id + ' 应同时给出横竖两个封面框');
  assert.equal(req(id).needsLandscape, true, id + ' 横版视频需要横封面');
  assert.equal(req(id).needsPortrait, true, id + ' 竖版视频需要竖封面');
}

const rows4 = [
  { id: 'baijiahao', name: '百家号' },
  { id: 'yidian', name: '一点号' },
  { id: 'dongchedi', name: '懂车帝' },
  { id: 'autohome', name: '汽车之家' },
];
const onlyPortrait = guide.selection(rows4, { portrait: { width: 1080, height: 1920 } }, {});
assert.equal(onlyPortrait.state, 'missing-landscape');
assert.deepEqual(onlyPortrait.missingLandscape.map(r => r.platform).sort(), ['autohome', 'baijiahao', 'yidian']);
assert.equal(onlyPortrait.missingPortrait.length, 0, '懂车帝有竖版封面，不该报缺');
const dualOnlyLandscape = guide.selection([
  { id: 'baijiahao', name: '百家号' },
  { id: 'autohome', name: '汽车之家' },
], { landscape: { width: 1920, height: 1080 } }, {});
assert.equal(dualOnlyLandscape.state, 'missing-portrait', '双槽平台只有横版时仍缺 3:4 竖版');
assert.equal(dualOnlyLandscape.missingLandscape.length, 0);
assert.equal(guide.selection(rows4, {}, {}).state, 'empty');
assert.equal(guide.selection(rows4, { portrait: { width: 1080, height: 1920 }, landscape: { width: 1920, height: 1080 } }, {}).state, 'ready');
const dcdOnlyLandscape = guide.selection([{ id: 'dongchedi', name: '懂车帝' }], { landscape: { width: 1920, height: 1080 } }, {});
assert.equal(dcdOnlyLandscape.state, 'missing-portrait');
assert.equal(dcdOnlyLandscape.missingLandscape.length, 0, '懂车帝即使只有横版也不报缺横版');
assert.equal(guide.selection([], {}, {}).state, 'hidden');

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
    const accounts = ['bilibili', 'xiaohongshu', 'douyin', 'baijiahao', 'yidian', 'dongchedi', 'autohome'].map(id => ({ id: 'test-' + id, platform: id, nickname: '测试' + id, group: '测试', summary: {}, platformProfile: { id: 'test-' + id, name: '测试' + id }, createdAt: '2026-11-04' }));
    await page.route('**/api/**', route => {
      const req = route.request();
      // 平台同步是独立的正常业务流：勾选账号就会重算同步计划（纯本地计算），与封面弹窗无关。
      // 这里只关心「封面交互有没有触发同步之外的意外写请求」，所以把同步相关列入白名单。
      const SYNC_WRITES = ['/api/tencent-sync/close', '/api/distribute/sync-plan'];
      if (req.method() !== 'GET' && !SYNC_WRITES.some(p => req.url().endsWith(p))) unexpectedWrites.push(req.method() + ' ' + req.url());
      const url = new URL(req.url());
      const body = url.pathname === '/api/meta' ? { ok: true, platforms: PLATFORMS, mediaSpecs: Object.fromEntries(Object.keys(core.SPECS).map(id => [id, core.specSummary(id)])) }
        : url.pathname === '/api/accounts' ? { ok: true, accounts }
        : { ok: true, accounts: [], items: [], jobs: [], total: 0, logs: [], groups: [], series: [], overview: {}, totals: {}, top: [], platforms: [], sync: { enabled: false }, chats: [] };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'networkidle' });
    console.log('· page loaded');
    await page.waitForFunction(() => S.meta && S.accounts.length === 7);
    await page.click('[data-view="distribute"]');
    // 进入分发视图时，平台同步管理器会主动发 sync-plan（纯本地计算，正常业务写请求），
    // 与「封面弹窗」无关。等这波初始请求过去再开始计数，
    // 否则这个断言测的其实是页面初始化，而不是封面交互。
    await page.waitForTimeout(1500);
    console.log('· distribute view');
    unexpectedWrites.length = 0;
    // 本用例测的是"提示文案与平台需求表"，所以先关掉自动补裁（等价于浏览器没有 canvas 能力时
    // 的降级路径）：否则一放竖版就会自动补出横版，缺向提示根本来不及出现。
    // 自动补裁本身在文末单独验证。
    await page.evaluate(() => { window.__autoCrop = window.CoverStudio.autoCrop; window.CoverStudio.autoCrop = null; });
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
    console.log('· video set');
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
    console.log('· before portrait upload');
    await page.locator('#distCoverPortrait').setInputFiles({ name: 'portrait-cover.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') });
    await page.waitForFunction(() => S.coverMeta && S.coverMeta.width === 1080);
    assert.match(await page.locator('[data-cover-reminder]').innerText(), /当前封面.*B 站/);
    assert.equal((await page.locator('[data-cover-reminder]').innerText()).includes('小红书'), false, 'matching cover does not warn for that platform');
    assert.equal(await page.evaluate(() => S.mediaCheck.blocked), false, 'landscape video can use portrait cover');
    await page.locator('#distAccounts input[data-acc="test-bilibili"]').uncheck();
    assert.equal(await page.locator('[data-cover-reminder]').count(), 0, 'all relevant ratios match, so the reminder clears');

    console.log('· portrait uploaded, clearing');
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

    console.log('· video 720x1280 set');
    // Exercise the existing submit confirmation, dismissing it before any publishing request.
    await page.locator('#distTitle').fill('测试标题');
    // 提交前的确认看的是 distGoal（distMode 只是仍同步写入的旧字段）
    await page.evaluate(() => { setDistGoal('submit'); S.distBusy = false; S.distJob = null; });
    assert.deepEqual(await page.evaluate(() => distGuardReasons()), []);
    let dialogTimer;
    const dialogMessage = new Promise((resolve, reject) => {
      dialogTimer = setTimeout(() => reject(new Error('提交前没有弹出封面确认（缺少 confirm）')), 8000);
      page.once('dialog', async dialog => { clearTimeout(dialogTimer); resolve(dialog.message()); await dialog.dismiss(); });
    });
    const runPromise = page.evaluate(() => runDistribute());
    assert.match(await dialogMessage, /封面.*裁上下约 25%/);
    await runPromise.catch(() => {});

    console.log('· dialog dismissed');
    // ---- 分发前的常驻封面方向提示：只有竖版封面 + 百家号/一点号/懂车帝/汽车之家 ----
    const portraitPng = await page.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 1080; c.height = 1920;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#d9e6ff'; ctx.fillRect(0, 0, c.width, c.height);
      return c.toDataURL('image/png').split(',')[1];
    });
    await page.locator('#distCoverPortrait').setInputFiles({ name: 'portrait-9x16.png', mimeType: 'image/png', buffer: Buffer.from(portraitPng, 'base64') });
    await page.waitForFunction(() => S.coversMeta.portrait && S.coversMeta.portrait.width === 1080);
    for (const id of ['baijiahao', 'yidian', 'dongchedi', 'autohome']) {
      await page.locator(`#distAccounts input[data-acc="test-${id}"]`).check();
    }
    await page.waitForFunction(() => {
      const el = document.querySelector('#distCoverReq');
      return el && !el.hidden && el.dataset.state === 'missing-landscape';
    });
    const banner = page.locator('#distCoverReq');
    const bannerText = await banner.innerText();
    for (const must of ['百家号', '一点号', '汽车之家', '16:9']) assert.ok(bannerText.includes(must), '提示条应包含 ' + must + '：' + bannerText);
    assert.ok(!bannerText.includes('懂车帝'), '懂车帝要竖版且已有竖版封面，不应出现在缺横版清单：' + bannerText);
    console.log('· missing-landscape banner');
    assert.match(bannerText, /竖版封面|兜底/, '要说清会拿竖版兜底以及后果');
    assert.match(bannerText, /自动裁出横版/, '缺横版时要说清执行时会自动裁出：' + bannerText);
    assert.doesNotMatch(bannerText, /按 3:4 居中裁切/, '缺横版时不应拿 3:4 竖槽算裁切');
    assert.equal(await page.locator('#distCoverReqTitle').textContent(), '需要横版封面，当前只有竖版');
    assert.equal(await page.locator('#distCoverReqPlats .cover-req-plat').count(), 3, '缺横版清单只列百家号/一点号/汽车之家');
    assert.equal(await page.locator('#btnDistCoverFix').isVisible(), true);
    assert.equal(await page.locator('#btnDistCoverFix').textContent(), '现场裁出横版');
    // 账号行标签与提示条同源：百家号=横版 16:9 · 竖版 3:4，懂车帝=竖版 3:4
    const bjhRow = await page.locator('#distAccounts input[data-acc="test-baijiahao"]').locator('xpath=ancestor::label').innerText();
    assert.match(bjhRow, /横版 16:9/);
    assert.match(bjhRow, /竖版 3:4/, '百家号行内还有 3:4 竖版槽');
    const dcdRow = await page.locator('#distAccounts input[data-acc="test-dongchedi"]').locator('xpath=ancestor::label').innerText();
    assert.match(dcdRow, /竖版 3:4/);
    // 素材区芯片同步：横版槽标成"3 个平台需要"，而不是不起眼的"未选择"
    const missingChip = page.locator('#distMediaFiles .media-chip.missing-need');
    assert.equal(await missingChip.count(), 1);
    assert.match(await missingChip.innerText(), /横版封面[\s\S]*3 个平台需要/);

    const shotDir = path.join(__dirname, '../data/probe/shots');
    fs.mkdirSync(shotDir, { recursive: true });
    const execCard = page.locator('#distCoverReq').locator('xpath=ancestor::div[contains(@class,"card")][1]');
    await execCard.screenshot({ path: path.join(shotDir, 'console-cover-hint.png') });
    await banner.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shotDir, 'console-cover-hint-page.png') });

    // 一键定位：封面面板高亮，焦点落到横版槽
    await page.locator('#btnDistCoverFix').click();
    assert.equal(await page.locator('#distCoverPanel').evaluate(el => el.classList.contains('cover-req-flash')), true);

    console.log('· fix button clicked');
    // 补一张横版后由"缺"变绿色确认
    const landscapePng = await page.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 1920; c.height = 1080;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#d9f2e4'; ctx.fillRect(0, 0, c.width, c.height);
      return c.toDataURL('image/png').split(',')[1];
    });
    await page.locator('#distCoverLandscape').setInputFiles({ name: 'landscape-16x9.png', mimeType: 'image/png', buffer: Buffer.from(landscapePng, 'base64') });
    await page.waitForFunction(() => S.coversMeta.landscape && S.coversMeta.landscape.width === 1920);
    await page.waitForFunction(() => document.querySelector('#distCoverReq').dataset.state === 'ready');
    assert.match(await banner.innerText(), /齐备/);
    assert.equal(await page.locator('#btnDistCoverFix').isVisible(), false);
    assert.match(await page.locator('#distMediaFiles .media-chip-need').first().innerText(), /个平台需要/);

    // 自动补齐：只留一张竖版时，现场用本地识图取景裁出横版（不联网、不调 API）
    await page.evaluate(() => {
      window.CoverStudio.autoCrop = window.__autoCrop;
      clearCoverSlot('landscape');
    });
    await page.waitForFunction(() => S.coversMeta.landscape && S.coversMeta.landscape.width === 1080 && S.coversMeta.landscape.height === 608);
    const autoName = await page.evaluate(() => document.querySelector('#distCoverLandscape').files[0].name);
    assert.match(autoName, /^portrait-9x16-16x9-1080x608\.jpg$/, '自动裁的图要带来源与输出像素：' + autoName);
    await page.waitForFunction(() => document.querySelector('#distCoverReq').dataset.state === 'ready');
    assert.equal(await page.locator('#btnDistCoverFix').isVisible(), false, '自动补上之后不该再催人补图');
    console.log('PASS 自动补齐：只留竖版时裁出横版 ' + autoName);

    console.log('· landscape uploaded + ready');
    // 反向：只有横版封面时，双槽平台要的是 3:4 竖版，chip 不能拿 16:9 主比例冒充
    // 先清空标题，避免自动预览把"选封面"牵连成一次正常的 /api/distribute/preview 上传。
    await page.locator('#distTitle').fill('');
    await page.evaluate(() => { clearTimeout(S.distAutoTimer); invalidateDistPreview(); });
    await page.locator('#distAccounts input[data-acc="test-douyin"]').uncheck();
    await page.evaluate(() => { window.CoverStudio.autoCrop = null; }); // 这一段测的是缺向提示文案
    await page.locator('#distCoverPortrait').setInputFiles([]);
    await page.waitForFunction(() => !S.coversMeta.portrait && document.querySelector('#distCoverReq').dataset.state === 'missing-portrait');
    const reverseText = await banner.innerText();
    assert.match(reverseText, /竖版 3:4/, '双槽平台缺竖版时应显示 3:4：' + reverseText);
    assert.match(reverseText, /自动裁出竖版/);
    assert.doesNotMatch(reverseText, /按 16:9 居中裁切/, '缺竖版时不应拿横版比例算裁切');
    assert.equal(await page.locator('#distCoverReqPlats .cover-req-plat').count(), 3, '缺竖版清单：百家号/懂车帝/汽车之家');

    await page.evaluate(() => { S.distType = 'imageText'; renderMediaReport(); notifyCoverGuidance(); });
    assert.equal(await page.locator('#distCoverReq').isVisible(), false, '图文分发不提示视频封面');
    assert.equal(await page.locator('[data-cover-reminder]').count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpectedWrites, []);
    console.log('PASS: no persistent cover instructions; operation-only crop reminders; file/account changes; matching-ratio silence; no repeated passive alerts; submit reminder; no live APIs or publishing.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
