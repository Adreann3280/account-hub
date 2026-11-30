'use strict';
/**
 * 「内容与流量」表格维度显示（隐藏列）的回归测试（纯逻辑，不起服务、不开浏览器）
 *
 * 覆盖：
 *   1) 维度元数据：key 唯一、分组完整、全显示宽度 = 1620px
 *   2) localStorage 读取：未知 key / 常驻勾选列 / 非数组 / JSON 损坏 / 13 项全隐（脏数据兜底）
 *   3) 表宽下限：随可见列增减，隐藏截图 + 四个互动列后 = 1164px
 *   4) 组头状态：可见/总数，供「组头勾选 + 半选」使用
 *   5) 提交守卫：全隐被拒绝并 toast，状态不动；正常提交落盘、切 DOM、同步 UI
 *   6) CSS 一致性：th[data-col] 宽度逐项等于 JS 元数据（防两处漂移）、无 nth-child 宽度残留
 *   7) HTML / 模板接线：下拉入口、面板宿主、表头与行都带 data-col、renderContentTable 末尾应用可见性
 *   8) 导出字段独立：CONTENT_CSV_FIELDS 不引用隐藏列状态
 *
 * 用法： node scripts/test-content-columns.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const HIDDEN_KEY = 'ah-content-hidden-columns-v1';
const APP = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8').replace(/\r\n/g, '\n');
const CSS = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8').replace(/\r\n/g, '\n');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0;
const ok = (cond, msg, extra) => {
  if (!cond) {
    console.error('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
    process.exitCode = 1;
    throw new Error('FAIL: ' + msg);
  }
  pass++;
};

/* 从 app.js 切出顶层函数（保持"测的就是线上那份代码"） */
function pick(raw, name) {
  const at = raw.indexOf('function ' + name + '(');
  assert.ok(at >= 0, 'app.js 里找不到 ' + name);
  const end = raw.indexOf('\n}\n', at) + 2;
  assert.ok(end > at, name + ' 切片失败');
  return raw.slice(at, end);
}

/* 常量块 + 纯函数一起放进沙箱：常量是块的词法绑定，函数能读到，外部通过返回值拿元数据 */
const CONST_START = '/* 内容与流量 · 表格维度显示';
const CONST_END = '/* ================= 状态 ================= */';
const constStartAt = APP.indexOf(CONST_START);
const constEndAt = APP.indexOf(CONST_END);
assert.ok(constStartAt >= 0 && constEndAt > constStartAt, ' app.js 维度常量块定位失败');
const CONSTS = APP.slice(constStartAt, constEndAt);
const FUNCS = [
  'readContentHiddenColumns', 'saveContentHiddenColumns',
  'contentVisibleColumns', 'contentHiddenColumnLabels', 'contentTableMinWidth', 'contentColumnGroupState',
  'commitContentHiddenColumns', 'setContentColumnVisible', 'setContentColumnGroupVisibility',
].map(name => pick(APP, name)).join('\n');
const EXPORT_LINE = `
;({
  CONTENT_COLUMNS, CONTENT_COLUMN_GROUPS, CONTENT_COLUMN_PICK_WIDTH, CONTENT_COLUMN_KEYS,
  CONTENT_HIDDEN_COLUMNS_KEY,
  readContentHiddenColumns, saveContentHiddenColumns,
  contentVisibleColumns, contentHiddenColumnLabels, contentTableMinWidth, contentColumnGroupState,
  commitContentHiddenColumns, setContentColumnVisible, setContentColumnGroupVisibility,
})`;

function sandboxWith(rawHidden = null) {
  const store = new Map();
  if (rawHidden !== null) store.set(HIDDEN_KEY, rawHidden);
  const sandbox = {
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: k => { store.delete(k); },
    },
    S: { contentHiddenColumns: new Set() },
    toasts: [],
    applied: 0,
    synced: 0,
    console,
  };
  sandbox.toast = (msg, kind) => sandbox.toasts.push({ msg, kind });
  sandbox.applyContentColumnVisibility = () => { sandbox.applied++; };
  sandbox.syncContentColumnIndicators = () => { sandbox.synced++; };
  sandbox.store = store;
  sandbox.api = vm.runInNewContext(CONSTS + '\n' + FUNCS + '\n' + EXPORT_LINE, sandbox);
  return sandbox;
}

