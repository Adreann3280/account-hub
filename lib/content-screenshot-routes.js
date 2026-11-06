'use strict';
const path = require('node:path');

// Kept separate from server startup so endpoint checks use disposable stores,
// with no scheduler, sync service, account credentials or platform requests.
function installContentScreenshotRoutes(app, { store, enqueueCollect, createWorkbook }) {
  const screenshotDir = path.join(store.DATA_DIR, 'content-screenshots');
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const allowedFields = new Set(['title', 'account', 'platform', 'publishedAt', 'views', 'likes',
    'comments', 'shares', 'favorites', 'url', 'linkStatus', 'source', 'collectedAt', 'extId']);

  app.get('/content-screenshots/:file', (req, res, next) => {
    // Serve only generated PNGs, never arbitrary files from the account data dir.
    if (!/^[a-f0-9-]{36}\.png$/i.test(req.params.file)) return res.sendStatus(404);
    res.set('Cache-Control', 'private, max-age=3600');
    res.sendFile(req.params.file, { root: screenshotDir, dotfiles: 'deny' }, err => {
      if (err && !res.headersSent) {
        if (err.statusCode === 404) res.sendStatus(404);
        else next(err);
      }
    });
  });

  app.post('/api/contents/:id/screenshot', wrap(async (req, res) => {
    const row = (store.load().contents || []).find(c => c.id === req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: '作品不存在' });
    const reject = error => {
      row.screenshotAttemptedAt = new Date().toISOString();
      row.screenshotError = error;
      store.save();
      return res.status(400).json({ ok: false, error, screenshotAttemptedAt: row.screenshotAttemptedAt });
    };
    const acc = store.getAccount(row.accountId);
    if (!acc || acc.deleted || acc.archived) return reject('作品所属账号不可用');
    if (row.platform !== acc.platform || row.source === 'demo') {
      return reject(row.source === 'demo' ? '示例作品无法截图，请选择真实采集的作品' : '作品与账号平台不一致，请刷新后重试');
    }
    const attemptedAt = new Date().toISOString();
    const result = await enqueueCollect(acc, {
      taskKey: 'content-screenshot:' + row.id, cache: false, screenshotContent: { ...row },
    });
    const current = (store.load().contents || []).find(c => c.id === row.id);
    if (!current) return res.status(404).json({ ok: false, error: '作品已被移除，截图未关联' });
    current.screenshotAttemptedAt = attemptedAt;
    if (result.ok && result.screenshot) {
      current.dataScreenshot = result.screenshot;
      current.screenshotError = '';
    } else {
      current.screenshotError = result.error || result.reason || '未能生成后台截图';
    }
    store.save();
    res.json(result.ok && result.screenshot
      ? { ok: true, screenshot: current.dataScreenshot, screenshotAttemptedAt: current.screenshotAttemptedAt }
      : { ...result, ok: false, error: current.screenshotError, screenshotAttemptedAt: current.screenshotAttemptedAt });
  }));

  app.post('/api/contents/export-xlsx', wrap(async (req, res) => {
    const { ids, fieldKeys, screenshotResults } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
      return res.status(400).json({ ok: false, error: '请选择 1 至 500 条不重复的作品' });
    }
    if (!Array.isArray(fieldKeys) || !fieldKeys.length || fieldKeys.some(key => !allowedFields.has(key))) {
      return res.status(400).json({ ok: false, error: '请选择有效的导出字段' });
    }
    const byId = new Map(store.listContents().map(row => [row.id, row]));
    if (ids.some(id => !byId.has(id))) return res.status(400).json({ ok: false, error: '部分作品不存在，请刷新后重新选择' });
    // The client supplies identities/status only; data and images always come
    // from the local store. Failed captures cannot reuse a previous image.
    const status = Object.create(null);
    for (const id of ids) {
      const row = byId.get(id), requested = screenshotResults && screenshotResults[id];
      status[id] = !requested || requested.ok !== true || row.screenshotError
        ? { ok: false, error: row.screenshotError || (requested && requested.error) || '本次未生成截图' }
        : { ok: true };
    }
    const workbook = createWorkbook || require('./content-export').createContentWorkbook;
    const buffer = workbook(ids.map(id => byId.get(id)), fieldKeys, { screenshotDir, screenshotResults: status });
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', 'attachment; filename="content-data-screenshots.xlsx"');
    res.send(buffer);
  }));
}

module.exports = { installContentScreenshotRoutes };
