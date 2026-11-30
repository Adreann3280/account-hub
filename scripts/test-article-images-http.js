'use strict';
// Real HTTP/multipart regression with a disposable database and synthetic account.
// Every job is scheduled to 2099: no account browser or publisher is ever run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const zlib = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const ffmpeg = require('ffmpeg-static');
const pixelRGB = file => [...execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error',
  '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
{ maxBuffer: 1024 * 1024, windowsHide: true })];

function png(r, g, b) {
  const crc32 = buffer => {
    let crc = 0xffffffff;
    for (const byte of buffer) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (name, content) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(content.length);
    const payload = Buffer.concat([Buffer.from(name), content]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(payload));
    return Buffer.concat([length, payload, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4);
  header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, r, g, b, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-images-'));
  const uploads = path.join(dir, 'uploads'); fs.mkdirSync(uploads);
  const dbFile = path.join(dir, 'db.json');
  const accountId = 'article-image-fixture';
  fs.writeFileSync(dbFile, JSON.stringify({ version: 1,
    accounts: [{ id: accountId, platform: 'toutiao', nickname: 'Synthetic article fixture',
      fingerprint: require('../lib/fingerprint').buildFingerprint('article-image-fixture') }],
    contents: [], metrics: [], logs: [], inbox: [], jobs: [], ipLabels: {}, accountMerges: [] }));
  fs.writeFileSync(path.join(dir, 'wechat-sync.json'), JSON.stringify({ enabled: false, autoTrigger: false,
    intervalMinutes: 0, workDir: dir, accountRoot: '', sourceId: '' }));
  const port = await new Promise(resolve => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const number = server.address().port; server.close(() => resolve(number));
    });
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: dir, AH_NO_SEED: '1', AH_PORT: String(port),
      YICHEN_VAULT_DIR: path.join(dir, 'vault') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', data => { logs += data; }); child.stderr.on('data', data => { logs += data; });
  const base = 'http://127.0.0.1:' + port;
  const bodyText = '这是一篇隔离回归文章，用来验证文章标题、正文及配图能够一起预览并保存，图片顺序保持不变。'.repeat(8);
  const files = [{ name: 'first-red.png', data: png(255, 0, 0) }, { name: 'second-blue.png', data: png(0, 0, 255) }];
  const names = files.map(file => file.name);
  const scheduledAt = '2099-12-31T12:30:00+08:00';
  const form = (withImages = true) => {
    const value = new FormData(); value.append('contentType', 'article'); value.append('mode', 'fill');
    value.append('title', '文章配图隔离回归测试'); value.append('desc', bodyText);
    value.append('topics', JSON.stringify(['隔离测试'])); value.append('accountIds', JSON.stringify([accountId]));
    value.append('scheduledAt', scheduledAt);
    if (withImages) for (const file of files) value.append('images', new Blob([file.data], { type: 'image/png' }), file.name);
    return value;
  };
  const request = async (route, options = {}) => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(10000), ...options,
      headers: { origin: base, ...options.headers } });
    return { response, body: await response.json() };
  };
  const post = (route, value) => request(route, { method: 'POST', body: value });
  const postJSON = (route, value) => request(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
  const imageCount = value => Array.isArray(value) ? value.length : value?.count || 0;
  const fileList = () => fs.readdirSync(uploads).sort();
  const settle = async predicate => {
    for (let count = 0; count < 60; count++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(predicate(), 'fixture did not settle');
  };
  try {
    let ready = false;
    for (let count = 0; count < 100; count++) {
      if (child.exitCode !== null) throw Error('Fixture server stopped: ' + logs);
      try { if ((await request('/api/meta')).response.ok) { ready = true; break; } } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);

    const preview = await post('/api/distribute/preview', form());
    assert.equal(preview.response.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.contentType, 'article');
    assert.deepEqual(preview.body.images.map(file => file.name), names, 'article preview preserves every image in selection order');
    assert.equal(preview.body.items[0].support, true);
    assert.equal(preview.body.items[0].blocked, false);
    assert.equal(imageCount(preview.body.items[0].images), 2, 'platform adaptation includes the article image count');
    await settle(() => fileList().length === 0);
    assert.equal((await request('/api/jobs')).body.jobs.length, 0, 'preview must not create any job');

    const prepared = await post('/api/distribute/media', form());
    assert.equal(prepared.response.status, 200, JSON.stringify(prepared.body));
    assert.ok(prepared.body.mediaId);
    await settle(() => fileList().length === 0);
    const cached = await postJSON('/api/distribute/preview', { mediaId: prepared.body.mediaId,
      contentType: 'article', accountIds: [accountId], title: '缓存配图文章预览', desc: bodyText });
    assert.equal(cached.response.status, 200, JSON.stringify(cached.body));
    assert.deepEqual(cached.body.images.map(file => file.name), names, 'cached metadata keeps image order after preview upload copies are removed');
    assert.equal(imageCount(cached.body.items[0].images), 2);
    assert.equal(cached.body.items[0].blocked, false);
    assert.equal(fileList().length, 0, 'JSON preview does not create image copies');

    const run = await post('/api/distribute/run', form());
    assert.equal(run.response.status, 200, JSON.stringify(run.body));
    assert.equal(run.body.contentType, 'article');
    assert.equal(run.body.mode, 'fill');
    assert.equal(run.body.scheduledAt, '2099-12-31T04:30:00.000Z');
    const job = (await request('/api/jobs/' + run.body.jobId)).body.job;
    assert.equal(job.status, 'scheduled', 'fixture job cannot start a publisher');
    assert.equal(job.contentType, 'article');
    assert.deepEqual(job.content.images.map(file => file.name), names);
    assert.equal(job.items[0].status, 'pending');
    assert.deepEqual(job.items[0].steps, [], 'no account browser or publishing steps were executed');
    const expectedColors = [[255, 0, 0], [0, 0, 255]];
    job.content.images.forEach((image, index) => {
      assert.equal(path.dirname(image.path).toLowerCase(), uploads.toLowerCase());
      assert.ok(image.imageNormalize, '正文图入库前应记录统一化信息');
      assert.deepEqual(pixelRGB(image.path), expectedColors[index], '统一化后像素与顺序都与原文一致');
    });
    await settle(() => JSON.parse(fs.readFileSync(dbFile, 'utf8')).jobs.some(row => row.id === run.body.jobId));
    const saved = JSON.parse(fs.readFileSync(dbFile, 'utf8')).jobs.find(row => row.id === run.body.jobId);
    assert.deepEqual(saved.content.images.map(image => image.name), names, 'article attachments are durable in db.json');
    assert.equal(fileList().length, 2, 'only the durable article images remain');

    const plainPreview = await post('/api/distribute/preview', form(false));
    assert.equal(plainPreview.response.status, 200, JSON.stringify(plainPreview.body));
    assert.equal(plainPreview.body.items[0].blocked, false, 'plain-text articles remain supported');
    assert.equal(imageCount(plainPreview.body.items[0].images), 0);
    const plainRun = await post('/api/distribute/run', form(false));
    assert.equal(plainRun.response.status, 200, JSON.stringify(plainRun.body));
    const plainJob = (await request('/api/jobs/' + plainRun.body.jobId)).body.job;
    assert.equal(plainJob.status, 'scheduled');
    assert.deepEqual(plainJob.content.images, []);
    assert.equal(plainJob.content.desc, bodyText);

    const retained = fileList();
    for (const route of ['/api/distribute/preview', '/api/distribute/run']) {
      for (const name of ['active.svg', 'spoofed.png']) {
        const unsafe = form(false); unsafe.append('images', new Blob(['<svg><script>fixtureOnly()</script></svg>'], { type: 'image/png' }), name);
        const rejected = await post(route, unsafe);
        assert.equal(rejected.response.status, 415, route + ' must reject active/spoofed image content');
        assert.equal(rejected.body.ok, false);
      }
    }
    await settle(() => JSON.stringify(fileList()) === JSON.stringify(retained));
    assert.equal((await request('/api/jobs')).body.jobs.length, 2, 'rejected article images never create jobs');
    console.log('PASS article images HTTP: ordered preview/cache/persisted attachments, no orphan preview files, plain-text compatibility and active/spoofed image rejection. Jobs scheduled to 2099 only; no actual account or publishing.');
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    const absolute = path.resolve(dir);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-article-images-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
