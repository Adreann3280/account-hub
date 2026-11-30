'use strict';
/**
 * 封面弹窗 / 视频框选择的回归测试（本地伪造页面，不碰账号、不联网）
 *
 * 覆盖 2026-11-04 线上定位到的四类失败：
 *   1) B 站：landing 有 3 个 file 框（隐藏真入口 / 可见装饰框 / .txt 字幕框），
 *      旧逻辑"优先可见"选中装饰框，提交后平台毫无反应 → 视频没传上去却报成功。
 *   2) 头条号：点「上传封面」后的弹窗默认停在「封面截取」，必须先切「本地上传」才有图片框。
 *   3) 知乎：点「选择视频封面」同理，默认停在「选择封面」，要切「本地上传」+「确认选择」。
 *   4) 小红书：封面入口「编辑封面」hover 之后才渲染（hover 前 0×0），点区块标题「设置封面」无效。
 *
 * 跑法：node scripts/test-cover-dialog.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { uploadCover, markVideoInput, waitForReady } = require('../lib/cover-upload');
const { pickVideoCandidates } = require('../lib/publish');
const { getPlatform } = require('../lib/platforms');

let pass = 0;
let fail = 0;
let lastMsg = '（还没开始）';
const ok = (cond, msg) => {
  /* ONLY 调试时，被跳过的 section 里"withPage 之外"的断言也一并跳过，
   * 否则 learn/lookup 之类的收尾断言会制造无关失败，干扰定位。 */
  if (ONLY && !ONLY.test(currentSection)) return;
  lastMsg = msg;
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
/* t13 调试口径：
 *   ONLY='[13]' node scripts/test-cover-dialog.js   → 只跑匹配的 section（定位卡点用）
 *   CASE_TIMEOUT_MS=60000                            → 覆盖所有用例的硬超时（默认旧用例 60s）
 * 新增用例 [13]-[16] 固定 30s 硬超时；超时会打印"最后通过的断言"，
 * 用来判断卡在哪个 await/阶段，而不是让整轮挂 10 分钟。 */
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 60000);
const NEW_CASE_TIMEOUT_MS = 30000;
const caseBudget = () => (process.env.CASE_TIMEOUT_MS
  ? CASE_TIMEOUT_MS
  : (/^\[1[3-6]\]/.test(currentSection) ? NEW_CASE_TIMEOUT_MS : CASE_TIMEOUT_MS));
