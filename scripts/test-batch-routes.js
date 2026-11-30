'use strict';
/**
 * 批次台 HTTP 接口 回归测试（真实 Express + 真实 multipart，不联网、不开浏览器）
 *
 * 覆盖：
 *   1) 列表带平台元数据、新建批次默认平台行
 *   2) 单平台文案 PATCH
 *   3) multipart 上传视频 → 探测宽高、自动生成海报
 *   4) Range 请求视频（拖动进度条的关键）返回 206 + 正确字节区间
 *   5) 封面按比例派生（16:9）不是原图比例
 *   6) 删除封面后接口 404
 *   7) 从视频第 1 秒重新取海报
 *   8) 链接校验接口（link-check 模块未就绪时允许 503，不阻塞其它功能）
 *   9) 删除批次后 404
 *
 * 跑法：node scripts/test-batch-routes.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const multer = require('multer');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-batch-routes-'));
const UPLOADS = path.join(TMP, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });

const { installBatchRoutes } = require('../lib/batch-routes');
const mediaSpec = require('../lib/media-spec');

const SAMPLES = path.join(__dirname, '..', 'data', 'samples');
const VIDEO = path.join(SAMPLES, 'test-vertical.mp4');
const COVER = path.join(SAMPLES, 'cover-3x4.png');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

/* 与 server.js 同款 multer 落盘行为：先落 uploads，再由路由搬进批次目录 */
const upload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) { cb(null, UPLOADS); },
    filename(req, file, cb) { cb(null, Date.now() + '-' + Math.random().toString(16).slice(2, 8) + path.extname(file.originalname)); },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
});
const uploadFields = (req, res, next) => upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'cover', maxCount: 1 },
])(req, res, next);
const pickFile = (req, field) => (req.files && req.files[field] && req.files[field][0]) || null;
const fileInfo = (file) => (file ? { name: file.originalname, path: file.path, sizeMB: Math.round(file.size / 1048576 * 10) / 10 } : null);

const app = express();
app.use(express.json());
const install = installBatchRoutes(app, {
  store: { DATA_DIR: TMP },
  uploadFields,
  pickFile,
  fileInfo,
  wrap: (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    if (res.headersSent) return;
    res.status(e.status || 500).json({ ok: false, error: e.message, code: e.code });
  }),
});

const server = app.listen(0, '127.0.0.1');
let base = '';

async function api(method, url, body, headers) {
  const opts = { method, headers: Object.assign({}, headers) };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(base + url, opts);
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, data };
}

function formWith(field, file, name, extra) {
  const form = new FormData();
  form.append(field, new Blob([fs.readFileSync(file)]), name || path.basename(file));
  for (const [key, value] of Object.entries(extra || {})) form.append(key, String(value));
  return form;
}

