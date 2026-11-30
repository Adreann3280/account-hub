'use strict';
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');

function fingerprint(bytes) {
  return execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-frames:v', '1', '-vf', 'scale=32:32', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
  { input: bytes, maxBuffer: 1024 * 1024, timeout: 15000, windowsHide: true });
}
function distance(left, right) {
  if (left.length !== right.length || !left.length) return 1;
  let total = 0;
  for (let i = 0; i < left.length; i++) total += Math.abs(left[i] - right[i]);
  return total / (left.length * 255);
}

// Platforms resize/recompress uploaded photos. Compare decoded color pixels
// against every source image so an equal count cannot conceal a substitution.
async function verifyImageIdentity(page, sources, urls, { body, registeredAssets = [] } = {}) {
  const checks = [];
  try {
    if (sources.length !== urls.length) return { ok: false, checks, detail: '平台图片数量与原稿不一致' };
    const originals = sources.map(source => {
      const bytes = fs.readFileSync(source.path);
      return { name: source.name, sha256: createHash('sha256').update(bytes).digest('hex'), pixels: fingerprint(bytes) };
    });
    for (let i = 0; i < urls.length; i++) {
      const registeredPreview = registeredAssets[i] === true && /^https:\/\/mp\.yiche\.com\//.test(page.url()) && /^data:image\/[\w+.-]+;base64,/.test(urls[i]);
      if (!/^https?:\/\//i.test(urls[i]) && !registeredPreview) return { ok: false, checks, detail: '第 ' + (i + 1) + ' 张图片仍是本地数据，未取得平台上传结果' };
      let bytes;
      if (registeredPreview) bytes = Buffer.from(urls[i].slice(urls[i].indexOf(',') + 1), 'base64');
      else try {
        const response = await page.context().request.get(urls[i], { timeout: 5000 });
        if (!response.ok()) throw new Error('平台图片读取失败 HTTP ' + response.status());
        bytes = await response.body();
      } catch (error) {
        if (!body) throw error;
        const images = body.locator('img');
        for (let j = 0, count = await images.count(); j < count; j++) {
          const candidate = images.nth(j);
          if (await candidate.getAttribute('src') === urls[i] && await candidate.isVisible()) {
            bytes = await candidate.screenshot({ timeout: 15000, animations: 'disabled' });
            break;
          }
        }
        if (!bytes) throw error;
      }
      if (bytes.length > 20 * 1024 * 1024) throw new Error('平台图片超过可比对大小');
      const pixels = fingerprint(bytes);
      const scores = originals.map(source => distance(source.pixels, pixels));
      const best = scores.indexOf(Math.min(...scores));
      const ok = scores[i] <= 0.12 && scores[i] <= scores[best] + 0.005;
      checks.push({ index: i + 1, sourceName: originals[i].name, sourceSha256: originals[i].sha256,
        closestSource: best + 1, difference: Number(scores[i].toFixed(5)), ok });
    }
    return { ok: checks.every(check => check.ok), checks,
      detail: checks.every(check => check.ok) ? '平台图片与原稿逐张像素比对一致（允许平台压缩）' : '平台配图与原稿内容或顺序不一致' };
  } catch (error) {
    return { ok: false, checks, detail: '未完成原图比对：' + String(error.message || error).split('\n')[0].slice(0, 120) };
  }
}
module.exports = { verifyImageIdentity, fingerprint, distance };
