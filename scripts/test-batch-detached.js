'use strict';
/**
 * 批次台「拖成独立窗口」静态回归（纯读文件，不起服务、不开窗口）
 *
 * 背景：浏览器不允许把页面里的 DOM 直接拖成系统窗口（能拖的只有标签页），
 * 所以我们做的是等价物——提前准备好 /batch.html，拖动标题栏把指针甩出视口时
 * 在那个瞬间（用户手势内，躲弹窗拦截）window.open 打开它。为了不让两份标记漂移，
 * 这里逐字比对 public/index.html 与 public/batch.html 的标记块，并检查两边配套的
 * 按钮 / CSS / 交互函数都还在。
 *
 * 跑法：node scripts/test-batch-detached.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log('  ✓ ' + msg);
  } else {
    fail++;
    console.log('  ✗ ' + msg);
    process.exitCode = 1;
  }
};
const section = (t) => console.log('\n' + t);

const START = '<!-- batch-window:start -->';
const END = '<!-- batch-window:end -->';

/** 取出 start/end 之间（含标记本身）的那段标记；找不到返回 null */
function sliceBlock(html) {
  const start = html.indexOf(START);
  const end = html.indexOf(END);
  if (start < 0 || end < 0 || end < start) return null;
  return html.slice(start, end + END.length);
}

/** 根节点 class 是两份文件唯一允许的差异：把 detached / hidden 归一化掉再比 */
function normalize(block) {
  return block
    .replace(/class="batch-window[^"]*"/, 'class="batch-window"')
    .replace(/\r\n/g, '\n')
    .trim();
}

/** 找出第一处不同的行，比对失败时打印，省得两边人工翻 */
function firstDiff(a, b) {
  const la = a.split('\n');
  const lb = b.split('\n');
  const max = Math.max(la.length, lb.length);
  for (let i = 0; i < max; i++) {
    if (la[i] !== lb[i]) {
      return '第 ' + (i + 1) + ' 行不同\n    index: ' + JSON.stringify(la[i]) + '\n    batch: ' + JSON.stringify(lb[i]);
    }
  }
  return '内容相同（不应该走到这里）';
}

// ------------------------------------------------ [1] 独立页面存在且自成一体
section('[1] public/batch.html 独立页面');
const batchPagePath = 'public/batch.html';
ok(exists(batchPagePath), batchPagePath + ' 存在');
const page = exists(batchPagePath) ? read(batchPagePath) : '';

ok(/<body class="batch-standalone">/.test(page), 'body 带 batch-standalone（整页只有这一块面板，不套浮层）');
ok(/<div class="batch-window detached" id="batchWindow"/.test(page), '根节点是 .batch-window.detached（不是 hidden）');
ok(!/class="batch-window[^"]*hidden/.test(page), '根节点不带 hidden（打开页面即展开）');
ok(/<link rel="stylesheet" href="styles.css" \/>/.test(page), '引了 styles.css（设计变量 --panel/--brand 都在里面）');
ok(/<link rel="stylesheet" href="batch-window\.css" \/>/.test(page), '引了 batch-window.css');
ok(!/<script src="app\.js"><\/script>/.test(page), '没有引 app.js（那 5000 行是操作台本体，独立页不需要）');
ok(/<script src="batch-window\.js"><\/script>/.test(page), '引了 batch-window.js（同一个脚本两套行为）');
ok(page.indexOf('window.toast') >= 0 && page.indexOf('window.toast') < page.indexOf('batch-window.js'), 'toast 垫片在 batch-window.js 之前（notify 拿不到 W.toast 就只打 console）');
ok(/<div class="toasts" id="toasts"><\/div>/.test(page), '有 #toasts 容器，notify 才看得见');
ok(/id="batchDetach"/.test(page) && /id="batchReturn"/.test(page), '两个新按钮的标记跟着标记块一起搬过来了');

// ------------------------------------------------ [2] 两份标记块不许漂移
section('[2] index.html / batch.html 标记块逐字一致');
const indexHtml = read('public/index.html');
const indexBlock = sliceBlock(indexHtml);
const pageBlock = sliceBlock(page);
ok(!!indexBlock, 'index.html 里有 batch-window:start/end 标记');
ok(!!pageBlock, 'batch.html 里有 batch-window:start/end 标记');
ok(indexHtml.split(START).length - 1 === 1 && indexHtml.split(END).length - 1 === 1, 'index.html 里标记各出现一次');
ok(page.split(START).length - 1 === 1 && page.split(END).length - 1 === 1, 'batch.html 里标记各出现一次');
if (indexBlock && pageBlock) {
  const a = normalize(indexBlock);
  const b = normalize(pageBlock);
  ok(a === b, a === b ? '标记块一致（归一化根节点 class 后逐字相同）' : '标记块不一致：' + firstDiff(a, b));
  ok(/^<!-- batch-window:start -->/
    .test(a) && /<!-- batch-window:end -->$/.test(a), '标记块首尾就是 start/end 注释，没有夹带别的内容');
  ok(/class="batch-window"/.test(a) && !/batch-window detached/.test(a), '归一化后根节点只剩 batch-window（说明唯一差异确实是 class）');
}

