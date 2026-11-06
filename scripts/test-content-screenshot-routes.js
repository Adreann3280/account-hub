'use strict';
// Isolated HTTP + queue fixtures: no live store, browser profile or platform.
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installContentScreenshotRoutes } = require('../lib/content-screenshot-routes');
const { createCollectQueue } = require('../lib/collect-queue');

async function queueChecks() {
  const started = [], gates = [];
  const enqueue = createCollectQueue(async (a, o) => {
    started.push(o.taskKey || a.id);
    await new Promise(resolve => gates.push(resolve));
    return { ok: true, type: o.taskKey ? 'screenshot' : 'collection' };
  }, { platformGapMs: 1, cacheMs: 1000, queueTimeoutMs: 1000 });
  const acc = { id: 'acc', platform: 'fixture' };
  const collect = enqueue(acc);
  await new Promise(r => setImmediate(r));
  const opts = { taskKey: 'screenshot:row1', cache: false };
  const shot = enqueue(acc, opts), duplicate = enqueue(acc, opts);
  assert.equal(shot, duplicate, 'same work is deduplicated');
  assert.deepEqual(started, ['acc'], 'screenshot waits for same-platform collection');
  gates.shift()(); await collect;
  while (!gates.length) await new Promise(r => setTimeout(r, 2));
  gates.shift()(); assert.equal((await shot).type, 'screenshot');
  assert.equal((await enqueue(acc)).type, 'collection', 'capture cannot overwrite collection cache');
  const shotAgain = enqueue(acc, opts);
  while (!gates.length) await new Promise(r => setTimeout(r, 2));
  gates.shift()(); await shotAgain;
  assert.deepEqual(started, ['acc', 'screenshot:row1', 'screenshot:row1'], 'captures bypass recent collection cache');
}

(async () => {
  await queueChecks();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-shot-routes-'));
  const imageName = '11111111-1111-4111-8111-111111111111.png';
  const screenshot = { url: '/content-screenshots/' + imageName, capturedAt: new Date().toISOString(), kind: 'list-row' };
  fs.mkdirSync(path.join(root, 'content-screenshots'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(root, 'content-screenshots', imageName), png);
  fs.writeFileSync(path.join(root, 'secret.txt'), 'private');
  const rows = [{ id: 'r1', accountId: 'a', platform: 'fixture', source: 'live', title: 'First' },
    { id: 'r2', accountId: 'a', platform: 'fixture', source: 'live', title: 'Second' },
    { id: 'demo', accountId: 'a', platform: 'fixture', source: 'demo' }];
  const db = { contents: rows }, calls = [], exports = [];
  let fail = false, saves = 0;
  const store = { DATA_DIR: root, load: () => db, save: () => saves++,
    getAccount: id => id === 'a' ? { id: 'a', platform: 'fixture' } : null,
    listContents: () => rows.map(r => ({ ...r, accountName: 'Fixture' })) };
  const app = express(); app.use(express.json());
  installContentScreenshotRoutes(app, { store,
    enqueueCollect: async (acc, opts) => {
      calls.push(opts); screenshot.capturedAt = new Date().toISOString();
      return fail ? { ok: false, reason: '需要验证', riskLimited: true } : { ok: true, screenshot: { ...screenshot } };
    },
    createWorkbook: (rows, keys, options) => {
      exports.push({ rows, keys, options });
      return require('../lib/content-export').createContentWorkbook(rows, keys, options);
    },
  });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (url, body = {}) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/api/contents/missing/screenshot')).status, 404);
    assert.equal((await post('/api/contents/demo/screenshot')).status, 400);
    assert.match(rows.find(r => r.id === 'demo').screenshotError, /示例/);
    assert.equal(calls.length, 0);
    assert.equal((await (await post('/api/contents/r1/screenshot')).json()).ok, true);
    assert.equal(calls[0].cache, false); assert.equal(calls[0].screenshotContent.id, 'r1');
    assert.equal(db.contents[0].dataScreenshot.url, screenshot.url);
    fail = true;
    const failure = await (await post('/api/contents/r1/screenshot')).json();
    assert.equal(failure.ok, false); assert.equal(failure.riskLimited, true);
    assert.equal(db.contents[0].screenshotError, '需要验证'); assert.equal(saves, 3);
    assert.equal(db.contents[0].dataScreenshot.url, screenshot.url, 'previous image remains identifiable as history');
    let r = await post('/api/contents/export-xlsx', { ids: ['r2', 'r1'], fieldKeys: ['title'], screenshotResults: { r1: { ok: true }, r2: { ok: false, error: '未定位' } } });
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /spreadsheetml/);
    assert.equal(Buffer.from(await r.arrayBuffer()).readUInt32LE(0), 0x04034b50);
    assert.deepEqual(exports[0].rows.map(r => r.id), ['r2', 'r1']);
    assert.equal(exports[0].options.screenshotResults.r1.ok, false, 'persisted failure cannot be overridden by client');
    assert.equal(exports[0].options.screenshotResults.r1.error, '需要验证');
    assert.equal(exports[0].options.screenshotResults.r2.error, '未定位');
    fail = false;
    await post('/api/contents/r1/screenshot');
    r = await post('/api/contents/export-xlsx', { ids: ['r1'], fieldKeys: ['title'], screenshotResults: { r1: { ok: true } } });
    const actualXlsx = Buffer.from(await r.arrayBuffer());
    assert.ok(actualXlsx.includes(Buffer.from('xl/media/image1.png')), 'successful endpoint capture is actually embedded, including route timestamps');
    for (const ids of [[], ['r1', 'r1'], ['absent']]) {
      assert.equal((await post('/api/contents/export-xlsx', { ids, fieldKeys: ['title'] })).status, 400);
    }
    assert.equal((await post('/api/contents/export-xlsx', { ids: ['r1'], fieldKeys: ['unsafe'] })).status, 400);
    assert.deepEqual(Buffer.from(await (await fetch(base + screenshot.url)).arrayBuffer()), png);
    assert.equal((await fetch(base + '/content-screenshots/secret.txt')).status, 404);
    assert.equal((await fetch(base + '/content-screenshots/%2E%2E%2Fsecret.txt')).status, 404);
    console.log('PASS: screenshot/export endpoints, selection order, persisted row association, failure without stale image reuse, strict fields and asset isolation; shared queue serialization/deduplication/cache separation.');
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
