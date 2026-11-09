'use strict';

function registerPhoneRoutes(app, hub, wrap) {
  const send = handler => wrap(async (req, res) => res.json({ ok: true, ...await handler(req) }));
  app.get('/api/phone/status', send(() => hub.status()));
  app.post('/api/phone/settings', send(req => hub.configure(req.body || {})));
  app.post('/api/phone/inspect', send(req => hub.inspect(req.body?.serial)));
  app.post('/api/phone/bind', send(req => hub.bind(req.body?.serial, req.body?.accountId)));
  app.get('/api/phone/matches', send(req => hub.matches(String(req.query.serial || ''))));
  app.post('/api/phone/prepare', send(req => hub.prepare(req.body?.serial, req.body?.contentKey, req.body?.force === true)));
  app.post('/api/phone/confirm', send(req => hub.confirm(req.body?.preparationId)));
  app.post('/api/phone/mirror', send(req => hub.mirror(req.body?.serial)));
  app.post('/api/phone/mirror/stop', send(req => hub.mirror(req.body?.serial, true)));
  app.post('/api/phone/open-app', send(req => hub.openApp(req.body?.serial, req.body?.platform)));
}

module.exports = { registerPhoneRoutes };
