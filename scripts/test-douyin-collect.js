'use strict';
const assert = require('node:assert/strict');
const douyin = require('../lib/douyin');
const { probe, probeAll, ADAPTERS } = require('../lib/collect');
const platform = require('../lib/platforms').getPlatform('douyin');
const p = ADAPTERS.douyin.probes[0];
function context(fn) { return { request: { get: async url => { const { status = 200, json } = await fn(url); return { status: () => status, text: async () => JSON.stringify(json) }; } } }; }
const item = (id, extra = {}) => ({ aweme_id: String(id), desc: '作品 ' + id, create_time: 1792659107, statistics: { play_count: 0, play_cnt: 999, digg_count: 5, comment_count: 2, share_count: 3, collect_count: 4 }, ...extra });
(async () => {
 const parsed = douyin.parseItems({ data: { aweme_list: [item('7699412212250692905')] } });
 assert.equal(parsed[0].extId, '7699412212250692905');
 assert.equal(parsed[0].url, 'https://www.douyin.com/video/7699412212250692905');
 assert.deepEqual(parsed[0].stats, { views: 0, likes: 5, comments: 2, shares: 3, favs: 4 });
 assert.equal(douyin.parseItems({ aweme_list: [item(1, { aweme_id: 7699412212250693000 })] }).length, 0);
 assert.ok(douyin.parseItems({ aweme_list: [item(1, { create_time: 'bad' })] })[0].publishedAt === null);
 const legacy = await probe(context(() => ({ json: { status_code: 0 } })), p, platform);
 assert.equal(legacy.ok, false); assert.equal(legacy.kind, 'shape');
 const empty = await probe(context(() => ({ json: { status_code: 0, aweme_list: [], total: 0, has_more: false } })), p, platform);
 assert.equal(empty.ok, true); assert.equal(empty.empty, true);
 const notReallyEmpty = await probe(context(() => ({ json: { status_code: 0, aweme_list: [], total: 79, has_more: true } })), p, platform);
 assert.equal(notReallyEmpty.ok, false);
 const loggedOut = await probe(context(() => ({ json: { status_code: 8, status_message: '用户未登录', aweme_list: [item(1)] } })), p, platform);
 assert.equal(loggedOut.kind, 'auth'); assert.equal(loggedOut.ok, false);
 const urls = [];
 const many = Array.from({ length: 79 }, (_,i) => item('76994122122506' + String(i).padStart(5, '0')));
 const result = await probeAll(context(url => {
  urls.push(url); const cursor = Number(new URL(url).searchParams.get('max_cursor'));
  return { json: { status_code: 0, aweme_list: many.slice(cursor, cursor + 12), total: 79, has_more: cursor + 12 < 79, max_cursor: cursor + 12 } };
 }), p, platform);
 assert.equal(result.ok, true); assert.equal(result.items.length, 79); assert.equal(result.pages, 7);
 assert.equal(new URL(urls[1]).searchParams.get('max_cursor'), '12');
 const repeat = await probeAll(context(() => ({ json: { status_code: 0, aweme_list: [item(1)], total: 2, has_more: true, max_cursor: 0 } })), p, platform);
 // 游标不前进但第 1 页已有数据 → ok:true + partial（否则上层判「所有采集方式均未取到数据」，已采的数据全丢）
 assert.equal(repeat.ok, true); assert.equal(repeat.partial, true);
 assert.equal(repeat.items.length, 1); assert.match(repeat.note, /游标/);
 const pageFail = await probeAll(context(url => Number(new URL(url).searchParams.get('max_cursor')) ? { status: 500, json: { error: 'Temporary' } } : { json: { status_code: 0, aweme_list: [item(1)], has_more: true, max_cursor: 12 } }), p, platform);
 // 第 2 页失败也不能丢掉第 1 页的数据
 assert.equal(pageFail.ok, true); assert.equal(pageFail.partial, true);
 assert.equal(pageFail.items.length, 1); assert.match(pageFail.note, /第 2 页/);
 const firstFail = await probeAll(context(() => ({ status: 500, json: { error: 'Temporary' } })), p, platform);
 assert.equal(firstFail.ok, false, '第 1 页就失败（一条都没拿到）时仍要判失败');
 const limit = await probeAll(context(() => ({ json: { status_code: 0, aweme_list: [item(1)], has_more: true, max_cursor: 12 } })), { ...p, pages: 1 }, platform);
 // 翻到页数上限：已拿到的数据要返回（不能判成"完全失败"），但必须标 partial + note 说明不完整
 assert.equal(limit.ok, true); assert.equal(limit.partial, true);
 assert.equal(limit.items.length, 1); assert.match(limit.note, /分页上限/);
 assert.equal(ADAPTERS.douyin.search.url(12), douyin.workListUrl(12));
 console.log('PASS: current endpoint parsing, exact IDs, zero counts, real empty vs unknown shape, auth errors, 79 records/7 cursor pages, cursor loop/failure/limit guards, search adapter. No real account data touched.');
})().catch(e => { console.error(e); process.exitCode = 1; });
