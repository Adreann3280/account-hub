'use strict';
// 快手采集适配器：2026-11-06 起改为「作品管理页响应嗅探」。
// /rest/cp/works 系列接口不接受非页面发起的请求（一律 result=500002），
// 所以直连探针不可用，这里只校验解析器与页面嗅探配置，不触网、不碰真实账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const kuaishou = require('../lib/kuaishou');
const dependencies = {
  './platforms': require('../lib/platforms'), './authlike': require('../lib/authlike'),
  './kuaishou': kuaishou, './browser': {}, './store': {}, './douyin': require('../lib/douyin'),
  './sohu': {}, './yiche': {}, './collect-policy': require('../lib/collect-policy'),
  './content-interaction': require('../lib/content-interaction'),
};
const sandbox = {
  module: { exports: {} },
  require(id) {
    if (!(id in dependencies)) throw Error('Unexpected dependency: ' + id);
    return dependencies[id];
  },
  console, URL, setTimeout, clearTimeout,
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/collect.js'), 'utf8'), sandbox);
const { ADAPTERS } = sandbox.module.exports;

const fixture = rows => ({ result: 1, data: { list: rows, nextCursor: '2', total: 424 } });
// 2026-11-06 从 cp.kuaishou.com 作品管理页抓到的真实条目形状
const liveRow = extra => ({
  workId: '3xt3bdvfcycar9k',
  title: '是谁提前交卷?是谁几乎告别达标?',
  playCount: 28,
  likeCount: 0,
  commentCount: 0,
  uploadTime: 1793961783962,
  ...extra,
});

/* ---------- 页面嗅探配置 ---------- */
const adapter = ADAPTERS.kuaishou;
assert.equal(adapter.mode, 'page', '快手必须走页面嗅探');
assert.equal(adapter.probes.length, 0, '快手不应再配置直连接口探针');
assert.equal(typeof adapter.parse, 'function');
assert.ok(
  adapter.match.test('https://cp.kuaishou.com/rest/cp/works/v2/video/pc/photo/list?__NS_sig3=abc'),
  'match 必须命中作品列表接口'
);
assert.ok(
  adapter.match.test('https://cp.kuaishou.com/rest/cp/works/v2/video/pc/photo/list'),
  'match 必须允许不带查询串的地址'
);
assert.ok(!adapter.match.test('https://cp.kuaishou.com/rest/cp/works/v2/video/pc/photo/edit'), 'match 不能误命中其它接口');
assert.ok(/article\/manage\/video/.test(adapter.pageUrl), '必须打开作品管理页，否则页面不会请求列表');

/* ---------- 解析器 ---------- */
for (const json of [null, [], {}, { result: 1 }, { data: { list: {} } }, { data: { changed: [] } }]) {
  assert.equal(kuaishou.validShape(json), false);
}
for (const json of [fixture([]), { result: 1, data: { feed: [] } }, { code: 0, list: [] }]) {
  assert.equal(kuaishou.validShape(json), true);
}

const [live] = kuaishou.parseContents(fixture([liveRow()]));
assert.equal(live.extId, '3xt3bdvfcycar9k', '新结构的作品 id 字段是 workId');
assert.equal(live.title, '是谁提前交卷?是谁几乎告别达标?');
assert.equal(live.publishedAt, new Date(1793961783962).toISOString());
assert.deepEqual(live.stats, { views: 28, likes: 0, comments: 0, shares: 0 });

// 老结构（photoId + caption）仍要认，历史快照与回放依赖它
const [legacy] = kuaishou.parseContents(fixture([{ photoId: '12345678901234567890', caption: 'Fixture title', timestamp: 1792659107 }]));
assert.equal(legacy.extId, '12345678901234567890');
assert.equal(legacy.url, 'https://www.kuaishou.com/short-video/12345678901234567890');
assert.equal(legacy.publishedAt, '2026-10-22T08:51:47.000Z');

// url 优先用数字 photoId（workId 是短码，公开短链只认数字 id）
const [both] = kuaishou.parseContents(fixture([{ workId: 'abc123', photoId: '999', title: 'x' }]));
assert.equal(both.extId, 'abc123');
assert.equal(both.url, 'https://www.kuaishou.com/short-video/999');

const mixed = kuaishou.parseContents(fixture([
  null, {}, [], liveRow(), liveRow(),
  liveRow({ workId: 'undefined' }), liveRow({ workId: '../x' }), liveRow({ workId: '' }),
]));
assert.equal(mixed.length, 1, '重复 workId 只留一条，非法 id 直接丢弃');

for (const value of [1e30, 'bad', Infinity, -1, 0, null, true, {}, []]) {
  assert.equal(kuaishou.parseContents(fixture([liveRow({ uploadTime: value })]))[0].publishedAt, null);
}
const badStats = kuaishou.parseContents(fixture([liveRow({ playCount: -1, likeCount: 'bad', commentCount: Infinity })]))[0].stats;
assert.deepEqual(badStats, { views: 0, likes: 0, comments: 0, shares: 0 });

for (const json of [
  { result: 500, data: { list: [liveRow()] } },
  { success: false, result: 1, data: { list: [liveRow()] } },
  { result: 1, code: 500, data: { list: [liveRow()] } },
  { result: 500002, message: '请稍后重试' },
]) {
  assert.equal(kuaishou.parseContents(json).length, 0, JSON.stringify(json));
}

// 「明确为空」必须同时满足：业务成功 + 列表为空 + total=0，避免把风控响应当成没作品
for (const json of [{ result: 1, data: { list: [], total: 0 } }, { result: 1, data: { list: [], total: '0' } }, { code: '200', list: [], total: '0' }]) {
  assert.equal(kuaishou.confirmedEmpty(json), true, JSON.stringify(json));
}
for (const json of [fixture([]), { result: 1, data: { list: [], total: 10 } }, { result: 500002, message: '请稍后重试' }]) {
  assert.equal(kuaishou.confirmedEmpty(json), false, JSON.stringify(json));
}

console.log('PASS: 快手适配器改为页面嗅探；workId/title/uploadTime 新结构与 photoId 老结构都能解析，'
  + '风控响应不会被当成「没有作品」。未触网。');
