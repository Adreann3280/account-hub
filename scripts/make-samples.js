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

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const brow = await chromium.launch({ executablePath: browserMod.EXEC.path, headless: true });
  await shot(brow, 1080, 1440, path.join(OUT, 'cover-3x4.png'), 'VERTICAL COVER');
  await shot(brow, 1920, 1080, path.join(OUT, 'cover-16x9.png'), 'HORIZONTAL COVER');
  await brow.close();

  // 占位视频：仅让上传链路有文件可传，内容不是有效视频
  const mp4 = path.join(OUT, 'test-vertical.mp4');
  if (!fs.existsSync(mp4)) {
    const buf = Buffer.alloc(256 * 1024);
    buf.write('AccountHub placeholder media - 仅用于上传链路测试', 0, 'utf8');
    fs.writeFileSync(mp4, buf);
  }
  for (const f of ['cover-3x4.png', 'cover-16x9.png', 'test-vertical.mp4']) {
    const p = path.join(OUT, f);
    console.log(f, (fs.statSync(p).size / 1024).toFixed(0) + ' KB');
  }
  console.log('素材目录：' + OUT);
})();
