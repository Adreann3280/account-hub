'use strict';
/**
 * 「内容与流量」发布时间筛选的回归测试（纯逻辑，不起服务、不开浏览器）
 *
 * 覆盖：
 *   1) 预设 → 闭区间（今天/昨天/近 N 天/本月/上月/今年）的边界，含跨年、闰月、起止写反
 *   2) 本地时区：早先用 toISOString() 取 UTC 日期，东八区 08:00 前会整体少一天（这里钉死这条）
 *   3) 自定义日期：只填一端 = 开区间，非法日期按"不限"处理
 *   4) contentQueryParams 真的把 from/to 一起带给接口
 *   5) 工具条同步：选自定义才展开日期框，旁边写清实际生效区间
 *
 * 用法： node scripts/test-content-date-filter.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
const ok = (cond, msg, extra) => {
  if (!cond) {
    console.error('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
    process.exitCode = 1;
    throw new Error('FAIL: ' + msg);
  }
  pass++;
};

/* 从 app.js 里切出这几个纯函数（保持"测的就是线上那份代码"） */
function pick(raw, name) {
  const asyncAt = raw.indexOf('async function ' + name + '(');
  const plainAt = raw.indexOf('function ' + name + '(');
  const start = asyncAt >= 0 ? asyncAt : plainAt;
  assert.ok(start >= 0, 'app.js 里找不到 ' + name);
  const end = raw.indexOf('\n}\n', start) + 2;
  assert.ok(end > start, name + ' 切片失败');
  return raw.slice(start, end);
}

