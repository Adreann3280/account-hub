'use strict';
// Browser module in a VM, generated clipboard strings only; no browser, Word,
// real clipboard, local files, application data, network or accounts are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const window = { File };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/clipboard-rtf.js'), 'utf8'), { window });
const read = window.ClipboardRtf.images;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
const JPEG = Buffer.from([255, 216, 255, 224, 0, 2, 255, 217]);
const rtf = value => '{\\rtf1\\ansi ' + value + '}';
const pict = (format, bytes) => '{\\pict\\' + format + '\\picw1\\pich1 ' + bytes.toString('hex') + '}';
const bytes = async file => Buffer.from(await file.arrayBuffer());
const errors = (value, expected) => assert.throws(() => read(value), error => expected.test(error.message));

(async () => {
  const ordered = read(rtf(pict('pngblip', PNG) + ' between ' + pict('jpegblip', JPEG)));
  assert.equal(ordered.length, 2);
  assert.deepEqual(Array.from(ordered, file => file.type), ['image/png', 'image/jpeg']);
  assert.deepEqual(Array.from(ordered, file => file.name), ['clipboard-rtf-1.png', 'clipboard-rtf-2.jpg']);
  assert.deepEqual(await bytes(ordered[0]), PNG); assert.deepEqual(await bytes(ordered[1]), JPEG);
  assert.equal(ordered[0].size, PNG.length);
  assert.equal(read(rtf(String.raw`text \{ escaped braces \} \\ \'7b \'7d`)).length, 0);
  assert.equal(read(rtf('普通正文，没有图片')).length, 0);
  assert.equal(read('').length, 0); assert.equal(read(' \r\n ').length, 0);
  console.log('PASS RTF clipboard: PNG/JPEG bytes, MIME, filenames and order; escaped braces/backslashes/hex text remain text.');

  const nested = read(rtf('{\\pict\\pngblip{\\*\\blipuid DEADBEEF}\\picw1 ' + PNG.toString('hex').replace(/(.{16})/g, '$1\r\n') + '}'));
  assert.equal(nested.length, 1); assert.deepEqual(await bytes(nested[0]), PNG, 'nested metadata must not pollute image hex');
  assert.equal(read(rtf('{\\object{\\objdata ' + PNG.toString('hex') + '}{\\result ' + pict('pngblip', PNG) + '}}')).length, 0, 'object preview icons are not article pictures');
  assert.equal(read(rtf('{\\*\\unknownDestination ' + pict('pngblip', PNG) + '}')).length, 0, 'unknown ignorable destinations do not create fallback images');
  assert.equal(read(rtf(pict('emfblip', Buffer.alloc(40)))).length, 0);
  const replacement = Buffer.concat([PNG, Buffer.from('different fallback')]);
  const duplicateFallback = read(rtf('{\\*\\shppict' + pict('pngblip', PNG) + '}{\\nonshppict' + pict('pngblip', replacement) + '}'));
  assert.equal(duplicateFallback.length, 1); assert.deepEqual(await bytes(duplicateFallback[0]), PNG, 'a supported shape picture suppresses its nonshape fallback');
  const emfFallback = read(rtf('{\\*\\shppict' + pict('emfblip', Buffer.alloc(40)) + '}{\\nonshppict' + pict('pngblip', PNG) + '}'));
  assert.equal(emfFallback.length, 1); assert.deepEqual(await bytes(emfFallback[0]), PNG, 'unsupported EMF may use a genuine PNG fallback');
  assert.equal(read(rtf('{\\nonshppict' + pict('pngblip', PNG) + '}')).length, 1);
  assert.equal(read(rtf('{\\*\\shppict' + pict('pngblip', PNG) + '} different picture {\\nonshppict' + pict('pngblip', replacement) + '}')).length, 2, 'unrelated images are not content-deduplicated');
  console.log('PASS RTF structure: nested metadata ignored, objects excluded, EMF skipped, paired rich/fallback pictures are not duplicated.');

  errors(rtf(pict('pngblip', JPEG)), /PNG/);
  errors(rtf(pict('jpegblip', PNG)), /JPEG/);
  errors(rtf('{\\pict\\pngblip 8950f}'), /不完整/);
  errors(rtf('{\\pict\\pngblip 89zz}'), /损坏/);
  errors(rtf('{\\pict\\pngblip}'), /为空|不完整/);
  errors(rtf('{\\pict\\pngblip 89504e470d0a1a0a}'), /PNG/);
  errors(rtf('{\\pict\\jpegblip ffd8ffe0}'), /JPEG/);
  errors(rtf('{\\pict\\pngblip\\jpegblip ' + PNG.toString('hex') + '}'), /冲突/);
  errors(rtf('{\\pict ' + PNG.toString('hex') + '}'), /格式声明/);
  errors(rtf('{\\pict\\pngblip ' + pict('pngblip', PNG) + '}'), /嵌套|歧义/);
  errors(rtf("{\\pict\\pngblip \\'89" + PNG.toString('hex') + '}'), /转义字节/);
  errors(rtf('{\\pict\\pngblip \\{ ' + PNG.toString('hex') + '}'), /无效转义/);
  errors(rtf('{\\pict\\pngblip\\bin8 abcdefgh}'), /二进制/);
  errors(rtf('{\\object\\bin8 abcdefgh}'), /二进制/);
  errors('{\\rtf1 {broken}', /闭合/); errors('{\\rtf1}}', /闭合|尾部/);
  errors('{\\rtf1} trailing', /尾部/); errors('{\\rtf1}{\\rtf1}', /多个/);
  errors('{hello}', /文档头/); errors('not rtf', /文档头/);
  errors('{\\rtf1 text \\', /不完整/);
  errors(rtf('\\' + 'x'.repeat(65)), /控制字过长/);
  errors(rtf('\\picw9999999999999'), /控制参数过长/);
  errors(null, /格式无效/);
  console.log('PASS RTF failures: corrupt/odd hex, wrong magic, unsupported binary, picture ambiguity, escaped image data and malformed groups report clear errors.');

  errors(rtf(Array.from({ length: 21 }, () => pict('pngblip', PNG)).join('')), /20 张/);
  errors(rtf('{'.repeat(256) + 'text' + '}'.repeat(256)), /嵌套过深/);
  const limit = 100 * 1024 * 1024;
  assert.equal(read(rtf('中'.repeat(9 * 1024 * 1024))).length, 0, 'RTF over the former 25MB UTF-8 limit is accepted');
  assert.equal(read(rtf(' '.repeat(limit - rtf('').length))).length, 0, 'exactly 100MB is accepted');
  errors(rtf('x'.repeat(limit)), /100MB/);
  errors(' '.repeat(limit + 1), /100MB/);
  errors(rtf('中'.repeat(Math.floor(limit / 3) + 1)), /100MB/);
  errors(rtf('{\\pict\\pngblip ' + '00'.repeat(10 * 1024 * 1024 + 1) + '}'), /10MB/);
  console.log('PASS RTF limits: 20 images, 10MB single image, 100MB UTF-8 input including the exact boundary, multibyte text and whitespace, and bounded nesting.');
})().catch(error => { console.error(error); process.exitCode = 1; });
