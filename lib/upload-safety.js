'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const IMAGES = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.bmp', '.avif']);
const VIDEOS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.flv', '.wmv', '.ts', '.mts', '.m2ts']);
function allowedFile(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  return (file.fieldname === 'video' ? VIDEOS : IMAGES).has(ext);
}
function fileFilter(req, file, cb) {
  if (allowedFile(file)) return cb(null, true);
  const error = new Error('不支持的素材格式，请上传常用图片或视频；SVG、HTML 等文件不能作为素材上传');
  error.status = 415; cb(error);
}
function matches(header, ext) {
  const ascii = (start, end) => header.toString('ascii', start, end);
  if (['.jpg', '.jpeg', '.jfif'].includes(ext)) return header.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  if (ext === '.png') return header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (ext === '.gif') return ['GIF87a', 'GIF89a'].includes(ascii(0, 6));
  if (ext === '.bmp') return ascii(0, 2) === 'BM';
  if (ext === '.webp') return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
  if (ext === '.avif') return ascii(4, 8) === 'ftyp' && /avif|avis/.test(ascii(8, 64));
  if (['.mp4', '.m4v', '.mov'].includes(ext)) return header.length >= 12 &&
    (ascii(4, 8) === 'ftyp' || (ext === '.mov' && ['moov', 'mdat', 'wide'].includes(ascii(4, 8))));
  if (['.webm', '.mkv'].includes(ext)) return header.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]));
  if (ext === '.avi') return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'AVI ';
  if (ext === '.flv') return ascii(0, 3) === 'FLV';
  if (ext === '.wmv') return header.subarray(0, 16).equals(Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex'));
  if (['.ts', '.mts', '.m2ts'].includes(ext)) return header[0] === 0x47 || (ext !== '.ts' && header[4] === 0x47);
  return false;
}
async function validateUploads(req) {
  for (const file of Object.values(req.files || {}).flat()) {
    const handle = await fs.open(file.path, 'r');
    try {
      const buffer = Buffer.alloc(64);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (!allowedFile(file) || !matches(buffer.subarray(0, bytesRead), path.extname(file.originalname).toLowerCase())) {
        const error = new Error('素材内容与文件格式不符：' + file.originalname);
        error.status = 415; throw error;
      }
    } finally { await handle.close(); }
  }
}
function staticHeaders(res, filename) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self' blob:; style-src 'unsafe-inline'");
  const ext = path.extname(filename).toLowerCase();
  if (!IMAGES.has(ext) && !VIDEOS.has(ext)) {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment');
  }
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
module.exports = { fileFilter, validateUploads, staticHeaders, localRequestsOnly };
