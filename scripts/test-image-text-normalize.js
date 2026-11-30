'use strict';
// 图文图片统一化（lib/image-text-normalize.js）单元测试。
// 规则来源：用户 2026-11-24 要求「图文图片一律 jpg；>3MB 压到 3MB 内；≤3MB 的图片不做修改」。
// 三条分支必须互不重叠，所以这里逐条钉住：keep / convert(只换格式不缩放) / compress(降质量+缩图)。
// 夹具全部用内置 ffmpeg 现造，不依赖用户图片。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const ffprobe = require('ffprobe-static');
const normalize = require('../lib/image-text-normalize');
const { probeImage } = require('../lib/article-image-normalize');

const MB = 1024 * 1024;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-image-text-'));
let checks = 0;
const ok = (value, message) => { assert.ok(value, message); checks++; };
const eq = (actual, expected, message) => { assert.equal(actual, expected, message); checks++; };
const match = (value, pattern, message) => { assert.match(value, pattern, message); checks++; };
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function runFfmpeg(args) {
  execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args],
    { timeout: 120000, windowsHide: true });
}
/** 造一张静图；extra 里可以带 -q:v / -pix_fmt 等编码参数 */
function still(name, filter, extra = []) {
  const file = path.join(temp, name);
  runFfmpeg(['-f', 'lavfi', '-i', filter, '-frames:v', '1', ...extra, file]);
  return file;
}
/** 仿 multer 文件对象：拷到独立文件名，避免测试之间互相删除 */
function makeFile(sourcePath, originalname) {
  const ext = path.extname(originalname);
  const filename = Date.now() + '-' + crypto.randomBytes(4).toString('hex') + ext;
  const filePath = path.join(temp, filename);
  fs.copyFileSync(sourcePath, filePath);
  return { originalname, path: filePath, filename, mimetype: 'application/octet-stream', size: fs.statSync(filePath).size };
}
/** probeImage 是 async 的，这里必须 await，否则拿到的宽高永远是 undefined（断言会假通过） */
const dims = (file) => probeImage(file);
/** 左上角像素（判断透明区转白底还是变黑块）；用 scale 而不是 crop，避免 yuv420 下 1x1 裁剪非法 */
const cornerPixel = (file) => execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', file,
  '-vf', 'format=rgb24,scale=1:1:flags=neighbor', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
{ maxBuffer: 1024 * 1024, timeout: 30000, windowsHide: true });
/** 统一化真正产出的新文件（属于正常结果，不算半成品） */
const produced = new Set();
/** 没有被任何结果引用的 imgtext-* 才算半成品残留 */
const leftovers = () => fs.readdirSync(temp)
  .filter((name) => name.startsWith('imgtext-') && !produced.has(name));