let currentSection = '（启动）';
let sectionAt = Date.now();
const section = (t) => {
  const cost = ((Date.now() - sectionAt) / 1000).toFixed(1);
  if (currentSection !== '（启动）') console.log('  ⏱ 上一节耗时 ' + cost + 's');
  currentSection = t;
  sectionAt = Date.now();
  console.log('\n' + t);
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-coverdlg-'));
/* t10：规则兜底测试会往规则库写 learned 规则，必须隔离到临时目录，
 * 绝不能污染生产 data/ai-assist/learned.json。ai-assist 是懒加载，此处设置仍然有效。 */
process.env.AH_AI_ASSIST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-coverdlg-ai-'));
const AI_DIR = process.env.AH_AI_ASSIST_DIR;
const COVER = path.join(TMP, 'cover-3x4.png');
fs.writeFileSync(COVER, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'));
const VIDEO = path.join(TMP, 'v.mp4');
fs.writeFileSync(VIDEO, Buffer.alloc(1024));

function fixture(name, html) {
  const p = path.join(TMP, name + '.html');
  fs.writeFileSync(p, '<!doctype html><meta charset="utf-8"><style>'
    + '.cover-edit-stack{display:none}.cover:hover .cover-edit-stack{display:block}'
    + '</style><body>' + html + '</body>', 'utf8');
  return 'file:///' + p.replace(/\\/g, '/');
}

/* ---------- 伪造页面 ---------- */

// B 站式：3 个 file 框。#v 隐藏但才是真入口，#decoy 可见但点了没反应，#srt 是字幕
const PAGE_BILI = fixture('bili', [
  '<div class="upload-area"><p>点击上传或将视频拖拽到此区域 上传视频</p>',
  '  <input type="file" id="v" accept=".mp4,.flv,.avi,.mov,.webm" style="display:none"></div>',
  '<div class="tabs">视频投稿 短剧投稿 专栏投稿</div>',
  '<input type="file" name="buploader" id="decoy" multiple accept=".mp4,.flv,.avi,.mov">',
  '<input type="file" name="buploader" id="srt" accept=".txt">',
].join(''));

// 头条式：点「上传封面」→ 弹窗默认「封面截取」，切「本地上传」才有图片框 → 「下一步」→「确定」
const PAGE_TOUTIAO = fixture('toutiao', [
  '<div class="upload-area"><p>点击上传或将文件拖入此区域</p>',
  '  <input type="file" id="v" accept=".mp4,.flv,.mov" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div class="trigger-tip" id="openCover">上传封面</div></div>',
  '<div class="Dialog-container" id="cv" style="display:none;width:820px;height:520px">',
  '  <div class="tabs"><span class="tab selected" id="tabCut">封面截取</span><span class="tab" id="tabLocal">本地上传</span></div>',
  '  <div id="pane"><p>解析中</p></div>',
  '  <div class="next" id="next" style="display:none;width:80px;height:36px">下一步</div>',
  '</div>',
  '<script>',
  'var step=0;',
  'document.getElementById("openCover").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("tabLocal").onclick=function(){',
  '  var i=document.createElement("input");i.type="file";i.id="c";i.accept="image/jpg,image/jpeg,image/png";',
  '  i.onchange=function(){document.getElementById("next").style.display="block";};',
  '  var pane=document.getElementById("pane");pane.innerHTML="点击上传或将文件拖入此区域";pane.appendChild(i);};',
  'document.getElementById("next").onclick=function(){',
  '  var d=document.createElement("div");d.className="modal";d.id="crop";',
  '  d.style.cssText="width:600px;height:400px;position:fixed;left:100px;top:60px";',
  '  d.innerHTML=\'<p>裁剪封面</p><span id="ok" style="width:60px;height:28px">确定</span>\';',
  '  document.body.appendChild(d);',
  '  document.getElementById("ok").onclick=function(){d.style.display="none";document.getElementById("cv").style.display="none";document.title="TT_OK";};};',
  '</script>',
].join(''));

// 知乎式：「选择视频封面」→ 弹窗「选择封面/本地上传」→ 传图 → 「确认选择」
const PAGE_ZHIHU = fixture('zhihu', [
  '<div class="upload-area"><p>拖放要上传的视频文件</p>',
  '  <input type="file" id="v" accept=".mp4,.mov,.flv" class="VideoUploadButton-fileInput" style="display:none"></div>',
  '<div class="cover-item"><span>封面</span><div class="VideoUploadForm-imageEditButton" id="pick">选择视频封面</div></div>',
  '<div class="VideoCoverEditor-Modal css-x" id="cv" style="display:none;width:820px;height:580px">',
  '  <div class="tabbar"><span id="tabPick" style="width:60px;height:24px">选择封面</span>',
  '    <span id="tabLocal" style="width:70px;height:24px">本地上传</span></div>',
  '  <div id="pane"><p>00:00 / 00:51</p></div>',
  '  <div class="btns"><span id="okc" class="Button Button--primary" style="width:80px;height:32px">确认选择</span></div>',
  '</div>',
  '<script>',
  'document.getElementById("pick").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("tabLocal").onclick=function(){',
  '  var i=document.createElement("input");i.type="file";i.id="c";i.accept="image/webp,image/jpg,image/png";',
  '  var pane=document.getElementById("pane");pane.innerHTML="选择本地图片";pane.appendChild(i);};',
  'document.getElementById("okc").onclick=function(){document.getElementById("cv").style.display="none";document.title="ZH_OK";};',
  '</script>',
].join(''));

// 小红书式：hover 缩略图才浮出「编辑封面」，点开是「设置封面」弹窗，图片框直接在里面
const PAGE_XHS = fixture('xhs', [
  '<div class="upload-area"><p>拖拽视频到此或点击上传 上传视频</p>',
  '  <input type="file" id="v" class="upload-input" accept=".mp4,.mov,.flv" style="display:none"></div>',
  '<div class="publish-page-content-cover">',
  '  <div class="cover-plugin-preview">',
  '    <div class="cover-plugin-title"><span>设置封面</span></div>',
  '    <div class="cover cover--column">',
  '      <div class="default column" style="width:150px;height:200px;background-image:url(data:image/png;base64,iVBORw0KGgo=)">',
  '        <div class="cover-edit-stack"><div class="cover-edit-entry" id="entry">',
  '          <span class="cover-edit-entry-text">编辑封面</span></div></div>',
  '      </div>',
  '    </div>',
  '  </div>',
  '</div>',
  '<div class="d-modal d-modal-no-footer cover-modal" id="cv" style="display:none;width:900px;height:560px">',
  '  <p>设置封面</p>',
  '  <input type="file" id="c" class="upload-input" accept="image/png, image/jpeg, image/*">',
  '  <span id="done" style="width:60px;height:28px">完成</span>',
  '</div>',
  '<script>',
  'document.getElementById("entry").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("done").onclick=function(){document.getElementById("cv").style.display="none";document.title="XHS_OK";};',
  '</script>',
].join(''));

// 快手式（2026-11-05 实测）：封面没有文字入口，必须点缩略图 →「封面截取」弹窗 →
// 「上传封面」页签 → 出现图片框 → 传图 →「确认」。
// 关键坑：描述区下方还有一个 image/* 框，它不是封面；旧逻辑把封面塞进那个框，页面毫无变化。
const PAGE_KUAISHOU = fixture('kuaishou', [
  '<div class="upload-area"><p>点击上传视频</p>',
  '  <input type="file" id="v" accept="video/*,.mp4,.mov" style="display:none"></div>',
  '<div class="desc-area"><textarea placeholder="作品描述"></textarea>',
  '  <input type="file" id="noise" accept="image/png,image/jpeg"></div>',
  '<div class="cover-editor">',
  '  <div class="cover-editor-label"><span>封面设置</span></div>',
  '  <div class="default-cover" id="thumb" style="width:174px;height:132px;background-image:url(data:image/png;base64,iVBORw0KGgo=)"></div>',
  '</div>',
  '<div class="ant-modal" id="cv" style="display:none;width:820px;height:560px;position:fixed;left:80px;top:40px">',
  '  <p>封面截取</p>',
  '  <div class="tabs"><span id="tabUpload" style="display:inline-block;width:70px;height:24px">上传封面</span></div>',
  '  <div id="pane"><p>拖拽图片到此或点击上传</p></div>',
  '  <span id="okc" style="display:inline-block;width:60px;height:28px">确认</span>',
  '</div>',
  '<script>',
  'document.getElementById("thumb").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("tabUpload").onclick=function(){',
  '  var i=document.createElement("input");i.type="file";i.id="kc";i.accept="image/png,image/jpeg";',
  '  document.getElementById("pane").appendChild(i);};',
  'document.getElementById("okc").onclick=function(){document.getElementById("cv").style.display="none";document.title="KS_OK";};',
  '</script>',
].join(''));

// 一点号式（t1 实测 2026-11-09）：封面入口「上传封面」→ 自绘浮层 `.upload-container`
// （fixed z-index:1001，**不在** role/class=modal|dialog 里，旧 DIALOG_SEL 完全读不到）+
// 空壳遮罩 `.dialog-mask`；确认是 div.confirm-btn.btn-box，不是 button；成功后出现 .cover-border 预览。
// 旧逻辑的现场：文件进了框、浮层没关、确定没点，却因为 files>0 报「已确认生效」。
const PAGE_YIDIAN = fixture('yidian', [
  '<div class="video-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4,video/mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="cover-border-horizontal" id="prev" style="display:none;width:200px;height:112px">',
  '  <img id="prevImg" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="dialog-mask" id="mask" style="display:none;position:fixed;left:0;top:0;right:0;bottom:0;z-index:1000;background:rgba(0,0,0,.4)"></div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p>',
  '  <div class="radio-container" id="rL" style="width:60px;height:24px">横版</div>',
  '  <div class="radio-container" id="rP" style="width:60px;height:24px">竖版</div>',
  '  <div class="croper-pic transverse-graph-container" id="crop">',
  '    <input type="file" id="c" accept="image/png,image/jpeg">',
  '  </div>',
  '  <div class="confirm-btn btn-box" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("mask").style.display="block";document.getElementById("uc").style.display="block";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("mask").style.display="none";document.getElementById("prev").style.display="block";document.title="YD_OK";};',
  '</script>',
].join(''));

// 一点号变体：浮层里同时有「发布」和「确定」。旧实现按面积/文案排序时可能先点到「发布」——
// 在真实页面上这就是"封面还没确认，稿子先发出去了"。断言只点「确定」，绝不碰「发布」。
const PAGE_PUBLISH_TRAP = fixture('publish-trap', [
  '<div class="video-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="dialog-mask" id="mask" style="display:none;position:fixed;left:0;top:0;right:0;bottom:0;z-index:1000"></div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>设置封面</p>',
  '  <input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div id="pub" style="width:80px;height:32px">发布</div>',
  '  <div class="confirm-btn" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("mask").style.display="block";document.getElementById("uc").style.display="block";};',
  'document.getElementById("pub").onclick=function(){document.title="PUBLISHED_BY_MISTAKE";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("mask").style.display="none";document.title="PUB_OK";};',
  '</script>',
].join(''));

// 一点号变体 2：浮层一直不关、里面也点不到确认词 → 必须如实报「未生效，需人工」，
// 绝不能再出现「已确认生效（输入框已收到文件）」这种谎报。
const PAGE_STUCK_OVERLAY = fixture('stuck-overlay', [
  '<div class="video-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="dialog-mask" id="mask" style="display:none;position:fixed;left:0;top:0;right:0;bottom:0;z-index:1000"></div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p>',
  '  <input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div class="confirm-btn" id="okc" style="display:none;width:80px;height:32px">确定</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("mask").style.display="block";document.getElementById("uc").style.display="block";};',
  '</script>',
].join(''));

// 百家号式（t1 实测 2026-11-09）：两张「选择封面」卡 = 横版 16:9 / 竖版 3:4，
// 两个 input[name=media][accept="image/*"] 一直并存且 display:none；
// 点缩略图只会弹 cheetah-popover（里面没有 file 框），正确入口是直接对第 N 个 input setInputFiles；
// 传完弹全屏裁剪器 `.cheetah-modal-wrap`，必须点 primary 的「确定」。
const PAGE_BAIJIAHAO = fixture('baijiahao', [
  '<div class="upload-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept="video/mp4" style="display:none"></div>',
  '<div class="form-item-line-content-cover"><span>设置封面</span>',
  '  <div class="cover-card" id="card0" style="width:221px;height:130px">选择封面 横版',
  '    <input type="file" name="media" id="m0" accept="image/*" style="display:none"></div>',
  '  <div class="cover-card" id="card1" style="width:93px;height:130px">选择封面 竖版',
  '    <input type="file" name="media" id="m1" accept="image/*" style="display:none"></div>',
  '</div>',
  '<div class="cover-img" id="prev" style="display:none;width:200px;height:112px">',
  '  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="cheetah-modal-wrap cheetah-modal-centered" id="crop" style="display:none;position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:1200;background:rgba(0,0,0,.5)">',
  '  <p>裁剪封面</p>',
  '  <button class="cheetah-btn cheetah-btn-primary" id="okc"><span>确定</span></button>',
  '</div>',
  '<script>',
  'function openCrop(){document.getElementById("crop").style.display="block";}',
  'document.getElementById("m0").onchange=openCrop;document.getElementById("m1").onchange=openCrop;',
  'document.getElementById("okc").onclick=function(){document.getElementById("crop").style.display="none";document.getElementById("prev").style.display="block";document.title="BJH_OK";};',
  '</script>',
].join(''));

/* t10：AI 学到的入口规则优先 —— 平台配置的旧入口点了没反应，
 * 规则库里 learn 过的 #learned-open 才能打开封面浮层。 */
const PAGE_LEARN_OPEN = fixture('learn-open', [
  '<div class="upload-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span>',
  '  <div id="configured-open" style="width:90px;height:28px">设置封面（旧入口）</div>',
  '  <div id="learned-open" style="width:90px;height:28px">更换封面（规则入口）</div></div>',
  '<div class="cover-img" id="prev" style="display:none;width:200px;height:112px">',
  '  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p>',
  '  <input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div class="confirm-btn" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<script>',
  'document.getElementById("configured-open").onclick=function(){document.body.dataset.configured="1";};',
  'document.getElementById("learned-open").onclick=function(){document.getElementById("uc").style.display="block";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("prev").style.display="block";document.title="LRN_OPEN_OK";};',
  '</script>',
].join(''));

/* t10：AI 学到的确认规则优先 —— 浮层里只有「采用这张图」，不在 CONFIRM_WORDS 里，
 * 通用扫描点不到；规则库里 learn 过 #accept 才能确认并关闭浮层。 */
const PAGE_LEARN_CONFIRM = fixture('learn-confirm', [
  '<div class="upload-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="cover-img" id="prev" style="display:none;width:200px;height:112px">',
  '  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p>',
  '  <input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div id="accept" style="width:90px;height:32px">采用这张图</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("uc").style.display="block";};',
  'document.getElementById("accept").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("prev").style.display="block";document.title="LRN_CONF_OK";};',
  '</script>',
].join(''));

/* t10：规则指向"能点到但打不开弹窗"的旧元素 —— 必须记一次失败并降级到平台配置入口，
 * 不能让一条坏规则把整次封面导入卡死。 */
const PAGE_LEARN_DEAD = fixture('learn-dead', [
  '<div class="upload-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span>',
  '  <div id="learned-dead" style="width:90px;height:28px">更换封面（坏规则）</div>',
  '  <div id="configured-open" style="width:90px;height:44px">设置封面（平台配置）</div></div>',
  '<div class="cover-img" id="prev" style="display:none;width:200px;height:112px">',
  '  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p>',
  '  <input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div class="confirm-btn" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<script>',
  'document.getElementById("learned-dead").onclick=function(){document.body.dataset.dead="1";};',
  'document.getElementById("configured-open").onclick=function(){document.getElementById("uc").style.display="block";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("prev").style.display="block";document.title="LRN_DEAD_OK";};',
  '</script>',
].join(''));

/* 本地构造平台配置：不依赖 impl-platform 正在并行修改的 lib/platforms.js，
 * 只在本文件里声明这次要验证的字段（真实配置由 t5 维护，断言只针对通用逻辑）。 */
/* t13：一点号「封面图编辑」二次浮层（qa 真机 job_78d0cb586e29 现场）。
 * 第一层「本地上传」弹窗的「确定」只是打开编辑器；编辑器底部「确认」才是真正写回封面。
 * 旧逻辑只点第一段 → 编辑层留在屏幕上挡住标题正文。
 * 编辑器故意用 position:static（不命中 DIALOG_SEL / overlay 启发式），
 * 逼着代码走「按文本特征识别编辑层」的新路径，而不是复用旧确认扫描。 */
const PAGE_YIDIAN_EDIT = fixture('yidian-edit', [
  '<div class="video-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="cover-img" id="prev" style="display:none;width:200px;height:112px">',
  '  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="dialog-mask" id="mask" style="display:none;position:fixed;left:0;top:0;right:0;bottom:0;z-index:1000;background:rgba(0,0,0,.4)"></div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p>',
  '  <input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div class="confirm-btn" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<div id="edit" style="display:none;width:700px;height:420px;background:#f5f5f5">',
  '  <p>封面图编辑</p><p>重选封面</p>',
  '  <div id="ec" style="width:88px;height:32px;background:#38f;color:#fff">确认</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("mask").style.display="block";document.getElementById("uc").style.display="block";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("mask").style.display="none";document.getElementById("edit").style.display="block";};',
  'document.getElementById("ec").onclick=function(){document.getElementById("edit").style.display="none";document.getElementById("prev").style.display="block";document.title="YD_EDIT_OK";};',
  '</script>',
].join(''));

/* t13：一点号弹窗内的「横版封面 / 竖版封面」单选（div.radio-container）。
 * 它不改 file input，只改封面比例 —— 旧逻辑按 input 序号判断"切没切"在这里永远失败。 */
const PAGE_SLOT_RADIO = fixture('slot-radio', [
  '<div class="video-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="cover-img" id="prev" style="display:none;width:200px;height:112px">',
  '  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p>',
  '  <div class="slot-radios" style="width:320px;height:40px">',
  '    <div class="radio-container" id="rL" style="width:80px;height:24px">横版封面</div>',
  '    <div class="radio-container" id="rP" style="width:80px;height:24px">竖版封面</div>',
  '  </div>',
  '  <input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div class="confirm-btn" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("uc").style.display="block";};',
  'document.getElementById("rL").onclick=function(){this.className="radio-container active";};',
  'document.getElementById("rP").onclick=function(){this.className="radio-container active";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("prev").style.display="block";document.title="RADIO_OK";};',
  '</script>',
].join(''));

/* t13：编辑层一直不关、里面没有可点的「确认」→ 必须 needConfirm 且 reason 说清是哪一层。 */
const PAGE_EDIT_STUCK = fixture('edit-stuck', [
  '<div class="video-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="cover-img" id="prev" style="display:none;width:200px;height:112px">',
  '  <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==">',
  '</div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p><input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div class="confirm-btn" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<div id="edit" style="display:none;width:700px;height:420px;background:#f5f5f5">',
  '  <p>封面图编辑</p>',
  '  <div id="ec" style="display:none;width:88px;height:32px">确认</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("uc").style.display="block";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("edit").style.display="block";};',
  '</script>',
].join(''));

/* t13：编辑层失败但底部有「取消」→ 收尾必须点掉它解锁页面，且结果仍是"未生效"。 */
const PAGE_EDIT_FAIL_CLEANUP = fixture('edit-fail-cleanup', [
  '<div class="video-area"><p>上传视频</p>',
  '  <input type="file" id="v" accept=".mp4" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div id="openCover" style="width:90px;height:28px">上传封面</div></div>',
  '<div class="upload-container" id="uc" style="display:none;position:fixed;left:90px;top:60px;width:900px;height:600px;z-index:1001;background:#fff">',
  '  <p>上传封面</p><input type="file" id="c" accept="image/png,image/jpeg">',
  '  <div class="confirm-btn" id="okc" style="width:80px;height:32px">确定</div>',
  '</div>',
  '<div id="edit" style="display:none;width:700px;height:420px;background:#f5f5f5">',
  '  <p>封面图编辑</p>',
  '  <div id="ec" style="display:none;width:88px;height:32px">确认</div>',
  '  <div id="cancel" style="width:80px;height:32px">取消</div>',
  '</div>',
  '<script>',
  'document.getElementById("openCover").onclick=function(){document.getElementById("uc").style.display="block";};',
  'document.getElementById("okc").onclick=function(){document.getElementById("uc").style.display="none";document.getElementById("edit").style.display="block";};',
  'document.getElementById("cancel").onclick=function(){document.getElementById("edit").style.display="none";document.title="CLEAN_OK";};',
  '</script>',
].join(''));

function platformWith(id, patch) {
  const base = getPlatform(id) || { id: id };
  return Object.assign({}, base, {
    id: id,
    name: base.name || id,
    publish: Object.assign({}, base.publish || {}, patch),
  });
}

async function withPage(browser, url, fn) {
  if (ONLY && !ONLY.test(currentSection)) return;
  const page = await browser.newPage();
  await page.goto(url);
  await page.locator('#v').setInputFiles(VIDEO);
  await markVideoInput(page.locator('#v'));
  const budget = caseBudget();
  let timer = null;
  try {
    /* 硬超时：fixture 里某个"等 25s 编辑层/等确认词"的循环如果永远等不到，
     * 必须在这里截断并报告"最后通过的断言"，否则整轮测试会挂到 CI 超时。 */
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('CASE_TIMEOUT')), budget);
    });
    return await Promise.race([fn(page), timeout]);
  } catch (e) {
    if (String(e && e.message) === 'CASE_TIMEOUT') {
      fail++;
      process.exitCode = 1;
      console.log('  ✗ [timeout] ' + currentSection + ' 超过 ' + budget + 'ms 未结束；最后通过的断言：' + lastMsg);
      return null;
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    await page.close();
  }
}