function makeSandbox(elements = {}) {
  const raw = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8').replace(/\r\n/g, '\n');
  const names = ['dateKey', 'isDateKey', 'resolveContentDateRange', 'contentDateRange', 'syncContentDateUI', 'contentQueryParams'];
  const source = names.map((n) => pick(raw, n)).join('\n');
  const $ = (sel) => elements[sel.replace(/^#/, '')] || null;
  const sandbox = {
    $,
    S: { contentAccountIds: null, contentPlatformIds: null },
    URLSearchParams, Date, String, Number, isNaN, console,
  };
  vm.runInNewContext(source, sandbox);
  return sandbox;
}

function el(value = '') {
  const node = { value, textContent: '', boxHidden: null };
  node.classList = { toggle(name, on) { node.boxHidden = !!on; } };
  return node;
}

const D = (y, m, d) => new Date(y, m - 1, d);
const NOW = D(2026, 11, 4); // 2026-11-04 周三

/* ---------------- 1) 预设边界 ---------------- */

function presetTests() {
  const s = makeSandbox();
  const R = (preset, from = '', to = '', today = NOW) => s.resolveContentDateRange(preset, from, to, today);

  ok(JSON.stringify(R('0')) === JSON.stringify({ from: '', to: '' }), '全部时间 → 两侧都不限');
  ok(JSON.stringify(R('')) === JSON.stringify({ from: '', to: '' }), '空预设按全部时间处理');
  ok(JSON.stringify(R('all')) === JSON.stringify({ from: '', to: '' }), 'all 也按全部时间处理');

  ok(R('today').from === '2026-11-04' && R('today').to === '2026-11-04', '今天 = 同一天闭区间', R('today'));
  ok(R('yesterday').from === '2026-11-03' && R('yesterday').to === '2026-11-03', '昨天 = 前一天', R('yesterday'));

  const d7 = R('7');
  ok(d7.from === '2026-10-29' && d7.to === '2026-11-04', '近 7 天 = 含今天共 7 个自然日', d7);
  ok(R('30').from === '2026-10-06', '近 30 天起点正确', R('30'));
  ok(R('1').from === '2026-11-04', '近 1 天等价于今天', R('1'));

  const span = (r) => (new Date(r.to + 'T00:00:00') - new Date(r.from + 'T00:00:00')) / 86400000 + 1;
  ok(span(R('90')) === 90, '近 90 天正好覆盖 90 天', span(R('90')));
  ok(span(d7) === 7, '近 7 天正好覆盖 7 天', span(d7));

  ok(R('month').from === '2026-11-01' && R('month').to === '2026-11-04', '本月 = 1 号到今天', R('month'));
  ok(R('lastMonth').from === '2026-10-01' && R('lastMonth').to === '2026-10-31', '上月 = 整月（10 月 31 天）', R('lastMonth'));
  ok(R('year').from === '2026-01-01' && R('year').to === '2026-11-04', '今年 = 元旦到今天', R('year'));

  // 跨年：1 月看"上月"要落到去年 12 月
  ok(R('lastMonth', '', '', D(2026, 1, 15)).from === '2025-12-01', '跨年上月起点 = 去年 12-01', R('lastMonth', '', '', D(2026, 1, 15)));
  ok(R('lastMonth', '', '', D(2026, 1, 15)).to === '2025-12-31', '跨年上月终点 = 去年 12-31', R('lastMonth', '', '', D(2026, 1, 15)));
  // 闰年 2 月
  ok(R('lastMonth', '', '', D(2024, 3, 5)).to === '2024-02-29', '闰年上月终点 = 02-29', R('lastMonth', '', '', D(2024, 3, 5)));
  ok(R('lastMonth', '', '', D(2023, 3, 5)).to === '2023-02-28', '平年上月终点 = 02-28', R('lastMonth', '', '', D(2023, 3, 5)));

  ok(JSON.stringify(R('不认识的预设')) === JSON.stringify({ from: '', to: '' }), '未知预设降级为不限时间（不炸）');
  console.log('  ✓ 预设：今天 / 昨天 / 近 N 天 / 本月 / 上月（跨年、闰月）/ 今年');
}

/* ---------------- 2) 本地时区 ---------------- */

function timezoneTests() {
  const s = makeSandbox();
  // 本地时间 00:20，UTC 还是前一天：旧实现会算成 11-03
  const early = new Date(2026, 10, 4, 0, 20);
  const r = s.resolveContentDateRange('today', '', '', early);
  ok(r.from === '2026-11-04', '凌晨 00:20 的"今天"仍是本地今天（不是 UTC 昨天）', r);
  const n = s.resolveContentDateRange('yesterday', '', '', early);
  ok(n.from === '2026-11-03', '凌晨 00:20 的"昨天"是本地昨天', n);
  const w = s.resolveContentDateRange('7', '', '', new Date(2026, 10, 4, 23, 55));
  ok(w.to === '2026-11-04', '23:55 的"近 7 天"终点不变', w);
  console.log('  ✓ 时区：用本地日期拼 YYYY-MM-DD，凌晨/深夜都不偏移');
}

/* ---------------- 3) 自定义日期 ---------------- */

function customTests() {
  const s = makeSandbox();
  const R = (from, to) => s.resolveContentDateRange('custom', from, to, NOW);

  ok(R('2026-10-01', '2026-10-31').from === '2026-10-01' && R('2026-10-01', '2026-10-31').to === '2026-10-31', '自定义区间原样生效');
  const rev = R('2026-11-01', '2026-10-01');
  ok(rev.from === '2026-10-01' && rev.to === '2026-11-01', '起止写反自动对调', rev);
  const onlyFrom = R('2026-10-01', '');
  ok(onlyFrom.from === '2026-10-01' && onlyFrom.to === '', '只填起始 = 从该日起不限结束', onlyFrom);
  const onlyTo = R('', '2026-10-31');
  ok(onlyTo.from === '' && onlyTo.to === '2026-10-31', '只填结束 = 不限起始', onlyTo);
  const bad = R('2026-13-40', 'abc');
  ok(bad.from === '' && bad.to === '', '非法日期按不限处理（不把脏值发给接口）', bad);
  const same = R('2026-10-31', '2026-10-31');
  ok(same.from === '2026-10-31' && same.to === '2026-10-31', '起止同一天 = 单日查询', same);
  console.log('  ✓ 自定义：对调、开区间、单日、非法值兜底');
}

/* ---------------- 4) 查询参数 ---------------- */

function queryTests() {
  const els = { filterRange: el('7'), contentDateFrom: el(''), contentDateTo: el(''), contentSearch: el(''), contentDateCustom: el(''), contentDateHint: el('') };
  const s = makeSandbox(els);
  const q = new URLSearchParams(s.contentQueryParams());
  ok(!!q.get('from') && !!q.get('to'), '近 7 天会把 from 和 to 一起带上', [...q.entries()]);
  ok(q.get('from') < q.get('to'), 'from 早于 to', [q.get('from'), q.get('to')]);

  els.filterRange.value = '0';
  const q0 = new URLSearchParams(s.contentQueryParams());
  ok(!q0.has('from') && !q0.has('to'), '全部时间不带日期参数');

  els.filterRange.value = 'custom';
  els.contentDateFrom.value = '2026-10-01';
  els.contentDateTo.value = '2026-12-31';
  const qc = new URLSearchParams(s.contentQueryParams());
  ok(qc.get('from') === '2026-10-01' && qc.get('to') === '2026-12-31', '自定义区间原样进查询串', [...qc.entries()]);

  els.contentSearch.value = '销量';
  s.S.contentAccountIds = new Set(['b', 'a']);
  const qk = new URLSearchParams(s.contentQueryParams());
  ok(qk.get('q') === '销量', '关键词照旧');
  ok(qk.get('accountIds') === '["a","b"]', '账号范围照旧（排序稳定）', qk.get('accountIds'));
  console.log('  ✓ 查询串：预设/自定义/全部时间都正确映射到 from+to');
}

/* ---------------- 5) 工具条同步 ---------------- */

function uiTests() {
  const els = { filterRange: el('30'), contentDateCustom: el(''), contentDateHint: el(''), contentDateFrom: el(''), contentDateTo: el('') };
  const s = makeSandbox(els);

  s.syncContentDateUI();
  ok(els.contentDateCustom.boxHidden === true, '非自定义预设时收起日期框');
  ok(/\d{4}-\d{2}-\d{2} ~ \d{4}-\d{2}-\d{2}/.test(els.contentDateHint.textContent), '近 30 天会写明实际生效区间', els.contentDateHint.textContent);

  els.filterRange.value = 'custom';
  s.syncContentDateUI();
  ok(els.contentDateCustom.boxHidden === false, '切到自定义时展开日期框');
  ok(/^\d{4}-\d{2}-\d{2}$/.test(els.contentDateFrom.value) && /^\d{4}-\d{2}-\d{2}$/.test(els.contentDateTo.value), '展开时用近 7 天兜底，两个框都不为空', [els.contentDateFrom.value, els.contentDateTo.value]);
  ok(els.contentDateFrom.value <= els.contentDateTo.value, '兜底区间顺序正确');
  const seeded = els.contentDateFrom.value;
  s.syncContentDateUI();
  ok(els.contentDateFrom.value === seeded, '已经填过的日期不会被再次覆盖');

  // 起止写反：输入框保持用户原样，只在提示里说明按先后对调（回写会让连续编辑互相打架）
  els.contentDateFrom.value = '2026-11-04';
  els.contentDateTo.value = '2026-10-01';
  s.syncContentDateUI();
  ok(els.contentDateFrom.value === '2026-11-04' && els.contentDateTo.value === '2026-10-01', '写反时输入框不被改写');
  ok(/已按先后对调/.test(els.contentDateHint.textContent), '写反时提示里说明已对调', els.contentDateHint.textContent);
  ok(els.contentDateHint.textContent.indexOf('2026-10-01') === 0, '提示展示的是对调后的区间', els.contentDateHint.textContent);

  els.filterRange.value = '0';
  s.syncContentDateUI();
  ok(els.contentDateHint.textContent === '', '全部时间不显示区间提示', els.contentDateHint.textContent);
  console.log('  ✓ 工具条：自定义才展开、兜底区间不覆盖用户输入、全部时间不显示提示');
}

console.log('[内容发布时间筛选]');
presetTests();
timezoneTests();
customTests();
queryTests();
uiTests();
console.log('\n结果：' + pass + ' 项通过');
