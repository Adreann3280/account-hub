'use strict';

// Exercise the real collect handler with disposable HTTP state and a stub queue.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

(async () => {
  const app = express();
  app.use(express.json());
  const calls = [];
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = source.indexOf("app.post('/api/accounts/:id/collect'");
  const end = source.indexOf("app.post('/api/accounts/:id/fetch-search'", start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(source.slice(start, end), {
    app,
    wrap: fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next),
    store: { getAccount: id => id === 'fixture' ? { id, platform: 'fixture' } : null },
    enqueueCollect: async (account, options) => { calls.push({ ...options }); return { ok: true }; },
  });
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  try {
    const post = body => fetch('http://127.0.0.1:' + server.address().port + '/api/accounts/fixture/collect', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await post({})).status, 200);
    assert.equal(calls[0].refreshScope, 'recent');
    assert.equal((await post({ cache: false, refreshScope: 'all', headless: false })).status, 200);
    assert.deepEqual(calls[1], { headless: false, refreshScope: 'all', cache: false });
    assert.equal((await post({ refreshScope: 'recent' })).status, 200);
    for (const refreshScope of ['ALL', true, null, 'invalid']) {
      assert.equal((await post({ refreshScope })).status, 400);
    }
    assert.equal(calls.length, 3, 'invalid scope must never start a collection');
    console.log('PASS refresh scope HTTP: seven-day default, explicit full refresh, option forwarding, invalid scope rejected');
  } finally { await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