// ------------------------------------------------ [3] 样式：内嵌 / 独立两套形态
section('[3] batch-window.css');
const css = read('public/batch-window.css');
ok(/\.batch-window\.detached \{/.test(css), '.batch-window.detached 有独立规则');
ok(/height: 100%/.test(css) && /border-radius: 0/.test(css), '独立窗口铺满且去掉浮层阴影/圆角');
ok(/\.batch-window\.detached \.batch-head \{ cursor: default; \}/.test(css), '独立窗口里标题栏不再是拖动手柄');
ok(/\.batch-window\.detached #batchDetach,[\s\S]{0,120}\.batch-resize \{ display: none; \}/.test(css), '独立窗口隐藏 ⧉ / 收起 / 缩放手柄');
ok(/\.batch-window:not\(\.detached\) #batchReturn \{ display: none; \}/.test(css), '内嵌小窗隐藏 ↩（它只在独立窗口里有意义）');
ok(/@media \(max-width: 900px\) \{\s*\.batch-window:not\(\.detached\) \{/.test(css), '窄屏强制全屏规则只作用于内嵌小窗（否则会把独立窗又按视口尺寸框住）');
ok(/\.batch-detach-hint \{/.test(css) && /\.batch-detach-hint\.armed \{/.test(css), '拖出提示药丸有常态与 armed 两态');
ok(/\.batch-detach-hint\.hidden \{ display: none; \}/.test(css), '提示药丸能收起来');
ok(/body\.batch-standalone \{ display: block; overflow: hidden;/.test(css), '独立页的 body 不再是操作台的 flex 布局');

// ------------------------------------------------ [4] 交互脚本
section('[4] batch-window.js 独立窗口逻辑');
const js = read('public/batch-window.js');
ok(/let DETACHED = false;/.test(js), '有 DETACHED 开关');
ok(/DETACHED = el\.win\.classList\.contains\('detached'\);/.test(js), '按根节点 class 判定当前是不是独立窗口');
ok(/function initDrag\(\) \{[\s\S]{0,180}if \(DETACHED \|\| !head\) return;/.test(js), '拖动只在内嵌小窗里生效');
ok(/function initResize\(\) \{[\s\S]{0,160}if \(DETACHED \|\| !handle\) return;/.test(js), '缩放只在内嵌小窗里生效');
ok(/if \(DETACHED\) return;/.test(js), '收起（toggleMinimize）在独立窗口里是空操作');
ok(/if \(DETACHED\) return;   \/\/ 独立窗口铺满视口/.test(js), 'resize 回夹在独立窗口里跳过');
ok(/if \(event\.key === 'Escape' && !DETACHED/.test(js), 'Escape 不会把独立窗口关掉（关窗走 ✕ 并先落盘）');
ok(/if \(saved\.open && !DETACHED\) openWindow\(false\);/.test(js), '独立窗口启动时不再走内嵌小窗的 open 流程');

ok(/function pointerOutside\(event\)/.test(js), '有「指针是否在视口外」的判定');
ok(/x < 0 \|\| y < 0 \|\| x > W\.innerWidth \|\| y > W\.innerHeight/.test(js), '视口判定四个方向都算');
ok(/drag\.outside = pointerOutside\(event\);/.test(js), '拖动过程中实时标记「已经甩出视口」');
ok(/const shouldDetach = drag\.outside \|\| \(event && event\.type === 'pointerup' && pointerOutside\(event\)\)/.test(js), '松手时视口外 → 脱出（up 时也重新判定，兼容只在 up 更新坐标的浏览器）');
ok(/if \(shouldDetach\) \{ openDetached\(\{ restore \}\); return; \}/.test(js), '脱出走 openDetached()');
ok(/before: \{ left: win\.style\.left, top: win\.style\.top, width: win\.style\.width, height: win\.style\.height \}/.test(js), '按下指针那一刻记下原位（被拦截时好退回去）');
ok(/if \(!popup\) \{[\s\S]{0,400}win\.style\.left = restore\.left/.test(js), '被弹窗拦截时把面板放回原位（不留在视口边上）');
ok(/head\.addEventListener\('pointercancel'/.test(js), 'pointercancel 单独处理');
ok(/function showDetachHint\(armed\)/.test(js) && /松手：变成独立窗口/.test(js), '提示药丸文案会随 armed 变化');
ok(!/pointercancel[\s\S]{0,80}openDetached\(\)/.test(js), 'pointercancel（Esc / 触摸被打断）不会误触发脱出');

const openFn = js.slice(js.indexOf('function openDetached('), js.indexOf('function returnToInline('));
ok(openFn.length > 200, '找得到 openDetached 函数体');
ok(/W\.open\('\/batch\.html', 'AccountHub-batch', features\)/.test(openFn), '用 window.open 开 /batch.html，窗口名固定（重复点只换焦点不开第二个）');
ok(!/await|setTimeout\(/.test(openFn.slice(0, openFn.indexOf('W.open('))), 'W.open 之前没有 await/setTimeout（必须在用户手势里同步调用，否则被弹窗拦截）');
ok(/独立窗口被浏览器拦截了/.test(openFn), '被拦截时给的是可执行的提示（允许弹窗 / 直接开 /batch.html）');
ok(/notify\('批次台已移到独立窗口/.test(openFn), '脱出成功后告知怎么收回来');
ok(/closeWindow\(\);   \/\/ 内嵌小窗收起/.test(openFn), '脱出后收起内嵌小窗（同一批次不要两个编辑器）');

ok(/const CHANNEL_NAME = 'ah-batch-window';/.test(js), '有跨窗口通道名');
ok(/new W\.BroadcastChannel\(CHANNEL_NAME\)/.test(js), '用 BroadcastChannel 通知对面（不共享内存，只能靠消息）');
ok(/function broadcastChange\(\)/.test(js) && js.split('broadcastChange(); return json;').length - 1 === 2, '写操作成功后广播 changed（apiJson 的非 GET 分支 + apiUpload 各一处）');
ok(/const method = String\(\(opts && opts\.method\) \|\| 'GET'\)\.toUpperCase\(\);[\s\S]{0,120}if \(method === 'GET'\) return request;/.test(js), 'GET 不广播（拉清单不该触发对面刷新）');
ok(/function pingPeer\(timeoutMs\)/.test(js), '有 ping/pong 探活（刷新过页面后 popup 引用就没了）');
ok(/const DETACHED_FLAG = 'ah\.batchDetached\.v1';/.test(js), '用 localStorage 标记「独立窗口还开着」');
ok(/DETACHED_MAX_AGE = 12 \* 3600e3/.test(js), '标记有 12 小时过期（否则崩掉的窗口会把启动器永久锁死）');
ok(/case 'return':/.test(js) && /case 'closed':/.test(js), '通道处理「收回」和「已关闭」两种消息');

ok(/function flushPendingSaves\(\) \{[\s\S]{0,900}return pending;/.test(js), 'flushPendingSaves 返回在飞的 promise（关窗要等它们）');
ok(/function closeDetachedWindow\(\) \{[\s\S]{0,400}await Promise\.all\(flushPendingSaves\(\)\)/.test(js), '关独立窗之前先等自动保存落地');
ok(/function setupDetachedPage\(\)/.test(js) && /if \(DETACHED\) setupDetachedPage\(\);/.test(js), '独立窗口启动时走 setupDetachedPage');
ok(/pagehide[\s\S]{0,200}setDetachedFlag\(false\)/.test(js), 'pagehide 时清标记（直接关窗口也算）');
ok(/el\.detach = q\('#batchDetach'\);/.test(js) && /el\.ret = q\('#batchReturn'\);/.test(js), 'boot 里取了两个新按钮');
ok(/S\.el\.detach\.addEventListener\('click', openDetached\)/.test(js), '⧉ 点击直接脱出（不用非得拖动）');
ok(/S\.el\.ret\.addEventListener\('click', returnToInline\)/.test(js), '↩ 点击收回内嵌小窗');
ok(/detach: \(\) => openDetached\(\),/.test(js), 'W.BatchWindow 暴露 detach()');
ok(/if \(DETACHED\) document\.title = /.test(js), '独立窗口标题带上批次名');

// ------------------------------------------------ [5] 操作台那边的入口
section('[5] public/index.html 入口');
ok(/id="batchDetach" type="button"/.test(indexHtml), '#batchDetach 按钮在头部工具栏里');
ok(/id="batchReturn" type="button"/.test(indexHtml), '#batchReturn 按钮在头部工具栏里');
ok(/title="在独立窗口打开（也可以把标题栏拖出浏览器窗口）"/.test(indexHtml), '⧉ 的 title 说明了两种用法');
ok(/<script src="batch-window\.js"><\/script>/.test(indexHtml), '操作台仍然引 batch-window.js');

// ------------------------------------------------ [6] 服务端能直出独立页
section('[6] server.js 静态直出');
const server = read('server.js');
ok(/express\.static\(path\.join\(__dirname, 'public'\), \{ extensions: \['html'\] \}\)/.test(server), 'public/ 挂载在根路径且自动补 .html（/batch.html 无需额外路由）');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
