'use strict';
/**
 * 文章正文配图统一化（服务端，落盘后、入库前执行一次）。
 *
 * 规则（与产品确认过，改动前先改这里）：
 *   - 没有透明通道 → JPEG（-q:v 2，约等于质量 92-95，4:4:4 不做色度抽样）
 *   - 有透明通道   → PNG（无损保留透明）
 *   - 最长边超过 1600px 等比缩小（不放大），宽高取偶数
 *   - 去掉 EXIF/GPS 等元数据，去掉多余流；动图只取第一帧
 * 这样同一篇文章发到各平台时，正文图的格式、尺寸、体积一致；
 * 顺带消灭"声明的 MIME 与实际字节不符"（那正是预览 415 的根因）。
 *
 * 同一份原始字节重编码的结果是确定的（-threads 1、-map_metadata -1），
 * 所以预览、发布各自重新上传原图时不会累积二次压缩。
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const ffmpeg = require('ffmpeg-static');
const ffprobe = require('ffprobe-static').path;

const run = promisify(execFile);

const MAX_EDGE = 1600;
const JPEG_QSCALE = 2;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const CONCURRENCY = 4;
const PROBE_TIMEOUT = 20000;
const ENCODE_TIMEOUT = 30000;

// 带 alpha 平面的像素格式：解码出来有透明通道就输出 PNG。
// pal8 可能带 tRNS 也可能不带，按"可能有透明"处理，避免透明底被压成黑底。
const ALPHA_PIX_FMT = /^(?:pal8|ya\d+(?:le|be)?|yuva[\w]*|gbrap[\w]*|rgba[\w]*|bgra[\w]*|argb[\w]*|abgr[\w]*)$/;

async function probeImage(filePath) {
  const { stdout } = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,pix_fmt', '-of', 'json', filePath],
  { timeout: PROBE_TIMEOUT, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  let stream = null;
  try { stream = (JSON.parse(stdout).streams || [])[0] || null; } catch (_) { stream = null; }
  if (!stream) return null;
  const width = Number(stream.width) || 0;
  const height = Number(stream.height) || 0;
  if (!(width > 0 && height > 0)) return null;
  const pixFmt = String(stream.pix_fmt || '').toLowerCase();
  return { width, height, pixFmt, alpha: ALPHA_PIX_FMT.test(pixFmt) };
}

/** 最长边限制到 1600，只缩小不放大；宽度取偶数，避免各平台缩放时出现半像素 */
function targetSize(width, height) {
  const edge = Math.max(width, height);
  if (!(edge > MAX_EDGE)) return { width, height, scaled: false };
  const scale = MAX_EDGE / edge;
  return {
    width: Math.max(2, Math.round((width * scale) / 2) * 2),
    height: Math.max(2, Math.round((height * scale) / 2) * 2),
    scaled: true,
  };
}

async function encodeImage(inputPath, outputPath, info) {
  const kind = info.alpha ? 'png' : 'jpg';
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-frames:v', '1'];
  if (info.scaled) args.push('-vf', `scale=${info.width}:${info.height}:flags=lanczos`);
  if (kind === 'jpg') args.push('-q:v', String(JPEG_QSCALE), '-pix_fmt', 'yuvj444p');
  else args.push('-c:v', 'png', '-pix_fmt', 'rgba', '-compression_level', '6', '-pred', 'mixed');
  args.push('-an', '-sn', '-dn', '-map_metadata', '-1', '-threads', '1', '-f', 'image2', outputPath);
  await run(ffmpeg, args, { timeout: ENCODE_TIMEOUT, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return kind;
}

/**
 * 统一化一张正文图。
 * @param {object} req    当前请求（移交临时文件所有权用）
 * @param {object} file   multer 文件对象（已通过上传安全校验）
 * @param {object} [options] { adoptRename(req, from, to): boolean }
 * @returns {Promise<object>} 统一化后的文件对象
 */
async function normalizeArticleImage(req, file, options = {}) {
  if (!file || !file.path) return file;
  const probe = await probeImage(file.path);
  if (!probe) throw new Error('无法解析图片内容');
  const size = targetSize(probe.width, probe.height);
  const kind = probe.alpha ? 'png' : 'jpg';
  const ext = '.' + kind;
  const outPath = path.join(path.dirname(file.path), 'article-' + randomUUID() + ext);
  const originalBytes = Number(file.size) || (await fs.stat(file.path)).size;
  try {
    await encodeImage(file.path, outPath, { ...size, alpha: probe.alpha });
    const stat = await fs.stat(outPath);
    if (!stat.size) throw new Error('统一化后的图片为空');
    if (stat.size > MAX_OUTPUT_BYTES) throw new Error('统一化后的图片超过 10MB');
    // 先移交生命周期所有权，成功后才删除原文件；否则宁可不换
    const adopted = typeof options.adoptRename === 'function' ? options.adoptRename(req, file.path, outPath) : true;
    if (!adopted) throw new Error('无法登记统一化后的临时文件');
    await fs.unlink(file.path).catch(() => {});
    const stem = path.parse(file.originalname || file.filename || 'image').name || 'image';
    return {
      ...file,
      path: outPath,
      filename: path.basename(outPath),
      originalname: stem + ext,
      size: stat.size,
      mimetype: kind === 'png' ? 'image/png' : 'image/jpeg',
      imageNormalize: {
        from: path.extname(file.filename || '').replace(/^\./, '') || '',
        to: kind,
        width: size.scaled ? size.width : probe.width,
        height: size.scaled ? size.height : probe.height,
        originalWidth: probe.width,
        originalHeight: probe.height,
        originalBytes,
        bytes: stat.size,
        alpha: probe.alpha,
        scaled: size.scaled,
      },
    };
  } catch (error) {
    await fs.unlink(outPath).catch(() => {});
    throw error;
  }
}

/**
 * 批量统一化（并发 4）。单张失败不影响整体：保留原图并回报 warning，
 * 调用方可以再走 10MB 缩图兜底或直接放行。
 * @returns {Promise<{files: object[], warnings: {index:number,error:string}[]}>}
 */
async function normalizeArticleImages(req, files, options = {}) {
  const list = Array.isArray(files) ? files : [];
  const results = new Array(list.length);
  const warnings = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
    while (cursor < list.length) {
      const index = cursor++;
      try {
        results[index] = await normalizeArticleImage(req, list[index], options);
      } catch (error) {
        results[index] = list[index];
        warnings.push({ index, error: String((error && error.message) || error).split('\n')[0].slice(0, 200) });
      }
    }
  });
  await Promise.all(workers);
  return { files: results, warnings };
}

module.exports = { MAX_EDGE, MAX_OUTPUT_BYTES, JPEG_QSCALE, probeImage, targetSize, normalizeArticleImage, normalizeArticleImages };
