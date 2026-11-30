'use strict';
// 上传归一化编排：封面走缩图，正文图走统一化；正文图失败不回退成上传失败。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const { normalizeImageUploads } = require('../lib/image-upload');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-image-upload-'));
(async () => {
  const image = path.join(temp, 'body.png');
  execFileSync(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', 'testsrc2=s=900x600', '-frames:v', '1', '-pix_fmt', 'rgb24', image], { windowsHide: true });
  const broken = path.join(temp, 'broken.png');
  fs.writeFileSync(broken, Buffer.from('not an image'));

  // 1) 正文图统一化，不再走缩图；封面/文章封面照旧走缩图
  const req = { files: {
    cover: [{ path: 'cover.png' }],
    images: [{ path: image, originalname: 'body.png', size: fs.statSync(image).size }],
    articleCover_toutiao_main: [{ path: 'ac.png' }],
    video: [{ path: 'movie.mp4' }],
  } };
  const calls = [];
  const resize = async file => { calls.push(file.path); return { ...file, size: 100, imageResize: { bytes: 100 } }; };
  await normalizeImageUploads(req, resize);
  assert.deepEqual(calls, ['cover.png', 'ac.png']);
  assert.equal(req.files.video[0].imageResize, undefined);
  assert.equal(req.files.video[0].imageNormalize, undefined);
  const normalized = req.files.images[0];
  assert.equal(normalized.imageNormalize.to, 'jpg');
  assert.equal(normalized.mimetype, 'image/jpeg');
  assert.match(normalized.originalname, /^body\.jpg$/);
  assert.equal(normalized.imageNormalize.width, 900);
  assert.ok(!fs.existsSync(image)); // 原图已删，只有统一化结果留在生命周期里

  // 2) 坏图：记 warning、退回缩图兜底，上传不失败
  const req2 = { files: { images: [{ path: broken, originalname: 'broken.png', size: 11 }] } };
  const fallback = [];
  await normalizeImageUploads(req2, async file => { fallback.push(path.basename(file.path)); return { ...file, imageResize: { bytes: 1 } }; });
  assert.deepEqual(fallback, ['broken.png']);
  assert.ok(req2.files.images[0].imageResize);
  assert.equal(req2.files.images[0].imageNormalize, undefined);

  // 3) 兜底也失败：保留原对象，不抛错
  const req3 = { files: { images: [{ path: broken, originalname: 'broken.png' }] } };
  await normalizeImageUploads(req3, async () => { throw new Error('resize boom'); });
  assert.equal(req3.files.images[0].path, broken);

  // 4) 封面失败仍然向外抛（保持原有行为）
  await assert.rejects(normalizeImageUploads({ files: { cover: [{ path: 'cover.png' }] } },
    async () => { throw new Error('cover boom'); }), /cover boom/);

  // 5) 没有 files 时安全返回
  await normalizeImageUploads({});

  console.log('PASS: image-upload 统一化正文图、缩图封面、坏图兜底不中断上传');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }));
