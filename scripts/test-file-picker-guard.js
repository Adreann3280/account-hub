'use strict';
/**
 * 文件选择框护栏 —— public/app.js 的 openFilePicker()
 *
 * 背景：分发界面"有时候点添加图片，系统文件管理器不出来"。浏览器对 file picker 请求
 * 是**静默失败**的：重复请求（上一个框还挂着）、调用栈里没有用户激活、指向已被重建
 * 或摘掉的节点、页面不在前台 —— 全都既不弹窗也不报错。原代码各处直接
 * `input.click()`，既没有重入保护，也没有任何失败反馈，所以用户只能看到"点了没反应"。
 *
 * 这个用例锁住三件事：
 *   1) 全站只有一个打开选择框的入口，且所有入口（封面槽/文章封面/Word 导入/批量队列/
 *      选择区空白点击）都收口到它，不再有裸 click()；
 *   2) 它的行为契约：重复点击只发一次请求、change/cancel 后解锁、脱离文档或禁用时
 *      不发请求并给出可读提示、showPicker() 被拒时回落 click()；
 *   3) 界面上给了不依赖"点中原生按钮那一小块热区"的显式入口。
 *
 * 不依赖浏览器，进默认回归组：
 *   node scripts/test-file-picker-guard.js
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const app = read('public/app.js');
const html = read('public/index.html');
const batch = read('public/dist-batch.js');

const checks = [];
function ok(name, pass, detail = '') {
  checks.push({ name, pass: !!pass, detail });
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? '  —— ' + detail : ''}`);
}

/* ---------------- 1. 静态：入口收口 ---------------- */
console.log('· 静态检查（入口收口）');

ok('app.js 定义了唯一入口 openFilePicker', /function openFilePicker\(target, opts = \{\}\)/.test(app));

