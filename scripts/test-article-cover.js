'use strict';
// Article cover planner + real cropper on a loopback fixture only. No account service or user data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const policy = require('../public/article-cover');

assert.equal(policy.getRule('yiche').verified, true);
assert.deepEqual(policy.getRule('yiche').slots.map(slot => [slot.id, slot.required]), [['main', true], ['portrait', true]]);
assert.deepEqual(policy.cropFor(1600, 1200, '3:2'), { width: 1600, height: 1067, axis: '上下', percent: 11 });
assert.equal(policy.cropFor(630, 420, '3:2'), null);
assert.equal(policy.cropFor(630, 420, ''), null);
assert.equal(policy.assess('yiche', { main: { width: 630, height: 420 }, portrait: { width: 1200, height: 900 } }).slots[1].state, 'ready', 'the official alternate 4:3 is accepted');
assert.equal(policy.assess('yiche', { main: { file: { name: 'unreadable.jpg' } } }).slots[0].state, 'unreadable');
assert.deepEqual(policy.getRule('autohome').slots.map(slot => [slot.id, slot.ratio, slot.required]), [['main', '4:3', true], ['portrait', '3:4', true]]);
assert.equal(policy.assess('autohome', { main: { width: 640, height: 480, sizeMB: 1 } }).slots[0].belowRecommended, true);
assert.equal(policy.assess('autohome', { main: { width: 960, height: 720, sizeMB: 11 } }).slots[0].state, 'oversize');
assert.equal(policy.assess('autohome', { main: { width: 960, height: 720, sizeMB: 10 } }).slots[0].state, 'oversize', 'official file validator is strict <10MB');
assert.equal(policy.assess('autohome', { main: { file: { size: Math.floor(9.96 * 1024 * 1024), type: 'image/jpeg' }, meta: { width: 960, height: 720, sizeMB: 10 } } }).slots[0].state, 'ready', 'exact file bytes take priority over rounded metadata');
assert.equal(policy.assess('autohome', { portrait: { width: 450, height: 600, sizeMB: 1 } }).slots[1].state, 'undersize');
assert.equal(policy.getRule('toutiao').slots[0].ratio, '113:88');
assert.equal(policy.assess('toutiao', { main: { width: 678, height: 528 } }).slots[0].state, 'ready');
assert.equal(policy.assess('toutiao', { main: { width: 450, height: 350 } }).slots[0].state, 'undersize');
assert.equal(policy.assess('toutiao', { main: { width: 678, height: 528, mimeType: 'image/gif' } }).slots[0].state, 'unsupported');
assert.equal(policy.getRule('zhihu').slots[0].ratio, '', 'article preview thumbnail is not a crop requirement');
assert.equal(policy.assess('zhihu', { main: { width: 800, height: 500, mimeType: 'image/jpeg', sizeMB: 10 } }).slots[0].state, 'ready');
assert.equal(policy.getRule('__proto__').verified, false, 'untrusted IDs cannot resolve Object.prototype');
assert.equal(policy.getRule('unconfigured').slots[0].ratio, '', 'unknown article ratios never inherit video defaults');
const snapshot = { main: { meta: { fileName: 'source.jpg', width: 1600, height: 1200 } } };
const copy = JSON.stringify(snapshot);
assert.equal(policy.assess('yiche', snapshot).slots[0].state, 'crop');
assert.equal(JSON.stringify(snapshot), copy, 'assessing never rewrites input metadata');
const summary = policy.summarize([{ id: 'yiche' }, { id: 'yiche' }, { id: 'unconfigured' }], {});
assert.equal(summary.rows.length, 2, 'one requirement card per platform');
assert.equal(summary.missingRequired.length, 2, 'separate main and portrait requirements');
assert.deepEqual(summary.unresolved, ['unconfigured']);

