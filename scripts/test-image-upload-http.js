'use strict';
// Starts the real HTTP upload stack with a new empty temporary database; never publishes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = path.resolve(__dirname, '..');
const fixture = process.env.AH_RESIZE_FIXTURE;
if (!fixture || !fs.existsSync(fixture)) throw Error('Set AH_RESIZE_FIXTURE to a generated test image, never a user image');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-image-http-'));
const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
  env: { ...process.env, AH_PORT: '5191', AH_DATA_DIR: dataDir, AH_NO_SEED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stdout.on('data', chunk => { logs += chunk; }); child.stderr.on('data', chunk => { logs += chunk; });
const base = 'http://127.0.0.1:5191';
(async () => {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/api/meta'); if (r.ok) break; } catch {}
    if (child.exitCode !== null) throw Error(logs);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const original = fs.readFileSync(fixture);
  assert.ok(original.length > 10 * 1024 * 1024);
  const form = new FormData(); form.set('sourceMsgId', 'isolated-large-image'); form.set('source', 'resize-test'); form.set('contentType', 'imageText');
  form.set('images', new Blob([original]), path.basename(fixture));
  const response = await fetch(base + '/api/inbox', { method: 'POST', body: form });
  const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result));
  const image = result.item.images[0];
  assert.ok(image.imageResize); assert.equal(image.imageResize.originalBytes, original.length);
  assert.ok(fs.statSync(image.path).size <= 10 * 1024 * 1024);
  assert.equal(fs.statSync(image.imageResize.originalPath).size, original.length);
  assert.equal((await fetch(base + image.url)).status, 200);
  const bad = new FormData(); bad.set('sourceMsgId', 'isolated-bad-image');
  bad.set('images', new Blob([Buffer.alloc(10 * 1024 * 1024 + 1)]), 'corrupt.png');
  const badResponse = await fetch(base + '/api/inbox', { method: 'POST', body: bad });
  assert.equal(badResponse.status, 415);
  assert.match((await badResponse.json()).error, /素材内容与文件格式不符/);
  assert.equal((await (await fetch(base + '/api/inbox')).json()).items.length, 1, 'failed conversion must not create draft');
  console.log('PASS HTTP: real Windows resize, draft uses small copy, original preserved, URL available, corrupt image rejected without draft.');
})().catch(error => { console.error(error); console.error(logs); process.exitCode = 1; }).finally(async () => {
  if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  // Only this freshly-created direct child of the system temp directory may be removed.
  if (path.dirname(path.resolve(dataDir)) !== path.resolve(os.tmpdir()) || !path.basename(dataDir).startsWith('ah-image-http-')) throw Error('Unsafe temporary path');
  fs.rmSync(dataDir, { recursive: true, force: true });
});