const showPickerCalls = (app.match(/input\.showPicker\s*\(/g) || []).length;
ok('showPicker() 只在入口里出现一次', showPickerCalls === 1, `实际 ${showPickerCalls} 处`);

// 注释里会写到 input.click()，只查真正的代码
const appCode = app.replace(/\/\*[\s\S]*?\*\//g, '');
const rawInputClicks = (appCode.match(/[^.\w]input\.click\(\)/g) || []).length;
const guardedInputClicks = (appCode.match(/try \{ input\.click\(\); \}/g) || []).length;
ok('app.js 没有裸 input.click()', rawInputClicks === guardedInputClicks && guardedInputClicks >= 1,
  `裸 ${rawInputClicks} 处 / try 包裹 ${guardedInputClicks} 处`);
ok('app.js 不再有 coverInput(slot).click()', !/coverInput\([^)]*\)\.click\(\)/.test(app));
ok('app.js 不再有 $(\'#distWordFile\').click()', !/\$\(['"]#distWordFile['"]\)\.click\(\)/.test(app));
ok('dist-batch.js 不再有 fileInput.click()', !/fileInput\.click\(\)/.test(batch));

ok('封面槽两个入口都走 openFilePicker', (app.match(/openFilePicker\(coverInput\(slot\)/g) || []).length >= 2);
ok('封面槽有显式「选择图片」按钮（data-cover-pick 分支）', /\[data-cover-pick\]/.test(app));
ok('index.html 两个槽都有 data-cover-pick', /data-cover-pick="portrait"/.test(html) && /data-cover-pick="landscape"/.test(html));
ok('文章平台封面走 openFilePicker', /openFilePicker\(input, \{ label: '文章封面图片' \}\)/.test(app));
ok('Word 导入走 openFilePicker', /openFilePicker\('#distWordFile'/.test(app));
ok('批量队列「添加」走 openFilePicker', /openFilePicker\(fileInput, \{ label: '队列文件' \}\)/.test(batch));
ok('批量队列拖放区走 openFilePicker', /openFilePicker\(fileInput, \{ label: '队列文件', quiet: true \}\)/.test(batch));
ok('批量队列拖放区支持键盘（role=button 必须有 Enter/Space）',
  /#distBatchDrop[\s\S]{0,400}keydown[\s\S]{0,200}Enter/.test(batch));

// 图片/视频选择区的整块兜底热区：只接"没点到原生控件"的空白点击，避免一次点击弹两次
ok('图片选择区有整块兜底热区', /'#distImageBox', '#distImages'/.test(app) && /'#distVideoBox', '#distVideo'/.test(app));
const fallbackBlock = (app.match(/\[[\s\S]{0,240}'#distImageBox', '#distImages'[\s\S]{0,600}/) || [''])[0];
ok('兜底热区排除原生控件（不会和输入框重复弹）',
  /closest\('input, label, button, a, video, #distImagesPreview, #distVideoPreview'\)/.test(fallbackBlock));

/* ---------------- 2. 行为：抽出 openFilePicker 真跑 ---------------- */
console.log('\n· 行为检查（vm 里跑真实实现）');

const START = '/* ---- 打开文件选择器：全站唯一入口';
const END = '/* ---- 封面超大自动压缩';
const from = app.indexOf(START);
const to = app.indexOf(END, from);
const src = from >= 0 && to > from ? app.slice(from, to) : '';

if (!src) {
  ok('能定位到 openFilePicker 源码块', false, '标记注释变了，需要同步本用例');
} else {
  function makeInput(patch = {}) {
    const input = new EventTarget();
    Object.assign(input, {
      tagName: 'INPUT',
      type: 'file',
      id: 'distImages',
      isConnected: true,
      disabled: false,
      clicks: 0,
      picks: 0,
      getAttribute: () => null,
      click() { this.clicks += 1; },
      showPicker() { this.picks += 1; },
    }, patch);
    return input;
  }

  function makeHarness(input) {
    const toasts = [];
    const warns = [];
    const sandbox = {
      console: { warn: (...args) => warns.push(args.map(String).join(' ')), log() {} },
      window: { focus() {} },
      document: {},
      toast: (msg, type) => { toasts.push({ msg, type }); return {}; },
      $: (sel) => (typeof sel === 'string' && sel === '#distImages' ? input : null),
      setTimeout,
      clearTimeout,
      WeakMap,
      Date,
      Event,
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(`${src}\n;globalThis.__api = { openFilePicker, pickerBusy };`, ctx);
    return { api: ctx.__api, toasts, warns };
  }

  // 2.1 连点两下：只发一次请求，第二次给出可读提示
  {
    const input = makeInput();
    const h = makeHarness(input);
    const first = h.api.openFilePicker(input);
    const second = h.api.openFilePicker(input);
    ok('第一次点击发起请求', first === true && input.picks + input.clicks === 1,
      `picks=${input.picks} clicks=${input.clicks}`);
    ok('连点第二下被重入保护挡住', second === false && input.picks + input.clicks === 1);
    ok('第二下提示"已经打开了"', h.toasts.some((t) => /已经打开了/.test(t.msg)));

    input.dispatchEvent(new Event('change'));
    const third = h.api.openFilePicker(input);
    ok('change 之后解锁（第二次点能再弹）', third === true && input.picks === 2);

    // 用户点取消（Chrome 113+ 的 cancel 事件）也要解锁，否则"取消一次以后就再也点不开"
    input.dispatchEvent(new Event('cancel'));
    const fourth = h.api.openFilePicker(input);
    ok('cancel 之后同样解锁', fourth === true && input.picks === 3);
  }

  // 2.2 quiet：重复点击不打扰（兜底热区用）
  {
    const input = makeInput();
    const h = makeHarness(input);
    h.api.openFilePicker(input, { label: '图片' });
    h.toasts.length = 0;
    const again = h.api.openFilePicker(input, { label: '图片', quiet: true });
    ok('quiet 模式重复点击不弹提示但仍拒绝', again === false && h.toasts.length === 0);
  }

  // 2.3 节点已被重建/摘掉：不发请求，明确告知"再点一次"
  {
    const input = makeInput({ isConnected: false });
    const h = makeHarness(input);
    const r = h.api.openFilePicker(input);
    ok('脱离文档的输入框不发请求', r === false && input.picks + input.clicks === 0);
    ok('脱离文档时提示刷新', h.toasts.some((t) => /刷新/.test(t.msg)));
  }

  // 2.4 禁用态
  {
    const input = makeInput({ disabled: true });
    const h = makeHarness(input);
    const r = h.api.openFilePicker(input);
    ok('禁用态不发请求', r === false && input.picks + input.clicks === 0);
    ok('禁用态提示不可用', h.toasts.some((t) => /不可用/.test(t.msg)));
  }

  // 2.5 showPicker() 被拒（display:none 的隐藏 input 会抛）→ 回落 click()，不能静默
  {
    const input = makeInput({ showPicker() { this.picks += 1; throw new DOMException('No user activation', 'NotAllowedError'); } });
    const h = makeHarness(input);
    const r = h.api.openFilePicker(input, { label: '文章封面图片' });
    ok('showPicker 被拒后回落 click()', r === true && input.picks === 1 && input.clicks === 1);
    ok('showPicker 被拒留下 [picker] 警告', h.warns.some((w) => /\[picker\]/.test(w) && /showPicker/.test(w)));
  }

  // 2.6 没有 showPicker 的浏览器（老 Safari / 内嵌 webview）也能用
  {
    const input = makeInput({ showPicker: undefined });
    const h = makeHarness(input);
    const r = h.api.openFilePicker(input);
    ok('无 showPicker 时直接用 click()', r === true && input.clicks === 1);
  }

  // 2.7 参数校验：选择器解析不到 / 不是文件输入
  {
    const input = makeInput();
    const h = makeHarness(input);
    ok('选择器解析不到返回 false', h.api.openFilePicker('#nope') === false);
    ok('非 input 元素返回 false', h.api.openFilePicker({ tagName: 'DIV', type: 'file' }) === false);
    ok('非 file 类型返回 false', h.api.openFilePicker({ tagName: 'INPUT', type: 'text' }) === false);
    ok('选择器能解析到输入框时正常工作', h.api.openFilePicker('#distImages') === true && input.picks === 1);
  }

  // 2.8 60s 兜底：两个事件都没来（对话框被系统挂到别的窗口后面）也不能永久锁死
  ok('有 60s 兜底解锁', /setTimeout\(release, 60000\)/.test(src));
}

/* ---------------- 汇总 ---------------- */
const failed = checks.filter((c) => !c.pass);
console.log('\n' + '─'.repeat(60));
console.log(`通过 ${checks.length - failed.length} / 失败 ${failed.length}`);
if (failed.length) {
  failed.forEach((f) => console.log('  ✗ ' + f.name + (f.detail ? '  ' + f.detail : '')));
}
// 2.1 里留下的 60s 兜底定时器会吊住进程，显式退出
process.exit(failed.length ? 1 : 0);
