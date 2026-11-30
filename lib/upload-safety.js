'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const IMAGES = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.bmp', '.avif']);
const VIDEOS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.flv', '.wmv', '.ts', '.mts', '.m2ts']);

/**
 * 同一格式的不同扩展名写法（比对「声明格式」与「实际格式」时视为一致）。
 * `.jfif` 故意不在其中：它只是 Windows 给 JPEG 起的别名，但本系统下游并不认 ——
 *   - 静态服务交给 mime-types 会得到非标准的 image/pjpeg；
 *   - 安卓素材白名单里也没有 .jfif，推到手机时会被判成非法素材。
 * 所以 .jfif 一律归一化成 .jpg；`.jfif` 仍保留在 IMAGES 白名单里，旧文件照常可访问/可推送。
 */
const JPEG_EXTS = new Set(['.jpg', '.jpeg']);
const MP4_FAMILY_EXTS = new Set(['.mp4', '.m4v', '.mov']);
const EBML_EXTS = new Set(['.webm', '.mkv']);
const MPEGTS_EXTS = new Set(['.ts', '.mts', '.m2ts']);

/** 真实格式 → 对外 MIME；ext 不带点，便于直接拼文件名 */
const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  ts: 'video/mp2t',
  mts: 'video/mp2t',
  m2ts: 'video/mp2t',
};

/**
 * 静态服务用的扩展名（不带点）→ MIME：在「真实格式」之外补上「不再改名的历史写法」。
 * `.jfif` / `.jpeg` 必须显式给 image/jpeg —— 交给 mime-types 会得到非标准的 image/pjpeg。
 */
const STATIC_MIME_BY_EXT = { ...MIME_BY_EXT, jpeg: 'image/jpeg', jfif: 'image/jpeg' };

/** Windows BMP 常见的 DIB 头长度；不在这组里的 'BM' 文件不当作图片 */
const BMP_DIB_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);

function normalizeExt(ext) {
  if (typeof ext !== 'string') return '';
  const value = ext.trim().toLowerCase();
  if (!value) return '';
  return value.startsWith('.') ? value : '.' + value;
}

/**
 * 按文件头魔数识别真实格式。
 *
 * 声明扩展名只作为「无法细分时」的提示，不作为判据：
 *   - JPEG 家族（.jpg/.jpeg/.jfif）由 jpeg 统一代表；
 *   - MP4/MOV/M4V 同属 ftyp 家族，按 major brand 细分（qt → mov，其余 → mp4），
 *     品牌缺失时才回落到声明扩展名；
 *   - WebM/MKV 同属 EBML，魔数无法细分，沿用声明扩展名；
 *   - TS/MTS 是 188 字节包、M2TS 是 4+188 字节包，按同步位可区分，扩展名必须与包结构一致；
 *   - HEIF 家族（heic/heix/mif1…，AVIF 之外）也跑在 ftyp 上，这里单独识别为图片，
 *     避免被误判成 mp4 视频。
 *
 * @param {Buffer} header 文件头（1024 字节：MPEG-TS 要看到第 188/376 或 196/388 字节）
 * @param {string} declaredExt 声明扩展名（可带点，可省略）
 * @param {number} [fileSize] 实际文件大小（可选，用于校验 BMP 头里的文件长度）
 * @returns {{ext: string, kind: 'image'|'video', mime: string, family: string}|null}
 */
