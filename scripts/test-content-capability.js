'use strict';
// 内容形态能力回归：平台表矩阵 + /api/meta 暴露 + 预览拦截 + 建任务前拒绝。
// 使用临时数据目录与合成图片，不访问真实平台、不启动浏览器、不发布。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const root = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-capability-'));
const port = 5196;
const base = 'http://127.0.0.1:' + port;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=', 'base64');

/* ---------- 1. 平台能力矩阵（唯一口径） ---------- */
const { PLATFORMS, supportsContentType, supportedContentTypes } = require('../lib/platforms');
const types = id => supportedContentTypes(PLATFORMS.find(p => p.id === id)).join(',');
assert.equal(types('channels'), 'video', '视频号只能发视频');
assert.equal(types('kuaishou'), 'video');
assert.equal(types('bilibili'), 'video');
assert.equal(types('douyin'), 'video,imageText');
assert.equal(types('zhihu'), 'video,article', '知乎配了文章规则、没配图文规则');
assert.equal(types('toutiao'), 'video,imageText,article');
assert.equal(types('wechat'), '', '只有登录环境、没有 publish 的平台不能分发');
assert.equal(supportsContentType('channels', 'imageText'), false);

const child = spawn(process.execPath, ['server.js'], {
  cwd: root, windowsHide: true,
  env: { ...process.env, AH_PORT: String(port), AH_NO_SEED: '1', AH_DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', b => { logs += b; });
child.stderr.on('data', b => { logs += b; });

async function json(route, method = 'GET', body) {
  const response = await fetch(base + route, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function distributeForm(contentType, accountIds) {
  const form = new FormData();
  form.append('contentType', contentType);
  form.append('mode', 'fill');
  form.append('title', '能力校验');
  form.append('desc', '正文内容');
  form.append('accountIds', JSON.stringify(accountIds));
  form.append('images', new Blob([png], { type: 'image/png' }), 'capability.png');
  return form;
}

async function post(route, form) {
  const response = await fetch(base + route, { method: 'POST', body: form });
  return { status: response.status, body: await response.json() };
}

(async () => {
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw Error('服务未启动：\n' + logs);
    try { if ((await json('/api/meta')).status === 200) { ready = true; break; } } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ready, logs);

  /* ---------- 2. /api/meta 带出 contentTypes ---------- */
  const meta = await json('/api/meta');
  const channels = meta.body.platforms.find(p => p.id === 'channels');
  assert.deepEqual(channels.contentTypes, ['video']);
  assert.ok(meta.body.platforms.every(p => Array.isArray(p.contentTypes)), '每个平台都应带 contentTypes');

  /* ---------- 3. 准备账号 ---------- */
  const createAccount = async (platform) => {
    const r = await json('/api/accounts', 'POST', { platform });
    assert.equal(r.status, 200, r.body.error);
    return r.body.account.id;
  };
  const channelsId = await createAccount('channels');
  const douyinId = await createAccount('douyin');

  /* ---------- 4. 预览：视频号图文标为不支持，抖音正常 ---------- */
  const preview = await post('/api/distribute/preview', distributeForm('imageText', [channelsId, douyinId]));
  assert.equal(preview.status, 200, preview.body.error);
  const ch = preview.body.items.find(i => i.accountId === channelsId);
  const dy = preview.body.items.find(i => i.accountId === douyinId);
  assert.equal(ch.support, false, '视频号不支持图文');
  assert.equal(ch.unsupported, true);
  assert.equal(ch.blocked, true, '不支持的平台必须在预览里被拦下');
  assert.ok(ch.warnings.some(w => w.level === 'error' && /不支持图文/.test(w.message)), '预览要说明原因');
  assert.equal(dy.support, true);
  assert.equal(dy.unsupported, false);

  /* ---------- 5. 建任务：全部不支持时 422，且不留下任务 ---------- */
  const rejected = await post('/api/distribute/run', distributeForm('imageText', [channelsId]));
  assert.equal(rejected.status, 422, JSON.stringify(rejected.body));
  assert.equal(rejected.body.code, 'CONTENT_TYPE_UNSUPPORTED');
  assert.match(rejected.body.error, /不支持图文/);
  assert.equal(rejected.body.unsupported.length, 1);
  assert.equal(rejected.body.unsupported[0].platform, 'channels');

  const jobs = await json('/api/jobs');
  assert.equal((jobs.body.jobs || []).length, 0, '被拒绝的请求不能建出任务');

  /* ---------- 6. 视频内容不受影响 ---------- */
  const videoPreview = await (async () => {
    const form = new FormData();
    form.append('contentType', 'video');
    form.append('title', '视频能力校验');
    form.append('desc', '正文');
    form.append('accountIds', JSON.stringify([channelsId]));
    return post('/api/distribute/preview', form);
  })();
  assert.equal(videoPreview.status, 200, videoPreview.body.error);
  const vch = videoPreview.body.items.find(i => i.accountId === channelsId);
  assert.equal(vch.support, true, '视频号发视频应当放行');
  assert.equal(vch.unsupported, false);

  console.log('PASS: 平台能力矩阵、/api/meta 暴露、图文预览拦截、建任务前 422 拒绝、视频不受影响；未启动浏览器或发布。');
})().catch(error => {
  console.error(error);
  console.error(logs);
  process.exitCode = 1;
}).finally(async () => {
  if (child.exitCode === null) { const closed = once(child, 'exit'); child.kill(); await closed; }
  const resolved = path.resolve(dataDir);
  if (path.dirname(resolved) === path.resolve(os.tmpdir()) && path.basename(resolved).startsWith('ah-capability-')) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});