(async () => {
  if (!EXEC) { console.error('未找到 Chromium/Edge，无法跑浏览器用例'); process.exitCode = 1; return; }
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  try {
    // ------------------------------------------------------------------ [1]
    section('[1] B 站式 3 个 file 框：必须选中隐藏的真入口，排除可见装饰框与 .txt');
    await withPage(browser, PAGE_BILI, async (page) => {
      const platform = getPlatform('bilibili');
      const cands = await pickVideoCandidates(page, platform.publish.selectors.video);
      ok(cands.length >= 1, '有候选（' + cands.length + ' 个）');
      const idOk = await cands[0].locator.evaluate((el) => el.id);
      ok(idOk === 'v', '首选是隐藏真入口 #v（实际 #' + idOk + '）');
      const ids = [];
      for (const c of cands) ids.push(await c.locator.evaluate((el) => el.id));
      ok(ids.indexOf('srt') < 0, '.txt 字幕框不在候选里（' + ids.join(',') + '）');
    });

    // ------------------------------------------------------------------ [2]
    section('[2] 头条式：点「上传封面」→ 切「本地上传」→ 传图 → 下一步 → 确定');
    await withPage(browser, PAGE_TOUTIAO, async (page) => {
      const r = await uploadCover(page, getPlatform('toutiao'), COVER, { timeout: 25000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(/本地上传/.test(r.method), '记录里写明切了「本地上传」：' + r.method);
      const files = await page.evaluate(() => {
        const el = document.getElementById('c');
        return el && el.files[0] ? el.files[0].name : '';
      });
      ok(/cover-3x4/.test(files), '图片框收到了封面（' + files + '）');
      const t = await page.title();
      ok(t === 'TT_OK', '「下一步」「确定」都点到了（title=' + t + '）');
      const vFiles = await page.evaluate(() => document.getElementById('v').files[0].name);
      ok(vFiles === 'v.mp4', '视频框没被污染（' + vFiles + '）');
    });

    // ------------------------------------------------------------------ [3]
    section('[3] 知乎式：「选择视频封面」→「本地上传」→ 传图 →「确认选择」');
    await withPage(browser, PAGE_ZHIHU, async (page) => {
      const r = await uploadCover(page, getPlatform('zhihu'), COVER, { timeout: 25000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      const t = await page.title();
      ok(t === 'ZH_OK', '「确认选择」点到了（title=' + t + '）');
    });

    // ------------------------------------------------------------------ [4]
    section('[4] 小红书式：hover 缩略图 →「编辑封面」→ 弹窗传图 →「完成」');
    await withPage(browser, PAGE_XHS, async (page) => {
      const hidden = await page.evaluate(() => document.getElementById('entry').getBoundingClientRect().width);
      ok(hidden === 0, '入口 hover 前尺寸为 0（复现真实现场）');
      const r = await uploadCover(page, getPlatform('xiaohongshu'), COVER, { timeout: 30000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(/编辑封面/.test(r.method), '走的是 hover 后点「编辑封面」：' + r.method);
      const t = await page.title();
      ok(t === 'XHS_OK', '「完成」点到了（title=' + t + '）');
      const files = await page.evaluate(() => {
        const el = document.getElementById('c');
        return el && el.files[0] ? el.files[0].name : '';
      });
      ok(/cover-3x4/.test(files), '图片框收到封面（' + files + '）');
    });

    // ------------------------------------------------------------------ [5]
    section('[5] 快手式：点缩略图 →「上传封面」→ 弹窗内传图 →「确认」，且不能塞描述区的图片框');
    await withPage(browser, PAGE_KUAISHOU, async (page) => {
      const platform = getPlatform('kuaishou');
      const ready = await waitForReady(page, 8000, platform);
      ok(ready.ready === true && /缩略图/.test(ready.detail), '就绪判定走缩略图：' + ready.detail);
      const r = await uploadCover(page, platform, COVER, { timeout: 30000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(/缩略图/.test(r.method), '方式记录了点封面缩略图：' + r.method);
      const inside = await page.evaluate(() => {
        const el = document.getElementById('kc');
        return el && el.files[0] ? el.files[0].name : '';
      });
      ok(/cover-3x4/.test(inside), '弹窗里的图片框收到封面（' + inside + '）');
      const noise = await page.evaluate(() => {
        const el = document.getElementById('noise');
        return el && el.files.length ? el.files[0].name : '';
      });
      ok(noise === '', '描述区的图片框没被塞文件（' + (noise || '空') + '）');
      const t = await page.title();
      ok(t === 'KS_OK', '「确认」点到了（title=' + t + '）');
    });
    // ------------------------------------------------------------------ [6]
    section('[6] 一点号式：自绘浮层 .upload-container（不在 DIALOG_SEL）→ 传图 → 点 div「确定」→ 预览出现');
    await withPage(browser, PAGE_YIDIAN, async (page) => {
      const platform = platformWith('yidian', {
        coverTriggers: ['上传封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-border-horizontal img', '.cover-img'],
      });
      const r = await uploadCover(page, platform, COVER, { timeout: 25000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(r.verified === true, '有生效证据（浮层关闭 + 预览新增）：verified=' + r.verified);
      ok(r.needConfirm === false, '成功路径不携带 needConfirm');
      ok(/已确认生效/.test(r.detail), 'detail 写明已确认生效');
      ok(!/已确认生效（输入框已收到文件）/.test(r.detail), '没有「输入框已收到文件」式谎报');
      const t = await page.title();
      ok(t === 'YD_OK', 'div.confirm-btn 的「确定」点到了（title=' + t + '）');
      const closed = await page.evaluate(() => getComputedStyle(document.getElementById('uc')).display);
      ok(closed === 'none', '浮层已关闭（display=' + closed + '）');
    });

    // ------------------------------------------------------------------ [7]
    section('[7] 浮层里同时有「发布」和「确定」：只点确定，绝不误发');
    await withPage(browser, PAGE_PUBLISH_TRAP, async (page) => {
      const platform = platformWith('yidian', { coverTriggers: ['上传封面'], coverConfirm: ['确定'] });
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      const t = await page.title();
      ok(t === 'PUB_OK', '点到的是「确定」而不是「发布」（title=' + t + '）');
      ok(t !== 'PUBLISHED_BY_MISTAKE', '「发布」没有被误点');
      ok(r.verified === true, '确认后判定生效：' + r.detail);
    });

    // ------------------------------------------------------------------ [8]
    section('[8] 浮层一直不关、确认词点不到：必须报「未生效，需人工」+ needConfirm');
    await withPage(browser, PAGE_STUCK_OVERLAY, async (page) => {
      const platform = platformWith('yidian', { coverTriggers: ['上传封面'], coverConfirm: ['确定'] });
      const r = await uploadCover(page, platform, COVER, { timeout: 6000 });
      ok(r.ok === true, '文件确实提交了（ok=true）：' + r.detail);
      ok(r.verified === false, '没有生效证据时 verified=false');
      ok(r.needConfirm === true, 'needConfirm=true 透传给 publish.js/qa');
      ok(/未生效，需人工/.test(r.detail), 'detail 明确写「未生效，需人工」');
      ok(!/已确认生效/.test(r.detail), 'detail 不含「已确认生效」');
      ok(!/已确认生效（输入框已收到文件）/.test(r.detail), '没有 files>0 的谎报措辞');
      ok(/确认按钮未点中/.test(r.needConfirmReason), 'needConfirmReason 说明是确认按钮没点到：' + r.needConfirmReason);
      ok(Array.isArray(r.confirmCandidates), 'confirmCandidates 是数组（qa 可直接看候选）');
    });

    // ------------------------------------------------------------------ [9]
    section('[9] 百家号式：两个 name=media 框共用选择器，按 pickIndex 分槽，裁剪器「确定」后生效');
    await withPage(browser, PAGE_BAIJIAHAO, async (page) => {
      /* 不显式传 inputSelectors/pickIndex：走平台 coverSlots 里声明的选择器 + pickIndex
       * （impl-platform t5 的真实配置形态）。2026-11-09 冒烟发现 coverSlotOf 曾漏传
       * pickIndex，竖版覆盖了横版 —— 这里必须断言竖版用「第 2 个」框。 */
      const platform = platformWith('baijiahao', {
        coverTriggers: ['选择封面', '设置封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
        coverOverlayHint: ['[class*="cheetah-modal"]'],
        coverSlots: {
          landscape: { ratio: '16:9', selectors: ['input[name="media"][type=file]'], pickIndex: 0 },
          portrait: { ratio: '3:4', selectors: ['input[name="media"][type=file]'], pickIndex: 1 },
        },
      });
      const r1 = await uploadCover(page, platform, COVER, { slot: 'landscape', timeout: 25000 });
      ok(r1.ok === true, '横版槽上传成功：' + r1.detail);
      ok(r1.verified === true, '横版槽有生效证据（裁剪器确定 + 预览）：' + r1.detail);
      const r2 = await uploadCover(page, platform, COVER, { slot: 'portrait', timeout: 25000 });
      ok(r2.ok === true, '竖版槽上传成功：' + r2.detail);
      ok(r2.verified === true, '竖版槽有生效证据：' + r2.detail);
      ok(/第 2 个/.test(r2.method || ''), '竖版按 coverSlots.pickIndex 取第 2 个框（method=' + r2.method + '）');
      const files = await page.evaluate(() => ({
        m0: document.getElementById('m0').files.length ? document.getElementById('m0').files[0].name : '',
        m1: document.getElementById('m1').files.length ? document.getElementById('m1').files[0].name : '',
        v: document.getElementById('v').files.length ? document.getElementById('v').files[0].name : '',
      }));
      ok(/cover-3x4/.test(files.m0), '第 0 个 input 收到横版封面（' + files.m0 + '）');
      ok(/cover-3x4/.test(files.m1), '第 1 个 input 收到竖版封面（' + files.m1 + '）');
      ok(files.v === 'v.mp4', '视频框没被污染（' + files.v + '）');
      const t = await page.title();
      ok(t === 'BJH_OK', '裁剪器「确定」点到了（title=' + t + '）');
    });

    // ------------------------------------------------------------------ [10]
    section('[10] AI 学到的 cover-open 规则优先：平台旧入口点了没反应，规则入口能打开浮层');
    const aiAssist = require('../lib/ai-assist');
    const openRule = aiAssist.learn({
      platform: 't10-learn-open', step: 'cover-open', selector: '#learned-open',
      note: 'fixture: 平台配置入口失效，规则入口可用', success: true,
    });
    ok(openRule.ok === true, '规则写入成功（' + ((openRule.rule && openRule.rule.id) || openRule.error) + '）');
    await withPage(browser, PAGE_LEARN_OPEN, async (page) => {
      const platform = platformWith('t10-learn-open', {
        coverOpen: ['#configured-open'],
        coverTriggers: ['上传封面', '更换封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
      });
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(r.verified === true, '规则入口打开后可完成生效校验：' + r.detail);
      const configured = await page.evaluate(() => document.body.dataset.configured || '');
      ok(configured === '', '没有点平台配置的旧入口（#configured-open）');
      const t = await page.title();
      ok(t === 'LRN_OPEN_OK', '浮层「确定」点到了（title=' + t + '）');
    });
    const afterOpen = aiAssist.lookup({ platform: 't10-learn-open', step: 'cover-open' });
    ok(afterOpen && afterOpen.successCount >= 2, '命中后 successCount 递增（' + (afterOpen && afterOpen.successCount) + '）');

    // ------------------------------------------------------------------ [11]
    section('[11] AI 学到的 cover-confirm 规则优先：浮层只有「采用这张图」（不在通用确认词里）');
    const confirmRule = aiAssist.learn({
      platform: 't10-learn-confirm', step: 'cover-confirm', selector: '#accept',
      note: 'fixture: 自定义确认文案', success: true,
    });
    ok(confirmRule.ok === true, '确认规则写入成功（' + ((confirmRule.rule && confirmRule.rule.id) || confirmRule.error) + '）');
    await withPage(browser, PAGE_LEARN_CONFIRM, async (page) => {
      const platform = platformWith('t10-learn-confirm', {
        coverTriggers: ['上传封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
      });
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(r.verified === true, '规则确认后判定生效：' + r.detail);
      ok(/已点「采用这张图」应用/.test(r.detail), 'detail 记录规则确认文案：' + r.detail);
      const t = await page.title();
      ok(t === 'LRN_CONF_OK', '规则确认点到了（title=' + t + '）');
    });
    const afterConfirm = aiAssist.lookup({ platform: 't10-learn-confirm', step: 'cover-confirm' });
    ok(afterConfirm && afterConfirm.successCount >= 2, '确认命中后 successCount 递增（' + (afterConfirm && afterConfirm.successCount) + '）');

    // ------------------------------------------------------------------ [12]
    section('[12] 学到的规则点了没反应：记失败并降级到平台配置入口，不卡死发布');
    const deadRule = aiAssist.learn({
      platform: 't10-learn-dead', step: 'cover-open', selector: '#learned-dead',
      note: 'fixture: 旧规则指向失效元素', success: true,
    });
    ok(deadRule.ok === true, '坏规则写入成功（' + ((deadRule.rule && deadRule.rule.id) || deadRule.error) + '）');
    await withPage(browser, PAGE_LEARN_DEAD, async (page) => {
      const platform = platformWith('t10-learn-dead', {
        coverOpen: ['#configured-open'],
        coverTriggers: ['上传封面', '更换封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
      });
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      ok(r.ok === true, '降级后仍然上传成功：' + r.detail);
      ok(r.verified === true, '降级后仍有生效证据：' + r.detail);
      const dead = await page.evaluate(() => document.body.dataset.dead || '');
      ok(dead === '1', '坏规则元素确实被先点了一次（说明"优先规则"生效）');
      const t = await page.title();
      ok(t === 'LRN_DEAD_OK', '降级到平台配置入口后才打开浮层（title=' + t + '）');
    });
    const afterDead = aiAssist.lookup({ platform: 't10-learn-dead', step: 'cover-open' });
    ok(afterDead && afterDead.failCount >= 1, '坏规则记了一次失败（failCount=' + (afterDead && afterDead.failCount) + '）');
    ok(afterDead && afterDead.successCount === 1, '坏规则没有被误记成功（successCount=' + (afterDead && afterDead.successCount) + '）');

    // ------------------------------------------------------------------ [13]
    section('[13] 一点号编辑层二次确认：弹窗「确定」→「封面图编辑」→「确认」→ 预览出现');
    await withPage(browser, PAGE_YIDIAN_EDIT, async (page) => {
      const platform = platformWith('yidian', {
        coverTriggers: ['上传封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
      });
      const r = await uploadCover(page, platform, COVER, { timeout: 30000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(r.verified === true, '编辑层确认后判定生效：' + r.detail);
      ok(r.needConfirm === false, '成功路径不携带 needConfirm（编辑层已关）：' + r.needConfirmReason);
      ok(/已点「确定→确认」应用|已点「确认」完成封面编辑层确认/.test(r.detail), 'detail 记录了两段确认：' + r.detail);
      const t = await page.title();
      ok(t === 'YD_EDIT_OK', '编辑层「确认」真的点到了（title=' + t + '）');
      const hidden = await page.evaluate(() => getComputedStyle(document.getElementById('edit')).display);
      ok(hidden === 'none', '编辑层已关闭（display=' + hidden + '）');
      const prev = await page.evaluate(() => getComputedStyle(document.getElementById('prev')).display);
      ok(prev !== 'none', '封面预览已出现（display=' + prev + '）');
    });

    // ------------------------------------------------------------------ [14]
    section('[14] 一点号弹窗内「横版封面」单选：按 slot 点中并校验选中态');
    await withPage(browser, PAGE_SLOT_RADIO, async (page) => {
      const platform = platformWith('yidian', {
        coverTriggers: ['上传封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
        coverSlots: {
          landscape: { ratio: '16:9', picks: ['横版'] },
          portrait: { ratio: '9:16', picks: ['竖版'] },
        },
      });
      const r = await uploadCover(page, platform, COVER, { slot: 'landscape', timeout: 30000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(r.verified === true, '单选切换后判定生效：' + r.detail);
      ok(String(r.slotText || '').indexOf('横版') >= 0, 'slotText 记录了横版单选（slotText=' + r.slotText + '）');
      ok(/封面槽单选并确认选中/.test(r.detail), 'detail 写明单选选中态已校验：' + r.detail);
      ok(!/未能切到/.test(r.detail), '没有「未能切到封面槽」的假告警');
      const cls = await page.evaluate(() => document.getElementById('rL').className);
      ok(/active/.test(cls), '「横版封面」选中态 class=active（' + cls + '）');
      const t = await page.title();
      ok(t === 'RADIO_OK', '弹窗「确定」点到了（title=' + t + '）');
    });

    // ------------------------------------------------------------------ [15]
    section('[15] 编辑层不关、无确认可点：needConfirmReason 必须含层名与候选');
    await withPage(browser, PAGE_EDIT_STUCK, async (page) => {
      const platform = platformWith('yidian', {
        coverTriggers: ['上传封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
      });
      const r = await uploadCover(page, platform, COVER, { timeout: 12000 });
      ok(r.verified === false, '编辑层没关时不谎报生效');
      ok(r.needConfirm === true, 'needConfirm=true');
      ok(/未生效，需人工/.test(r.detail), 'detail 明确「未生效，需人工」：' + r.detail);
      ok(/封面图编辑/.test(r.needConfirmReason), 'reason 指出卡在「封面图编辑」层：' + r.needConfirmReason);
      ok(/确认按钮未点中/.test(r.needConfirmReason), 'reason 说明确认没点到：' + r.needConfirmReason);
      ok(!/已确认生效/.test(r.detail), 'detail 不含「已确认生效」');
    });

    // ------------------------------------------------------------------ [16]
    section('[16] 编辑层失败收尾：点「取消」解锁页面，但结果仍是未生效');
    await withPage(browser, PAGE_EDIT_FAIL_CLEANUP, async (page) => {
      const platform = platformWith('yidian', {
        coverTriggers: ['上传封面'],
        coverConfirm: ['确定'],
        coverPreview: ['.cover-img img'],
      });
      const r = await uploadCover(page, platform, COVER, { timeout: 12000 });
      ok(r.verified === false, '收尾清除浮层也不改判成功');
      ok(r.needConfirm === true, 'needConfirm 保留（需人工重选）');
      ok(/已点「取消」/.test(r.detail), 'detail 记录已点「取消」清场：' + r.detail);
      const t = await page.title();
      ok(t === 'CLEAN_OK', '编辑层「取消」真的点到了（title=' + t + '）');
      const hidden = await page.evaluate(() => getComputedStyle(document.getElementById('edit')).display);
      ok(hidden === 'none', '编辑层已关闭，页面可继续操作（display=' + hidden + '）');
    });

  } finally {
    await browser.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.rmSync(AI_DIR, { recursive: true, force: true });
  }

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail) process.exitCode = 1;
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
