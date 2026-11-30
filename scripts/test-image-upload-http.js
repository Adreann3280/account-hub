'use strict';
// Starts the real HTTP upload stack with a new empty temporary database; never publishes.
// The 2099 schedule keeps the job inert: only the resize/validation path is exercised.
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
const accountId = 'fixture-image-account';
fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ version: 1,
  accounts: [{ id: accountId, platform: 'toutiao', nickname: 'Synthetic resize fixture',
    fingerprint: require('../lib/fingerprint').buildFingerprint(accountId) }],
  contents: [], metrics: [], logs: [], jobs: [], ipLabels: {}, accountMerges: [] }));
const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
  env: { ...process.env, AH_PORT: '5191', AH_DATA_DIR: dataDir, AH_NO_SEED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stdout.on('data', chunk => { logs += chunk; }); child.stderr.on('data', chunk => { logs += chunk; });
const base = 'http://127.0.0.1:5191';
const runForm = () => {
  const form = new FormData();
  form.set('contentType', 'imageText'); form.set('title', '大图缩放隔离验证');
  form.set('desc', '隔离验证用的图文内容，只写入本地临时目录，不会发布到任何平台。');
  form.set('accountIds', JSON.stringify([accountId])); form.set('topics', JSON.stringify(['隔离验证']));
  form.set('mode', 'fill'); form.set('scheduledAt', '2099-12-31T12:30:00+08:00');
  return form;
};
const json = async route => (await fetch(base + route)).json();
(async () => {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/api/meta'); if (r.ok) break; } catch {}
    if (child.exitCode !== null) throw Error(logs);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const original = fs.readFileSync(fixture);
  assert.ok(original.length > 10 * 1024 * 1024);
  const form = runForm();
  form.set('images', new Blob([original]), path.basename(fixture));
  const response = await fetch(base + '/api/distribute/run', { method: 'POST', body: form });
  const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result));
  const job = (await json('/api/jobs/' + result.jobId)).job;
  assert.equal(job.status, 'scheduled');
  const image = job.content.images[0];
  assert.equal(image.imageResize, undefined, '正文图不再走 10MB 缩图');
  assert.ok(image.imageNormalize, '正文图应记录统一化信息');
  assert.equal(image.imageNormalize.originalBytes, original.length);
  assert.ok(image.imageNormalize.bytes <= 10 * 1024 * 1024);
  assert.ok(Math.max(image.imageNormalize.width, image.imageNormalize.height) <= 1600, '最长边不超过 1600');
  assert.ok(fs.statSync(image.path).size <= 10 * 1024 * 1024);
  assert.equal(image.imageNormalize.to, 'jpg', '不透明大图统一为 JPEG');
  assert.match(image.name, /\.jpg$/, '对外文件名同步换成 .jpg');
  assert.equal((await fetch(base + '/uploads/' + path.basename(image.path))).status, 200);
  const bad = runForm();
  bad.set('images', new Blob([Buffer.alloc(10 * 1024 * 1024 + 1)]), 'corrupt.png');
  const badResponse = await fetch(base + '/api/distribute/run', { method: 'POST', body: bad });
  assert.equal(badResponse.status, 415);
  const badError = (await badResponse.json()).error;
  assert.match(badError, /第 1 张图片的实际内容不是支持的图片格式/);
  assert.ok(!badError.includes('corrupt.png'), 'error must not leak the internal upload name');
  assert.equal((await json('/api/jobs')).jobs.length, 1, 'failed conversion must not create a job');
  console.log('PASS HTTP: 正文大图统一化为 JPEG/≤1600，原图即时清理，URL 可用，坏图 415 且不建任务。');
})().catch(error => { console.error(error); console.error(logs); process.exitCode = 1; }).finally(async () => {
  if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  // Only this freshly-created direct child of the system temp directory may be removed.
  if (path.dirname(path.resolve(dataDir)) !== path.resolve(os.tmpdir()) || !path.basename(dataDir).startsWith('ah-image-http-')) throw Error('Unsafe temporary path');
  fs.rmSync(dataDir, { recursive: true, force: true });
});
