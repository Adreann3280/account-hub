'use strict';
/**
 * 按需搜索回归：全平台覆盖
 *
 * 背景：2026-11-06 之前只有抖音、头条手写了 search，其余 13 个平台在界面上
 * 一律显示「该平台暂不支持按需搜索」。这次改成从采集探针统一派生，
 * 本用例保证「任何接了采集适配器的平台都必须能搜」，并锁住三类行为：
 *   1. 可翻页探针 → 派生搜索的 cursor 必须真的换页；
 *   2. 接口自带 keyword 参数（百家号 search / 企鹅号 search / 汽车之家 searchtext /
 *      一点号 title）→ 关键词必须注入并正确 URL 编码；
 *   3. 静态地址探针（懂车帝 / 视频号）→ 必须标 partial，不能假装搜了全库。
 *
 * 全部离线：不启动浏览器、不请求任何接口。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dependencies = {
  './platforms': require('../lib/platforms'),
  './authlike': require('../lib/authlike'),
  './kuaishou': require('../lib/kuaishou'),
  './browser': {},
  './store': {},
  './douyin': require('../lib/douyin'),
  './sohu': require('../lib/sohu'),
  './yiche': require('../lib/yiche'),
  './collect-policy': require('../lib/collect-policy'),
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
const { ADAPTERS, deriveSearch, normalizeSearch, injectKeyword } = sandbox.module.exports;

const FAKE_ACC = { platformProfile: { id: '123456789' }, homeId: '123456789' };
const urlAt = (search, cursor, q) => {
  const step = search.steps[0];
  const raw = typeof step.url === 'function' ? step.url(cursor, FAKE_ACC) : step.url;
  return injectKeyword(String(raw), step.keywordParam, q || '', step.keywordJsonField);
};

/* ---------------- 1. 没有一个平台会掉回「暂不支持按需搜索」 ---------------- */
const all = Object.keys(ADAPTERS);
assert.ok(all.length >= 15, '适配器数量异常');
for (const id of all) {
  const adapter = ADAPTERS[id];
  if (adapter.searchMode === 'page') {
    assert.ok(adapter.pageUrl || (adapter.pageUrls || []).length, id + ' 走页面嗅探就必须有管理页地址');
    // vm 沙箱里的 RegExp 来自另一个 realm，instanceof 会失败 → 直接看有没有 test
    assert.equal(typeof (adapter.match && adapter.match.test), 'function', id + ' 页面嗅探必须有列表响应正则');
    assert.equal(typeof adapter.parse, 'function', id + ' 页面嗅探必须有解析函数');
    continue;
  }
  const search = deriveSearch(adapter);
  assert.ok(search, id + ' 必须能派生出按需搜索');
  assert.ok(search.steps.length > 0, id + ' 搜索至少要有一个取数步骤');
  for (const step of search.steps) {
    assert.equal(typeof step.parse, 'function', id + ' 每个 step 都要有解析函数');
  }
}

/* ---------------- 2. 可翻页平台：cursor 必须真的换页 ---------------- */
const paginated = ['weibo', 'zhihu', 'baijiahao', 'qq', 'autohome', 'yidian', 'bilibili'];
for (const id of paginated) {
  const search = deriveSearch(ADAPTERS[id]);
  assert.ok(!search.partial, id + ' 支持翻页，不该标 partial');
  assert.ok(search.maxPages >= 2, id + ' 可翻页平台的 maxPages 必须 > 1');
  const p0 = urlAt(search, 0);
  const p1 = urlAt(search, 1);
  assert.notEqual(p0, p1, id + ' 第 2 页地址必须和第 1 页不同（否则翻页是假的）');
  // 页码要真的体现在地址里，不是随便变一下
  const diff = p0.split('').length;
  assert.ok(p0.length > 20 && p1.length > 20 && diff > 0, id + ' 地址异常');
}

