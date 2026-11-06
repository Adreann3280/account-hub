'use strict';
const assert = require('node:assert/strict');
const { normalizeImageUploads } = require('../lib/image-upload');
(async () => {
  const req = { files: { cover: [{ path: 'cover.png' }], images: [{ path: 'one.png' }, { path: 'two.jpg' }], video: [{ path: 'movie.mp4' }] } };
  const calls = [];
  await normalizeImageUploads(req, async file => { calls.push(file.path); return { ...file, size: 100, imageResize: { bytes: 100 } }; });
  assert.deepEqual(calls, ['cover.png', 'one.png', 'two.jpg']);
  assert.equal(req.files.video[0].imageResize, undefined);
  assert.equal(req.files.images[1].size, 100);
  await normalizeImageUploads({});
  await assert.rejects(normalizeImageUploads({ files: { images: [{}] } }, async () => { throw Error('bad image'); }), /bad image/);
  console.log('PASS: shared upload normalization covers cover/images, excludes video and propagates failure.');
})().catch(error => { console.error(error); process.exitCode = 1; });
