'use strict';
/**
 * 拟人输入（RPA）回归测试 —— 真实 Edge + 本地 fixture，不登录任何账号、不发真实请求
 *
 * 背景（风控审计-2026-11-07.md:172）：正文原来用 keyboard.insertText 一次性灌入，
 * 编辑器侧 keydown 计数恒为 0。真人打 300 字会留下约 300 次 keydown，机器留 0 次 ——
 * 这个差值本身就是「非人工」的确定性证据。lib/rpa.js 的三级降级链（keydown →
 * 逐字符 insertText → 整段 insertText）只有在**真浏览器**里才能验证：
 * CDP 派发按键在不同内核/不同元素上的行为完全不一样，纯 mock 测不出真伪。
 *
 * 这个用例锁八件事：
 *   1) 200~300 字混排（中文 + ASCII + emoji + 换行）回读完全一致，并打印实际挡位与 keydown 数
 *   2) keydown 计数 > 字符数 × 0.9（证明确实是逐字符真按键，不是整段灌入）
 *   3) 相邻字符间隔最小值 >= typeDelay[0] - 15，且去重后 > 5 个不同取值（不是恒定延时），
 *      并打印 min / 中位 / max 让"节奏"可复核
 *   4) beforeinput 的 inputType 里不出现 insertFromPaste（不能退化成粘贴语义）
 *   5) forceMode:'char-insert' 时走 LV2 且回读一致；forceMode:'bulk-insert' 时走 LV3 且回读一致
 *   6) input / textarea 也拟人输入且回读一致
 *   7) 鼠标点击 5 次，至少 4 次落点偏离元素几何中心 ±10% 区域（打印 5 组相对偏移）
 *   8) rpa.enabled 为假时 fillEditorField 仍返回 'fill'（vm + 桩 locator，纯逻辑，不开浏览器）
 *   9) 图文链 fillField：未启用时 contenteditable 仍走 click + insertText（原逻辑一字未动）
 *  10) 平台开关：只有 xiaohongshu 带 rpa 且 enabled 为真
 *
 * 跑法：node scripts/test-rpa-type.js   （失败退出码 1）
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const rpa = require(path.join(ROOT, 'lib/rpa.js'));
const browserMod = require(path.join(ROOT, 'lib/browser.js'));
const { fillDetail } = require(path.join(ROOT, 'lib/publish-common.js'));
const platforms = require(path.join(ROOT, 'lib/platforms.js'));

let pass = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  pass += 1;
  console.log('  ✓ ' + msg);
};
const section = (t) => console.log('\n' + t);

/* ---------------- fixture 页面 ---------------- */

/**
 * 页面上装三类计数器：keydown（含时间戳，用来算相邻间隔）、beforeinput（inputType）、
 * mousedown（落点坐标）。全部是只读监听，不改 DOM —— 改文本才算"买通"，计数不算。
 */
const FIXTURE = `<!doctype html><meta charset="utf-8">
<style>
  body { margin: 0; font: 14px/1.6 sans-serif; }
  #ed { width: 640px; height: 220px; border: 1px solid #ccc; margin: 8px; }
  #in, #ta { width: 640px; margin: 8px; }
  #btn { width: 160px; height: 44px; margin: 8px; }
</style>
<div id="ed" contenteditable="true"></div>
<input id="in" type="text">
<textarea id="ta" rows="4"></textarea>
<button id="btn">点我</button>
<script>
  window.__ev = { keydown: 0, keydownTs: [], beforeinput: [], mousedown: [] };
  document.addEventListener('keydown', () => {
    window.__ev.keydown += 1;
    window.__ev.keydownTs.push(performance.now());
  }, true);
  document.addEventListener('beforeinput', (e) => { window.__ev.beforeinput.push(String(e.inputType)); }, true);
  document.addEventListener('mousedown', (e) => { window.__ev.mousedown.push([e.clientX, e.clientY]); }, true);
  window.__reset = () => {
    window.__ev.keydown = 0; window.__ev.keydownTs = []; window.__ev.beforeinput = []; window.__ev.mousedown = [];
  };
</script>`;

