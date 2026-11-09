'use strict';
// Isolated HTTP + queue fixtures: no live store, browser profile or platform.
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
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

// Inspect the real workbook response, rather than accepting only a ZIP signature.
function unzip(bytes) {
  const entries = new Map();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18);
    const nameSize = bytes.readUInt16LE(offset + 26), extraSize = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString('utf8', offset + 30, offset + 30 + nameSize);
    const start = offset + 30 + nameSize + extraSize;
    entries.set(name, zlib.inflateRawSync(bytes.subarray(start, start + size)));
    offset = start + size;
  }
  return entries;
}

(async () => {
  await queueChecks();
  const tempRoot = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tempRoot, 'ah-shot-routes-'));
  const imageName = '11111111-1111-4111-8111-111111111111.png';
  const screenshot = { url: '/content-screenshots/' + imageName, capturedAt: '2026-01-01T00:00:00Z', kind: 'list-row' };
  const screenshotDir = path.join(root, 'content-screenshots');
  fs.mkdirSync(screenshotDir);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(screenshotDir, imageName), png);
  fs.writeFileSync(path.join(root, 'secret.txt'), 'private');
  const rows = [{ id: 'r1', accountId: 'a', platform: 'fixture', source: 'live', title: 'First', dataScreenshot: { ...screenshot } },
    { id: 'r2', accountId: 'a', platform: 'fixture', source: 'live', title: 'Second' },
    { id: 'untouched', accountId: 'a', platform: 'fixture', source: 'live', title: 'Unselected' },
    { id: 'demo', accountId: 'a', platform: 'fixture', source: 'demo' },
    { id: 'unverified', accountId: 'a', platform: 'fixture', source: 'distribution' },
    { id: 'missing-account', accountId: 'absent', platform: 'fixture', source: 'live' },
    { id: 'wrong-platform', accountId: 'a', platform: 'other', source: 'live' }];
  const db = { contents: rows }, calls = [], exports = [];
  let failures = new Map(), saves = 0, workbookFailure = false, captureHook;
  let pendingSnapshot;
  const store = { DATA_DIR: root, load: () => db, save: () => saves++,
    getAccount: id => id === 'a' ? { id: 'a', platform: 'fixture' } : null,
    listContents: () => rows.map(r => ({ ...r, accountName: 'Fixture' })) };
  const app = express(); app.use(express.json());
  installContentScreenshotRoutes(app, { store,
    enqueueCollect: async (acc, opts) => {
      calls.push(opts);
      assert.equal(opts.cache, false);
      assert.ok(opts.taskKey && opts.taskKey.includes(opts.screenshotContent.id), 'queue key identifies the selected work');
      assert.ok(opts.signal instanceof AbortSignal, 'disconnect cancellation reaches capture queue');
      if (captureHook) await captureHook(opts);
      if (failures.has(opts.screenshotContent.id)) return { ok: false, reason: failures.get(opts.screenshotContent.id), riskLimited: true };
      if (opts.signal.aborted) return { ok: false, cancelled: true, error: '取消导出' };
      const name = crypto.randomUUID() + '.png';
      fs.writeFileSync(path.join(screenshotDir, name), png);
      return { ok: true, screenshot: { ...screenshot, url: '/content-screenshots/' + name, capturedAt: new Date().toISOString() } };
    },
    createWorkbook: (rows, keys, options) => {
      exports.push({ rows, keys, options });
      if (pendingSnapshot) assert.deepEqual(db.contents, pendingSnapshot, 'screenshot metadata is not committed before workbook construction succeeds');
      if (workbookFailure) throw new Error('fixture workbook failure');
      return require('../lib/content-export').createContentWorkbook(rows, keys, options);
    },
  });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (url, body = {}) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const requestExport = (ids, fieldKeys = ['title'], extra = {}) => post('/api/contents/export-xlsx', { ids, fieldKeys, ...extra });
  try {
    // Listing and the removed standalone endpoint cannot create images or metadata.
    for (const id of ['r1', 'demo', 'missing']) {
      assert.equal((await post('/api/contents/' + id + '/screenshot')).status, 410);
    }
    assert.equal(calls.length, 0);
    assert.equal(saves, 0);
    for (const ids of [[], ['r1', 'r1'], ['absent'], Array(501).fill('r1'), [null], 'r1']) {
      assert.equal((await requestExport(ids)).status, 400);
    }
    for (const keys of [[], ['unsafe'], 'title', null]) assert.equal((await requestExport(['r1'], keys)).status, 400);
    assert.equal(calls.length, 0, 'invalid export is rejected before opening any account');
    assert.equal(saves, 0);
    assert.deepEqual(fs.readdirSync(screenshotDir), [imageName]);

    pendingSnapshot = structuredClone(db.contents);
    let r = await requestExport(['r2', 'r1'], ['title'], { screenshotResults: { r1: { ok: false, error: 'forged' } } });
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /spreadsheetml/);
    assert.equal(r.headers.get('X-Content-Screenshot-Success'), '2');
    assert.equal(r.headers.get('X-Content-Screenshot-Failed'), '0');
    let actualXlsx = unzip(Buffer.from(await r.arrayBuffer()));
    assert.deepEqual(calls.map(c => c.screenshotContent.id), ['r2', 'r1'], 'only selected IDs are captured in the requested order');
    assert.deepEqual(exports[0].rows.map(r => r.id), ['r2', 'r1']);
    assert.deepEqual(actualXlsx.get('xl/media/image1.png'), png);
    assert.deepEqual(actualXlsx.get('xl/media/image2.png'), png);
    assert.ok(!actualXlsx.get('xl/worksheets/sheet1.xml').toString().includes('Unselected'));
    assert.notEqual(db.contents[0].dataScreenshot.url, screenshot.url, 'export captures fresh evidence instead of reusing a previous screenshot');
    assert.equal(db.contents[2].dataScreenshot, undefined);
    assert.ok(saves > 0, 'successful workbook commits screenshot metadata');

    const firstKey = calls[1].taskKey;
    failures = new Map([['r1', '需要验证']]);
    pendingSnapshot = structuredClone(db.contents);
    r = await requestExport(['r1', 'r2']);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('X-Content-Screenshot-Success'), '1');
    assert.equal(r.headers.get('X-Content-Screenshot-Failed'), '1');
    actualXlsx = unzip(Buffer.from(await r.arrayBuffer()));
    assert.notEqual(calls[2].taskKey, firstKey, 'another export cannot share a previous capture task');
    assert.equal(actualXlsx.has('xl/media/image1.png'), true);
    assert.equal(actualXlsx.has('xl/media/image2.png'), false, 'failed work cannot embed a previous successful image');
    assert.match(actualXlsx.get('xl/worksheets/sheet1.xml').toString(), /需要验证/);
    assert.match(actualXlsx.get('xl/drawings/drawing1.xml').toString(), /<xdr:row>2<\/xdr:row>/, 'success remains anchored to its own work row');
    assert.equal(db.contents[0].screenshotError, '需要验证');

    // Invalid account/work relationships appear as failures without opening a browser.
    const beforeRejected = calls.length;
    pendingSnapshot = structuredClone(db.contents);
    r = await requestExport(['demo', 'unverified', 'missing-account', 'wrong-platform']);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('X-Content-Screenshot-Success'), '0');
    assert.equal(r.headers.get('X-Content-Screenshot-Failed'), '4');
    assert.equal(calls.length, beforeRejected);
    actualXlsx = unzip(Buffer.from(await r.arrayBuffer()));
    assert.equal(actualXlsx.has('xl/media/image1.png'), false);

    // A failed workbook must not leave screenshots or saved metadata from this attempt.
    failures.clear(); workbookFailure = true;
    const beforeFailure = structuredClone(db.contents), filesBeforeFailure = fs.readdirSync(screenshotDir).sort(), savesBeforeFailure = saves;
    pendingSnapshot = beforeFailure;
    r = await requestExport(['r1', 'r2']);
    assert.equal(r.status, 500);
    await r.arrayBuffer();
    assert.deepEqual(db.contents, beforeFailure);
    assert.equal(saves, savesBeforeFailure);
    assert.deepEqual(fs.readdirSync(screenshotDir).sort(), filesBeforeFailure, 'failed workbook removes exactly the new temporary images');
    workbookFailure = false; pendingSnapshot = undefined;

    const currentImage = db.contents[1].dataScreenshot.url;
    assert.deepEqual(Buffer.from(await (await fetch(base + currentImage)).arrayBuffer()), png);
    assert.equal((await fetch(base + '/content-screenshots/secret.txt')).status, 404);
    assert.equal((await fetch(base + '/content-screenshots/%2E%2E%2Fsecret.txt')).status, 404);

    // Closing a response during capture propagates cancellation and prevents persistence.
    let markStarted, finishCapture;
    const started = new Promise(resolve => { markStarted = resolve; });
    const finished = new Promise(resolve => { finishCapture = resolve; });
    const beforeCancel = structuredClone(db.contents), filesBeforeCancel = fs.readdirSync(screenshotDir).sort(), savesBeforeCancel = saves;
    captureHook = async opts => {
      markStarted(opts);
      await new Promise(resolve => {
        if (opts.signal.aborted) resolve();
        else opts.signal.addEventListener('abort', resolve, { once: true });
      });
      finishCapture();
    };
    const http = require('node:http');
    const request = http.request(base + '/api/contents/export-xlsx', { method: 'POST', headers: { 'content-type': 'application/json' } });
    request.on('error', () => {});
    request.end(JSON.stringify({ ids: ['r1', 'r2'], fieldKeys: ['title'] }));
    const captured = await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('disconnect fixture did not start')), 2000))]);
    request.destroy();
    await Promise.race([finished, new Promise((_, reject) => setTimeout(() => reject(new Error('disconnect did not abort capture')), 2000))]);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(captured.signal.aborted, true);
    assert.deepEqual(db.contents, beforeCancel);
    assert.equal(saves, savesBeforeCancel);
    assert.deepEqual(fs.readdirSync(screenshotDir).sort(), filesBeforeCancel);
    assert.equal(calls.at(-1).screenshotContent.id, 'r1', 'cancelled export does not start the remaining selected work');
    console.log('PASS: export-only captures, selected IDs/order, actual row-specific embedded PNGs, fresh/partial failure reports, no account calls for invalid input, no persistence before workbook success, rollback and disconnect cancellation, asset isolation and queue behavior. No live accounts accessed.');
  } finally {
    await new Promise(resolve => server.close(resolve));
    const cleanup = fs.realpathSync(root);
    assert.equal(path.dirname(cleanup), tempRoot);
    assert.ok(path.basename(cleanup).startsWith('ah-shot-routes-'));
    fs.rmSync(cleanup, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
