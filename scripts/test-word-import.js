'use strict';
// Generated in-memory DOCX archives only. Never opens Word, user documents,
// AccountHub data, accounts, publishing or a live application server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const zlib = require('node:zlib');
const { importWord } = require('../lib/word-import');

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006/relationships';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
// A generated one-pixel JPEG, including a frame, scan and entropy-coded data.
const JPEG = Buffer.from('/9j//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAABwEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAEAAQMBEgACEgADEgD/2gAMAwEAAhEDEQA/AL+AD//Z', 'base64');
const escape = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const text = value => '<w:r><w:t xml:space="preserve">' + escape(value) + '</w:t></w:r>';
const paragraph = value => '<w:p>' + text(value) + '</w:p>';
const drawing = (id, link = false) => '<w:r><w:drawing><wp:inline><wp:docPr id="1" name="fixture" descr="embedded image"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:' + (link ? 'link' : 'embed') + '="' + id + '"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';

function zip(entries) {
  const table = Array.from({ length: 256 }, (_, n) => {
    for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });
  const local = [], central = []; let offset = 0;
  for (const item of entries) {
    const filename = Buffer.from(item.name), data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || '');
    const compressed = zlib.deflateRawSync(data);
    let crc = 0xffffffff; for (const byte of data) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
    crc = item.crc ?? ((crc ^ 0xffffffff) >>> 0);
    const size = item.declared ?? data.length;
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800 | (item.encrypted ? 1 : 0), 6); header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(size, 22); header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x800 | (item.encrypted ? 1 : 0), 8); record.writeUInt16LE(8, 10);
    record.writeUInt32LE(crc, 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(size, 24);
    record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(offset, 42); central.push(record, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function packageEntries({ body = paragraph('Fixture article'), relationships = [], images = [], types = '', styles = '' } = {}) {
  return [
    { name: '[Content_Types].xml', data: XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="svg" ContentType="image/svg+xml"/><Default Extension="emf" ContentType="image/x-emf"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' + types + '</Types>' },
    { name: '_rels/.rels', data: XML + '<Relationships xmlns="' + PACKAGE + '"><Relationship Id="doc" Type="' + R + '/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: XML + '<w:document xmlns:w="' + W + '" xmlns:r="' + R + '" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>' + body + '</w:body></w:document>' },
    { name: 'word/styles.xml', data: XML + '<w:styles xmlns:w="' + W + '"><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>' + styles + '</w:styles>' },
    { name: 'word/_rels/document.xml.rels', data: XML + '<Relationships xmlns="' + PACKAGE + '"><Relationship Id="styles" Type="' + R + '/styles" Target="styles.xml"/>' + relationships.map(rel => '<Relationship Id="' + rel.id + '" Type="' + R + '/' + (rel.type || 'image') + '" Target="' + escape(rel.target) + '"' + (rel.external ? ' TargetMode="External"' : '') + '/>').join('') + '</Relationships>' },
    ...images.map(image => ({ name: 'word/media/' + image.name, data: image.data || PNG })),
  ];
}
const docx = options => zip(packageEntries(options));
const rejects = (buffer, code, filename = 'fixture.docx') => assert.rejects(importWord(buffer, { filename }), error => error.code === code && Number.isInteger(error.status));

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-word-import-'));
  let server;
  try {
    const result = await importWord(docx({
      body: '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>' + text('文章标题') + '</w:p><w:p>' + text('第一段文字') + drawing('red') + text('图片后的文字') + '</w:p><w:p>' + drawing('blue') + text('最后一段') + '</w:p>',
      relationships: [{ id: 'red', target: 'media/red.png' }, { id: 'blue', target: 'media/blue.png' }],
      images: [{ name: 'red.png' }, { name: 'blue.png', data: Buffer.concat([PNG, Buffer.from('second fixture')]) }],
    }), { filename: 'dragged.DOCX' });
    assert.match(result.html, /<h1>文章标题<\/h1>/);
    assert.equal((result.html.match(/<img /g) || []).length, 2);
    const firstImage = result.html.indexOf('<img '), secondImage = result.html.indexOf('<img ', firstImage + 1);
    assert.ok(result.html.indexOf('第一段文字') < firstImage && firstImage < result.html.indexOf('图片后的文字'));
    assert.ok(result.html.indexOf('图片后的文字') < secondImage && secondImage < result.html.indexOf('最后一段'));
    const sources = Array.from(result.html.matchAll(/src="data:image\/png;base64,([^"]+)"/g), match => Buffer.from(match[1], 'base64'));
    assert.deepEqual(sources[0], PNG); assert.deepEqual(sources[1], Buffer.concat([PNG, Buffer.from('second fixture')]));
    assert.ok(Array.isArray(result.messages));
    const plain = await importWord(docx({ body: paragraph('纯文字段落') }), { filename: 'text.docx' });
    assert.equal(plain.html, '<p>纯文字段落</p>');
    const indented = (properties, body) => '<w:p><w:pPr>' + properties + '</w:pPr>' + text(body) + '</w:p>';
    const indentResult = await importWord(docx({
      styles: '<w:style w:type="paragraph" w:styleId="Base"><w:name w:val="Base"/><w:pPr><w:ind w:firstLineChars="200"/></w:pPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Derived"><w:name w:val="Derived"/><w:basedOn w:val="Base"/></w:style>',
      body: indented('<w:ind w:firstLine="420"/>', '磅值缩进') +
        indented('<w:ind w:firstLineChars="200" w:firstLine="360"/>', '字符缩进') +
        indented('<w:pStyle w:val="Derived"/>', '样式继承') +
        indented('<w:pStyle w:val="Derived"/><w:ind w:firstLine="0"/>', '取消缩进') + paragraph('普通段落'),
    }));
    assert.equal(indentResult.html, '<p style="text-indent:21pt">磅值缩进</p><p style="text-indent:2em">字符缩进</p>' +
      '<p style="text-indent:2em">样式继承</p><p>取消缩进</p><p>普通段落</p>');
    const rich = await importWord(docx({ body: '<w:p><w:r><w:rPr><w:b/><w:u w:val="single"/><w:i/></w:rPr><w:t>加粗下划线斜体</w:t></w:r></w:p>' }));
    assert.match(rich.html, /<strong>/); assert.match(rich.html, /<u>/); assert.match(rich.html, /<em>/);
    assert.match(rich.html, /加粗下划线斜体/);
    assert.equal((await importWord(docx(), { filename: path.join(temp, 'never-read.docx') })).html, '<p>Fixture article</p>', 'filename is metadata, never an input file path');
    const jpeg = await importWord(docx({ body: '<w:p>' + drawing('photo') + '</w:p>',
      relationships: [{ id: 'photo', target: 'media/photo.jpg' }], images: [{ name: 'photo.jpg', data: JPEG }] }));
    assert.match(jpeg.html, /src="data:image\/jpeg;base64,/);
    console.log('PASS Word import: title, paragraphs and inline images preserve order and bytes; pure text and filename metadata.');

    const compatibility = (choice, fallback) => '<compat:AlternateContent xmlns:compat="http://schemas.openxmlformats.org/markup-compatibility/2006"><compat:Choice Requires="pic">' + choice + '</compat:Choice>' +
      (fallback === undefined ? '' : '<compat:Fallback>' + fallback + '</compat:Fallback>') + '</compat:AlternateContent>';
    const pictureParagraph = '<w:p>' + drawing('one') + '</w:p>';
    const alternatives = body => docx({ body: paragraph('before') + body + paragraph('after'),
      relationships: [{ id: 'one', target: 'media/one.png' }], images: [{ name: 'one.png' }] });
    await rejects(alternatives(compatibility(pictureParagraph)), 'WORD_IMAGE_UNSUPPORTED');
    await rejects(alternatives(compatibility(pictureParagraph, paragraph('text fallback without picture'))), 'WORD_IMAGE_UNSUPPORTED');
    await rejects(alternatives(compatibility(pictureParagraph + pictureParagraph, pictureParagraph)), 'WORD_IMAGE_UNSUPPORTED');
    const fallback = await importWord(alternatives(compatibility(pictureParagraph, pictureParagraph)));
    assert.equal((fallback.html.match(/<img /g) || []).length, 1, 'valid alternate/fallback representations are not counted twice');
    console.log('PASS Word compatibility: Choice-only/missing fallback pictures cannot silently disappear; usable fallback pictures remain supported.');

    const damaged = data => docx({ body: '<w:p>' + drawing('damaged') + '</w:p>', relationships: [{ id: 'damaged', target: 'media/damaged.png' }], images: [{ name: 'damaged.png', data }] });
    const badCrc = Buffer.from(PNG); badCrc[41] ^= 1;
    for (const data of [PNG.subarray(0, 8), PNG.subarray(0, 33), PNG.subarray(0, PNG.length - 12), badCrc,
      Buffer.concat([PNG.subarray(0, 33), PNG.subarray(PNG.length - 12)]),
      JPEG.subarray(0, 3), JPEG.subarray(0, JPEG.length - 2), Buffer.from([255, 216, 255, 224, 255, 255, 255, 217]),
      Buffer.from('GIF89a'), Buffer.from('BM'), Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.from('\0\0\0\x10ftypavif\0\0\0\0')]) {
      await rejects(damaged(data), 'WORD_IMAGE_INVALID');
    }
    console.log('PASS Word raster structure: truncated PNG/JPEG and header-only raster payloads fail; PNG chunks/CRC/data/end and JPEG frame/scan/end are required.');

    let networkRequests = 0;
    server = http.createServer((req, res) => { networkRequests++; res.end(PNG); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const remote = 'http://127.0.0.1:' + server.address().port + '/external.png';
    await rejects(docx({ body: '<w:p>' + drawing('external', true) + '</w:p>', relationships: [{ id: 'external', target: remote, external: true }] }), 'WORD_IMAGE_MISSING');
    const secret = path.join(temp, 'private-image.png'); fs.writeFileSync(secret, PNG);
    await rejects(docx({ body: '<w:p>' + drawing('external', true) + '</w:p>', relationships: [{ id: 'external', target: 'file:///' + secret.replace(/\\/g, '/'), external: true }] }), 'WORD_IMAGE_MISSING');
    assert.equal(networkRequests, 0, 'external image relationships never fetch the network');
    await rejects(docx({ body: '<w:p>' + drawing('missing') + '</w:p>', relationships: [{ id: 'missing', target: 'media/missing.png' }] }), 'WORD_IMAGE_MISSING');
    await rejects(docx({ body: '<w:p>' + drawing('vector') + '</w:p>', relationships: [{ id: 'vector', target: 'media/vector.svg' }], images: [{ name: 'vector.svg', data: '<svg><script>alert(1)</script></svg>' }] }), 'WORD_IMAGE_UNSUPPORTED');
    await rejects(docx({ body: '<w:p>' + drawing('vector') + '</w:p>', relationships: [{ id: 'vector', target: 'media/vector.emf' }], images: [{ name: 'vector.emf', data: Buffer.alloc(128) }] }), 'WORD_IMAGE_UNSUPPORTED');
    const sanitized = await importWord(docx({ body: paragraph('<script>alert("text")</script>') + '<w:p><w:hyperlink r:id="unsafe">' + text('unsafe link') + '</w:hyperlink></w:p>', relationships: [{ id: 'unsafe', type: 'hyperlink', target: 'javascript:alert(1)', external: true }] }));
    assert.ok(!sanitized.html.includes('<script>') && !sanitized.html.includes('href="javascript:'));
    assert.ok(sanitized.html.includes('&lt;script&gt;'));
    console.log('PASS Word security: external network/local images are not read; missing/unsupported images fail; active HTML and link schemes are sanitized.');

    await rejects(Buffer.alloc(0), 'WORD_INPUT_INVALID');
    await rejects(Buffer.alloc(100 * 1024 * 1024 + 1), 'WORD_INPUT_LIMIT');
    await rejects(Buffer.from('old doc'), 'WORD_LEGACY_UNSUPPORTED', 'legacy.doc');
    await rejects(Buffer.from('macro document'), 'WORD_FORMAT_UNSUPPORTED', 'unsafe.docm');
    await rejects(Buffer.from('not a ZIP'), 'WORD_DOCX_INVALID');
    await rejects(docx({ body: '' }), 'WORD_EMPTY');
    const normal = packageEntries();
    await rejects(zip([...normal, { name: '../outside.txt', data: 'unsafe' }]), 'WORD_DOCX_INVALID');
    await rejects(zip([...normal, { name: 'word/C:/outside.txt', data: 'unsafe' }]), 'WORD_ZIP_PATH');
    await rejects(zip([...normal, { name: 'word/document.xml', data: 'duplicate' }]), 'WORD_ZIP_DUPLICATE');
    await rejects(zip([...normal, { name: 'word/vbaProject.bin', data: 'macro' }]), 'WORD_ACTIVE_CONTENT');
    await rejects(zip([...normal, { name: 'word/embeddings/object.bin', data: 'object' }]), 'WORD_ACTIVE_CONTENT');
    await rejects(docx({ body: '<w:p><w:object/></w:p>' }), 'WORD_ACTIVE_CONTENT');
    await rejects(docx({ types: '<Override PartName="/word/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/>' }), 'WORD_ACTIVE_CONTENT');
    await rejects(zip([...normal, { name: 'word/extra.xml', data: '<!DOCTYPE root [<!ENTITY x SYSTEM "file:///private">]><root>&x;</root>' }]), 'WORD_XML_ENTITIES');
    await rejects(zip([...normal, { name: 'word/utf16.xml', data: Buffer.concat([Buffer.from([255, 254]), Buffer.from('<!DOCTYPE root><root/>', 'utf16le')]) }]), 'WORD_XML_ENTITIES');
    await rejects(zip([...normal, { name: 'word/encrypted.xml', data: 'locked', encrypted: true }]), 'WORD_ENCRYPTED');
    await rejects(zip([...normal, { name: 'word/bad-crc.xml', data: '<root/>', crc: 0 }]), 'WORD_ZIP_INVALID');
    console.log('PASS Word package checks: invalid/old/encrypted input, unsafe paths, duplicate parts, macros/objects, XML entities and CRC corruption fail closed.');

    await rejects(docx({ images: Array.from({ length: 21 }, (_, i) => ({ name: i + '.png' })) }), 'WORD_IMAGE_LIMIT');
    await rejects(docx({ body: '<w:p>' + drawing('same').repeat(21) + '</w:p>', relationships: [{ id: 'same', target: 'media/one.png' }], images: [{ name: 'one.png' }] }), 'WORD_IMAGE_LIMIT');
    await rejects(zip([...normal, { name: 'word/media/large.png', data: PNG, declared: 10 * 1024 * 1024 + 1 }]), 'WORD_PART_LIMIT');
    await rejects(zip([...normal, { name: 'word/large.xml', data: '<a/>', declared: 8 * 1024 * 1024 + 1 }]), 'WORD_PART_LIMIT');
    await rejects(zip([...normal, { name: 'word/zip-bomb.bin', data: 'small', declared: 161 * 1024 * 1024 }]), 'WORD_ZIP_LIMIT');
    await rejects(zip([...normal, ...Array.from({ length: 2000 }, (_, i) => ({ name: 'unused/' + i, data: '' }))]), 'WORD_ZIP_LIMIT');
    await rejects(docx({ body: paragraph('x'.repeat(2 * 1024 * 1024 + 1)) }), 'WORD_TEXT_LIMIT');
    console.log('PASS Word limits: 100MB input, 160MB expansion, 2000 entries, 8MB XML, 10MB images, 20 files/occurrences and 2MB text are bounded.');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    const absolute = path.resolve(temp);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-word-import-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