/* ---- rankSlots：正文配图选题图的推荐算法（纯函数，可脱离浏览器单测） ---- */
const mainSlot = [{ platform: 'yiche', id: 'main', label: '文章封面', ratio: '3:2', ratios: ['3:2'] }];
const dualSlots = ['main', 'portrait'].map(id => ({ platform: 'yiche', ...policy.getRule('yiche').slots.find(slot => slot.id === id) }));
const autoMain = [{ platform: 'autohome', ...policy.getRule('autohome').slots[0] }];
const ttMain = [{ platform: 'toutiao', ...policy.getRule('toutiao').slots[0] }];

const readyRank = policy.rankSlots(mainSlot, [{ index: 0, width: 630, height: 420, mimeType: 'image/png', sizeMB: 1 }]);
assert.equal(readyRank.images[0].readyCount, 1, 'a matching ratio is directly usable');
assert.equal(readyRank.images[0].cropCount, 0);
assert.equal(readyRank.images[0].score, 3);
assert.equal(readyRank.best.index, 0);
assert.equal(policy.imageLabel(readyRank.images[0]), '推荐');

const cropRank = policy.rankSlots(mainSlot, [{ index: 0, width: 1600, height: 1200, mimeType: 'image/png', sizeMB: 2 }]);
assert.equal(cropRank.images[0].readyCount, 0);
assert.equal(cropRank.images[0].cropCount, 1, 'a light crop still counts as a usable slot');
assert.deepEqual(cropRank.images[0].slots[0].crop, { width: 1600, height: 1067, axis: '上下', percent: 11 });
assert.equal(policy.imageLabel(cropRank.images[0]), '推荐 · 需裁剪（上下 约 11%）', 'the tag states what the image itself needs, even when it is the best one');

// 1:1 → 3:2 要裁掉 33%，超出 25% 的"有效裁剪"阈值：不给分，也就不推荐
const heavyRank = policy.rankSlots(mainSlot, [{ index: 0, width: 1000, height: 1000, mimeType: 'image/png', sizeMB: 2 }]);
assert.equal(heavyRank.images[0].cropCount, 0);
assert.equal(heavyRank.images[0].heavyCropCount, 1);
assert.equal(heavyRank.images[0].score, 0);
assert.equal(heavyRank.best, null, 'nothing scores above zero, so nothing is recommended');
assert.equal(heavyRank.topScore, 0, 'a zero top score means "nothing qualifies", not "a tie"');
assert.equal(heavyRank.nearest.index, 0, 'the closest image is still exposed as a hint');
assert.match(policy.imageLabel(heavyRank.images[0]), /^需裁剪（上下 约 33%）$/);

const smallRank = policy.rankSlots(autoMain, [{ index: 0, width: 400, height: 300, mimeType: 'image/png', sizeMB: 0.2 }]);
assert.equal(smallRank.images[0].slots[0].state, 'undersize');
assert.equal(smallRank.best, null);
assert.equal(policy.imageLabel(smallRank.images[0]), '尺寸偏小');

const gifRank = policy.rankSlots(ttMain, [{ index: 0, width: 678, height: 528, mimeType: 'image/gif', sizeMB: 1 }]);
assert.equal(gifRank.images[0].slots[0].state, 'unsupported', 'the platform file-format rule is reused, not re-implemented');
assert.equal(gifRank.best, null);
assert.equal(policy.imageLabel(gifRank.images[0]), '格式不符');

const allBad = policy.rankSlots(autoMain, [
  { index: 0, width: 100, height: 100, mimeType: 'image/png', sizeMB: 0.1 },
  { index: 1, width: 200, height: 150, mimeType: 'image/png', sizeMB: 0.1 },
]);
assert.equal(allBad.best, null);
assert.equal(allBad.nearest.index, 1, 'equally broken images fall back to the larger one');

const tieRank = policy.rankSlots(mainSlot, [
  { index: 0, width: 630, height: 420, mimeType: 'image/png', sizeMB: 1 },
  { index: 1, width: 1260, height: 840, mimeType: 'image/png', sizeMB: 2 },
]);
assert.equal(tieRank.images[0].score, tieRank.images[1].score);
// 并列最高分不能标「推荐」：两张都合格时"推荐"只是"排在第一张"，没有分辨力
assert.equal(tieRank.best, null, 'a tie at the top means no recommendation');
assert.equal(tieRank.topScore, 3, 'a tie is exposed as a positive top score so the UI can name the real reason');
assert.equal(tieRank.nearest.index, 1, 'the closest-image hint falls back to the larger one, focus only');