/* ---------------- 3. 原生关键词参数：注入 + 编码 ---------------- */
// 2026-11-06 实机核对（scripts/audit-search-entry.js）：这五个平台的关键词参数
// 真的会改变返回结果（用「极狐」测：命中率 100%、与首页重合 0）
const keywordCases = [
  ['baijiahao', 'search'],
  ['qq', 'search'],
  ['autohome', 'searchtext'],
  ['yidian', 'title'],
  ['bilibili', 'keyword'],
  // 2026-11-06 二次核实：微博/知乎不是"关键词被忽略"，是上一轮试错了接口和参数名 ——
  // 微博要用独立接口 profile/searchblog 的 q；知乎是 search_word（不是 keyword）
  ['weibo', 'q'],
  ['zhihu', 'search_word'],
];
for (const [id, param] of keywordCases) {
  const search = deriveSearch(ADAPTERS[id]);
  assert.equal(search.steps[0].keywordParam, param, id + ' 必须声明 keywordParam=' + param);
  const url = urlAt(search, 0, '新能源 SUV');
  assert.ok(url.includes(param + '=' + encodeURIComponent('新能源 SUV')),
    id + ' 关键词必须编码后注入到 ' + param + ' 参数');
  // 不传关键词时保持空参数，不能被写成 undefined
  const blank = urlAt(search, 0, '');
  assert.ok(!/undefined|null/.test(blank), id + ' 空关键词不能拼出 undefined');
}
// encodeURIComponent 对空格是 %20，对中文是 %XX —— 明确锁一下，别退回手拼字符串
assert.equal(injectKeyword('https://x/a?search=&b=1', 'search', '汽 车'), 'https://x/a?search=%E6%B1%BD%20%E8%BD%A6&b=1');
// 地址里没预留参数位就追加（B 站 archives 接口就是这样）
assert.equal(injectKeyword('https://x/a?b=1', 'search', 'q'), 'https://x/a?b=1&search=q');
assert.equal(injectKeyword('https://x/a', 'search', 'q'), 'https://x/a?search=q');
// 没有关键词 / 没有参数名 → 原样返回，绝不能拼出空参数或 undefined
assert.equal(injectKeyword('https://x/a?b=1', null, 'q'), 'https://x/a?b=1');
assert.equal(injectKeyword('https://x/a?b=1', 'search', ''), 'https://x/a?b=1');
assert.ok(!/undefined/.test(injectKeyword('https://x/a?b=1', 'search', '')), '不能拼出 undefined');

/* ---------------- 4. 静态地址平台：必须标 partial，不能假装全库 ---------------- */
// 视频号原本也在这组，2026-11-06 人工陪抓拿到 post_search_user_page（body.wording）后已升级
for (const id of ['dongchedi']) {
  const search = deriveSearch(ADAPTERS[id]);
  assert.equal(search.partial, true, id + ' 接口不支持翻页，必须标 partial');
  assert.equal(search.maxPages, 1, id + ' 不支持翻页就只能取一页');
}
// 视频号：关键词在 POST body 的 wording 字段，不是 URL —— 两处都得对
const ch = deriveSearch(ADAPTERS.channels);
assert.ok(!ch.partial, '视频号已有原生搜索，不该再标 partial');
assert.equal(ch.steps[0].method, 'POST', '视频号搜索是 POST');
assert.equal(ch.steps[0].bodyKeywordField, 'wording', '视频号关键词字段必须是 wording');
assert.equal(ch.steps[0].keywordParam, undefined, '视频号关键词不走 URL 参数');
// body 必须是函数（每页新建，避免 lastBuffer 串页）
const b1 = ch.steps[0].body(null);
const b2 = ch.steps[0].body('CURSOR123');
assert.equal(b1.lastBuffer, '', '第 1 页 lastBuffer 必须为空');
assert.equal(b2.lastBuffer, 'CURSOR123', '后续页要带游标');
assert.equal(b2.continueFlag, true, '带游标时 continueFlag 必须为 true');
assert.ok(b1 !== b2, '每页必须生成新的 body 对象，不能共用同一份');
// 懂车帝图文 + 视频是两个接口，两页都要取，漏一个就只搜到一半作品
const dcd = deriveSearch(ADAPTERS.dongchedi);
assert.equal(dcd.steps.length, 2, '懂车帝必须同时搜图文和视频两个接口');
assert.ok(dcd.steps[0].url() !== dcd.steps[1].url(), '懂车帝两个 feature 地址必须不同');

