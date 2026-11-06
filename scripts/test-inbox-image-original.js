'use strict';
// Actual HTTP ingestion, generated images and a disposable empty database. Never publishes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright-core');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-original-http-'));
const root = path.resolve(__dirname, '..');
const { probeImage } = require('../lib/media-spec');
function chunk(type, bytes) {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  let crc = 0xffffffff;
  for (const value of data) { crc ^= value; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  const output = Buffer.alloc(bytes.length + 12); output.writeUInt32BE(bytes.length); data.copy(output, 4);
  output.writeUInt32BE((crc ^ 0xffffffff) >>> 0, output.length - 4); return output;
}
function png(width, height) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc((width * 3 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}
const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
  env: { ...process.env, AH_PORT: '5196', AH_NO_SEED: '1', AH_DATA_DIR: dataDir, YICHEN_VAULT_DIR: path.join(dataDir, 'vault') },
  stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stdout.on('data', c => { logs += c; }); child.stderr.on('data', c => { logs += c; });
const base = 'http://127.0.0.1:5196', uid = 'a'.repeat(24);
const read = async id => (await (await fetch(base + '/api/inbox/' + id)).json()).item;
async function upload(width, height, pending, withCover = false) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ sourceMsgId: 'image-original-fixture', sourceChatHash: 'fixture', source: 'wechat',
    sourceChat: 'fixture', contentType: 'video', title: 'Incoming title', desc: 'Incoming copy' })) form.set(key, value);
  form.set('mediaHint', JSON.stringify({ imageChecked: true, ...(pending ? { imageUpgrade: { messageIds: [uid] } } : {}) }));
  form.set('images', new Blob([png(width, height)], { type: 'image/png' }), uid + '.png');
  if (withCover) {
    form.set('cover', new Blob([png(width, height)], { type: 'image/png' }), uid + '.png');
    // 必须用真实 MP4 字节：上传层会读文件头校验格式，全零 buffer 会被判 415。
    form.set('video', new Blob([fs.readFileSync(path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4'))], { type: 'video/mp4' }), 'fixture.mp4');
  }
  const response = await fetch(base + '/api/inbox', { method: 'POST', body: form });
  const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result)); return result;
}
(async () => {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/meta')).ok) break; } catch {}
    if (child.exitCode !== null) throw Error(logs);
    await new Promise(r => setTimeout(r, 100));
  }
  const first = await upload(60, 90, true, true), id = first.item.id, oldPath = first.item.images[0].path;
  await fetch(base + '/api/inbox/' + id, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Manual title', desc: 'Manual copy', accountIds: ['fixture-account'], status: 'editing' }) });
  const upgraded = await upload(480, 720, false);
  assert.equal(upgraded.duplicate, true); assert.equal(upgraded.upgraded, true);
  assert.equal(upgraded.item.id, id); assert.equal(upgraded.item.title, 'Manual title'); assert.equal(upgraded.item.desc, 'Manual copy');
  assert.deepEqual(upgraded.item.accountIds, ['fixture-account']); assert.equal(upgraded.item.images.length, 1);
  assert.equal(probeImage(upgraded.item.images[0].path).width, 480);
  assert.equal(upgraded.item.cover.url, upgraded.item.images[0].url, 'selected cover follows the original image');
  assert.equal(upgraded.item.mediaHint.imageUpgrade, undefined); assert.equal(fs.existsSync(oldPath), true);
  const originalUrl = upgraded.item.images[0].url;
  assert.equal((await fetch(base + originalUrl)).status, 200);
  const fileCount = fs.readdirSync(path.join(dataDir, 'uploads')).length;
  const smaller = await upload(60, 90, true);
  assert.equal(fs.readdirSync(path.join(dataDir, 'uploads')).length, fileCount, 'retry must not accumulate unused thumbnails');
  assert.equal(smaller.item.images[0].url, originalUrl, 'later thumbnail cannot replace original');
  assert.equal(smaller.item.mediaHint.imageUpgrade, undefined, 'later thumbnail cannot mark an available original missing');
  await fetch(base + '/api/inbox/' + id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'submitted' }) });
  await upload(720, 1080, false);
  assert.equal((await read(id)).images[0].url, originalUrl, 'submitted content stays intact');
  assert.equal((await (await fetch(base + '/api/inbox')).json()).items.length, 1);
  console.log('PASS: original upgrades thumbnail and selected cover; copy/accounts preserved; no downgrade, duplicate or submitted-item changes');
  // A resized preview must open/use the retained original when selected as a video cover.
  const current = await read(id);
  await fetch(base + '/api/inbox/' + id, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ images: [{ ...current.images[0], url: first.item.images[0].url,
      imageResize: { originalPath: current.images[0].path } }] }) });
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [], publishing = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (r.method() === 'POST' && /\/api\/(distribute\/run|inbox\/[^/]+\/submit)/.test(r.url())) publishing.push(r.url()); });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.click('[data-view="inbox"]');
    await page.selectOption('#materialScope', 'all');
    const tile = page.locator(`[data-material="${id}:image:${uid}"]`);
    await tile.waitFor();
    assert.equal(await page.locator(`[data-id="${id}"] .inbox-image-grid a`).getAttribute('href'), originalUrl);
    await tile.click();
    await page.locator(`[data-material="${id}:video"]`).click();
    assert.match(await page.locator('#materialSelection').innerText(), /视频封面（默认）/);
    const responsePromise = page.waitForResponse(r => r.url().endsWith('/api/inbox') && r.request().method() === 'POST');
    await page.click('#materialCreate');
    const draft = (await (await responsePromise).json()).item;
    assert.equal(draft.source, 'material-box'); assert.equal(draft.contentType, 'video');
    assert.ok(draft.video && draft.cover); assert.equal(probeImage(draft.cover.path).width, 480);
    assert.equal(draft.status, 'pending'); assert.notEqual(draft.id, id);
    assert.equal((await read(id)).status, 'submitted');
    assert.deepEqual(errors, []); assert.deepEqual(publishing, []);
    assert.equal((await (await fetch(base + '/api/jobs')).json()).jobs.length, 0);
    console.log('PASS UI: original-image links, one image plus one video, automatic original cover, independent draft without publishing');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); console.error(logs); process.exitCode = 1; }).finally(async () => {
  if (child.exitCode === null) { const closed = once(child, 'exit'); child.kill(); await closed; }
  if (path.dirname(dataDir) === path.resolve(os.tmpdir()) && path.basename(dataDir).startsWith('ah-original-http-')) fs.rmSync(dataDir, { recursive: true, force: true });
});
