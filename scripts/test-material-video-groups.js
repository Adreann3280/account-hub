'use strict';
// Fixture assets only: two consecutive video messages must stay independently selectable.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const raw = fs.readFileSync(path.join(__dirname, '../public/materials.js'), 'utf8');
const source = raw.slice(raw.indexOf('  function buildAssets(items) {'), raw.indexOf('  function preview(a) {'));
const sandbox = { localUrl: value => value, originalImageUrl: file => file.url };
vm.runInNewContext(source, sandbox);
const image = n => ({ name: String(n).repeat(24) + '.jpg', url: '/uploads/image-' + n + '.jpg' });
const pictures = [1, 2, 3].map(image);
const assets = sandbox.buildAssets([
  { id: 'first', status: 'pending', title: '视频', video: { url: '/uploads/first.mp4' }, cover: pictures[0], images: pictures },
  { id: 'second', status: 'pending', title: '视频', video: { url: '/uploads/second.mp4' }, images: [] },
]);
const videos = [...assets.values()].filter(a => a.kind === 'video');
assert.equal(videos.length, 2);
assert.equal(new Set(videos.map(a => a.key)).size, 2);
assert.deepEqual(videos.map(a => a.url), ['/uploads/first.mp4', '/uploads/second.mp4']);
assert.equal([...assets.values()].filter(a => a.kind === 'image').length, 3);
console.log('PASS: two video messages become two selectable assets; all 3 images retained; repeated cover deduplicated. No live data used.');