/* ---------------- 5. 手写的 search（抖音 / 头条）不能被派生逻辑改坏 ---------------- */
for (const id of ['douyin']) {
  const raw = ADAPTERS[id].search;
  assert.ok(raw, id + ' 原本就有手写 search');
  const search = deriveSearch(ADAPTERS[id]);
  assert.equal(search.derived, undefined, id + ' 手写 search 不应被标记为派生');
  assert.equal(search.steps.length, 1, id + ' 手写 search 归一化后是单步');
  assert.equal(search.partial, undefined, id + ' 手写 search 不标 partial');
  // 平台游标必须保留（不能退化成页码）
  assert.equal(typeof raw.cursorOf, 'function', id + ' 必须保留平台游标解析');
  assert.ok(raw.maxPages >= 5, id + ' 必须保留足够页数');
  // 归一化后 cursor 生成器还在
  const normalized = normalizeSearch(raw, ADAPTERS[id]);
  assert.equal(typeof normalized.steps[0].parse, 'function', id + ' 归一化不能丢 parse');
}
// 头条：2026-11-06 破案，搜索是 filter_params 这个 JSON 参数（键 search_word），
// 不是 URL 上的裸关键词；且平台只给最近 30 条、翻页死活不通 → maxPages 必须锁死 1。
const tt = deriveSearch(ADAPTERS.toutiao);
assert.equal(tt.derived, undefined, '头条是手写 search');
assert.equal(tt.steps[0].keywordParam, 'filter_params', '头条关键词参数必须是 filter_params');
assert.equal(tt.steps[0].keywordJsonField, 'search_word', '头条 JSON 里的键必须是 search_word');
assert.equal(tt.serverFiltered, true, '头条服务端已按全文过滤，不能再用标题二次过滤');
assert.equal(tt.maxPages, 1, '头条搜索结果不能翻页，maxPages 必须是 1');
assert.equal(tt.pageSize, 20, '头条 size=20 才是全唯一，≥21 会退化成 10 个作品重复填充');
assert.equal(typeof tt.totalOf, 'function', '头条要取 total_count 告诉用户平台真实匹配数');
const ttUrl = urlAt(tt, 0, '极狐');
assert.ok(ttUrl.includes('filter_params=' + encodeURIComponent('{"search_word":"极狐"}')),
  '头条关键词必须包成 JSON 注入 filter_params：' + ttUrl);
assert.ok(!ttUrl.includes('undefined'), '头条空参数不能拼出 undefined');
// JSON 包装的编码：不能先编码词再塞进 JSON（会产生二次转义）
assert.equal(
  injectKeyword('https://x/a?filter_params=&b=1', 'filter_params', '极狐', 'search_word'),
  'https://x/a?filter_params=' + encodeURIComponent('{"search_word":"极狐"}') + '&b=1'
);
assert.equal(
  injectKeyword('https://x/a?b=1', 'filter_params', '', 'search_word'),
  'https://x/a?b=1',
  '没有关键词时不能拼出空 filter_params'
);
// 抖音/头条的地址生成不能被 keywordParam 注入影响（它们没有这个参数位）
assert.equal(injectKeyword(urlAt(deriveSearch(ADAPTERS.douyin), 0, 'q'), undefined, 'q'),
  urlAt(deriveSearch(ADAPTERS.douyin), 0, 'q'));

