'use strict';
/**
 * 媒体探针 + 统一校验（Node 侧）
 *
 * 只做两件事：
 *   1. 从文件头读出视频/封面的真实参数（分辨率、时长、容器格式），不依赖 ffmpeg / sharp ——
 *      本机是 Windows 且不保证装了这些工具，纯 JS 解析 MP4/MOV 的 moov→tkhd/mvhd 与
 *      JPG/PNG/GIF/BMP/WebP 头即可，秒级返回，也不用起子进程。
 *   2. 把探针结果交给 public/media-spec-core.js 里那份**与前端完全相同**的规则做判定，
 *      保证"界面上拦下的"和"服务端拒收的"是同一条规则。
 *
 * 兼容性兜底：浏览器能拿到的视频时长/分辨率（<video> 元数据）比解析容器更可靠，
 * 特别是 webm / 加密 mp4。前端会把这些值随表单一起送来（client 参数），
 * 探针读不到时优先用它们，并在结果里标记 source，避免"读不出来就当通过"。
 */
const fs = require('fs');
const path = require('path');
const core = require('../public/media-spec-core');

const MAX_HEAD_READ = 256 * 1024; // 图片/容器头最多读这么多，JPEG 的 SOF 可能被 EXIF 挤到后面

/* ---------------- 图片尺寸 ---------------- */

function probeImage(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(MAX_HEAD_READ);
    const n = fs.readSync(fd, buf, 0, MAX_HEAD_READ, 0);
    if (n < 24) return null;
    const head = buf.subarray(0, n);

    // PNG: signature + IHDR
    if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      if (head.toString('ascii', 12, 16) !== 'IHDR') return null;
      return { format: 'png', width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    }
    // JPEG: 扫段找 SOFn
    if (head[0] === 0xff && head[1] === 0xd8) {
      let p = 2;
      while (p + 9 < head.length) {
        if (head[p] !== 0xff) { p += 1; continue; }
        const marker = head[p + 1];
        if (marker === 0xff) { p += 1; continue; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue; }
        const segLen = head.readUInt16BE(p + 2);
        if (segLen < 2) break;
        // SOF0..SOF15（跳过 DHT 0xC4 / JPG 0xC8 / DAC 0xCC）
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { format: 'jpeg', height: head.readUInt16BE(p + 5), width: head.readUInt16BE(p + 7) };
        }
        p += 2 + segLen;
      }
      return null;
    }
    // GIF
    if (head.toString('ascii', 0, 4) === 'GIF8') {
      return { format: 'gif', width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
    }
    // BMP
    if (head[0] === 0x42 && head[1] === 0x4d) {
      return { format: 'bmp', width: Math.abs(head.readInt32LE(18)), height: Math.abs(head.readInt32LE(22)) };
    }
    // WebP
    if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
      const kind = head.toString('ascii', 12, 16);
      if (kind === 'VP8X') {
        return {
          format: 'webp',
          width: 1 + (head[24] | (head[25] << 8) | (head[26] << 16)),
          height: 1 + (head[27] | (head[28] << 8) | (head[29] << 16)),
        };
      }
      if (kind === 'VP8 ') {
        return {
          format: 'webp',
          width: head.readUInt16LE(26) & 0x3fff,
          height: head.readUInt16LE(28) & 0x3fff,
        };
      }
      if (kind === 'VP8L') {
        const b = head.readUInt32LE(21);
        return { format: 'webp', width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
      }
    }
    return null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
}

/* ---------------- 视频容器解析（WebM / Matroska） ----------------
 * 只取三项：PixelWidth / PixelHeight / Duration（× TimestampScale）。
 * 用一棵极浅的 EBML 递归，只下钻进 Segment / Info / Tracks / TrackEntry / Video，
 * 其它节点（Cluster 等）整块跳过，所以即使文件很大也只读文件头。
 */
const EBML_CONTAINERS = new Set([0x18538067, 0x1549a966, 0x1654ae6b, 0xae, 0xe0]);

