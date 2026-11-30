'use strict';
/**
 * 「图集」型图文发布平台的适配工具（易车号「发布图集」是目前唯一的实例）。
 *
 * 这类平台没有正文编辑器：一份内容被拆成「标题 + 图片组」，正文只能落到每张图各自的
 * 「图片说明」里，并且还要求一张独立封面。lib/publish-image.js 的通用「填正文」一步
 * 在这里必然失败 —— 这正是 job_b09205bb4ae4「图片已上传，但正文没写进去」的根因。
 *
 * 本模块只做两件与页面无关的事：
 *   1. 把一段正文按图片张数切成每段 ≤ perImage 字的说明（尽量在句末断开）
 *   2. 用 ffmpeg 生成平台要求的封面比例（3:4 竖版 / 630x420 横版）临时文件
 * 页面操作仍留在 publish-image.js，方便统一走 fillField / setFilesFromDataTransfer。
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const ffmpeg = require('ffmpeg-static');

const run = promisify(execFile);
const CROP_TIMEOUT = 60000;

/** 句末标点：切说明时优先在这些字符之后断开，避免把一句话劈成两半 */
const SENTENCE_END = /[。！？!?；;，,、\n]/;

/**
 * 把正文切成每段 ≤ perImage 字的图片说明。
 * @param {string} text      正文
 * @param {number} perImage  单张说明上限（易车是 150）
 * @param {number} maxCount  可用的说明框数量（= 图片张数）
 * @returns {{chunks: string[], overflow: number, total: number}}
 *   overflow = 没能写进任何一张说明的剩余字数（>0 说明这份内容超过了图集容量）
 */
function splitImageCaptions(text, perImage = 150, maxCount = 1) {
  const src = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
  const limit = Math.max(1, Number(perImage) || 150);
  const slots = Math.max(0, Number(maxCount) || 0);
  if (!src || !slots) return { chunks: [], overflow: src.length, total: src.length };

  const chunks = [];
  let cursor = 0;
  while (cursor < src.length && chunks.length < slots) {
    let end = Math.min(cursor + limit, src.length);
    if (end < src.length) {
      // 在窗口内找最后一个句读位置断开；太靠前（<40%）就宁可按字数硬切
      const window = src.slice(cursor, end);
      let cut = -1;
      for (let i = window.length - 1; i >= 0; i--) {
        if (SENTENCE_END.test(window[i])) { cut = i + 1; break; }
      }
      if (cut > Math.floor(limit * 0.4)) end = cursor + cut;
    }
    const chunk = src.slice(cursor, end).trim();
    // 去掉断句后残留的标点开头，读起来更像平台上的独立说明
    chunks.push(chunk.replace(/^[，,、；;。\s]+/, ''));
    cursor = end;
    // 跳过紧随其后的空白，避免下一段以换行开头
    while (cursor < src.length && /\s/.test(src[cursor])) cursor += 1;
  }
  const written = src.slice(0, cursor).trim().length;
  return { chunks, overflow: Math.max(0, src.length - cursor), total: src.length, written };
}

/**
 * 把一张图按平台要求的比例中心裁切（不拉伸、不加黑边），生成临时封面文件。
 * @param {string} srcPath 原图
 * @param {object} opts    { width, height, qscale, dir }
 * @returns {Promise<{path: string, cleanup: Function}>}
 */
async function cropToRatio(srcPath, opts = {}) {
  const width = Math.max(2, Math.round(Number(opts.width) || 900));
  const height = Math.max(2, Math.round(Number(opts.height) || 1200));
  const dir = opts.dir || path.dirname(srcPath);
  // 目标目录可能还不存在（例如 data/uploads/<jobId> 是在截图时才建的），先补出来再写文件
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
  const outPath = path.join(dir, 'gallery-cover-' + randomUUID() + '.jpg');
  // crop 的宽高取"能装进原图的最大目标比例框"，再缩放到目标尺寸
  const cropW = `min(iw\\,ih*${width}/${height})`;
  const cropH = `min(ih\\,iw*${height}/${width})`;
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-i', srcPath, '-frames:v', '1',
    '-vf', `crop=${cropW}:${cropH},scale=${width}:${height}:flags=lanczos`,
    '-q:v', String(Number(opts.qscale) || 2), '-pix_fmt', 'yuvj420p',
    '-an', '-sn', '-dn', '-map_metadata', '-1', '-threads', '1', '-f', 'image2', outPath];
  try {
    await run(ffmpeg, args, { timeout: CROP_TIMEOUT, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    const stat = await fs.stat(outPath);
    if (!stat.size) throw new Error('生成的封面为空');
    return { path: outPath, bytes: stat.size, cleanup: () => fs.unlink(outPath).catch(() => {}) };
  } catch (error) {
    await fs.unlink(outPath).catch(() => {});
    // ffmpeg 的真实原因在 stderr 里，挂到 message 上，界面上才看得出为什么裁切失败
    const stderr = String((error && error.stderr) || '').trim();
    if (stderr && !String(error.message).includes(stderr)) {
      error.message = error.message + ' | ' + stderr.slice(-400);
    }
    throw error;
  }
}

/** 平台封面规格：易车 *新版本封面图 3:4（或 4:3），*封面图 630x420 */
const COVER_SPECS = {
  portrait: { width: 900, height: 1200, ratio: '3:4' },
  landscape: { width: 630, height: 420, ratio: '3:2' },
};

module.exports = { splitImageCaptions, cropToRatio, COVER_SPECS, SENTENCE_END };
