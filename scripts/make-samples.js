'use strict';
/**
 * 生成分发测试素材（不依赖网络与 ffmpeg 编码器）
 *   data/samples/cover-3x4.png   1080×1440 竖版封面（真实 PNG）
 *   data/samples/cover-16x9.png  1920×1080 横版封面
 *   data/samples/test-vertical.mp4  占位视频文件（仅用于验证上传链路，平台会判为无效素材）
 * 用法： node scripts/make-samples.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const browserMod = require('../lib/browser');

const OUT = path.join(__dirname, '..', 'data', 'samples');

async function shot(brow, w, h, file, label) {
  const page = await brow.newPage({ viewport: { width: w, height: h } });
  await page.setContent(`<body style="margin:0;width:${w}px;height:${h}px;display:grid;place-items:center;
    background:linear-gradient(135deg,#2c62f6,#6f8cff);font-family:'Microsoft YaHei',sans-serif">
    <div style="text-align:center;color:#fff">
      <div style="font-size:${Math.round(w / 12)}px;font-weight:700;letter-spacing:2px">AccountHub</div>
      <div style="font-size:${Math.round(w / 26)}px;opacity:.85;margin-top:14px">${label}</div>
      <div style="font-size:${Math.round(w / 40)}px;opacity:.6;margin-top:10px">${w}×${h} · 测试封面</div>
    </div></body>`);
  await page.screenshot({ path: file });
  await page.close();
}

/** 用 ffmpeg-static 生成 3 秒 1080×1920 竖版纯色视频；失败返回 false，由调用方退化处理 */
function makeVideo(out) {
  const { spawnSync } = require('child_process');
  let ffmpeg;
  try { ffmpeg = require('ffmpeg-static'); } catch (e) { return false; }
  if (!ffmpeg || !fs.existsSync(ffmpeg)) return false;
  const r = spawnSync(ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'color=c=0x2c62f6:s=1080x1920:d=3:r=25',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-t', '3', out,
  ], { timeout: 120000 });
  return r.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 1024;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const brow = await chromium.launch({ executablePath: browserMod.EXEC.path, headless: true });
  await shot(brow, 1080, 1440, path.join(OUT, 'cover-3x4.png'), 'VERTICAL COVER');
  await shot(brow, 1920, 1080, path.join(OUT, 'cover-16x9.png'), 'HORIZONTAL COVER');
  await brow.close();

  // 测试视频：必须能过上传层的文件头校验、最好还能被 ffprobe 读出宽高时长。
  // 以前这里写的是纯文本占位符，媒体校验上线后直接被 415 拒掉，
  // test-cover-dispatch / test-inbox-image-original 因此长期红着。
  const mp4 = path.join(OUT, 'test-vertical.mp4');
  if (!fs.existsSync(mp4)) {
    if (!makeVideo(mp4)) {
      // 退化方案：至少给一个合法的 ftyp box 头，能过魔数校验（ffprobe 仍读不出时长）
      console.warn('ffmpeg 不可用，退化为带合法文件头的占位视频');
      const head = Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431', 'hex');
      fs.writeFileSync(mp4, Buffer.concat([head, Buffer.alloc(256 * 1024)]));
    }
  }
  for (const f of ['cover-3x4.png', 'cover-16x9.png', 'test-vertical.mp4']) {
    const p = path.join(OUT, f);
    console.log(f, (fs.statSync(p).size / 1024).toFixed(0) + ' KB');
  }
  console.log('素材目录：' + OUT);
})();