const dualRank = policy.rankSlots(dualSlots, [
  { index: 0, width: 100, height: 80, mimeType: 'image/png', sizeMB: 0.1 },
  { index: 1, width: 1200, height: 900, mimeType: 'image/png', sizeMB: 1 },
]);
assert.equal(dualRank.images[0].score, 1);
assert.equal(dualRank.images[1].readyCount, 1, '4:3 is accepted by the official portrait alternate');
assert.equal(dualRank.images[1].cropCount, 1);
assert.equal(dualRank.best.index, 1, 'the highest score wins');

const imagesIn = [{ index: 0, width: 630, height: 420, mimeType: 'image/png', sizeMB: 1 }];
const slotsIn = [{ platform: 'yiche', id: 'main', label: '文章封面', ratio: '3:2', ratios: ['3:2'] }];
const inputsBefore = JSON.stringify([imagesIn, slotsIn]);
policy.rankSlots(slotsIn, imagesIn);
assert.equal(JSON.stringify([imagesIn, slotsIn]), inputsBefore, 'ranking never rewrites its inputs');
assert.equal(policy.rankSlots([], imagesIn).best, null);
assert.equal(policy.rankSlots(mainSlot, []).images.length, 0);

// 体积上限必须用精确字节判：四舍五入到 0.1MB 会把 9.96MB（合规）和 20.04MB（超限）说反
const exactBytesRank = policy.rankSlots(autoMain, [{ index: 0, width: 1200, height: 900, mimeType: 'image/jpeg',
  sizeBytes: Math.floor(9.96 * 1024 * 1024), sizeMB: 10 }]);
assert.equal(exactBytesRank.images[0].slots[0].state, 'ready', 'exact bytes win over the rounded MB, same rule as assess');
const oversizeRank = policy.rankSlots(ttMain, [{ index: 0, width: 678, height: 528, mimeType: 'image/jpeg',
  sizeBytes: Math.ceil(20.04 * 1024 * 1024) }]);
assert.equal(oversizeRank.images[0].slots[0].state, 'oversize');

/* 套用前会压缩体积：判定必须知道这件事，否则弹窗说"文件过大"、套用后卡片说"已准备"，两处说反话 */
const autoMainSlot = policy.getRule('autohome').slots[0];
const bigImage = { index: 0, width: 1200, height: 900, mimeType: 'image/jpeg', sizeBytes: 12.5 * 1024 * 1024 };
assert.equal(policy.judgeImageSlot(autoMainSlot, bigImage).state, 'oversize', 'pure layer never assumes it can compress');
assert.equal(policy.judgeImageSlot(autoMainSlot, bigImage, { willShrink: true }).state, 'shrink');
const shrinkRank = policy.rankSlots(autoMain, [bigImage], { willShrink: true });
assert.equal(shrinkRank.images[0].slots[0].state, 'shrink');
assert.equal(shrinkRank.images[0].failedCount, 0, 'an image that gets shrunk is not a failure');
assert.equal(shrinkRank.best.index, 0, 'size alone never disqualifies a recommendation');
assert.equal(policy.imageLabel(shrinkRank.images[0]), '推荐 · 体积 12.5MB，选后会尝试压到 10MB 内（压不下来会提示并保留原图）');
// 格式不符不属于"可压缩"范畴：GIF 只是被当作超限文件才转码，压不下去就保留原图，不能拿它掩盖格式问题
assert.equal(policy.judgeImageSlot(policy.getRule('toutiao').slots[0],
  { index: 0, width: 678, height: 528, mimeType: 'image/gif', sizeBytes: 12 * 1024 * 1024 }, { willShrink: true }).state,
  'unsupported', 'format is still reported even when the file would be compressed');
