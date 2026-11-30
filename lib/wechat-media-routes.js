'use strict';

/* ================= 微信本机素材：HTTP 入口 =================
   只读地把本机微信聊天里的原图 / 原视频暴露给控制台，并提供两种落地方式：
     · 导出：解码/拷贝到 data/wechat-inbox/<日期>/，文件可直接打开
     · 导入批次台：建批次并把素材塞进 video / cover（走 lib/batch-store 的 saveAsset）

   接口（全部挂在 /api/wechat-media 下）：
     GET  /status                     账号、UIN、密钥、数量、ffmpeg、自动下载状态
     GET  /items?kind&month&q&limit&offset&fresh
     GET  /image?id=                  解码后的图片（浏览器直接显示）
     GET  /thumb?id=                  缩略图
     GET  /video?id=                  原视频流，支持 Range（浏览器可拖动进度条）
     GET  /file?id=&download=1        原图/原视频下载
     POST /export  { ids }            导出到收件箱
     POST /batch   { ids, title }     导入批次台
     POST /sync    { enabled, intervalSec }  开关自动下载
     POST /sync/now                    立即同步一次
*/

const fs = require('fs');
const path = require('path');

const MIME_FALLBACK = 'application/octet-stream';

function mimeOfFile(file, fallback) {
  const ext = String(path.extname(file || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.m4v') return 'video/x-m4v';
  return fallback || MIME_FALLBACK;
}

/** 图片/视频流：支持 Range，浏览器才能拖着看视频 */
function streamFile(req, res, file, mime) {
  const stat = fs.statSync(file);
  const total = stat.size;
  res.setHeader('Content-Type', mime || mimeOfFile(file));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (match) {
      let start = match[1] === '' ? null : Number(match[1]);
      let end = match[2] === '' ? null : Number(match[2]);
      if (start == null && end != null) {
        start = Math.max(0, total - end);
        end = total - 1;
      }
      if (start == null) start = 0;
      if (end == null || end >= total) end = total - 1;
      if (start > end || start >= total) {
        res.status(416).setHeader('Content-Range', 'bytes */' + total);
        return res.end();
      }
      res.status(206);
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
      res.setHeader('Content-Length', String(end - start + 1));
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
  }
  res.setHeader('Content-Length', String(total));
  return fs.createReadStream(file).pipe(res);
}

function installWechatMediaRoutes(app, deps = {}) {
  const handler = deps.wrap || ((fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next));
  const media = deps.media || require('./wechat-media').createWechatMedia(deps);

  const bad = (res, message, status = 400) => res.status(status).json({ ok: false, error: message });

  app.get('/api/wechat-media/status', handler(async (req, res) => {
    res.json(Object.assign({ ok: true }, media.status()));
  }));

  app.get('/api/wechat-media/items', handler(async (req, res) => {
    const result = media.listItems(req.query || {});
    if (!result.ok) return res.status(200).json(Object.assign({ items: [] }, result));
    res.json(result);
  }));

  app.get('/api/wechat-media/image', handler(async (req, res) => {
    const id = String((req.query || {}).id || '');
    if (!id) return bad(res, '缺少 id');
    const item = media.findItem ? media.findItem(id) : null;
    const target = item || { id, kind: 'image' };
    try {
      const image = await media.readImage(target);
      res.setHeader('Content-Type', image.mime || mimeOfFile(image.file));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', String(fs.statSync(image.file).size));
      return fs.createReadStream(image.file).pipe(res);
    } catch (e) {
      return bad(res, e.message, 404);
    }
  }));

  app.get('/api/wechat-media/thumb', handler(async (req, res) => {
    const id = String((req.query || {}).id || '');
    if (!id) return bad(res, '缺少 id');
    const item = media.findItem ? media.findItem(id) : null;
    const target = item || { id, kind: 'image' };
    try {
      const thumb = await media.readThumb(target);
      if (!thumb) return res.status(204).end();
      res.setHeader('Content-Type', thumb.mime || mimeOfFile(thumb.file));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', String(fs.statSync(thumb.file).size));
      return fs.createReadStream(thumb.file).pipe(res);
    } catch (e) {
      return bad(res, e.message, 404);
    }
  }));

  app.get('/api/wechat-media/video', handler(async (req, res) => {
    const id = String((req.query || {}).id || '');
    if (!id) return bad(res, '缺少 id');
    const item = media.findItem ? media.findItem(id) : null;
    if (!item) return bad(res, '条目不存在', 404);
    try {
      const source = media.videoSource(item);
      return streamFile(req, res, source.file, source.mime);
    } catch (e) {
      return bad(res, e.message, 404);
    }
  }));

  app.get('/api/wechat-media/file', handler(async (req, res) => {
    const query = req.query || {};
    const id = String(query.id || '');
    if (!id) return bad(res, '缺少 id');
    const item = media.findItem ? media.findItem(id) : null;
    if (!item) return bad(res, '条目不存在', 404);
    // 下载语义：图片要先解码成 jpg/png，视频直接给原件
    if (item.kind === 'video') {
      try {
        const source = media.videoSource(item);
        const name = 'wechat-' + item.month + '-' + String(item.base).slice(0, 8) + path.extname(source.file);
        res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
        return streamFile(req, res, source.file, source.mime);
      } catch (e) {
        return bad(res, e.message, 404);
      }
    }
    try {
      const image = await media.readImage(item);
      const name = 'wechat-' + item.month + '-' + String(item.base).slice(0, 8) + '.' + (image.ext || 'jpg');
      res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
      res.setHeader('Content-Type', image.mime || mimeOfFile(image.file));
      res.setHeader('Content-Length', String(fs.statSync(image.file).size));
      return fs.createReadStream(image.file).pipe(res);
    } catch (e) {
      return bad(res, e.message, 404);
    }
  }));

  app.post('/api/wechat-media/export', handler(async (req, res) => {
    const ids = Array.isArray((req.body || {}).ids) ? req.body.ids : [];
    if (!ids.length) return bad(res, '没有选择素材');
    const results = await media.exportItems(ids);
    res.json({
      ok: true,
      exported: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      results,
      inboxDir: media.status().inboxDir,
    });
  }));

  app.post('/api/wechat-media/batch', handler(async (req, res) => {
    const body = req.body || {};
    const ids = Array.isArray(body.ids) ? body.ids : [];
    if (!ids.length) return bad(res, '没有选择素材');
    const results = await media.toBatch(ids, { title: String(body.title || '').slice(0, 200) });
    res.json({
      ok: true,
      created: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      results,
    });
  }));

  app.post('/api/wechat-media/sync', handler(async (req, res) => {
    const body = req.body || {};
    const sync = media.setSync({ enabled: body.enabled, intervalSec: body.intervalSec });
    res.json({ ok: true, sync });
  }));

  app.post('/api/wechat-media/sync/now', handler(async (req, res) => {
    const body = req.body || {};
    const result = await media.syncTick(Array.isArray(body.ids) && body.ids.length ? { ids: body.ids } : {});
    res.json(Object.assign({ ok: true }, result));
  }));

  return media;
}

module.exports = { installWechatMediaRoutes };
