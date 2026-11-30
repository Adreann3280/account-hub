'use strict';
// Unit test for article body image unification: format, max edge, alpha, dedupe of temp files.
// Fixtures are generated with the bundled ffmpeg — no user images, no server, no browser.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const normalize = require('../lib/article-image-normalize');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-image-'));
let checks = 0;
const ok = (value, message) => { assert.ok(value, message); checks++; };
const eq = (actual, expected, message) => { assert.equal(actual, expected, message); checks++; };
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function runFfmpeg(args) {
  execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args],
    { timeout: 60000, windowsHide: true });
}
function still(name, filter, extra = []) {
  const file = path.join(temp, name);
  runFfmpeg(['-f', 'lavfi', '-i', filter, '-frames:v', '1', ...extra, file]);
  return file;
}
function makeFile(sourcePath, originalname) {
  const ext = path.extname(originalname);
  const filename = Date.now() + '-' + crypto.randomBytes(4).toString('hex') + ext;
  const filePath = path.join(temp, filename);
  fs.copyFileSync(sourcePath, filePath);
  return { originalname, path: filePath, filename, mimetype: 'application/octet-stream',
    size: fs.statSync(filePath).size };
}
const probeJson = file => JSON.parse(execFileSync(require('ffprobe-static').path,
  ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,pix_fmt',
    '-show_entries', 'stream=nb_frames', '-of', 'json', file], { encoding: 'utf8' })).streams[0];
const cornerPixel = file => execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', file,
  '-vf', 'crop=1:1:0:0,format=rgba', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'],
{ maxBuffer: 1024 * 1024, timeout: 30000, windowsHide: true });