assert.equal(policy.rankSlots(ttMain, [{ index: 0, width: 678, height: 528, mimeType: 'image/gif',
  sizeBytes: 12 * 1024 * 1024 }], { willShrink: true }).best, null);
// 尺寸不足同样不能被"会压缩"掩盖（压缩只会让像素更小，套用后卡片写的就是"低于最低尺寸"）
assert.equal(policy.judgeImageSlot(autoMainSlot,
  { index: 0, width: 400, height: 300, mimeType: 'image/jpeg', sizeBytes: 12 * 1024 * 1024 }, { willShrink: true }).state,
  'undersize', 'below-minimum is the real blocker once size is solvable, never reported as shrinkable');
assert.equal(policy.judgeImageSlot(autoMainSlot,
  { index: 0, width: 400, height: 300, mimeType: 'image/jpeg', sizeBytes: 12 * 1024 * 1024 }).state,
  'oversize', 'without willShrink the pure layer keeps the old oversize-first order');
assert.equal(policy.rankSlots(autoMain, [{ index: 0, width: 400, height: 300, mimeType: 'image/jpeg',
  sizeBytes: 12 * 1024 * 1024 }], { willShrink: true }).best, null);

// 压缩上限必须和真实执行同源：浏览器只压到 10MB，所以「只有头条（20MB 上限）」的槽位上
// 一张 18MB 的合规 JPEG 照样会被重编码——标签不能说"推荐"却对压缩闭口不提
const ttOnlyShrink = policy.rankSlots(ttMain, [{ index: 0, width: 678, height: 528, mimeType: 'image/jpeg',
  sizeBytes: 18 * 1024 * 1024 }], { willShrink: true, shrinkCapMB: 10 });
assert.equal(ttOnlyShrink.images[0].slots[0].state, 'shrink', 'a 18MB JPEG is re-encoded even though 20MB is allowed');
assert.equal(policy.imageLabel(ttOnlyShrink.images[0]),
  '推荐 · 体积 18.0MB，选后会尝试压到 10MB 内（压不下来会提示并保留原图）');
const ttOnlyHuge = policy.rankSlots(ttMain, [{ index: 0, width: 678, height: 528, mimeType: 'image/jpeg',
  sizeBytes: 25 * 1024 * 1024 }], { willShrink: true, shrinkCapMB: 10 });
assert.match(policy.imageLabel(ttOnlyHuge.images[0]), /体积 25\.0MB，选后会尝试压到 10MB 内/,
  'the promised ceiling is the compression ceiling, never the slot ceiling');
// 上限只按 cap 判，不看槽位：没有 maxMB 的槽位（易车）同样会被重编码
assert.equal(policy.judgeImageSlot(mainSlot[0], { width: 630, height: 420, mimeType: 'image/jpeg',
  sizeBytes: 6 * 1024 * 1024 }, { willShrink: true, shrinkCapMB: 5 }).state, 'shrink');
assert.equal(policy.judgeImageSlot(mainSlot[0], { width: 630, height: 420, mimeType: 'image/jpeg',
  sizeBytes: 6 * 1024 * 1024 }, { willShrink: true }).state, 'ready', '6MB is under the default 10MB cap');
// 上限小于上限时仍然不重编码：没超 cap 的图保持原判
assert.equal(policy.judgeImageSlot(autoMainSlot, { width: 1200, height: 900, mimeType: 'image/jpeg',
  sizeBytes: Math.floor(9.9 * 1024 * 1024) }, { willShrink: true }).state, 'ready');

// 未知规则平台只有"比例待核实"，不能靠它冒充"可直接用"，更不能靠它挑出"推荐"
const unknownSlots = [{ platform: 'baijiahao', id: 'main', label: '文章封面', ratio: '', ratios: [], verified: false }];
const unknownRank = policy.rankSlots(unknownSlots,
  [{ index: 0, width: 100, height: 80, mimeType: 'image/png', sizeBytes: 2048 }]);
