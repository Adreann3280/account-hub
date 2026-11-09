'use strict';

// Static app plus local HTTP fixtures only. Never start the live service or open real accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-images-ui-'));
process.env.AH_DATA_DIR = isolated;
const { PLATFORMS } = require('../lib/platforms');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const file = name => ({ name, url: '/uploads/' + name, sizeMB: 0.1 });
const accounts = [{ id: 'article-fixture', platform: 'toutiao', platformName: '今日头条', nickname: '文章测试账号', loginState: 'logged_in', summary: {} }];
const inbox = [
  { id: 'seed-article', contentType: 'article', title: '带图文章', desc: '正文第一段。\n正文第二段。', status: 'pending', source: 'local', accountIds: [], topics: [], images: [file('first.png'), file('second.png')] },
  { id: 'image-source', contentType: 'imageText', title: '额外图片', desc: '', status: 'pending', source: 'local', accountIds: [], topics: [], images: [file('third.png')] },
];
const app = express();
app.use(express.json());
app.patch('/api/inbox/:id', (req, res) => {
  const item = inbox.find(row => row.id === req.params.id);
  Object.assign(item, req.body);
  res.json({ ok: true, item });
});
app.get('/uploads/:name', (req, res) => res.type('png').send(png));
app.use('/api', (req, res) => {
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/inbox') return res.json({ ok: true, items: inbox, total: inbox.length });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { enabled: false, running: false, chat: '', lastBatch: null } });
  res.json({ ok: true, items: [], accounts: [], jobs: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

async function requestForm(request) {
  return new Response(request.postDataBuffer(), { headers: { 'content-type': request.headers()['content-type'] } }).formData();
}

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1460, height: 1050 } });
    const errors = [], creates = [], sends = [], cache = new Map();
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await context.route('**/api/distribute/media', async route => {
      const form = await requestForm(route.request()), mediaId = 'article-media-' + cache.size;
      cache.set(mediaId, form);
      await route.fulfill({ json: { ok: true, mediaId } });
    });
    await context.route('**/api/distribute/preview', async route => {
      const json = (route.request().headers()['content-type'] || '').includes('application/json');
      const body = json ? route.request().postDataJSON() : Object.fromEntries(await requestForm(route.request()));
      const form = json ? cache.get(body.mediaId) : await requestForm(route.request());
      const images = form ? form.getAll('images').map(image => ({ name: image.name, sizeMB: 0.1 })) : [];
      await route.fulfill({ json: { ok: true, contentType: body.contentType, images, mediaErrors: [], items: JSON.parse(body.accountIds || '[]').map(id => ({ accountId: id, accountName: accounts[0].nickname, platform: 'toutiao', platformName: '今日头条', title: body.title, desc: body.desc, topics: [], warnings: [], blocked: false, limits: {}, charCount: {} })) } });
    });
    await context.route('**/api/distribute/run', async route => {
      sends.push(await requestForm(route.request()));
      await route.fulfill({ json: { ok: false, error: 'This fixture never publishes' } });
    });
    await context.route('**/api/inbox', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const form = await requestForm(route.request()); creates.push(form);
      const item = { id: 'created-article', title: form.get('title'), desc: form.get('desc'), contentType: form.get('contentType'), status: 'pending', source: 'material-box', accountIds: [], topics: [], images: form.getAll('images').map(image => file(image.name)) };
      inbox.unshift(item);
      await route.fulfill({ json: { ok: true, item } });
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="inbox"]');
    await page.locator('[data-kind="article"] [data-id="seed-article"]').waitFor();
    assert.equal(await page.locator('[data-kind="image"] [data-id="seed-article"]').count(), 0);
    assert.match(await page.locator('[data-id="seed-article"] .inbox-image-block').innerText(), /文章配图/);

    await page.click('[data-view="distribute"]');
    await page.check('input[name="distType"][value="article"]');
    await page.check('[data-acc="article-fixture"]');
    await page.fill('#distTitle', '文章标题'); await page.fill('#distArticlePreview', '正文第一段。\n正文第二段。');
    await page.setInputFiles('#distImages', { name: 'first.png', mimeType: 'image/png', buffer: png });
    await page.setInputFiles('#distImages', { name: 'second.png', mimeType: 'image/png', buffer: png });
    assert.equal(await page.evaluate(() => S.distType), 'article');
    assert.equal(await page.locator('#distImageBox').isVisible(), true);
    assert.match(await page.locator('#distImagesLabel').innerText(), /文章配图（可在正文中调整位置）/);
    await page.waitForFunction(() => document.querySelectorAll('#distImagesPreview img').length === 2 && [...document.querySelectorAll('#distImagesPreview img')].every(image => image.naturalWidth > 0));
    assert.deepEqual(await page.locator('#distImages').evaluate(input => [...input.files].map(file => file.name)), ['first.png', 'second.png']);
    await page.click('[data-remove-dist-image="0"]');
    await page.setInputFiles('#distImages', { name: 'first.png', mimeType: 'image/png', buffer: png });
    assert.deepEqual(await page.locator('#distImages').evaluate(input => [...input.files].map(file => file.name)), ['second.png', 'first.png']);
    const imageKey = await page.evaluate(() => window.AccountHubMaterials.list().find(asset => asset.name === 'third.png').key);
    await page.evaluate(key => fillDistFromMaterial(key, 'auto'), imageKey);
    assert.equal(await page.evaluate(() => S.distType), 'article', 'adding a material image must not turn an article into imageText');
    assert.deepEqual(await page.locator('#distImages').evaluate(input => [...input.files].map(file => file.name)), ['second.png', 'first.png', 'third.png']);
    const snapshot = await page.evaluate(() => {
      const video = new DataTransfer(), cover = new DataTransfer();
      video.items.add(new File(['old video'], 'unrelated.mp4')); cover.items.add(new File(['old cover'], 'unrelated-cover.png'));
      document.querySelector('#distVideo').files = video.files; document.querySelector('#distCoverPortrait').files = cover.files;
      const form = buildDistForm(true);
      return { type: form.get('contentType'), images: form.getAll('images').map(file => file.name), video: form.has('video'), cover: form.has('coverPortrait') };
    });
    assert.deepEqual(snapshot, { type: 'article', images: ['second.png', 'first.png', 'third.png'], video: false, cover: false });
    await page.evaluate(() => previewDistribute(true));
    assert.match(await page.locator('#distPreview').innerText(), /文章.*配图 3 张/);
    if (process.env.AH_TEST_OUTPUT_DIR) {
      fs.mkdirSync(process.env.AH_TEST_OUTPUT_DIR, { recursive: true });
      await page.locator('#distImageBox').screenshot({ path: path.join(process.env.AH_TEST_OUTPUT_DIR, 'article-images.png') });
    }
    await page.evaluate(bytes => handleDroppedFiles([
      new File(['同批文章标题\n同批文章正文。'], 'together.txt', { type: 'text/plain' }),
      new File([new Uint8Array(bytes)], 'fourth.png', { type: 'image/png' }),
    ]), [...png]);
    assert.equal(await page.evaluate(() => S.distType), 'article');
    assert.equal(await page.evaluate(() => buildDistForm(true).get('desc').trim()), '同批文章正文。');
    assert.deepEqual(await page.locator('#distImages').evaluate(input => [...input.files].map(file => file.name)), ['second.png', 'first.png', 'third.png', 'fourth.png'], 'dropping text plus images keeps existing images and appends the new selection in order');
    console.log('PASS: article image chooser, append/remove/order/preview, material-image addition, and clean article payload.');

    await page.click('[data-view="inbox"]');
    await page.setInputFiles('#materialFiles', [
      { name: 'local-article.txt', mimeType: 'text/plain', buffer: Buffer.from('本地文章正文。') },
      { name: 'first.png', mimeType: 'image/png', buffer: png },
      { name: 'second.png', mimeType: 'image/png', buffer: png },
    ]);
    await page.waitForFunction(() => document.querySelector('#materialSelectedCount').textContent.includes('3'));
    await page.click('#materialCreate');
    await page.locator('[data-kind="article"] [data-id="created-article"]').waitFor();
    assert.equal(creates[0].get('contentType'), 'article');
    assert.deepEqual(creates[0].getAll('images').map(image => image.name), ['first.png', 'second.png']);
    const card = page.locator('[data-id="created-article"]');
    await card.locator('[data-select-name-group]').check(); await card.locator('[data-acc="article-fixture"]').check();
    await card.locator('[data-act="stage"]').click();
    await page.waitForFunction(() => S.distType === 'article' && document.querySelector('#distImages').files.length === 2);
    assert.deepEqual(await page.locator('#distImages').evaluate(input => [...input.files].map(file => file.name)), ['first.png', 'second.png']);
    assert.equal(await page.locator('#distVideo').evaluate(input => input.files.length), 0);
    console.log('PASS: local article plus images stays article through draft creation, inbox section and distribution basket.');

    const popupEvent = page.waitForEvent('popup');
    await page.locator('#distAccounts [data-platform-window="toutiao"]').first().click();
    const popup = await popupEvent; popup.on('pageerror', error => errors.push(error.message));
    await popup.waitForLoadState();
    await popup.waitForFunction(() => document.querySelectorAll('#media img').length === 2 && !document.querySelector('#sendPreview').disabled);
    assert.deepEqual(await popup.locator('#media figcaption').allTextContents(), ['1. first.png · 1 KB · 下载原图', '2. second.png · 1 KB · 下载原图']);
    assert.equal(await popup.evaluate(() => !!(document.querySelector('#previewDesc').compareDocumentPosition(document.querySelector('#media')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
    await page.click('[data-remove-dist-image="0"]');
    assert.deepEqual(await page.evaluate(() => distributionWindows.get('toutiao').form.getAll('images').map(file => file.name)), ['first.png', 'second.png'], 'popup snapshot retains its original ordered images after edits in the main window');
    await page.click('[data-remove-dist-image="0"]');
    assert.equal(await page.evaluate(() => S.distType), 'article', 'removing the final optional image keeps the article identity');
    assert.equal(await page.locator('#distImagesPreview').isHidden(), true);
    assert.equal(await page.evaluate(() => buildDistForm(true).getAll('images').length), 0);
    if (process.env.AH_TEST_OUTPUT_DIR) await popup.screenshot({ path: path.join(process.env.AH_TEST_OUTPUT_DIR, 'article-popup.png') });
    assert.equal(sends.length, 0);
    assert.deepEqual(errors, []);
    console.log('PASS: article popup renders images after body and retains an immutable ordered image snapshot; no publishing requests.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    const target = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(target.startsWith(temporaryRoot) && path.basename(target).startsWith('ah-article-images-ui-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
