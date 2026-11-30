'use strict';
/**
 * 图文（contentType=imageText）图片统一化：格式一律 JPEG，单张不超过 3MB。
 *
 * 规则来源：用户 2026-11-24 明确要求
 *   「以后上传图文都将图片的格式改为 jpg，并将所有大小大于 3m 的图片进行压缩至 3m 内，
 *     对于 3m 以内的图片不做修改」
 * 落到实现上就是三条互不重叠的分支：
 *   1. 本来就是 JPEG 且 ≤ 3MB  → 原样保留，一个字节都不动（不重编码，避免二次损失）
 *   2. 其它格式但 ≤ 3MB        → 只做格式转换（PNG/WebP/HEIC→JPEG），不缩放、不降质量
 *   3. > 3MB                  → 逐级降质量 + 必要时等比缩图，压到 3MB 以内为止
 *
 * 与 lib/article-image-normalize.js（文章正文配图）刻意分开：那边要保留透明通道
 * 出 PNG、并把最长边压到 1600px；图文这边要的是"一律 jpg + 3MB 上限、小图不改"，
 * 两者目标不同，混在一个函数里必然互相打架。
 *
 * 透明图（PNG 带 alpha）在 JPEG 里没有对应表达，统一压在白底上再转 —— 直接丢 alpha
 * 会把透明区变成黑色，那是最常见的"转格式后logo变黑块"事故。
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const ffmpeg = require('ffmpeg-static');
const { probeImage } = require('./article-image-normalize');

const run = promisify(execFile);

/** 单张上限：3MB（按 1024 进制，与用户看到的文件大小一致） */
const MAX_BYTES = 3 * 1024 * 1024;
/** 格式转换/首轮压缩用的质量档：q:v 2 ≈ 视觉无损 */
const JPEG_QSCALE = 2;
/** >3MB 时的逐级降质量档（先降质量，最后才缩图，尽量保住分辨率） */
const QUALITY_LADDER = [3, 4, 5, 6, 8, 10, 13, 16];
/** 降质量还不够时的等比缩图档 */
const SCALE_LADDER = [0.85, 0.72, 0.6, 0.5, 0.42, 0.35, 0.28, 0.22];
/** 平台普遍要求「宽度不超过 5000 像素」，缩图起点不会大于这个 */
const MAX_EDGE = 5000;
const CONCURRENCY = 4;
const ENCODE_TIMEOUT = 60000;
const PROBE_TIMEOUT = 20000;

const JPEG_CODEC = /^(?:mjpeg|jpe?g)$/;

const even = (n) => Math.max(2, Math.round(Number(n) / 2) * 2);

function isJpeg(probe) {
  if (!probe) return false;
  if (JPEG_CODEC.test(String(probe.codec || '').toLowerCase())) return true;
  // 有些容器的 codec_name 读不到，退一步看像素格式（yuvj* 是 JPEG 全范围的标志）
  return /^yuvj/.test(String(probe.pixFmt || '').toLowerCase());
}

/**
 * 编码成 JPEG。
 * @param {object} opts { width, height, scale:boolean, qscale, alpha }
 *   scale 为真时才真正重采样；不缩放时仍显式给出宽高，是为了让白底画布与图片同尺寸。
 */