/* ---------------- 1) 维度元数据 ---------------- */

function metadataTests() {
  const { api } = sandboxWith();
  const cols = api.CONTENT_COLUMNS;
  ok(api.CONTENT_HIDDEN_COLUMNS_KEY === HIDDEN_KEY, '持久化键与测试约定一致', api.CONTENT_HIDDEN_COLUMNS_KEY);
  ok(cols.length === 13, '13 个可隐藏维度（勾选列常驻，不在其中）', cols.length);
  ok(new Set(cols.map(c => c.key)).size === cols.length, 'key 无重复');
  ok(new Set(cols.map(c => c.label)).size === cols.length, 'label 无重复');
  const groupKeys = api.CONTENT_COLUMN_GROUPS.map(g => g.key);
  ok(new Set(groupKeys).size === groupKeys.length, '分组 key 无重复');
  ok(cols.every(c => groupKeys.includes(c.group)), '每列都落在已声明的分组里', cols.map(c => c.group));
  ok(groupKeys.every(k => cols.some(c => c.group === k)), '每个分组都有列（不出现空组）');
  ok(cols.every(c => c.label.trim().length > 0 && Number.isInteger(c.width) && c.width > 0), '每列都有文案和正整数宽');

  const sum = api.CONTENT_COLUMN_PICK_WIDTH + cols.reduce((n, c) => n + c.width, 0);
  ok(sum === 1620, '全显示时表宽下限 = 1620px（36 + 13 列固定宽）', sum);
  ok(api.CONTENT_COLUMN_PICK_WIDTH === 36, '常驻勾选列 36px', api.CONTENT_COLUMN_PICK_WIDTH);

  // 与 styles.css 的 th[data-col] 宽度逐项比对：两处各写一份，必须一致
  cols.forEach(c => {
    const m = CSS.match(new RegExp(`\\.content-data-table th\\[data-col="${c.key}"\\][^{]*\\{\\s*width:\\s*(\\d+)px`));
    ok(!!m, `styles.css 给 ${c.key} 声明了宽度`);
    ok(Number(m[1]) === c.width, `styles.css 的 ${c.key} 宽度与 app.js 元数据一致`, [Number(m[1]), c.width]);
  });
  ok(!/\.content-data-table[^\n{]*nth-child[^\n{]*\{[^}]*width:/.test(CSS), '列宽不再按 nth-child 写（隐藏后序号会串列）');
  ok(!/\.content-data-table\s*\{[^}]*min-width/.test(CSS), '表宽下限由 app.js 动态写，CSS 不再钉死 min-width');
  ok(/\.content-data-table \[data-col\]\[hidden\]\s*\{\s*display:\s*none/.test(CSS), 'CSS 明确让隐藏列 display:none');

  // HTML 入口
  ok((HTML.match(/id="filterColumns"/g) || []).length === 1, 'index.html 有维度下拉 #filterColumns');
  ok(/id="filterColumnsSummary"[^>]*>显示维度</.test(HTML), '入口按钮初始文案「显示维度」');
  ok(/id="filterColumnsOptions"/.test(HTML), '面板里有选项宿主 #filterColumnsOptions');
  ok(/id="btnContentColumnsAll"[^>]*>全部显示</.test(HTML), '面板里有「全部显示」按钮');
  ok(/不影响导出/.test(HTML), '面板提示写明不影响导出');
  // 维度面板不能借用账号/平台筛选的组头类名：那些类名是全局选择器，已有内容页用例按它数分组头
  // （test-content-groups / test-content-multiselect 就因此被多算了 4 个），维度组头必须是独占类名。
  const optionsAt = APP.indexOf('function renderContentColumnOptions(');
  const optionsSrc = APP.slice(optionsAt, APP.indexOf('\n}\n', optionsAt) + 2);
  ok(/class="content-columns-group-head"/.test(optionsSrc), '维度组头用独占类名 content-columns-group-head');
  ok(!/content-filter-group-head|content-filter-platform-head/.test(optionsSrc), '维度模板不借用账号/平台筛选的组头类名');
  ok(/\.content-columns-group-head\s*\{[^}]*display:\s*flex/.test(CSS), '样式里有维度组头自己的 flex 布局（不依赖借用类名）');

  // 表头 + 行模板都打了 data-col（静态检查，防止只改了一边）
  cols.map(c => c.key).concat('pick').forEach(key => {
    const count = APP.split(`data-col="${key}"`).length - 1;
    ok(count >= 2, `表头与行模板都带 data-col="${key}"`, count);
  });
  const renderAt = APP.indexOf('function renderContentTable(');
  const renderEnd = APP.indexOf('\n}\n', renderAt) + 2;
  const renderSrc = APP.slice(renderAt, renderEnd);
  ok(/syncContentPageSelection\(\);[\s\S]*applyContentColumnVisibility\(\);/.test(renderSrc), 'renderContentTable 重建后重新落一遍隐藏状态');
  const applySrc = pick(APP, 'applyContentColumnVisibility');
  ok(/table\.style\.width\s*=/.test(applySrc), '表宽写死为可见列总宽（只写 min-width 时勾选列会被撑宽 36→41）');
  ok(/table\.style\.minWidth\s*=/.test(applySrc), '同时写 min-width，窄屏下保留横向滚动');
  console.log('  ✓ 元数据：13 列 / 4 组 / 1620px，CSS 宽度逐项一致，HTML 与模板接线完整');
}

/* ---------------- 2) localStorage 读取 ---------------- */

function readTests() {
  const { api } = sandboxWith();
  ok(api.readContentHiddenColumns().size === 0, '没有存档 = 全部显示');

  const two = sandboxWith('["likes","screenshot"]').api.readContentHiddenColumns();
  ok(two.size === 2 && two.has('likes') && two.has('screenshot'), '合法存档原样读回', [...two]);

  const dirty = sandboxWith('["likes","nope","pick",42]').api.readContentHiddenColumns();
  ok(dirty.size === 1 && dirty.has('likes'), '未知 key、常驻勾选列、非字符串都丢掉', [...dirty]);

  const all = sandboxWith(JSON.stringify(api.CONTENT_COLUMNS.map(c => c.key))).api.readContentHiddenColumns();
  ok(all.size === 0, '13 项全隐按脏数据兜底为全部显示（不留空表）', [...all]);

  ok(sandboxWith('not json').api.readContentHiddenColumns().size === 0, 'JSON 损坏 → 全部显示');
  ok(sandboxWith('"likes"').api.readContentHiddenColumns().size === 0, '不是数组 → 全部显示');
  ok(sandboxWith('null').api.readContentHiddenColumns().size === 0, 'null → 全部显示');
  console.log('  ✓ 存档：未知 key / 勾选列 / 非数组 / 损坏 JSON / 全隐兜底');
}

/* ---------------- 3) 表宽与组头 ---------------- */

function widthTests() {
  const { api, S } = sandboxWith();
  ok(api.contentTableMinWidth() === 1620, '全部显示 1620px', api.contentTableMinWidth());

  S.contentHiddenColumns = new Set(['likes']);
  ok(api.contentTableMinWidth() === 1556, '隐藏点赞少 64px', api.contentTableMinWidth());

  S.contentHiddenColumns = new Set(['screenshot', 'likes', 'comments', 'shares', 'favs']);
  ok(api.contentTableMinWidth() === 1164, '隐藏截图 + 四个互动列 = 1164px', api.contentTableMinWidth());
  ok(api.contentVisibleColumns().length === 8, '可见维度 8 列', api.contentVisibleColumns().length);
  ok(JSON.stringify(api.contentHiddenColumnLabels()) === '["后台数据截图","点赞","评论","分享","收藏"]', '隐藏项文案按维度表顺序', api.contentHiddenColumnLabels());

  S.contentHiddenColumns = new Set(api.CONTENT_COLUMNS.filter(c => c.key !== 'title').map(c => c.key));
  ok(api.contentTableMinWidth() === 256, '只剩标题时 36 + 220', api.contentTableMinWidth());

  S.contentHiddenColumns = new Set();
  ok(api.contentColumnGroupState('content').visible === 3 && api.contentColumnGroupState('content').total === 3, '内容组 3/3');
  S.contentHiddenColumns = new Set(['likes']);
  const metrics = api.contentColumnGroupState('metrics');
  ok(metrics.visible === 4 && metrics.total === 5, '隐藏点赞后互动组 4/5', metrics);
  S.contentHiddenColumns = new Set(['views', 'likes', 'comments', 'shares', 'favs']);
  ok(api.contentColumnGroupState('metrics').visible === 0, '互动组全隐 0/5');
  console.log('  ✓ 表宽：1620 / 1556 / 1164 / 256；组头统计随隐藏变化');
}

/* ---------------- 4) 提交与守卫 ---------------- */

function commitTests() {
  const sb = sandboxWith();
  const { api, S, store, toasts } = sb;

  ok(api.commitContentHiddenColumns(new Set(['likes'])) === true, '正常提交返回 true');
  ok(S.contentHiddenColumns.has('likes') && S.contentHiddenColumns.size === 1, '状态写入 S');
  ok(JSON.parse(store.get(HIDDEN_KEY)).join() === 'likes', '落盘只存隐藏项', store.get(HIDDEN_KEY));
  ok(sb.applied === 1, '提交后立即切一次表格 DOM');
  ok(sb.synced === 1, '提交后同步一次面板状态');

  ok(api.commitContentHiddenColumns(new Set()) === true, '全部显示提交成功');
  ok(S.contentHiddenColumns.size === 0 && !store.has(HIDDEN_KEY), '空集合删除存档，避免残留');

  // 去重 / 过滤未知 key
  api.commitContentHiddenColumns(new Set(['likes', 'likes', 'bogus']));
  ok(S.contentHiddenColumns.size === 1 && S.contentHiddenColumns.has('likes'), '重复项与未知 key 被过滤');

  // 全隐拒绝：状态不动、toast 提示、拨回 UI
  const before = new Set(S.contentHiddenColumns);
  const beforeApplied = sb.applied;
  const beforeSynced = sb.synced;
  const allKeys = new Set(api.CONTENT_COLUMNS.map(c => c.key));
  ok(api.commitContentHiddenColumns(allKeys) === false, '13 项全隐被拒绝');
  ok(JSON.stringify([...S.contentHiddenColumns].sort()) === JSON.stringify([...before].sort()), '拒绝时状态保持原样');
  ok(toasts.length === 1 && toasts[0].kind === 'warn' && /至少保留一项维度/.test(toasts[0].msg), '拒绝时给 warn 提示', toasts);
  ok(sb.applied === beforeApplied, '拒绝时不去改 DOM');
  ok(sb.synced === beforeSynced + 1, '拒绝时重同步勾选框（把刚点的那下拨回去）');

  // 单项 / 整组入口
  api.setContentColumnVisible('likes', false);
  ok(S.contentHiddenColumns.has('likes'), '单项隐藏');
  api.setContentColumnVisible('likes', true);
  ok(!S.contentHiddenColumns.has('likes'), '单项恢复');
  api.setContentColumnGroupVisibility('metrics', false);
  ok(['views', 'likes', 'comments', 'shares', 'favs'].every(k => S.contentHiddenColumns.has(k)), '整组隐藏 5 项');
  api.setContentColumnGroupVisibility('metrics', true);
  ok(S.contentHiddenColumns.size === 0, '整组恢复');
  console.log('  ✓ 提交：落盘 / 清存档 / 去重 / 全隐拒绝并提示 / 单项与整组切换');
}

/* ---------------- 5) 导出字段独立 ---------------- */

function exportTests() {
  const at = APP.indexOf('const CONTENT_CSV_FIELDS = [');
  ok(at >= 0, '找到导出字段表');
  const end = APP.indexOf('\n];', at) + 3;
  const block = APP.slice(at, end);
  ok(!/CONTENT_COLUMNS|contentHiddenColumns|hidden/.test(block), '导出字段表不引用维度显示状态（隐藏不影响导出）');
  ['标题', '账号', '平台', '播放量', '点赞', '评论', '分享'].forEach(label => {
    ok(block.includes(`"label": "${label}"`), `导出字段仍保留「${label}」`, label);
  });
  console.log('  ✓ 导出：字段表与表格维度解耦，隐藏列不影响导出');
}

/* ---------------- 运行 ---------------- */

console.log('[内容与流量 · 表格维度显示]');
metadataTests();
readTests();
widthTests();
commitTests();
exportTests();
console.log('\n结果：' + pass + ' 项通过');