assert.equal(unknownRank.images[0].unverifiedCount, 1);
assert.equal(unknownRank.images[0].readyCount - unknownRank.images[0].unverifiedCount, 0, 'nothing is verified for this platform');
assert.equal(unknownRank.constrainedSlotCount, 0, 'an unverified platform contributes no constrained slot');
assert.equal(unknownRank.images[0].constraintScore, 0);
assert.equal(unknownRank.best, null, 'a single image on an unconstrained slot is still not a recommendation');
assert.equal(policy.imageLabel(unknownRank.images[0]), '比例待确认');
// 全是无约束槽位时每张图同分，"推荐"只会退化成"排第一张"，所以一张都不推荐
const unknownPair = policy.rankSlots(unknownSlots, [
  { index: 0, width: 1200, height: 800, mimeType: 'image/png', sizeBytes: 2048 },
  { index: 1, width: 1200, height: 800, mimeType: 'image/png', sizeBytes: 2048 },
]);
assert.deepEqual(unknownPair.images.map(entry => entry.score), [3, 3], 'the score column is identical for both images');
assert.equal(unknownPair.best, null, 'no discriminating evidence, so no recommendation');
assert.equal(unknownPair.nearest.index, 0, 'the nearest hint is only used to focus a tile');
// 混入一个有约束平台后，推荐重新有依据
const mixedRank = policy.rankSlots([...unknownSlots, ...ttMain], [
  { index: 0, width: 678, height: 528, mimeType: 'image/png', sizeBytes: 2048 },
  { index: 1, width: 300, height: 200, mimeType: 'image/png', sizeBytes: 2048 },
]);
assert.equal(mixedRank.constrainedSlotCount, 1);
assert.equal(mixedRank.best.index, 0, 'a constrained slot decides the recommendation, the unverified one does not');
assert.equal(policy.imageLabel(mixedRank.images[0]), '推荐', 'the constrained slot says 可直接用, the unverified one is not counted as a bonus');

// 知乎：verified 但只有 maxMB 一个约束（无比例、无最低尺寸）——最容易退化成"排第一张"的类型
const zhihuMain = [{ platform: 'zhihu', ...policy.getRule('zhihu').slots[0] }];
const zhihuPair = policy.rankSlots(zhihuMain, [
  { index: 0, width: 1200, height: 800, mimeType: 'image/jpeg', sizeBytes: 2 * 1024 * 1024 },
  { index: 1, width: 1600, height: 900, mimeType: 'image/png', sizeBytes: 3 * 1024 * 1024 },
]);
assert.equal(zhihuPair.constrainedSlotCount, 1, 'zhihu only limits the file, but that is still one constrained slot');
assert.deepEqual(zhihuPair.images.map(entry => entry.slots[0].state), ['ready', 'ready']);
assert.equal(zhihuPair.best, null, 'two equally valid images on a single-constraint platform never produce a recommendation');
assert.equal(zhihuPair.topScore, 3, 'both images qualify: the reason is a tie, not "nothing qualifies"');
assert.equal(policy.imageLabel(zhihuPair.images[0]), '可用');