function ebmlVint(buf, pos, keepMarker) {
  if (pos >= buf.length) return null;
  const first = buf[pos];
  if (first === 0) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len += 1;
  if (len > 8 || pos + len > buf.length) return null;
  let value = keepMarker ? first : first & (0xff >> len);
  let allOnes = (first & (0xff >> len)) === (0xff >> len);
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  if (keepMarker) {
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + buf[pos + i];
    value = id;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

function ebmlUInt(buf, start, size) {
  let v = 0;
  for (let i = 0; i < size && i < 8; i++) v = v * 256 + buf[start + i];
  return v;
}

function parseEbml(buf, start, end, depth, out) {
  let pos = start;
  let guard = 0;
  while (pos < end && depth <= 6 && guard++ < 5000) {
    const idr = ebmlVint(buf, pos, true);
    if (!idr) break;
    const sz = ebmlVint(buf, pos + idr.len, false);
    if (!sz) break;
    const dataStart = pos + idr.len + sz.len;
    if (dataStart > end) break;
    const dataEnd = sz.unknown ? end : Math.min(dataStart + sz.value, end);
    const id = idr.value;
    if (EBML_CONTAINERS.has(id)) {
      parseEbml(buf, dataStart, dataEnd, depth + 1, out);
    } else if (id === 0xb0) {
      out.width = ebmlUInt(buf, dataStart, dataEnd - dataStart);
    } else if (id === 0xba) {
      out.height = ebmlUInt(buf, dataStart, dataEnd - dataStart);
    } else if (id === 0x2ad7b1) {
      out.timecodeScale = ebmlUInt(buf, dataStart, dataEnd - dataStart);
    } else if (id === 0x4489) {
      const n = dataEnd - dataStart;
      if (n === 4) out.duration = buf.readFloatBE(dataStart);
      else if (n === 8) out.duration = buf.readDoubleBE(dataStart);
    }
    if (dataEnd <= pos) break;
    pos = dataEnd;
  }
}

function probeWebm(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const readLen = Math.min(size, 1024 * 1024);
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, 0);
    const out = { width: null, height: null, duration: null, timecodeScale: 1000000 };
    parseEbml(buf, 0, readLen, 0, out);
    const scale = out.timecodeScale || 1000000;
    return {
      format: 'webm',
      width: out.width || null,
      height: out.height || null,
      durationSec: out.duration ? Math.round((out.duration * scale) / 1e9) : null,
      rotation: 0,
    };
  } catch (e) {
    return { format: 'webm', width: null, height: null, durationSec: null, rotation: 0 };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
}

/* ---------------- 视频容器解析（MP4 / MOV / M4V） ---------------- */

function readBoxHeader(fd, pos, limit) {
  const buf = Buffer.alloc(16);
  const n = fs.readSync(fd, buf, 0, 16, pos);
  if (n < 8) return null;
  let size = buf.readUInt32BE(0);
  const type = buf.toString('latin1', 4, 8);
  let header = 8;
  if (size === 1) {
    if (n < 16) return null;
    size = Number(buf.readBigUInt64BE(8));
    header = 16;
  } else if (size === 0) {
    size = limit - pos;
  }
  if (!Number.isFinite(size) || size < header) return null;
  return { size, type, header, start: pos, end: pos + size };
}

function readMvhd(fd, box) {
  const buf = Buffer.alloc(64);
  const n = fs.readSync(fd, buf, 0, 64, box.start + box.header);
  if (n < 20) return null;
  const version = buf[0];
  let timescale;
  let duration;
  if (version === 1) {
    if (n < 32) return null;
    timescale = buf.readUInt32BE(20);
    duration = Number(buf.readBigUInt64BE(24));
  } else {
    timescale = buf.readUInt32BE(12);
    duration = buf.readUInt32BE(16);
  }
  if (!timescale) return null;
  return { timescale, duration, seconds: duration > 0 ? duration / timescale : 0 };
}

function readTkhd(fd, box) {
  const buf = Buffer.alloc(112);
  const n = fs.readSync(fd, buf, 0, 112, box.start + box.header);
  if (n < 84) return null;
  const version = buf[0];
  const matrixAt = version === 1 ? 52 : 40;
  const dimAt = version === 1 ? 88 : 76;
  if (n < dimAt + 8) return null;
  const width = buf.readUInt32BE(dimAt) / 65536;
  const height = buf.readUInt32BE(dimAt + 4) / 65536;
  // 旋转矩阵 a,b：手机竖拍的 MOV 常把 width/height 存成横向，靠矩阵转 90/270
  const a = buf.readInt32BE(matrixAt) / 65536;
  const b = buf.readInt32BE(matrixAt + 4) / 65536;
  let rotation = 0;
  if (Math.abs(a) < 0.01 && Math.abs(Math.abs(b) - 1) < 0.01) rotation = b > 0 ? 90 : 270;
  else if (Math.abs(a + 1) < 0.01) rotation = 180;
  return { width, height, rotation };
}

function walkBoxes(fd, start, limit, depth, out) {
  let pos = start;
  let guard = 0;
  while (pos + 8 <= limit && depth <= 5 && guard++ < 5000) {
    const box = readBoxHeader(fd, pos, limit);
    if (!box || box.end <= pos) break;
    if (box.type === 'mvhd') {
      const mv = readMvhd(fd, box);
      if (mv) out.mvhd = mv;
    } else if (box.type === 'tkhd') {
      const tk = readTkhd(fd, box);
      if (tk) out.tkhds.push(tk);
    } else if (box.type === 'moov' || box.type === 'trak' || box.type === 'mdia') {
      walkBoxes(fd, box.start + box.header, Math.min(box.end, limit), depth + 1, out);
    }
    pos = box.end;
  }
}

function probeVideo(filePath) {
  let fd = null;
  try {
    const size = fs.statSync(filePath).size;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);

    const isMp4 = head.toString('ascii', 4, 8) === 'ftyp';
    const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    if (isWebm) {
      try { fs.closeSync(fd); } catch (e) {}
      fd = null;
      return probeWebm(filePath);
    }
    if (!isMp4) {
      // 其它容器（avi/flv/wmv）：只认后缀，尺寸交给前端元数据
      const ext = path.extname(filePath).replace('.', '').toLowerCase();
      return { format: ext || 'unknown', width: null, height: null, durationSec: null, rotation: 0 };
    }

    const out = { mvhd: null, tkhds: [] };
    walkBoxes(fd, 0, size, 0, out);

    // 音轨的 tkhd 宽高为 0，取面积最大的那条轨（就是视频轨）
    let best = null;
    for (const t of out.tkhds) {
      if (!(t.width > 0 && t.height > 0)) continue;
      if (!best || t.width * t.height > best.width * best.height) best = t;
    }
    let width = best ? Math.round(best.width) : null;
    let height = best ? Math.round(best.height) : null;
    const rotation = best ? best.rotation : 0;
    if (width && height && (rotation === 90 || rotation === 270)) {
      const t = width;
      width = height;
      height = t;
    }
    return {
      format: 'mp4',
      width,
      height,
      durationSec: out.mvhd && out.mvhd.seconds ? Math.round(out.mvhd.seconds) : null,
      rotation,
    };
  } catch (e) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
}

