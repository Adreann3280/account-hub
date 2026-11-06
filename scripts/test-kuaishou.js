'use strict';
// Integration checks use fixtures only: no live accounts, platform requests or publishing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { PLATFORMS, getPlatform } = require('../lib/platforms');
const { detectPlatform } = require('../lib/detect');
const { groupAccountsByName } = require('../public/account-groups');
const p = getPlatform('kuaishou');
assert.equal(PLATFORMS.filter(p => p.id === 'kuaishou').length, 1);
assert.ok(fs.existsSync(path.join(__dirname, '../public', p.icon)));
for (const input of ['快手', '快手：星车场', 'kuaishou', 'https://cp.kuaishou.com/', 'https://v.kuaishou.com/fixture', 'https://www.gifshow.com/']) {
  assert.equal(detectPlatform(input).platform, 'kuaishou');
}
assert.equal(detectPlatform('快手：星车场').name, '星车场');
const grouped = groupAccountsByName([
  { id: 'ks-a', platform: 'kuaishou', platformProfile: { name: '星车场' } },
  { id: 'tt-a', platform: 'toutiao', platformProfile: { name: '星车场' } },
  { id: 'ks-b', platform: 'kuaishou', nickname: '快手 · 待同步昵称' },
]);
assert.equal(grouped[0].count, 2);
assert.deepEqual(grouped[0].accounts.map(a => a.id), ['ks-a', 'tt-a']);
assert.equal(grouped[1].isUnknown, true);
assert.equal(p.publish.verified, false);

// Load the actual preview wrapper without starting server.js or loading its store.
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('function mergeOverrideText(');
const end = source.indexOf("\n// 平台识别", start);
assert.ok(start >= 0 && end > start);
const sandbox = { getPlatform, require(id) { assert.equal(id, './lib/adapt'); return require('../lib/adapt'); } };
vm.createContext(sandbox); vm.runInContext(source.slice(start, end), sandbox);
const content = { title: '快手视频预检标题', desc: '这是隔离测试文案。'.repeat(20), topics: ['汽车'], images: [{ sizeMB: 1 }] };
const video = sandbox.adaptForPreview(content, p.id, p.name, { contentType: 'video' });
assert.equal(video.blocked, false);
for (const type of ['imageText', 'article']) {
  const result = sandbox.adaptForPreview(content, p.id, p.name, { contentType: type });
  assert.equal(result.supported, false); assert.equal(result.blocked, true);
  assert.match(result.warnings[0].message, /当前尚未接入快手/);
}
for (const type of ['imageText', 'article']) {
  const supported = sandbox.adaptForPreview(content, 'toutiao', '今日头条', { contentType: type });
  assert.equal(supported.supported, true, 'supported platform must retain its normal preview');
  assert.equal(supported.blocked, false);
}
console.log('PASS integration: registration, detection, icon, same-name groups, video preview, unsupported-type guards');
for (const script of ['test-kuaishou-account.js', 'test-kuaishou-collect.js', 'test-profile-tab-preservation.js']) {
  const result = spawnSync(process.execPath, [path.join(__dirname, script)], { encoding: 'utf8', windowsHide: true });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  assert.equal(result.status, 0, script + ' failed');
}