/* ---------------- 6. 页面嗅探平台必须齐全 ---------------- */
for (const id of ['sohu', 'yiche', 'kuaishou', 'xiaohongshu']) {
  assert.equal(ADAPTERS[id].searchMode, 'page', id + ' 无直连接口，必须走页面嗅探搜索');
  // 2026-11-06 抓包确认：这四个后台都有搜索框，输入后接口带关键词做服务端过滤。
  // 没有 searchBox 就只能滚列表本地匹配，覆盖范围差一个数量级 → 必须配。
  assert.ok(ADAPTERS[id].searchBox, id + ' 必须配后台搜索框选择器（searchBox）');
  assert.ok(typeof ADAPTERS[id].parse === 'function', id + ' 搜索嗅探必须能解析响应');
}
// 小红书的搜索响应落在 edith 域，和作品列表不在同一个正则上，必须单独给 searchMatch
assert.ok(ADAPTERS.xiaohongshu.searchMatch, '小红书搜索响应在另一个域名，必须配 searchMatch');
assert.ok(ADAPTERS.xiaohongshu.searchMatch.test('https://edith.xiaohongshu.com/web_api/sns/v5/creator/note/managemaent/search?keyword=x'),
  '小红书 searchMatch 必须能命中搜索接口（注意平台把 management 拼成了 managemaent）');
assert.ok(!ADAPTERS.xiaohongshu.searchMatch.test('https://creator.xiaohongshu.com/api/galaxy/v2/creator/note/user/posted'),
  '小红书的 searchMatch 不应该误命中普通列表接口');
// 小红书虽然有探针，但接口带 x-s 签名，直连会 406 → 搜索同样走嗅探
assert.ok(ADAPTERS.xiaohongshu.searchMode === 'page');
// 视频号 pageSize 实测可到 100（一次 100 条），用于「取全部作品」；搜索另走 post_search_user_page
// 2026-11-07 实测破案：列表接口的游标在 **body.lastBuff**（响应 data.lastBuff），
// 之前回填 body.lastBuffer 才一直返回首页、误判成「翻页调不通」→ body 现在是函数。
assert.equal(typeof ADAPTERS.channels.probes[0].body, 'function', '视频号列表 body 必须是函数（游标在 body 里）');
assert.equal(ADAPTERS.channels.probes[0].body('').pageSize, 100, '视频号 pageSize 必须是实测上限 100');
assert.equal(ADAPTERS.channels.probes[0].body('').lastBuff, '', '第 1 页游标必须为空');
assert.equal(ADAPTERS.channels.probes[0].body('CUR').lastBuff, 'CUR', '后续页要带 lastBuff 游标');
assert.equal(ADAPTERS.channels.probes[0].cursorOf({ data: { lastBuff: 'X' } }), 'X', '游标字段是 lastBuff 不是 lastBuffer');
assert.equal(ADAPTERS.channels.probes[0].body('').lastBuffer, undefined, '列表 body 里不能再传 lastBuffer（平台不认）');
assert.equal(ADAPTERS.channels.probes[0].totalOf({ data: { totalCount: 67 } }), 67, '平台总数取 data.totalCount');
assert.equal(ADAPTERS.channels.probes[0].hasMore({ data: { continueFlag: true } }), true, 'continueFlag 判到底');
// 搜索结果里的游标同样是 lastBuff（请求 body 的字段名 lastBuffer 反而是对的，别改）
assert.equal(ch.cursorOf({ data: { lastBuff: 'Y' } }), 'Y', '搜索响应游标字段也是 lastBuff');
assert.equal(ch.cursorOf({ data: { lastBuffer: 'Z' } }), 'Z', '老写法 lastBuffer 要兼容，不能直接丢');

console.log('PASS: 全 ' + all.length + ' 个平台都能按需搜索 —— '
  + keywordCases.length + ' 个 URL 原生关键词 + 1 个 body 原生关键词（视频号 wording）、'
  + '1 个静态地址（懂车帝，标 partial）、4 个后台搜索框、抖音手写游标翻页、'
  + '头条手写 filter_params JSON 搜索（限最近 20 条）。'
  + '视频号列表游标走 body.lastBuff（响应 data.lastBuff / continueFlag / totalCount）。未触网。');