/* ---------------- 对外：探针 + 校验 ---------------- */

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * 把一个已落盘的上传文件整理成校验用的媒体描述
 * @param {object|null} file  multer 文件对象（含 path / originalname / size）
 * @param {'video'|'cover'} role
 * @param {object} [client]   前端 <video>/<img> 读到的元数据（更可靠，优先）
 */
function describeFile(file, role, client) {
  if (!file || !file.path) return null;
  const stat = (() => {
    try { return fs.statSync(file.path); } catch (e) { return null; }
  })();
  if (!stat) return null;
  const sizeMB = Math.round((stat.size / 1048576) * 100) / 100;
  const probe = role === 'video' ? probeVideo(file.path) : probeImage(file.path);
  const c = client && typeof client === 'object' ? client : {};
  const width = num(probe && probe.width) || num(c.width);
  const height = num(probe && probe.height) || num(c.height);
  const durationSec = num(probe && probe.durationSec) || num(c.durationSec);
  const orientation = core.orientationOf(width, height);
  return {
    role,
    fileName: file.originalname || path.basename(file.path),
    path: file.path,
    sizeMB,
    format: (probe && probe.format) || '',
    width: width || null,
    height: height || null,
    durationSec: durationSec || null,
    orientation,
    ratio: width && height ? core.ratioLabel(width, height) : '',
    description: width && height ? core.describe({ width, height }) : '',
    rotation: (probe && probe.rotation) || 0,
    source: probe && probe.width ? 'container' : width ? 'client' : 'none',
  };
}

