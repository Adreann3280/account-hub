'use strict';
// Disposable database, synthetic uploads and a headless browser; never calls WeChat or publishing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-forward-http-'));
const base = 'http://127.0.0.1:5197';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=', 'base64');
const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
  env: { ...process.env, AH_PORT: '5197', AH_NO_SEED: '1', AH_DATA_DIR: dataDir, YICHEN_VAULT_DIR: path.join(dataDir, 'vault') },
  stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
child.stdout.on('data', b => { logs += b; }); child.stderr.on('data', b => { logs += b; });
async function request(route, method = 'GET', body) {
  const response = await fetch(base + route, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const json = await response.json(); assert.equal(json.ok, true, json.error); return json;
}
async function upload(id, group, options = {}) {
  const form = new FormData();
  const forward = { parentId: 'fixture-record', group, groups: 2 };
  const body = { source: 'wechat', sourceMsgId: id, sourceChatHash: 'fixture', sourceChat: '测试合并记录',
    title: `第${group}组文案`, desc: `第${group}组文案正文`, contentType: 'video',
    mediaHint: JSON.stringify({ forward, imageChecked: true, ...options.hints }), messageText: '[1] 安全的文案摘要' };
  for (const [key, value] of Object.entries(body)) form.set(key, value);
  form.append('video', new Blob([Buffer.from('0000ftypmp42')], { type: 'video/mp4' }), 'fixture.mp4');
  const uid = String(group).repeat(24);
  form.append('cover', new Blob([png], { type: 'image/png' }), (options.coverUid || uid) + '.png');
  for (const imageUid of options.imageUids || [uid]) form.append('images', new Blob([png], { type: 'image/png' }), imageUid + '.png');
  const response = await fetch(base + '/api/inbox', { method: 'POST', body: form });
  const result = await response.json(); assert.equal(result.ok, true, result.error); return result;
}
(async () => {
  for (let i = 0; i < 100; i++) {
    try { await request('/api/inbox'); break; } catch (_) {}
    if (child.exitCode !== null) throw Error(logs);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const placeholder = await request('/api/inbox', 'POST', { sourceMsgId: 'first', sourceChatHash: 'fixture',
    title: '合并聊天记录待解析', contentType: 'article', notes: '合并记录未就绪，请点开后采集', mediaHint: { forward: { pending: true } } });
  const first = await upload('first', 1);
  assert.equal(first.item.id, placeholder.item.id);
  assert.equal(first.item.desc, '第1组文案正文'); assert.equal(first.item.contentType, 'video');
  assert.ok(first.item.video && first.item.cover && first.item.images.length === 1);
  assert.equal(first.item.mediaHint.forward.pending, undefined);
  assert.equal(first.item.note.includes('未就绪'), false);
  const second = await upload('second', 2);
  assert.notEqual(first.item.id, second.item.id);
  const ids = [first.item.id, second.item.id];
  await request('/api/inbox/' + first.item.id, 'PATCH', { desc: '人工修改的文案', title: '人工标题', accountIds: ['fixture-account'] });
  const retried = await upload('first', 1);
  assert.equal(retried.item.desc, '人工修改的文案'); assert.equal(retried.item.title, '人工标题');
  assert.deepEqual(retried.item.accountIds, ['fixture-account']);
  assert.equal((await request('/api/inbox')).items.length, 2);
  await request('/api/inbox', 'POST', { sourceMsgId: 'legacy', sourceChatHash: 'fixture', title: '聊天记录', desc: '聊天记录', contentType: 'article' });
  const legacy = await upload('legacy', 1);
  assert.equal(legacy.item.desc, '第1组文案正文');
  const original = 'a'.repeat(24), later = 'b'.repeat(24), videoThumb = 'c'.repeat(24);
  await upload('delayed-cover', 1, { coverUid: videoThumb, imageUids: [later], hints: {
    imageOrder: [original, later], coverMessageId: videoThumb, imageUpgrade: { messageIds: [original] } } });
  const filled = await upload('delayed-cover', 1, { coverUid: original, imageUids: [original, later], hints: {
    imageOrder: [original, later], coverMessageId: original } });
  assert.equal(filled.item.cover.name, original + '.png', 'default video frame follows the record cover after it downloads');
  assert.deepEqual(filled.item.images.map(image => image.name), [original + '.png', later + '.png'], 'late images retain record order');
  assert.equal((await request('/api/inbox')).items.length, 4);

  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
    const errors = [], publishing = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (r.method() === 'POST' && /\/api\/(distribute\/run|inbox\/[^/]+\/submit)/.test(r.url())) publishing.push(r.url()); });
    await page.route('**/api/wechat-sync', async route => {
      const response = await route.fetch(); const payload = await response.json();
      payload.sync.lastBatch = { id: 'fixture-batch', completedAt: new Date().toISOString(), itemIds: ids };
      await route.fulfill({ json: payload });
    });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.click('[data-view="inbox"]');
    await page.waitForSelector('[data-material]');
    const tiles = await page.locator('[data-material]').evaluateAll(nodes => nodes.map(n => n.dataset.material));
    assert.deepEqual(tiles.map(key => key.split(':')[0]), [ids[0], ids[0], ids[0], ids[1], ids[1], ids[1]]);
    assert.match(await page.locator('#materialGrid').innerText(), /合并记录 1\/2/);
    assert.match(await page.locator('#materialGrid').innerText(), /合并记录 2\/2/);
    await page.locator(`[data-material="${ids[1]}:article"]`).click();
    await page.locator(`[data-material="${ids[1]}:video"]`).click();
    await page.locator(`[data-material="${ids[1]}:image:${'2'.repeat(24)}"]`).click();
    const received = page.waitForResponse(r => r.url().endsWith('/api/inbox') && r.request().method() === 'POST');
    await page.click('#materialCreate');
    const draft = (await (await received).json()).item;
    assert.equal(draft.source, 'material-box'); assert.equal(draft.desc, '第2组文案正文');
    assert.ok(draft.video && draft.cover); assert.equal(draft.status, 'pending');
    assert.deepEqual(errors, []); assert.deepEqual(publishing, []);
    assert.equal((await request('/api/jobs')).jobs.length, 0);
  } finally { await browser.close(); }

  // 自动补抓（回扫微信目录）已移除：收件箱只处理本次手动上传的文件。
  console.log('PASS: placeholder upgrade, stable retry, edited-copy protection, record order, copy/video/cover draft, no publishing');
})().catch(error => { console.error(error); console.error(logs); process.exitCode = 1; }).finally(async () => {
  if (child.exitCode === null) { const closed = once(child, 'exit'); child.kill(); await closed; }
  const resolved = path.resolve(dataDir);
  if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('ah-forward-http-')) fs.rmSync(resolved, { recursive: true, force: true });
});
