'use strict';
// Isolated workbook fixtures only: no accounts, credentials, database or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createContentWorkbook } = require('../lib/content-export');

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(width, height, tone) {
  const chunk = (name, data) => {
    const type = Buffer.from(name), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([size, type, data, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 6;
  const stride = 1 + width * 4, pixels = Buffer.alloc(stride * height, tone);
  for (let y = 0; y < height; y++) pixels[y * stride] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function unzip(bytes) {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50, 'ZIP end record');
  const count = bytes.readUInt16LE(end + 10), centralOffset = bytes.readUInt32LE(end + 16);
  let cursor = centralOffset;
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50, 'ZIP central record');
    const method = bytes.readUInt16LE(cursor + 10), crc = bytes.readUInt32LE(cursor + 16);
    const packed = bytes.readUInt32LE(cursor + 20), size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28), extraLength = bytes.readUInt16LE(cursor + 30), commentLength = bytes.readUInt16LE(cursor + 32);
    const name = bytes.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const local = bytes.readUInt32LE(cursor + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50, 'ZIP local record'); assert.equal(method, 8);
    assert.equal(bytes.readUInt32LE(local + 14), crc);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = zlib.inflateRawSync(bytes.subarray(start, start + packed));
    assert.equal(data.length, size); assert.equal(crc32(data), crc, 'ZIP checksum for ' + name);
    entries.set(name, data); cursor += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(cursor, end);
  assert.equal(entries.size, count);
  return entries;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-content-export-'));
try {
  const one = '12345678-1234-4123-8123-123456789abc.png';
  const two = '87654321-4321-4321-a321-cba987654321.png';
  const at = '2026-11-05T03:04:05Z';
  const image1 = png(880, 520, 133), image2 = png(200, 80, 211);
  fs.writeFileSync(path.join(root, one), image1); fs.writeFileSync(path.join(root, two), image2);
  const base = { accountName: '中文账号', platform: 'douyin', stats: { views: 123, likes: 7 }, source: 'live',
    extId: '98765432101234567890', publishedAt: at, collectedAt: at };
  const shot = file => ({ url: '/content-screenshots/' + file, capturedAt: at,
    backendUrl: 'https://creator.douyin.com/creator-micro/content/manage', kind: 'list-row' });
  const rows = [
    { ...base, id: 'one', title: '=HYPERLINK("https://bad.example") <中文>&\u0001', url: 'javascript:alert(1)',
      shareUrl: 'https://www.douyin.com/video/123', dataScreenshot: shot(one), screenshotAttemptedAt: at },
    { ...base, id: 'failure', title: '失败作品', dataScreenshot: shot(one), screenshotError: '账号需要登录', screenshotAttemptedAt: '2026-11-05T05:00:00Z' },
    { ...base, id: 'missing', title: '图片已删除', dataScreenshot: shot('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.png') },
    { ...base, id: 'two', title: '第二个成功作品', dataScreenshot: { ...shot(two), kind: 'detail' }, screenshotAttemptedAt: '2026-11-05T03:00:00Z' },
    { ...base, id: 'stale', title: '旧图不得充新图', dataScreenshot: shot(one), screenshotAttemptedAt: '2026-11-05T04:00:00Z' },
    { ...base, id: 'notCaptured', title: '尚未截图' },
    { ...base, id: 'toString', title: '正常作品ID' },
  ];
  const screenshotResults = { one: { ok: true }, failure: { ok: false, error: '失败' }, two: { ok: true } };
  const buffer = createContentWorkbook(rows, ['extId', 'title', 'views', 'url'], { screenshotDir: root, screenshotResults });
  const files = unzip(buffer), text = name => files.get(name).toString('utf8');
  const sheet = text('xl/worksheets/sheet1.xml'), drawings = text('xl/drawings/drawing1.xml');
  assert.match(sheet, /ref="A1:H8"/);
  assert.match(sheet, /<c r="A1"[^>]*><is><t[^>]*>标题<\/t>/, 'canonical field order matches CSV');
  assert.match(sheet, /<c r="B1"[^>]*><is><t[^>]*>播放量<\/t>/);
  assert.match(sheet, /<c r="A2"[^>]*t="inlineStr"[^>]*><is><t[^>]*>=HYPERLINK/);
  assert.match(sheet, /&lt;中文&gt;&amp;/); assert.ok(!sheet.includes('\u0001')); assert.ok(!sheet.includes('<f>'));
  assert.match(sheet, /<c r="B2"[^>]*t="n"><v>123<\/v>/);
  assert.match(sheet, /<c r="D2"[^>]*t="inlineStr"[^>]*><is><t[^>]*>98765432101234567890<\/t>/);
  assert.ok(!sheet.includes('javascript:')); assert.ok(sheet.includes('https://www.douyin.com/video/123'));
  assert.ok(sheet.includes('账号需要登录')); assert.ok(sheet.includes('截图文件缺失或无法读取'));
  assert.ok(sheet.includes('本次截图尚未完成')); assert.ok(sheet.includes('2026-11-05 11:04:05'));
  assert.match(sheet, /<c r="F3"[^>]*><is><t[^>]*>2026-11-05 13:00:00<\/t>/, 'failed capture retains attempt time');
  assert.equal((drawings.match(/<xdr:oneCellAnchor>/g) || []).length, 2);
  assert.ok(drawings.includes('<xdr:col>4</xdr:col>')); assert.ok(drawings.includes('<xdr:row>1</xdr:row>'));
  assert.ok(drawings.includes('<xdr:row>4</xdr:row>')); assert.ok(!drawings.includes('<xdr:row>2</xdr:row>'));
  assert.ok(drawings.includes('cx="4191000" cy="2476500"'), 'large image scaled to 440x260');
  assert.ok(drawings.includes('cx="1905000" cy="762000"'), 'small image keeps native size');
  assert.deepEqual(files.get('xl/media/image1.png'), image1); assert.deepEqual(files.get('xl/media/image2.png'), image2);
  assert.match(text('xl/drawings/_rels/drawing1.xml.rels'), /Id="rId2"[^>]*Target="\.\.\/media\/image2\.png"/);
  assert.match(text('xl/worksheets/_rels/sheet1.xml.rels'), /Target="\.\.\/drawings\/drawing1\.xml"/);
  assert.match(text('[Content_Types].xml'), /drawing1\.xml/);
  assert.ok(!sheet.includes(root)); assert.ok(!sheet.includes('profiles'));

  for (const invalid of ['/content-screenshots/../profiles/secret.png', '/content-screenshots/%2e%2e%2fsecret.png',
    'https://remote.example/image.png', '/content-screenshots/not-uuid.png', '/content-screenshots/' + one + '?x=1']) {
    const files = unzip(createContentWorkbook([{ ...base, id: 'bad', dataScreenshot: { ...shot(one), url: invalid } }], ['title'], { screenshotDir: root }));
    assert.equal(files.has('xl/media/image1.png'), false, 'untrusted image path excluded');
    assert.match(files.get('xl/worksheets/sheet1.xml').toString(), /截图文件地址无效/);
  }
  const failed = unzip(createContentWorkbook([rows[0]], ['title'], { screenshotDir: root, screenshotResults: { one: { ok: false, error: '本次截图超时' } } }));
  assert.equal(failed.has('xl/media/image1.png'), false); assert.match(failed.get('xl/worksheets/sheet1.xml').toString(), /本次截图超时/);
  const empty = unzip(createContentWorkbook([], ['title'], { screenshotDir: root }));
  assert.equal(empty.has('xl/drawings/drawing1.xml'), false); assert.ok(!empty.get('xl/worksheets/sheet1.xml').toString().includes('<drawing'));
  assert.throws(() => createContentWorkbook(Array(501).fill(base)), /500/);
  assert.throws(() => createContentWorkbook([base], []), /至少选择/);
  assert.throws(() => createContentWorkbook([base], 'title'), /字段无效/);

  const uploaded = unzip(createContentWorkbook([{ ...base, id: 'uploaded', source: 'distribution',
    publicationStatus: 'uploaded', publishedAt: null, collectedAt: null, extId: '', stats: {},
  }], ['publishedAt', 'views', 'source', 'collectedAt', 'extId'], { screenshotDir: root }));
  const uploadedSheet = uploaded.get('xl/worksheets/sheet1.xml').toString();
  assert.match(uploadedSheet, /分发自动记录（已上传待发布）/);
  assert.ok(!uploadedSheet.includes('<v>0</v>'), 'unmeasured upload metrics must remain blank');

  const output = process.env.AH_TEST_WORKBOOK;
  if (output) { fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true }); fs.writeFileSync(output, buffer); }
  console.log('PASS: XLSX ZIP checksums/relationships, Chinese values and long IDs, safe inline text, numeric metrics, row-specific embedded PNGs and scaling, fresh/failed/missing statuses, field selection, path rejection, empty reports and row limits. No live data accessed.');
} finally {
  // The target is always the exact temporary directory created above.
  fs.rmSync(root, { recursive: true, force: true });
}
