'use strict';
// Temporary database and generated PNG only; no real accounts or publishing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-inbox-media-'));
process.env.AH_DATA_DIR = dataDir;
process.env.YICHEN_VAULT_DIR = path.join(dataDir, 'isolated-vault');
fs.mkdirSync(path.join(dataDir, 'uploads'));
const fixture = path.join(dataDir, 'uploads', 'generated.png');
fs.writeFileSync(fixture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=', 'base64'));
const store = require('../lib/store');
const image = store.createInboxItem({ sourceMsgId: 'image', contentType: 'imageText', title: '已有标题', desc: '已有文案', images: [{ name: 'generated.png', path: fixture, url: '/uploads/generated.png' }] });
const video = store.createInboxItem({ sourceMsgId: 'video', contentType: 'video', title: '视频草稿', mediaHint: { video: { length: 100 } } });
store.createInboxItem({ sourceMsgId: 'article', contentType: 'article', title: '文章草稿' });
store.flush();
const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true, env: { ...process.env, AH_PORT: '5193', AH_NO_SEED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stdout.on('data', b => { logs += b; }); child.stderr.on('data', b => { logs += b; });
const base = 'http://127.0.0.1:5193';
let browser;
const get = async id => (await (await fetch(base + '/api/inbox/' + id)).json()).item;
(async () => {
  for (let i = 0; i < 100; i++) {
    try { if (await get(image.id)) break; } catch {}
    if (child.exitCode !== null) throw Error(logs);
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal((await fetch(base + '/api/ocr/settings')).status, 404);
  assert.equal((await fetch(base + '/api/ocr/test', { method: 'POST' })).status, 404);
  assert.equal((await fetch(base + '/api/inbox/' + image.id + '/ocr', { method: 'POST' })).status, 404);
  const { chromium } = require('playwright-core');
  browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
  const errors = [], requests = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => requests.push(r.url()));
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.click('[data-view="inbox"]');
  await page.waitForSelector('[data-kind="image"] .inbox-card');
  assert.equal(await page.locator('.inbox-section').count(), 3);
  assert.equal(await page.locator('[data-kind="video"] .inbox-card').count(), 1);
  assert.equal(await page.locator('[data-kind="article"] .inbox-card').count(), 1);
  assert.equal(await page.locator('.ocr-settings, .inbox-ocr, [data-act="ocr"], [data-act="use-ocr"]').count(), 0);
  assert.equal(await page.locator('[data-kind="image"] [data-f="title"]').inputValue(), '已有标题');
  assert.equal(await page.locator('[data-kind="image"] [data-f="desc"]').inputValue(), '已有文案');
  await page.locator('[data-kind="video"] [data-f="title"]').fill('视频未保存修改');
  await page.locator('[data-kind="image"] [data-f="title"]').fill('图片分区保存标题');
  await page.click('[data-save-section="image"]');
  await page.waitForFunction(() => document.querySelector('#inboxHint').textContent.includes('已保存本区 1'));
  assert.equal((await get(image.id)).title, '图片分区保存标题');
  assert.equal((await get(image.id)).desc, '已有文案');
  assert.equal((await get(video.id)).title, '视频草稿');
  assert.equal(await page.locator('[data-kind="video"] [data-f="title"]').inputValue(), '视频未保存修改');
  await page.reload({ waitUntil: 'networkidle' });
  await page.click('[data-view="inbox"]');
  await page.waitForSelector('[data-kind="image"] [data-f="title"]');
  assert.equal(await page.locator('[data-kind="image"] [data-f="title"]').inputValue(), '图片分区保存标题');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(requests.some(url => /\/ocr(?:\/|$)|ocr\.space/.test(url)), false);
  assert.deepEqual(errors, []);
  console.log('PASS: recognition UI/API removed, no recognition requests, existing text retained, independent type section saves, reload persistence, mobile width, no page errors.');
})().catch(e => { console.error(e); console.error(logs); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  if (path.dirname(path.resolve(dataDir)) !== path.resolve(os.tmpdir()) || !path.basename(dataDir).startsWith('ah-inbox-media-')) throw Error('Unsafe temporary path');
  fs.rmSync(dataDir, { recursive: true, force: true });
});
