'use strict';
// Local filesystem/EventEmitter fixtures only. No server, credentials or accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createUploadLifecycle } = require('../lib/upload-lifecycle');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-upload-lifecycle-'));
const uploadDir = path.join(temp, 'uploads');
fs.mkdirSync(uploadDir);
const protectedPaths = new Set();
const lifecycle = createUploadLifecycle({ uploadDir, isReferenced: filename => protectedPaths.has(filename) });
const makeRequest = (preview = false) => {
  const req = new EventEmitter(), res = new EventEmitter();
  req.files = {};
  lifecycle.begin(req, res);
  if (preview) lifecycle.cleanupPreview(req);
  return { req, res };
};
const upload = (req, name, field = 'video') => {
  const filename = path.join(uploadDir, name);
  assert.equal(lifecycle.track(req, filename), true);
  fs.writeFileSync(filename, 'test upload ' + name);
  (req.files[field] ||= []).push({ path: filename });
  return filename;
};

try {
  // Response consumes the files until finish; general inbox/run requests retain them.
  let { req, res } = makeRequest();
  const retained = upload(req, 'retained.mp4');
  lifecycle.capture(req); lifecycle.complete(req);
  assert.equal(lifecycle.isBusy(), true);
  assert.equal(lifecycle.activePaths().has(retained), true);
  res.emit('finish');
  assert.equal(lifecycle.isBusy(), false); assert.equal(fs.existsSync(retained), true);

  // Preview removes raw video and both image variants only after finish.
  ({ req, res } = makeRequest(true));
  const video = upload(req, 'preview.mp4');
  const original = upload(req, 'cover-original.png', 'cover');
  lifecycle.capture(req);
  const resized = path.join(uploadDir, 'resized-11111111-1111-4111-8111-111111111111.jpg');
  fs.writeFileSync(resized, 'normalized cover');
  req.files.cover = [{ path: resized, imageResize: { originalPath: original } }];
  lifecycle.complete(req);
  assert.equal(lifecycle.activePaths().has(resized), true);
  assert.equal(fs.existsSync(video), true); assert.equal(fs.existsSync(resized), true);
  res.emit('finish'); res.emit('close');
  for (const filename of [video, original, resized]) assert.equal(fs.existsSync(filename), false);
  assert.equal(lifecycle.isBusy(), false);

  // Client disconnect during normalization cannot release the GC guard early.
  ({ req, res } = makeRequest(true));
  const abortedOriginal = upload(req, 'aborted-original.png', 'images');
  lifecycle.capture(req); res.emit('close');
  assert.equal(lifecycle.isBusy(), true); assert.equal(fs.existsSync(abortedOriginal), true);
  const abortedResized = path.join(uploadDir, 'resized-22222222-2222-4222-8222-222222222222.png');
  fs.writeFileSync(abortedResized, 'late normalization');
  req.files.images = [{ path: abortedResized, imageResize: { originalPath: abortedOriginal } }];
  lifecycle.complete(req);
  assert.equal(fs.existsSync(abortedOriginal), false); assert.equal(fs.existsSync(abortedResized), false);
  assert.equal(lifecycle.isBusy(), false);

  // parse failure can finish before multer completion; partial generated file is cleaned later.
  ({ req, res } = makeRequest(true));
  const partial = path.join(uploadDir, 'partial.mp4');
  assert.equal(lifecycle.track(req, partial), true);
  req.emit('aborted'); assert.equal(lifecycle.isBusy(), true);
  fs.writeFileSync(partial, 'partial upload');
  lifecycle.complete(req);
  assert.equal(fs.existsSync(partial), false); assert.equal(lifecycle.isBusy(), false);

  // Merely asking GC for active paths cannot freeze a partially written file's identity.
  ({ req, res } = makeRequest(true));
  const writing = path.join(uploadDir, 'still-writing.mp4');
  assert.equal(lifecycle.track(req, writing), true);
  fs.writeFileSync(writing, 'first chunk');
  assert.equal(lifecycle.activePaths().has(writing), true);
  fs.appendFileSync(writing, 'last chunk');
  lifecycle.complete(req); res.emit('finish');
  assert.equal(fs.existsSync(writing), false);

  // Existing media, other requests, and paths beyond the uploads root are never adopted.
  ({ req, res } = makeRequest(true));
  assert.equal(lifecycle.track(req, retained), false);
  const outside = path.join(temp, 'outside.mp4'); fs.writeFileSync(outside, 'outside');
  assert.equal(lifecycle.track(req, outside), false);
  fs.mkdirSync(path.join(uploadDir, 'job-fixture'));
  const nested = path.join(uploadDir, 'job-fixture', 'screenshot.png'); fs.writeFileSync(nested, 'job');
  assert.equal(lifecycle.track(req, nested), false);
  req.files = { video: [{ path: retained }], cover: [{ path: outside }], images: [{ path: nested }] };
  lifecycle.complete(req); res.emit('finish');
  for (const filename of [retained, outside, nested]) assert.equal(fs.existsSync(filename), true);

  // Format normalization renames a tracked upload; ownership follows the new path
  // so preview dispose still deletes it (and the old path is not left behind).
  ({ req, res } = makeRequest(true));
  const wrongName = upload(req, 'format-wrong.png', 'images');
  assert.equal(lifecycle.adoptRename(req, wrongName, path.join(temp, 'outside.jpg')), false,
    'rename target outside the uploads root must not be adopted');
  const realName = path.join(uploadDir, path.basename(wrongName, '.png') + '.jpg');
  fs.renameSync(wrongName, realName);
  assert.equal(lifecycle.adoptRename(req, wrongName, realName), true);
  assert.equal(lifecycle.activePaths().has(realName), true);
  assert.equal(lifecycle.activePaths().has(wrongName), false);
  req.files.images = [{ path: realName }];
  lifecycle.capture(req); lifecycle.complete(req);
  assert.equal(fs.existsSync(realName), true);
  res.emit('finish');
  assert.equal(fs.existsSync(realName), false, 'renamed upload must be deleted on preview cleanup');
  assert.equal(fs.existsSync(wrongName), false, 'old path must not be resurrected');
  assert.equal(lifecycle.adoptRename(req, realName, realName), false, 'released requests cannot adopt renames');
  assert.equal(lifecycle.isBusy(), false);

  // 正文图统一化不是改名而是重编码：新文件 inode/大小都不同，所有权移交给它以后
  // 预览清理必须还能认出并删除它（曾经因为沿用旧快照而被当成"已变化"跳过，泄漏文件）。
  ({ req, res } = makeRequest(true));
  const reencodedFrom = upload(req, 'reencode-source.png', 'images');
  lifecycle.capture(req);
  const reencodedTo = path.join(uploadDir, 'article-33333333-3333-4333-8333-333333333333.jpg');
  fs.writeFileSync(reencodedTo, 'normalized body image with different bytes');
  fs.unlinkSync(reencodedFrom);
  assert.equal(lifecycle.adoptRename(req, reencodedFrom, reencodedTo), true);
  req.files.images = [{ path: reencodedTo }];
  lifecycle.complete(req);
  res.emit('finish');
  assert.equal(fs.existsSync(reencodedTo), false, 're-encoded body image must be cleaned on preview');

  // A file which became referenced after upload survives explicit preview cleanup.
  ({ req, res } = makeRequest(true));
  const protectedFile = upload(req, 'now-referenced.mp4');
  lifecycle.complete(req); protectedPaths.add(protectedFile); res.emit('finish');
  assert.equal(fs.existsSync(protectedFile), true);

  // A same-path replacement or modified upload does not belong to the old request.
  ({ req, res } = makeRequest(true));
  const changed = upload(req, 'changed.mp4');
  lifecycle.complete(req); fs.appendFileSync(changed, 'changed after completion'); res.emit('finish');
  assert.equal(fs.existsSync(changed), true);

  // A link cannot turn a newly allocated request path into a deletion outside uploads.
  ({ req, res } = makeRequest(true));
  const linked = path.join(uploadDir, 'linked.mp4');
  assert.equal(lifecycle.track(req, linked), true);
  fs.linkSync(outside, linked); lifecycle.complete(req); res.emit('finish');
  assert.equal(fs.existsSync(outside), true); assert.equal(fs.existsSync(linked), true);
  assert.equal(lifecycle.isBusy(), false);
  assert.equal(lifecycle.activePaths().size, 0);
  console.log('PASS upload lifecycle: in-flight GC protection, response/normalization ordering, preview cleanup, resized originals, aborted/partial uploads, retained requests, reference recheck, path boundaries, modified files, hardlink refusal and format-rename adoption. No live data accessed.');
} finally {
  // Only this mkdtemp-created tree is removed; never the live project data.
  const resolved = path.resolve(temp), parent = path.resolve(os.tmpdir());
  assert.equal(path.dirname(resolved).toLowerCase(), parent.toLowerCase());
  assert.match(path.basename(resolved), /^ah-upload-lifecycle-/);
  fs.rmSync(resolved, { recursive: true, force: true });
}

