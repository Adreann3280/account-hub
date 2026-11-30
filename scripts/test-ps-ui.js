'use strict';

/*
 * public/ps.html + public/ps.js 的静态断言：不启服务、不开浏览器，只读文件做字符串/正则检查。
 * 为什么用静态检查：服务端起 PS 要本机装好 Photoshop（这台机器上 PS 起不来），跑不了端到端；
 * 这些断言锁住的是「契约要求的东西有没有落到代码里」——接口路径、pointer 事件、openFilePicker、
 * 错误分支、混合模式映射，以及「真实服务端返回形状」那几条（对象 bounds、error 对象、
 * 写操作后重新 inspect、/api/ps/upload 上传口）。
 * 写法照 scripts/test-file-picker-guard.js；scripts/run-all.js 会自动收编（只看退出码）。
 */

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const checks = [];

function ok(name, pass, detail) {
  checks.push({ name: name, pass: !!pass, detail: detail || '' });
}

function read(relative) {
  try {
    return fs.readFileSync(path.join(root, relative), 'utf8');
  } catch (err) {
    return '';
  }
}

// 数一个片段出现了几次（用来做「恰好一次」这类断言）
function count(source, needle) {
  let total = 0;
  let index = source.indexOf(needle);
  while (index !== -1) {
    total += 1;
    index = source.indexOf(needle, index + needle.length);
  }
  return total;
}

/*
 * 取一个具名函数的函数体（从第一个 { 配平到对应的 }）。
 * ps.js 里没有模板字符串和带花括号的字符串字面量，所以简单配平就够用。
 */
function bodyOf(source, name) {
  const start = source.indexOf('function ' + name + '(');
  if (start === -1) return '';
  const braceStart = source.indexOf('{', start);
  if (braceStart === -1) return '';
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  return source.slice(braceStart);
}

const html = read('public/ps.html');
const js = read('public/ps.js');

const htmlLines = html ? html.split('\n').length : 0;
const jsLines = js ? js.split('\n').length : 0;

console.log('== 文件 ==');
console.log('   public/ps.html  ' + htmlLines + ' 行');
console.log('   public/ps.js    ' + jsLines + ' 行');
console.log('');

// ---------------- 1. 文件与页面骨架 ----------------
ok('public/ps.html 存在且非空', html.length > 500);
ok('public/ps.js 存在且非空', js.length > 2000);