(async () => {
  try {
    eq(normalize.MAX_EDGE, 1600, '最长边上限');
    // ---- targetSize：只缩小不放大，宽高取偶数 ----
    assert.deepEqual(normalize.targetSize(2000, 1200), { width: 1600, height: 960, scaled: true });
    assert.deepEqual(normalize.targetSize(800, 600), { width: 800, height: 600, scaled: false });
    assert.deepEqual(normalize.targetSize(1701, 1601), { width: 1600, height: 1506, scaled: true });
    assert.deepEqual(normalize.targetSize(1600, 1600), { width: 1600, height: 1600, scaled: false });
    checks += 4;

    // ---- 大尺寸不透明 JPEG：1600 内 + JPEG 输出 ----
    const bigJpeg = still('big.jpg', 'testsrc2=s=2000x1200', ['-q:v', '3']);
    {
      const file = makeFile(bigJpeg, 'article-image-1.jpg');
      const before = file.path;
      const adopt = [];
      const result = await normalize.normalizeArticleImage({}, file,
        { adoptRename: (_req, from, to) => { adopt.push([from, to]); return true; } });
      ok(!fs.existsSync(before), '统一化后原文件应被删除');
      eq(adopt.length, 1, '应把生命周期所有权从原文件移交到新文件');
      eq(adopt[0][0], before, 'adoptRename 的 from');
      eq(adopt[0][1], result.path, 'adoptRename 的 to');
      eq(path.extname(result.path), '.jpg', '不透明图应输出 JPEG');
      eq(result.mimetype, 'image/jpeg', 'JPEG mimetype');
      eq(result.originalname, 'article-image-1.jpg', '对外文件名同步换扩展名');
      eq(path.basename(result.path), result.filename, 'filename 与磁盘一致');
      eq(result.size, fs.statSync(result.path).size, 'size 与实际文件一致');
      const probe = probeJson(result.path);
      eq(Number(probe.width), 1600, '宽缩到 1600');
      eq(Number(probe.height), 960, '高按比例');
      eq(result.imageNormalize.originalWidth, 2000, '记录原始宽');
      eq(result.imageNormalize.originalHeight, 1200, '记录原始高');
      eq(result.imageNormalize.to, 'jpg', '记录目标格式');
      eq(result.imageNormalize.scaled, true, '记录缩放标记');
      eq(result.imageNormalize.alpha, false, '不透明图无 alpha');
      ok(result.imageNormalize.bytes <= 10 * 1024 * 1024, '统一化结果不超过 10MB');
      ok(result.imageNormalize.originalBytes > 0, '记录原始体积');
    }

    // ---- 大尺寸不透明 PNG：转 JPEG ----
    {
      const file = makeFile(still('big.png', 'testsrc2=s=1800x1400', ['-pix_fmt', 'rgb24']), 'paste-1.png');
      const result = await normalize.normalizeArticleImage({}, file, { adoptRename: () => true });
      eq(path.extname(result.path), '.jpg', '不透明 PNG 应转成 JPEG');
      const probe = probeJson(result.path);
      eq(Number(probe.width) % 2, 0, '宽为偶数');
      eq(Number(probe.height) % 2, 0, '高为偶数');
      ok(Number(probe.width) <= 1600 && Number(probe.height) <= 1600, '最长边不超过 1600');
    }

    // ---- 透明 PNG：保持 PNG 且透明不被压掉 ----
    {
      const source = path.join(temp, 'alpha.png');
      runFfmpeg(['-f', 'lavfi', '-i', 'color=c=blue@0.5:s=900x600,format=rgba', '-frames:v', '1',
        '-pix_fmt', 'rgba', source]);
      const file = makeFile(source, 'logo.png');
      const result = await normalize.normalizeArticleImage({}, file, { adoptRename: () => true });
      eq(path.extname(result.path), '.png', '带透明图应输出 PNG');
      eq(result.mimetype, 'image/png', 'PNG mimetype');
      eq(result.imageNormalize.alpha, true, '识别到 alpha');
      eq(result.imageNormalize.scaled, false, '900x600 不需要缩放');
      const probe = probeJson(result.path);
      eq(String(probe.pix_fmt), 'rgba', '输出保留 alpha 通道');
      const alpha = cornerPixel(result.path)[3];
      ok(alpha >= 126 && alpha <= 129, '左上角 alpha 保持半透明（实际 ' + alpha + '）');
    }

    // ---- 小尺寸 WebP：不放大，仅统一成 JPEG ----
    {
      const file = makeFile(still('small.webp', 'testsrc2=s=800x600', ['-c:v', 'libwebp', '-lossless', '0']),
        'webp-photo.webp');
      const result = await normalize.normalizeArticleImage({}, file, { adoptRename: () => true });
      eq(path.extname(result.path), '.jpg', 'WebP 应统一成 JPEG');
      const probe = probeJson(result.path);
      eq(Number(probe.width), 800, '小图不放大');
      eq(Number(probe.height), 600, '小图不放大');
    }

    // ---- 动图 GIF：只保留第一帧（发布到平台也是静图）----
    {
      const gif = path.join(temp, 'anim.gif');
      runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=640x480', '-frames:v', '6', '-vf', 'fps=2', gif]);
      const file = makeFile(gif, 'clip.gif');
      const result = await normalize.normalizeArticleImage({}, file, { adoptRename: () => true });
      ok(['.jpg', '.png'].includes(path.extname(result.path)), '动图统一成静图格式');
      const probe = probeJson(result.path);
      eq(Number(probe.width), 640, '动图宽度');
      eq(Number(probe.height), 480, '动图高度');
      ok(!/gif/i.test(path.extname(result.path)), '不再输出 GIF');
    }

    // ---- 同一份字节重复处理结果一致（预览/发布各自重传也不会二次劣化）----
    {
      const first = makeFile(bigJpeg, 'same.jpg');
      const second = makeFile(bigJpeg, 'same.jpg');
      const a = await normalize.normalizeArticleImage({}, first, { adoptRename: () => true });
      const b = await normalize.normalizeArticleImage({}, second, { adoptRename: () => true });
      eq(sha(a.path), sha(b.path), '相同输入应得到相同输出');
    }

    // ---- 生命周期登记失败：保留原图，不留下半成品 ----
    {
      const file = makeFile(bigJpeg, 'keep.jpg');
      const before = file.path;
      const beforeCount = fs.readdirSync(temp).length;
      let error = null;
      try { await normalize.normalizeArticleImage({}, file, { adoptRename: () => false }); } catch (e) { error = e; }
      ok(error, '移交所有权失败应报错');
      match(error.message, /临时文件/);
      ok(fs.existsSync(before), '原图必须保留');
      eq(fs.readdirSync(temp).length, beforeCount, '不应留下新的半成品文件');
    }

    // ---- 批量：坏图只影响自己，其余照常统一化 ----
    {
      const bad = path.join(temp, 'broken.png');
      fs.writeFileSync(bad, Buffer.from('not an image at all'));
      const files = [makeFile(bigJpeg, 'ok.jpg'), makeFile(bad, 'broken.png')];
      const result = await normalize.normalizeArticleImages({}, files, { adoptRename: () => true });
      eq(result.files.length, 2, '批量结果数量一致');
      eq(path.extname(result.files[0].path), '.jpg', '好图照常统一化');
      eq(result.files[1].path, files[1].path, '坏图保留原对象');
      ok(fs.existsSync(files[1].path), '坏图保留原文件');
      eq(result.warnings.length, 1, '坏图记一条 warning');
      eq(result.warnings[0].index, 1, 'warning 记录序号');
    }

    console.log(`PASS test-article-image-normalize（${checks} 项断言）`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error('FAIL test-article-image-normalize:', (error && error.stack) || error);
  process.exitCode = 1;
});

function match(value, pattern) {
  assert.match(value, pattern);
  checks++;
}