function executable() {
  const directory = path.join(os.homedir(), 'AppData/Local/ms-playwright');
  if (fs.existsSync(directory)) for (const version of fs.readdirSync(directory).filter(name => /^chromium-\d+$/.test(name)).sort().reverse()) {
    for (const variant of ['chrome-win64', 'chrome-win']) {
      const candidate = path.join(directory, version, variant, 'chrome.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
}

(async () => {
  const app = express(), root = path.resolve(__dirname, '..');
  const markup = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const dialog = markup.match(/<dialog class="cover-studio-dialog"[\s\S]*?<\/dialog>/);
  assert.ok(dialog, 'use the existing actual crop dialog');
  app.get('/', (req, res) => res.type('html').send('<!doctype html><meta charset="utf-8"><title>Article cover local test</title>' +
    '<style>body{font:15px sans-serif}.hidden{display:none}dialog{width:740px}canvas{display:block}button{min-height:30px}</style>' +
    '<div id="planner"></div>' + dialog[0] + '<script src="/article-cover.js"></script><script src="/cover-studio.js"></script>'));
  app.use(express.static(path.join(root, 'public')));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: executable(), headless: true });
    const context = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
    const errors = [], writes = [];
    await context.route('**/*', route => {
      if (route.request().method() !== 'GET') writes.push(route.request().url());
      return route.request().url().startsWith(origin + '/') ? route.continue() : route.abort();
    });
    const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 1600; canvas.height = 1200;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#e1d4b8'; ctx.fillRect(0, 0, 1600, 1200);
      ctx.fillStyle = '#173c44'; ctx.font = '100px sans-serif'; ctx.fillText('文章封面测试', 200, 650);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      window.fixtureImage = new File([blob], 'fixture-source.png', { type: 'image/png' });
      window.filesByPlatform = {}; window.chosen = []; window.cropped = []; window.picked = [];
      window.renderPlanner = (articleImages = []) => ArticleCover.render(document.querySelector('#planner'), {
        platforms: [{ id: 'yiche', name: '易车' }, { id: 'toutiao', name: '今日头条' }, { id: 'unconfigured', name: '<img src=x onerror="window.BAD=1">' }],
        covers: filesByPlatform,
        articleImages,
        onChoose: (id, slot) => chosen.push([id, slot]),
        onPickArticle: () => picked.push('fromArticle'),
        onClear: (id, slot) => { delete filesByPlatform[id][slot]; renderPlanner(); },
        onCrop: async (id, slotId, rule) => {
          const file = await CoverStudio.open({ file: fixtureImage, ratio: rule.ratio, title: id + ' ' + slotId + '文章封面' });
          if (!file) return;
          const image = await createImageBitmap(file);
          filesByPlatform[id] ||= {};
          filesByPlatform[id][slotId] = { file, meta: { fileName: file.name, width: image.width, height: image.height } };
          image.close(); cropped.push([id, slotId]); renderPlanner();
        },
      });
      renderPlanner(); renderPlanner();
    });
    assert.equal(await page.locator('[data-article-cover-platform="yiche"] [data-article-cover-slot]').count(), 2);
    // 没有正文配图时：全局按钮存在、带 disabled，并说明该去哪加配图
    assert.equal(await page.locator('[data-article-cover-action="fromArticle"]').count(), 1);
    assert.equal(await page.locator('[data-article-cover-from-article]').isDisabled(), true, 'no article images => the global button is disabled');
    assert.match(await page.locator('#planner .article-cover-toolbar').innerText(), /正文还没有配图/);
    await page.evaluate(() => renderPlanner([{ index: 0, name: 'a.png', width: 1600, height: 1200, mimeType: 'image/png', sizeMB: 1 }]));
    assert.equal(await page.locator('[data-article-cover-from-article]').isDisabled(), false, 'the button enables as soon as the article has images');
    assert.match(await page.locator('[data-article-cover-from-article]').innerText(), /1 张/);
    await page.click('[data-article-cover-from-article]');
    assert.deepEqual(await page.evaluate(() => picked), ['fromArticle'], 'the global action routes to onPickArticle without duplicating handlers');
    await page.evaluate(() => renderPlanner());
    assert.match(await page.locator('[data-article-cover-platform="yiche"]').innerText(), /630×420（3:2）/);
    assert.match(await page.locator('[data-article-cover-platform="yiche"]').innerText(), /3:4 或 4:3/);
    assert.match(await page.locator('[data-article-cover-platform="yiche"]').innerText(), /三图需在平台另行补齐/);
    assert.equal(await page.locator('#planner img').count(), 0, 'platform display names are text, never active HTML');
    assert.equal(await page.evaluate(() => window.BAD), undefined);
    await page.click('[data-article-cover-choose][data-platform="yiche"][data-slot="portrait"]');
    assert.deepEqual(await page.evaluate(() => chosen), [['yiche', 'portrait']], 'repeated render does not duplicate handlers');
    await page.click('[data-article-cover-crop][data-platform="yiche"][data-slot="main"]');
    await page.locator('#coverStudioDialog[open]').waitFor();
    assert.equal(await page.locator('#coverStudioRatios [data-ratio="3:2"]').getAttribute('aria-pressed'), 'true');
    await page.click('#coverStudioApply');
    await page.waitForFunction(() => cropped.length === 1);
    let meta = await page.evaluate(() => filesByPlatform.yiche.main.meta);
    assert.ok(Math.abs(meta.width / meta.height - 1.5) < 0.01, 'real article crop output has the requested 3:2 ratio');
    assert.ok(meta.width <= 1600 && meta.height <= 1200, 'no crop enlarges original image');
    assert.match(meta.fileName, /^cover-3x2-/);
    const mainName = meta.fileName;
    await page.click('[data-article-cover-crop][data-platform="yiche"][data-slot="portrait"]');
    await page.locator('#coverStudioDialog[open]').waitFor();
    assert.equal(await page.locator('#coverStudioRatios [data-ratio="3:4"]').getAttribute('aria-pressed'), 'true');
    await page.click('#coverStudioApply');
    await page.waitForFunction(() => cropped.length === 2);
    meta = await page.evaluate(() => filesByPlatform.yiche.portrait.meta);
    assert.ok(Math.abs(meta.width / meta.height - 0.75) < 0.01);
    assert.equal(await page.evaluate(() => filesByPlatform.yiche.main.meta.fileName), mainName, 'portrait crop preserves independent article main crop');
    assert.equal(await page.locator('[data-article-cover-platform="yiche"] .article-cover-item.ready').count(), 2);
    await page.click('[data-article-cover-clear][data-platform="yiche"][data-slot="portrait"]');
    assert.equal(await page.locator('[data-article-cover-platform="yiche"] .article-cover-item.missing').count(), 1);
    assert.equal(await page.evaluate(() => filesByPlatform.yiche.main.meta.fileName), mainName, 'clearing one slot preserves the other');
    await page.click('[data-article-cover-crop][data-platform="toutiao"][data-slot="main"]');
    await page.locator('#coverStudioDialog[open]').waitFor();
    assert.equal(await page.locator('#coverStudioRatios [data-ratio="113:88"]').getAttribute('aria-pressed'), 'true', 'official article ratio does not silently fall back to a video preset');
    await page.click('#coverStudioApply');
    await page.waitForFunction(() => cropped.length === 3);
    meta = await page.evaluate(() => filesByPlatform.toutiao.main.meta);
    assert.equal(meta.width, 678); assert.equal(meta.height, 528);
    assert.equal(await page.evaluate(() => filesByPlatform.yiche.main.meta.fileName), mainName, 'another platform crop preserves previous platform files');
    await page.evaluate(() => { window.fallbackPromise = CoverStudio.open({ file: fixtureImage, ratio: 'not-a-ratio' }); });
    await page.locator('#coverStudioDialog[open]').waitFor();
    assert.equal(await page.locator('#coverStudioRatios [data-ratio="16:9"]').getAttribute('aria-pressed'), 'true', 'unsupported ratio really selects safe default');
    await page.click('#coverStudioCancel');
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, [], 'article cover planning and cropping never create a job or upload');
    console.log('PASS: article requirements show immediately; sourced dual 易车 slots, recommendations vs minima, unknown-platform honesty, escaped labels, current callbacks, independent 3:2/3:4 JPG crops and clear/cancel isolation. Local test links only.' +
      ' Body-image ranking: ready/crop/undersize/unsupported, >25% crops never recommended, no best when nothing works (topScore 0) or when the top score ties (topScore > 0), recommendation only from constrained verified slots,' +
      ' the shrink ceiling is the real compression cap (a 18MB JPEG is "shrink" even where 20MB is allowed, and the label never promises 20MB), hedged wording for a possible compression failure, a single-constraint zhihu slot never crowns one of several valid images,' +
      ' oversize images marked as "will be compressed" instead of failed while format/minimum-size problems stay failures, inputs untouched; the global 选题图 button is disabled without body images and routes to onPickArticle once.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