ok('ps.html 引用 /styles.css（复用项目视觉，不引新样式表）', /<link[^>]+href="\/styles\.css"/.test(html));
ok('ps.html 用 <script src="/ps.js"> 引入逻辑（不内联大段脚本）', /<script[^>]+src="\/ps\.js"><\/script>/.test(html));
ok('ps.html 没有内联 <script> 块', !/<script(?![^>]*\bsrc=)[^>]*>/i.test(html));
ok('ps.html 没有外部 CDN（link/script/@import）',
  !/<(?:link|script)[^>]+(?:href|src)="https?:/i.test(html) && !/@import/.test(html));
ok('ps.js 没有外链资源（无 http/https URL）', !/https?:\/\//.test(js));
ok('ps.js 以 \'use strict\' 开头', /^'use strict';/m.test(js));
ok('ps.js 整体包在 IIFE 里（不污染全局）', /\(function \(\) \{/.test(js));

// ---------------- 2. 三栏结构 + 顶栏 + 引导卡 ----------------
ok('ps.html 有左侧图层树容器 #psLayerTree', /id="psLayerTree"/.test(html));
ok('ps.html 有中间画布 #psStage', /id="psStage"/.test(html));
ok('ps.html 有右侧属性面板 #psProps', /id="psProps"/.test(html));
ok('ps.html 复用 card / card-head 卡片结构',
  /class="card/.test(html) && /class="card-head"/.test(html));
ok('ps.html 复用 btn 按钮类', /class="btn btn-/.test(html));
ok('ps.html 复用 kpi-row / kpi / kpi-value', /kpi-row/.test(html) && /class="kpi"/.test(html) && /kpi-value/.test(html));
ok('ps.html 复用 tool-grid（模板列表容器）', /class="tool-grid/.test(html));

ok('顶栏有后端徽标 #psBackendBadge', /id="psBackendBadge"/.test(html));
ok('顶栏有「刷新」#psRefresh', /id="psRefresh"/.test(html));
ok('顶栏有「导出 PNG」#psExport', /id="psExport"/.test(html));
ok('顶栏有「打开 PSD」入口 #psOpenToggle + 路径输入 #psOpenPath',
  /id="psOpenToggle"/.test(html) && /id="psOpenPath"/.test(html));
ok('顶栏/画布显示文档名与尺寸（#psDocName / #psDocSize）',
  /id="psDocName"/.test(html) && /id="psDocSize"/.test(html));

ok('PS 不可用时有整页引导卡 #psGuide', /id="psGuide"/.test(html));
ok('引导卡有「重试连接」按钮 #psRetry',
  /id="psRetry"/.test(html) && /重试连接/.test(html));
ok('引导卡写了 AH_PS=mock 的演示后端用法', /AH_PS=mock/.test(html));
ok('引导卡说明「先手动打开 Photoshop」这条路', /Photoshop 打开/.test(html));

ok('ps.html 有文件选择框 #psFileInput（type=file，且默认隐藏）',
  /<input[^>]+type="file"[^>]+id="psFileInput"|<input[^>]+id="psFileInput"[^>]+type="file"/.test(html) && /class="hidden"[^>]*\/>|hidden"/.test(html));
ok('ps.html 有替换图片的绝对路径输入 #psImagePath', /id="psImagePath"/.test(html));
ok('ps.html 有状态栏 #psStatus（每次写操作显示「已提交」或错误原文）', /id="psStatus"/.test(html));

// ps.js 里引用的所有 #id 必须真的存在于 ps.html（防止改 HTML 时漏改一处）
const dynamicIds = ['psSelBox', 'psHandle', 'psW', 'psH', 'psApplySize', 'psLayerText', 'psApplyText'];
const referenced = new Set();
const idPatterns = [/\$\(\s*'#([A-Za-z0-9_-]+)'\s*\)/g, /on\(\s*'#([A-Za-z0-9_-]+)'/g, /setDisabled\(\s*'#([A-Za-z0-9_-]+)'/g];
idPatterns.forEach(function (pattern) {
  let match = pattern.exec(js);
  while (match) {
    referenced.add(match[1]);
    match = pattern.exec(js);
  }
});
const missingIds = [];
referenced.forEach(function (id) {
  if (dynamicIds.indexOf(id) !== -1) return;
  if (html.indexOf('id="' + id + '"') === -1) missingIds.push(id);
});
ok('ps.js 引用的 #id 都在 ps.html 里存在', missingIds.length === 0,
  missingIds.length ? '缺失：' + missingIds.join(', ') : '共 ' + referenced.size + ' 个 id');
ok('ps.js 确实用到了图层树/画布/属性面板三个容器',
  referenced.has('psLayerTree') && referenced.has('psStage') && referenced.has('psProps'));

// ---------------- 3. 契约里的 11 个接口 ----------------
console.log('');
console.log('== 接口 ==');
ok("接口前缀是 const API = '/api/ps'", /const API = '\/api\/ps';/.test(js));
ok('调用了 /api/ps/status', /apiFetch\('\/status'/.test(js));
ok('调用了 /api/ps/inspect?document=', /apiFetch\('\/inspect\?document='/.test(js));
ok('调用了 /api/ps/replace-layer', /apiFetch\('\/replace-layer'/.test(js));
ok('调用了 /api/ps/move-layer', /apiFetch\('\/move-layer'/.test(js));
ok('调用了 /api/ps/transform-layer（缩放 + 精确尺寸两处）',
  count(js, "apiFetch('/transform-layer'") === 2);
ok('调用了 /api/ps/export', /apiFetch\('\/export'/.test(js));
ok('图层图只认服务端给的 imageUrl（真实后端是 /layer-image?k=<缓存键>）',
  /function layerSrc\(layer\) \{\s*return layer && layer\.imageUrl \? layer\.imageUrl : '';/.test(js));
ok('调用了 /api/ps/open（打开 PSD）', /apiFetch\('\/open'/.test(js));
ok('调用了 /api/ps/templates（模板列表）', /apiFetch\('\/templates'/.test(js));

ok('move-layer 提交绝对坐标 x/y（不是 delta）', /body: \{ document: docIndex\(\), layer: layer\.id, x: x, y: y \}/.test(js));
ok('move-layer 把屏幕像素换算回文档像素并取整',
  /Math\.round\(ctx\.bounds\[0\] \+ ctx\.dx \/ zoom\)/.test(js) && /Math\.round\(ctx\.bounds\[1\] \+ ctx\.dy \/ zoom\)/.test(js));
ok('replace-layer 提交服务端绝对路径 imagePath', /imagePath: path/.test(js));
ok('replace-layer 提交 fit / align', /fit: [^,]+,/.test(js) && /align: [^,]+,/.test(js));
ok('transform-layer 提交 scale 百分比', /scale: percent/.test(js));
ok('transform-layer 提交精确 width / height', /width: width/.test(js) && /height: height/.test(js));

// ---------------- 4. 画布合成 ----------------
console.log('');
console.log('== 画布 ==');
ok('图层用 imageUrl 渲染（layerSrc → img.src）',
  /layer\.imageUrl/.test(js) && /img\.src = src;/.test(js));
ok('图层是绝对定位的 <img>（.ps-layer-img { position:absolute }）',
  /\.ps-layer-img \{[^}]*position: absolute/.test(html));
ok('left/top/width/height 由 bounds × 缩放比算出',
  /img\.style\.left = Math\.round\(box\[0\] \* zoom\)/.test(js)
  && /img\.style\.top = Math\.round\(box\[1\] \* zoom\)/.test(js)
  && /img\.style\.width = Math\.max\(1, Math\.round\(\(box\[2\] - box\[0\]\) \* zoom\)\)/.test(js)
  && /img\.style\.height = Math\.max\(1, Math\.round\(\(box\[3\] - box\[1\]\) \* zoom\)\)/.test(js));
ok('画布按文档宽高等比缩放（computeZoom 取长边适配）',
  /function computeZoom\(doc\)/.test(js) && /Math\.min\(width \/ doc\.width, height \/ doc\.height, 1\)/.test(js));
ok('不透明度用 CSS opacity（0-100 → 0-1）',
  /img\.style\.opacity = String\(clamp\(layer\.opacity \/ 100, 0, 1\)\)/.test(js));
ok('混合模式用 CSS mix-blend-mode（blendModeCss 统一中文名/英文常量）',
  /img\.style\.mixBlendMode = blendModeCss\(layer\.blendMode\)/.test(js));

// 契约里 PS 的 14 个中文混合模式名必须都在映射表里
const blendNames = ['正常', '正片叠底', '滤色', '叠加', '柔光', '强光', '颜色减淡',
  '颜色加深', '差值', '排除', '色相', '饱和度', '颜色', '明度'];
const blendBody = bodyOf(js, 'buildLayerImg') && js.slice(0, js.indexOf('const TYPE_ICON'));
const missingBlend = blendNames.filter(function (name) {
  return blendCodeMissing(name);
});
function blendCodeMissing(name) {
  const pattern = new RegExp("'" + name + "': '");
  return !pattern.test(blendBody);
}
ok('PS 中文混合模式 14 个都映射了（正常/正片叠底/滤色/叠加/柔光/强光/…/明度）',
  missingBlend.length === 0, missingBlend.length ? '缺：' + missingBlend.join(', ') : '14/14');
ok('映射不上时回退 normal（宁可不混合，也不染错色）', /\|\| 'normal'/.test(js));

// ---------------- 5. 图层树 ----------------
console.log('');
console.log('== 图层树 ==');
ok('图层树按 depth 缩进', /row\.style\.paddingLeft = \(8 \+ Math\.max\(0, layer\.depth\) \* 14\)/.test(js));
ok('图层树有类型图标映射（普通/智能对象/文字/组）',
  /normal: '▤'/.test(js) && /smartObject: '◈'/.test(js) && /text: 'T'/.test(js) && /group: '▣'/.test(js));
ok('图层树有可见性小圆点', /ps-layer-vis/.test(js) && /layer\.visible === false \? '○' : '●'/.test(js));
ok('图层树显示不透明度百分比', /Math\.round\(layer\.opacity\) \+ '%'/.test(js));
ok('点击图层行选中', /row\.addEventListener\('click', function \(\) \{\s*selectLayer\(layer\.id\);/.test(js));
ok('组不可选拖（canvas 不渲染组，layerEditable 排除 group / adjustment / text）',
  /layer\.type === 'group'\) return/.test(js) && /layer\.type !== 'group'/.test(js)
    && /layer\.type !== 'adjustment'/.test(js) && /layer\.type !== 'text'/.test(js));

// ---------------- 6. 拖动 ----------------
console.log('');
console.log('== 拖动 ==');
ok('绑定 pointerdown / pointermove / pointerup',
  /addEventListener\('pointerdown', onLayerPointerDown\)/.test(js)
  && /addEventListener\('pointermove', onLayerPointerMove\)/.test(js)
  && /addEventListener\('pointerup', onLayerPointerUp\)/.test(js));
ok('绑定 pointercancel（指针被打断时回滚）', /addEventListener\('pointercancel', onLayerPointerCancel\)/.test(js));
ok('用了 setPointerCapture', /setPointerCapture\(ev\.pointerId\)/.test(js));
ok('用了 releasePointerCapture', /releasePointerCapture\(ev\.pointerId\)/.test(js));

const moveBody = bodyOf(js, 'onLayerPointerMove');
ok('拖动过程中只改 CSS，不发请求（本地即时反馈）',
  moveBody.length > 0 && !/fetch\(|apiFetch\(/.test(moveBody),
  moveBody.length ? '' : '找不到 onLayerPointerMove 函数体');
ok('拖动时改的是 left/top（不是重渲染）',
  /drag\.img\.style\.left = \(drag\.originLeft \+ dx\) \+ 'px'/.test(moveBody)
  && /drag\.img\.style\.top = \(drag\.originTop \+ dy\) \+ 'px'/.test(moveBody));

const upBody = bodyOf(js, 'onLayerPointerUp');
ok('松手才提交 move（onLayerPointerUp → commitMove）', /commitMove\(ctx\.layer, x, y\)/.test(upBody));
const commitMoveBody = bodyOf(js, 'commitMove');
ok('提交失败会回滚：finally 里重新渲染，用没被改过的 state.layers',
  /reportError\('移动', err\)/.test(commitMoveBody) && /renderAll\(\)/.test(commitMoveBody));
ok('拖动位移小于 3px 当作点击（不发废请求）', /Math\.abs\(dx\) < 3 && Math\.abs\(dy\) < 3/.test(moveBody));

// ---------------- 7. 缩放 ----------------
console.log('');
console.log('== 缩放 ==');
ok('ps.html 定义了右下角缩放手柄样式 .ps-handle', /\.ps-handle \{/.test(html));
ok('手柄位置 = 选中框右下角', /handle\.style\.left = Math\.round\(left \+ width\)/.test(js));
ok('手柄只在可编辑图层上出现', /handle\.classList\.toggle\('hidden', !show \|\| !layerEditable\(layer\)\)/.test(js));
ok('缩放用 pointer 事件 + setPointerCapture（onHandlePointerDown）',
  /function onHandlePointerDown\(ev\)/.test(js) && /ev\.currentTarget\.setPointerCapture\(ev\.pointerId\)/.test(js));
ok('缩放提交 transform-layer 的 scale 百分比',
  /body: \{ document: docIndex\(\), layer: layer\.id, scale: percent \}/.test(js));
ok('缩放时用 CSS transform 即时预览（绕图层左上角）',
  /img\.style\.transform = 'scale\(' \+ k \+ '\)'/.test(js) && /transformOrigin/.test(js));
ok('精确宽高输入 #psW / #psH + 应用按钮', /widthInput\.id = 'psW'/.test(js) && /heightInput\.id = 'psH'/.test(js));

// ---------------- 8. 替换图片 / 文件选择 ----------------
console.log('');
console.log('== 替换图片 ==');
ok('定义了 openFilePicker（从 public/app.js 复制）', /function openFilePicker\(target, opts\)/.test(js));
ok('换图按钮走 openFilePicker()', /openFilePicker\(input, \{ label: '替换图片' \}\)/.test(js));
ok('唯一一次 .click() 就在 openFilePicker 里（没有绕过它）',
  count(js, '.click(') === 1 && /input\.click\(\);/.test(bodyOf(js, 'openFilePicker')));
ok('替换图走专用上传口 /api/ps/upload（字段名 file，拿持久绝对路径）',
  /API \+ '\/upload'/.test(js) && /form\.append\('file'/.test(js)
    && /if \(json && json\.ok && typeof json\.path === 'string' && json\.path\) return json\.path;/.test(js));
ok('不走分发预览口（那个口在响应结束后会 unlink，路径是死的）',
  !/fetch\('\/api\/distribute\/preview'/.test(js) && !/findImagePath/.test(js));
ok('上传口拿不到路径时给「手填绝对路径」兜底 + 中文说明',
  /UI_NO_UPLOAD_PATH/.test(js) && /图片绝对路径/.test(js) && /getDataDir\(\)/.test(js));
ok('路径输入框支持回车提交', /on\('#psImagePath', 'keydown'/.test(js));
ok('替换目标层不可编辑时禁用并说明',
  /layerEditable\(state\.selected\)/.test(js) && /replaceHint\(\)/.test(js));
ok('拖文件到画布 = 替换当前选中层（dragover 阻止默认打开文件）',
  /addEventListener\('dragover'/.test(js) && /ev\.preventDefault\(\);/.test(js) && /function bindDropZone\(\)/.test(js));
ok('drop 事件取第一个文件交给 replaceWithFile', /replaceWithFile\(files\[0\]\)/.test(js));
ok('拖拽时校验扩展名（png/jpg/webp/gif/bmp）', /IMAGE_EXT/.test(js) && /\.\(png\|jpe\?g\|webp\|gif\|bmp\|tiff\?\)\$/.test(js));

// ---------------- 9. 容错 ----------------
console.log('');
console.log('== 容错 ==');
ok('ok:false 也当失败（HTTP 200 但业务失败）', /!res\.ok \|\| data\.ok === false/.test(js));
ok('非 2xx 由 !res.ok 兜住并报中文', /请求 ' \+ url \+ ' 失败（HTTP '/.test(js));
ok('响应不是 JSON 时有中文兜底', /返回的不是 JSON/.test(js));
ok('网络失败有中文兜底（UI_NETWORK）', /UI_NETWORK/.test(js) && /连不上后端接口/.test(js));
ok('超时用 AbortController + 中文兜底（UI_TIMEOUT）',
  /AbortController/.test(js) && /UI_TIMEOUT/.test(js) && /秒没有响应/.test(js));
ok('读状态失败时不是白屏，而是整页引导卡',
  /renderUnavailable\('读 \/api\/ps\/status 失败：' \+ err\.message\)/.test(js));
ok('catch 分支数量足够（每个 fetch 都有兜底）', count(js, 'catch (') >= 10, count(js, 'catch (') + ' 处');

const codeHints = ['PS_UNAVAILABLE', 'PS_NO_DOCUMENT', 'PS_LAYER_NOT_FOUND', 'PS_LAYER_AMBIGUOUS',
  'PS_LAYER_READONLY', 'PS_IMAGE_MISSING', 'PS_IMAGE_UNSUPPORTED', 'PS_TIMEOUT', 'PS_JSX_ERROR'];
const hintBlock = js.slice(js.indexOf('const CODE_HINT'), js.indexOf('// ---------------- 页面状态'));
const missingCodes = codeHints.filter(function (code) { return hintBlock.indexOf(code) === -1; });
ok('契约 §2 的 9 个错误码都有中文处理建议', missingCodes.length === 0,
  missingCodes.length ? '缺：' + missingCodes.join(', ') : '9/9');
ok('错误文案统一走 describeError（带「下一步怎么办」）',
  /function describeError\(err\)/.test(js) && /CODE_HINT\[err\.code\]/.test(js));

ok('每次写操作都报「已提交」', count(js, "'已提交") >= 5, count(js, "'已提交") + ' 处');
ok('写操作前把按钮置灰（防重复提交）', /state\.busy = true;[\s\S]{0,80}updateActions\(\);/.test(js));
ok('写操作失败后 toast + 状态栏都报错', /function reportError\(what, err\)/.test(js)
  && /toast\(what \+ '失败：'/.test(js));
ok('没有用 alert 打断用户', !/\balert\(/.test(js));

// ---------------- 10. 真实服务端对齐 ----------------
/*
 * 这一组是「按真实实现改过」的回归锁：服务端（lib/photoshop.js + server.js）真实的返回形状
 * 和 docs 里的契约草稿不完全一样，踩过的坑都钉在这里，免得以后又改回契约草稿的形状。
 */
console.log('');
console.log('== 真实服务端对齐 ==');
ok('bounds 兼容对象形状（shapeLayer 回的是 {left,top,right,bottom,width,height}，不是数组）',
  /function boundsOf\(raw\)/.test(js) && /Number\.isFinite\(right\)/.test(js)
    && /layer\.bounds = boundsOf\(raw\.bounds\);/.test(js));
ok('hasImage 只看 imageUrl（写操作回包里的 layer 不带图）',
  /layer\.hasImage = !!layer\.imageUrl;/.test(js));
ok('error 字段兼容字符串和对象两种（status/connect 回的是 {code,message}）',
  /typeof raw === 'string' \? raw : \(errorText\(raw\)/.test(js) && /function errorText\(raw\)/.test(js));
ok('error.hint 会从响应体的 hint/message 带过来',
  /err\.hint = String\(data\.hint \|\| data\.message/.test(js));
ok('statusReason 用 errorText（不会把对象拼成 [object Object]）',
  /const error = errorText\(st\.error\);/.test(js) && !/String\(st\.error\)/.test(js));
ok('meta.failed 按数组处理（真实后端是失败明细列表）',
  /Array\.isArray\(state\.meta && state\.meta\.failed\)/.test(js) && !/meta\.layerImages/.test(js));

const reloadBody = bodyOf(js, 'reloadAfterWrite');
ok('写操作之后重新 inspect（stale:true，缓存键里的 bounds 已变，加 v= 没用）',
  /loadLayers\(\{ quiet: true \}\)/.test(reloadBody) && count(js, 'await reloadAfterWrite(') >= 4,
  count(js, 'await reloadAfterWrite(') + ' 处调用');
ok('图层图用 object-fit: cover（mock 素材像素尺寸 ≠ bounds，不能硬拉变形）',
  /img\.style\.objectFit = 'cover';/.test(js));
ok('调整图层（adjustment）有图标和中文名，且按只读处理',
  /adjustment: '◐'/.test(js) && /adjustment: '调整图层'/.test(js) && /layer\.type !== 'adjustment'/.test(js));
ok('mix-blend-mode 也认英文常量（mock 后端回 NORMAL 这种）',
  /const BLEND_MODE_EN = \{/.test(js) && /NORMAL: 'normal'/.test(js)
    && /function blendModeCss\(name\)/.test(js));
ok('属性面板显示中文混合模式名（blendLabel 反查）',
  /blendLabel\(layer\.blendMode\)/.test(js) && /function blendLabel\(name\)/.test(js));
ok('模板接口读 { items }（不是裸数组）',
  /Array\.isArray\(data\.items\)/.test(js));
ok('内置模板走 templateId（builtin-demo 没有磁盘路径）',
  /templateId: template/.test(js) && /item\.id === 'builtin-demo'/.test(js));
ok('运行期切模拟后端走 POST /api/ps/mock',
  /apiFetch\('\/mock'/.test(js) && /function switchMock\(enabled\)/.test(js)
    && /id="psMockToggle"/.test(html) && /id="psMockOff"/.test(html));
ok('「重试连接」只挂已开着的 PS（launch:false），「自动启动」才 launch:true',
  /body: \{ launch: false \}/.test(js) && /body: \{ launch: true \}/.test(js));
ok('引导卡有「自动启动 Photoshop」按钮 #psLaunch', /id="psLaunch"/.test(html));
ok('fit 取值用 fill（真实后端没有 stretch）',
  /value="fill"/.test(html) && !/value="stretch"/.test(html));
ok('align 取值用连字符（top-left 而不是 topleft）',
  /value="top-left"/.test(html) && !/value="topleft"/.test(html));
ok('导出结果给可直接点开的链接 #psExportLink（href = data.url）',
  /const link = \$\('#psExportLink'\);/.test(js) && /id="psExportLink"/.test(html));
ok('引导卡展示服务端的 hint（#psGuideHint）',
  /const hintNode = \$\('#psGuideHint'\);/.test(js) && /id="psGuideHint"/.test(html));
ok('「重试连接」绑的是 retryConnect（不是无脑 refresh）',
  /on\('#psRetry', 'click', function \(\) \{ retryConnect\(\); \}\)/.test(js));

// ---------------- 输出 ----------------
const failed = checks.filter(function (item) { return !item.pass; });
console.log('');
console.log('== 断言 ==');
checks.forEach(function (item) {
  console.log((item.pass ? 'ok  ' : 'FAIL') + ' ' + item.name + (item.detail ? '  —— ' + item.detail : ''));
});
console.log('');
console.log('通过 ' + (checks.length - failed.length) + ' / 失败 ' + failed.length);
console.log(failed.length ? 'FAIL  有 ' + failed.length + ' 项断言没过' : 'PASS  全部 ' + checks.length + ' 项断言通过');
if (failed.length) {
  console.log('');
  console.log('失败项：');
  failed.forEach(function (item) { console.log('  - ' + item.name); });
}
process.exit(failed.length ? 1 : 0);
