'use strict';
/**
 * 批次台 HTTP 接口（挂在 server.js 上，用项目里现成的上传管线）
 *
 * 路由分三类：
 *   1. 批次 CRUD            /api/batches...
 *   2. 素材（视频/封面/海报） 复用 uploadFields，落盘前已由 uploadSafety 校验过字节
 *   3. 链接校验             /api/batches/:id/check（带批次封面）与 /api/batch-link-check（纯文本）
 *
 * 为什么素材接口要单独做而不是塞进 /api/distribute/media：
 * distribute 那套接口的语义是"为一次分发准备素材"，会带 go/平台参数、需要账号、
 * 还可能触发蚁小二交付；批次台的素材只是用户工作台上的原文件，先存下来，
 * 真正发的时候才走分发链。混在一起会让"我只是拖进来看看"也触发一堆副作用。
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { createBatchStore, DEFAULT_PLATFORMS } = require('./batch-store');
const coverDerive = require('./cover-derive');
const { PLATFORMS, getPlatform } = require('./platforms');

let FFMPEG = '';
try { FFMPEG = require('ffmpeg-static'); } catch (_) { FFMPEG = ''; }

const MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', flv: 'video/x-flv', wmv: 'video/x-ms-wmv',
  ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif',
};

function mimeOf(file) {
  const ext = path.extname(String(file || '')).replace('.', '').toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

function httpError(message, status = 400, code = '') {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function bool(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return !['0', 'false', 'off', 'no'].includes(String(value).toLowerCase());
}

/** 把绝对路径的文件以带 Range 的方式吐给 <video>，拖动进度条才不会每次重下整段 */
function streamFile(req, res, file, type) {
  const stat = fs.statSync(file);
  const total = stat.size;
  res.setHeader('Content-Type', type || mimeOf(file));
  res.setHeader('Accept-Ranges', 'bytes');
  // 批次素材会被替换成同名文件，浏览器缓存会让用户看到旧封面，必须禁缓存
  res.setHeader('Cache-Control', 'no-store');
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (match) {
      let start = match[1] === '' ? null : Number(match[1]);
      let end = match[2] === '' ? null : Number(match[2]);
      if (start == null && end != null) { start = Math.max(0, total - end); end = total - 1; }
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

function sendImage(res, file) {
  if (!file || !fs.existsSync(file)) throw httpError('图片不存在', 404, 'IMAGE_NOT_FOUND');
  res.setHeader('Content-Type', mimeOf(file));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', String(fs.statSync(file).size));
  return fs.createReadStream(file).pipe(res);
}

function generatePoster(videoPath, outPath, atSec = 0) {
  return new Promise((resolve) => {
    if (!FFMPEG) return resolve({ ok: false, reason: 'ffmpeg 不可用' });
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', String(Math.max(0, Number(atSec) || 0)),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', 'scale=720:-2:flags=lanczos',
      '-q:v', '2',
      outPath,
    ];
    execFile(FFMPEG, args, { timeout: 60000, windowsHide: true }, (error) => {
      if (error) return resolve({ ok: false, reason: error.message });
      if (!fs.existsSync(outPath)) return resolve({ ok: false, reason: '未生成海报文件' });
      resolve({ ok: true, path: outPath });
    });
  });
}

/**
 * 安装批次路由。
 * deps: { store, uploadFields, pickFile, fileInfo, wrap, dataDir }
 */
function installBatchRoutes(app, deps = {}) {
  if (!app) throw new Error('installBatchRoutes 需要 express app');
  const store = deps.store;
  if (!store) throw new Error('installBatchRoutes 需要 store');
  const dataDir = path.resolve(deps.dataDir || store.DATA_DIR || path.join(__dirname, '..', 'data'));
  const batches = createBatchStore({ dataDir });
  const uploadFields = deps.uploadFields;
  const pickFile = deps.pickFile;
  const fileInfo = deps.fileInfo;
  const collectEngine = deps.collectEngine || null;
  const mediaCrawler = deps.mediaCrawler || null;
  const wrap = deps.wrap || ((fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    res.status(e && e.status ? e.status : 500).json({ ok: false, error: e && e.message ? e.message : String(e), code: e && e.code });
  }));
  const derivedDir = path.join(dataDir, 'derived', 'batch-covers');

  function linkChecker() {
    /* 懒加载：link-check 是可选能力（离线部署/未安装时其它批次功能照常），
     * 顶层 require 会让整个服务因为一个校验模块缺失而起不来。 */
    try {
      return require('./link-check');
    } catch (error) {
      throw httpError('链接校验模块不可用：' + error.message, 503, 'LINK_CHECK_UNAVAILABLE');
    }
  }

  function platformSummaries() {
    return PLATFORMS.filter((p) => p.publish).map((p) => ({
      id: p.id,
      name: p.name,
      proprietary: !!p.proprietary,
      coverRatio: p.publish.coverRatio || '',
      titleMax: p.publish.titleMax || null,
      titleMin: p.publish.titleMin || null,
      descMax: p.publish.descMax || null,
      titleAsText: !!p.publish.titleAsText,
      coverSlots: p.publish.coverSlots || null,
      publishUrl: p.publish.url || p.home || '',
    }));
  }

  function requireBatch(req, res, next) {
    const batch = batches.get(req.params.id);
    if (!batch) return res.status(404).json({ ok: false, error: '批次不存在或已被删除', code: 'BATCH_NOT_FOUND' });
    req.batchRow = batch;
    next();
  }

  /** 校验用上下文：只给 link-check 它需要的字段，不把整个批次（含账号信息）塞过去 */
  function contextOf(batch) {
    const cover = batches.assetPath(batch.id, 'cover');
    const poster = batches.assetPath(batch.id, 'poster');
    return {
      id: batch.id,
      title: batch.title,
      baseCopy: batch.baseCopy,
      cover: cover ? { path: cover } : null,
      poster: poster ? { path: poster } : null,
      platforms: batch.platforms.map((row) => ({
        platform: row.platform,
        copy: row.copy,
        publishedUrl: row.publishedUrl,
      })),
    };
  }

  /** 把校验结果写回每个平台行的 lastCheck，界面刷新就能看到"上次校验"标记 */
  function applyReport(batchId, report) {
    const batch = batches.get(batchId);
    if (!batch || !report || !Array.isArray(report.results)) return batch;
    const byPlatform = new Map();
    for (const result of report.results) {
      const platform = result.platform || result.declaredPlatform;
      if (!platform || byPlatform.has(platform)) continue;
      byPlatform.set(platform, result);
    }
    const checkedAt = report.checkedAt || new Date().toISOString();
    const rows = batch.platforms.map((row) => {
      const result = byPlatform.get(row.platform);
      if (!result) return row;
      return Object.assign({}, row, {
        lastCheck: {
          at: checkedAt,
          status: result.status,
          issues: (result.issues || []).map((issue) => issue.code),
          cover: result.cover ? { checked: result.cover.checked, matched: result.cover.matched, distance: result.cover.distance } : null,
          pageTitle: result.page && result.page.title ? String(result.page.title).slice(0, 200) : '',
        },
        checkedAt,
      });
    });
    return batches.update(batchId, { platforms: rows });
  }

  /* ---------------- 平台与列表 ---------------- */

  app.get('/api/batches', wrap(async (req, res) => {
    const list = batches.list({
      status: req.query.status || '',
      platform: req.query.platform || '',
      q: req.query.q || '',
      includeArchived: bool(req.query.includeArchived, false),
    });
    res.json({
      ok: true,
      batches: list,
      stats: batches.stats(),
      platforms: platformSummaries(),
      defaults: DEFAULT_PLATFORMS,
    });
  }));

  app.get('/api/batches/:id', wrap(async (req, res) => {
    const batch = batches.get(req.params.id);
    if (!batch) throw httpError('批次不存在或已被删除', 404, 'BATCH_NOT_FOUND');
    res.json({ ok: true, batch });
  }));

  app.post('/api/batches', wrap(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const batch = batches.create({
      title: body.title,
      notes: body.notes,
      baseCopy: body.baseCopy,
      platforms: body.platforms,
      status: body.status,
    });
    res.status(201).json({ ok: true, batch });
  }));

  // reorder 必须排在 /:id 前面，否则会被当成 id=reorder 的 PATCH/DELETE 请求
  app.post('/api/batches/reorder', wrap(async (req, res) => {
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
    batches.reorder(ids);
    res.json({ ok: true, batches: batches.list() });
  }));

  app.patch('/api/batches/:id', wrap(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const batch = batches.update(req.params.id, body);
    res.json({ ok: true, batch });
  }));

  app.patch('/api/batches/:id/platforms/:platform', wrap(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const batch = batches.updatePlatform(req.params.id, req.params.platform, body);
    res.json({ ok: true, batch });
  }));

  app.delete('/api/batches/:id', wrap(async (req, res) => {
    const result = batches.remove(req.params.id);
    res.json(Object.assign({ ok: true }, result));
  }));

  /* ---------------- 素材上传 ---------------- */

  app.post('/api/batches/:id/assets', requireBatch, uploadFields, wrap(async (req, res) => {
    const id = req.params.id;
    let batch = batches.get(id);
    let posterGenerated = false;
    let posterReason = '';

    const info = (file) => (fileInfo ? fileInfo(file) : { name: file.originalname || file.filename, path: file.path });
    const videoFile = pickFile ? pickFile(req, 'video') : (req.files && req.files.video && req.files.video[0]);
    const coverFile = pickFile ? pickFile(req, 'cover') : (req.files && req.files.cover && req.files.cover[0]);

    if (!videoFile && !coverFile) throw httpError('没有收到素材文件', 400, 'NO_FILE');

    if (videoFile) {
      const meta = info(videoFile);
      const result = batches.saveAsset(id, 'video', Object.assign({}, videoFile, {
        name: meta.name,
        size: videoFile.size,
      }), {
        width: num(req.body.videoWidth),
        height: num(req.body.videoHeight),
        durationSec: num(req.body.videoDuration),
      });
      batch = result.batch;
      /* 海报是"拖进来就能看到画面"的关键，但不是必需：ffmpeg 失败不影响视频本身，
       * 前端拿 posterGenerated=false 显示占位图即可。 */
      const videoPath = batches.assetPath(id, 'video');
      if (videoPath) {
        const tempPoster = path.join(path.dirname(videoPath), 'poster.gen.jpg');
        try { if (fs.existsSync(tempPoster)) fs.unlinkSync(tempPoster); } catch (_) { /* 忽略 */ }
        const poster = await generatePoster(videoPath, tempPoster, 0);
        if (poster.ok) {
          try {
            batch = batches.savePoster(id, tempPoster);
            posterGenerated = true;
          } catch (error) {
            posterReason = error.message;
          }
        } else {
          posterReason = poster.reason || 'ffmpeg 生成海报失败';
        }
      }
    }

    if (coverFile) {
      const meta = info(coverFile);
      const result = batches.saveAsset(id, 'cover', Object.assign({}, coverFile, {
        name: meta.name,
        size: coverFile.size,
      }), {
        width: num(req.body.coverWidth),
        height: num(req.body.coverHeight),
      });
      batch = result.batch;
    }

    res.json({ ok: true, batch, posterGenerated, posterReason });
  }));

  app.delete('/api/batches/:id/assets/:kind', wrap(async (req, res) => {
    const batch = batches.clearAsset(req.params.id, req.params.kind);
    res.json({ ok: true, batch });
  }));

  /** 从视频任意时间点重新取海报（用户觉得首帧不好看时用） */
  app.post('/api/batches/:id/poster', wrap(async (req, res) => {
    const videoPath = batches.assetPath(req.params.id, 'video');
    if (!videoPath) throw httpError('这个批次还没有视频', 400, 'NO_VIDEO');
    const atSec = num(req.body && req.body.atSec) || 0;
    const temp = path.join(path.dirname(videoPath), 'poster.gen.jpg');
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) { /* 忽略 */ }
    const poster = await generatePoster(videoPath, temp, atSec);
    if (!poster.ok) throw httpError('海报生成失败：' + (poster.reason || '未知原因'), 500, 'POSTER_FAILED');
    const batch = batches.savePoster(req.params.id, temp);
    res.json({ ok: true, batch, atSec });
  }));

  /* ---------------- 素材读取 ---------------- */

  app.get('/api/batches/:id/video', wrap(async (req, res) => {
    const file = batches.assetPath(req.params.id, 'video');
    if (!file) throw httpError('这个批次还没有视频', 404, 'NO_VIDEO');
    streamFile(req, res, file);
  }));

  app.get('/api/batches/:id/cover', wrap(async (req, res) => {
    const file = batches.assetPath(req.params.id, 'cover');
    if (!file) throw httpError('这个批次还没有封面', 404, 'NO_COVER');
    const ratio = String(req.query.ratio || '').trim();
    if (!ratio) return sendImage(res, file);
    let parsed = null;
    try { parsed = coverDerive.parseRatio(ratio); } catch (_) { parsed = null; }
    if (!parsed) throw httpError('封面比例不合法：' + ratio, 400, 'BAD_RATIO');
    const derived = await coverDerive.deriveCover(file, ratio, { outDir: derivedDir, maxWidth: coverDerive.MAX_OUT_WIDTH });
    if (derived && derived.path && fs.existsSync(derived.path)) return sendImage(res, derived.path);
    return sendImage(res, file);
  }));

  app.get('/api/batches/:id/poster', wrap(async (req, res) => {
    const file = batches.assetPath(req.params.id, 'poster');
    if (!file) throw httpError('这个批次还没有海报', 404, 'NO_POSTER');
    sendImage(res, file);
  }));

  /* ---------------- 链接校验 ---------------- */

  function mediaCrawlerReady() {
    if (!mediaCrawler || !collectEngine) return false;
    if (collectEngine.get() !== 'mediacrawler') return false;
    const st = mediaCrawler.status();
    if (!st.available) throw httpError('MediaCrawler 未就绪：' + (st.missing || []).join('、'), 503, 'MC_NOT_READY');
    return true;
  }

  function metaFromMediaCrawlerItem(url, item) {
    const cover = item && item.cover ? String(item.cover) : '';
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      url,
      finalUrl: (item && item.url) || url,
      title: (item && item.title) || '',
      description: (item && item.desc) || '',
      coverUrl: cover,
      coverUrls: cover ? [cover] : [],
      blocked: false,
      error: '',
      engine: 'mediacrawler',
    };
  }

  function metaFromMediaCrawlerError(url, message) {
    return {
      ok: false,
      status: 0,
      statusText: '',
      url,
      finalUrl: '',
      title: '',
      description: '',
      coverUrl: '',
      coverUrls: [],
      blocked: false,
      error: message || 'MediaCrawler 未查到该作品',
      engine: 'mediacrawler',
    };
  }

  /**
   * 先把这一批链接按平台分组，用 MediaCrawler 一次拿回详情。
   * 不能把 fetchMeta 做成“每条链接 spawn 一个 Python”：那样 10 条链接就是 10 个浏览器。
   */
  async function prepareMediaCrawlerMeta(text, batch) {
    if (!mediaCrawlerReady()) return null;
    const checker = linkChecker();
    const entries = checker.extractEntries(text);
    const groups = new Map();
    for (const entry of entries) {
      if (!entry || !entry.url) continue;
      const detected = checker.detectPlatform(entry.url);
      if (!detected || !mediaCrawler.isSupported(detected.platform)) continue;
      if (!groups.has(detected.platform)) groups.set(detected.platform, []);
      groups.get(detected.platform).push(entry.url);
    }
    const map = new Map();
    const errors = new Map();
    for (const [platform, urls] of groups) {
      const row = batch && Array.isArray(batch.platforms) ? batch.platforms.find((r) => r.platform === platform) : null;
      const acc = mediaCrawler.findAccount(platform, row && row.accountId);
      if (!acc) {
        for (const url of urls) errors.set(url, `没有可用于「${platform}」的账号，无法用 MediaCrawler 核对`);
        continue;
      }
      try {
        const got = await mediaCrawler.fetchDetails({ platform, urls, accountId: acc.id, timeoutMs: 180000 });
        for (const [url, item] of got) map.set(url, item);
        for (const url of urls) {
          if (!map.has(url)) errors.set(url, 'MediaCrawler 未查到该作品，可能链接错误或作品已删除');
        }
      } catch (e) {
        for (const url of urls) errors.set(url, e.message || 'MediaCrawler 抓取失败');
      }
    }
    return { map, errors };
  }

  function mediaCrawlerFetchMeta(prepared, checker) {
    return async (url, extra) => {
      const hit = prepared.map.get(url);
      if (hit) return metaFromMediaCrawlerItem(url, hit);
      const error = prepared.errors.get(url);
      if (error) return metaFromMediaCrawlerError(url, error);
      // MediaCrawler 不支持的平台/无法识别的链接：退回原来的公开页抓取，不要整批失败
      return checker.fetchPageMeta(url, Object.assign({}, extra || {}, { allowPrivateHosts: false }));
    };
  }

  function titleScore(a, b) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    const left = norm(a);
    const right = norm(b);
    if (!left || !right) return 0;
    const bigrams = (s) => {
      const out = new Map();
      for (let i = 0; i < s.length - 1; i++) {
        const g = s.slice(i, i + 2);
        out.set(g, (out.get(g) || 0) + 1);
      }
      return out;
    };
    const A = bigrams(left);
    const B = bigrams(right);
    let common = 0;
    for (const [g, n] of A) common += Math.min(n, B.get(g) || 0);
    const total = Math.max(1, left.length - 1) + Math.max(1, right.length - 1);
    return (2 * common) / total;
  }

  function accountForBatchRow(row) {
    if (row && row.accountId) {
      const explicit = store.getAccount(row.accountId);
      if (explicit && explicit.platform === row.platform) return explicit;
    }
    const list = (store.listAccounts() || []).filter((a) => a.platform === row.platform);
    return list.find((a) => a.loginState === 'logged_in') || list[0] || null;
  }

  app.post('/api/batches/:id/verify-uploads', wrap(async (req, res) => {
    const batch = batches.get(req.params.id);
    if (!batch) throw httpError('批次不存在或已被删除', 404, 'BATCH_NOT_FOUND');
    if (!mediaCrawler || !collectEngine) throw httpError('MediaCrawler 模块不可用', 503, 'MC_NOT_READY');
    const st = mediaCrawler.status();
    if (!st.available) throw httpError('MediaCrawler 未就绪：' + (st.missing || []).join('、'), 503, 'MC_NOT_READY');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const limit = Math.max(5, Math.min(50, Number(body.limit) || 20));
    const wanted = Array.isArray(body.platforms) && body.platforms.length
      ? new Set(body.platforms.map(String))
      : null;
    const byAccount = new Map();
    const results = [];
    for (const row of batch.platforms) {
      if (wanted && !wanted.has(row.platform)) continue;
      const platformDef = getPlatform(row.platform);
      const base = { platform: row.platform, platformName: platformDef ? platformDef.name : row.platform };
      if (!mediaCrawler.isSupported(row.platform)) {
        results.push(Object.assign(base, { status: 'unsupported', reason: 'MediaCrawler 不支持该平台' }));
        continue;
      }
      const acc = accountForBatchRow(row);
      if (!acc) {
        results.push(Object.assign(base, { status: 'no-account', reason: '没有可用于该平台的账号' }));
        continue;
      }
      if (!byAccount.has(acc.id)) {
        byAccount.set(acc.id, await mediaCrawler.probeUploads(acc, { limit, timeoutMs: 180000 }));
      }
      const probe = byAccount.get(acc.id);
      if (!probe.ok) {
        results.push(Object.assign(base, {
          status: probe.needLogin ? 'need-login' : 'failed',
          accountId: acc.id,
          accountName: acc.nickname || acc.id,
          reason: probe.reason || 'MediaCrawler 抓取失败',
        }));
        continue;
      }
      const expectedTitle = (row.copy && row.copy.title) || (batch.baseCopy && batch.baseCopy.title) || '';
      let best = null;
      for (const item of probe.items || []) {
        const score = titleScore(expectedTitle, item.title);
        if (!best || score > best.score) best = { score, item };
      }
      const matched = !!(best && best.score >= 0.5);
      results.push(Object.assign(base, {
        status: matched ? 'uploaded' : 'not-found',
        accountId: acc.id,
        accountName: acc.nickname || acc.id,
        expectedTitle,
        similarity: best ? Number(best.score.toFixed(3)) : 0,
        item: matched ? best.item : (best ? best.item : null),
        reason: matched ? '' : '最近作品里没有标题匹配的视频',
      }));
    }
    res.json({
      ok: true,
      engine: 'mediacrawler',
      checkedAt: new Date().toISOString(),
      results,
      summary: {
        total: results.length,
        uploaded: results.filter((r) => r.status === 'uploaded').length,
        notFound: results.filter((r) => r.status === 'not-found').length,
        skipped: results.filter((r) => ['unsupported', 'no-account'].includes(r.status)).length,
        failed: results.filter((r) => ['failed', 'need-login'].includes(r.status)).length,
      },
    });
  }));

  app.post('/api/batches/:id/check', wrap(async (req, res) => {
    const batch = batches.get(req.params.id);
    if (!batch) throw httpError('批次不存在或已被删除', 404, 'BATCH_NOT_FOUND');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const text = String(body.text || '').trim() || batch.platforms
      .filter((row) => row.publishedUrl)
      .map((row) => (getPlatform(row.platform) ? getPlatform(row.platform).name : row.platform) + ' ' + row.publishedUrl)
      .join('\n');
    if (!text) throw httpError('没有可校验的链接：请粘贴链接，或先在平台行里填发布链接', 400, 'NO_LINKS');
    const checker = linkChecker();
    const prepared = await prepareMediaCrawlerMeta(text, batch);
    const report = await checker.checkLinks({
      text,
      batch: contextOf(batch),
      allowNetwork: bool(body.allowNetwork, true),
      allowPrivateHosts: bool(body.allowPrivateHosts, false),
      timeoutMs: num(body.timeoutMs) || 15000,
      maxPages: num(body.maxPages) || 20,
      outDir: path.join(dataDir, 'link-check'),
      ...(prepared ? { fetchMeta: mediaCrawlerFetchMeta(prepared, checker) } : {}),
    });
    const updated = applyReport(batch.id, report);
    res.json({ ok: true, engine: prepared ? 'mediacrawler' : 'native', report, batch: updated });
  }));

  app.post('/api/batch-link-check', wrap(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const text = String(body.text || '').trim();
    if (!text) throw httpError('请把要校验的链接粘贴进来', 400, 'NO_TEXT');
    const checker = linkChecker();
    const prepared = await prepareMediaCrawlerMeta(text, null);
    const report = await checker.checkLinks({
      text,
      batch: null,
      allowNetwork: bool(body.allowNetwork, true),
      allowPrivateHosts: bool(body.allowPrivateHosts, false),
      timeoutMs: num(body.timeoutMs) || 15000,
      maxPages: num(body.maxPages) || 20,
      outDir: path.join(dataDir, 'link-check'),
      ...(prepared ? { fetchMeta: mediaCrawlerFetchMeta(prepared, checker) } : {}),
    });
    res.json({ ok: true, engine: prepared ? 'mediacrawler' : 'native', report });
  }));

  return { batches, dataDir };
}

module.exports = { installBatchRoutes };