/**
 * 校验一组文件
 * @param {object} o
 * @param {object} [o.video]  multer 文件对象
 * @param {object} [o.cover]  multer 文件对象
 * @param {object} [o.client] { video:{width,height,durationSec}, cover:{width,height} }
 * @param {Array}  [o.platforms] [{id,name}]
 * @returns {object} core.validateMedia 的结果 + video/cover 明细
 */
function validateFiles(o) {
  const src = o || {};
  const video = src.video ? describeFile(src.video, 'video', src.client && src.client.video) : null;
  const cover = src.cover ? describeFile(src.cover, 'cover', src.client && src.client.cover) : null;
  const covers = {};
  for (const slot of ['portrait', 'landscape']) {
    const file = src.covers && src.covers[slot];
    if (!file) continue;
    covers[slot] = describeFile(file, 'cover', src.client && src.client.covers && src.client.covers[slot]);
  }
  const hasCovers = Object.keys(covers).length > 0;
  const result = core.validateMedia({
    video,
    cover,
    covers: hasCovers ? covers : undefined,
    route: src.route,
    platforms: src.platforms,
  });
  return Object.assign({}, result, { video, cover, covers: hasCovers ? covers : null });
}

/**
 * 校验任务里已存档的素材（发布执行前的最后一道闸）
 * content.video / content.cover / content.covers[*] 形如 { name, path, sizeMB, width, height, durationSec }
 * @param {object} content 任务内容
 * @param {object} platform lib/platforms.js 的平台对象
 */
function validateContent(content, platform) {
  const v = content && content.video && content.video.path
    ? describeFile({ path: content.video.path, originalname: content.video.name }, 'video', content.video)
    : null;
  const c = content && content.cover && content.cover.path
    ? describeFile({ path: content.cover.path, originalname: content.cover.name }, 'cover', content.cover)
    : null;
  // 双封面任务：按平台解析出它真正会收到的那张，再判比例/分辨率
  const source = (content && content.covers) || {};
  const covers = {};
  for (const slot of ['portrait', 'landscape']) {
    const item = source[slot];
    if (!item || !item.path) continue;
    covers[slot] = describeFile({ path: item.path, originalname: item.name }, 'cover', item);
  }
  const hasCovers = Object.keys(covers).length > 0;
  const r = core.validateMedia({
    video: v,
    cover: c,
    covers: hasCovers ? covers : undefined,
    route: content && content.coverRoute,
    platforms: platform ? [{ id: platform.id, name: platform.name }] : [],
  });
  return Object.assign({}, r, { video: v, cover: c, covers: hasCovers ? covers : null });
}

/** 把前端上报的元数据整理成 {video:{...}, cover:{...}, covers:{portrait,landscape}} */
function parseClientMeta(body) {
  const b = body || {};
  const pick = (w, h, d) => ({
    width: num(w),
    height: num(h),
    durationSec: num(d),
  });
  const portrait = pick(b.coverPortraitWidth, b.coverPortraitHeight, null);
  const landscape = pick(b.coverLandscapeWidth, b.coverLandscapeHeight, null);
  const covers = {};
  if (portrait.width && portrait.height) covers.portrait = portrait;
  if (landscape.width && landscape.height) covers.landscape = landscape;
  return {
    video: pick(b.videoWidth, b.videoHeight, b.videoDuration),
    cover: pick(b.coverWidth, b.coverHeight, null),
    covers,
  };
}

/** 规格表快照，随 /api/meta 下发给前端 */
function publicSpecs() {
  const out = {};
  for (const id of Object.keys(core.SPECS)) out[id] = core.specSummary(id);
  return out;
}

module.exports = {
  core,
  probeImage,
  probeVideo,
  probeWebm,
  describeFile,
  validateFiles,
  validateContent,
  parseClientMeta,
  publicSpecs,
};
