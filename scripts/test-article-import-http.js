'use strict';
// Generated DOCX, disposable real HTTP server, synthetic account and 2099-only
// jobs. No Office, user documents, live credentials or publishing are accessed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function png(r, g, b) {
  const chunk = (name, data) => {
    const size = Buffer.alloc(4), sum = Buffer.alloc(4), payload = Buffer.concat([Buffer.from(name), data]);
    size.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(payload));
    return Buffer.concat([size, payload, sum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, r, g, b, 255]))), chunk('IEND', Buffer.alloc(0))]);
}
// Self-contained, DEFLATE ZIP builder adapted from the buffer-only importer
// regression. Do not require that self-executing script or a transitive package.
function zip(entries) {
  const local = [], central = []; let offset = 0;
  for (const [name, content] of entries) {
    const filename = Buffer.from(name), data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const compressed = zlib.deflateRawSync(data), crc = crc32(data);
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6); header.writeUInt16LE(8, 8); header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x800, 8); record.writeUInt16LE(8, 10); record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(offset, 42); central.push(record, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006/relationships';
const escape = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const run = text => '<w:r><w:t xml:space="preserve">' + escape(text) + '</w:t></w:r>';
const paragraph = text => '<w:p>' + run(text) + '</w:p>';
const drawing = (id, number) => '<w:p><w:r><w:drawing><wp:inline><wp:docPr id="' + number + '" name="fixture-' + number + '" descr="fixture image ' + number + '"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="' + id + '"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
const title = '导入图文完整链路隔离回归';
const first = '这是第一段合成正文，用于验证Word识别后第一张图片仍位于原文位置，并完整保存到文章草稿。'.repeat(2);
const middle = '这是两张图片之间的合成段落，用于确认编辑、预览缓存和未来排期不会把配图移到文末或弄错顺序。'.repeat(2);
const last = '这是第二张图片后的末尾段落，所有文件和账号只存在于独立临时目录，测试不会连接真实媒体账号。';
const originalBlocks = [{ type: 'text', text: first + '\n\n', html: '<p><strong>' + first + '</strong></p>' }, { type: 'image', imageIndex: 0 },
  { type: 'text', text: '\n\n' + middle + '\n\n' }, { type: 'image', imageIndex: 1 }, { type: 'text', text: '\n\n' + last, html: '<p><u>' + last + '</u></p>' }];
const textOf = blocks => blocks.filter(block => block.type === 'text').map(block => block.text).join('');
const normalizeText = value => String(value).replace(/\r\n?/g, '\n');
const images = [{ name: 'imported-first-red.png', bytes: png(255, 0, 0) }, { name: 'imported-second-blue.png', bytes: png(0, 0, 255) }];
function docx() {
  return zip([
    ['[Content_Types].xml', XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', XML + '<Relationships xmlns="' + PACKAGE + '"><Relationship Id="doc" Type="' + R + '/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml', XML + '<w:document xmlns:w="' + W + '" xmlns:r="' + R + '" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>' + run(title) + '</w:p>' + paragraph(first) + drawing('red', 1) + paragraph(middle) + drawing('blue', 2) + paragraph(last) + '</w:body></w:document>'],
    ['word/styles.xml', XML + '<w:styles xmlns:w="' + W + '"><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style></w:styles>'],
    ['word/_rels/document.xml.rels', XML + '<Relationships xmlns="' + PACKAGE + '"><Relationship Id="styles" Type="' + R + '/styles" Target="styles.xml"/><Relationship Id="red" Type="' + R + '/image" Target="media/red.png"/><Relationship Id="blue" Type="' + R + '/image" Target="media/blue.png"/></Relationships>'],
    ['word/media/red.png', images[0].bytes], ['word/media/blue.png', images[1].bytes],
  ]);
}

async function settle(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if (predicate()) return; } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(predicate(), message);
}
async function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit'); let timer;
  child.kill();
  try {
    await Promise.race([exited, new Promise((resolve, reject) => { timer = setTimeout(() => reject(Error('Fixture server did not exit')), 8000); })]);
  } finally { clearTimeout(timer); }
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-import-http-'));
  const uploads = path.join(dir, 'uploads'), dbFile = path.join(dir, 'db.json'); fs.mkdirSync(uploads);
  const accountId = 'fixture-word-article';
  fs.writeFileSync(dbFile, JSON.stringify({ version: 1,
    accounts: [{ id: accountId, platform: 'toutiao', nickname: 'Synthetic Word article fixture',
      fingerprint: require('../lib/fingerprint').buildFingerprint('fixture-word-article') }],
    contents: [], metrics: [], logs: [], inbox: [], jobs: [], ipLabels: {}, accountMerges: [] }));
  fs.writeFileSync(path.join(dir, 'wechat-sync.json'), JSON.stringify({ enabled: false, autoTrigger: false,
    intervalMinutes: 0, workDir: dir, accountRoot: '', sourceId: '' }));
  const port = await new Promise(resolve => {
    const listener = net.createServer().listen(0, '127.0.0.1', () => {
      const value = listener.address().port; listener.close(() => resolve(value));
    });
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: dir, AH_NO_SEED: '1', AH_PORT: String(port), YICHEN_VAULT_DIR: path.join(dir, 'vault') },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '', spawnError;
  child.stdout.on('data', value => { logs += value; }); child.stderr.on('data', value => { logs += value; });
  child.on('error', error => { spawnError = error; });
  const base = 'http://127.0.0.1:' + port, names = images.map(image => image.name);
  const request = async (route, options = {}) => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(20000), ...options,
      headers: { origin: base, ...options.headers } });
    return { response, body: await response.json() };
  };
  const post = (route, body) => request(route, { method: 'POST', body });
  const json = (route, body, method = 'POST') => request(route, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const list = () => fs.readdirSync(uploads).sort();
  const makeForm = (blocks, { withImages = true, scheduled = false } = {}) => {
    const form = new FormData(); form.append('contentType', 'article'); form.append('title', title);
    form.append('desc', textOf(blocks)); form.append('articleBlocks', JSON.stringify(blocks));
    form.append('accountIds', JSON.stringify([accountId])); form.append('topics', JSON.stringify(['隔离验证']));
    if (scheduled) { form.append('mode', 'fill'); form.append('scheduledAt', '2099-12-31T12:30:00+08:00'); }
    if (withImages) for (const image of images) form.append('images', new Blob([image.bytes], { type: 'image/png' }), image.name);
    return form;
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError || child.exitCode !== null) throw spawnError || Error(logs);
      try { if ((await request('/api/meta')).response.ok) { ready = true; break; } } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);

    const document = new FormData(); document.append('document', new Blob([docx()]), 'generated-fixture.docx');
    const imported = await post('/api/article/import-word', document);
    assert.equal(imported.response.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.ok, true); assert.match(imported.body.html, new RegExp('<h1>' + title + '</h1>'));
    assert.equal(imported.response.headers.get('cache-control'), 'no-store');
    assert.ok(Array.isArray(imported.body.messages));
    const sources = Array.from(imported.body.html.matchAll(/<img\b[^>]*src="data:image\/png;base64,([^"]+)"[^>]*>/g));
    assert.equal(sources.length, 2);
    assert.ok(imported.body.html.indexOf(first) < sources[0].index && sources[0].index < imported.body.html.indexOf(middle));
    assert.ok(imported.body.html.indexOf(middle) < sources[1].index && sources[1].index < imported.body.html.indexOf(last));
    sources.forEach((source, index) => {
      const bytes = Buffer.from(source[1], 'base64'); assert.deepEqual(bytes, images[index].bytes);
      // Continue with bytes actually returned by the Word HTTP importer.
      images[index].bytes = bytes;
    });
    assert.deepEqual(list(), [], 'Word conversion is memory-only and creates no upload files');
    for (const [name, data, status, code] of [
      ['broken.docx', Buffer.from('not a ZIP archive'), 422, 'WORD_DOCX_INVALID'],
      ['legacy.doc', Buffer.from('synthetic legacy document'), 415, 'WORD_LEGACY_UNSUPPORTED'],
    ]) {
      const bad = new FormData(); bad.append('document', new Blob([data]), name);
      const rejected = await post('/api/article/import-word', bad);
      assert.equal(rejected.response.status, status, JSON.stringify(rejected.body));
      assert.equal(rejected.body.ok, false); assert.equal(rejected.body.code, code);
    }
    assert.deepEqual(list(), []); assert.equal((await request('/api/jobs')).body.jobs.length, 0);
    console.log('PASS: real Word HTTP worker imports ordered text/two embedded images with exact bytes; malformed DOCX and legacy DOC fail without uploads or jobs');

    const inboxForm = makeForm(originalBlocks); inboxForm.append('uploadId', 'fixture-import-upload');
    const received = await post('/api/inbox', inboxForm);
    assert.equal(received.response.status, 200, JSON.stringify(received.body));
    const id = received.body.item.id;
    assert.deepEqual(received.body.item.articleBlocks, originalBlocks);
    assert.deepEqual(received.body.item.images.map(image => image.name), names);
    const fetched = await request('/api/inbox/' + id);
    assert.deepEqual(fetched.body.item.articleBlocks, originalBlocks);
    assert.equal(normalizeText(fetched.body.item.desc), textOf(originalBlocks), 'multipart CRLF normalization preserves the text projection');
    const editedBlocks = structuredClone(originalBlocks); editedBlocks[2].text += '编辑时仍保留第二张图片的位置。';
    const edited = await json('/api/inbox/' + id, { desc: textOf(editedBlocks), articleBlocks: editedBlocks }, 'PATCH');
    assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(edited.body.item.articleBlocks, editedBlocks);
    assert.equal(edited.body.item.desc, textOf(editedBlocks));
    const mismatch = await json('/api/inbox/' + id, { desc: 'changed without updating the layout' }, 'PATCH');
    assert.equal(mismatch.response.status, 400); assert.equal(mismatch.body.code, 'ARTICLE_LAYOUT_INVALID');
    const retained = (await request('/api/inbox/' + id)).body.item;
    assert.deepEqual(retained.articleBlocks, editedBlocks); assert.equal(retained.desc, textOf(editedBlocks));
    assert.deepEqual(retained.images.map(image => image.name), names);
    retained.images.forEach((image, index) => { assert.deepEqual(fs.readFileSync(image.path), images[index].bytes); });
    const durableUploads = list(); assert.equal(durableUploads.length, 2);
    console.log('PASS: inbox multipart/GET/PATCH preserve ordered layout and images; stale body edits are rejected atomically');

    const preview = await post('/api/distribute/preview', makeForm(editedBlocks));
    assert.equal(preview.response.status, 200, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.articleBlocks, editedBlocks);
    assert.deepEqual(preview.body.images.map(image => image.name), names);
    assert.equal(preview.body.items[0].blocked, false);
    await settle(() => JSON.stringify(list()) === JSON.stringify(durableUploads), 'preview copies should be cleaned');
    const prepared = await post('/api/distribute/media', makeForm(editedBlocks));
    assert.equal(prepared.response.status, 200, JSON.stringify(prepared.body)); assert.ok(prepared.body.mediaId);
    await settle(() => JSON.stringify(list()) === JSON.stringify(durableUploads), 'media cache keeps descriptors only');
    const cached = await json('/api/distribute/preview', { contentType: 'article', title, desc: textOf(editedBlocks),
      accountIds: [accountId], articleBlocks: editedBlocks, mediaId: prepared.body.mediaId, topics: ['隔离验证'] });
    assert.equal(cached.response.status, 200, JSON.stringify(cached.body));
    assert.deepEqual(cached.body.articleBlocks, editedBlocks);
    assert.deepEqual(cached.body.images.map(image => image.name), names); assert.equal(cached.body.items[0].blocked, false);
    assert.deepEqual(list(), durableUploads);
    assert.equal((await request('/api/jobs')).body.jobs.length, 0);
    const invalidBlocks = structuredClone(editedBlocks); invalidBlocks[3].imageIndex = 0;
    const invalidPreview = await json('/api/distribute/preview', { contentType: 'article', title, desc: textOf(editedBlocks),
      accountIds: [accountId], articleBlocks: invalidBlocks, mediaId: prepared.body.mediaId });
    assert.equal(invalidPreview.response.status, 400); assert.equal(invalidPreview.body.code, 'ARTICLE_LAYOUT_INVALID');
    console.log('PASS: multipart and cached JSON previews retain body image positions/order, delete transient copies and reject duplicate image positions');

    const scheduled = await post('/api/distribute/run', makeForm(editedBlocks, { scheduled: true }));
    assert.equal(scheduled.response.status, 200, JSON.stringify(scheduled.body));
    assert.equal(scheduled.body.scheduledAt, '2099-12-31T04:30:00.000Z');
    const job = (await request('/api/jobs/' + scheduled.body.jobId)).body.job;
    assert.equal(job.status, 'scheduled'); assert.equal(job.contentType, 'article'); assert.equal(job.mode, 'fill');
    assert.deepEqual(job.content.articleBlocks, editedBlocks); assert.equal(normalizeText(job.content.desc), textOf(editedBlocks));
    assert.deepEqual(job.content.images.map(image => image.name), names);
    assert.equal(job.items[0].status, 'pending'); assert.deepEqual(job.items[0].steps, []);
    job.content.images.forEach((image, index) => {
      assert.equal(path.dirname(image.path).toLowerCase(), uploads.toLowerCase());
      assert.deepEqual(fs.readFileSync(image.path), images[index].bytes);
    });
    await settle(() => JSON.parse(fs.readFileSync(dbFile, 'utf8')).jobs.some(row => row.id === job.id), 'scheduled article must be durable');
    const saved = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    assert.deepEqual(saved.jobs.find(row => row.id === job.id).content.articleBlocks, editedBlocks);
    assert.deepEqual(saved.inbox.find(row => row.id === id).articleBlocks, editedBlocks);
    assert.deepEqual(saved.jobs.find(row => row.id === job.id).content.images.map(image => image.name), names);
    assert.ok(saved.jobs.every(row => row.status === 'scheduled' && Date.parse(row.scheduledAt) > Date.parse('2099-01-01')));
    assert.equal(saved.jobs.length, 1);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'profiles')), [], 'no account profile/browser may be opened');
    const sync = (await request('/api/wechat-sync')).body.sync;
    assert.equal(sync.running, false); assert.equal(sync.enabled, false);
    console.log('PASS: 2099-only scheduled article durably keeps layout, image order and bytes; no publishing steps, browser profiles or live account access');
  } finally {
    await stop(child);
    const absolute = path.resolve(dir);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-article-import-http-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