(async () => {
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;

  section('1. 列表与新建');
  let res = await api('GET', '/api/batches');
  ok(res.status === 200 && Array.isArray(res.data.batches), 'GET /api/batches 200');
  ok(res.data.platforms.length >= 10, '返回平台元数据：' + res.data.platforms.length + ' 个');
  ok(res.data.platforms.every((p) => p.name && p.id), '平台项带 id/name');

  res = await api('POST', '/api/batches', { title: '批次 A', baseCopy: { title: '标题 A', desc: '正文 A' } });
  ok(res.status === 201 && res.data.batch.id, 'POST /api/batches 201');
  const batchId = res.data.batch.id;
  ok(res.data.batch.platforms.length === 14, '默认 14 个平台行');
  ok(res.data.batch.platforms[0].copy.desc === '正文 A', '基准文案铺到平台行');

  section('2. 单平台文案');
  res = await api('PATCH', '/api/batches/' + batchId + '/platforms/douyin', { copy: { title: '抖音版', desc: '抖音正文' }, status: 'ready' });
  ok(res.status === 200, 'PATCH 单平台 200');
  const douyin = res.data.batch.platforms.find((row) => row.platform === 'douyin');
  ok(douyin.copy.title === '抖音版' && douyin.status === 'ready', '文案与状态已保存');
  ok(res.data.batch.platforms.find((row) => row.platform === 'bilibili').copy.title === '标题 A', '其他平台不受影响');

  section('3. 上传视频并自动生成海报');
  res = await api('POST', '/api/batches/' + batchId + '/assets', formWith('video', VIDEO, '试驾.mp4'));
  ok(res.status === 200, '上传视频 200');
  ok(res.data.batch.video && res.data.batch.video.width === 1080 && res.data.batch.video.height === 1920, '视频探测 1080×1920');
  ok(res.data.batch.video.durationSec === 3, '视频时长 3s');
  ok(res.data.posterGenerated === true, '自动生成海报');
  ok(res.data.batch.poster && res.data.batch.poster.width > 0, '海报带尺寸');

  res = await api('GET', '/api/batches/' + batchId + '/poster');
  ok(res.status === 200 && res.data.length > 1000, 'GET 海报返回图片字节');

  section('4. Range 请求');
  res = await api('GET', '/api/batches/' + batchId + '/video', undefined, { Range: 'bytes=0-99' });
  ok(res.status === 206, 'Range 请求返回 206');
  ok(res.headers.get('content-range') === 'bytes 0-99/' + fs.statSync(VIDEO).size, 'Content-Range 正确');
  ok(res.headers.get('accept-ranges') === 'bytes', 'Accept-Ranges: bytes');
  ok(res.data.length === 100, '返回 100 字节');

  res = await api('GET', '/api/batches/' + batchId + '/video', undefined, { Range: 'bytes=' + (fs.statSync(VIDEO).size - 10) + '-' });
  ok(res.status === 206 && res.data.length === 10, '尾部 Range 返回最后 10 字节');

  section('5. 上传封面与按比例派生');
  res = await api('POST', '/api/batches/' + batchId + '/assets', formWith('cover', COVER, '封面.png'));
  ok(res.status === 200 && res.data.batch.cover.width === 1080, '上传封面 200');

  res = await api('GET', '/api/batches/' + batchId + '/cover');
  ok(res.status === 200 && res.data.length > 1000, '原封面可读');
  res = await api('GET', '/api/batches/' + batchId + '/cover?ratio=16:9');
  ok(res.status === 200, '按 16:9 派生封面 200');
  const derivedFile = path.join(TMP, 'derived-check.jpg');
  fs.writeFileSync(derivedFile, res.data);
  const derived = mediaSpec.probeImage(derivedFile);
  ok(derived && Math.abs(derived.width / derived.height - 16 / 9) < 0.02, '派生封面比例正确：' + (derived ? derived.width + '×' + derived.height : '未知'));

  section('6. 删除封面');
  res = await api('DELETE', '/api/batches/' + batchId + '/assets/cover');
  ok(res.status === 200 && res.data.batch.cover === null, '删除封面成功');
  res = await api('GET', '/api/batches/' + batchId + '/cover');
  ok(res.status === 404, '封面删除后 404');

  section('7. 重新取海报');
  res = await api('POST', '/api/batches/' + batchId + '/poster', { atSec: 1 });
  ok(res.status === 200 && res.data.batch.poster, '第 1 秒海报生成成功');

  section('8. 链接校验');
  res = await api('POST', '/api/batch-link-check', { text: '抖音 https://www.douyin.com/video/123', allowNetwork: false });
  ok(res.status === 200 || res.status === 503, '校验接口可用（模块未就绪时 503）：' + res.status);
  if (res.status === 200) {
    ok(res.data.report && Array.isArray(res.data.report.results), '校验返回 results');
  }

  section('9. 删除批次');
  res = await api('DELETE', '/api/batches/' + batchId);
  ok(res.status === 200 && res.data.ok, '删除批次 200');
  res = await api('GET', '/api/batches/' + batchId);
  ok(res.status === 404, '删除后 404');
  ok(!fs.existsSync(path.join(TMP, 'batches', batchId)), '素材目录已删除');

  console.log('\n通过 ' + pass + '，失败 ' + fail);
  server.close();
  if (fail) process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
