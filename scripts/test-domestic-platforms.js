'use strict';
const assert = require('node:assert/strict');
const { PLATFORMS, getPlatform } = require('../lib/platforms');
const { detectPlatform } = require('../lib/detect');
const { DOMESTIC_PLATFORMS, DOMESTIC_ALIASES } = require('../lib/domestic-platforms');
const { groupAccountsByName } = require('../public/account-groups');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
assert.equal(new Set(PLATFORMS.map(p => p.id)).size, PLATFORMS.length);
for (const p of DOMESTIC_PLATFORMS) {
  assert.equal(getPlatform(p.id), p);
  assert.equal(p.icon, `/icons/${p.id}.png`, 'creator dialog uses the matching local app icon');
  const iconFile = path.join(__dirname, '../public', p.icon);
  assert.ok(fs.existsSync(iconFile), 'local app icon exists: ' + p.icon);
  assert.ok(fs.readFileSync(iconFile).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'valid PNG icon: ' + p.icon);
  const config = DOMESTIC_ALIASES[p.id];
  for (const input of [p.name, p.name + '：星车场', p.loginUrl, ...config.strong]) {
    assert.equal(detectPlatform(input).platform, p.id, input);
  }
  assert.equal(detectPlatform(p.name + '：星车场').name, '星车场');
  for (const host of config.domains) {
    for (const url of [`https://${host}.evil.test/`, `https://evil${host}/`, `https://evil.test/${host}`]) {
      assert.notEqual(detectPlatform(url).platform, p.id, 'domain/alias boundary: ' + url);
    }
  }
  // 企鹅号 2026-11-06 起已实测登录检测与采集；其余三个平台仍是「仅账号环境 + 手动发布」
  if (p.id === 'qq') {
    assert.equal(p.loginDetection, 'auto', 'Penguin has verified session cookies now');
    assert.deepEqual(p.sessionCookies, ['omaccesstoken', 'omtoken']);
    assert.equal(p.capabilities.collect, true);
  } else {
    assert.equal(p.loginDetection, 'manual');
    assert.equal(p.sessionCookies.length, 0);
    assert.equal(p.capabilities.collect, false);
  }
  assert.equal(p.verify, undefined, 'no invented authenticated probe');
  if (p.id === 'qq') {
    assert.equal(p.profile.url, undefined, 'no invented profile endpoint');
    assert.equal(p.profile.allowDom, false, 'Penguin must never guess identity from generic DOM');
    assert.equal(p.profile.readFromPage, require('../lib/qq-profile').readIdentity);
  } else if (p.id === 'qctt') {
    assert.equal(p.profile.url, undefined, 'Qctt identity uses its own account header');
    assert.equal(p.profile.pageUrl, 'https://www.qctt.cn/');
    assert.equal(p.profile.allowDom, false, 'Qctt feed authors must not become account names');
    assert.equal(p.profile.readFromPage, require('../lib/qctt-profile').readIdentity);
  } else {
    assert.equal(p.profile, undefined, 'no invented profile endpoint');
  }
  assert.equal(p.publish, undefined, 'no invented publishing selectors');
  assert.equal(p.capabilities.autoPublish, false);
  assert.match(p.note, /手动发布/);
}
assert.equal(detectPlatform('https://channels.weixin.qq.com/').platform, 'channels');
assert.equal(detectPlatform('https://mp.weixin.qq.com/s/fixture').platform, 'wechat');
assert.equal(detectPlatform('https://www.163.com/').platform, null, 'news/mail domain must not imply creator identity');
assert.equal(detectPlatform('https://qq.com/').platform, null, 'QQ generic domain must not imply Penguin');
for (const input of ['西瓜视频', '西瓜视频：星车场', 'xigua', 'https://studio.ixigua.com/welcome', 'https://www.ixigua.com/123456789']) {
  assert.equal(detectPlatform(input).platform, 'xigua', 'Xigua has its own account platform: ' + input);
}
for (const input of ['今日头条', '头条', 'toutiao', 'https://mp.toutiao.com/profile_v4/xigua/upload-video']) {
  assert.equal(detectPlatform(input).platform, 'toutiao', 'Toutiao retains its creator entry: ' + input);
}
const groups = groupAccountsByName(DOMESTIC_PLATFORMS.map((p, i) => ({ id: 'domestic-' + i, platform: p.id, platformProfile: { name: '星车场' } })));
assert.equal(groups.length, 1); assert.equal(groups[0].count, DOMESTIC_PLATFORMS.length);
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = server.indexOf('function mergeOverrideText('), end = server.indexOf('\n// 平台识别', start);
const preview = { getPlatform, require(id) { assert.equal(id, './lib/adapt'); return require('../lib/adapt'); } };
vm.createContext(preview); vm.runInContext(server.slice(start, end), preview);
for (const p of DOMESTIC_PLATFORMS) for (const contentType of ['video', 'imageText', 'article']) {
  const result = preview.adaptForPreview({ title: '测试标题', desc: '测试正文', topics: [] }, p.id, p.name, { contentType });
  assert.equal(result.blocked, true); assert.equal(result.supported, false);
}
const dependencies = { fs: { existsSync: () => false }, path, os: require('node:os'),
  'playwright-core': { chromium: {} }, './inject': {}, './fingerprint': {}, './platforms': { getPlatform },
  // browser.js 现在会引入人类化等待（human-pacing）做节流；沙箱的 require 白名单必须同步，
  // 否则这里抛 "Error: ./human-pacing"，测试压根跑不到断言。
  './human-pacing': { humanizeWaits: (v) => v },
  './authlike': require('../lib/authlike'), './store': {} };
const sandbox = { module: { exports: {} }, process: { env: {} }, require(id) { if (!dependencies[id]) throw Error(id); return dependencies[id]; } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/browser.js'), 'utf8'), sandbox);
(async () => {
  const browser = sandbox.module.exports;
  for (const p of DOMESTIC_PLATFORMS) {
    browser.sessions.set(p.id, { context: { cookies() { throw Error('Must not invent cookie detection'); } } });
    const login = await browser.checkLogin({ id: p.id, platform: p.id });
    assert.equal(login.state, 'unknown');
    // 企鹅号有真实会话 Cookie 名单，读不到 Cookie 时降级为 unknown；其余仍是 manual 直通
    if (p.id === 'qq') assert.match(login.reason, /Cookie/, 'qq falls back to cookie evidence');
    else assert.equal(login.source, 'manual');
  }
  console.log('PASS: official account entries, aliases/domain boundaries, grouping, blocked unsupported publishing and honest unknown/manual login. No real accounts touched.');
})().catch(error => { console.error(error); process.exitCode = 1; });
