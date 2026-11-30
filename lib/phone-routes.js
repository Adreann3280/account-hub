'use strict';

const fs = require('node:fs');

/** 复制到手机的上传文件只用一次：推完就删，不让大视频在 uploads 里留到下次自动清理。 */
function discardUploads(req) {
  for (const file of Object.values(req.files || {}).flat()) {
    if (!file || typeof file !== 'object') continue;
    for (const target of [file.path, file.imageResize && file.imageResize.originalPath]) {
      if (!target || typeof target !== 'string') continue;
      try { fs.unlinkSync(target); } catch (_) {}
    }
  }
}

function registerPhoneRoutes(app, hub, wrap, uploadFields) {
  const send = handler => wrap(async (req, res) => res.json({ ok: true, ...await handler(req) }));
  app.get('/api/phone/status', send(req => hub.status({ recover: req.query.recover === '1' })));
  app.post('/api/phone/settings', send(req => hub.configure(req.body || {})));
  app.post('/api/phone/inspect', send(req => hub.inspect(req.body?.serial)));
  app.post('/api/phone/bind', send(req => hub.bind(req.body?.serial, req.body?.accountId)));
  app.get('/api/phone/matches', send(req => hub.matches(String(req.query.serial || ''))));
  app.post('/api/phone/prepare', send(req => hub.prepare(req.body?.serial, req.body?.contentKey, req.body?.force === true)));
  // 把「一键分发」操作台当前内容直接复制到手机：multipart 携带文案与视频/图片。
  // 平台由用户选择，不要求手机先识别、绑定 AccountHub 账号。
  const parseCopy = typeof uploadFields === 'function' ? uploadFields : (req, res, next) => next();
  app.post('/api/phone/copy', parseCopy, wrap(async (req, res) => {
    try {
      res.json({ ok: true, ...await hub.copyFromWorkbench(req.body?.serial, req.body || {}, req.files || {}) });
    } finally {
      discardUploads(req);
    }
  }));
  app.post('/api/phone/confirm', send(req => hub.confirm(req.body?.preparationId)));
  app.post('/api/phone/mirror', send(req => hub.mirror(req.body?.serial)));
  app.post('/api/phone/mirror/stop', send(req => hub.mirror(req.body?.serial, true)));
  app.post('/api/phone/open-app', send(req => hub.openApp(req.body?.serial, req.body?.platform)));
}

module.exports = { registerPhoneRoutes };
