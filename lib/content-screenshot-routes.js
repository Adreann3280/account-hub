'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MANAGED_IMAGE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/i;
const SCREENSHOT_FIELDS = ['dataScreenshot', 'screenshotError', 'screenshotAttemptedAt'];

// Only direct, generated PNGs are disposable. Never recurse into data/profiles
// or follow a directory junction to an unrelated location.
function screenshotDirectory(store) {
  const directory = path.resolve(store.DATA_DIR, 'content-screenshots');
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('截图缓存目录必须是普通目录');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return directory;
}

function removeScreenshot(directory, screenshot) {
  const filename = String(screenshot?.url || '').replace(/^\/content-screenshots\//, '');
  if (!MANAGED_IMAGE.test(filename)) return;
  try {
    const file = path.join(directory, filename), stat = fs.lstatSync(file);
    if (stat.isFile() && !stat.isSymbolicLink()) fs.unlinkSync(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function resetContentScreenshots(store) {
  const directory = screenshotDirectory(store);
  let files = 0, rows = 0;
  if (fs.existsSync(directory)) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !MANAGED_IMAGE.test(entry.name)) continue;
      removeScreenshot(directory, { url: '/content-screenshots/' + entry.name });
      files++;
    }
  }
  for (const row of store.load().contents || []) {
    if (!SCREENSHOT_FIELDS.some(key => Object.hasOwn(row, key))) continue;
    for (const key of SCREENSHOT_FIELDS) delete row[key];
    rows++;
  }
  if (rows) { store.save(); store.flush?.(); }
  return { files, rows };
}

// Kept separate from startup so HTTP checks need no live accounts or services.
function installContentScreenshotRoutes(app, { store, enqueueCollect, createWorkbook }) {
  const screenshotDir = path.resolve(store.DATA_DIR, 'content-screenshots');
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const allowedFields = new Set(['title', 'account', 'platform', 'publishedAt', 'views', 'likes',
    'comments', 'shares', 'favorites', 'url', 'linkStatus', 'source', 'collectedAt', 'extId']);

  app.get('/content-screenshots/:file', (req, res, next) => {
    if (!MANAGED_IMAGE.test(req.params.file)) return res.sendStatus(404);
    // Staged captures are unavailable until the workbook has been generated.
    if (!(store.load().contents || []).some(row => row.dataScreenshot?.url === '/content-screenshots/' + req.params.file)) return res.sendStatus(404);
    screenshotDirectory(store);
    res.set('Cache-Control', 'no-store');
    res.sendFile(req.params.file, { root: screenshotDir, dotfiles: 'deny' }, err => {
      if (err && !res.headersSent) {
        if (err.statusCode === 404) res.sendStatus(404);
        else next(err);
      }
    });
  });

  app.post('/api/contents/:id/screenshot', (req, res) => {
    res.status(410).json({ ok: false, error: '请勾选作品并导出含截图的 Excel，截图仅在导出时生成' });
  });

  app.post('/api/contents/export-xlsx', wrap(async (req, res) => {
    const { ids, fieldKeys } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
      return res.status(400).json({ ok: false, error: '请选择 1 至 500 条不重复的作品' });
    }
    if (!Array.isArray(fieldKeys) || !fieldKeys.length || fieldKeys.some(key => !allowedFields.has(key))) {
      return res.status(400).json({ ok: false, error: '请选择有效的导出字段' });
    }
    const byId = new Map(store.listContents().map(row => [row.id, row]));
    if (ids.some(id => !byId.has(id))) return res.status(400).json({ ok: false, error: '部分作品不存在，请刷新后重新选择' });
    screenshotDirectory(store);
    const controller = new AbortController();
    const disconnect = () => { if (!res.writableFinished) controller.abort(new Error('导出已取消')); };
    res.on('close', disconnect);
    const exportId = crypto.randomUUID(), rows = [], staged = [], previous = [];
    const status = Object.create(null);
    let committed = false, success = 0;
    try {
      for (const id of ids) {
        controller.signal.throwIfAborted();
        const row = { ...byId.get(id) }, account = store.getAccount(row.accountId);
        for (const key of SCREENSHOT_FIELDS) delete row[key];
        row.screenshotAttemptedAt = new Date().toISOString();
        let result;
        if (row.source === 'demo') result = { ok: false, error: '示例作品无法截图，请选择真实采集的作品' };
        else if (row.source === 'distribution' && !row.extId) result = { ok: false, error: '作品发布并核验平台作品 ID 后可截图' };
        else if (!account || account.deleted || account.archived) result = { ok: false, error: '作品所属账号不可用' };
        else if (row.platform !== account.platform) result = { ok: false, error: '作品与账号平台不一致，请刷新后重试' };
        else {
          try {
            result = await enqueueCollect(account, { taskKey: 'content-screenshot:' + exportId + ':' + id,
              cache: false, screenshotContent: { ...row }, signal: controller.signal });
          } catch (error) { result = { ok: false, error: error.message }; }
        }
        if (result?.screenshot) staged.push(result.screenshot);
        controller.signal.throwIfAborted();
        if (result?.ok && result.screenshot) {
          row.dataScreenshot = result.screenshot;
          row.screenshotError = '';
          status[id] = { ok: true };
          success++;
        } else {
          row.screenshotError = result?.error || result?.reason || '未能生成后台截图';
          status[id] = { ok: false, error: row.screenshotError };
        }
        rows.push(row);
      }
      controller.signal.throwIfAborted();
      const workbook = createWorkbook || require('./content-export').createContentWorkbook;
      const buffer = workbook(rows, fieldKeys, { screenshotDir, screenshotResults: status });
      const currentById = new Map((store.load().contents || []).map(row => [row.id, row]));
      if (ids.some(id => !currentById.has(id))) throw new Error('导出期间部分作品已被移除，请刷新后重试');
      if (ids.some(id => ['accountId', 'platform', 'extId'].some(key => currentById.get(id)[key] !== byId.get(id)[key]))) {
        throw new Error('导出期间作品归属已变化，请刷新后重新勾选');
      }
      // Commit status/images only after the workbook exists; failures roll back.
      for (const row of rows) {
        const current = currentById.get(row.id);
        previous.push({ current, snapshot: Object.fromEntries(SCREENSHOT_FIELDS.filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]])) });
        for (const key of SCREENSHOT_FIELDS) delete current[key];
        for (const key of SCREENSHOT_FIELDS) if (Object.hasOwn(row, key)) current[key] = row[key];
      }
      store.save();
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', 'attachment; filename="content-data-screenshots.xlsx"');
      res.set('X-Content-Screenshot-Success', String(success));
      res.set('X-Content-Screenshot-Failed', String(ids.length - success));
      res.send(buffer);
      committed = true;
    } finally {
      res.off('close', disconnect);
      if (!committed) {
        for (const { current, snapshot } of previous) {
          for (const key of SCREENSHOT_FIELDS) delete current[key];
          Object.assign(current, snapshot);
        }
        for (const screenshot of staged) removeScreenshot(screenshotDir, screenshot);
      }
    }
  }));
}

module.exports = { installContentScreenshotRoutes, resetContentScreenshots };