/* 200~300 字混排：中文 + ASCII + emoji + 换行，覆盖代理对与 Enter 两种特殊路径 */
const BLOCK = '小红书图文笔记正文混排测试。Hello World 2026 拟人输入 v1。emoji 😀🚗🎉 与数字 12345。\n第二段落：标点，句号。混合 ABC xyz 结束。';
const LONG_TEXT = BLOCK.repeat(3);

/* ---------------- [8] 用到的 vm 装载器（不开浏览器） ---------------- */

/**
 * 只装载 lib/publish.js，用它导出的 fillEditorField 做纯逻辑测试。
 * 依赖白名单是刻意的：publish.js 顶层 require 就这几个，多挂一个依赖会让这里
 * 直接抛 "Unexpected dependency"（和 scripts/test-distribute-continuation.js 同一套思路）。
 */
function loadEngine(rpaStub, warnings) {
  const deps = {
    fs,
    path,
    './store': { DATA_DIR: 'fixture', PROFILES_DIR: 'fixture' },
    './browser': { EXEC: { path: '' }, open: async () => { throw new Error('fixture：本用例不该开浏览器'); } },
    './rpa': rpaStub,
    './cover-upload': { markVideoInput: async () => {}, waitForReady: async () => ({ ready: false }) },
    './cover-derive': { deriveCover: async (src) => ({ path: src, derived: false, reason: 'fixture' }) },
    './platforms': { getPlatform: () => ({}) },
    './publish-entry': { enterPublishPage: async () => ({ ok: true }), routeMatches: () => false },
    './declaration': { fillDeclaration: async () => ({ ok: true }) },
    './video-upload-queue': { concurrency: 1, createUploadQueue: () => ({ enqueue: async () => ({}) }) },
    './video-upload': { waitForUploadComplete: async () => ({ state: 'ready' }) },
    '../public/cover-resolve': { resolve: () => ({}) },
    './publish-common': require(path.join(ROOT, 'lib/publish-common.js')),
    './page-risk': require(path.join(ROOT, 'lib/page-risk.js')),
    './weibo-form': { fillRequired: async () => ({ ok: true }) },
    './yiche-form': { fillRequired: async () => ({ ok: true }) },
  };
  const sandbox = {
    module: { exports: {} },
    __dirname: path.join(ROOT, 'lib'),
    console: { log: () => {}, warn: (...args) => warnings.push(args.join(' ')), error: () => {} },
    require(id) {
      if (!(id in deps)) throw new Error('Unexpected dependency: ' + id);
      return deps[id];
    },
    setTimeout: (fn) => { queueMicrotask(fn); return 1; },
    clearTimeout: () => {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'lib/publish.js'), 'utf8'), sandbox, { filename: 'lib/publish.js' });
  return sandbox.module.exports;
}

/** 桩页面：locator 一定命中、可编辑；evaluate 支持 publish.js 的读回口径 */
function stubPage(initial = '') {
  const state = { value: initial, fills: 0, selectorCalls: 0 };
  const el = {
    tagName: 'DIV',
    get innerText() { return state.value; },
  };
  const loc = {
    first() { return this; },
    nth() { return this; },
    count: async () => 1,
    isVisible: async () => true,
    isEditable: async () => true,
    evaluate: async (fn) => fn(el),
    fill: async (text) => { state.value = text; state.fills += 1; },
  };
  const page = {
    isClosed: () => false,
    waitForTimeout: async () => {},
    locator: () => { state.selectorCalls += 1; return loc; },
    __state: state,
  };
  return page;
}