async function encodeJpeg(inputPath, outputPath, opts) {
  const width = even(opts.width);
  const height = even(opts.height);
  const scaleFilter = `scale=${width}:${height}:flags=lanczos`;
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-frames:v', '1'];
  if (opts.alpha) {
    // 白底 + overlay：alpha 参与合成，透明区变白而不是变黑
    args.push('-filter_complex',
      `color=c=white:s=${width}x${height}:d=1[bg];[0:v]${scaleFilter},format=rgba[fg];` +
      `[bg][fg]overlay=format=auto:shortest=1`);
  } else if (opts.scale) {
    args.push('-vf', scaleFilter);
  }
  args.push('-q:v', String(opts.qscale || JPEG_QSCALE), '-pix_fmt', 'yuvj420p');
  args.push('-an', '-sn', '-dn', '-map_metadata', '-1', '-threads', '1', '-f', 'image2', outputPath);
  await run(ffmpeg, args, { timeout: ENCODE_TIMEOUT, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  const stat = await fs.stat(outputPath);
  if (!stat.size) throw new Error('生成的 JPEG 为空');
  return stat.size;
}

/** 缩图起点：等比压到最长边不超过 MAX_EDGE（本来就不超就返回 1） */
function baseScale(probe) {
  const edge = Math.max(probe.width, probe.height);
  return edge > MAX_EDGE ? MAX_EDGE / edge : 1;
}

/**
 * 反复编码直到 ≤ MAX_BYTES。
 * 顺序：原尺寸降质量 → 缩图 + 中档质量，命中即停。
 */
async function fitWithinLimit(inputPath, outputPath, probe) {
  const start = baseScale(probe);
  const attempts = [];
  const tryEncode = async (width, height, scale, qscale) => {
    const bytes = await encodeJpeg(inputPath, outputPath, { width, height, scale, qscale, alpha: probe.alpha });
    attempts.push({ width, height, scale, qscale, bytes });
    return bytes <= MAX_BYTES ? { bytes, width, height, scaled: scale, qscale } : null;
  };

  if (start === 1) {
    for (const qscale of QUALITY_LADDER) {
      const hit = await tryEncode(probe.width, probe.height, false, qscale);
      if (hit) return hit;
    }
  }
  for (const factor of SCALE_LADDER) {
    const width = even(probe.width * start * factor);
    const height = even(probe.height * start * factor);
    for (const qscale of [4, 6, 9]) {
      const hit = await tryEncode(width, height, true, qscale);
      if (hit) return hit;
    }
  }
  const worst = attempts[attempts.length - 1];
  throw new Error('无法压到 3MB 以内（最小仍 ' + Math.round((worst ? worst.bytes : 0) / 1048576 * 10) / 10 + 'MB）');
}

/**
 * 统一化一张图文图片。
 * @param {object} req   当前请求（移交临时文件所有权用）
 * @param {object} file  multer 文件对象（已过上传安全校验）
 * @param {object} [options] { adoptRename(req, from, to): boolean }
 */
async function normalizeImageTextImage(req, file, options = {}) {
  if (!file || !file.path) return file;
  const originalBytes = Number(file.size) || (await fs.stat(file.path)).size;
  const probe = await probeImage(file.path);
  if (!probe) throw new Error('无法解析图片内容');
  const from = path.extname(file.filename || file.path).replace(/^\./, '').toLowerCase();

  // 分支 1：已是 JPEG 且 ≤3MB —— 原样保留，不产生新文件
  if (isJpeg(probe) && originalBytes <= MAX_BYTES) {
    return {
      ...file,
      imageNormalize: {
        mode: 'keep', from: from || 'jpg', to: 'jpg',
        width: probe.width, height: probe.height,
        originalWidth: probe.width, originalHeight: probe.height,
        originalBytes, bytes: originalBytes, alpha: probe.alpha, scaled: false,
      },
    };
  }

  const outPath = path.join(path.dirname(file.path), 'imgtext-' + randomUUID() + '.jpg');
  try {
    let result;
    if (originalBytes <= MAX_BYTES) {
      // 分支 2：小图只换格式，不缩放、不降质量
      const bytes = await encodeJpeg(file.path, outPath, {
        width: probe.width, height: probe.height, scale: false, qscale: JPEG_QSCALE, alpha: probe.alpha,
      });
      result = bytes <= MAX_BYTES
        ? { bytes, width: probe.width, height: probe.height, scaled: false, qscale: JPEG_QSCALE }
        : await fitWithinLimit(file.path, outPath, probe); // 极端情况：转格式后反而变大
    } else {
      // 分支 3：超限图压到 3MB 以内
      result = await fitWithinLimit(file.path, outPath, probe);
    }

    // 先移交生命周期所有权，成功后才删原文件；否则宁可不换（原图仍可上传）
    const adopted = typeof options.adoptRename === 'function' ? options.adoptRename(req, file.path, outPath) : true;
    if (!adopted) throw new Error('无法登记统一化后的临时文件');
    await fs.unlink(file.path).catch(() => {});
    const stem = path.parse(file.originalname || file.filename || 'image').name || 'image';
    return {
      ...file,
      path: outPath,
      filename: path.basename(outPath),
      originalname: stem + '.jpg',
      size: result.bytes,
      mimetype: 'image/jpeg',
      imageNormalize: {
        mode: originalBytes > MAX_BYTES ? 'compress' : 'convert',
        from: from || '', to: 'jpg',
        width: result.width, height: result.height,
        originalWidth: probe.width, originalHeight: probe.height,
        originalBytes, bytes: result.bytes, alpha: probe.alpha,
        scaled: !!result.scaled, qscale: result.qscale || JPEG_QSCALE,
      },
    };
  } catch (error) {
    await fs.unlink(outPath).catch(() => {});
    throw error;
  }
}

/**
 * 批量统一化（并发 4）。单张失败保留原图并回报 warning，由调用方决定是否放行 ——
 * 「某张图转换失败」不该让整批图文分发直接失败。
 * @returns {Promise<{files: object[], warnings: {index:number,error:string}[]}>}
 */
async function normalizeImageTextImages(req, files, options = {}) {
  const list = Array.isArray(files) ? files : [];
  const results = new Array(list.length);
  const warnings = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
    while (cursor < list.length) {
      const index = cursor++;
      try {
        results[index] = await normalizeImageTextImage(req, list[index], options);
      } catch (error) {
        results[index] = list[index];
        warnings.push({ index, error: String((error && error.message) || error).split('\n')[0].slice(0, 200) });
      }
    }
  });
  await Promise.all(workers);
  return { files: results, warnings };
}

module.exports = {
  MAX_BYTES,
  JPEG_QSCALE,
  QUALITY_LADDER,
  SCALE_LADDER,
  MAX_EDGE,
  isJpeg,
  encodeJpeg,
  fitWithinLimit,
  normalizeImageTextImage,
  normalizeImageTextImages,
};