// Real Multer + HTTP disconnect: the installed parser must call its callback
// after a partial request is aborted, allowing complete() to release GC.
async function realMultipartAbort() {
  const express = require('express');
  const multer = require('multer');
  const http = require('node:http');
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-upload-abort-'));
  const fixtureLifecycle = createUploadLifecycle({ uploadDir: fixtureRoot });
  let callbacks = 0, resolveAllocated;
  const allocated = new Promise(resolve => { resolveAllocated = resolve; });
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, fixtureRoot),
    filename: (req, file, cb) => {
      const name = 'partial-http.mp4';
      assert.equal(fixtureLifecycle.track(req, path.join(fixtureRoot, name)), true);
      resolveAllocated(); cb(null, name);
    },
  });
  const parse = multer({ storage }).fields([{ name: 'video', maxCount: 1 }]);
  const app = express();
  app.post('/preview', (req, res) => {
    fixtureLifecycle.begin(req, res); fixtureLifecycle.cleanupPreview(req);
    parse(req, res, error => {
      callbacks++;
      fixtureLifecycle.capture(req); fixtureLifecycle.complete(req);
      if (!res.destroyed) res.status(error ? 400 : 200).end();
    });
  });
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  let client;
  try {
    const boundary = '----AccountHubPartialUpload';
    client = http.request({ hostname: '127.0.0.1', port: server.address().port, path: '/preview', method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': 1024 * 1024 } });
    client.on('error', () => {});
    client.write('--' + boundary + '\r\nContent-Disposition: form-data; name="video"; filename="partial.mp4"\r\nContent-Type: video/mp4\r\n\r\n');
    client.write(Buffer.alloc(16 * 1024, 7));
    let allocationTimer;
    try {
      await Promise.race([allocated, new Promise((resolve, reject) => { allocationTimer = setTimeout(() => reject(new Error('Multer did not receive the fixture upload')), 3000); })]);
    } finally { clearTimeout(allocationTimer); }
    assert.equal(fixtureLifecycle.isBusy(), true);
    client.destroy();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(callbacks, 1, 'installed Multer must finish callback after actual HTTP abort');
    assert.equal(fixtureLifecycle.isBusy(), false, 'aborted multipart cannot block automatic GC indefinitely');
    assert.equal(fixtureLifecycle.activePaths().size, 0);
    assert.deepEqual(fs.readdirSync(fixtureRoot), [], 'Multer/lifecycle removed the partial preview file');
    console.log('PASS real multipart abort: installed Multer invokes callback, releases GC protection and removes partial preview within 200 ms.');
  } finally {
    if (client) client.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    const resolved = path.resolve(fixtureRoot);
    assert.equal(path.dirname(resolved).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.match(path.basename(resolved), /^ah-upload-abort-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

realMultipartAbort().catch(error => { console.error(error); process.exitCode = 1; });