function detectFormat(header, declaredExt = '', fileSize = 0) {
  if (!Buffer.isBuffer(header) || header.length < 3) return null;
  const ext = normalizeExt(declaredExt);
  const ascii = (start, end) => header.toString('latin1', Math.min(start, header.length), Math.min(end, header.length));
  const isFtyp = header.length >= 12 && ascii(4, 8) === 'ftyp';
  const image = (name) => ({
    ext: name,
    kind: 'image',
    mime: MIME_BY_EXT[name],
    family: name === 'avif' ? 'avif' : name === 'jpg' ? 'jpeg' : 'image',
  });
  const video = (name, family = name) => ({ ext: name, kind: 'video', mime: MIME_BY_EXT[name], family });

  if (header.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return image('jpg');
  if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return image('png');
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return image('gif');
  if (ascii(0, 2) === 'BM') {
    // 'BM' 只有两字节，纯文本也常以它开头：再要求合理的 DIB 头与文件长度。
    if (header.length < 18) return null;
    const dib = header.readUInt32LE(14);
    if (!BMP_DIB_SIZES.has(dib)) return null;
    const declaredSize = header.readUInt32LE(2);
    if (fileSize > 0 && declaredSize > 0 && declaredSize > fileSize) return null;
    return image('bmp');
  }
  if (header.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return image('webp');

  if (isFtyp) {
    const brand = ascii(8, 12).replace(/\0/g, '').trim().toLowerCase();
    if (brand === 'avif' || brand === 'avis') return image('avif');
    // 老实现就是在 ftyp 前 64 字节里找 avif/avis：不少真实 AVIF 的 major brand 是
    // mif1/msf1，只在 compatible brands 里写 avif，这里保持同样的宽容度。
    if (/(avif|avis)/.test(ascii(8, 64))) return image('avif');
    // HEIC/HEIF 也是 ftyp，但本系统不支持；识别成图片后由白名单给出「不作为素材」的 415，
    // 绝不能落到下面的 mp4 分支被当成视频放行。
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) {
      return { ext: 'heic', kind: 'image', mime: MIME_BY_EXT.heic, family: 'heif' };
    }
    if (brand === 'qt') return video('mov', 'mpeg4');
    if (/^m4v/.test(brand)) return video('mp4', 'mpeg4');
    // 品牌为空说明 ftyp 只写了尺寸/兼容列表，无法细分，按声明扩展名回落
    if (!brand) return MP4_FAMILY_EXTS.has(ext) && ext === '.mov' ? video('mov', 'mpeg4') : video('mp4', 'mpeg4');
    // isom / iso2 / mp41 / mp42 / MSNV / avc1 / dash / 3gp… 都按 mp4 处理
    return video('mp4', 'mpeg4');
  }
  // 极老的 QuickTime 没有 ftyp，第一层盒子直接是 moov/mdat/wide；这是真实 mov 的签名
  if (header.length >= 8 && ['moov', 'mdat', 'wide'].includes(ascii(4, 8))) return video('mov', 'mpeg4');

  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ') return video('avi');
  if (header.length >= 4 && header.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))) {
    return video(EBML_EXTS.has(ext) && ext !== '.webm' ? 'mkv' : 'webm', 'ebml');
  }
  if (ascii(0, 3) === 'FLV') return video('flv');
  if (header.length >= 16 && header.subarray(0, 16).equals(Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex'))) return video('wmv');
  // 单个 0x47 太容易撞上普通文本（'G'），MPEG-TS 必须看到 188 字节包同步；
  // M2TS 的包是 4 字节时间戳 + 188 字节 TS，同步位在 4/196/388。
  const syncAt = (offset) => offset < header.length && header[offset] === 0x47;
  if (header.length >= 189 && syncAt(0) && syncAt(188) && (header.length < 377 || syncAt(376))) {
    return video(ext === '.mts' ? 'mts' : 'ts', 'mpegts');
  }
  if (header.length >= 197 && syncAt(4) && syncAt(196) && (header.length < 389 || syncAt(388))) {
    return video('m2ts', 'mpegts');
  }
  return null;
}

/** 读文件头（默认 1024 字节：MPEG-TS 需要看到第三个包的同步位） */
async function readHeader(filePath, length = 1024) {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

/**
 * 声明扩展名与真实格式是否相容。相容就不改名（例如 .jpeg 与 jpg、.m4v 与 mp4）；
 * 不相容（含无扩展名）时调用方应调用 normalizeFileFormat() 归一化。
 */
function compatibleFormat(declaredExt, format) {
  const ext = normalizeExt(declaredExt);
  if (!ext || !format) return false;
  if (format.family === 'jpeg') return JPEG_EXTS.has(ext);
  if (format.family === 'mpeg4') {
    if (!MP4_FAMILY_EXTS.has(ext)) return false;
    // .mp4/.m4v 都归 mp4 家族；.mov 必须真的是 mov，避免平台按扩展名拒收
    return format.ext === 'mov' ? ext === '.mov' : ext !== '.mov';
  }
  if (format.family === 'ebml') return EBML_EXTS.has(ext);
  // M2TS 与 TS/MTS 的包结构不同，已能按同步位区分，不再放宽为整个家族
  if (format.family === 'mpegts') return ext === '.' + format.ext;
  return ext === '.' + format.ext;
}

/**
 * 把磁盘文件改成真实扩展名，并同步 file 上所有对外字段。
 * 基名只用 multer 生成的磁盘名（同目录改名，不拿 originalname 拼路径，避免路径穿越）；
 * originalname 单独保留原标题 stem，只换扩展名。
 */
async function normalizeFileFormat(file, format) {
  if (!file || !file.path || !format || !format.ext) throw new Error('无法归一化上传文件格式');
  const declaredExt = normalizeExt(path.extname(file.originalname || ''));
  const currentPath = path.resolve(file.path);
  const dir = path.dirname(currentPath);
  const base = path.basename(currentPath);
  const diskExt = path.extname(base);
  const stem = diskExt ? base.slice(0, -diskExt.length) : base;
  const nextName = stem + '.' + format.ext;
  const nextPath = path.join(dir, nextName);

  if (path.resolve(nextPath) !== currentPath) {
    try {
      await fs.rename(currentPath, nextPath);
    } catch (error) {
      // 不把内部路径/系统英文报错抛给前端
      const wrapped = new Error('文件保存失败，请重新上传');
      wrapped.status = 500;
      wrapped.cause = error;
      throw wrapped;
    }
    file.path = nextPath;
    file.filename = nextName;
  }

  const original = typeof file.originalname === 'string' ? file.originalname : '';
  if (original) {
    const parsed = path.parse(original);
    const originalStem = parsed.name || 'file';
    file.originalname = originalStem + '.' + format.ext;
  }
  file.mimetype = format.mime;
  file.formatCorrected = { from: declaredExt.replace(/^\./, ''), to: format.ext };
  return { from: declaredExt.replace(/^\./, ''), to: format.ext, fromPath: currentPath, toPath: file.path };
}

/** 只有空文件名/含 NUL 的异常名才拦；格式判定全部交给字节校验 */
function fileFilter(req, file, cb) {
  const name = typeof file.originalname === 'string' ? file.originalname : '';
  if (!name.trim() || name.includes('\0')) {
    const error = new Error('上传的文件名无效，请重新选择文件后重试');
    error.status = 415;
    return cb(error);
  }
  cb(null, true);
}

const FIELD_LABELS = {
  video: '视频文件',
  cover: '封面图',
  coverPortrait: '竖版封面',
  coverLandscape: '横版封面',
};
const IMAGE_SUPPORT = 'PNG/JPG/GIF/WebP/BMP/AVIF';
const VIDEO_SUPPORT = 'MP4/MOV/MKV/WebM/AVI/FLV/WMV/TS';

/** 错误文案只描述「第几个文件 + 该换什么」，不暴露服务端落盘文件名 */
function unsupportedMessage(field, index) {
  let where = `第 ${index + 1} 个文件`;
  if (field === 'images') where = `第 ${index + 1} 张图片`;
  else if (FIELD_LABELS[field]) where = FIELD_LABELS[field];
  else if (field.startsWith('articleCover_')) where = '文章封面图';
  if (field === 'video') {
    return `${where}的实际内容不是支持的视频格式（支持 ${VIDEO_SUPPORT}），请换一个视频后重试`;
  }
  return `${where}的实际内容不是支持的图片格式（支持 ${IMAGE_SUPPORT}），请换一张图片后重试`;
}

/**
 * 校验并归一化本次 multipart 上传：
 *   - 先读完所有文件头、全部判定通过后才改名，避免第 N 个文件失败时前面已改名的文件
 *     在 upload-lifecycle 里失去归属（导致清理泄漏）；
 *   - 返回 { corrected: [{field,index,from,to,fromPath,toPath}] }，由调用方转交 lifecycle
 *     的 adoptRename() 并可选写日志；不改变 HTTP 响应结构。
 */
async function validateUploads(req) {
  const files = [];
  for (const [field, value] of Object.entries(req.files || {})) {
    const rows = Array.isArray(value) ? value : [value];
    for (let index = 0; index < rows.length; index++) {
      const file = rows[index];
      if (!file || !file.path) continue;
      const declaredExt = normalizeExt(path.extname(file.originalname || ''));
      const header = await readHeader(file.path, 1024);
      const format = detectFormat(header, declaredExt, Number(file.size) || 0);
      const wanted = field === 'video' ? VIDEOS : IMAGES;
      if (!format || !wanted.has('.' + format.ext)) {
        const error = new Error(unsupportedMessage(field, index));
        error.status = 415;
        throw error;
      }
      if (!compatibleFormat(declaredExt, format)) files.push({ field, index, file, format });
    }
  }

  const corrected = [];
  for (const item of files) {
    const info = await normalizeFileFormat(item.file, item.format);
    corrected.push({ field: item.field, index: item.index, ...info });
  }
  return { corrected };
}

const STATIC_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self' blob:; style-src 'unsafe-inline'";

/** 已知媒体扩展名 → 显式 Content-Type；未知扩展名返回空串（调用方按附件处理） */
function staticContentType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (!ext || (!IMAGES.has(ext) && !VIDEOS.has(ext))) return '';
  return STATIC_MIME_BY_EXT[ext.slice(1)] || '';
}

/**
 * /uploads 静态响应头：媒体一律显式给 Content-Type（扩展名只用来查表，不再交给 mime-types），
 * 未知扩展名仍按 application/octet-stream + attachment 下发，行为与之前一致。
 */
function staticHeaders(res, filename) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', STATIC_CSP);
  const type = staticContentType(filename);
  if (!type) {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment');
    return;
  }
  res.setHeader('Content-Type', type);
}

