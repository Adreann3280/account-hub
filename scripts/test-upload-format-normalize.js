'use strict';
// Pure unit test for byte-first upload validation/normalization. No server, no browser.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const uploadSafety = require('../lib/upload-safety');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-upload-format-'));
let checks = 0;
const ok = (value, message) => { assert.ok(value, message); checks++; };
const eq = (actual, expected, message) => { assert.equal(actual, expected, message); checks++; };

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64');
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
const MOV_QT = Buffer.from('00000014667479707174202000000000', 'hex');
const MP4_ISOM = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
const MP4_AVC1 = Buffer.from('000000186674797061766331000000006176633169736f6d', 'hex');
const AVIF_MIF1 = Buffer.from('00000018667479706d6966310000000061766966', 'hex');
const HEIC_MIF1 = Buffer.from('00000018667479706d696631000000006d696631', 'hex');
const BMP = (() => {
  const b = Buffer.alloc(64);
  b.write('BM', 0, 'latin1');
  b.writeUInt32LE(64, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(1, 18);
  b.writeInt32LE(1, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  return b;
})();
// 188 字节一个包，同步位在 0/188/376；M2TS 是 4 字节时间戳 + 188 字节包，同步位在 4/196/388
const TS = (() => { const b = Buffer.alloc(600); for (let i = 0; i < b.length; i += 188) b[i] = 0x47; return b; })();
const M2TS = (() => { const b = Buffer.alloc(600); for (let i = 4; i < b.length; i += 192) b[i] = 0x47; return b; })();
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
const ZEROS = Buffer.alloc(64);
const HTML = Buffer.from('<!doctype html><html><body>hi</body></html>');

function makeFile(name, bytes) {
  const ext = path.extname(name);
  const filename = Date.now() + '-' + crypto.randomBytes(4).toString('hex') + ext;
  const filePath = path.join(temp, filename);
  fs.writeFileSync(filePath, bytes);
  return { originalname: name, path: filePath, filename, mimetype: 'application/octet-stream', size: bytes.length };
}
function makeReq(files) {
  const req = { files: {} };
  for (const item of files) (req.files[item.field] ||= []).push(item.file);
  return req;
}
async function expect415(files, fragments, forbidden) {
  let error = null;
  try { await uploadSafety.validateUploads(makeReq(files)); } catch (e) { error = e; }
  ok(error, '应当抛出 415');
  eq(error.status, 415, '错误状态码应为 415');
  for (const fragment of fragments) ok(error.message.includes(fragment), `文案应包含：${fragment}（实际：${error.message}）`);
  for (const text of forbidden) ok(!error.message.includes(text), `文案不得包含内部文件名：${text}`);
  return error;
}
function assertRenamed(file, beforePath, ext, mime, fromExt) {
  ok(!fs.existsSync(beforePath), `旧文件应已改名：${path.basename(beforePath)}`);
  eq(path.extname(file.path), '.' + ext, '磁盘路径扩展名');
  eq(file.filename, path.basename(file.path), 'filename 应与磁盘一致');
  eq(path.extname(file.originalname), '.' + ext, 'originalname 扩展名');
  eq(file.mimetype, mime, 'mimetype');
  eq(file.formatCorrected.to, ext, 'formatCorrected.to');
  eq(file.formatCorrected.from, fromExt, 'formatCorrected.from');
  ok(fs.existsSync(file.path), '新文件应存在');
}

(async () => {
  try {
    // ---- detectFormat 覆盖全部白名单魔数 ----
    const cases = [
      [PNG, '.png', 'png', 'image'],
      [JPEG, '.jpg', 'jpg', 'image'],
      [JPEG, '.jpeg', 'jpg', 'image'],
      [Buffer.from('GIF89a' + 'x'.repeat(10)), '.gif', 'gif', 'image'],
      [BMP, '.bmp', 'bmp', 'image'],
      [WEBP, '.webp', 'webp', 'image'],
      [Buffer.from('00000018667479706176696600000000', 'hex'), '.avif', 'avif', 'image'],
      // major brand 是 mif1、compatible brands 里才写 avif 的真实 AVIF 文件
      [AVIF_MIF1, '.png', 'avif', 'image'],
      // 只有 mif1、没有 avif 的 HEIF：识别成图片但不在白名单，后续 415（不能当 mp4 放行）
      [HEIC_MIF1, '.heic', 'heic', 'image'],
      [MP4_ISOM, '.mp4', 'mp4', 'video'],
      [MP4_ISOM, '.m4v', 'mp4', 'video'],
      [MP4_ISOM, '.mov', 'mp4', 'video'],
      [MP4_AVC1, '.mp4', 'mp4', 'video'],
      [MOV_QT, '.mp4', 'mov', 'video'],
      [Buffer.from('000000086d6f6f76', 'hex') /* 老 mov: moov 开头 */, '.mov', 'mov', 'video'],
      [Buffer.from('1a45dfa3' + 'x'.repeat(30), 'hex'), '.webm', 'webm', 'video'],
      [Buffer.from('1a45dfa3' + 'x'.repeat(30), 'hex'), '.mkv', 'mkv', 'video'],
      [Buffer.from('RIFF' + 'x'.repeat(4) + 'AVI ' + 'x'.repeat(20)), '.avi', 'avi', 'video'],
      [Buffer.from('FLV' + 'x'.repeat(20)), '.flv', 'flv', 'video'],
      [Buffer.from('3026b2758e66cf11a6d900aa0062ce6c' + 'x'.repeat(8), 'hex'), '.wmv', 'wmv', 'video'],
      [TS, '.ts', 'ts', 'video'],
      [TS, '.mts', 'mts', 'video'],
      [M2TS, '.m2ts', 'm2ts', 'video'],
    ];
    for (const [bytes, declared, ext, kind] of cases) {
      const format = uploadSafety.detectFormat(bytes, declared);
      ok(format, `${declared} 应识别出格式`);
      eq(format.ext, ext, `${declared} 识别 ext`);
      eq(format.kind, kind, `${declared} 识别 kind`);
      ok(format.mime, `${format.ext} 应有 MIME`);
      ok(uploadSafety.MIME_BY_EXT[format.ext], `${format.ext} 应有 MIME_BY_EXT 条目`);
    }
    eq(uploadSafety.detectFormat(SVG, '.png'), null, 'SVG 不应被识别');
    eq(uploadSafety.detectFormat(ZEROS, '.png'), null, '全零不应被识别');
    eq(uploadSafety.detectFormat(HTML, '.png'), null, 'HTML 不应被识别');
    // 扩展名不再是判据后，弱魔数必须收紧：首字节是 'G' 的文本、以 'BM' 开头的文本都不是媒体
    eq(uploadSafety.detectFormat(Buffer.from('Good morning, this is a text file. ' + 'x'.repeat(400)), '.ts'), null,
      '首字节 0x47 但无 188 包同步的文本不应识别为 TS');
    eq(uploadSafety.detectFormat(Buffer.from('BMW is a car brand, not a bitmap image'), '.bmp'), null,
      '只有 BM 前缀的文本不应识别为 BMP');
    eq(uploadSafety.detectFormat(BMP.subarray(0, 10), '.bmp'), null, '截断的 BMP 不应识别');
    eq(uploadSafety.detectFormat(BMP, '.bmp', 10), null, 'BMP 头声明长度大于实际文件不应识别');

    // ---- fileFilter 只拦异常名，不按扩展名拒绝 ----
    let filterResult = null;
    uploadSafety.fileFilter({}, { originalname: 'no-extension' }, (error, accepted) => { filterResult = { error, accepted }; });
    eq(filterResult.error, null, '无扩展名不应在 fileFilter 被拒');
    eq(filterResult.accepted, true, '无扩展名应放行给字节校验');
    uploadSafety.fileFilter({}, { originalname: '   ' }, (error) => { filterResult = { error }; });
    eq(filterResult.error.status, 415, '空文件名应被拒');

    // ---- JPEG 字节名叫 .png（复现用户报错）→ 归一化 ----
    {
      const file = makeFile('article-image-1.png', JPEG);
      const before = file.path;
      const result = await uploadSafety.validateUploads(makeReq([{ field: 'images', file }]));
      eq(result.corrected.length, 1, '应记录一条归一化');
      assertRenamed(file, before, 'jpg', 'image/jpeg', 'png');
      eq(result.corrected[0].field, 'images', 'corrected 应带字段名');
      eq(result.corrected[0].fromPath, before, 'corrected 应带旧路径');
      eq(result.corrected[0].toPath, file.path, 'corrected 应带新路径');
    }

    // ---- WebP 字节名叫 .png → 归一化 ----
    {
      const file = makeFile('paste-image.png', WEBP);
      const before = file.path;
      await uploadSafety.validateUploads(makeReq([{ field: 'cover', file }]));
      assertRenamed(file, before, 'webp', 'image/webp', 'png');
    }

    // ---- PNG 字节名叫 .jpg → 归一化 ----
    {
      const file = makeFile('x.jpg', PNG);
      const before = file.path;
      await uploadSafety.validateUploads(makeReq([{ field: 'images', file }]));
      assertRenamed(file, before, 'png', 'image/png', 'jpg');
    }

    // ---- PNG 字节无扩展名 → 归一化（证明 fileFilter 放宽后仍能通过）----
    {
      const file = makeFile('article-image-5', PNG);
      const before = file.path;
      await uploadSafety.validateUploads(makeReq([{ field: 'images', file }]));
      assertRenamed(file, before, 'png', 'image/png', '');
      eq(file.originalname, 'article-image-5.png', '无扩展名文件应补全');
    }

    // ---- mp4/mov 同家族按真实品牌改名 ----
    {
      const file = makeFile('a.mp4', MOV_QT);
      const before = file.path;
      await uploadSafety.validateUploads(makeReq([{ field: 'video', file }]));
      assertRenamed(file, before, 'mov', 'video/quicktime', 'mp4');
    }
    {
      const file = makeFile('a.mov', MP4_ISOM);
      const before = file.path;
      await uploadSafety.validateUploads(makeReq([{ field: 'video', file }]));
      assertRenamed(file, before, 'mp4', 'video/mp4', 'mov');
    }
    {
      // .m4v 与 mp4 同家族，视为相容，不改名
      const file = makeFile('a.m4v', MP4_ISOM);
      const before = file.path;
      const result = await uploadSafety.validateUploads(makeReq([{ field: 'video', file }]));
      eq(result.corrected.length, 0, '.m4v 是 mp4 家族，不应改名');
      eq(file.path, before, '.m4v 路径应保持');
    }
    {
      // 188 字节 TS 被声明成 m2ts：包结构不符，归一化为 .ts
      const file = makeFile('a.m2ts', TS);
      const before = file.path;
      await uploadSafety.validateUploads(makeReq([{ field: 'video', file }]));
      assertRenamed(file, before, 'ts', 'video/mp2t', 'm2ts');
    }
    {
      // 4+188 字节 M2TS 被声明成 .ts：归一化为 .m2ts
      const file = makeFile('a.ts', M2TS);
      const before = file.path;
      await uploadSafety.validateUploads(makeReq([{ field: 'video', file }]));
      assertRenamed(file, before, 'm2ts', 'video/mp2t', 'ts');
    }
    {
      // .mts 是 188 字节 TS 的合法写法，不改名
      const file = makeFile('a.mts', TS);
      const before = file.path;
      const result = await uploadSafety.validateUploads(makeReq([{ field: 'video', file }]));
      eq(result.corrected.length, 0, '.mts 与 188 字节 TS 包结构一致，不应改名');
      eq(file.path, before, '.mts 路径应保持');
    }
    {
      // .jpeg 是 JPEG 的合法写法，声明一致时不改名
      const file = makeFile('a.jpeg', JPEG);
      const before = file.path;
      const result = await uploadSafety.validateUploads(makeReq([{ field: 'images', file }]));
      eq(result.corrected.length, 0, '.jpeg 是 jpeg 家族，不应改名');
      eq(file.path, before, '.jpeg 路径应保持');
    }
    {
      // .jfif 只是 Windows 的 JPEG 别名：下游当它是 image/pjpeg、安卓白名单也不认，
      // 所以必须归一化成 .jpg（.jfif 仍留在 IMAGES 里，旧文件照常能访问）
      ok(uploadSafety.IMAGES.has('.jfif'), '.jfif 应仍在 IMAGES 白名单（旧文件兼容）');
      ok(!uploadSafety.JPEG_EXTS.has('.jfif'), '.jfif 不应再被当作「相容扩展名」');
      const file = makeFile('a.jfif', JPEG);
      const before = file.path;
      const result = await uploadSafety.validateUploads(makeReq([{ field: 'images', file }]));
      eq(result.corrected.length, 1, '.jfif 应记录一条归一化');
      assertRenamed(file, before, 'jpg', 'image/jpeg', 'jfif');
      eq(file.originalname, 'a.jpg', '.jfif 原标题应只换扩展名');
    }

    // ---- 完全一致时不改名 ----
    {
      const file = makeFile('right.png', PNG);
      const before = file.path;
      const result = await uploadSafety.validateUploads(makeReq([{ field: 'images', file }]));
      eq(result.corrected.length, 0, '一致时不应记录归一化');
      eq(file.path, before, '一致时不应改名');
    }

    // ---- 非法字节：415，文案可操作且不泄漏内部文件名 ----
    await expect415([{ field: 'images', file: makeFile('a.png', SVG) }],
      ['第 1 张图片', '不是支持的图片格式', 'PNG/JPG/GIF/WebP/BMP/AVIF'], ['a.png']);
    await expect415([{ field: 'images', file: makeFile('corrupt.png', ZEROS) }],
      ['第 1 张图片', '请换一张图片后重试'], ['corrupt.png']);
    await expect415([{ field: 'video', file: makeFile('fake.mp4', HTML) }],
      ['视频文件', '不是支持的视频格式'], ['fake.mp4']);
    // 图片字段里放真实视频：按「不是图片」拒绝
    await expect415([{ field: 'images', file: makeFile('clip.png', MP4_ISOM) }],
      ['第 1 张图片'], ['clip.png']);
    // 第 2 张才坏：序号要准，且第 1 张不能被提前改名（原子性）
    {
      const first = makeFile('first.png', JPEG);
      const firstPath = first.path;
      await expect415([
        { field: 'images', file: first },
        { field: 'images', file: makeFile('second.png', SVG) },
      ], ['第 2 张图片'], ['second.png']);
      eq(first.path, firstPath, '失败时不应提前改名前面的文件');
      ok(fs.existsSync(firstPath), '失败时前面文件应原样保留供 lifecycle 清理');
    }

    console.log(`PASS test-upload-format-normalize（${checks} 项断言）`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error('FAIL test-upload-format-normalize:', error && error.stack || error);
  process.exitCode = 1;
});