(async () => {
  try {
    eq(normalize.MAX_BYTES, 3 * MB, '单张上限 3MB');

    /* ---------- 分支 1：已经是 JPEG 且 ≤3MB → 一个字节都不动 ---------- */
    {
      const source = still('small.jpg', 'testsrc2=s=1200x800', ['-q:v', '3']);
      const file = makeFile(source, '车展现场.jpg');
      const bytes = file.size;
      ok(bytes <= normalize.MAX_BYTES, '夹具本身应 ≤3MB（实际 ' + bytes + '）');
      const before = sha(file.path);
      const adopt = [];
      const result = await normalize.normalizeImageTextImage({}, file,
        { adoptRename: (_req, from, to) => { adopt.push([from, to]); return true; } });
      eq(result.imageNormalize.mode, 'keep', '小 JPEG 走 keep 分支');
      eq(result.path, file.path, 'keep 分支不改路径');
      eq(result.size, bytes, 'keep 分支体积不变');
      eq(sha(result.path), before, 'keep 分支字节完全一致（不重编码）');
      eq(adopt.length, 0, 'keep 分支不产生新文件，无需移交所有权');
      eq(result.imageNormalize.bytes, bytes, '记录 bytes');
      eq(result.imageNormalize.originalBytes, bytes, 'originalBytes 与 bytes 相同');
      eq(result.imageNormalize.scaled, false, 'keep 分支未缩放');
      ok(fs.existsSync(file.path), '原图保留');
      eq(leftovers().length, 0, 'keep 分支不留下临时文件');
    }

    /* ---------- 分支 2：PNG ≤3MB → 只换格式，尺寸/比例不变 ---------- */
    {
      const source = still('small.png', 'testsrc2=s=1800x1350', ['-pix_fmt', 'rgb24']);
      const file = makeFile(source, 'paste-截图.png');
      const before = file.path;
      const info = await dims(source);
      const adopt = [];
      const result = await normalize.normalizeImageTextImage({}, file,
        { adoptRename: (_req, from, to) => { adopt.push([from, to]); return true; } });
      eq(result.imageNormalize.mode, 'convert', '小 PNG 走 convert 分支');
      eq(path.extname(result.path), '.jpg', 'PNG 应转成 jpg');
      eq(result.mimetype, 'image/jpeg', 'mimetype 改成 jpeg');
      eq(result.originalname, 'paste-截图.jpg', '对外文件名换扩展名且保留中文名');
      eq(path.basename(result.path), result.filename, 'filename 与磁盘一致');
      eq(result.size, fs.statSync(result.path).size, 'size 与实际文件一致');
      eq(adopt.length, 1, 'convert 分支把所有权移交给新文件');
      eq(adopt[0][0], before, 'adoptRename 的 from 是原路径');
      eq(adopt[0][1], result.path, 'adoptRename 的 to 是新路径');
      ok(!fs.existsSync(before), 'convert 成功后删除原文件');
      const after = await dims(result.path);
      eq(after.width, info.width, 'convert 不缩放：宽保持');
      eq(after.height, info.height, 'convert 不缩放：高保持');
      eq(result.imageNormalize.scaled, false, 'convert 分支 scaled=false');
      eq(result.imageNormalize.from, 'png', '记录源格式');
      eq(result.imageNormalize.to, 'jpg', '记录目标格式');
      produced.add(path.basename(result.path));
      eq(leftovers().length, 0, 'convert 分支不留下半成品');
    }

    /* ---------- 分支 2b：透明 PNG ≤3MB → jpg，透明区压白底而不是黑块 ---------- */
    {
      const source = path.join(temp, 'alpha.png');
      runFfmpeg(['-f', 'lavfi', '-i', 'color=c=red@0.0:s=900x600,format=rgba', '-frames:v', '1', '-pix_fmt', 'rgba', source]);
      const file = makeFile(source, 'logo.png');
      const result = await normalize.normalizeImageTextImage({}, file, { adoptRename: () => true });
      eq(path.extname(result.path), '.jpg', '透明 PNG 也统一成 jpg');
      eq(result.imageNormalize.alpha, true, '识别到 alpha');
      produced.add(path.basename(result.path));
      const px = cornerPixel(result.path);
      ok(px[0] >= 250 && px[1] >= 250 && px[2] >= 250, '透明区应变成白色（实际 RGB ' + px[0] + ',' + px[1] + ',' + px[2] + '）');
    }

    /* ---------- 分支 2c：小 WebP → jpg，不放大 ---------- */
    {
      const source = still('small.webp', 'testsrc2=s=800x600', ['-c:v', 'libwebp', '-lossless', '0']);
      const file = makeFile(source, 'webp-photo.webp');
      const result = await normalize.normalizeImageTextImage({}, file, { adoptRename: () => true });
      eq(path.extname(result.path), '.jpg', 'WebP 统一成 jpg');
      produced.add(path.basename(result.path));
      const probe = await dims(result.path);
      eq(probe.width, 800, '小图不放大：宽');
      eq(probe.height, 600, '小图不放大：高');
    }

    /* ---------- 分支 3：>3MB → 压到 3MB 以内 ---------- */
    {
      // testsrc2 的高频噪点最吃码率，q:v 1 下 3200x2400 稳定超过 3MB
      const source = still('big.jpg', 'testsrc2=s=3200x2400,noise=alls=80:allf=t+u', ['-q:v', '1']);
      const sourceBytes = fs.statSync(source).size;
      ok(sourceBytes > normalize.MAX_BYTES, '夹具必须 >3MB（实际 ' + (sourceBytes / MB).toFixed(2) + 'MB）');
      const file = makeFile(source, 'big-photo.jpg');
      const before = file.path;
      const original = await dims(source);
      const result = await normalize.normalizeImageTextImage({}, file, { adoptRename: () => true });
      eq(result.imageNormalize.mode, 'compress', '>3MB 走 compress 分支');
      eq(path.extname(result.path), '.jpg', '输出 jpg');
      ok(result.size <= normalize.MAX_BYTES, '压到 3MB 以内（实际 ' + (result.size / MB).toFixed(2) + 'MB）');
      ok(!fs.existsSync(before), '压缩成功后删除原文件');
      produced.add(path.basename(result.path));
      const after = await dims(result.path);
      ok(after.width <= original.width, '不放大：宽');
      ok(after.height <= original.height, '不放大：高');
      eq(result.imageNormalize.originalBytes, sourceBytes, '记录原始体积');
      eq(result.imageNormalize.originalWidth, original.width, '记录原始宽');
      ok(result.imageNormalize.qscale > normalize.JPEG_QSCALE, '压缩用了比视觉无损更低的质量档');
    }

    /* ---------- 分支 3b：超宽图（>5000px）压到 3MB 以内且宽度 ≤5000 ---------- */
    {
      const source = still('wide.jpg', 'testsrc2=s=5600x1400,noise=alls=80:allf=t+u', ['-q:v', '1']);
      ok(fs.statSync(source).size > normalize.MAX_BYTES, '超宽夹具必须 >3MB');
      const file = makeFile(source, 'wide.jpg');
      const result = await normalize.normalizeImageTextImage({}, file, { adoptRename: () => true });
      ok(result.size <= normalize.MAX_BYTES, '超宽图压到 3MB 以内');
      produced.add(path.basename(result.path));
      const after = await dims(result.path);
      ok(after.width <= normalize.MAX_EDGE, '宽 ≤ ' + normalize.MAX_EDGE + '（实际 ' + after.width + '）');
      eq(result.imageNormalize.scaled, true, '超宽图必然缩放');
    }

    /* ---------- 幂等：压过一次后再来一次必须原样放行 ---------- */
    {
      const source = still('again.jpg', 'testsrc2=s=3000x2000,noise=alls=80:allf=t+u', ['-q:v', '1']);
      const first = makeFile(source, 'again.jpg');
      const once = await normalize.normalizeImageTextImage({}, first, { adoptRename: () => true });
      produced.add(path.basename(once.path));
      const twiceInput = { ...once, originalname: 'again.jpg', size: fs.statSync(once.path).size };
      const before = sha(once.path);
      const twice = await normalize.normalizeImageTextImage({}, twiceInput, { adoptRename: () => true });
      eq(twice.imageNormalize.mode, 'keep', '已压过的 jpg 第二次直接 keep');
      eq(sha(twice.path), before, '第二次不重编码，字节不变');
      eq(leftovers().length, 0, '两次处理不留下半成品');
    }

    /* ---------- 移交所有权失败：保留原图，不留半成品 ---------- */
    {
      const source = still('keep.png', 'testsrc2=s=1000x700', ['-pix_fmt', 'rgb24']);
      const file = makeFile(source, 'keep.png');
      const before = file.path;
      let error = null;
      try { await normalize.normalizeImageTextImage({}, file, { adoptRename: () => false }); }
      catch (e) { error = e; }
      ok(error, '移交所有权失败应抛错');
      match(error.message, /临时文件/, '错误信息应说明临时文件登记失败');
      ok(fs.existsSync(before), '失败时原图必须保留');
      eq(leftovers().length, 0, '失败时不能留下半成品文件');
    }

    /* ---------- 批量：坏图只影响自己 ---------- */
    {
      const good = still('batch.jpg', 'testsrc2=s=1024x768', ['-q:v', '4']);
      const bad = path.join(temp, 'broken.png');
      fs.writeFileSync(bad, Buffer.from('this is not an image'));
      const files = [makeFile(good, 'ok.jpg'), makeFile(bad, 'broken.png'), makeFile(good, 'ok2.jpg')];
      const result = await normalize.normalizeImageTextImages({}, files, { adoptRename: () => true });
      eq(result.files.length, 3, '批量结果数量一致');
      eq(result.files[0].imageNormalize.mode, 'keep', '第 1 张照常处理');
      eq(result.files[1].path, files[1].path, '坏图保留原对象');
      ok(fs.existsSync(files[1].path), '坏图保留原文件');
      eq(result.warnings.length, 1, '坏图记一条 warning');
      eq(result.warnings[0].index, 1, 'warning 记序号');
      eq(result.files[2].path, files[2].path, '第 3 张不受坏图影响');
    }

    /* ---------- 上限口径：3MB 整好边界 ---------- */
    {
      ok(normalize.MAX_BYTES === 3145728, '3MB 按 1024 进制 = 3145728');
      eq(normalize.isJpeg({ codec: 'mjpeg' }), true, 'codec=mjpeg 判为 JPEG');
      eq(normalize.isJpeg({ codec: 'png', pixFmt: 'yuvj420p' }), true, 'pix_fmt=yuvj* 兜底判为 JPEG');
      eq(normalize.isJpeg({ codec: 'png', pixFmt: 'rgba' }), false, 'PNG 不判为 JPEG');
      eq(normalize.isJpeg(null), false, '空探测结果不判为 JPEG');
    }

    console.log(`PASS test-image-text-normalize（${checks} 项断言）`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error('FAIL test-image-text-normalize:', (error && error.stack) || error);
  process.exitCode = 1;
});