/** 桩 locator：图文链的 fillField 需要 evaluate（判 tag）/ fill / click / page().keyboard */
function stubLoc(tag) {
  const state = { fills: 0, clicks: 0, inserts: [], value: '' };
  const el = { tagName: tag.toUpperCase() };
  const loc = {
    evaluate: async (fn) => fn(el),
    fill: async (text) => { state.value = text; state.fills += 1; },
    click: async () => { state.clicks += 1; },
    page: () => ({ keyboard: { insertText: async (text) => { state.value = text; state.inserts.push(text); } } }),
  };
  return { loc, state };
}

/**
 * lib/publish-image.js 只导出 runImageJob，fillField 是内部函数。
 * 这里在**内存里**给它补一行导出再跑（生产代码不动），否则图文链的拟人分支没有覆盖。
 */
function loadImageEngine(rpaStub) {
  const deps = {
    fs,
    path,
    './store': { DATA_DIR: 'fixture', PROFILES_DIR: 'fixture' },
    './browser': { EXEC: { path: '' } },
    './rpa': rpaStub,
    './platforms': { getPlatform: () => ({}) },
    './publish-entry': { enterPublishPage: async () => ({ ok: true }) },
    './declaration': { fillDeclaration: async () => ({ ok: true }) },
    './publish-common': require(path.join(ROOT, 'lib/publish-common.js')),
  };
  const sandbox = {
    module: { exports: {} },
    __dirname: path.join(ROOT, 'lib'),
    console: { log: () => {}, warn: () => {}, error: () => {} },
    require(id) {
      if (!(id in deps)) throw new Error('Unexpected dependency: ' + id);
      return deps[id];
    },
    setTimeout: (fn) => { queueMicrotask(fn); return 1; },
    clearTimeout: () => {},
  };
  const src = fs.readFileSync(path.join(ROOT, 'lib/publish-image.js'), 'utf8') +
    '\nmodule.exports.fillField = fillField;\n';
  vm.runInNewContext(src, sandbox, { filename: 'lib/publish-image.js' });
  return sandbox.module.exports;
}

/* ---------------- 主流程 ---------------- */

