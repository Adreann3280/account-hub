'use strict';
/* 前端回归：素材箱 → 一键分发
 * 覆盖：① 收件箱素材箱的瓦片可以跨页拖到侧栏「一键分发」，松手即跳转并按类型填入；
 * ② 分发页素材箱抽屉里的瓦片可以拖到封面区 / 图片区，落点决定用途；
 * ③ 人自己改过的文案不会被素材覆盖；④ 瓦片落回素材箱本身不产生任何改动。
 * 跑在静态夹具上，不连真实服务、不写任何数据。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-material-bridge-'));
process.env.AH_DATA_DIR = isolated;

// 一张 1x1 PNG，足够让素材箱识别成图片素材
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const uploads = path.join(isolated, 'uploads');
fs.mkdirSync(uploads, { recursive: true });
fs.writeFileSync(path.join(uploads, 'alpha.png'), PNG);
fs.writeFileSync(path.join(uploads, 'beta.png'), PNG);

const inboxItems = [
  {
    id: 'item-alpha', title: '秋季保养指南', desc: '第一条素材的文案', contentType: 'imageText',
    source: 'wechat', sourceChat: '素材群', createdAt: '2026-11-05T02:00:00.000Z', topics: ['汽车保养'],
    cover: { name: 'alpha.png', url: '/uploads/alpha.png', sizeMB: 0.1 },
    images: [{ name: 'alpha.png', url: '/uploads/alpha.png', sizeMB: 0.1 }],
  },
  {
    id: 'item-beta', title: '二手车避坑清单', desc: '第二条素材的正文', contentType: 'article',
    source: 'wechat', sourceChat: '素材群', createdAt: '2026-11-05T03:00:00.000Z', topics: [],
  },
];

const app = express();
app.get('/api/meta', (req, res) => res.json({ ok: true, platforms: [], engine: null }));
app.get('/api/accounts', (req, res) => res.json({ ok: true, accounts: [] }));
app.get('/api/inbox', (req, res) => res.json({
  ok: true,
  items: inboxItems,
  total: inboxItems.length,
  counts: { total: inboxItems.length, pending: inboxItems.length },
}));
app.get('/api/wechat-sync', (req, res) => res.json({ ok: true, sync: { enabled: false, chat: '', running: false, lastBatch: null } }));
app.get('/api/scheduler/status', (req, res) => res.json({ ok: true, running: false, scheduled: 0 }));
app.use('/uploads', express.static(uploads));
app.use('/api', (req, res) => res.json({
  ok: true, items: [], jobs: [], accounts: [], logs: [], contents: [], top: [], platforms: [], series: [],
  totals: {}, summary: {}, days: 30, total: 0,
}));
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    const dialogs = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
    await page.route('**/*', (route) => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.goto(origin, { waitUntil: 'networkidle' });

    // 素材箱的瓦片在收件箱视图里渲染
    await page.click('[data-view="inbox"]');
    await page.locator('#materialGrid .material-tile').first().waitFor();
    const assetKeys = await page.evaluate(() => window.AccountHubMaterials.list().map((a) => ({ key: a.key, kind: a.kind, title: a.title })));
    assert.ok(assetKeys.length >= 3, '素材箱应有文章 + 图片素材：' + JSON.stringify(assetKeys));
    const imageKey = assetKeys.find((a) => a.kind === 'image').key;
    const articleKeys = assetKeys.filter((a) => a.kind === 'article').map((a) => a.key);
    assert.equal(articleKeys.length, 2, '两条收件内容各有一条文章素材');
    console.log('PASS: 素材箱素材表可被外部读取（' + assetKeys.length + ' 项）。');

    /** 合成一次 HTML5 拖拽：dragstart 在源瓦片上触发，dragenter/dragover/drop 打在目标上 */
    const dragTo = (srcSel, dstSel) => page.evaluate(([src, dst]) => {
      const dt = new DataTransfer();
      const from = document.querySelector(src);
      const to = document.querySelector(dst);
      if (!from || !to) return { error: 'missing element: ' + (!from ? src : dst) };
      from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      for (const type of ['dragenter', 'dragover', 'drop']) {
        to.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      }
      // 真实浏览器在 drop 之后一定会补一个 dragend，拖拽态靠它复原
      from.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return { key: dt.getData('application/x-accounthub-material'), dragging: document.body.classList.contains('is-dragging-material') };
    }, [srcSel, dstSel]);

    const state = () => page.evaluate(() => ({
      type: S.distType,
      title: document.querySelector('#distTitle').value,
      desc: buildDistForm(false).get('desc').trim(),
      topics: document.querySelector('#distTopics').value,
      video: document.querySelector('#distVideo').files.length,
      cover: ['#distCoverPortrait', '#distCoverLandscape']
        .reduce((n, sel) => n + (document.querySelector(sel)?.files.length || 0), 0),
      images: document.querySelector('#distImages').files.length,
      view: S.view,
    }));

    // ① 收件箱素材箱 → 侧栏「一键分发」：图片素材应切成图文并填入图片与标题
    const drop1 = await dragTo(`[data-material="${imageKey}"]`, '.nav-item[data-view="distribute"]');
    assert.equal(drop1.key, imageKey, 'dragstart 应把素材 key 写进 dataTransfer');
    await page.waitForFunction(() => S.distType === 'imageText' && document.querySelector('#distImages').files.length === 1);
    let s = await state();
    assert.equal(s.view, 'distribute', '松手后应跳到一键分发');
    assert.equal(s.images, 1);
    assert.equal(s.title, '秋季保养指南', '标题沿用素材标题');
    assert.equal(s.topics, '汽车保养', '话题沿用素材话题');
    assert.equal(await page.locator('#view-distribute').isHidden(), false);
    console.log('PASS: 图片素材跨页拖入 → 自动切图文 + 填入图片/标题/话题。');

    // ② 文章素材跨页拖入：切纯文章，覆盖的是"素材自己填的值"
    const drop2 = await dragTo(`[data-material="${articleKeys[0]}"]`, '.nav-item[data-view="distribute"]');
    assert.equal(drop2.key, articleKeys[0]);
    await page.waitForFunction(() => S.distType === 'article' && buildDistForm(false).get('desc').trim() === '第一条素材的文案');
    s = await state();
    assert.equal(s.title, '秋季保养指南');
    console.log('PASS: 文章素材跨页拖入 → 切纯文章并填入正文。');

    // ③ 人改过的正文不能被下一条素材盖掉，但标题（仍是素材填的）可以换
    // Native select-all replacement must also replace a body ending in a protected picture.
    await page.fill('#distArticlePreview', '我自己重写的正文');
    assert.equal(await page.evaluate(() => buildDistForm(false).get('desc').trim()), '我自己重写的正文');
    await dragTo(`[data-material="${articleKeys[1]}"]`, '.nav-item[data-view="distribute"]');
    await page.waitForFunction(() => document.querySelector('#distTitle').value === '二手车避坑清单');
    s = await state();
    assert.equal(s.desc, '我自己重写的正文', '人改过的正文必须保留');
    console.log('PASS: 人改过的文案不被素材覆盖。');

    // ④ 分发页素材箱抽屉：拖到封面区 → 封面，拖到图片区 → 追加图文
    await page.click('#btnDistMaterial');
    await page.locator('#distMaterialGrid .dist-material-tile').first().waitFor();
    assert.equal(await page.locator('#btnDistMaterial').getAttribute('aria-expanded'), 'true');
    assert.ok((await page.locator('#distMaterialGrid .dist-material-tile').count()) >= 3);
    const output = process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots');
    fs.mkdirSync(output, { recursive: true });
    await page.locator('#distMaterialBox').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'dist-material-box.png') });
    for (const width of [1100, 900]) {
      await page.setViewportSize({ width, height: 1000 });
      const overflow = await page.locator('#distMaterialBox').evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(overflow, false, '素材箱抽屉在 ' + width + 'px 下不应横向溢出');
    }
    await page.setViewportSize({ width: 1440, height: 1000 });

    await dragTo(`#distMaterialGrid [data-dist-material="${imageKey}"]`, '[data-cover-slot="portrait"]');
    await page.waitForFunction(() => S.distType === 'video' && document.querySelector('#distCoverPortrait').files.length === 1);
    await page.locator('#distCoverPanel').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'dist-material-cover.png') });
    console.log('PASS: 抽屉里的图片拖到竖版封面槽 → 切视频并落进该槽。');

    const beforeImages = (await state()).images;
    await dragTo(`#distMaterialGrid [data-dist-material="${imageKey}"]`, '#distImageBox');
    await page.waitForFunction(
      (n) => S.distType === 'imageText' && document.querySelector('#distImages').files.length === n,
      beforeImages + 1
    );
    console.log('PASS: 抽屉里的图片拖到图片区 → 切图文并追加图片。');

    // ⑤ 落回素材箱本身不产生任何改动
    const before = await state();
    await dragTo(`#distMaterialGrid [data-dist-material="${imageKey}"]`, '#distMaterialGrid');
    await page.waitForTimeout(250);
    assert.deepEqual(await state(), before, '落回素材箱不应改表单');
    console.log('PASS: 瓦片落回素材箱不产生副作用。');

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, [], '全程不应弹确认框');
    assert.equal(await page.evaluate(() => document.body.classList.contains('is-dragging-material')), false);
    console.log('PASS: 无 JavaScript 报错，拖拽态已复原。');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
