'use strict';
/* 服务端智能取景：ffmpeg 解一张 ≤256 的 RGBA 缩略图，交给 public/cover-focus.js 的纯算法。
 *
 * 为什么这么绕而不是直接引一个库：
 *   - 项目口径是"不依赖 sharp / 原生模块"，而 ffmpeg-static 本来就在依赖里
 *     （封面预裁 lib/cover-derive.js 用的就是它）；
 *   - 取景只需要"判断主体在哪"，256 像素的缩略图足够，解码一次 ≈ 20~40ms，
 *     比再装一个原生依赖划算得多，也能在没装构建工具的机器上跑。
 *
 * 约定：调用方传进来的 width/height 必须是**显示方向**的尺寸（EXIF 已经算过），
 * ffmpeg 默认按 EXIF 旋转解码，两边口径一致；解码完的像素交给 cover-focus 评分。
 *
 * 失败一律软失败（返回 { ok:false, reason }），调用方沿用原来的居中裁切。
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const FFMPEG = require('ffmpeg-static');
const focus = require('../public/cover-focus');

// 分析图最长边。太小（<192）看不清主体，太大（>384）第一遍特征扫描开始变慢；
// 256 实测 1080×1920 的竖图 ≈ 144×256，取景结果与原图直接裁的偏差 < 5px。
const MAX_SIDE = 256;
const TIMEOUT_MS = 15000;
const CACHE_MAX = 64;
// 算法版本一起进 sidecar：算法一换，旧的派生图必须重算，不能复用"老居中版本"
const ALGO = 'focus-' + focus.VERSION;

/** key → { at, result }；进程内 LRU（上限 64 张，超了删最久没用的） */
const cache = new Map();
/** 同一张图同一个比例的并发调用单飞：预览/分发同时进来只解一次 */
const inflight = new Map();

function shortErr(err) {
  if (!err) return '未知错误';
  const stderr = err.stderr ? String(err.stderr).trim().split('\n').filter(Boolean).slice(-1)[0] : '';
  return stderr || err.message || String(err.code || err);
}

/** 分析图尺寸：等比缩到最长边 ≤ maxSide，且不放大 */
function analysisSize(width, height, maxSide) {
  const w = Math.max(1, Math.round(Number(width) || 0));
  const h = Math.max(1, Math.round(Number(height) || 0));
  const cap = Math.max(32, Math.round(Number(maxSide) || MAX_SIDE));
  const scale = Math.min(cap / w, cap / h, 1);
  return {
    width: Math.max(2, Math.round(w * scale)),
    height: Math.max(2, Math.round(h * scale)),
    scale,
  };
}

/** 解一帧 RGBA 原始像素（不落盘，直接走 pipe） */
function readFrame(srcPath, aw, ah, timeoutMs) {
  return new Promise((resolve) => {
    const need = aw * ah * 4;
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-i', srcPath,
      '-frames:v', '1',
      '-an', '-sn',
      '-vf', 'scale=' + aw + ':' + ah + ':flags=bilinear,format=rgba',
      '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
    ];
    execFile(FFMPEG, args, { encoding: 'buffer', maxBuffer: need + 4096, timeout: timeoutMs }, (err, stdout) => {
      if (err) return resolve({ ok: false, reason: 'ffmpeg 解码失败：' + shortErr(err) });
      const buf = stdout || Buffer.alloc(0);
      if (buf.length < need) {
        return resolve({ ok: false, reason: '解码字节数不足：' + buf.length + '/' + need });
      }
      resolve({
        ok: true,
        // 直接给视图，不再复制一份（256 的图也就 465KB，但没必要拷）
        data: new Uint8Array(buf.buffer, buf.byteOffset, need),
      });
    });
  });
}

/**
 * 算取景。
 * @param {string} srcPath 源图绝对路径
 * @param {{aspect:number|string,width:number,height:number,maxSide?:number,timeoutMs?:number}} opts
 *   aspect = 目标窗口的 宽/高；width/height = 源图**显示方向**尺寸
 * @returns {Promise<object>} ok=true 时含 center:{x,y}（归一化）、improved、subject、describe 等
 */
async function detect(srcPath, opts) {
  const o = opts || {};
  if (!srcPath) return { ok: false, reason: '没有源图路径', algo: ALGO };
  if (!fs.existsSync(srcPath)) return { ok: false, reason: '源图不存在', algo: ALGO };

  let st;
  try {
    st = fs.statSync(srcPath);
  } catch (e) {
    return { ok: false, reason: '源图不可读：' + (e.code || e.message), algo: ALGO };
  }

  const width = Math.round(Number(o.width) || 0);
  const height = Math.round(Number(o.height) || 0);
  if (!(width > 1 && height > 1)) return { ok: false, reason: '源图尺寸未知', algo: ALGO };

  let aspect = Number(o.aspect);
  if (!(aspect > 0) && typeof o.aspect === 'string') {
    const parts = String(o.aspect).split(/[:：/]/);
    if (parts.length === 2) aspect = Number(parts[0]) / Number(parts[1]);
  }
  if (!(aspect > 0) || !Number.isFinite(aspect)) return { ok: false, reason: '目标比例无效', algo: ALGO };

  const dims = analysisSize(width, height, o.maxSide || MAX_SIDE);
  const key = [srcPath, st.size, st.mtimeMs, dims.width, dims.height, aspect.toFixed(4), focus.VERSION].join('|');

  const hit = cache.get(key);
  if (hit) {
    // LRU：命中后挪到队尾
    cache.delete(key);
    cache.set(key, hit);
    return Object.assign({}, hit.result, { cached: true });
  }
  const running = inflight.get(key);
  if (running) return running;

  const task = (async () => {
    const frame = await readFrame(srcPath, dims.width, dims.height, o.timeoutMs || TIMEOUT_MS);
    if (!frame.ok) {
      return {
        ok: false, algo: ALGO, reason: frame.reason,
        source: { width, height }, analysis: { width: dims.width, height: dims.height },
      };
    }
    const result = focus.pickFrame(
      { width: dims.width, height: dims.height, data: frame.data },
      { aspect }
    );
    const out = Object.assign({}, result, {
      algo: ALGO,
      // 记录下来源尺寸，日志里能对上"这张竖图是从哪张裁的"
      source: { width, height },
      analysis: { width: dims.width, height: dims.height },
    });
    if (out.ok) out.summary = focus.describe(out);
    cache.set(key, { at: Date.now(), result: out });
    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
    return out;
  })();

  inflight.set(key, task);
  task.then(() => inflight.delete(key), () => inflight.delete(key));
  return task;
}

function clearCache() {
  cache.clear();
  inflight.clear();
}

module.exports = { detect, analysisSize, clearCache, MAX_SIDE, TIMEOUT_MS, ALGO };