(async () => {
  const execPath = (browserMod.EXEC && browserMod.EXEC.path) || '';
  ok(!!execPath, '找到本机内核：' + execPath);
  const launched = await chromium.launch({ executablePath: execPath, headless: true, args: ['--no-sandbox'] });
  const browser = launched;
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    await page.setContent(FIXTURE);

    const ed = page.locator('#ed');
    const input = page.locator('#in');
    const textarea = page.locator('#ta');
    const TAKE = { typeDelay: [45, 130], thinkEvery: [8, 16], thinkPause: [280, 900] };

    section('[1] contenteditable 混排长文（中文 + ASCII + emoji + 换行）');
    const chars = Array.from(LONG_TEXT).length;
    ok(chars >= 200 && chars <= 300, '用例文本长度 ' + chars + ' 字（要求 200~300）');
    const r1 = await rpa.humanType(page, ed, LONG_TEXT, TAKE);
    console.log('  → mode=' + r1.mode + ' chars=' + r1.chars + ' keydowns=' + r1.keydowns +
      ' elapsed=' + (r1.elapsed / 1000).toFixed(1) + 's cleared=' + r1.cleared);
    const back1 = await rpa.readText(ed);
    ok(back1 === LONG_TEXT, '回读与写入完全一致（' + Array.from(back1).length + ' 字）');
    ok(r1.mode === 'keydown', '未降级：走 LV1 keydown（实际 ' + r1.mode + '）');

    section('[2] keydown 计数（证明是逐字符真按键，不是整段灌入）');
    const ev1 = await page.evaluate(() => window.__ev);
    ok(r1.keydowns > chars * 0.9,
      'humanType 自报 keydowns ' + r1.keydowns + ' > ' + chars + ' × 0.9 = ' + (chars * 0.9).toFixed(1));
    ok(ev1.keydown > chars * 0.9, '页面侧监听到的 keydown ' + ev1.keydown + ' 同样 > ' + (chars * 0.9).toFixed(1));

    section('[3] 输入节奏：不短于配置下限、且不是恒定值');
    const gaps = [];
    for (let i = 1; i < ev1.keydownTs.length; i += 1) gaps.push(Math.round(ev1.keydownTs[i] - ev1.keydownTs[i - 1]));
    const minGap = Math.min(...gaps);
    const maxGap = Math.max(...gaps);
    const sortedGaps = [...gaps].sort((a, b) => a - b);
    const medGap = sortedGaps[Math.floor(sortedGaps.length / 2)];
    const uniq = new Set(gaps).size;
    console.log('  → 间隔样本 ' + gaps.length + ' 个：min=' + minGap + 'ms 中位=' + medGap + 'ms max='
      + maxGap + 'ms，去重 ' + uniq + ' 种，前 10 个 ' + JSON.stringify(gaps.slice(0, 10)));
    ok(minGap >= TAKE.typeDelay[0] - 15,
      '最小间隔 ' + minGap + 'ms >= typeDelay[0](' + TAKE.typeDelay[0] + ') - 15');
    ok(uniq > 5, '间隔去重 ' + uniq + ' 种 > 5（不是恒定延时）');

    section('[4] beforeinput 不出现粘贴语义');
    const types = Array.from(new Set(ev1.beforeinput));
    ok(!types.includes('insertFromPaste'),
      'inputType 集合 ' + JSON.stringify(types) + ' 不含 insertFromPaste');

    section('[5] forceMode:char-insert 走 LV2');
    const r2 = await rpa.humanType(page, ed, '二级降级插入测试 LV2 😀', { ...TAKE, forceMode: 'char-insert' });
    console.log('  → mode=' + r2.mode + ' chars=' + r2.chars + ' keydowns=' + r2.keydowns +
      ' elapsed=' + (r2.elapsed / 1000).toFixed(1) + 's cleared=' + r2.cleared);
    ok(r2.mode === 'char-insert', '强制 LV2 时 mode 为 char-insert（实际 ' + r2.mode + '）');
    ok((await rpa.readText(ed)) === '二级降级插入测试 LV2 😀', 'LV2 回读一致（含 emoji）');

    /* LV3 保底必须**真跑一次浏览器**：vm 桩只能证明返回值字符串，证明不了整段 insertText
     * 真的落进编辑器。这条不通过就说明"保底不退化"是句空话。 */
    const LV3_TEXT = '保底整段插入 LV3 测试 🎉 内容要与原文完全一致';
    const r2b = await rpa.humanType(page, ed, LV3_TEXT, { ...TAKE, forceMode: 'bulk-insert' });
    console.log('  → forceMode:bulk-insert mode=' + r2b.mode + ' verified=' + r2b.verified
      + ' elapsed=' + (r2b.elapsed / 1000).toFixed(1) + 's');
    ok(r2b.mode === 'bulk-insert', '强制 LV3 时 mode 为 bulk-insert（实际 ' + r2b.mode + '）');
    ok(r2b.verified === true && (await rpa.readText(ed)) === LV3_TEXT,
      'LV3 保底不退化：回读与原文完全一致（' + Array.from(LV3_TEXT).length + ' 字）');

    section('[6] input / textarea 同样拟人输入');
    const r3 = await rpa.humanType(page, input, '标题拟人输入 ABC 123', TAKE);
    console.log('  → input mode=' + r3.mode + ' keydowns=' + r3.keydowns + ' elapsed=' + (r3.elapsed / 1000).toFixed(1) + 's');
    ok((await rpa.readText(input)) === '标题拟人输入 ABC 123', 'input 回读一致（mode=' + r3.mode + '）');
    ok(r3.keydowns > 0, 'input 上留下了 keydown 痕迹（' + r3.keydowns + ' 次）');
    const r4 = await rpa.humanType(page, textarea, '多行\n文本\ntextarea 场景', TAKE);
    console.log('  → textarea mode=' + r4.mode + ' keydowns=' + r4.keydowns + ' elapsed=' + (r4.elapsed / 1000).toFixed(1) + 's');
    ok((await rpa.readText(textarea)) === '多行\n文本\ntextarea 场景', 'textarea 回读一致（含换行，mode=' + r4.mode + '）');

    section('[7] 鼠标落点：5 次里至少 4 次偏离几何中心 ±10%');
    const btn = page.locator('#btn');
    await page.evaluate(() => window.__reset());
    const hits = [];
    for (let i = 0; i < 5; i += 1) {
      const box = await btn.boundingBox();
      const click = await rpa.humanClick(page, btn);
      hits.push({ box, click });
    }
    const clicks = await page.evaluate(() => window.__ev.mousedown);
    ok(clicks.length === 5, '页面收到 5 次 mousedown（实际 ' + clicks.length + '）');
    /* 相对偏移口径：(clientX - 中心) / 半宽，落点永远在框内所以 |d| <= 1；
     * 除以全局宽度会让阈值悄悄变严 2 倍，掩盖回归，所以这里按半宽算。 */
    const offsets = clicks.map(([x, y], i) => {
      const box = hits[i].box;
      return {
        dx: (x - (box.x + box.width / 2)) / (box.width / 2),
        dy: (y - (box.y + box.height / 2)) / (box.height / 2),
        at: x + ',' + y,
      };
    });
    offsets.forEach((o, i) => {
      console.log('    #' + (i + 1) + ' dx=' + o.dx.toFixed(3) + ' dy=' + o.dy.toFixed(3) + '（落点 ' + o.at + '）');
    });
    const offCenter = offsets.filter((o) => Math.abs(o.dx) > 0.1 || Math.abs(o.dy) > 0.1).length;
    ok(offCenter >= 4, '偏离几何中心 ±10% 的点击 ' + offCenter + '/5 >= 4');

    section('[8] rpa 未启用时 fillEditorField 仍返回 fill（vm + 桩 locator，不开浏览器）');
    const warnings = [];
    const calls = [];
    let stubMode = 'keydown';
    const stubRpa = {
      humanType: async (stubPageArg, loc, text, opts) => {
        calls.push({ opts, text });
        await loc.fill(text);
        return { mode: stubMode, chars: Array.from(text).length, elapsed: 41250, keydowns: 312, cleared: 'already-empty' };
      },
    };
    const engine = loadEngine(stubRpa, warnings);
    ok(typeof engine.fillEditorField === 'function', 'vm 装载出 fillEditorField');

    const pageOff = stubPage();
    const howOff = await engine.fillEditorField(pageOff, ['div[contenteditable="true"]'], '正文内容 ABC', undefined,
      { rpa: { enabled: false, typeDelay: [45, 130] } });
    ok(howOff === 'fill', "rpa.enabled 为假 → 返回 'fill'（实际 " + howOff + '）');
    ok(calls.length === 0, 'rpa.enabled 为假时一次都没有调用 humanType');
    ok(pageOff.__state.fills === 1, '仍然只有一次 field.fill（实际 ' + pageOff.__state.fills + ' 次）');

    const report = {};
    const pageOn = stubPage();
    const howOn = await engine.fillEditorField(pageOn, ['div[contenteditable="true"]'], '正文内容 ABC', undefined,
      { rpa: { enabled: true, typeDelay: [45, 130], thinkEvery: [8, 16], thinkPause: [280, 900] }, report });
    ok(howOn === 'human:keydown', "rpa.enabled 为真 → 返回 'human:keydown'（实际 " + howOn + '）');
    ok(calls.length === 1, '只调用了一次 humanType（重试闭环没有多打一遍）');
    ok(JSON.stringify(calls[0].opts.typeDelay) === JSON.stringify([45, 130]),
      '平台 rpa 配置整包传给了 humanType（typeDelay=' + JSON.stringify(calls[0].opts.typeDelay) + '）');
    ok(report.keydowns === 312 && report.elapsed === 41250, 'report 出参收到 keydowns/elapsed（' + JSON.stringify(report.keydowns) + '/' + report.elapsed + '）');
    ok(fillDetail(howOn, report) === ' · 拟人输入(keydown) 用时 41s，312 次按键',
      'steps detail 片段：' + fillDetail(howOn, report));

    stubMode = 'bulk-insert';
    const pageDeg = stubPage();
    const howDeg = await engine.fillEditorField(pageDeg, ['div[contenteditable="true"]'], '降级路径测试', undefined,
      { rpa: { enabled: true } });
    ok(howDeg === 'human:bulk-insert', "降级时返回值显式带出挡位（实际 " + howDeg + '）');
    ok(warnings.length === 1 && warnings[0].includes('bulk-insert'),
      '降级到 bulk-insert 时有显式 warn：' + (warnings[0] || '(无)').slice(0, 60) + '…');

    section('[9] 图文链 fillField：启用时 input 框也拟人输入，未启用时原逻辑不变');
    const imgCalls = [];
    const imageEngine = loadImageEngine({
      humanType: async (imagePage, loc, text, opts) => {
        imgCalls.push({ opts, text });
        await loc.fill(text);
        return { mode: 'keydown', chars: Array.from(text).length, elapsed: 21000, keydowns: 200, cleared: 'already-empty' };
      },
    });
    ok(typeof imageEngine.fillField === 'function', 'vm 装载出 fillField（源码追加导出，不改生产文件）');

    const offInput = stubLoc('input');
    ok((await imageEngine.fillField(offInput.loc, '标题', { rpa: { enabled: false } })) === 'fill',
      "未启用 + input → 'fill'");
    ok(offInput.state.fills === 1 && imgCalls.length === 0, '未启用时不调用 humanType，仍走一次 fill');
    const offDiv = stubLoc('div');
    ok((await imageEngine.fillField(offDiv.loc, '正文', { rpa: { enabled: false } })) === 'insertText',
      "未启用 + contenteditable → 'insertText'（原逻辑一字未动）");
    ok(offDiv.state.clicks === 1 && offDiv.state.inserts.length === 1, '原逻辑仍是 click + insertText');

    const onInput = stubLoc('input');
    const imgReport = {};
    ok((await imageEngine.fillField(onInput.loc, '标题 ABC', { rpa: { enabled: true, typeDelay: [45, 130] }, report: imgReport })) === 'human:keydown',
      "启用 + input → 'human:keydown'（input 框同样要拟人输入）");
    ok(imgCalls.length === 1 && imgCalls[0].opts.typeDelay[0] === 45, 'rpa 配置整包传给 humanType');
    ok(imgReport.keydowns === 200 && imgReport.elapsed === 21000, 'report 出参可用（图文 steps 也能显示挡位）');
    const onDiv = stubLoc('div');
    ok((await imageEngine.fillField(onDiv.loc, '正文', { rpa: { enabled: true } })) === 'human:keydown',
      "启用 + contenteditable → 'human:keydown'");

    section('[10] 平台开关：rpa 只在 xiaohongshu 上开');
    const xhs = platforms.getPlatform('xiaohongshu');
    ok(!!(xhs && xhs.rpa && xhs.rpa.enabled === true), 'xiaohongshu.rpa.enabled === true');
    const withRpa = platforms.PLATFORMS.filter((p) => p && p.rpa).map((p) => p.id);
    ok(withRpa.length === 1 && withRpa[0] === 'xiaohongshu',
      '全部 ' + platforms.PLATFORMS.length + ' 个平台里只有 xiaohongshu 带 rpa（实际 [' + withRpa.join(', ') + ']）');

    console.log('\n通过 ' + pass + ' 项');
    console.log('PASS: human typing keeps keydown traces, human rhythm and off-center clicks on real Edge (' +
      r1.keydowns + ' keydowns / ' + chars + ' chars / mode=' + r1.mode + ')');
  } finally {
    await browser.close().catch(() => {});
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
