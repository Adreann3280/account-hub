'use strict';
// Disposable real server, generated media, synthetic account; never runs jobs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createPreviewMediaCache } = require('../lib/preview-media');

(async () => {
  let clock = 0;
  const cache = createPreviewMediaCache({ now: () => clock, ttlMs: 100, limit: 2 });
  const cached = cache.put({ video: [{ size: 1 }] });
  cache.get(cached).video[0].size = 99;
  assert.equal(cache.get(cached).video[0].size, 1, 'cache returns independent descriptors');
  clock = 101; assert.equal(cache.get(cached), null);
  const evicted = cache.put({}); cache.put({}); cache.put({}); assert.equal(cache.get(evicted), null);

  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-safety-preview-'));
  const upload = path.join(dir, 'uploads'); fs.mkdirSync(upload);
  fs.writeFileSync(path.join(upload, 'legacy.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>window.fixture=true</script></svg>');
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ version: 1,
    accounts: [{ id: 'fixture-account', platform: 'douyin', nickname: 'Isolated fixture' }],
    contents: [], metrics: [], logs: [], jobs: [], ipLabels: {}, accountMerges: [] }));
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: dir, AH_NO_SEED: '1', AH_PORT: String(port), YICHEN_VAULT_DIR: path.join(dir, 'vault') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', b => { logs += b; }); child.stderr.on('data', b => { logs += b; });
  const base = 'http://127.0.0.1:' + port;
  const list = () => fs.readdirSync(upload).sort();
  const json = (route, body) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error(logs);
      try { if ((await fetch(base + '/api/meta')).ok) { ready = true; break; } } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);
    assert.equal((await fetch(base + '/api/distribute/preview', { method: 'POST', headers: { origin: 'https://outside.invalid' } })).status, 403);
    const reboundStatus = await new Promise((resolve, reject) => {
      require('node:http').get(base + '/api/meta', { headers: { Host: 'outside.invalid:' + port } }, res => {
        res.resume(); resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(reboundStatus, 403);
    const unsafe = new FormData();
    unsafe.append('images', new Blob(['<svg><script>fixture()</script></svg>']), 'image.svg');
    assert.equal((await fetch(base + '/api/distribute/preview', { method: 'POST', body: unsafe })).status, 415);
    const spoofed = new FormData();
    spoofed.append('images', new Blob(['<html>not an image</html>']), 'image.png');
    assert.equal((await fetch(base + '/api/distribute/preview', { method: 'POST', body: spoofed })).status, 415);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(list(), ['legacy.svg'], 'rejected uploads are cleaned');
    const legacy = await fetch(base + '/uploads/legacy.svg');
    assert.match(legacy.headers.get('content-type'), /octet-stream/);
    assert.equal(legacy.headers.get('content-disposition'), 'attachment');
    assert.equal(legacy.headers.get('x-content-type-options'), 'nosniff');
    assert.match(legacy.headers.get('content-security-policy'), /sandbox/);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
    const image = new FormData(); image.append('contentType', 'imageText');
    image.append('accountIds', JSON.stringify(['fixture-account']));
    image.append('images', new Blob([png]), 'image.png');
    const accepted = await fetch(base + '/api/distribute/media', { method: 'POST', body: image });
    assert.equal(accepted.status, 200); assert.ok((await accepted.json()).mediaId);
    const before = list();
    const video = Buffer.alloc(1024 * 1024); video.writeUInt32BE(24, 0); video.write('ftypisom', 4);
    const mediaForm = new FormData(); mediaForm.append('video', new Blob([video]), 'video.mp4');
    mediaForm.append('videoWidth', '1080'); mediaForm.append('videoHeight', '1920'); mediaForm.append('videoDuration', '20');
    const prepared = await fetch(base + '/api/distribute/media', { method: 'POST', body: mediaForm });
    assert.equal(prepared.status, 200); const { mediaId } = await prepared.json(); assert.ok(mediaId);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(list(), before, 'media preparation retains descriptors, not temporary video files');
    for (const title of ['one', 'two', 'three']) {
      const preview = await json('/api/distribute/preview', { mediaId, contentType: 'video', accountIds: ['fixture-account'], title, desc: 'fixture' });
      assert.equal(preview.status, 200); const body = await preview.json();
      assert.equal(body.items[0].title, title); assert.equal(body.media.video.width, 1080);
      assert.equal(body.media.video.height, 1920);
      assert.deepEqual(list(), before, 'JSON previews do not write video copies');
    }
    assert.equal((await json('/api/distribute/preview', { mediaId: 'expired-fixture' })).status, 409);
    // 用户报错场景：JPEG 字节被命名为 .png（粘贴 HTML 的 data:image/png 常常名不副实）。
    // 旧逻辑直接 415「素材内容与文件格式不符：article-image-1.png」，现在按真实格式归一化后预览成功。
    const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
    const misnamed = new FormData();
    misnamed.append('contentType', 'imageText');
    misnamed.append('accountIds', JSON.stringify(['fixture-account']));
    misnamed.append('images', new Blob([jpeg]), 'article-image-1.png');
    const normalized = await fetch(base + '/api/distribute/preview', { method: 'POST', body: misnamed });
    assert.equal(normalized.status, 200, logs);
    const normalizedBody = await normalized.json();
    assert.equal(path.extname(normalizedBody.images[0].name), '.jpg');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(list(), ['legacy.svg'], 'normalized preview uploads are cleaned');
    assert.equal((await (await fetch(base + '/api/jobs')).json()).jobs.length, 0);
    console.log('PASS: unsafe/spoofed uploads rejected and cleaned; legacy active content isolated; Origin/Host guarded; media probed once, JSON previews survive temp-file removal; cache expiry/bounds; no jobs.');
  } finally {
    if (child.exitCode === null) { const closed = once(child, 'exit'); child.kill(); await closed; }
    const absolute = path.resolve(dir);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-safety-preview-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