/**
 * 头像这类必须能内联渲染（<img>）的静态资源：同样的 nosniff / CSP sandbox，但绝不发
 * Content-Disposition: attachment。未知扩展名（平台 CDN 返回的 .ico）不强行改类型，
 * 留给 express 按 mime-types 提供，否则头像会变成裂图。
 */
function staticInlineHeaders(res, filename) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', STATIC_CSP);
  const type = staticContentType(filename);
  if (type) res.setHeader('Content-Type', type);
}
function localRequestsOnly(req, res, next) {
  try {
    const host = new URL('http://' + req.get('host'));
    const local = name => ['127.0.0.1', 'localhost', '[::1]'].includes(name);
    if (!local(host.hostname) || Number(host.port || 80) !== req.socket.localPort) throw Error('host');
    // Sec-Fetch-Site 对所有方法都生效：浏览器每个请求都会带这个头。
    // 同源 same-origin、直接导航 none 放行；跨站 cross-site 一律拒绝。
    // 这一条专门挡 GET —— GET 是简单请求，跨站无需 CORS 预检，
    // 而 /api/accounts/:id/sniff 这类 GET 有真实副作用（会把已登录的账号浏览器导航到任意 URL）。
    if (req.get('sec-fetch-site') === 'cross-site') throw Error('cross-site');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.get('origin');
      if (origin) {
        const source = new URL(origin);
        if (source.protocol !== 'http:' || !local(source.hostname) || Number(source.port || 80) !== req.socket.localPort) throw Error('origin');
      }
    }
    next();
  } catch (_) { res.status(403).json({ ok: false, error: '仅允许本机工作台访问此接口' }); }
}

module.exports = {
  IMAGES, VIDEOS, JPEG_EXTS, MP4_FAMILY_EXTS, EBML_EXTS, MPEGTS_EXTS, MIME_BY_EXT, STATIC_MIME_BY_EXT,
  detectFormat, readHeader, compatibleFormat, normalizeFileFormat,
  fileFilter, validateUploads, staticHeaders, staticInlineHeaders, staticContentType, localRequestsOnly,
};
