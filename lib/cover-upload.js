'use strict';
/**
 * 封面自动上传
 *
 * 为什么单独抽一个模块：
 *   1. 各平台的封面入口几乎都不是"页面上直接躺着一个 input[type=file]"：
 *      抖音/视频号/小红书是「更换封面」→ 弹窗 → 上传封面；B 站要等视频解析完才挂载；
 *      搜狐号/知乎/懂车帝在视频没上传成功时压根不渲染封面区。
 *   2. 过去用 publish.js 里的 pickFileInput 兜底，最后一步是"页面上随便找个 file 输入框"，
 *      结果**把封面图提交进了视频上传框**，日志还记成"已提交（启发式）"——
 *      表面成功、实际封面没变，这是"所有平台封面都传不上去"的真正原因。
 *   3. 所以这里的铁律：宁可判定"没找到封面入口"，也绝不拿视频框顶替。
 *
 * 判定顺序：
 *   ① 扫全页（含 iframe）找候选 file 输入框，按 accept / 上下文文案 / 类名打分；
 *      accept 只含 video 的一律剔除；空 accept 必须靠"封面"上下文才够分。
 *   ② 找不到就点「上传封面 / 更换封面 / 编辑封面 / 设置封面…」把入口点出来，再扫。
 *   ③ 还没有就滚动页面（封面区常是懒加载）再扫。
 *   ④ 提交文件后校验：**输入框收到文件只算"文件已选"，不算生效**。生效必须有独立证据：
 *      封面遮罩/弹窗已关闭 +（封面预览比上传前新增 / 平台出现"封面设置成功"类文案），
 *      或者确认词点中且弹层关闭；否则结果为 verified=false + "未生效，需人工"。
 *   ⑤ 若弹出了封面弹窗，补点「确定 / 完成 / 保存」，否则弹窗会挡住后面的标题正文。
 *   ⑥ 平台有多个封面槽位（视频号 3:4 / 4:3、抖音竖封面 / 横封面、百家号横/竖两张卡）时，
 *      先点到对应的槽再传图 —— 否则图会被塞进默认激活的那个槽，平台按它的比例重新框一遍，
 *      用户看到的就是"乱裁切"。
 *
 * 平台配置字段（lib/platforms.js 的 platform.publish 上，由 impl-platform 维护）：
 *   coverTriggers    string[]  点开封面入口的文案（「上传封面」「更换封面」…）
 *   coverOpen        string[]  封面入口/已打开面板的选择器（可见即算入口就绪，点击即打开）
 *   coverScope       string[]  扫描 file 框时限定在这些容器内（避免命中正文里的其它上传框）
 *   coverSlots       {landscape|portrait:{ratio?:string, selectors?:string[], picks?:string[]}}
 *                              多槽位平台：先点 picks 文案 / selectors 元素切槽，再传图
 *   coverConfirm     string[]  弹层里的确认词（如一点号「确定」）；缺省用内置 CONFIRM_WORDS
 *   coverPreview     string[]  生效证据：封面缩略图/预览容器；按"上传前后数量增量"判断
 *   coverOverlayHint string[]  通用遮罩识别补丁：以 [ . # 开头当 CSS，否则当层内文案
 *   coverDrop        string[]  拖拽上传目标（汽车之家 SDK 不挂 file input 时用）
 *   coverDropMode    boolean   true = 优先拖拽（拖不进再退回 file 框），用于封面入口和视频同源的平台
 *   coverFrame       string[]  封面编辑器所在 iframe 的选择器（说明性；扫描本身遍历所有 frame）
 *   coverFrameTriggers string[] iframe 内的入口文案（汽车之家「替换图片」），点它才挂上 file input
 *   coverFrameConfirm  string[] 传图后回主页面要点的收尾按钮（汽车之家「完成制作」）；
 *                              点完会轮询封面预览最多 15s，预览不变则 verified=false + needConfirm
 *
 * uploadCover(page, platform, coverPath, opts) 的 opts 契约见函数上方 JSDoc；
 * 返回值里的 needConfirm / needConfirmReason / confirmCandidates 是"没生效"的结构化透传，
 * publish.js 必须据此把该步骤降级为软失败并提示人工，不得按成功记录。
 */

const fs = require('fs');
const path = require('path');
const { setFilesFromDataTransfer, dropFilesFromDataTransfer } = require('./file-transfer');
const { ratioMatches } = require('../public/media-spec-core');

const MARK_PICK = 'data-ah-cover-pick';
const MARK_TRIGGER = 'data-ah-cover-trigger';
const MARK_CONFIRM = 'data-ah-cover-confirm';
const MARK_SLOT = 'data-ah-cover-slot';
// 识别到的"封面遮罩层"（弹窗/浮层）。不依赖 class 名，扫完即清，见 clearCoverMarks。
const MARK_OVERLAY = 'data-ah-cover-overlay';
/* t13：一点号上传后会出现第二层「封面图编辑」面板（文字/贴纸编辑器，底部「重选封面 / 确认」）。
 * 它不一定是 role=dialog、也不一定在 DIALOG_SEL 里（qa 真机 job_78d0cb586e29 截图），
 * 所以单独用一套标记：编辑层确认 / 槽位单选。 */
const MARK_EDIT_CONFIRM = 'data-ah-cover-edit-confirm';
const MARK_SLOT_RADIO = 'data-ah-cover-slot-radio';
// 视频框由 publish.js 打标记，这里必须跳过，绝不复用
const MARK_VIDEO = 'data-ah-video';

/* 一点号封面缩略图上常驻一条「编辑 更换」悬停工具条（qa 真机 job_a5b1c84ae190：
 * 上传成功后它仍在，class 带 dialog 被 DIALOG_SEL 命中）。它不是弹层，
 * 判定"弹层关没关"时必须排除，否则封面已生效也会被误判成 need_confirm。 */
const HOVER_TOOLBAR_RE = /^(?:(?:编辑|更换|替换|删除)\s*){1,4}$/;
function isHoverToolbarText(text) {
  return HOVER_TOOLBAR_RE.test(String(text == null ? '' : text).replace(/\s+/g, ' ').trim());
}

/* 选槽的等待/轮询参数（都在这里，方便统一调）：
 * SLOT_APPEAR_WAIT_MS  页签比封面框晚渲染时，最多再等多久去找它
 * SLOT_SIG_WAIT_MS     点完页签后，最多等多久看到"封面框换成了另一个"
 * SLOT_SIG_POLL_MS     上面两个等待的轮询间隔 */
const SLOT_APPEAR_WAIT_MS = 3000;
const SLOT_SIG_WAIT_MS = 3000;
const SLOT_SIG_POLL_MS = 250;

const TRIGGER_WORDS = [
  '上传封面', '更换封面', '编辑封面', '设置封面', '选择封面', '修改封面', '添加封面',
  '选择视频封面', '封面设置', '上传自定义封面', '自定义封面', '上传图片', '更换图片',
];

/**
 * 弹窗里的"本地上传"页签（2026-11-04 头条/知乎实测）
 *
 * 头条点「上传封面」、知乎点「选择视频封面」后，弹窗默认停在「封面截取 / 选择封面」页签，
 * 此时 DOM 里**没有任何图片输入框**，直接扫只会得到"页面上只有视频输入框"，
 * 于是判定封面导入失败 —— 真正要做的第一步是切到「本地上传」页签。
 */
const TAB_WORDS = ['本地上传', '上传本地图片', '上传图片', '自定义上传', '本地上传封面'];

const CONFIRM_WORDS = [
  '确定', '确认', '确认选择', '完成', '保存', '使用封面', '应用', '下一步', '使用此封面',
];

/* 绝不能当"确认"点的词（2026-11-09 通病修复）：
 * 「发布 / 提交」是表单底部的提交按钮，形状和「确定」一样（同样是正按钮），
 * 一旦被当成封面确认点掉，用户在没填标题正文的情况下直接把作品发出去了 ——
 * 这比"封面没传上"严重得多。取消/关闭同理：点了就丢弃当前选择。
 * 注意：只在**确认候选**里排除，不影响 pageMarkTrigger（入口文案）里对「选择封面」的匹配。 */
const FORBID_CONFIRM_RE = /发布|提交|取消|关闭|删除|返回|放弃|重置/;

/* 封面层（弹窗/遮罩）识别用：只认和封面编辑有关的层，避免把"发布确认框"当成封面弹窗 */
const COVER_LAYER_RE = /封面|裁剪|上传图片|选择图片|设置封面|封面图/;
/* 封面层里的"确认动作"文字（用来判断这一层是不是待确认的封面编辑层） */
const CONFIRMISH_RE = /确定|确认|完成|保存|下一步|使用封面/;
/* 平台成功文案：一点号/百家号在封面写入表单后会短暂提示「上传成功」「封面已更新」 */
const SUCCESS_TEXT_RE = /(封面|图片).{0,8}(上传成功|设置成功|保存成功|已更新|上传完成)|^(上传成功|设置成功|保存成功|封面已更新)$/;

/* ============================================================================
 * AI 学到的本地规则（t10，规则库由 lib/ai-assist.js 维护，这里只读/回写计数）
 *
 * 为什么要有兜底：一点号/懂车帝这类自绘浮层改版后，通用扫描和平台配置都会同时失效；
 * ai-bridge 把这些平台的人工操作 learn 成本地规则（selector），下次优先按它点。
 * 规则是**软优先**：找不到元素 / 点了没反应 → 记一次失败并降级回通用扫描，
 * 失败绝不能影响发布（规则库异常一律吞掉）。
 * ========================================================================== */
const LEARNED_MIN_SUCCESS = 1;    // successCount 达到多少才值得优先尝试
const LEARNED_MAX_NET_FAIL = 2;   // 连续净失败几次后本进程不再信任该规则（等到规则库被人工更新）
const LEARNED_STEP_OPEN = 'cover-open';
const LEARNED_STEP_CONFIRM = 'cover-confirm';

/**
 * 平台自定义的确认词（platform.publish.coverConfirm）优先于通用词。
 * 一点号实测确认按钮就是「确定」（t1 探测），懂车帝/百家号也是「确定/完成」，
 * 平台自己声明可以减少猜词，但不会关掉通用兜底：声明没命中时仍走 CONFIRM_WORDS。
 */
function coverConfirmWordsOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverConfirm;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = [];
  for (const w of list.concat(CONFIRM_WORDS)) {
    if (typeof w !== 'string') continue;
    const t = w.trim();
    if (t && out.indexOf(t) < 0) out.push(t);
  }
  return out;
}

/**
 * platform.publish.coverOverlayHint 混用两种形态（与 impl-platform 约定 2026-11-09）：
 *   - 以 `[` / `.` / `#` 开头 → CSS 选择器，直接拼进遮罩检测
 *   - 其它 → 文字 token，在候选容器 innerText 里匹配
 * 一点号的封面弹层没有 role=dialog / class*=modal，DIALOG_SEL 完全命不中，
 * 这份 hint 就是给它准备的"补丁选择器"。
 */
function overlayHintOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverOverlayHint;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const sels = [];
  const texts = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (!t) continue;
    if (/^[\[.#]/.test(t)) sels.push(t);
    else texts.push(t);
  }
  return { sels: sels, texts: texts };
}

/** platform.publish.coverPreview：图片已经进表单的 DOM 证据（缩略图容器 / img） */
function coverPreviewOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverPreview;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((s) => typeof s === 'string' && s.trim());
}

/** platform.publish.coverDrop：汽车之家这种"只能拖拽、DOM 里没有 file 框"的封面入口 */
function coverDropOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverDrop;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((s) => typeof s === 'string' && s.trim());
}

/**
 * platform.publish.coverFrameHost：跨域封面编辑器所在的 frame 域名（汽车之家）。
 * 声明后扫描只认该 frame 里的输入框 —— 主页面上的隐藏图片框/运营位框一律不参与，
 * 避免"图塞进主页面的焦点图，iframe 里其实没换"。
 */
function coverFrameHostOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverFrameHost;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

/**
 * platform.publish.coverFrame：封面编辑器 iframe 的选择器（汽车之家 mofangIframe）。
 * 该 iframe 在点「+」/「替换」之前**根本不存在**，所以"iframe 已出现"本身就是入口点开的证据。
 */
function coverFrameOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverFrame;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((s) => typeof s === 'string' && s.trim());
}

/**
 * platform.publish.coverIgnore：页面上"看起来像封面框、其实不是"的容器选择器。
 * 汽车之家「我要上首页」的三张焦点图（accept .jpg/.jpeg/.png）上下文也含「封面」，
 * 扫描时必须整块跳过，否则封面图会进运营位、真正的封面框反而空着。
 */
function coverIgnoreOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverIgnore;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((s) => typeof s === 'string' && s.trim());
}

/**
 * 读图片像素尺寸（只为了判断"横图/竖图与目标槽是否匹配"，不引第三方依赖）。
 * 支持 PNG / JPEG / GIF / WebP；读不出来返回 null，调用方按"未知"处理，不阻断上传。
 */
function readImageSize(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const b = buf.subarray(0, n);
    // PNG: 8 字节签名 + IHDR
    if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), type: 'png' };
    }
    // GIF
    if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
      return { width: b.readUInt16LE(6), height: b.readUInt16LE(8), type: 'gif' };
    }
    // WebP（VP8X / VP8 / VP8L）
    if (b.length > 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      const fourcc = b.toString('ascii', 12, 16);
      if (fourcc === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3), type: 'webp' };
      if (fourcc === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, type: 'webp' };
      if (fourcc === 'VP8L') {
        const bits = b.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, type: 'webp' };
      }
    }
    // JPEG: 逐段扫 SOF0/1/2
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i += 1; continue; }
        const marker = b[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = b.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5), type: 'jpeg' };
        }
        i += 2 + len;
      }
    }
  } catch (e) { /* 读不出来就当未知 */ }
  return null;
}

/**
 * 槽位方向与图片方向不一致的告警（一点号「请选择横版封面」、视频号 3:4 槽都会踩）
 *
 * 为什么必须单独判：选槽是"点页签"，点到了、封面框也换了，但**塞进去的图方向不对**时
 * 平台仍会接受文件，只是在服务端按槽比例硬裁（竖图进 16:9 = 只剩中间一条）。
 * 这种"上传成功但封面被裁烂"用户是看不出来的，所以这里按像素比例给一条明确告警。
 * 只判方向（横/竖），不判精确比例：平台允许一定范围内裁切，误报会变成噪音。
 */
function slotOrientationWarning(coverPath, slotCfg, slotLabel) {
  if (!slotCfg || !slotCfg.ratio) return '';
  const size = readImageSize(coverPath);
  if (!size || !size.width || !size.height) return '';
  const m = String(slotCfg.ratio).match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
  if (!m) return '';
  const wantLandscape = Number(m[1]) >= Number(m[2]);
  const isLandscape = size.width >= size.height;
  if (wantLandscape === isLandscape) return '';
  /* 近正方形（1×1 占位图 / 500×500）方向无从判断，别拿它报方向错——测试夹具就是 1×1 PNG，
   * 线上也有平台先回一张正方形占位图。差异 <12% 视为正方形。 */
  const long = Math.max(size.width, size.height);
  const short = Math.min(size.width, size.height);
  if (long > 0 && (long - short) / long < 0.12) return '';
  return '⚠ 封面图是' + (isLandscape ? '横图' : '竖图') + '（' + size.width + '×' + size.height +
    '），与「' + (slotLabel || '') + '」槽要求的 ' + slotCfg.ratio + ' 方向不一致，平台可能裁切/拒收，请人工核对';
}

/**
 * 确认按钮的命中规则（比"完全相等"宽松一点，但不会命中「取消」）
 * 搜狐号的上传管理器是 <p class="button positive-button">确定</p>，
 * 既不是 button 也不是 div，所以扫描必须按"叶子节点"而不是标签名来找。
 */
function matchConfirmText(text, words) {
  const t = String(text == null ? '' : text).replace(/\s+/g, '').trim();
  if (!t || t.length > 8) return '';
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (t === w) return w;
    // 「确定选择」「确认使用」「完成裁剪」这类后缀也算（只在 确定/确认/完成 上放开，避免误伤）
    if ((w === '确定' || w === '确认' || w === '完成') && t.indexOf(w) === 0) return w;
  }
  return '';
}


const DIALOG_SEL = [
  '[role="dialog"]', '[role="modal"]',
  '[class*="modal"]', '[class*="Modal"]', '[class*="dialog"]', '[class*="Dialog"]',
  '[class*="drawer"]', '[class*="Drawer"]', '[class*="popup"]', '[class*="Popup"]',
  '[class*="crop"]', '[class*="Crop"]',
  /* 一点号（t1 实测 data/probe/bjh-yidian.md）：封面面板是 .upload-container（fixed z=1001），
   * 既不是 role=dialog 也没有 modal/dialog 类名，旧 DIALOG_SEL 完全命不中 →
   * 「弹窗还开着」被读成已关闭 → 没点确定的封面上报成功。裁剪容器 .croper-pic 同理。 */
  '[class*="upload-container"]', '[class*="croper"]',
].join(',');

// 找封面输入框的分数门槛。
// 纯图片框 10+1=11 **不够** —— 页面上随便一个评论/回复的图片框就是 11 分
// （知乎视频发布页的「分享你此刻的想法」评论框 accept=image/*，2026-11-04 实测就把它当成封面框了）。
// 所以：纯图片框必须再带一点"封面证据"（上下文/属性/弹窗），至少 12 分才算。
//   图片 accept + 封面上下文 = 18+  图片 accept + 在弹窗里 = 16+  空 accept + 封面上下文 = 12
const SCORE_THRESHOLD = 12;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 调试开关：AH_COVER_DEBUG=1 时把每一步的判定打到 stderr */
const dbg = (...a) => { if (process.env.AH_COVER_DEBUG) console.error('[cover]', ...a); };

/* ---------------- 页面内执行的纯函数（必须自包含，不能引用模块变量） ---------------- */

function pageScan(args) {
  const pickMark = args.pickMark;
  const videoMark = args.videoMark;
  const inputs = Array.prototype.slice.call(document.querySelectorAll('input[type=file]'));
  for (const el of inputs) el.removeAttribute(pickMark);
  if (!inputs.length) return { found: false, total: 0, reason: 'empty' };

  const cands = [];
  // 被「accept 明确不是图片」这条硬规则剔掉的框数：全被剔干净时要给出准确原因，
  // 否则会报成"页面上只有视频输入框"，排查的人会以为平台没渲染封面区。
  let nonImage = 0;
  /* t15 汽车之家：页面上另有「我要上首页」运营位的图片 input，祖先文案里也带「封面」，
   * 不按平台声明排除就会被扫成封面框，把封面图塞进焦点图（t2 dcd-autohome.md 实测）。 */
  let ignored = 0;
  for (const el of inputs) {
    if (el.getAttribute(videoMark) === '1') continue;
    if (args.ignore && args.ignore.length) {
      let skip = false;
      for (const sel of args.ignore) {
        try { if (el.closest(sel)) { skip = true; break; } } catch (e) { /* 非法选择器忽略 */ }
      }
      if (skip) { ignored += 1; continue; }
    }
    // 平台可以限定"封面框必须在这个容器里"（快手：封面框只在「封面截取」弹窗内出现，
    // 描述区下方还有一个 image/* 框，不限定范围就会把封面塞进那个无关的框）。
    if (args.scope && args.scope.length) {
      let inScope = false;
      for (const sel of args.scope) {
        try { if (el.closest(sel)) { inScope = true; break; } } catch (e) { /* 非法选择器忽略 */ }
      }
      if (!inScope) continue;
    }
    const accept = String(el.getAttribute('accept') || '').toLowerCase().replace(/\s+/g, '');
    const hasVideo = accept.indexOf('video') >= 0 || /\.(mp4|mov|m4v|avi|mkv|flv|webm)/.test(accept);
    const hasImage = accept.indexOf('image') >= 0 || /\.(jpe?g|png|webp|bmp|gif)/.test(accept);
    // accept="*/*" 这类通配等于"不限类型"，没写 image 也不代表它不是图片框
    const wildcard = accept.indexOf('*') >= 0;
    // 纯视频框（或 video+image 混用但没写 image 的）一律不要
    if (hasVideo && !hasImage) continue;
    /* accept 明确列了非图片类型（.txt/.zip/.doc/字幕…）且不含 image → 它不可能是封面框。
     * B 站投稿页的 accept=".txt"（字幕导入）/ ".zip" 框就长在封面区上下文里：
     * 老逻辑靠"上下文含封面"给它们凑到 12 分，于是 png 被塞进字幕框 ——
     * 平台毫无反应，函数却因为"文件提交成功"报「直接命中」，封面永远没变。
     * 注意 accept 为空串、含 * 的通配都必须保留：很多平台的图片框压根不写 accept。 */
    if (accept && !wildcard && !hasImage) { nonImage += 1; continue; }

    let ctx = '';
    let node = el.parentElement;
    for (let d = 0; d < 6 && node; d += 1, node = node.parentElement) {
      const t = String(node.innerText || '').replace(/\s+/g, ' ').trim();
      if (t) { ctx = t.slice(0, 200); break; }
    }
    const attrs = [el.id, el.name, el.className ? String(el.className) : '',
      el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || ''].join(' ');
    const rect = el.getBoundingClientRect();

    // 祖先被 display:none 藏起来的，多半是"没点开就渲染好了的弹窗"。
    // 直接往里塞文件，界面上什么都不会变 → 判定为"疑似未展开"，降权，先去点入口。
    let blocked = false;
    let anc = el.parentElement;
    for (let d = 0; d < 8 && anc; d += 1, anc = anc.parentElement) {
      const cs = getComputedStyle(anc);
      if (cs.display === 'none' || cs.visibility === 'hidden') { blocked = true; break; }
    }

    let score = hasImage ? 10 : 3;
    if (/封面|cover/i.test(ctx)) score += 8;
    if (/封面|cover/i.test(attrs)) score += 6;
    if (/视频|video/i.test(ctx) && !/封面|cover/i.test(ctx)) score -= 8;
    if (rect.width > 0 && rect.height > 0) score += 1;
    // 弹窗里的图片框基本就是封面/素材库上传框（评论框、头像框都不在弹窗里）
    if (args.dialogSel && el.closest(args.dialogSel)) score += 6;
    /* 百家号双封面卡：刚点过的那张卡（MARK_SLOT）里的 file 框优先。
     * 两张卡各有一个 image input、上下文文案也一模一样，纯按分数扫会永远命中同一张，
     * 第二张图就被塞回第一张卡里（页面看起来"传了两次"，实际只有一个槽有图）。 */
    if (args.anchorMark) {
      const anchor = document.querySelector('[' + args.anchorMark + '="1"]');
      if (anchor) {
        let node = el;
        for (let d = 0; d < 8 && node; d += 1, node = node.parentElement) {
          if (node.contains && node.contains(anchor)) { score += 14; break; }
        }
      }
    }
    if (blocked) {
      /* 汽车之家（t15）：声明了 coverHiddenInput 的平台，封面框**本来就是 display:none**
       * （iframe 里 el-upload 的 file 框 0×0，靠「替换图片」触发 filechooser 收文件）。
       * 这时"隐藏"是设计如此、不是"弹窗没展开"，继续扣 6 分会让它永远低于阈值，
       * 6s 扫描找不到封面框 → 掉进拖拽兜底（拖错目标就是"封面区全空"）。
       * 补 +6 抵消扣分并给一点权重，配合 usable() 的 hiddenInputOk 放行。 */
      score += (args && args.allowHidden) ? 6 : -6;
    }
    /* 汽车之家 iframe 里的 el-upload：input 自己是 display:none（祖先都可见），
     * blocked 只查祖先所以抓不到它。平台声明 coverHiddenInput 时按"已知封面框"加分，
     * 否则 10 分（image accept）永远过不了 12 分阈值。 */
    if (args && args.allowHidden && hasImage) {
      const selfHidden = getComputedStyle(el).display === 'none' || el.offsetParent === null;
      if (selfHidden) score += 6;
    }
    cands.push({ el: el, score: score, accept: accept, ctx: ctx, blocked: blocked });
  }

  if (!cands.length) {
    return { found: false, total: inputs.length, reason: nonImage ? 'no-image' : 'video-only', nonImage: nonImage };
  }
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  const bRect = best.el.getBoundingClientRect();
  const info = {
    score: best.score, accept: best.accept, ctx: best.ctx.slice(0, 80),
    total: inputs.length, blocked: best.blocked,
    /* 输入框身份：选槽之后要靠它判断"封面框到底换没换"。
     * 只看"点击没报错"会把"点到了容器、页面毫无变化"也记成切槽成功 —— 那正是这次要修的 bug 形态。
     * 判定只能用**身份**（在全部 file 框里的序号）+ 文件框总数，**不能用样式/几何**：
     *   - 弹窗渲染慢时，切槽前的那个 input 是"在 DOM 但 display:none"，切槽后它自己变可见 → 宽高变了；
     *   - 激活的页签常被平台加 is-active 之类的类名 → className 变了；
     * 这两种都会让"同一个 input"看起来"变了"，于是把"没切过去"判成"已切到"。
     * 所以 sig 只放身份信息，宽高/类名只留在 info 里供日志阅读。 */
    idx: inputs.indexOf(best.el),
    /* t3 F16：weakDirect（"没弹窗、文件进了框"直接算生效）必须确认这个框是**可见**的。
     * 百家号没点开封面弹层时，藏着的那两个 media 框也能 setInputFiles 成功，
     * 但界面毫无变化 —— 只看 files>0 会把它报成"封面已提交"。 */
    visible: bRect.width > 0 && bRect.height > 0,
    sig: [inputs.indexOf(best.el), best.el.id || '', best.el.name || '',
      String(best.el.className || '').slice(0, 60),
      Math.round(bRect.width) + 'x' + Math.round(bRect.height), best.accept].join('|'),
  };
  if (best.score < args.threshold) return { found: false, reason: 'low-score', info: info };
  best.el.setAttribute(pickMark, '1');
  return { found: true, info: info };
}

function pageMarkTrigger(args) {
  const mark = args.mark;
  const words = args.words;
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + ']'))) {
    el.removeAttribute(mark);
  }
  const all = Array.prototype.slice.call(document.querySelectorAll('button,a,span,div,label,p,i,em,strong,li'));
  const hits = [];
  for (const el of all) {
    const t = String(el.innerText || '').replace(/\s+/g, '').trim();
    if (!t || t.length > 12) continue;
    let word = '';
    let rank = -1;
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i];
      if (t.indexOf(w) >= 0) { word = w; rank = i; break; }
    }
    if (!word) continue;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    // 只保留最内层可点元素：内部还有按钮/链接就说明它是容器
    if (el.querySelector('button,a')) continue;
    hits.push({ el: el, area: r.width * r.height, text: t, word: word, rank: rank });
  }
  if (!hits.length) return null;
  // 词序优先、面积其次：平台自带的精准文案（custom 排在最前）必须压过通用词。
  // 小红书就是典型 —— 「设置封面」是区块标题（点了没反应），真正入口是 hover 出来的「编辑封面」，
  // 只按面积排序会先点到区块标题，然后误判"入口点过了"。
  hits.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.area - b.area));
  const best = hits[0];
  best.el.setAttribute(mark, '1');
  return { text: best.text, word: best.word };
}

/**
 * 标记"要切过去的封面槽位"（视频号 3:4 / 抖音「设置竖封面」这类页签）
 *
 * 为什么要单独一个函数，而不复用 pageMarkTrigger：
 *   pageMarkTrigger 的匹配是"包含"且允许 12 字长文案 —— 那是找入口用的（「更换封面」）。
 *   槽位文案极短（'3:4'、'竖版封面'），用宽松规则会命中"3:4 主页卡片，建议上传…"这种整段说明文字，
 *   点上去什么都不会发生。所以这里：文案长度 ≤ 8、精确相等优先、包含其次、取面积最小的那个。
 */
function pageClickSlot(args) {
  const mark = args.mark;
  const selectors = args.selectors || [];
  const picks = args.picks || [];
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + ']'))) {
    el.removeAttribute(mark);
  }
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width > 4 && r.height > 4)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };
  const markIt = (el) => {
    el.setAttribute(mark, '1');
    // 槽位常在可视区外（弹窗里并排两个 tab），先滚进来再点，否则点击会落在别的元素上
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* 忽略 */ }
    return true;
  };

  // ① 平台给的 CSS（最可靠，各平台自己校准过的类名）
  for (const sel of selectors) {
    let nodes = [];
    try { nodes = Array.prototype.slice.call(document.querySelectorAll(sel)); } catch (e) { continue; }
    const hits = [];
    for (const el of nodes) {
      if (!visible(el)) continue;
      /* 含 file 输入框的一定是"上传区/整个封面容器"，不是页签 ——
       * 点它什么都不会发生（社区实现要 `vertical-cover-wrap:has-text("3:4")` 才能消歧到页签）。
       * 宁可回去走文案兜底，也不要点一个大容器然后谎报切槽成功。 */
      if (el.querySelector('input[type="file"]')) continue;
      const r = el.getBoundingClientRect();
      hits.push({ el: el, area: r.width * r.height });
    }
    if (!hits.length) continue;
    // 同类名命中多个时取最小的那个（页签/角标比包裹层小），避免点在包住整块的容器上
    hits.sort((a, b) => a.area - b.area);
    const el = hits[0].el;
    markIt(el);
    // 带上元素上的短文案，日志里写「已点「3:4 竖版」并观察到封面框切换」比写选择器好读得多
    const label = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 12);
    return { how: 'selector', sel: sel, text: label };
  }
  if (!picks.length) return null;

  /* ② 文案兜底。排序三级：
   *   1. **可交互优先**：页面上常同时有纯文案标签 `3:4`（说明文字）和真页签 `3:4 竖版`，
   *      只按"精确优先"会点到标签，点了什么都不会发生。所以 cursor:pointer / role=tab /
   *      button / label / 类名含 tab 的元素排在纯文本节点前面。
   *   2. 精确相等优先于包含（rank < picks.length 表示精确）。
   *   3. 同 rank 内面积小的优先（页签比包住它的整块小）。 */
  const isInteractive = (el) => {
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'button' || tag === 'label' || tag === 'a') return true;
    if (el.getAttribute && el.getAttribute('role') === 'tab') return true;
    if (el.closest && el.closest('button,a,[role="tab"],label')) return true;
    if (/tab/i.test(String(el.className || ''))) return true;
    try { if (getComputedStyle(el).cursor === 'pointer') return true; } catch (e) { /* 忽略 */ }
    return false;
  };
  const hits = [];
  const all = Array.prototype.slice.call(document.querySelectorAll('button,a,span,div,label,p,i,em,strong,li'));
  for (const el of all) {
    const t = norm(el.innerText || el.textContent);
    if (!t || t.length > 8) continue; // 槽位文案很短，长文案一定不是它
    let rank = -1;
    for (let i = 0; i < picks.length; i += 1) {
      if (t === picks[i]) { rank = i; break; }
    }
    if (rank < 0) {
      for (let i = 0; i < picks.length; i += 1) {
        if (t.indexOf(picks[i]) >= 0) { rank = picks.length + i; break; }
      }
    }
    if (rank < 0) continue;
    if (el.querySelector('button,a')) continue; // 容器不算（innerText 是整块）
    /* 和 selectors 分支同一道闸门：包含 file input 的元素是"上传区"不是页签。
     * picks 兜底尤其危险 —— 一个 `<label for="封面文件">设置横封面</label>` 会被 isInteractive
     * 抬成最高优先级，点下去直接拉起系统文件选择框，Playwright 会当弹出/导航处理，流程当场卡死。 */
    if (el.querySelector('input[type="file"]')) continue;
    const lab = el.closest ? el.closest('label') : null;
    if (lab) {
      const ctl = lab.control; // <label for> 指向的控件
      if ((ctl && String(ctl.type || '').toLowerCase() === 'file') ||
          lab.querySelector('input[type="file"]')) continue;
    }
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    hits.push({ el: el, text: t, rank: rank, interactive: isInteractive(el) ? 1 : 0,
      area: r.width * r.height });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => (b.interactive - a.interactive) || (a.rank - b.rank) || (a.area - b.area));
  const best = hits[0];
  markIt(best.el);
  return { how: 'text', text: best.text };
}

/**
 * 标记"封面缩略图"，用来 hover 出隐藏入口。
 *
 * 小红书（2026-11-04 实测）：封面入口 `div.cover-edit-entry`（文案「编辑封面」）
 * hover 之前 getBoundingClientRect 是 0×0，任何"按可见文字找入口"的扫描都会漏掉它，
 * 于是上传封面永远停在"未找到封面输入框"。真入口不是区块标题「设置封面」，
 * 而是缩略图 hover 之后浮出来的那层操作条。
 */
function pageMarkCoverHover(args) {
  const mark = args.mark;
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + ']'))) {
    el.removeAttribute(mark);
  }
  const cands = [];
  const nodes = document.querySelectorAll(
    '[class*="cover"],[class*="Cover"],[class*="poster"],[class*="Poster"]'
  );
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (!(r.width >= 60 && r.height >= 60)) continue;
    if (r.width > 460 || r.height > 660) continue; // 整块容器不算，要缩略图本身
    const cs = getComputedStyle(el);
    const hasBg = /url\(/.test(String(cs.backgroundImage || ''));
    const hasImg = !!el.querySelector('img');
    // 缩略图常是"外层 div + 内层 background-image"，只看自身会漏掉，往下再看两层
    let bgChild = false;
    if (!hasBg && !hasImg) {
      const kids = el.querySelectorAll('div,span,a,li');
      for (let i = 0; i < kids.length && !bgChild; i += 1) {
        if (/url\(/.test(String(getComputedStyle(kids[i]).backgroundImage || ''))) bgChild = true;
      }
    }
    if (!hasBg && !hasImg && !bgChild) continue;
    cands.push({ el: el, area: r.width * r.height });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a.area - b.area);
  const best = cands[0];
  best.el.setAttribute(mark, '1');
  return { cls: String(best.el.className || '').slice(0, 60) };
}

/**
 * 标记"封面遮罩层"（弹窗 / 浮层 / 全屏上传面板）
 *
 * 为什么不能再只靠 DIALOG_SEL（2026-11-09 一点号实锤）：
 *   一点号点「上传封面 / 选择封面」后弹出的是普通 div 浮层（position:fixed + 高 z-index），
 *   class 里既没有 modal 也没有 dialog，role 也不是 dialog。于是：
 *     · 确认阶段 pageMarkConfirm 在 DIALOG_SEL 里找不到「确定」→ 一次都没点；
 *     · 校验阶段 readDialogs 也读不到它 → 误判"弹窗已关闭" → 谎报成功。
 *   用户看到的就是"卡死在封面选择"。
 *
 * 识别规则（任一命中即候选）：
 *   a) DIALOG_SEL（原有逻辑，覆盖 B站/头条/知乎/搜狐这些规范弹窗）
 *   b) platform.publish.coverOverlayHint 里的 CSS / 文字 token（平台实测补丁）
 *   c) 通用启发式：position fixed|absolute、z-index ≥ 10、可见、≥120×80、
 *      文案含 封面/裁剪/上传图片/设置封面，并且**不含视频 file 框**（整页容器会被这条挡掉）
 * 只保留"最内层"候选：全屏 wrapper + 内层 .el-dialog 同时命中时，标记内层，
 * 避免把整页包裹层当成封面层，进而在里面误点到表单底部的「发布」。
 *
 * @returns {{open:number, texts:string[]}}
 */
function pageMarkOverlays(args) {
  const mark = args.mark || 'data-ah-cover-overlay';
  const dialogSel = args.dialogSel || '';
  const hintSels = args.hintSels || [];
  const hintTexts = args.hintTexts || [];
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + ']'))) {
    el.removeAttribute(mark);
  }
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const cands = [];
  const add = (el) => { if (el && cands.indexOf(el) < 0) cands.push(el); };
  /* 平台显式 hint 命中的元素单独记一份：它们可能是"面板里根本没有封面二字"的自绘弹层
   * （一点号 .upload-container 里是横版/竖版单选 + 本地上传 + 确定，文案里不一定有「封面」）。
   * 对这些元素放宽"必须含封面词"，但要求它确实可操作（有 file 框 / 有确认词）。 */
  const hinted = [];
  if (dialogSel) {
    try { for (const el of document.querySelectorAll(dialogSel)) add(el); } catch (e) { /* 非法选择器忽略 */ }
  }
  for (const sel of hintSels) {
    try {
      for (const el of document.querySelectorAll(sel)) { add(el); hinted.push(el); }
    } catch (e) { /* 忽略 */ }
  }
  // c) 通用启发式：先过尺寸（便宜），再算样式（贵）
  /* 判据来自 t3 审阅（data/probe/core-audit.md F07/F08）：一点号/百家号的自绘封面层
   * 不在 DIALOG_SEL 里，特征是「position fixed|absolute + 高 z-index + 可见 + 含封面相关文字」。
   * z-index 门槛取 100、面积取视口 15%：百家号底部 operatorWrapper（z-index 210，
   * 只有「存草稿/定时发布/发布」）面积小且没有封面词，两道都会被挡掉。 */
  const vwH = window.innerWidth || 1280;
  const vhH = window.innerHeight || 800;
  const nodes = document.querySelectorAll('div,section,aside,form,main');
  for (let i = 0; i < nodes.length && cands.length < 120; i += 1) {
    const el = nodes[i];
    const r = el.getBoundingClientRect();
    if (!(r.width >= 120 && r.height >= 80)) continue;
    if ((r.width * r.height) < (vwH * vhH * 0.15)) continue;
    let cs;
    try { cs = getComputedStyle(el); } catch (e) { continue; }
    if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
    const z = parseInt(cs.zIndex, 10);
    if (!(z >= 100)) continue;
    add(el);
  }
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width >= 80 && r.height >= 50)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };
  // 视频框所在的容器 = 页面主表单/视频上传区，不是"封面遮罩层"
  const hasVideoInput = (el) => {
    try {
      return !!el.querySelector('input[type="file"][accept*="video"],input[type="file"][accept*=".mp4"],input[type="file"][accept*="mp4"]');
    } catch (e) { return false; }
  };
  /* 标题/正文输入框在候选里 → 它是发布表单，不是封面弹窗。
   * 微博上传完成后「上传完成 667.00MB/ 667.00MB」那层容器同样 fixed + 高 z-index、文案里又有「上传封面」，
   * 会被通用启发式误标成封面浮层，于是封面明明没开也判 need_confirm（job_cc25137d8ec0 实测）。 */
  const hasPostField = (el) => {
    try {
      const fields = el.querySelectorAll('input[type="text"], textarea, [contenteditable="true"]');
      for (const f of fields) {
        const fr = f.getBoundingClientRect();
        if (fr.width < 80 || fr.height < 16) continue;
        const sig = String(f.getAttribute('placeholder') || '') + ' ' +
          String(f.getAttribute('aria-label') || '') + ' ' + String(f.getAttribute('name') || '') + ' ' +
          String(f.className || '');
        if (/标题|正文|描述|简介|摘要|title|desc|summary|content/i.test(sig)) return true;
      }
    } catch (e) { /* 忽略 */ }
    return false;
  };
  const coverish = (el) => {
    const text = norm(el.innerText);
    const cls = String(el.className || '') + ' ' + String(el.id || '');
    const hinted = hintTexts.some((t) => text.indexOf(t) >= 0);
    // 注意：页面内执行的函数拿不到模块作用域，正则必须写在这里（不能引用 COVER_LAYER_RE）
    const textHit = /封面|裁剪|上传图片|选择图片|设置封面|封面图/.test(text) || /封面|cover/i.test(cls) || hinted;
    if (!textHit) return false;
    // 必须真的像"封面编辑层"：有确认按钮 / 有 file 框 / 文案里有上传 / 平台 hint 命中
    const actionable = /确定|确认|完成|保存|下一步|使用封面/.test(text) || !!el.querySelector('input[type="file"]') ||
      /上传/.test(text) || hinted;
    return !!actionable;
  };
  const list = cands.filter((el) => {
    if (!visible(el)) return false;
    if (hasVideoInput(el)) return false;
    /* 发布表单/视频上传卡片不是封面层（见 hasPostField 注释）。 */
    if (hasPostField(el)) return false;
    const text = norm(el.innerText);
    /* 视频上传进度文案（微博「上传完成 667.00MB/ 667.00MB」）说明这是视频卡片，不是封面浮层。 */
    if (/\d+(?:\.\d+)?\s*(?:MB|GB|TB)\s*\/\s*\d+(?:\.\d+)?\s*(?:MB|GB|TB)/i.test(text)) return false;
    // 纯发布确认层（「确认发布 / 定时发布」）不是封面层
    if (/^(确认)?(发布|提交)/.test(text) && !/封面|裁剪/.test(text)) return false;
    /* 百家号 z-index 210 的底部 operatorWrapper：只有存草稿/定时发布/预览并发布。
     * 它同样是 fixed + 高 z-index + 大面积，靠文案特征排除（F07）。 */
    if (/存草稿|定时发布|预览并发布|立即发布/.test(text) && !/封面|裁剪/.test(text)) return false;
    if (coverish(el)) return true;
    /* hint 命中的容器：允许没有「封面」二字，但必须真的可操作 + 不是纯发布层。
     * 一点号 .upload-container 就是这种（t1 实锤，data/probe/bjh-yidian.md）。 */
    if (hinted.indexOf(el) >= 0) {
      return !!el.querySelector('input[type="file"]') || /确定|确认|完成|下一步|使用封面/.test(text);
    }
    return false;
  });
  // 只留最内层：按面积升序，容纳了已选元素的更大容器直接跳过
  list.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return ra.width * ra.height - rb.width * rb.height;
  });
  const kept = [];
  for (const el of list) {
    if (kept.some((inner) => el !== inner && el.contains(inner))) continue;
    kept.push(el);
  }
  const texts = [];
  for (const el of kept) {
    el.setAttribute(mark, '1');
    texts.push(norm(el.innerText).slice(0, 60));
  }
  return { open: kept.length, texts: texts.slice(0, 3) };
}

/**
 * 在封面弹层/遮罩里找「×」关闭按钮（t3 core-audit F08 的兜底）。
 *
 * 为什么要兜底：一点号这类自绘弹层如果「确定」被禁用（比如图还没传完）或文案被改成图标，
 * 确认永远点不到，弹层就一直挡在标题/正文上面 —— 后面的填写全部点不中（用户看到的"卡死在封面选择"）。
 * 点 × 会把本次选择丢弃，所以调用方必须把结果记成"未生效，需人工"，不能因为"弹层关了"就算成功。
 * 只认「×/✕/⨯」符号或 aria-label/title 含 关闭/close 的小按钮，绝不按文字「关闭」去找（容易点错成取消整个发布）。
 */
function pageMarkOverlayClose(args) {
  const mark = args.mark || 'data-ah-cover-close';
  const overlayMark = args.overlayMark || 'data-ah-cover-overlay';
  const dialogSel = args.dialogSel || '';
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + ']'))) {
    el.removeAttribute(mark);
  }
  const roots = [];
  for (const el of document.querySelectorAll('[' + overlayMark + ']')) roots.push(el);
  if (dialogSel) {
    try { for (const el of document.querySelectorAll(dialogSel)) roots.push(el); } catch (e) { /* 忽略 */ }
  }
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  for (const root of roots) {
    const r0 = root.getBoundingClientRect();
    if (!(r0.width >= 80 && r0.height >= 50)) continue;
    const nodes = root.querySelectorAll('button,a,span,i,div,em');
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (el.children.length > 1) continue;
      const t = norm(el.innerText || el.textContent);
      const label = String(el.getAttribute('aria-label') || el.getAttribute('title') || '');
      const isCross = /^[×✕⨯xX]$/.test(t) || (/^(关闭|close)$/i.test(norm(label)) && t.length <= 2);
      if (!isCross) continue;
      const r = el.getBoundingClientRect();
      if (!(r.width >= 8 && r.height >= 8)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      el.setAttribute(mark, '1');
      return { found: true, text: t || '关闭', x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }
  }
  return { found: false, text: '' };
}

/**
 * 读「封面图编辑」二次浮层是否还开着（t13，一点号 qa 真机 job_78d0cb586e29）。
 *
 * 为什么不能复用 pageMarkOverlays/readOverlays：
 *   编辑层的特征文案是「封面图编辑 / 重选封面 / 确认」，不一定带「上传/裁剪」，
 *   也不一定 position:fixed（有的平台是 relative 大面板），更不在 DIALOG_SEL 里。
 * 这里用文本节点反查：找到编辑层标题文本 → 向上找≥200×120 的容器 → 认为编辑层还开着。
 * 只读，不点任何东西。
 */
function pageEditLayerState(args) {
  const words = (args && args.words) || ['封面编辑', '封面图编辑', '重选封面', '编辑封面图', '封面裁剪'];
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '');
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width >= 4 && r.height >= 4)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };
  let root = null;
  try {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n = null;
    while ((n = walker.nextNode())) {
      const t = norm(n.nodeValue);
      if (!t || t.length > 20) continue;
      if (!words.some((w) => t.indexOf(w) >= 0)) continue;
      const el = n.parentElement;
      if (!el || !visible(el)) continue;
      let p = el;
      for (let i = 0; p && i < 10; i += 1, p = p.parentElement) {
        const pr = p.getBoundingClientRect();
        if (pr.width >= 200 && pr.height >= 120 && pr.width <= window.innerWidth * 0.999 && pr.height <= window.innerHeight * 0.999) {
          /* 用 textContent 而不是 innerText：编辑层的「确认」可能暂时 display:none（图片没加载完），
           * innerText 会把它漏掉，导致"编辑层明明开着却判成已关闭"（t13 fixture [15]/[16] 现场）。 */
          const pt = norm(p.textContent);
          if (/确定|确认|完成|保存|下一步|使用封面/.test(pt)) { root = p; break; }
        }
      }
      if (root) break;
    }
  } catch (e) { /* 忽略 */ }
  return {
    open: !!root,
    text: root ? norm(root.innerText || root.textContent).slice(0, 140) : '',
  };
}

/**
 * 在「封面图编辑」二次浮层里标记「确认 / 保存 / 完成」（t13）。
 *
 * 和 pageMarkConfirm 的区别：
 *   - 不依赖 DIALOG_SEL / MARK_OVERLAY，靠「编辑层特征文案」从确认按钮反查容器；
 *   - 不要求 button 标签（一点号底部是 div）；
 *   - **必须是最顶层**：用 elementFromPoint 校验按钮中心没有被更上层遮罩盖住。
 *     旧逻辑用 JS el.click() 兜底，会点到被编辑层盖住的底层「确定」—— 点成功了但界面没反应，
 *     这就是 qa 看到的"编辑面板留在屏幕上、假阴性 need_confirm"。
 *   - 点不中时返回候选文案，供 needConfirmReason 透传。
 */
function pageMarkEditConfirm(args) {
  const a = args || {};
  const mark = a.mark || 'data-ah-cover-edit-confirm';
  const editWords = a.editWords || ['封面编辑', '封面图编辑', '重选封面', '编辑封面图', '封面裁剪'];
  const words = a.confirmWords || ['确认', '确定', '保存', '完成', '完成裁剪', '下一步', '使用封面'];
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '');
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + '="1"]'))) {
    el.removeAttribute(mark);
  }
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width >= 8 && r.height >= 8)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };
  const nodes = document.querySelectorAll('div,span,button,a,p,li,label,i,strong,b,em');
  const cands = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!visible(el)) continue;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const txt = norm(el.innerText || el.textContent);
    if (!txt || txt.length > 8) continue;
    /* 「发布/提交/取消/关闭」永远不是编辑层确认（和 pageMarkConfirm 同一条硬闸） */
    if (/发布|提交|取消|关闭|删除|返回|放弃|重置/.test(txt)) continue;
    const hit = words.find((w) => txt === w) || words.find((w) => w.length >= 2 && txt.indexOf(w) === 0);
    if (!hit) continue;
    // 只保留最深的同名节点（父容器整段文本不会等于「确认」）
    let deeper = false;
    const kids = el.querySelectorAll('*');
    for (let k = 0; k < kids.length; k += 1) {
      if (norm(kids[k].innerText || kids[k].textContent) === txt) { deeper = true; break; }
    }
    if (deeper) continue;
    // 反查编辑层根：文字特征 + 尺寸，允许 relative/static 形态
    let p = el;
    let root = null;
    for (let d = 0; p && d < 10; d += 1, p = p.parentElement) {
      const pr = p.getBoundingClientRect();
      if (pr.width < 200 || pr.height < 120) continue;
      const pt = norm(p.innerText || p.textContent);
      if (editWords.some((w) => pt.indexOf(w) >= 0)) { root = p; break; }
    }
    if (!root) continue;
    const r = el.getBoundingClientRect();
    const x = Math.min(window.innerWidth - 2, Math.max(0, r.left + r.width / 2));
    const y = Math.min(window.innerHeight - 2, Math.max(0, r.top + r.height / 2));
    let onTop = false;
    try {
      const top = document.elementFromPoint(x, y);
      onTop = !!top && (top === el || el.contains(top) || (top.contains(el) && top === root));
    } catch (e) { /* 忽略 */ }
    const rootZ = parseInt(getComputedStyle(root).zIndex, 10) || 0;
    cands.push({ el: el, txt: txt, area: r.width * r.height, onTop: onTop, z: rootZ });
  }
  if (!cands.length) return { open: false, found: false, candidates: [] };
  // 顶层 > z-index 高 > 面积小（面积小 = 真正的按钮，不是整条工具栏）
  cands.sort((a2, b2) => (Number(b2.onTop) - Number(a2.onTop)) || (b2.z - a2.z) || (a2.area - b2.area));
  const best = cands[0];
  best.el.setAttribute(mark, '1');
  try { best.el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* 忽略 */ }
  return {
    open: true, found: true, text: best.txt, onTop: best.onTop,
    candidates: cands.slice(0, 8).map((c) => String(c.txt).slice(0, 8)),
  };
}

/**
 * 在封面弹窗内标记「横版封面 / 竖版封面」单选（t13，一点号 div.radio-container 形态）。
 *
 * 前提：只在**同时含「横版」和「竖版」的容器**里找，避免把页面其它地方的
 * 「横版」「竖版」标签（草稿列表/视频格式说明）当成封面槽点掉。
 * 返回元素当前样式快照，点完由 pageSlotRadioSelected 复核选中态。
 */
function pageMarkSlotRadio(args) {
  const a = args || {};
  const mark = a.mark || 'data-ah-cover-slot-radio';
  const words = Array.isArray(a.words) ? a.words : [];
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + '="1"]'))) {
    el.removeAttribute(mark);
    el.removeAttribute('data-ah-slot-before');
  }
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '');
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width >= 16 && r.height >= 10)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };
  const snap = (el) => {
    const cs = getComputedStyle(el);
    return JSON.stringify({
      bg: cs.backgroundColor, border: cs.borderColor, color: cs.color,
      opacity: cs.opacity, boxShadow: cs.boxShadow, outline: cs.outlineColor,
    });
  };
  const cands = [];
  const nodes = document.querySelectorAll('div,span,button,label,li,a');
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!visible(el)) continue;
    const txt = norm(el.innerText || el.textContent);
    if (!txt || txt.length > 8) continue;
    const hit = words.find((w) => txt === w) || words.find((w) => w.length >= 2 && txt.indexOf(w) === 0);
    if (!hit) continue;
    let p = el;
    let root = null;
    for (let d = 0; p && d < 10; d += 1, p = p.parentElement) {
      const pt = norm(p.innerText || p.textContent);
      if (pt.indexOf('横版') >= 0 && pt.indexOf('竖版') >= 0 && p.getBoundingClientRect().width >= 200) { root = p; break; }
    }
    if (!root) continue;
    let deeper = false;
    const kids = el.querySelectorAll('*');
    for (let k = 0; k < kids.length; k += 1) {
      if (norm(kids[k].innerText || kids[k].textContent) === txt) { deeper = true; break; }
    }
    if (deeper) continue;
    const r = el.getBoundingClientRect();
    const x = Math.min(window.innerWidth - 2, Math.max(0, r.left + r.width / 2));
    const y = Math.min(window.innerHeight - 2, Math.max(0, r.top + r.height / 2));
    let onTop = false;
    try {
      const top = document.elementFromPoint(x, y);
      onTop = !!top && (top === el || el.contains(top));
    } catch (e) { /* 忽略 */ }
    cands.push({ el: el, txt: txt, area: r.width * r.height, onTop: onTop, before: snap(el) });
  }
  if (!cands.length) return { found: false, candidates: [] };
  cands.sort((a2, b2) => (Number(b2.onTop) - Number(a2.onTop)) || (a2.area - b2.area));
  const best = cands[0];
  best.el.setAttribute(mark, '1');
  best.el.setAttribute('data-ah-slot-before', best.before);
  try { best.el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* 忽略 */ }
  return { found: true, text: best.txt, onTop: best.onTop, candidates: cands.slice(0, 6).map((c) => c.txt) };
}

/** 点完槽位单选后复核选中态（class / aria / input.checked / 祖先 class / 样式变化）。 */
function pageSlotRadioSelected(args) {
  const mark = (args && args.mark) || 'data-ah-cover-slot-radio';
  const el = document.querySelector('[' + mark + '="1"]');
  if (!el) return { selected: false, reason: '元素在点击后消失' };
  const clsOf = (node) => {
    const c = node && node.className;
    if (c == null) return '';
    return typeof c === 'string' ? c : String(c.baseVal || '');
  };
  const activeRe = /(^|[\s_-])(active|selected|checked|current|on|is-active|is-checked|radio-active|is-selected)([\s_-]|$)/i;
  const cls = clsOf(el);
  if (activeRe.test(cls)) return { selected: true, how: 'class=' + cls.slice(0, 60) };
  const aria = String(el.getAttribute('aria-pressed') || '') + '/' + String(el.getAttribute('aria-checked') || '');
  if (/true/.test(aria)) return { selected: true, how: 'aria=' + aria };
  const inp = el.querySelector('input[type="radio"],input[type="checkbox"]');
  if (inp && inp.checked) return { selected: true, how: 'input.checked' };
  let p = el.parentElement;
  for (let i = 0; p && i < 3; i += 1, p = p.parentElement) {
    const pc = clsOf(p);
    if (activeRe.test(pc)) return { selected: true, how: '祖先 class=' + pc.slice(0, 60) };
    const ai = p.querySelector('input[type="radio"]:checked,input[type="checkbox"]:checked');
    if (ai) return { selected: true, how: '祖先 input.checked' };
  }
  let before = {};
  try { before = JSON.parse(el.getAttribute('data-ah-slot-before') || '{}'); } catch (e) { before = {}; }
  const cs = getComputedStyle(el);
  const after = { bg: cs.backgroundColor, border: cs.borderColor, color: cs.color, opacity: cs.opacity, boxShadow: cs.boxShadow, outline: cs.outlineColor };
  const changed = Object.keys(after).filter((k) => before[k] !== undefined && before[k] !== after[k]);
  if (changed.length) return { selected: true, how: '样式变化 ' + changed.join(',') };
  return { selected: false, reason: 'class/aria/input/style 均无变化' };
}

/**
 * 在封面浮层里标记「取消 / 关闭」（t13 失败收尾用）。
 * 和 pageMarkOverlayClose 的「×」互补：一点号编辑层底部是文字「取消/关闭」，没有 ×。
 * 只允许在含「封面/裁剪/图片」文案的容器内点，避免点到发布页的「取消」退出编辑。
 */
function pageMarkCancelClose(args) {
  const a = args || {};
  const mark = a.mark || 'data-ah-cover-cancel';
  const words = a.words || ['取消', '关闭', '放弃'];
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + '="1"]'))) {
    el.removeAttribute(mark);
  }
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '');
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width >= 8 && r.height >= 8)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };
  const nodes = document.querySelectorAll('div,span,button,a,p,li,i,em');
  const cands = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!visible(el)) continue;
    const txt = norm(el.innerText || el.textContent);
    if (!words.some((w) => txt === w)) continue;
    if (el.children.length > 1) continue;
    let p = el;
    let root = null;
    for (let d = 0; p && d < 10; d += 1, p = p.parentElement) {
      const pt = norm(p.innerText || p.textContent);
      if (pt.length > 6 && /封面|裁剪|图片/.test(pt) && p.getBoundingClientRect().width >= 200) { root = p; break; }
    }
    if (!root) continue;
    const r = el.getBoundingClientRect();
    const x = Math.min(window.innerWidth - 2, Math.max(0, r.left + r.width / 2));
    const y = Math.min(window.innerHeight - 2, Math.max(0, r.top + r.height / 2));
    let onTop = false;
    try {
      const top = document.elementFromPoint(x, y);
      onTop = !!top && (top === el || el.contains(top));
    } catch (e) { /* 忽略 */ }
    cands.push({ el: el, txt: txt, area: r.width * r.height, onTop: onTop });
  }
  if (!cands.length) return { found: false, text: '' };
  cands.sort((a2, b2) => (Number(b2.onTop) - Number(a2.onTop)) || (a2.area - b2.area));
  const best = cands[0];
  best.el.setAttribute(mark, '1');
  return { found: true, text: best.txt, onTop: best.onTop };
}

function pageMarkConfirm(args) {
  const mark = args.mark;
  const words = args.words;
  const dialogSel = args.dialogSel;
  const overlayMark = args.overlayMark || 'data-ah-cover-overlay';
  const hintSels = args.hintSels || [];
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + ']'))) {
    el.removeAttribute(mark);
  }
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const hitWord = (t) => {
    if (!t || t.length > 8) return '';
    /* 「发布 / 提交 / 取消」永远不是封面确认（2026-11-09 通病）：
     * 表单底部那个「发布」按钮和封面弹窗的「确定」同样是大号正按钮，
     * 老逻辑一旦扫到整页包裹层就会把「发布」当确认点掉 —— 标题正文还没填，作品直接发出去了。
     * 这里是最硬的一道闸：只要文案里带这些词，无论平台怎么配都不点。 */
    if (/发布|提交|取消|关闭|删除|返回|放弃|重置/.test(t)) return '';
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i];
      if (t === w) return w;
      // 「完成裁剪」「使用此封面」这类平台词允许**词首**命中；「取消完成」已被上面的禁用词挡掉
      if (t.indexOf(w) === 0 && w.length >= 2) return w;
    }
    return '';
  };

  // 先按"排除整页包裹层"严格筛（搜狐号的外层遮罩是全屏的，真正内容在里面的 .el-dialog 上）；
  // 一个都没筛到再放宽 —— 头条的封面弹窗本身就是 1574×900，比视口还大，
  // 严格筛会把它整个丢掉，结果就是"图传上去了但「完成裁剪」「确定」一次都没点"。
  //
  // 2026-11-09 起容器不再只有 DIALOG_SEL：pageMarkOverlays 标出的通用遮罩（一点号那种
  // 没有 modal/dialog 类名的浮层）和平台 coverOverlayHint 也一起进来，且不套"整页排除"
  // —— 它们已经过了尺寸/可见/封面语义三道筛，再套一次会漏掉全屏上传层。
  const pickDialogs = function (allowBig) {
    const raw = [];
    try { for (const d of document.querySelectorAll(dialogSel)) raw.push({ el: d, overlay: false }); } catch (e) { /* 忽略 */ }
    try { for (const d of document.querySelectorAll('[' + overlayMark + '="1"]')) raw.push({ el: d, overlay: true }); } catch (e) { /* 忽略 */ }
    for (const sel of hintSels) {
      try { for (const d of document.querySelectorAll(sel)) raw.push({ el: d, overlay: true }); } catch (e) { /* 忽略 */ }
    }
    const out = [];
    const seen = [];
    for (const item of raw) {
      const d = item.el;
      if (seen.indexOf(d) >= 0) continue;
      seen.push(d);
      const r = d.getBoundingClientRect();
      if (!(r.width > 80 && r.height > 80)) continue;
      if (!item.overlay && !allowBig && r.width > vw * 0.98 && r.height > vh * 0.9) continue;
      const cs = getComputedStyle(d);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity || 1) <= 0.1) continue;
      out.push({ el: d, overlay: item.overlay });
    }
    return out;
  };
  const collect = function (allowBig) {
  const dialogs = pickDialogs(allowBig);
  const hits = [];
  const seen = [];
  for (const d of dialogs) {
    // 关键：不按标签名筛。搜狐号的「确定」是 <p>，抖音是 div，B 站是 button。
    const nodes = Array.prototype.slice.call(d.el.querySelectorAll('*'));
    for (const el of nodes) {
      if (seen.indexOf(el) >= 0) continue;
      if (el.children.length > 0) continue; // 只要叶子，容器的 innerText 是整段文字
      const t = norm(el.innerText || el.textContent);
      const word = hitWord(t);
      if (!word) continue;
      const r = el.getBoundingClientRect();
      // 0×0 的是模板里的隐藏副本（搜狐号同名的「确定」最多有 3 份），必须排除
      if (!(r.width > 0 && r.height > 0)) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      if (Number(cs.opacity || 1) < 0.1) continue;
      // 禁用态的「确定」点了不会有任何反应（头条封面编辑：裁剪没完成前是灰的），
      // 必须先点「完成裁剪」，等它变亮再点 —— 所以这里直接跳过，交给下一轮
      const cls = String(el.className || '');
      if (el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled|is-disabled|btn-disabled/i.test(cls)) continue;
      seen.push(el);
      /* 懂车帝（t15，2026-11-10 真机）：点「替换」后封面编辑层会压在「本地上传」弹窗上面，
       * 两个弹层各有一颗「确定」。按面积/文案排序时如果选中了被盖住的那颗，
       * Playwright 点击会成功但事件落到遮罩上 —— 界面毫无反应，用户看到的就是"点了没反应"。
       * 这里用 elementFromPoint 给每个候选打"是否在最顶层"，排序时优先最顶层；
       * 视口外（搜狐号 y>vh）中心点取不到，记为 unknown，排在 onTop 之后、被盖住之前。 */
      let onTop = null;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx >= 0 && cy >= 0 && cx <= vw && cy <= vh) {
        try {
          const topEl = document.elementFromPoint(cx, cy);
          onTop = !!(topEl && (topEl === el || el.contains(topEl) || (topEl.contains && topEl.contains(el))));
        } catch (e) { onTop = null; }
      }
      hits.push({
        el: el, text: t, word: word,
        area: r.width * r.height,
        // 弹窗比视口高时，「确定」会被挤到视口下方（搜狐号实测 y=704 > 684）
        belowFold: r.top > vh,
        wordRank: words.indexOf(word),
        layerOverlay: !!d.overlay,
        onTop: onTop,
      });
    }
  }
  return hits;
  };
  let hits = collect(false);
  if (!hits.length) hits = collect(true);
  if (!hits.length) return null;
  // 排序：封面遮罩层里的按钮 > 普通弹窗（避免整页里别处的「确定」被先点到）
  // → 最顶层（onTop，懂车帝双层弹窗）→ 按钮语义 → 面积
  const topRank = function (h) {
    if (h.onTop === true) return 2;
    if (h.onTop === null) return 1;
    return 0;
  };
  hits.sort(function (a, b) {
    if (a.layerOverlay !== b.layerOverlay) return a.layerOverlay ? -1 : 1;
    const ta = topRank(a);
    const tb = topRank(b);
    if (ta !== tb) return tb - ta;
    if (a.wordRank !== b.wordRank) return a.wordRank - b.wordRank;
    return b.area - a.area;
  });
  const best = hits[0];
  best.el.setAttribute(mark, '1');
  // 在视口外先滚进来，避免"点到了但没点着"
  if (best.belowFold || best.el.getBoundingClientRect().top < 0) {
    try { best.el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* 忽略 */ }
  }
  return {
    text: best.text,
    belowFold: best.belowFold,
    dialog: String((best.el.closest(dialogSel) || {}).className || '').slice(0, 60),
    candidates: hits.length,
    candidateTexts: hits.slice(0, 6).map(function (h) { return h.text; }),
    onTop: best.onTop,
  };
}

/**
 * 没点中确认按钮时的现场取证（给 qa 复测用：到底是哪个弹层、里面有哪些候选按钮）。
 * 只读，不改 DOM；输出会进 uploadCover 的 needConfirmReason 与调试日志。
 */
function pageConfirmDiagnostics(args) {
  const norm = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity || 1) > 0.1;
  }
  const layers = [];
  const push = function (el) { if (el && layers.indexOf(el) < 0) layers.push(el); };
  const hints = args.hintSels || [];
  for (let i = 0; i < hints.length; i += 1) {
    try { Array.prototype.forEach.call(document.querySelectorAll(hints[i]), push); } catch (e) { /* 忽略坏选择器 */ }
  }
  try {
    Array.prototype.forEach.call(document.querySelectorAll('[data-ah-cover-overlay="1"], ' + args.dialogSel), push);
  } catch (e) { /* 忽略 */ }
  const texts = [];
  let containers = 0;
  for (const layer of layers) {
    if (!visible(layer)) continue;
    containers += 1;
    const nodes = layer.querySelectorAll('*');
    for (const el of nodes) {
      if (el.children.length > 0) continue;
      const t = norm(el.innerText || el.textContent);
      if (!t || t.length > 10) continue;
      if (!visible(el)) continue;
      const cls = String(el.className || '');
      const label = t + (el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled|is-disabled|btn-disabled/i.test(cls) ? '（禁用）' : '');
      if (texts.indexOf(label) < 0) texts.push(label);
      if (texts.length >= 14) return { containers: containers, texts: texts };
    }
  }
  return { containers: containers, texts: texts };
}

/**
 * 第二层确认（懂车帝 t2 实测 2026-11-09）：点完裁剪器的「确定」后会再弹一个
 * 「提示：完成后无法继续编辑，是否确定完成？」。**它不一定是 arco 弹窗**：
 * qa 真机 job_6af222c4ba23 的截图里是自绘白色框 + 黄色「确定」，class 不含 primary。
 * 所以先按文案找层（不依赖 class），再在层内点可见的「确定/确认/完成」；
 * 平台 dialogSel 命中的弹层仍按旧规则只认 primary 按钮，避免误点页面别处的「确定」。
 */
function pageMarkSecondaryConfirm(args) {
  const words = args.words || ['确定', '确认', '完成', '我知道了'];
  const norm = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  /* 关键（懂车帝 t15 真机，2026-11-10）：这里和 pageMarkConfirm 共用 MARK_CONFIRM。
   * 上一轮 pageMarkConfirm 标过的「确定」（封面编辑层 footer）不会自己消失；
   * 如果不先清标记，locator('[data-ah-cover-confirm="1"]').first() 会一直点到那颗旧按钮，
   * 真正新标出来的提示层「确定」永远轮不到 —— 表现就是"点了确认、界面没反应、编辑层不关"。
   * 所以每次标记前先清掉旧的。 */
  try {
    for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + args.mark + ']'))) {
      el.removeAttribute(args.mark);
    }
  } catch (e) { /* 忽略 */ }
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity || 1) > 0.1;
  }
  const promptRe = /完成后无法继续编辑|无法继续编辑|是否确定完成|确定完成|确认完成/;
  const roots = [];
  const add = function (el) { if (el && roots.indexOf(el) < 0) roots.push(el); };
  try {
    for (const el of document.querySelectorAll('div,section,form,main')) {
      if (roots.length >= 8) break;
      const t = norm(el.innerText);
      if (!promptRe.test(t)) continue;
      const r = el.getBoundingClientRect();
      if (!(r.width >= 160 && r.height >= 80)) continue;
      if (!visible(el)) continue;
      add(el);
    }
  } catch (e) { /* 忽略 */ }
  try { for (const el of document.querySelectorAll(args.dialogSel)) { if (visible(el)) add(el); } } catch (e) { /* 忽略 */ }
  // 先小后大：最内层的提示框优先，避免在整页容器里点到别处的按钮
  roots.sort(function (a, b) {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return ra.width * ra.height - rb.width * rb.height;
  });
  /* 懂车帝叠层（t7 job_5794c3574877 现场：10 个一模一样的「提示」层）：
   * 只能点最上面那层的「确定」，点被盖住的底层按钮等于没点，下一轮会再叠一层。
   * 用 z-index 优先、同 z 取 DOM 靠后的（后渲染在上）。 */
  const zOf = function (el) {
    let z = 0;
    let n = el;
    while (n && n !== document.body) {
      const cs = getComputedStyle(n);
      const v = parseInt(cs.zIndex, 10);
      if (!isNaN(v) && v > z) z = v;
      n = n.parentElement;
    }
    return z;
  };
  const prompts = roots.filter(function (el) { return promptRe.test(norm(el.innerText)); });
  if (prompts.length) {
    const innermost = prompts.filter(function (el) {
      return !prompts.some(function (other) { return other !== el && el.contains(other); });
    });
    innermost.sort(function (a, b) {
      const dz = zOf(a) - zOf(b);
      if (dz) return dz;
      return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
    });
    const topPrompt = innermost[innermost.length - 1];
    const idx = roots.indexOf(topPrompt);
    if (idx > 0) { roots.splice(idx, 1); roots.unshift(topPrompt); }
  }
  for (const box of roots) {
    const boxText = norm(box.innerText);
    const isPrompt = promptRe.test(boxText);
    /* pre-clean 模式只清「完成后无法继续编辑…」这类二次提示层。
     * 绝不能把普通的封面弹窗当二次层点掉：百家号裁剪器的「确定」也带 btn-primary，
     * 被这里点掉后正式确认链就找不到按钮，result 会误判「确认没点到」。 */
    if (args.promptOnly && !isPrompt) continue;
    const btns = box.querySelectorAll('button, a, span, div');
    for (const el of btns) {
      /* 懂车帝/arco 的确认按钮是 <button><span>确定</span></button>。
       * 旧逻辑只认「无子元素的叶子」，于是标记到里面的 span；点 span 在部分组件上不触发
       * （探针 2026-11-10：直接点 button 能生效，点标记的 span 无反应）。
       * 所以 BUTTON 本身优先，其余标签仍要求叶子。 */
      const isBtn = String(el.tagName || '').toUpperCase() === 'BUTTON';
      if (!isBtn && el.children.length > 0) continue;
      if (isBtn && el.querySelector('button')) continue;
      const t = norm(el.innerText || el.textContent);
      if (!t || t.length > 8) continue;
      if (words.indexOf(t) < 0 && !/^(确定|确认|完成|我知道了)$/.test(t)) continue;
      const cls = String(el.className || '') + ' ' + String((el.closest('button') || {}).className || '');
      if (!isPrompt && !/primary|btn-primary|arco-btn-primary|btn-sure|positive/i.test(cls)) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled/i.test(cls)) continue;
      if (!visible(el)) continue;
      el.setAttribute(args.mark, '1');
      return { text: t, dialog: String(box.className || '').slice(0, 60), prompt: isPrompt };
    }
  }
  return null;
}

/** 读「提示层」堆叠数量（懂车帝叠层防护）：只读，不改页面状态。 */
function pagePromptLayers(args) {
  const promptRe = /完成后无法继续编辑|无法继续编辑|是否确定完成|确定完成|确认完成/;
  const norm = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity || 1) > 0.1;
  }
  const roots = [];
  try {
    for (const el of document.querySelectorAll('div,section,form,main')) {
      const r = el.getBoundingClientRect();
      if (!(r.width >= 160 && r.height >= 80)) continue;
      if (!visible(el)) continue;
      if (!promptRe.test(norm(el.innerText))) continue;
      roots.push(el);
    }
  } catch (e) { /* 忽略 */ }
  const inner = roots.filter(function (el) {
    return !roots.some(function (other) { return other !== el && el.contains(other); });
  });
  return {
    count: inner.length,
    texts: inner.slice(-3).map(function (el) { return norm(el.innerText).slice(0, 40); }),
  };
}

/** 点第二层确认按钮；最多等 timeoutMs（提示框可能比第一层晚 1–2s 才渲染） */
async function clickSecondaryConfirm(page, opts) {
  const o = opts || {};
  const words = coverConfirmWordsOf(o.platform);
  const deadline = Date.now() + (o.timeoutMs || 4000);
  for (;;) {
    for (const frame of await frames(page)) {
      let hit = null;
      try {
        hit = await frame.evaluate(pageMarkSecondaryConfirm, {
          mark: MARK_CONFIRM, dialogSel: DIALOG_SEL, words: words.concat(['我知道了']),
          promptOnly: !!o.promptOnly,
        });
      } catch (e) { continue; }
      if (!hit) continue;
      /* 点完必须核对「提示层真的少了一层」：懂车帝的 arco 提示框有进场动画，
       * 标记后立刻点，坐标会落在动画中的遮罩上 —— 点击"成功"但界面没反应
       * （探针 2026-11-10：同一按钮直接 locator.click 能生效，提前点就无效）。
       * 这里点一次不降层就再点一次，仍不降则让调用方下一轮重来。 */
      const beforeCount = (await readPrompts(page).catch(() => ({ count: 0 }))).count;
      const clickIt = async () => {
        /* 先普通 click（真实鼠标路径，组件最认这个）；被遮挡再 force，最后才 JS 兜底 */
        try {
          await frame.locator('[' + MARK_CONFIRM + '="1"]').first().click({ timeout: 2500 });
        } catch (e) {
          try {
            await frame.locator('[' + MARK_CONFIRM + '="1"]').first().click({ timeout: 1500, force: true });
          } catch (e2) {
            try { await frame.locator('[' + MARK_CONFIRM + '="1"]').first().evaluate((el) => el.click()); } catch (e3) { return false; }
          }
        }
        return true;
      };
      if (!(await clickIt())) continue;
      await sleep(600);
      let afterCount = (await readPrompts(page).catch(() => ({ count: beforeCount }))).count;
      if (afterCount >= beforeCount && beforeCount > 0) {
        /* 可能是动画未结束或被别的副本挡住：等稳定后再点一次 */
        await sleep(700);
        if (await clickIt()) {
          await sleep(600);
          afterCount = (await readPrompts(page).catch(() => ({ count: beforeCount }))).count;
        }
      }
      if (beforeCount > 0 && afterCount >= beforeCount) {
        dbg('secondary confirm clicked but prompt stack unchanged', hit.text, beforeCount, '->', afterCount);
        return null; /* 本次点击无效，交给调用方下一轮重取/重试 */
      }
      return hit;
    }
    if (Date.now() >= deadline) return null;
    await sleep(400);
  }
}

/** 当前是否还有打开的弹窗（点完「确定」后用它确认真的关掉了） */
function pageDialogState(args) {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const list = Array.prototype.slice.call(document.querySelectorAll(args.dialogSel)).filter(function (d) {
    const r = d.getBoundingClientRect();
    if (!(r.width > 80 && r.height > 80)) return false;
    const cs = getComputedStyle(d);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity || 1) > 0.1;
  });
  return { open: list.length, texts: list.slice(0, 3).map((d) => (d.innerText || '').replace(/\s+/g, ' ').slice(0, 60)) };
}

/**
 * 裁剪子视图是否**还在显示**
 *
 * 不能用 body.innerText 判：微博的封面编辑器是常驻 DOM 的，退出后组件仍在（隐藏），
 * innerText 里照样能搜到「编辑封面」，于是永远"还在裁剪"。
 * 必须先要求是叶子节点（文案本身），再要求真的渲染出来（尺寸 > 0 且没被 display/visibility/opacity 藏掉）。
 */
function pageCropViewVisible(args) {
  const words = args.words || [];
  const nodes = Array.prototype.slice.call(document.querySelectorAll('body *'));
  for (const el of nodes) {
    if (el.children.length > 0) continue;
    const t = String(el.textContent || '').replace(/\s+/g, '').trim();
    if (!t || words.indexOf(t) < 0) continue;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width > 2 && r.height > 2 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1) return true;
  }
  return false;
}

/**
 * 整页裁剪视图的「完成」
 *
 * 微博的封面裁剪**不是弹窗**：点「上传封面」选图后，整个内容区切换成「编辑封面」子视图
 * （左上角标题「编辑封面」、中间裁剪大图、底部橙色「完成」、右侧「本地上传」）。
 * 它没有 [role=dialog]/[class*=modal] 这些标记，所以上面那套 dialog 型「确定」扫描
 * 一个候选都找不到 —— 结果是"封面传上去了，但页面卡在裁剪视图"：
 * 后面的标题、正文、类型、内容声明全部填不进去（用户看到的就是"封面之后全失败"）。
 *
 * 还有第二个坑：点完「完成」并不会立刻回到编辑表单，中间有 5~8s 的「裁切处理中」，
 * 这段时间标题/正文框虽然在 DOM 里，但被裁剪视图盖着（不可见），此时去填必然失败。
 * 所以这里必须等到裁剪视图**真的消失**再返回。
 */
async function clickCropConfirm(page, platform) {
  const cfg = platform && platform.publish && platform.publish.coverCrop;
  if (!cfg || !Array.isArray(cfg.confirm) || !cfg.confirm.length) return { clicked: false, open: false };
  const open = await page.evaluate(pageCropViewVisible, { words: cfg.enter || [] }).catch(() => false);
  if (!open) return { clicked: false, open: false };

  let clickedText = '';
  for (const word of cfg.confirm) {
    const all = page.locator(':text-is("' + word + '")');
    const n = await all.count().catch(() => 0);
    for (let i = 0; i < n; i += 1) {
      const el = all.nth(i);
      const visible = await el.isVisible().catch(() => false);
      if (!visible) continue;
      await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      await el.click({ timeout: 6000 }).catch(() => {});
      clickedText = word;
      break;
    }
    if (clickedText) break;
  }

  // 等裁剪视图退场（含"裁切处理中"这段时间），最多 20s
  let still = true;
  for (let i = 0; i < 32 && clickedText; i += 1) {
    await sleep(600);
    still = await page.evaluate(pageCropViewVisible, { words: cfg.enter || [] }).catch(() => false);
    if (!still) break;
  }
  return { clicked: !!clickedText, text: clickedText, open: still };
}



/**
 * 双比例同步开关（B 站「封面制作」弹窗）
 *
 * 为什么要这一步：B 站封面弹窗里有两个比例位 ——
 *   「首页推荐封面（4:3）」和「个人空间封面（16:9）」，
 * 而「双比例同步改动」**默认是关的**。实测只塞一张图时 4:3 位换成了我们的图，
 * 16:9 位还是平台默认蓝底 —— 从用户视角就是"封面只配好一半"。
 *
 * 2026-11-08 实机 dump 到的结构（原样照抄，别再猜）：
 *   <div class="sync ratio_4_3 sync-checkbox-wrapper" style="--sync-tip-text:'勾选后2个比例的封面效果将自动保持同步'">
 *     <span>双比例同步改动</span>
 *     <label class="sync-checkbox bcc-checkbox">
 *       <span class="bcc-checkbox-checkbox"><i class="bcc-iconfont"></i>
 *         <input type="checkbox" aria-hidden="true" value="false"></span>
 *       <span class="bcc-checkbox-label">false</span>
 *     </label>
 *   </div>
 * 三个坑：
 *   ① 同一个开关在 DOM 里有两份（ratio_4_3 是可见那份，ratio_16_9 是 0×0 隐藏副本），
 *      不按渲染尺寸筛就会点到隐藏副本，点了等于没点；
 *   ② 真控件是 aria-hidden 的 checkbox，视觉上被 <i> 图标盖住 —— 要按 label 点，
 *      直接点 input 在部分 bcc 版本上不触发 change；
 *   ③ 状态既能从 input.checked 读，也能从 .bcc-checkbox-label 的 true/false 文案读
 *      （Vue 重渲染会换掉 input，只认一个信号会读丢）。
 */
function pageToggleSyncBoth(args) {
  const words = args.words || [];
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };

  // 只在弹窗里找：整页找会命中帮助页/其它面板里的同名文案
  const dialogs = Array.prototype.slice.call(document.querySelectorAll(args.dialogSel)).filter((d) => {
    const r = d.getBoundingClientRect();
    return r.width > 200 && r.height > 120 && vis(d);
  });
  const roots = dialogs.length ? dialogs : [document.body];

  let label = null;
  for (const root of roots) {
    for (const el of Array.prototype.slice.call(root.querySelectorAll('*'))) {
      if (el.children.length > 0) continue; // 叶子才是文案本身，容器的 textContent 是整段
      const t = norm(el.textContent);
      if (!t || words.indexOf(t) < 0) continue;
      if (!vis(el)) continue;
      label = el;
      break;
    }
    if (label) break;
  }
  if (!label) return { found: false, reason: '未找到「' + words[0] + '」文案' };

  // 状态读取：input.checked 优先，退到 bcc 的 true/false 文案，再退到 class
  const stateOf = (box) => {
    const input = box.tagName === 'INPUT' ? box : box.querySelector('input[type="checkbox"]');
    if (input) return !!input.checked;
    const aria = box.getAttribute('aria-checked');
    if (aria === 'true') return true;
    if (aria === 'false') return false;
    const cls = String(box.className || '') + ' ' + String((box.parentElement && box.parentElement.className) || '');
    if (/unchecked|not-checked/i.test(cls)) return false;
    if (/checked|is-on/i.test(cls)) return true;
    return false;
  };

  /* 开关就在文案所属的 checkbox 容器里，别再按几何位置去猜：
   * B 站结构是 `div.sync-checkbox-wrapper > span(文案) + label.sync-checkbox > input[type=checkbox]`，
   * 而 checkbox 用一个 <i> 图标盖着，实际渲染尺寸经常是 0×0 —— 按"可见 + 尺寸 + 在文案右侧"
   * 三重过滤会把唯一那个开关全部筛掉（实测八秒内 12 轮全是"没找到开关本体"，人工却看得见）。 */
  const holder = label.closest('[class*="checkbox"],[class*="sync"]') || label.parentElement;
  let sw = null;
  if (holder) {
    sw = holder.querySelector('input[type="checkbox"]') ||
      holder.querySelector('[role="switch"],[class*="switch" i],[class*="toggle" i]');
  }
  if (!sw) return { found: false, label: norm(label.textContent), reason: '没找到开关本体' };

  // 点击落点必须是 label：真控件是 aria-hidden 的 checkbox，直接点它不触发 change
  const clickEl = sw.closest('label') || sw;
  const box = clickEl.closest('label') || sw;
  const before = stateOf(box);
  if (args.click && !before) {
    try { clickEl.click(); } catch (e) { /* 状态复核在调用方 */ }
  }
  return {
    found: true, clicked: !!args.click && !before, before: before,
    cls: String(sw.className || clickEl.className || '').slice(0, 60),
    label: norm(label.textContent), dialog: String((dialogs[0] && dialogs[0].className) || '').slice(0, 60),
  };
}

/**
 * 打开「双比例同步改动」并确认它真的开了（仅 platform.publish.coverSyncBoth 的平台）。
 *
 * 软失败：点不到 / 状态读不出来都不改变封面的主结论，
 * 只在 detail 里写清楚"16:9 位可能还是平台默认图"，让用户知道要人工看一眼。
 */
async function toggleSyncBoth(page, platform) {
  const words = ['双比例同步改动', '双比例同步', '同步改动', '双比例'];
  const arg = { words: words, dialogSel: DIALOG_SEL };
  /* B 站弹窗是 Vue 懒渲染：点开缩略图后先出骨架，`双比例同步改动` 往往晚 1~3 秒才挂上。
   * 2026-11-08 实测：openCoverPanel 后固定等 900ms 去找，一直报"未找到开关"，
   * 而人工在同一个弹窗里明明看得见。所以这里必须做成有界重试，不能只取样一次。 */
  const deadline = Date.now() + 8000;
  for (;;) {
    for (const frame of await frames(page)) {
      let r = null;
      try { r = await frame.evaluate(pageToggleSyncBoth, Object.assign({ click: false }, arg)); } catch (e) { dbg('syncBoth eval error', e.message); continue; }
      if (!r || !r.found) { dbg('syncBoth miss', JSON.stringify(r)); continue; }
      if (r.before === true) return { applied: true, detail: '「' + r.label + '」原本已开启，两个比例位同步' };
      try { await frame.evaluate(pageToggleSyncBoth, Object.assign({ click: true }, arg)); } catch (e) { /* 下面复核 */ }
      // 点完必须复核：Vue 重渲染会换掉 input，读回来还是 false 就当没开
      await sleep(600);      let after = null;
      try { after = await frame.evaluate(pageToggleSyncBoth, Object.assign({ click: false }, arg)); } catch (e) { after = null; }
      dbg('syncBoth', JSON.stringify({ before: r, after: after }));
      if (after && after.found && after.before === true) {
        return { applied: true, detail: '已开启「' + after.label + '」（' + (after.cls || '开关') + '），两个比例位同步' };
      }
      return {
        applied: false,
        detail: '「' + r.label + '」开关点了但状态仍未变成开启（' + (r.cls || '未知控件') +
          '），16:9 位可能仍是平台默认图，请人工确认',
      };
    }
    if (Date.now() >= deadline) break;
    await sleep(700);
  }
  return { applied: false, detail: '未找到「双比例同步改动」开关，16:9 位可能仍是平台默认图，请人工确认' };
}

/**
 * 上传结果证据采样（每次调用都是"当前快照"，由 Node 侧和基线做差）
 *
 * 2026-11-09 起新增三样，对应三个真实 bug：
 *   · overlays      —— 还有没有封面遮罩层开着（一点号的弹层不在 DIALOG_SEL 里，老逻辑读不到）
 *   · previewSig    —— 表单里"封面缩略图"的指纹（platform.publish.coverPreview + 封面上下文里的 img）
 *   · successText   —— 平台自己给的成功文案（「封面已更新」「上传成功」）
 * 只要还开着遮罩层，input.files > 0 就**不算** applied：
 * 文件只是进了上传框，平台还没接收，这正是"一点号卡死在封面选择"的形态。
 */
function pageState(args) {
  const pick = document.querySelector('[' + args.pickMark + ']');
  const files = pick && pick.files ? pick.files.length : 0;
  const blobs = document.querySelectorAll('img[src^="blob:"],img[src^="data:image"]').length;
  const dialogs = document.querySelectorAll('[role="dialog"],[class*="modal"],[class*="Modal"]').length;
  const overlays = document.querySelectorAll('[' + (args.overlayMark || 'data-ah-cover-overlay') + '="1"]').length;

  const shots = [];
  const seen = [];
  const add = (el) => {
    if (!el || seen.indexOf(el) >= 0) return;
    seen.push(el);
    const r = el.getBoundingClientRect();
    // 封面缩略图至少 24×24；隐藏副本（模板/预加载）不算
    if (!(r.width > 24 && r.height > 24)) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity || 1) < 0.1) return;
    const src = String(el.currentSrc || el.src || '');
    const bg = String(cs.backgroundImage || '');
    /* base64 封面的前缀是一样的（data:image/jpeg;base64,/9j/4AAQ…），只截前 160 字符
     * 会把"换了图"判成"没变"（懂车帝 qa job_74e032bcb45f）。长度 + 尾部一起进签名。 */
    const raw = src || bg;
    const key = raw ? (raw.slice(0, 120) + '#' + raw.length + '#' + raw.slice(-40)) : '';
    if (!raw) return;
    shots.push(key);
  };
  // ① 平台声明的封面预览选择器（最可靠）
  for (const sel of args.previewSels || []) {
    try {
      for (const el of document.querySelectorAll(sel)) add(el.tagName === 'IMG' ? el : (el.querySelector('img') || el));
    } catch (e) { /* 非法选择器忽略 */ }
  }
  // ② 兜底：封面上下文（class/id/aria 含 cover/封面/thumb/poster/裁剪）里的图片
  for (const img of document.querySelectorAll('img')) {
    let node = img.parentElement;
    let hit = false;
    for (let d = 0; d < 4 && node; d += 1, node = node.parentElement) {
      const sig = String(node.className || '') + ' ' + String(node.id || '') + ' ' +
        String(node.getAttribute('aria-label') || '') + ' ' + String(node.getAttribute('data-testid') || '');
      if (/cover|封面|thumb|poster|裁剪/i.test(sig)) { hit = true; break; }
      if (node.getAttribute && node.getAttribute('data-ah-cover-overlay') === '1') { hit = true; break; }
    }
    if (hit) add(img);
  }
  shots.sort();

  // ③ 平台成功文案：只认叶子节点的短文案，避免把说明段落里的"上传成功"当成结果
  let successText = '';
  for (const el of document.querySelectorAll('span,div,p,em,i,strong,label')) {
    if (el.children.length > 1) continue;
    const t = String(el.textContent || '').replace(/\s+/g, '');
    if (!t || t.length > 24) continue;
    // 页面内函数不能引用模块常量，成功文案正则写死在这里
    if (!/(封面|图片).{0,8}(上传成功|设置成功|保存成功|已更新|上传完成)|^(上传成功|设置成功|保存成功|封面已更新)$/.test(t)) continue;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity || 1) < 0.1) continue;
    successText = t.slice(0, 24);
    break;
  }

  // 汽车之家：主页面封面缩略图是 img[alt="cropped"]，iframe 里点「完成制作」后
  // 它的 src 才会异步换成新图（t2 实测 2–4s）。toast「上传成功」只代表文件传上去了。
  const cropped = document.querySelector('img[alt="cropped"]');
  const croppedSrc = cropped ? String(cropped.currentSrc || cropped.src || '') : '';

  return {
    files: files,
    blobs: blobs,
    dialogs: dialogs,
    overlays: overlays,
    previewCount: shots.length,
    previewSig: shots.length + '|' + shots.join(','),
    successText: successText,
    croppedSrc: croppedSrc,
    marked: !!pick,
  };
}

/* ---------------- 主流程 ---------------- */

async function frames(page) {
  try { return page.frames(); } catch (e) { return []; }
}

async function scanOnce(page, platform) {
  const scope = coverScopeOf(platform);
  const ignore = coverIgnoreOf(platform);
  const frameHost = coverFrameHostOf(platform);
  const list = await frames(page);
  let best = null;
  let note = '';
  let skippedByHost = 0;
  for (let i = 0; i < list.length; i++) {
    /* 汽车之家：封面框只可能出现在跨域编辑器 frame（posterdesign.autohome.com.cn）里。
     * 主页面那些「我要上首页」焦点图/隐藏框不参与打分，避免图被塞进运营位。
     * 例外：iframe 刚挂上时 url 还是 about:blank / 空（t15 实测 mofangIframe 的 src 属性为空），
     * 这时不能当成"无关 frame"跳过，否则 iframe 里的图片框永远扫不到。 */
    const frameUrl = String(list[i].url() || '');
    const notNavigated = !frameUrl || frameUrl === 'about:blank' || /^(about|data|blob):/.test(frameUrl);
    if (frameHost && !frameUrl.includes(frameHost) && !notNavigated) { skippedByHost += 1; continue; }
    let info = null;
    try {
      info = await list[i].evaluate(pageScan, {
        pickMark: MARK_PICK, videoMark: MARK_VIDEO, threshold: SCORE_THRESHOLD, dialogSel: DIALOG_SEL,
        scope: scope.length ? scope : null, anchorMark: MARK_SLOT,
        ignore: ignore.length ? ignore : null,
        /* 平台声明封面框是隐藏的（汽车之家 iframe）：隐藏不再作为否定证据 */
        allowHidden: !!(platform && platform.publish && platform.publish.coverHiddenInput),
      });
    } catch (e) {
      continue; // 跨域 / 正在跳转的 frame
    }
    if (!info) continue;
    if (info.found) {
      if (!best || info.info.score > best.info.score) best = { frameIndex: i, info: info.info };
    } else if (!note) {
      note = info.reason === 'empty'
        ? '页面上没有任何文件输入框'
        : info.reason === 'no-image'
          // B 站就是这种：视频 / .txt 字幕 / .zip 三个框都在，就是没有图片框
          ? '页面上的文件输入框都不是图片框（只有视频/字幕/压缩包框），封面入口还没被点开'
          : info.reason === 'video-only'
            ? '页面上只有视频输入框，没有封面输入框'
            : '文件输入框不像封面框（' + (info.info && info.info.accept ? 'accept=' + info.info.accept : '无 accept') + '）';
    }
  }
  if (best) return { pick: best, note: '' };
  if (skippedByHost && !note) return { pick: null, note: '跨域封面编辑器（iframe）还没打开' };
  return { pick: null, note: note || '未找到封面输入框' };
}

async function scanUntil(page, timeoutMs, platform) {
  const t0 = Date.now();
  let last = await scanOnce(page, platform);
  while (!last.pick && Date.now() - t0 < timeoutMs) {
    await sleep(700);
    last = await scanOnce(page, platform);
  }
  return last;
}

/**
 * 弹窗里的「本地上传」页签
 * @returns {Promise<string>} 点到的文案，没点到返回 ''
 */
async function clickCoverTab(page, words) {
  return clickTrigger(page, words || TAB_WORDS);
}

/* ---------------- 封面入口是"缩略图"的平台（快手） ---------------- */

function coverScopeOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverScope;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((s) => typeof s === 'string' && s.trim());
}

function coverOpenOf(platform) {
  const raw = platform && platform.publish && platform.publish.coverOpen;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((s) => typeof s === 'string' && s.trim());
}

/**
 * 这次要切到哪个封面槽位的配置（platform.publish.coverSlots[slot]）
 * 没配 coverSlots、或者调用方没给 slot 时返回 null —— 整段选槽逻辑就跳过，行为与老版本一致。
 */
function coverSlotOf(platform, slot) {
  if (slot !== 'portrait' && slot !== 'landscape') return null;
  const slots = platform && platform.publish && platform.publish.coverSlots;
  const cfg = slots && slots[slot];
  if (!cfg || typeof cfg !== 'object') return null;
  const selectors = Array.isArray(cfg.selectors) ? cfg.selectors.filter((s) => typeof s === 'string' && s.trim()) : [];
  const picks = Array.isArray(cfg.picks) ? cfg.picks.filter((s) => typeof s === 'string' && s.trim()) : [];
  if (!selectors.length && !picks.length) return null;
  /* pickIndex 必须原样带出来：百家号两个槽共用同一条选择器（两个常驻 input[name=media]），
   * 槽 = 第几个匹配项。2026-11-09 真实冒烟 data/probe/shots/impl-cover-baijiahao-* 发现
   * 这里漏传 pickIndex，竖版也被填到第 0 个框，把刚传好的横版**覆盖**掉
   * （页面只剩一张图，用户看到"第二张没传上"）。 */
  return {
    ratio: typeof cfg.ratio === 'string' ? cfg.ratio : '',
    selectors: selectors,
    picks: picks,
    pickIndex: Number.isInteger(cfg.pickIndex) ? Math.max(0, cfg.pickIndex) : 0,
  };
}

/**
 * 当前"封面候选输入框"的身份（用于选槽前后对比）
 * 只返回 { frame, total, idx }：切槽是否成功只能靠"最优候选换成了另一个输入框"来判，
 * 样式/几何会自动变（隐藏→可见、激活项加类名），拿来比较就会把"没切换"判成"已切换"。
 * 扫不到图片框时返回 null。
 */
async function coverInputSig(page, platform) {
  const s = await scanOnce(page, platform);
  if (!s.pick) return null;
  const info = s.pick.info || {};
  return { frame: s.pick.frameIndex, total: info.total || 0, idx: typeof info.idx === 'number' ? info.idx : -1 };
}

/**
 * 切到指定的封面槽位
 * @returns {Promise<{how:string, sel?:string, text?:string}|null>} 没切到返回 null（调用方按软失败处理）
 */
async function clickCoverSlot(page, cfg) {
  for (const frame of await frames(page)) {
    let hit = null;
    try {
      hit = await frame.evaluate(pageClickSlot, {
        mark: MARK_SLOT, selectors: cfg.selectors, picks: cfg.picks,
      });
    } catch (e) { continue; }
    if (!hit) continue;
    const loc = frame.locator('[' + MARK_SLOT + '="1"]').first();
    try {
      await loc.click({ timeout: 5000 });
      return hit;
    } catch (e) {
      // 被浮层挡住是常态（页签上常盖着角标），退回 JS 点击
      try {
        await loc.evaluate((el) => el.click());
        return hit;
      } catch (e2) { /* 换下一帧 */ }
    }
  }
  return null;
}

/* ----------------------------------------------------------------------------
 * AI 学到的本地规则：读取 / 回写 / 定位
 * 规则库和数据目录都归 lib/ai-assist.js 管；这里只调 lookup/learn，不碰存储实现。
 * -------------------------------------------------------------------------- */

/** 本进程内的"不可信规则"黑名单：同一规则连续净失败后不再重试，避免每次发布白点一下 */
const learnedDisabled = new Map();

function aiAssistApi() {
  try {
    const api = require('./ai-assist');
    return api && typeof api.lookup === 'function' ? api : null;
  } catch (e) {
    // 规则库不可用（被裁剪的部署/测试环境）不能影响发布
    return null;
  }
}

/**
 * 取该平台该步骤最可信的一条规则；没有 / 不达标 / 已被本进程拉黑时返回 null。
 * publish 测试用的伪平台 id 不会命中真实规则（id 必须精确匹配）。
 */
function learnedCoverRule(platform, step) {
  const id = platform && platform.id ? String(platform.id) : '';
  if (!id || !step) return null;
  const key = id + '|' + step;
  if (learnedDisabled.has(key)) return null;
  const api = aiAssistApi();
  if (!api) return null;
  let rule = null;
  try { rule = api.lookup({ platform: id, step }); } catch (e) { return null; }
  if (!rule || !rule.selector) return null;
  const sel = String(rule.selector);
  if (!sel.trim() || sel.length > 500) return null;
  const good = Number(rule.successCount || 0);
  const bad = Number(rule.failCount || 0);
  if (good < LEARNED_MIN_SUCCESS) return null;
  // 净失败过多：本进程不再试；持久计数已经由 learn(success:false) 记进规则库，人工可复查
  if (bad - good >= LEARNED_MAX_NET_FAIL) { learnedDisabled.set(key, true); return null; }
  return rule;
}

/** 回写一次命中/未命中。规则库写失败只打 debug，绝不影响发布流程。 */
function reportLearned(platform, step, rule, hit, evidence) {
  if (!rule || !platform || !platform.id) return;
  const api = aiAssistApi();
  if (!api || typeof api.learn !== 'function') return;
  try {
    api.learn({
      platform: String(platform.id),
      step,
      selector: String(rule.selector),
      ref: rule.ref ? String(rule.ref) : '',
      evidence: String(evidence || '').slice(0, 500),
      note: 'cover-upload 自动回写：' + (hit ? '命中' : '未命中，已降级通用扫描'),
      success: !!hit,
    });
  } catch (e) { /* 忽略 */ }
  if (!hit) {
    const key = String(platform.id) + '|' + step;
    if (Number(rule.failCount || 0) + 1 - Number(rule.successCount || 0) >= LEARNED_MAX_NET_FAIL) learnedDisabled.set(key, true);
  }
  dbg('learned', step, hit ? 'hit' : 'miss', String(rule.selector).slice(0, 120));
}

/**
 * 按规则里的 selector（优先）或 ref（[data-ah-ref=…]，当次快照内有效）找可见元素。
 * 命中「发布/提交/取消/关闭…」的按钮一律拒绝 —— 规则可能被污染，这条红线不能交给规则库。
 */
async function resolveLearnedTarget(page, rule) {
  const sels = [];
  if (rule.selector) sels.push(String(rule.selector));
  if (rule.ref) sels.push('[data-ah-ref="' + String(rule.ref).replace(/"/g, '\\"') + '"]');
  for (const sel of sels) {
    for (const frame of await frames(page)) {
      try {
        const loc = frame.locator(sel).first();
        if (!(await loc.count())) continue;
        const box = await loc.boundingBox();
        if (!box || box.width < 6 || box.height < 6) continue;
        const text = await loc.innerText({ timeout: 1200 }).catch(() => '');
        const flat = String(text || '').replace(/\s+/g, ' ').trim();
        if (FORBID_CONFIRM_RE.test(flat)) continue;
        return { loc, sel, text: flat };
      } catch (e) { /* 换下一个选择器/帧 */ }
    }
  }
  return null;
}

/** 点一个已定位的元素；被遮挡时退回 JS click。返回是否点到了。 */
async function clickLocated(page, loc) {
  try {
    await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    await loc.click({ timeout: 5000 });
    return true;
  } catch (e) {
    try {
      await loc.evaluate((el) => el.click());
      return true;
    } catch (e2) { return false; }
  }
}

/** 点完封面入口后，"真的打开了"的判据：出现封面遮罩层，或出现可用图片框 */
async function coverPanelOpened(page, platform) {
  try {
    const ov = await readOverlays(page, platform);
    if (ov.open > 0) return true;
  } catch (e) { /* 继续 */ }
  try {
    const s = await scanOnce(page, platform);
    if (s.pick && !(s.pick.info && s.pick.info.blocked)) return true;
  } catch (e) { /* 忽略 */ }
  return false;
}

/**
 * 跨域封面编辑器（汽车之家 mofangIframe）是否已经挂出来。
 *
 * t15 实测：视频传完但还没有封面时，封面区是一个「+」空盒（div.PureComps_plus），
 * 页面上不存在 img[alt=cropped]、也不存在「替换」文案；点「+」之后 iframe[name=mofangIframe]
 * 才被创建（src 属性为空、随后由脚本导航到 posterdesign）。所以：
 *   - "iframe 出现"= 入口点开（不能拿主页面有没有图片框来判断）；
 *   - 反过来，triggerFirst 点「替换」若没让 iframe/弹层出现，就说明点错了入口，必须回退。
 */
async function coverFrameOpened(page, platform) {
  const sels = coverFrameOf(platform);
  if (!sels.length) return false;
  const host = coverFrameHostOf(platform);
  try {
    for (const frame of await frames(page)) {
      const url = String(frame.url() || '');
      if (host && url.includes(host)) return true;
      if (!host && /about:blank|^$/.test(url) && frame !== page.mainFrame()) return true;
    }
  } catch (e) { /* 忽略 */ }
  for (const sel of sels) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) && (await loc.isVisible().catch(() => false))) return true;
    } catch (e) { /* 忽略 */ }
  }
  return false;
}

/**
 * 等跨域封面编辑器（汽车之家 mofangIframe）真正渲染出内容。
 *
 * t15 实测：点「+」之后 iframe 立刻出现在 DOM 里，但里面先是白色 spinner
 * （截图 autohome-cover-2026-11-10T07-34-46-05c-after-click.png），此时扫描
 * 一个 input 都找不到，旧的 6s scanUntil 直接判"没有封面框"，于是掉到拖拽兜底。
 * 这里按「frame 内 body 有可见文本」判断加载完成，最长等 timeoutMs。
 * @returns {Promise<boolean>} frame 已可用
 */
async function waitCoverFrameReady(page, platform, timeoutMs) {
  const sels = coverFrameOf(platform);
  if (!sels.length) return false;
  const host = coverFrameHostOf(platform);
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    let main = null;
    try { main = page.mainFrame(); } catch (e) { /* 忽略 */ }
    for (const frame of await frames(page)) {
      if (frame === main) continue;
      const url = String(frame.url() || '');
      const match = host ? url.includes(host) : /about:blank|^$/.test(url);
      if (!match) continue;
      try {
        const txt = await frame.evaluate(() => String(document.body ? document.body.innerText : '').trim());
        if (txt.length > 20) return true;
      } catch (e) { /* 还在跳转 */ }
    }
    await sleep(700);
  }
  return false;
}

/**
 * 找到"点开封面弹窗"的元素，但不点。
 *
 * 快手（2026-11-05 实测）：封面区只有一块缩略图 + 「智能推荐封面」，点标题「封面设置」毫无反应，
 * 必须点缩略图才会弹出「封面截取」的 ant-modal。弹窗里才有「上传封面」页签与真正的图片输入框。
 *
 * t10：平台有 AI 学到的 cover-open 规则时优先用它（配置选择器改版失效的兜底）。
 * 只有传了 platform 才查规则 —— waitForReady 的就绪轮询不查，避免规则缺失时反复写失败计数。
 */
async function findCoverOpener(page, sels, platform) {
  if (platform) {
    const rule = learnedCoverRule(platform, LEARNED_STEP_OPEN);
    if (rule) {
      const hit = await resolveLearnedTarget(page, rule);
      if (hit) return { loc: hit.loc, sel: hit.sel, learned: rule };
    }
  }
  for (const sel of sels) {
    for (const frame of await frames(page)) {
      try {
        const loc = frame.locator(sel).first();
        if (!(await loc.count())) continue;
        const box = await loc.boundingBox();
        if (box && box.width >= 40 && box.height >= 40) return { loc, sel };
      } catch (e) { /* 继续找 */ }
    }
  }
  return null;
}

async function openCoverPanel(page, sels, platform) {
  const target = await findCoverOpener(page, sels, platform);
  if (!target) return '';
  const clicked = await clickLocated(page, target.loc);
  if (!clicked) {
    if (target.learned) {
      reportLearned(platform, LEARNED_STEP_OPEN, target.learned, false, '规则选择器点击失败：' + target.sel);
      // 降级：按平台配置的入口再点一次
      const alt = await findCoverOpener(page, sels);
      if (alt && (await clickLocated(page, alt.loc))) return alt.sel;
    }
    return '';
  }
  if (target.learned) {
    /* 点到了 ≠ 弹窗开了：Playwright 点中一个包住上传区的容器也不会报错。
     * 必须复核（出现遮罩/图片框）才算命中；否则记失败并降级，避免规则把每次发布都带偏。 */
    await sleep(700);
    if (!(await coverPanelOpened(page, platform))) {
      reportLearned(platform, LEARNED_STEP_OPEN, target.learned, false, '点击后未出现封面弹窗/图片输入框');
      const alt = await findCoverOpener(page, sels);
      if (alt && (await clickLocated(page, alt.loc))) {
        await sleep(600);
        return alt.sel;
      }
      return '';
    }
    reportLearned(platform, LEARNED_STEP_OPEN, target.learned, true, '点击后出现封面弹窗/图片输入框');
  }
  return target.sel;
}

/**
 * hover 封面缩略图，把"hover 才出现"的入口（小红书「编辑封面」）唤出来。
 * 平台可以用 publish.coverHover 指定缩略图选择器，没指定时按通用规则猜。
 * @returns {Promise<string>} hover 到的元素描述，没找到返回 ''
 */
async function hoverCoverArea(page, platform) {
  const custom = platform && platform.publish && platform.publish.coverHover;
  const list = Array.isArray(custom) ? custom : custom ? [custom] : [];
  for (const sel of list) {
    for (const frame of await frames(page)) {
      try {
        const loc = frame.locator(sel).first();
        if (!(await loc.count())) continue;
        await loc.hover({ timeout: 4000 });
        return sel;
      } catch (e) { /* 换下一个 */ }
    }
  }
  for (const frame of await frames(page)) {
    let hit = null;
    try { hit = await frame.evaluate(pageMarkCoverHover, { mark: MARK_TRIGGER + '-hover' }); } catch (e) { continue; }
    if (!hit) continue;
    try {
      await frame.locator('[' + MARK_TRIGGER + '-hover="1"]').first().hover({ timeout: 4000 });
      return hit.cls || '封面缩略图';
    } catch (e) { /* 继续 */ }
  }
  return '';
}

/** 找到并点击「上传封面 / 更换封面 …」入口，返回点击的文案 */
async function clickTrigger(page, words) {
  const list = await frames(page);
  for (const frame of list) {
    let hit = null;
    try {
      hit = await frame.evaluate(pageMarkTrigger, { mark: MARK_TRIGGER, words: words || TRIGGER_WORDS });
    } catch (e) { continue; }
    if (!hit) continue;
    try {
      await frame.locator('[' + MARK_TRIGGER + '="1"]').first().click({ timeout: 5000 });
      return hit.text;
    } catch (e) {
      // 被遮挡/不可点：退回 JS 点击
      try {
        await frame.locator('[' + MARK_TRIGGER + '="1"]').first().evaluate((el) => el.click());
        return hit.text;
      } catch (e2) { /* 继续找下一帧 */ }
    }
  }
  return '';
}

/**
 * 弹窗里的「确定 / 完成 / 保存」
 * @param {number} [opts.timeoutMs] 找不到时最多等多久（弹窗底部按钮常在图片上传完成后才渲染）
 * @param {object} [opts.platform] 平台配置：coverConfirm 自定义确认词 + coverOverlayHint 补丁选择器
 * @returns {Promise<{text:string, belowFold:boolean, dialog:string, candidates:number}|null>}
 */
async function clickConfirm(page, opts) {
  const o = opts || {};
  const platform = o.platform;
  const deadline = Date.now() + (o.timeoutMs || 0);
  // 平台自定义词排前面（一点号/懂车帝/百家号实测都是「确定」），通用词兜底
  const words = coverConfirmWordsOf(platform);
  const hint = overlayHintOf(platform);
  /* t10：AI 学到的 cover-confirm 规则优先。
   * 判"命中"不能只看 click 成功：规则可能是旧选择器，点到一个无关元素也会"成功"。
   * 这里比较点前/点后遮罩层文本 —— 关掉或换到下一层（懂车帝二层）都算推进，
   * 完全没变化则记失败并降级回通用确认扫描。 */
  const learned = learnedCoverRule(platform, LEARNED_STEP_CONFIRM);
  if (learned) {
    const hit = await resolveLearnedTarget(page, learned);
    if (hit) {
      let beforeTexts = '';
      try { beforeTexts = ((await readOverlays(page, platform)).texts || []).join('|'); } catch (e) { /* 忽略 */ }
      if (await clickLocated(page, hit.loc)) {
        await sleep(900);
        let after = { open: 0, texts: [] };
        try { after = await readOverlays(page, platform); } catch (e) { /* 忽略 */ }
        const advanced = after.open === 0 || (after.texts || []).join('|') !== beforeTexts;
        if (advanced) {
          reportLearned(platform, LEARNED_STEP_CONFIRM, learned, true, '规则确认后遮罩已关闭/进入下一步');
          return { text: hit.text || '确定', learned: true, belowFold: false, dialog: 'learned', candidates: 0 };
        }
        reportLearned(platform, LEARNED_STEP_CONFIRM, learned, false, '规则确认后遮罩无变化（疑似点到了无关元素）');
      } else {
        reportLearned(platform, LEARNED_STEP_CONFIRM, learned, false, '规则选择器点击失败：' + hit.sel);
      }
    } else {
      reportLearned(platform, LEARNED_STEP_CONFIRM, learned, false, '页面上找不到规则选择器：' + learned.selector);
    }
  }
  for (;;) {
    const list = await frames(page);
    for (const frame of list) {
      let hit = null;
      try {
        /* 先标遮罩层再找按钮：一点号的「确定」只存在于通用遮罩里，
         * 不先跑 pageMarkOverlays，pageMarkConfirm 就只能在 DIALOG_SEL 里空转。 */
        await frame.evaluate(pageMarkOverlays, {
          mark: MARK_OVERLAY, dialogSel: DIALOG_SEL, hintSels: hint.sels, hintTexts: hint.texts,
        });
        hit = await frame.evaluate(pageMarkConfirm, {
          mark: MARK_CONFIRM, words: words, dialogSel: DIALOG_SEL,
          overlayMark: MARK_OVERLAY, hintSels: hint.sels,
        });
      } catch (e) { continue; }
      if (!hit) continue;
      try {
        await frame.locator('[' + MARK_CONFIRM + '="1"]').first().click({ timeout: 5000 });
      } catch (e) {
        try {
          await frame.locator('[' + MARK_CONFIRM + '="1"]').first().evaluate((el) => el.click());
        } catch (e2) { continue; }
      }
      return hit;
    }
    if (Date.now() >= deadline) {
      /* 没点中也要留下证据：qa 复测时最常问的是「到底是哪个弹层挡着、里面有哪些按钮」。
       * 这里把可见弹层/遮罩里的短文本（含禁用标记）收集起来随结果返回，并打调试日志。 */
      const diag = { containers: 0, texts: [] };
      for (const frame of await frames(page)) {
        try {
          const d = await frame.evaluate(pageConfirmDiagnostics, { dialogSel: DIALOG_SEL, hintSels: hint.sels });
          diag.containers += Number(d.containers || 0);
          for (const t of d.texts || []) if (diag.texts.indexOf(t) < 0) diag.texts.push(t);
        } catch (e) { /* 忽略 */ }
      }
      dbg('confirm NOT clicked; containers=' + diag.containers + ' candidates=' + JSON.stringify(diag.texts.slice(0, 8)));
      return { none: true, candidates: diag.texts.slice(0, 8), containers: diag.containers };
    }
    await sleep(600);
  }
}

/**
 * 点一次确认，并在 800ms 内检查是否冒出"第二层"提示弹层（懂车帝）。
 * 第二层只认弹层内的 primary 按钮；点不到不影响第一层结论（后续靠 needConfirm 透传）。
 */
async function confirmWithSecondLayer(page, opts) {
  const o = opts || {};
  const first = await clickConfirm(page, o);
  if (!first || first.none) return first;
  if (o.secondLayer === false) return first;
  /* 1600ms：懂车帝提示框有进场动画，800ms 时点会落在遮罩上（探针 2026-11-10）。 */
  await sleep(1600);
  /* 第二层必须是「提示」层：懂车帝编辑层自己的 footer 也叫 arco-modal-footer/确定，
   * 不加 promptOnly 会把它当成第二层再点一次（原地打转，探针 2026-11-10 实测）。 */
  const second = await clickSecondaryConfirm(page, { platform: o.platform, promptOnly: true }).catch(() => null);
  if (!second) {
    dbg('no second confirm layer after', first.text);
    return first;
  }
  dbg('second confirm layer ->', JSON.stringify(second));
  return Object.assign({}, first, { text: first.text + '→' + second.text, secondLayer: true });
}

/** 读一下当前还开着哪些弹窗（点完「确定」后用来确认真的关掉了） */
async function readDialogs(page) {
  const list = await frames(page);
  const texts = [];
  for (const frame of list) {
    try {
      const s = await frame.evaluate(pageDialogState, { dialogSel: DIALOG_SEL });
      for (const t of s.texts || []) texts.push(t);
    } catch (e) { /* 忽略 */ }
  }
  return { open: texts.length, texts: texts };
}

/** 读「提示层」堆叠数量：判「确定」到底点没点掉，不靠按钮是否可见/是否点击成功。 */
async function readPrompts(page) {
  const list = await frames(page);
  let count = 0;
  const texts = [];
  for (const frame of list) {
    try {
      const s = await frame.evaluate(pagePromptLayers, {});
      count += s.count || 0;
      for (const t of s.texts || []) texts.push(t);
    } catch (e) { /* 忽略 */ }
  }
  return { count: count, texts: texts };
}

/**
 * 读"封面遮罩层"（含不在 DIALOG_SEL 里的通用浮层）
 *
 * 必须和 readDialogs 分开算：一点号那层 DIALOG_SEL 完全读不到，
 * 只看 readDialogs 会把"弹窗还开着"判成"已关闭"，于是把没生效的上传记成成功。
 */
async function readOverlays(page, platform) {
  const hint = overlayHintOf(platform);
  const list = await frames(page);
  const texts = [];
  for (const frame of list) {
    try {
      const s = await frame.evaluate(pageMarkOverlays, {
        mark: MARK_OVERLAY, dialogSel: DIALOG_SEL, hintSels: hint.sels, hintTexts: hint.texts,
      });
      for (const t of s.texts || []) texts.push(t);
    } catch (e) { /* 忽略 */ }
  }
  return { open: texts.length, texts: texts };
}

/**
 * 兜底关闭封面弹层（t3 F08）：只点「×」符号按钮，点完丢掉本次选择，结果必须记成"未生效"。
 * 返回值用来写 detail，不能拿来判 verified。
 */
async function clickOverlayClose(page, platform) {
  const hint = overlayHintOf(platform);
  const list = await frames(page);
  for (const frame of list) {
    let hit = null;
    try {
      hit = await frame.evaluate(pageMarkOverlayClose, {
        mark: 'data-ah-cover-close', overlayMark: MARK_OVERLAY, dialogSel: DIALOG_SEL,
      });
    } catch (e) { continue; }
    if (!hit || !hit.found) continue;
    try {
      await frame.locator('[data-ah-cover-close="1"]').first().click({ timeout: 4000 });
    } catch (e) {
      try {
        await frame.evaluate(() => {
          const el = document.querySelector('[data-ah-cover-close="1"]');
          if (el) el.click();
        });
      } catch (e2) { continue; }
    }
    return hit;
  }
  return null;
}

/* 「封面图编辑」二次浮层的特征文案（t13，一点号 qa 真机 job_78d0cb586e29）。
 * 放在模块作用域供 readEditLayer / pageMarkEditConfirm 共用；页面内函数拿不到它，调用时显式传。 */
const EDIT_LAYER_WORDS = ['封面编辑', '封面图编辑', '重选封面', '编辑封面图', '封面裁剪'];

/** 读「封面图编辑」编辑层是否还开着（只读）。 */
async function readEditLayer(page) {
  let open = false;
  let text = '';
  for (const frame of await frames(page)) {
    try {
      const s = await frame.evaluate(pageEditLayerState, { words: EDIT_LAYER_WORDS });
      if (s && s.open) {
        open = true;
        if (!text) text = s.text || '';
      }
    } catch (e) { /* 忽略 */ }
  }
  return { open: open, text: text };
}

/**
 * 点「封面图编辑」编辑层里的确认（t13）。
 * 只点最顶层（elementFromPoint 校验），**不做 JS el.click() 兜底** ——
 * 旧 bug 就是 JS 兜底点到了被编辑层盖住的底层「确定」，Playwright 不报错、界面毫无变化。
 * 点不中时把候选文案带回，供 needConfirmReason 透传。
 */
async function clickEditConfirm(page) {
  for (const frame of await frames(page)) {
    let hit = null;
    try {
      hit = await frame.evaluate(pageMarkEditConfirm, {
        mark: MARK_EDIT_CONFIRM, editWords: EDIT_LAYER_WORDS, confirmWords: CONFIRM_WORDS,
      });
    } catch (e) { continue; }
    if (!hit || !hit.open) continue;
    if (!hit.found) return { clicked: false, text: hit.text || '', candidates: hit.candidates || [], reason: '编辑层里没有确认按钮' };
    if (!hit.onTop) return { clicked: false, text: hit.text, candidates: hit.candidates || [], reason: '确认按钮被上层遮罩盖住' };
    try {
      await frame.locator('[' + MARK_EDIT_CONFIRM + '="1"]').first().click({ timeout: 5000 });
      return { clicked: true, text: hit.text, candidates: hit.candidates || [], onTop: true };
    } catch (e) {
      return { clicked: false, text: hit.text, candidates: hit.candidates || [], reason: '点击被拦截：' + String(e.message || e).split('\n')[0].slice(0, 80) };
    }
  }
  return null;
}

/**
 * 按 opts.slot 点一点号弹窗内的「横版封面 / 竖版封面」单选（div.radio-container 形态）。
 * 只在同时含「横版」「竖版」的容器里点；点完用 pageSlotRadioSelected 校验选中态。
 * 返回 found=false 表示这个平台没有这种单选，调用方继续走原有页签/输入框切换逻辑。
 */
async function trySelectRadio(page, platform, slot, slotCfg) {
  const label = slot === 'portrait' ? '竖版' : '横版';
  const words = slot === 'portrait' ? ['竖版封面', '竖版'] : ['横版封面', '横版'];
  if (slotCfg && Array.isArray(slotCfg.picks)) {
    for (const p of slotCfg.picks) {
      if (typeof p === 'string' && /横|竖/.test(p) && words.indexOf(p) < 0) words.push(p);
    }
  }
  for (const frame of await frames(page)) {
    let hit = null;
    try { hit = await frame.evaluate(pageMarkSlotRadio, { mark: MARK_SLOT_RADIO, words: words }); } catch (e) { continue; }
    if (!hit || !hit.found) continue;
    if (!hit.onTop) {
      return { found: true, clicked: false, text: hit.text, selected: false, reason: '单选被遮挡', candidates: hit.candidates || [] };
    }
    try {
      await frame.locator('[' + MARK_SLOT_RADIO + '="1"]').first().click({ timeout: 5000 });
    } catch (e) {
      return { found: true, clicked: false, text: hit.text, selected: false, reason: '点击被拦截：' + String(e.message || e).split('\n')[0].slice(0, 80), candidates: hit.candidates || [] };
    }
    await sleep(500);
    let sel = { selected: false, reason: '未复核' };
    try { sel = await frame.evaluate(pageSlotRadioSelected, { mark: MARK_SLOT_RADIO }); } catch (e) { /* 忽略 */ }
    dbg('slot radio', slot, JSON.stringify(hit), '->', JSON.stringify(sel));
    return {
      found: true, clicked: true, text: hit.text, selected: !!sel.selected,
      reason: sel.reason || '', how: sel.how || '', candidates: hit.candidates || [],
    };
  }
  return { found: false, clicked: false, selected: false, reason: '' };
}

/**
 * 失败收尾：点「取消 / 关闭」把封面浮层关掉（t13 要求 d）。
 * 优先级：× → 取消/关闭；只允许更好地失败，绝不能据此把结果改成成功。
 */
async function clickCancelClose(page) {
  for (const frame of await frames(page)) {
    let hit = null;
    try {
      hit = await frame.evaluate(pageMarkCancelClose, { mark: 'data-ah-cover-cancel', words: ['取消', '关闭', '放弃'] });
    } catch (e) { continue; }
    if (!hit || !hit.found) continue;
    try {
      await frame.locator('[data-ah-cover-cancel="1"]').first().click({ timeout: 4000 });
      return { clicked: true, text: hit.text };
    } catch (e) {
      return { clicked: false, text: hit.text, reason: String(e.message || e).split('\n')[0].slice(0, 80) };
    }
  }
  return null;
}

/**
 * 读"上传后的生效证据"快照。
 *
 * 每次采样都先重标遮罩层（pageMarkOverlays），再读 pageState —— 因为标记会残留，
 * 不重标就会把"已经关掉的弹窗"当成还开着（或反过来）。
 */
async function readState(page, platform) {
  const hint = overlayHintOf(platform);
  const previewSels = coverPreviewOf(platform);
  const list = await frames(page);
  let blobs = 0;
  let files = 0;
  let overlays = 0;
  let previewCount = 0;
  let successText = '';
  let croppedSrc = '';
  const sigs = [];
  for (const frame of list) {
    try {
      await frame.evaluate(pageMarkOverlays, {
        mark: MARK_OVERLAY, dialogSel: DIALOG_SEL, hintSels: hint.sels, hintTexts: hint.texts,
      });
      const s = await frame.evaluate(pageState, {
        pickMark: MARK_PICK, overlayMark: MARK_OVERLAY, previewSels: previewSels,
      });
      blobs += s.blobs;
      files += s.files;
      overlays += s.overlays;
      previewCount += s.previewCount;
      if (s.successText && !successText) successText = s.successText;
      if (s.croppedSrc && !croppedSrc) croppedSrc = s.croppedSrc;
      if (s.previewSig) sigs.push(s.previewSig);
    } catch (e) { /* 忽略 */ }
  }
  return {
    blobs: blobs, files: files, overlays: overlays,
    previewCount: previewCount, previewSig: sigs.join('#'), successText: successText,
    croppedSrc: croppedSrc,
  };
}

/**
 * 提交后等"平台真的收下了"
 *
 * 2026-11-09 语义修正（这是"百家号/一点号封面没生效却报成功"的根因）：
 *   input.files > 0 **只是"文件已经放进上传框"**，平台还没接收，绝不能算 applied。
 *   一点号就是这个形态：文件进了框、弹窗还开着、封面缩略图没出现，老代码直接
 *   `applied = true, how = '输入框已收到文件'` → 记成功 → 用户看到封面空白。
 *
 * 现在 applied 必须同时满足：
 *   ① 没有封面遮罩层还开着（弹窗已关闭）；
 *   ② 出现"平台收下了"的证据：封面预览新增（coverPreview/封面上下文 img），或平台成功文案。
 * 显式 confirm 成功（点中「确定」且弹窗关闭）由调用方单独计入 verified，不在这里伪造。
 */
async function waitApplied(page, before, timeoutMs, platform) {
  const t0 = Date.now();
  let last = { selected: false, previewGrew: false, overlayOpen: false, files: 0, previewCount: 0 };
  for (;;) {
    const now = await readState(page, platform);
    const previewGrew = now.previewCount > before.previewCount || !!(now.previewSig && now.previewSig !== before.previewSig);
    const overlayOpen = now.overlays > 0;
    /* 汽车之家有跨域封面编辑器（coverFrame）：平台 toast「上传成功」只表示图片文件传到了
     * 平台服务器，iframe 里的「完成制作」还没点、主页面封面图也没换。
     * qa 真机 job_6cb1f6151090 就是被这条 toast 洗白成"已确认生效"的，所以该类平台
     * 只认「主页面 img[alt=cropped] 的 src 变了」或真实预览增量。 */
    const needsFrame = !!(platform && platform.publish && platform.publish.coverFrame);
    const croppedChanged = !!(before.croppedSrc && now.croppedSrc && now.croppedSrc !== before.croppedSrc);
    last = {
      selected: now.files > 0,
      previewGrew: previewGrew,
      overlayOpen: overlayOpen,
      files: now.files,
      overlays: now.overlays,
      previewCount: now.previewCount,
      successText: now.successText,
      croppedSrc: now.croppedSrc,
    };
    dbg('waitApplied', JSON.stringify(last));
    /* coverFrame 平台（汽车之家）：只有「完成制作」后主页面 img[alt=cropped] 换图才算生效。
     * 拖拽/传图阶段主页面缩略图也可能先变（qa job_cc25137d8ec0 就是这样），
     * 一旦拿 previewGrew 提前判 success，下面的「完成制作」分支（3113）根本不会执行。 */
    if (!overlayOpen && (needsFrame ? croppedChanged : (previewGrew || croppedChanged || now.successText))) {
      return {
        applied: true, selected: last.selected, previewGrew: previewGrew, overlayOpen: false,
        how: croppedChanged
          ? '「完成制作」后主页面封面图已更新'
          : (previewGrew
            ? '封面弹窗已关闭且页面出现封面预览'
            : '封面弹窗已关闭且平台提示「' + now.successText + '」'),
      };
    }
    if (Date.now() - t0 >= timeoutMs) return { applied: false, how: last, selected: last.selected, previewGrew: previewGrew, overlayOpen: overlayOpen };
    await sleep(700);
  }
}

/**
 * 拖拽上传（汽车之家：官方 SDK 不把 file input 放进 DOM）
 *
 * 为什么在 cover-upload.js 内联一份而不 require publish.js：
 *   publish.js 已经 require 本模块，反向 require 会循环依赖（t5 已确认这条约束）。
 *   这段和 publish.js:dropFileOnPage 使用同一文件交付模块，构造 File/DataTransfer
 *   并派发 DOM dragenter/dragover/drop，让上传组件接收文件对象。
 *
 * 目标选择器由 platform.publish.coverDrop 提供，**必须是封面区**（impl-platform 按实测回填）。
 */
async function dropFileOnPage(page, targetSelectors, filePath) {
  const list = (Array.isArray(targetSelectors) ? targetSelectors : [targetSelectors]).filter(Boolean);
  let box = null;
  let used = '';
  /* 选择器常匹配到多个容器（汽车之家 `.UploadImage_container` 在视频区/封面区各有一份），
   * 用 `.first()` 会挑到页面更靠上的视频上传区 —— t15 实测把封面图拖进了视频区，
   * 封面区却一直是空「+」盒。这里改成：文案含「封面」的优先，其次面积大的可见块。 */
  const cands = [];
  for (const sel of list) {
    try {
      const all = page.locator(sel);
      const n = Math.min(await all.count(), 8);
      for (let i = 0; i < n; i += 1) {
        const loc = all.nth(i);
        const b = await loc.boundingBox().catch(() => null);
        if (!b || b.width < 40 || b.height < 40) continue;
        const txt = await loc.innerText({ timeout: 1500 }).catch(() => '');
        const coverTxt = /封面|cover/i.test(txt) ? 1 : 0;
        cands.push({ sel, loc, b, score: coverTxt * 1000000 + Math.min(b.width * b.height, 400000) });
      }
    } catch (e) { /* 继续下一个候选 */ }
  }
  if (cands.length) {
    cands.sort((a, b) => b.score - a.score);
    const best = cands[0];
    box = { x: Math.round(best.b.x + best.b.width / 2), y: Math.round(best.b.y + best.b.height / 2) };
    used = best.sel;
  }
  if (!box) {
    // 声明了目标却一个都没渲染出来：不猜视口中心（会把图丢到视频区），直接失败
    return { ok: false, detail: '封面拖拽区未渲染：' + list.join(' / ') };
  }
  try {
    await dropFilesFromDataTransfer(cands[0].loc, filePath);
    return { ok: true, detail: '已通过 File/DataTransfer 拖入 ' + used, at: box, target: used };
  } catch (e) {
    return { ok: false, detail: '拖拽派发失败：' + String(e.message || e).slice(0, 120) };
  }
}

async function scrollForCover(page) {
  try {
    await page.mouse.wheel(0, 500);
    await sleep(400);
    await page.mouse.wheel(0, -200);
  } catch (e) { /* 忽略 */ }
}

/**
 * 封面入口是否已经出现（只看不点）。
 * 视频解析完之前，小红书的整块封面区、头条的「上传封面」都不存在，
 * 这时候去点/去传只会白费一次超时，所以 publish.js 用它决定"还要不要等"。
 * @returns {Promise<string>} 命中的入口描述，没命中返回 ''
 */
async function findCoverEntry(page, words, platform) {
  const custom = platform && platform.publish && platform.publish.coverHover;
  const hovers = Array.isArray(custom) ? custom : custom ? [custom] : [];
  for (const sel of hovers) {
    for (const frame of await frames(page)) {
      try {
        const loc = frame.locator(sel).first();
        if (!(await loc.count())) continue;
        const box = await loc.boundingBox();
        if (box && box.width > 4 && box.height > 4) return '封面缩略图 ' + sel;
      } catch (e) { /* 忽略 */ }
    }
  }
  for (const frame of await frames(page)) {
    let hit = null;
    try { hit = await frame.evaluate(pageMarkTrigger, { mark: MARK_TRIGGER, words: words || TRIGGER_WORDS }); } catch (e) { continue; }
    if (hit) return '「' + hit.text + '」';
  }
  return '';
}

/**
 * 视频上传后，封面区往往要等视频解析完成才挂载。
 * 这里只等"封面入口出现"，不点不传，等不到也不报错（后面上传步骤会给出准确原因）。
 *
 * 判"就绪"不能只看图片输入框：小红书/头条/知乎的框都藏在入口后面（hover 缩略图或点开弹窗），
 * 页面上永远不会提前出现一个可用的 image input。
 * 所以三选一即算就绪：① 找到可用图片框；② 平台配置的封面缩略图出现；③ 封面入口文案可见。
 */
async function waitForReady(page, timeoutMs, platform) {
  const budget = Math.max(3000, timeoutMs || 25000);
  const t0 = Date.now();
  const custom = platform && platform.publish && Array.isArray(platform.publish.coverTriggers)
    ? platform.publish.coverTriggers.filter(Boolean) : [];
  const words = custom.length ? custom.concat(TRIGGER_WORDS) : TRIGGER_WORDS;
  const openSels = coverOpenOf(platform);
  let found = await scanOnce(page, platform);
  for (;;) {
    /* 入口是"缩略图"的平台（快手）：真正的入口是封面缩略图，页面上那个 image/* 框属于描述区，
     * 拿它当"封面输入框已就绪"会得到假就绪 —— 上传时把封面塞进无关输入框，界面毫无变化。 */
    if (openSels.length) {
      const opener = await findCoverOpener(page, openSels);
      if (opener) return { ready: true, detail: '封面缩略图已就绪（点开后上传自定义封面）' };
    } else if (found.pick && !(found.pick.info && found.pick.info.blocked)) {
      return {
        ready: true,
        detail: '封面输入框已就绪（' + (found.pick.info.ctx ? '上下文「' + found.pick.info.ctx.slice(0, 20) + '」' : 'accept=' + (found.pick.info.accept || '未标注')) + '）',
      };
    }
    const entry = await findCoverEntry(page, words, platform);
    if (entry) return { ready: true, detail: '封面入口已就绪（' + entry + '），上传时会点开它再传' };
    if (Date.now() - t0 >= budget) break;
    await sleep(700);
    found = await scanOnce(page, platform);
  }
  if (found.pick) {
    return { ready: false, detail: '封面框已在 DOM 但被隐藏（弹窗未展开），上传时会先点「上传封面/更换封面」再传' };
  }
  return { ready: false, detail: '封面入口暂未出现：' + found.note + '，上传时会先点封面入口再试' };
}

/**
 * 上传封面
 * @param {import('playwright-core').Page} page
 * @param {object} platform
 * @param {string} coverPath
 * @param {{timeout?:number, log?:Function, name?:string, slot?:'portrait'|'landscape',
 *          covers?:{landscape?:string,portrait?:string}, inputSelectors?:string[]}} [opts]
 *   opts.slot：这次要走哪个封面槽位。给了且平台配了 publish.coverSlots 时，
 *   会先点开对应槽位/页签再传图（否则图会进页面默认激活的那个槽，被平台按它的比例裁）。
 *   opts.inputSelectors：直接指定封面输入框的选择器（百家号两个 input[name=media] 并存时用）。
 *   给了就跳过"点入口/选槽/扫候选"，直接对指定框 setInputFiles，再走确认与生效校验。
 *   opts.covers：**百家号双封面卡**专用。两张卡（横版/竖版）各有独立的 file 框/入口，
 *   只给一个 coverPath 时只能填一张卡；publish.js 若把两张图的路径都传进来，
 *   本函数会在主槽完成后自动补传另一个槽，并在 detail 里逐槽说明。
 *   没传 covers 时行为与老版本完全一致（只传主槽，另一张卡留空并给出提示）。
 * @returns {Promise<{
 *   ok:boolean,                —— 本次调用是否走到"文件已交给页面"（不代表平台已采纳）
 *   detail:string,             —— 人类可读结果，含生效证据或"未生效，需人工"
 *   method:string, selector:string,
 *   verified:boolean,          —— 是否有**生效证据**（遮罩关闭 + 预览/成功文案，或确认词点中且弹层关闭）
 *   slotText:string,
 *   needConfirm:boolean,       —— true = 还需要人工确认；publish.js/qa 必须据此降级，不得当成功
 *   needConfirmReason:string,  —— 哪一步没确认 + 候选按钮（如「确认按钮未点中（弹层候选：确定 / 取消）」）
 *   confirmCandidates:string[] —— 现场看到的候选确认按钮文本（含"（禁用）"标记）
 * }>}
 *   兼容性：新增字段都是追加的，老调用方只读 ok/detail/method/selector/verified 不受影响。
 *   默认行为（所有 opts 都省略）与 2026-11-09 之前一致：点入口→选槽→传图→点确认→等预览。
 */
/* ── 视频号专用：单槽 3:4 封面的「编辑封面」弹窗路径 ──────────────────────────
 * 2026-11-16 现场逐步验证（acc_example / acc_example）：
 *   1. 视频号封面只有一个展示位，文案「个人主页和分享卡片(3:4)」，封面区没有 3:4/4:3 页签
 *      —— platforms.js 里那套 picks ['3:4','竖版'] 在视频号上不存在，切槽必然失败。
 *   2. 点缩略图弹出「编辑封面」：左侧大预览 + 底部「从视频中选择封面」关键帧 + 「上传封面」瓦片
 *      + 取消 / 确认。
 *   3. **弹窗打开之后**往弹窗里的 image file input 塞图，左侧预览立刻换成我们的图、「确认」变可点；
 *      点「确认」→ 右上弹「封面已更新」，缩略图同步换图。
 *   4. 弹窗**没开**时对同一个 input 塞图，页面会被导到 /platform/post/coverEdit（修改描述和封面），
 *      封面反而没换上 —— 顺序必须是"先点缩略图，再传图"。
 * 通用引擎在视频号上永远走不到 confirm：它扫到的框能收文件，但弹窗没开页面毫无变化，
 * 最后只能报「封面已提交但未确认」。所以这一个平台单独一条路径，换确定性。 */
/* 视频号封面：点开「编辑封面」弹窗 → 给弹窗里的图片 file 框塞 3:4 图 → 点「确认」。
 *
 * 现场规律（2026-11-16 真实账号 + 截图 + 诊断日志取证）：
 *   ① 视频号发布页是 wujie 微前端：封面缩略图、弹窗、「上传封面」瓦片、取消/确认按钮
 *      全在 shadow DOM 里。document.querySelectorAll 看不见它们（老实现就是这么失败的），
 *      必须用 Playwright 的 locator —— 它会自己穿透 shadow root；
 *   ② 弹窗里没有 3:4 / 4:3 页签，只有一个「个人主页和分享卡片(3:4)」入口。
 *      老实现照蚁小二去点 picks ['3:4','竖版']，永远点不中；
 *   ③ 弹窗没打开时对页面上那个 image input 塞图，页面会被导到
 *      /platform/post/coverEdit（"修改描述和封面"子路由），封面反而没落上；
 *   ④ 页面上常驻十几个同名「取消」按钮（隐藏的历史弹窗），判断"弹窗开没开"
 *      必须逐个看可见性，不能拿 .first() 的可见性当结论。
 */
async function uploadChannelsCover(page, platform, coverPath, o) {
  const budget = (o && o.timeout) || 90000;
  const deadline = Date.now() + budget;
  const left = () => Math.max(1000, deadline - Date.now());
  const result = {
    ok: false, detail: '', method: '视频号「编辑封面」弹窗', selector: '',
    verified: false, slotText: 'portrait', needConfirm: false, needConfirmReason: '', confirmCandidates: [],
  };
  const dbg = (msg) => {
    try {
      const dir = path.join(process.cwd(), 'data', 'ai-assist');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'cover-debug.log'), `${new Date().toISOString()} [channels-cover] ${msg}\n`);
    } catch (e) { /* 诊断日志失败不能影响主流程 */ }
  };
  const waitFor = async (fn, ms, step) => {
    const until = Math.min(Date.now() + ms, deadline + 20000);
    while (Date.now() < until) {
      if (await fn()) return true;
      await sleep(step || 300);
    }
    return false;
  };
  const firstVisible = async (loc, limit) => {
    const n = Math.min(await loc.count().catch(() => 0), limit || 8);
    for (let i = 0; i < n; i += 1) {
      const c = loc.nth(i);
      if (await c.isVisible().catch(() => false)) return c;
    }
    return null;
  };
  const lastVisible = async (loc, limit) => {
    const n = Math.min(await loc.count().catch(() => 0), limit || 20);
    for (let i = n - 1; i >= 0; i -= 1) {
      const c = loc.nth(i);
      if (await c.isVisible().catch(() => false)) return c;
    }
    return null;
  };

  /* 槽位 → 页面入口候选（2026-11-17 真机核对，见 platforms.js channels 注释）：
   *   .vertical-cover-wrap / .horizon-cover-wrap 是封面卡片的类名，卡片在 shadow DOM 里，
   *   只有 Playwright locator 能穿进去；文案兜底给「个人主页和分享卡片」那种单入口布局。 */
  const wantSlot = (o && o.slot) === 'landscape' ? 'landscape' : 'portrait';
  const openers = wantSlot === 'landscape'
    ? ['.horizon-cover-wrap', 'text=分享卡片', 'text=编辑分享卡片']
    : ['.vertical-cover-wrap', 'text=个人主页卡片', 'text=个人主页和分享卡片(3:4)', 'text=个人主页和分享卡片'];
  result.slotText = wantSlot;

  try {
    /* ① 找到封面区所在的 frame（封面区在 wujie 微前端里，可能是子 frame）。 */
    let frame = null;
    let opener = null;
    const frameReport = [];
    for (let fi = 0; fi < page.frames().length && !frame; fi += 1) {
      const f = page.frames()[fi];
      for (const sel of openers) {
        try {
          const loc = f.locator(sel);
          const count = await loc.count();
          const visible = count ? await loc.first().isVisible().catch(() => false) : false;
          if (count) frameReport.push(`f${fi} ${sel} count=${count} vis=${visible}`);
          if (count && visible) { frame = f; opener = sel; break; }
        } catch (e) { frameReport.push(`f${fi} ${sel} err=${String(e.message).slice(0, 30)}`); }
      }
    }
    dbg('frames → ' + frameReport.join(' | '));
    if (!frame) {
      /* 横版 slot 但页面是竖版视频的单入口布局：不是失败，如实说明"这个方向没有独立槽位"。 */
      if (wantSlot === 'landscape') {
        result.ok = true;
        result.verified = true;
        result.detail = '视频号当前页面只有「个人主页和分享卡片(3:4)」一个封面位（竖版视频布局），4:3 无需单独设置';
        return result;
      }
      result.needConfirm = true;
      result.needConfirmReason = '页面上没找到视频号封面入口（.vertical-cover-wrap / 个人主页和分享卡片），封面区可能还没挂载';
      result.detail = result.needConfirmReason;
      return result;
    }
    if (!(await waitFor(async () => !!(await firstVisible(frame.locator(opener))), 30000, 500))) {
      result.needConfirm = true;
      result.needConfirmReason = '等了 30s 封面入口（' + opener + '）仍不可点';
      result.detail = result.needConfirmReason;
      return result;
    }

    /* 弹窗就绪 = 「上传封面」瓦片可见 + 至少一个可见的「取消」按钮 */
    const dialogReady = async () => {
      const tile = await firstVisible(frame.locator('text=上传封面'), 4);
      if (!tile) return false;
      return !!(await lastVisible(frame.locator('button:has-text("取消")'), 30));
    };

    /* 平台会在封面确认后弹一张「使用此素材作为封面?」的浮层（带「直接编辑 / 使用素材」两个按钮），
     * 它就压在另一张封面卡片上面：不点掉的话，紧接着传第二个槽时点击会被它拦下，
     * 表现是「点封面入口后没有弹出编辑弹窗」（2026-11-17 实测：先 3:4 再 4:3 时必现）。
     * 浮层里的预览就是我们刚上传的图，所以点「使用素材」是确认使用，不会换成别的图。 */
    const dismissMaterialPrompt = async () => {
      const q = frame.locator('text=使用此素材作为封面');
      if (!(await q.count().catch(() => 0))) return false;
      const btn = frame.locator('button:has-text("使用素材"), div:has-text("使用素材")').last();
      if (await btn.count().catch(() => 0)) {
        await btn.click({ force: true, timeout: 5000 }).catch(() => {});
      } else {
        const txt = frame.locator('text=使用素材').last();
        if (await txt.count().catch(() => 0)) await txt.click({ force: true, timeout: 5000 }).catch(() => {});
      }
      await sleep(1200);
      dbg('dismissed 使用此素材作为封面 prompt');
      return true;
    };
    /* 2026-11-17 实测补充：先传了 3:4 之后再点 4:3 的分享卡片，平台不再直接弹「编辑分享卡片」，
     * 而是先浮一张「使用此素材作为封面?」（预览=刚传的那张图 + 「直接编辑 / 使用素材」）。
     * 点「直接编辑」才会打开真正的编辑器，且里面仍是上传入口——所以这条路可以继续传我们自己的 4:3 图，
     * 比点「使用素材」（直接采用上一张图）更符合「每个槽都按平台比例给封面」的目标。 */
    const materialPromptVisible = async () => !!(await firstVisible(frame.locator('text=使用此素材作为封面'), 4));
    const openViaMaterialPrompt = async () => {
      if (!(await materialPromptVisible())) return false;
      let btn = await firstVisible(frame.locator('text=直接编辑'), 4);
      if (!btn) btn = await firstVisible(frame.locator('button:has-text("直接编辑")'), 4);
      if (!btn) btn = await firstVisible(frame.locator('div:has-text("直接编辑")'), 6);
      if (!btn) return false;
      await btn.click({ force: true, timeout: 5000 }).catch(() => {});
      dbg('clicked 直接编辑 on 使用此素材 prompt');
      return await waitFor(dialogReady, 12000, 400);
    };
    /* 上一槽留下的浮层：优先用「直接编辑」进编辑器（还能换图），进不去再退化成「使用素材」清场。 */
    let openedByPrompt = await openViaMaterialPrompt().catch(() => false);
    if (!openedByPrompt) await dismissMaterialPrompt();

    /* ② 点封面卡片把弹窗打开。
     * 必须 force：卡片上有一层透明浮层（.cover-set-wrap），普通 click 会被
     * 「intercepts pointer events」拦掉，locator.click 直接超时。 */
    let opened = openedByPrompt;
    let sawMaterialPrompt = false;
    for (const sel of [opener, ...openers.filter((s) => s !== opener)]) {
      if (opened) break;
      const target = await firstVisible(frame.locator(sel));
      if (!target) continue;
      for (const opt of [{ force: true, timeout: 6000 }, { force: true, timeout: 3000, position: { x: 6, y: 6 } }]) {
        try { await target.click(opt); break; } catch (e) { dbg('click ' + sel + ' err ' + String(e.message).split('\n')[0].slice(0, 70)); }
      }
      opened = await waitFor(dialogReady, 8000, 300);
      if (!opened && (await materialPromptVisible())) {
        sawMaterialPrompt = true;
        opened = await openViaMaterialPrompt();
        dbg('opener ' + sel + ' → 先弹了「使用此素材作为封面」，点「直接编辑」后 opened=' + opened);
      }
      dbg('opener ' + sel + ' → opened=' + opened);
    }
    if (!opened) {
      result.needConfirm = true;
      result.needConfirmReason = sawMaterialPrompt
        ? '点封面入口「' + opener + '」后只弹了「使用此素材作为封面」，点「直接编辑」也没打开编辑器'
        : '点封面入口「' + opener + '」后没有弹出编辑弹窗';
      result.detail = result.needConfirmReason;
      return result;
    }

    /* ③ 弹窗里的图片 file 框：取祖先里带「上传封面 / 裁剪封面图」字样的那个，取不到就用最后一个 */
    const imageInputs = frame.locator('input[type="file"][accept*="image"]');
    const total = await imageInputs.count().catch(() => 0);
    if (!total) {
      result.needConfirm = true;
      result.needConfirmReason = '「编辑封面」弹窗里找不到图片 file 输入框';
      result.detail = result.needConfirmReason;
      await lastVisible(frame.locator('button:has-text("取消")'), 30).then((b) => b && b.click({ timeout: 3000 }).catch(() => {}));
      return result;
    }
    let pickedIndex = total - 1;
    try {
      const scored = await imageInputs.evaluateAll((els) => els.map((el) => {
        let node = el;
        let hit = 0;
        for (let i = 0; i < 10 && node; i += 1) {
          if (/上传封面|裁剪封面图/.test(node.textContent || '')) { hit = 1; break; }
          node = node.parentElement;
        }
        return hit;
      }));
      const hitIndex = scored.lastIndexOf(1);
      if (hitIndex >= 0) pickedIndex = hitIndex;
      dbg('image inputs=' + total + ' scored=' + JSON.stringify(scored) + ' pick=' + pickedIndex);
    } catch (e) { dbg('score inputs err ' + String(e.message).slice(0, 60)); }
    const inputLoc = imageInputs.nth(pickedIndex);
    await setFilesFromDataTransfer(inputLoc, coverPath, { timeout: Math.min(30000, left()) });
    result.selector = 'input[type="file"][accept*="image"] >> nth=' + pickedIndex;
    dbg('files set → ' + path.basename(coverPath));

    /* ④ 等「确认」可点（平台收下图之后才放开），再点 */
    let confirmBtn = null;
    const okReady = await waitFor(async () => {
      confirmBtn = await lastVisible(frame.locator('button:has-text("确认")'), 30);
      if (!confirmBtn) return false;
      return await confirmBtn.isEnabled().catch(() => false);
    }, 25000, 500);
    if (!okReady) {
      result.needConfirm = true;
      result.needConfirmReason = confirmBtn
        ? '封面图已选上，但弹窗「确认」一直不可点（平台没有接受这张图）'
        : '「编辑封面」弹窗里没等到「确认」按钮';
      result.detail = result.needConfirmReason;
      await (await lastVisible(frame.locator('button:has-text("取消")'), 30))?.click({ timeout: 3000 }).catch(() => {});
      return result;
    }
    let clicked = false;
    for (const opt of [{ force: true, timeout: 8000 }, { timeout: 8000 }]) {
      try { await confirmBtn.click(opt); clicked = true; break; } catch (e) { dbg('confirm click err ' + String(e.message).split('\n')[0].slice(0, 60)); }
    }
    if (!clicked) {
      result.needConfirm = true;
      result.needConfirmReason = '「确认」按钮点不动（弹窗遮罩或按钮状态变化）';
      result.detail = result.needConfirmReason;
      return result;
    }

    /* ⑤ 生效证据：出现「封面已更新」提示，或弹窗关闭后被封面区接手 */
    const toast = await waitFor(async () => !!(await firstVisible(frame.locator('text=封面已更新'), 4)), 12000, 400);
    const closed = !(await dialogReady());
    /* 传完一张后平台常弹「使用此素材作为封面?」浮层，压在另一张卡片上；
     * 这里顺手确认掉，避免紧接着传第二个槽时被它拦住（见 dismissMaterialPrompt 注释）。 */
    const dismissed = await dismissMaterialPrompt().catch(() => false);
    const slotLabel = wantSlot === 'landscape' ? '4:3 分享卡片' : '3:4 个人主页卡片';
    result.ok = true;
    result.verified = !!(toast || closed || dismissed);
    result.detail = result.verified
      ? '视频号「编辑封面」：已上传 ' + slotLabel + '并点确认（' + (toast ? '出现「封面已更新」' : (dismissed ? '已确认「使用此素材」' : '弹窗已关闭')) + '）'
      : '视频号封面已点确认，但没拿到「封面已更新」/弹窗关闭的证据';
    dbg('result ' + JSON.stringify({ verified: result.verified, toast, closed, dismissed, slot: wantSlot }));
    return result;
  } catch (e) {
    result.detail = '视频号封面流程异常：' + (e && e.message ? e.message : String(e));
    result.needConfirm = true;
    result.needConfirmReason = result.detail;
    dbg('exception ' + String(e && e.message).slice(0, 120));
    return result;
  }
}

/* 抖音封面（2026-11-17 真机实测；探针与截图见 .tmp-acceptance/probe/dy-v4-*.json/.png）：
 * 发布页「设置封面」区是两张**常驻卡片** div[class*="coverControl"]：
 *   左卡「横封面4:3」、右卡「竖封面3:4」；卡内是缩略图 +「选择封面」（设置过后变「编辑封面」）。
 * 点卡片里的「选择封面」才打开封面编辑器弹层：
 *   顶部页签「设置横封面 / 设置竖封面」（点哪张卡就默认激活对应页签），
 *   中间画布，底部「封面检测 / 完成」，上传区 div[class*="selectArea"] 里才有图片 file input。
 * 通用引擎为什么失效：这里既不是页签也不是单选，点「设置竖封面」这种文案页面上根本不存在，
 * 点到的只是卡片容器，coverInputSig 前后一致 → 判「已点但封面框没有变化」，图一张都没进。
 * 另一个实测结论：只设置一张时平台会提示「已基于竖封面为你生成横封面」自动补另一张，
 * 所以第二张不是必需的；但用户要求两张都是自己的图时仍要显式传。
 * 返回 {resumeGeneric:true} 让调用方回退通用引擎（图文发布等形态没有这两张卡片）。
 */
async function uploadDouyinCover(page, platform, coverPath, o) {
  const opts = o || {};
  const slot = opts.slot === 'portrait' ? 'portrait' : (opts.slot === 'landscape' ? 'landscape' : '');
  if (!slot) return { resumeGeneric: true };
  const label = slot === 'portrait' ? '竖封面3:4' : '横封面4:3';
  const tabWord = slot === 'portrait' ? '设置竖封面' : '设置横封面';
  const slotName = slot === 'portrait' ? '竖封面（3:4）' : '横封面（4:3）';
  const budget = opts.timeout || 90000;
  const deadline = Date.now() + budget;
  const left = () => Math.max(1200, deadline - Date.now());
  const result = {
    ok: false, detail: '', method: '抖音「设置封面」卡片 → 编辑器弹层', selector: '',
    verified: false, slotText: slotName, needConfirm: false, needConfirmReason: '', confirmCandidates: [],
  };
  const dbg = (msg) => {
    try {
      const dir = path.join(process.cwd(), 'data', 'ai-assist');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'cover-debug.log'), `${new Date().toISOString()} [douyin-cover] ${msg}\n`);
    } catch (e) { /* 诊断日志失败不影响主流程 */ }
  };
  const waitFor = async (fn, ms, step) => {
    const until = Math.min(Date.now() + ms, deadline + 15000);
    while (Date.now() < until) {
      if (await fn()) return true;
      await sleep(step || 300);
    }
    return false;
  };
  const firstVisible = async (loc, limit) => {
    const n = Math.min(await loc.count().catch(() => 0), limit || 8);
    for (let i = 0; i < n; i += 1) {
      const c = loc.nth(i);
      if (await c.isVisible().catch(() => false)) return c;
    }
    return null;
  };
  const lastVisible = async (loc, limit) => {
    const n = Math.min(await loc.count().catch(() => 0), limit || 20);
    for (let i = n - 1; i >= 0; i -= 1) {
      const c = loc.nth(i);
      if (await c.isVisible().catch(() => false)) return c;
    }
    return null;
  };
  const cardOf = async () => {
    const cards = page.locator('div[class*="coverControl"]');
    const n = await cards.count().catch(() => 0);
    for (let i = 0; i < n; i += 1) {
      const c = cards.nth(i);
      const t = String(await c.innerText().catch(() => '')).replace(/\s+/g, '');
      if (t.includes(label)) return c;
    }
    return null;
  };
  const cardSig = async (card) => {
    if (!card) return '';
    const imgs = await card.locator('img').evaluateAll((els) => els.map((e) => String(e.currentSrc || e.src || '').slice(-48))).catch(() => []);
    const txt = String(await card.innerText().catch(() => '')).replace(/\s+/g, '');
    return JSON.stringify({ imgs, txt });
  };
  const dialogOpen = async () => !!(await firstVisible(page.locator('text=' + tabWord), 4));
  const closePrompt = async () => {
    const skip = await lastVisible(page.locator('text=暂不设置'), 6);
    if (skip) { await skip.click({ force: true, timeout: 3000 }).catch(() => {}); await sleep(600); dbg('prompt 暂不设置 clicked'); }
  };

  try {
    let card = await cardOf();
    if (!card) {
      dbg('no coverControl card → resumeGeneric');
      return { resumeGeneric: true };
    }
    const before = await cardSig(card);
    result.selector = 'div[class*="coverControl"]:has-text("' + label + '")';

    /* ① 点卡片里的「选择封面 / 编辑封面」把编辑器打开 */
    let opener = await firstVisible(card.locator('text=选择封面'), 4);
    let openerWord = '选择封面';
    if (!opener) { opener = await firstVisible(card.locator('text=编辑封面'), 4); openerWord = '编辑封面'; }
    if (!opener) { opener = card; openerWord = '封面卡片'; }
    let clicked = false;
    for (const opt of [{ force: true, timeout: 6000 }, { timeout: 6000 }]) {
      try { await opener.click(opt); clicked = true; break; } catch (e) {	dbg('click ' + openerWord + ' err ' + String(e.message).split('\n')[0].slice(0, 60)); }
    }
    if (!clicked) {
      result.needConfirm = true;
      result.needConfirmReason = '抖音「' + label + '」卡片点不动（' + openerWord + '）';
      result.detail = result.needConfirmReason;
      return result;
    }
    dbg('clicked ' + openerWord + ' → waiting dialog');
    if (!(await waitFor(dialogOpen, 12000, 400))) {
      result.needConfirm = true;
      result.needConfirmReason = '点了「' + openerWord + '」但没弹出抖音封面编辑器（页签「' + tabWord + '」未出现）';
      result.detail = result.needConfirmReason;
      return result;
    }

    /* ② 确认当前页签就是要传的那一侧（点对应卡片时平台已自动激活；不放心再点一次） */
    const tabState = await page.evaluate((want) => {
      const norm = (s) => String(s || '').replace(/\s+/g, '');
      const els = Array.from(document.querySelectorAll('div,span,button'))
        .filter((el) => norm(el.textContent) === want && el.getBoundingClientRect().width > 10);
      const el = els[els.length - 1];
      if (!el) return { found: false };
      const cls = String(el.className || '') + ' ' + String((el.parentElement && el.parentElement.className) || '');
      return { found: true, active: /active|selected|current/i.test(cls) };
    }, tabWord).catch(() => ({ found: false }));
    if (!tabState.found || !tabState.active) {
      const tabLoc = await lastVisible(page.locator('text=' + tabWord), 6);
      if (tabLoc) { await tabLoc.click({ force: true, timeout: 5000 }).catch(() => {}); await sleep(800); }
      dbg('tab ensure ' + JSON.stringify(tabState));
    }

    /* ③ 上传区里的图片 input（弹层里还有推荐位/AI 参考图的 input，必须限定在 selectArea 内）。
     * 注意：file input 天生是 display:none / 0×0 —— 不能用 isVisible 判存在，否则永远判"没渲染"。
     * 这里按「选择器命中数量」取第一个，跑完 setFilesFromDataTransfer 由引擎自己把文件塞进去。 */
    const areaInputs = page.locator('div[class*="selectArea"] input[type=file]');
    const areaCount = await areaInputs.count().catch(() => 0);
    let input = areaCount ? areaInputs.nth(0) : null;
    if (!input) {
      const anyImg = page.locator('input[type=file][accept*="image"]');
      const n = await anyImg.count().catch(() => 0);
      input = n ? anyImg.nth(n - 1) : null;
    }
    if (!input) {
      result.needConfirm = true;
      result.needConfirmReason = '抖音封面编辑器里找不到图片上传框（selectArea input[type=file] 未渲染）';
      result.detail = result.needConfirmReason;
      return result;
    }
    const acc = String(await input.getAttribute('accept').catch(() => '') || '');
    if (acc && !/image/i.test(acc) && !/\.(jpe?g|png|webp|bmp)/i.test(acc)) {
      result.needConfirm = true;
      result.needConfirmReason = '抖音封面编辑器里命中的不是图片框（accept=' + acc.slice(0, 50) + '）';
      result.detail = result.needConfirmReason;
      return result;
    }
    await setFilesFromDataTransfer(input, coverPath, { timeout: Math.min(30000, left()) });
    result.selector = 'div[class*="selectArea"] input[type=file]';
    dbg('files set ' + path.basename(coverPath) + ' accept=' + acc.slice(0, 40));

    /* ④ 等「完成」可点再点（图片没解析完时按钮是 disabled 的灰态） */
    let doneBtn = null;
    const ready = await waitFor(async () => {
      doneBtn = await lastVisible(page.locator('button:has-text("完成")'), 12);
      if (!doneBtn) return false;
      return await doneBtn.isEnabled().catch(() => false);
    }, 30000, 500);
    if (!ready) {
      result.needConfirm = true;
      result.needConfirmReason = doneBtn
        ? '封面图已选上，但编辑器「完成」一直不可点（平台没有接受这张图）'
        : '抖音封面编辑器里没等到「完成」按钮';
      result.detail = result.needConfirmReason;
      return result;
    }
    let doneClicked = false;
    for (const opt of [{ force: true, timeout: 8000 }, { timeout: 8000 }]) {
      try { await doneBtn.click(opt); doneClicked = true; break; } catch (e) { dbg('完成点击失败 ' + String(e.message).split('\n')[0].slice(0, 60)); }
    }
    if (!doneClicked) {
      result.needConfirm = true;
      result.needConfirmReason = '抖音封面编辑器「完成」点不动';
      result.detail = result.needConfirmReason;
      return result;
    }

    /* ⑤ 收尾：可能弹「是否为作品设置另一张封面？」→ 暂不设置；等弹层关闭 */
    await sleep(800);
    await closePrompt();
    const closed = await waitFor(async () => !(await dialogOpen()), 12000, 400);
    if (!closed) await closePrompt();

    /* ⑥ 生效证据：卡片缩略图换了，或卡片文案从「选择封面」变成「编辑封面」 */
    await sleep(1200);
    const cardAfter = await cardOf();
    const after = await cardSig(cardAfter);
    const cardText = String(await (cardAfter || card).innerText().catch(() => '')).replace(/\s+/g, '');
    const changed = !!after && after !== before;
    const hasThumb = /编辑封面/.test(cardText);
    result.ok = true;
    result.verified = !!(closed && (changed || hasThumb));
    const otherLabel = slot === 'portrait' ? '横封面4:3' : '竖封面3:4';
    let autoOther = '';
    const cards2 = page.locator('div[class*="coverControl"]');
    const n2 = await cards2.count().catch(() => 0);
    for (let i = 0; i < n2; i += 1) {
      const t = String(await cards2.nth(i).innerText().catch(() => '')).replace(/\s+/g, '');
      if (t.includes(otherLabel) && /编辑封面/.test(t)) autoOther = otherLabel;
    }
    result.detail = '抖音「' + tabWord + '」弹层：已上传 ' + slotName +
      ' 封面并点「完成」' + (result.verified ? '（卡片缩略图已更新）' : '（未读到缩略图变化）') +
      (autoOther ? '；平台已自动生成「' + autoOther + '」' : '');
    if (!result.verified) {
      result.needConfirm = true;
      result.needConfirmReason = closed
        ? '封面已点「完成」，但「' + label + '」卡片的缩略图没有变化（平台可能仍在处理，请人工核对）'
        : '封面已点「完成」，但编辑器弹层没关掉';
    }
    dbg('result ' + JSON.stringify({ verified: result.verified, changed, hasThumb, closed, autoOther }));
    return result;
  } catch (e) {
    result.detail = '抖音封面流程异常：' + (e && e.message ? e.message : String(e));
    result.needConfirm = true;
    result.needConfirmReason = result.detail;
    dbg('exception ' + String(e && e.message).slice(0, 120));
    return result;
  }
}

/* 汽车之家两张卡共用「替换」和同一个 iframe。必须从目标表单行打开编辑器，
 * 并用该行自己的缩略图验证写回。旧版「封面设置」只有一行，比例以编辑器为准。 */
async function uploadAutohomeCover(page, platform, coverPath, opts) {
  const size = opts.slot ? null : readImageSize(coverPath);
  const portrait = opts.slot === 'portrait' || !!(size && size.width < size.height);
  const slot = portrait ? 'portrait' : 'landscape';
  const { ratio, selectors: [targetRow] } = coverSlotOf(platform, slot);
  const label = (portrait ? '竖版' : '横版') + '封面（' + ratio + '）';
  const legacyRow = '.ant-form-item-row:has(label[for="coverImageUrl"][title="封面设置"])';
  const row = page.locator(targetRow + ', ' + legacyRow).filter({ visible: true });
  const thumb = row.locator('img[alt="cropped"]');
  const iframe = page.locator(coverFrameOf(platform)[0]).filter({ visible: true });
  const deadline = Date.now() + (opts.timeout || 60000);
  const left = (cap) => Math.max(1, Math.min(cap, deadline - Date.now()));
  const result = {
    ok: false, detail: '', method: '汽车之家封面卡片 → 封面编辑器', selector: targetRow,
    verified: false, slotText: label, needConfirm: false, needConfirmReason: '', confirmCandidates: [],
  };
  const waitFor = async (check, cap) => {
    const until = Date.now() + left(cap);
    do {
      const value = await check();
      if (value) return value;
      await sleep(250);
    } while (Date.now() < until);
    return null;
  };
  const imageState = (loc) => loc.evaluateAll((images) => {
    if (images.length !== 1) return null;
    const img = images[0];
    return { src: img.src, width: img.naturalWidth, height: img.naturalHeight };
  });
  const changed = (image, before) => image && image.src && image.src !== before?.src &&
    ratioMatches(image.width, image.height, ratio);
  let problem = '未找到汽车之家' + label + '卡片';
  try {
    await row.waitFor({ timeout: left(12000) });
    problem = '汽车之家已有封面编辑器打开，请先完成或关闭';
    if (await iframe.count()) throw new Error(problem);

    problem = '打不开汽车之家' + label + '编辑器';
    if (await thumb.isVisible()) {
      await thumb.hover({ timeout: left(6000) });
      await row.locator('button[class*="LeftInUploadImage_upload_button"]').click({ timeout: left(6000) });
    } else {
      await row.locator('[class*="PureComps_plus"]').click({ timeout: left(6000) });
    }

    const frameElement = await iframe.elementHandle({ timeout: left(15000) });
    const editor = await frameElement.contentFrame().finally(() => frameElement.dispose());
    if (!editor) throw new Error(problem);
    await editor.waitForURL(url => url.hostname === coverFrameHostOf(platform), { timeout: left(15000) });

    const finish = editor.locator('button.btn-done').filter({ hasText: /^完成制作$/ });
    const editorThumb = editor.locator('img[alt="封面图"]:visible');
    const input = editor.locator('.el-upload:has(button.video-frame__upload) input[type="file"][accept="image/*"]');
    problem = '汽车之家封面编辑器未显示 ' + ratio + ' 预览，无法确认' + label + '入口';
    const ratioPattern = new RegExp('封面预览\\s*[（(]\\s*' + ratio + '\\s*[）)]');
    await editor.getByText(ratioPattern).waitFor({ timeout: left(12000) });
    await finish.waitFor({ timeout: left(12000) });
    const editorBefore = await imageState(editorThumb);
    problem = '无法将文件交给汽车之家' + label + '编辑器';
    await setFilesFromDataTransfer(input, coverPath, { timeout: left(15000) });
    result.ok = true;

    problem = '汽车之家' + label + '编辑器未载入新图片';
    if (!(await waitFor(async () => changed(await imageState(editorThumb), editorBefore), 18000))) {
      throw new Error(problem);
    }
    const before = await imageState(thumb);
    problem = '汽车之家' + label + '未完成制作';
    await finish.click({ timeout: left(6000) });
    await iframe.waitFor({ state: 'hidden', timeout: left(25000) });

    problem = '完成制作后，汽车之家' + label + '的缩略图未更新为 ' + ratio + ' 图片';
    if (!(await waitFor(async () => changed(await imageState(thumb), before), 25000))) {
      throw new Error(problem);
    }
    result.verified = true;
    result.detail = '已上传' + label + ' ' + path.basename(coverPath) + '，目标卡片缩略图已更新';
  } catch (e) {
    result.detail = problem;
    result.needConfirm = true;
    result.needConfirmReason = problem;
  }
  return result;
}

async function uploadCover(page, platform, coverPath, opts) {
  /* 封面流程会往页面元素上打 data-ah-cover-* / data-ah-video 锚点。
     这些属性残留下来就是一行 querySelectorAll 可查的工具指纹，所以无论
     成功还是中途 return，出口都必须清一遍。 */
  try {
    return await uploadCoverInner(page, platform, coverPath, opts);
  } finally {
    /* 必须吞错：页面已关闭 / context 崩掉时 clearMarks 会抛，
     * 抛出去会顶掉调用方本来要判的结论（封面失败原因变成一句无关的报错）。 */
    try {
      await require('./dom-marks').clearMarks(page);
    } catch (e) {
      // 清理失败不影响结论
    }
  }
}

async function uploadCoverInner(page, platform, coverPath, opts) {
  const o = opts || {};
  const budget = o.timeout || 60000;
  let deadline = Date.now() + budget;
  const left = () => Math.max(1500, deadline - Date.now());
  const result = { ok: false, detail: '', method: '', selector: '', verified: false, slotText: '', needConfirm: false, needConfirmReason: '', confirmCandidates: [] };

  if (!coverPath) {
    result.detail = '任务里没有封面文件';
    return result;
  }
  if (!fs.existsSync(coverPath)) {
    result.detail = '封面文件不存在：' + path.basename(coverPath);
    return result;
  }

  if (platform && platform.id === 'autohome') {
    return await uploadAutohomeCover(page, platform, coverPath, o);
  }

  /* 视频号：竖版视频是单入口 3:4、横版视频是「个人主页卡片 3:4 + 分享卡片 4:3」两张卡片，
     两种形态都只能走「编辑封面」弹窗（通用引擎在这里永远确认不到，见 uploadChannelsCover 注释）。
     放在文件检查之后：封面文件缺失的判定对所有平台一致。 */
  if (platform && platform.id === 'channels') {
    return await uploadChannelsCover(page, platform, coverPath, o);
  }
  /* 抖音：封面区是「横封面4:3 / 竖封面3:4」两张常驻卡片，通用引擎的页签/单选切槽对它无效
     （2026-11-17 实测，见 uploadDouyinCover 注释）。找不到卡片时回退通用引擎，
     图文发布等其它形态的封面入口不受影响。 */
  if (platform && platform.id === 'douyin') {
    const dy = await uploadDouyinCover(page, platform, coverPath, o);
    if (!dy.resumeGeneric) return dy;
  }

  // 切槽（见下方 ③2）之后要重取一次，所以这里不能是 const
  let before = await readState(page, platform);
  /* 这一趟有没有出现过封面遮罩层。决定"表单内直传"能不能算弱证据：
   * 从没开过弹窗 + 图片框可见 + 文件确实进去了 —— 说明平台就是"选完即生效"的直传形态
   * （百家号/视频号都有这种没有确认步骤的入口）。只要开过弹窗，就必须有确认或预览才算数。 */
  let sawOverlay = before.overlays > 0;
  /* 整个流程里只要**出现过**封面浮层，就不允许再用 weakDirect（"直传即生效"）判定成功。
   * 旧 bug 的现场就是：点了「上传封面」→ 浮层开着 → 传图 → 没点确定 → files>0 被当成生效。
   * 这里在每个阶段都记录一次，避免浮层在判定前又被 × 关掉而漏记。 */
  const noteOverlayState = async () => {
    const ov = await readOverlays(page, platform).catch(() => ({ open: 0, texts: [] }));
    if (ov.open) sawOverlay = true;
    return ov;
  };
  let droppedBy = '';
  // 平台可以自带更贴切的入口文案（platform.publish.coverTriggers），排在通用词前面
  const custom = platform && platform.publish && Array.isArray(platform.publish.coverTriggers)
    ? platform.publish.coverTriggers.filter(Boolean) : [];
  const triggerWords = custom.length ? custom.concat(TRIGGER_WORDS) : TRIGGER_WORDS;
  /* 跨域封面编辑器（汽车之家 t2 实测 2026-11-09）：
   * 主页面 hover 缩略图 →「替换」打开 iframe[name=mofangIframe]，真正的「替换图片」在 **iframe 内**，
   * 点它才会挂上 file input；传完图回主页面点「完成制作」，主页面 img[alt=cropped] 异步更新（2~4s，最晚 t+29s）。
   * clickTrigger 本身会遍历所有 frame，所以这两个词表直接复用同一个点击器。 */
  const frameTriggerWords = (platform && platform.publish && Array.isArray(platform.publish.coverFrameTriggers))
    ? platform.publish.coverFrameTriggers : [];
  const frameConfirmWords = (platform && platform.publish && Array.isArray(platform.publish.coverFrameConfirm))
    ? platform.publish.coverFrameConfirm : [];
  let frameConfirmed = '';
  let method = '直接命中';
  /* 「扫到了框」不等于「扫到了图片框」。
   * pageScan 已经把 accept 明确非图片的框硬性剔除，这里是第二道闸：
   * 只要命中框的 accept 明确不是图片，就绝不能报 ok —— 把 png 塞进字幕/压缩包框
   * 平台不会有任何反应，而"文件提交成功"会被记成「封面已上传」，
   * 用户看到的却是封面空白。这种假成功比明确失败难查得多。
   * accept 为空串视为未知（很多平台图片框不写 accept），按图片框处理。 */
  const looksImage = (s) => {
    const acc = String((s && s.pick && s.pick.info && s.pick.info.accept) || '');
    if (!acc) return true;
    return /image/.test(acc) || /\.(jpe?g|png|webp|bmp|gif)/.test(acc);
  };
  // "可用"= 找到了框，且祖先没有被 display:none 藏起来。
  // 隐藏框只能作为最后兜底：小红书那种"缩略图 hover 才出入口"的页面，
  // DOM 里躺着一个藏在未展开弹窗里的 image input，一旦把它当成命中，
  // 就会"文件塞进去了、界面什么也没变、确认按钮也点不到"，用户看到的就是封面没导进去。
  /* 例外（t15，汽车之家）：跨域封面编辑器 iframe 里的
   * `input.el-upload__input[name=file][accept="image/*"]` 天生 display:none，
   * 点「替换图片」由 filechooser 走真实上传（data/probe/dcd-autohome.md §2.4）。
   * 平台显式声明 coverHiddenInput 才允许隐藏框参与提交，其余平台保持原语义。 */
  const hiddenInputOk = !!(platform && platform.publish && platform.publish.coverHiddenInput);
  const usable = (s) => !!(s && s.pick && (hiddenInputOk || !(s.pick.info && s.pick.info.blocked)) && looksImage(s));


  /* ② 找入口。三种形态混在一起，而且**入口出现的时机不固定**
   *   （视频还在转码时封面区可能只有一个占位图，入口要晚几秒才渲染），
   *   所以整段做成有界重试，而不是"每招只试一次，试完就判失败"。
   *   a) 文案入口：抖音「更换封面」/ 视频号「更换封面」/ 头条「上传封面」/ 知乎「选择视频封面」
   *   b) hover 入口：小红书的「编辑封面」只在 hover 缩略图后才渲染（hover 前 0×0）
   *   c) 弹窗页签：头条/知乎点开后默认停在「封面截取 / 选择封面」，必须切「本地上传」
   */
  /* ③ 入口是"缩略图"的平台（快手）：封面框只在「封面截取」弹窗里渲染，
   *    所以先点缩略图把弹窗打开，再按 coverScope 扫描。
   *    不点这一下，扫到的只会是描述区那个 image/* 框 —— 塞进去页面毫无变化。 */
  /* ③0 t15（懂车号 qa 真机 job_78d0cb586e29 + scripts/probe-dcd-editor-click.js 对照）：
   * 懂车号的封面缩略图「点一下」打开的是**图片预览**弹层，不是「替换」菜单。预览层会和
   * 「封面截取/本地上传」弹层叠成两层（probe 日志 readDialogs open:2，texts[0] 是封面编辑层），
   * 之后每一轮「确定」实际都点在预览层上 —— 编辑层永远关不掉（imgLen 470803 不变）。
   * 正确入口是 hover 缩略图浮出的「替换」（手工路径 editors=[]/prompts=[] 才成功）。
   * coverTriggerFirst 平台先 hover + 点文案入口；点开了就**完全跳过** openSels。 */
  let openedBy = '';
  let triggerFirstOpened = '';
  const triggerFirst = !!(platform && platform.publish && platform.publish.coverTriggerFirst);
  if (triggerFirst) {
    const hovered = await hoverCoverArea(page, platform).catch(() => '');
    if (hovered) {
      dbg('trigger-first hover', hovered);
      await sleep(500);
    }
    const word = await clickTrigger(page, triggerWords).catch(() => null);
    if (word) {
      dbg('trigger-first click', word);
      await sleep(1200);
      /* t15（汽车之家 job_29094490dcc4）：还没有封面时页面上只有一个「+」空盒，
       * 没有「替换」文案 —— clickTrigger 的通用词表会退而点到「封面设置」这个纯标题，
       * 点了等于没点（iframe 不出现、也没有图片框）。所以必须复核"真的点开了"，
       * 点错了就把入口让回 openCoverPanel（配置的「+」/缩略图选择器）。 */
      const opened = await coverPanelOpened(page, platform).catch(() => false)
        || await coverFrameOpened(page, platform).catch(() => false);
      if (opened) {
        triggerFirstOpened = word;
        openedBy = word;
      } else {
        dbg('trigger-first click「' + word + '」没有打开封面编辑器，回退 openCoverPanel');
      }
    }
  }
  const openSels = coverOpenOf(platform);
  if (!triggerFirstOpened && openSels.length) {
    openedBy = await openCoverPanel(page, openSels, platform);
    if (openedBy) await sleep(900);
  }

  /* ③2 选槽（视频号 3:4 / 抖音「设置竖封面」这类多槽位平台）。
   * 必须在**扫描输入框之前**做：不选槽，图就会进页面默认激活的那个槽
   * （视频号默认是 4:3 横版），平台再按 4:3 框去裁我们那张 9:16 —— 用户看到的就是"乱裁切"。
   * 选槽失败是软失败：照常传图，只在 detail 里提示"可能被默认槽覆盖"，绝不判失败。
   *
   * 为什么抽成函数并且要调两次：页签有两种位置 —— 视频号的在页面上（打开封面区就能点），
   * 抖音/小红书的在**封面弹窗里**。第一次调用时弹窗还没开，pageClickSlot 必然找不到；
   * 只试一次的话就只会留一条告警，横版图照样被塞进默认的竖槽，
   * 所以"封面入口被点开之后"必须再试一次（见下面循环里的第二次调用）。 */
  let slotText = '';
  let slotNote = '';
  /* 拖拽型平台（汽车之家）没有可点的槽位/页签：切槽必然失败，但封面仍能拖进
   * 默认槽上传。这种软告警必须保留到 detail 里，不能像普通平台一样硬拦。 */
  let slotSoftWarn = '';
  let slotRetried = false;
  /* t13：横/竖版单选（一点号 div.radio-container）的结果，needConfirmReason 要透传它 */
  let slotRadio = null;
  const slotCfg = coverSlotOf(platform, o.slot);
  const slotLabel = o.slot === 'portrait' ? '竖版' : '横版';
  /**
   * @param {number} waitMs 槽位元素还没渲染出来时，最多再等多久（0 = 只找一次）
   *   为什么要有这个等待：页签往往比封面框晚渲染。第一次调用（封面区刚出现）时页签常常还不在，
   *   等到"封面框已经可用"这个时点页签可能刚好挂上来；只找一次的做法会在几毫秒的窗口里全部落空。
   */
  const trySelectSlot = async (waitMs) => {
    if (!slotCfg) return false;
    /* 百家号这类"两个槽 = 两个常驻 file 框"的平台：槽位由 pickIndex 直接决定，
     * 页面根本没有可点的横版/竖版页签（证据：data/probe/bjh-yidian.md，
     * `.form-item-line-content-cover` 下两个 `input[name=media][type=file]` 常驻）。
     * 这里直接跳过点击选槽，否则每单都会多一条"未能切到「横版」封面槽"的假告警。 */
    const directInputSlot = (Array.isArray(slotCfg.selectors) && slotCfg.selectors.some(
      (s) => typeof s === 'string' && /input\b[^,]*\[type\s*=\s*["']?file/i.test(s),
    )) || (Array.isArray(o.inputSelectors) && o.inputSelectors.some(s => /input\b[^,]*\[type\s*=\s*["']?file/i.test(s)));
    if (directInputSlot) {
      slotText = slotLabel;
      dbg('slot', o.slot, '直接按 input 选择器/pickIndex 填槽，跳过页签点击');
      return true;
    }
    /* t13（一点号 qa 真机 job_78d0cb586e29）：横/竖版在一点号弹窗里不是页签，
     * 而是 div.radio-container 的「横版封面 / 竖版封面」单选。它只改封面比例，
     * **不会改动 file input 的数量/序号**，所以下面的 sigBefore/sigAfter 切换判定对它完全无效，
     * 必须单独点、单独校验选中态（class/aria/input.checked/样式变化）。
     * 点中了但读不到选中态 → 不冒充切换成功，写进 slotNote 并继续原页签流程。 */
    const radio = await trySelectRadio(page, platform, o.slot, slotCfg).catch(() => null);
    if (radio) {
      slotRadio = Object.assign({ slot: o.slot || 'landscape' }, radio);
      if (radio.found && radio.selected) {
        slotText = radio.text || slotLabel;
        slotNote = '';
        before = await readState(page, platform);
        sawOverlay = sawOverlay || before.overlays > 0;
        dbg('slot', o.slot, 'radio selected', JSON.stringify(radio));
        return true;
      }
      if (radio.found && radio.clicked && !radio.selected) {
        slotNote = '⚠ 已点「' + (radio.text || slotLabel) + '」切' + slotLabel + '版，但读不到选中态（' +
          String(radio.reason || '未知').slice(0, 60) + '），封面仍可能被裁';
        dbg('slot', o.slot, 'radio not confirmed', JSON.stringify(radio));
      } else if (radio.found && !radio.clicked) {
        slotNote = '⚠ 「' + (radio.text || slotLabel) + '」单选点不中（' + String(radio.reason || '未知').slice(0, 60) + '），封面仍可能被裁';
        dbg('slot', o.slot, 'radio click failed', JSON.stringify(radio));
      }
    }
    /* 切槽前先记下"当前封面框长什么样"。点完必须复核：
     * 这次要修的 bug 恰恰是"以为切了、其实没切"，而 Playwright 的 click 只要点到了元素就不报错，
     * 点在一个包住上传区的容器上照样"成功"。不复核就会把猜测写进日志，比明确失败更难查。 */
    const sigBefore = await coverInputSig(page, platform);
    let hitSlot = await clickCoverSlot(page, slotCfg);
    if (!hitSlot && Number(waitMs) > 0) {
      // 有界轮询：每 250ms 再找一次，直到 waitMs 用完或页面整体超时
      const until = Date.now() + Number(waitMs);
      while (!hitSlot && Date.now() < until && Date.now() < deadline) {
        await sleep(250);
        hitSlot = await clickCoverSlot(page, slotCfg);
      }
    }
    if (!hitSlot) {
      slotNote = '⚠ 未能切到「' + slotLabel + '」封面槽（可能被平台默认槽覆盖，封面仍可能被裁）';
      dbg('slot', o.slot, '未找到可点的槽位');
      return false;
    }
    /* 切页签会触发重渲染。固定等一个时长会两头出错：等短了把"慢渲染"误判成"没变化"，
     * 等长了白白拖慢每一单。所以改成轮询：一变就继续，超过 3s 没变才判"已点未切换"。 */
    const sigAfter = await (async () => {
      if (!sigBefore) {
        // 切之前根本没有封面框：等它渲染出来再取（没有"变化"可比）
        await sleep(700);
        return coverInputSig(page, platform);
      }
      const until = Date.now() + SLOT_SIG_WAIT_MS;
      let cur = await coverInputSig(page, platform);
      while (Date.now() < until) {
        const moved = cur && (cur.frame !== sigBefore.frame || cur.total !== sigBefore.total ||
          cur.idx !== sigBefore.idx);
        if (moved) return cur;
        await sleep(SLOT_SIG_POLL_MS);
        cur = await coverInputSig(page, platform);
      }
      return cur;
    })();
    /* before 必须重新取：切槽会换掉页面上那张预览图，拿切槽前的 blob 计数去比，
     * 到 waitApplied 那一步就会把"换槽带来的预览变化"误判成"我们的封面传上去了"。 */
    before = await readState(page, platform);
    sawOverlay = sawOverlay || before.overlays > 0;
    const label = hitSlot.text || hitSlot.sel || slotLabel;
    /* 只有"切之前能扫到、切之后能扫到、文件框总数没变、而且最优候选换成了另一个输入框"
     * 才算**观察到切换**。其余情况一律降级成告警：
     *   - 还是同一个输入框 → 点在容器/说明文字上，仍在默认槽；
     *   - 文件框总数变了 → DOM 结构动了（新增/销毁了框），此时序号漂移会让"同一个框"看起来变了，
     *     没法判断到底切没切；
     *   - 切之前或切之后扫不到 → 更无从判断。
     * 宁可多一条告警，也不把猜测写成成功 —— 假成功比明确失败难查得多。 */
    // Some editors reuse the same file input for both tabs. Their explicit
    // selected state is evidence even when the input identity stays the same.
    let selected = false;
    for (const frame of await frames(page)) {
      selected = await frame.locator('[' + MARK_SLOT + '="1"]').first().evaluate(el => {
        const target = el.closest('[role="tab"],[role="radio"],label') || el;
        return target.getAttribute('aria-selected') === 'true' ||
          target.getAttribute('aria-checked') === 'true' ||
          target.matches('.active,.selected,.is-active,.is-checked') ||
          !!target.querySelector('input:checked');
      }).catch(() => false);
      if (selected) break;
    }
    const switched = selected || !!(sigBefore && sigAfter &&
      sigBefore.frame === sigAfter.frame &&
      sigBefore.total === sigAfter.total &&
      sigBefore.idx !== sigAfter.idx);
    if (switched) {
      slotText = label;
      slotNote = '';
    } else if (sigBefore && sigAfter && sigBefore.total === sigAfter.total) {
      slotText = '';
      slotNote = '⚠ 已点「' + label + '」但封面框没有变化，可能仍在平台默认槽（封面仍可能被裁）';
    } else {
      slotText = '';
      slotNote = '⚠ 已点「' + label + '」，但无法确认封面框是否切换（切槽前 ' +
        (sigBefore ? sigBefore.total + ' 个' : '没扫到') + '文件框、切槽后 ' +
        (sigAfter ? sigAfter.total + ' 个' : '没扫到') + '），封面仍可能被裁';
    }
    /* 方向校验（一点号「请选择横版封面」/ 视频号 3:4 槽都会踩）：
     * 点页签成功 ≠ 图放对了槽。竖图塞进横版槽时平台照样收文件，只是在服务端硬裁成一条，
     * 用户看到的是"封面传上去了但被裁烂"。这里按图片像素比例给出明确告警，不阻断上传。 */
    const orientWarn = slotOrientationWarning(coverPath, slotCfg, slotLabel);
    if (orientWarn) slotNote = slotNote ? slotNote + '；' + orientWarn : orientWarn;
    dbg('slot', o.slot, JSON.stringify(hitSlot), '->', JSON.stringify({ slotText, slotNote }));
    return switched;
  };
  await trySelectSlot();

  /* ③3 跨域封面编辑器（汽车之家）：iframe 是懒加载的，点开「+」后先是一个白色 spinner。
   * 实测（data/probe/shots/autohome-cover-2026-11-10T07-34-46-05c-after-click.png）：
   * iframe 已挂到页面、但里面 0 个 input；如果这时就去扫描，只会得到"没有封面框"，
   * 然后掉进拖拽兜底（拖拽能成是碰巧容器支持 drop，不是我们要的入口）。
   * 这里等它把内容渲染出来，再在 iframe 内点「横版封面」/「替换图片」。
   * 失败是软失败：继续走原有 scan/拖拽逻辑，绝不因为 iframe 慢就判整单失败。 */
  let frameReady = false;
  if (frameTriggerWords.length && coverFrameOf(platform).length) {
    frameReady = await waitCoverFrameReady(page, platform, 15000).catch(() => false);
    dbg('cover frame ready', frameReady);
    if (frameReady) {
      if (slotCfg && !slotText) {
        await trySelectSlot(SLOT_APPEAR_WAIT_MS).catch(() => false);
      }
      const frHit = await clickTrigger(page, frameTriggerWords).catch(() => '');
      if (frHit) {
        dbg('cover frame trigger', frHit);
        method = 'iframe 内点「' + frHit + '」后上传';
        await sleep(1200);
      }
    }
  }

  /* 双比例同步（B 站）：必须在**塞图之前**打开。
   * 弹窗里是「首页推荐封面 4:3」+「个人空间封面 16:9」两个位，开关默认关闭，
   * 只塞一张图时 4:3 位换成我们的图、16:9 位还是平台默认蓝底 —— 用户看到的是"封面只配了一半"。
   * 这个开关的语义是"改动时同步另一个比例"，所以要让"塞图"这次改动发生在它打开之后。 */
  let syncBoth = null;
  if (platform && platform.publish && platform.publish.coverSyncBoth) {
    syncBoth = await toggleSyncBoth(page, platform).catch(() => ({ applied: false, detail: '同步开关检查异常' }));
  }

  let scan = await scanUntil(page, Math.min(6000, left()), platform);
  if (openedBy && triggerFirstOpened) method = 'hover 封面图后点「' + triggerFirstOpened + '」再上传';
  else if (openedBy) method = '点封面缩略图后';

  /* 第二次选槽（A 处）：封面框现在就已经可用 → 说明封面区渲染好了，但循环条件 `!usable(scan)`
   * 一开始就不成立，**循环体一次都不会执行**（真实站点很常见：封面区直接画出默认槽的 input，
   * 页签要稍晚一点才挂上来）。这时若不在这里补一次，重试永远轮不到，横版图照样被塞进默认竖槽。
   * 给 3s 有界等待，是因为"页签比封面框晚渲染"是常态，只找一次会在几毫秒的窗口里全部落空。 */
  if (slotCfg && !slotText && !slotRetried && usable(scan)) {
    slotRetried = true;
    if (await trySelectSlot(SLOT_APPEAR_WAIT_MS)) {
      const s0 = await scanUntil(page, Math.min(8000, left()), platform);
      if (s0.pick) scan = s0;
    }
  }

  for (let round = 0; !usable(scan) && round < 4 && Date.now() < deadline; round += 1) {
    // b) 先 hover：入口可能藏在缩略图浮层里
    const hovered = await hoverCoverArea(page, platform);
    if (hovered) {
      const s1 = await scanUntil(page, Math.min(2500, left()), platform);
      if (s1.pick) scan = s1;
    }
    // a) 再点文案入口（triggerFirst 平台已经在上面点开过「替换」，这里不重复点：
    //    重复点会再开一层预览/弹窗，正是 t15 要消掉的"两层叠一起"）
    if (!usable(scan) && !triggerFirstOpened) {
      const clicked = await clickTrigger(page, triggerWords);
      if (clicked) {
        const s2 = await scanUntil(page, Math.min(8000, left()), platform);
        if (s2.pick) {
          scan = s2;
          method = (openedBy ? '点封面缩略图 → 点' : hovered ? 'hover 封面图后点' : '点') + '「' + clicked + '」再上传';
        }
      }
    }
    // c) 弹窗里的「本地上传」页签
    if (!usable(scan)) {
      const tab = await clickCoverTab(page);
      if (tab) {
        const s3 = await scanUntil(page, Math.min(8000, left()), platform);
        if (s3.pick) {
          scan = s3;
          method = (method === '直接命中' ? '' : method + ' → ') + '切「' + tab + '」页签后上传';
        }
      }
    }
    // c2) 跨域编辑器里的入口（汽车之家：「替换图片」在 iframe 内，点它才挂 file input）
    if (!usable(scan) && frameTriggerWords.length) {
      const fr = await clickTrigger(page, frameTriggerWords).catch(() => '');
      if (fr) {
        const s3b = await scanUntil(page, Math.min(8000, left()), platform);
        if (s3b.pick) {
          scan = s3b;
          method = (method === '直接命中' ? '' : method + ' → ') + '跨域编辑器内点「' + fr + '」后上传';
        }
      }
    }
    // 都不行：滚一下（懒加载）再等一轮，给视频转码留时间
    if (!usable(scan)) {
      await scrollForCover(page);
      const s4 = await scanUntil(page, Math.min(3000, left()), platform);
      if (s4.pick) scan = s4;
      else await sleep(Math.min(1500, Math.max(0, deadline - Date.now())));
    }
    /* 第二次选槽（B 处）：抖音/小红书的封面页签在**弹窗里**，第一次调用时弹窗还没开，必然点空。
     * 现在 scan 已经能用 → 说明封面入口被点开了 → 再试一次。
     * 守卫：第一次没成功（slotText 为空）+ 整个流程只重试一次，避免每轮都多花时间。 */
    if (slotCfg && !slotText && !slotRetried && usable(scan)) {
      slotRetried = true;
      const switched = await trySelectSlot(0);
      if (switched) {
        const s5 = await scanUntil(page, Math.min(8000, left()), platform);
        if (s5.pick) scan = s5;
      }
    }
  }

  if (slotCfg && !slotText) {
    /* 汽车之家（qa job_556cff94a570）：封面区是单入口 + 拖拽上传，页面上没有
     * 横/竖版可点槽位，trySelectSlot 必然失败。旧逻辑在这里直接 needConfirm
     * 返回，压根没走到拖拽 —— 用户看到的就是"封面区全空"。
     * 拖拽型平台改为软失败继续上传（平台按默认槽接图），并保留告警；
     * 其它平台保持硬拦：百家号双卡/抖音双槽选错槽会把图传进另一张卡。 */
    const dropMode = !!(platform && platform.publish && platform.publish.coverDrop);
    if (!dropMode) {
      result.needConfirm = true;
      result.needConfirmReason = slotNote || '无法核验目标封面槽位';
      result.detail = result.needConfirmReason;
      return result;
    }
    /* slotNote 已经会原样进 detail，这里只补"为什么继续"的尾注，避免同一句告警出现两遍。 */
    slotSoftWarn = (slotNote ? '' : '⚠ 无法核验目标封面槽位')
      + '（平台为拖拽或跨域编辑器上传，按默认封面槽继续）';
  }
  await noteOverlayState();
  dbg('scan', JSON.stringify({ pick: !!scan.pick, info: scan.pick && scan.pick.info, note: scan.note, method }));
  let submitted = false;
  /* 提交方式有两条：① File/DataTransfer 文件框事件；② DOM 拖拽（汽车之家）。
   * 汽车之家证据（t2 探测 creator.autohome.com.cn/web/publish/video）：官方上传 SDK 不把
   * input[type=file] 放进 DOM，视频和封面都只能拖进上传区，所以扫不到框不等于"入口没开"。
   * 平台用 publish.coverDrop 声明**封面区**的拖拽目标；没有这份声明就绝不乱拖 ——
   * 拖到视频区会把 png 塞进视频上传，后果比封面没传更糟。 */
  /* 显式封面输入框（与 impl-platform 约定 2026-11-09，百家号专用）：
   * 百家号的两个 input[name=media] 一直并存且 display:none，"点开入口再扫候选"永远只会命中
   * 第 0 个（横版 16:9），第二张竖图会被塞回横版槽 —— 表现就是"传了两张，只有一个槽有图"。
   * 调用方按槽传 opts.inputSelectors 时，直接对指定框 setInputFiles，跳过选槽点击与打分。
   * 显式框允许不可见（平台本来就用 display:none 的 input 收文件），但必须过 accept 校验，
   * 绝不把图片塞进视频框。 */
  /* 没有显式 inputSelectors 时，回退到平台在 coverSlots.<slot>.selectors 里声明的输入框
   * （impl-platform t5 的百家号配置就是这样写的：landscape/portrait 共用
   *  `.form-item-line-content-cover input[name="media"][type=file]`，靠 pickIndex 分槽）。
   * 只接受长得像 file 输入框的选择器：channels 等平台的 coverSlots.selectors 是**页签**
   * 选择器（[class*="vertical-cover"]），拿它 setInputFiles 会直接失败。
   * 证据：data/probe/bjh-yidian.md「两个 input[name=media] 常驻 display:none，点缩略图弹的
   * cheetah-popover 里没有 file 框，必须直接写第 N 个 input」。 */
  const slotInputSels = (slotCfg && Array.isArray(slotCfg.selectors) ? slotCfg.selectors : [])
    .filter((s) => typeof s === 'string' && /input\b[^,]*\[type\s*=\s*["']?file/i.test(s));
  const explicitSels = Array.isArray(o.inputSelectors) && o.inputSelectors.length
    ? o.inputSelectors.filter(Boolean)
    : slotInputSels;
  /* pickIndex（impl-platform t5 约定 2026-11-09）：百家号两个槽共用同一条选择器
   * `input[name="media"][type=file]`，landscape 取第 0 个、portrait 取第 1 个。
   * 必须按 nth(pickIndex) 取：如果两个槽都填第 0 个，竖版会把横版覆盖掉（用户看到"只剩一张"）。
   * 匹配数不足时**宁可报不存在，也不退回第 0 个** —— 退回就等于静默填错槽。 */
  const pickIndex = Number.isInteger(o.pickIndex) ? Math.max(0, o.pickIndex)
    : (slotCfg && Number.isInteger(slotCfg.pickIndex) ? Math.max(0, slotCfg.pickIndex) : 0);
  if (explicitSels.length) {
    for (const sel of explicitSels) {
      for (const frame of await frames(page)) {
        try {
          const all = frame.locator(sel);
          const total = await all.count();
          if (total <= pickIndex) continue;
          const loc = all.nth(pickIndex);
          const acc = (await loc.getAttribute('accept').catch(() => '')) || '';
          if (acc && !/image/i.test(acc) && !/\.(jpe?g|png|webp|bmp|gif)/i.test(acc)) continue;
          await setFilesFromDataTransfer(loc, coverPath, { timeout: Math.min(30000, left()) });
          submitted = true;
          method = '指定封面输入框「' + String(sel).slice(0, 50) + '」' + (pickIndex ? ' 第 ' + (pickIndex + 1) + ' 个' : '');
          result.selector = 'selector: ' + sel + (pickIndex ? ' >> nth=' + pickIndex : '');
          break;
        } catch (e) { /* 试下一个 */ }
      }
      if (submitted) break;
    }
    if (!submitted) {
      result.detail = '平台声明的封面输入框不存在或不可用：' + explicitSels.join(' / ').slice(0, 160) +
        (pickIndex ? '（需要第 ' + (pickIndex + 1) + ' 个匹配项）' : '');
      return result;
    }
  }
  const dropSels = coverDropOf(platform);
  /* coverDropMode（与 impl-platform 约定 2026-11-09）：汽车之家的封面和视频同源，
   * 都是 SDK 拖拽入口，file input 可能压根没挂进 DOM。声明了这个模式时**优先拖拽**，
   * 拖不进去再退回 file 框（避免 SDK 版本差异时直接判死）。 */
  const dropPreferred = !!(platform && platform.publish && platform.publish.coverDropMode);
  if (!submitted && dropSels.length && (dropPreferred || !scan.pick)) {
    const dropped = await dropFileOnPage(page, dropSels, coverPath)
      .catch((e) => ({ ok: false, detail: '拖拽派发异常：' + String(e.message || e).slice(0, 120) }));
    dbg('drop cover', JSON.stringify(dropped));
    if (dropped.ok) {
      droppedBy = dropped.target || '平台声明的拖拽区';
      submitted = true;
      method = '拖拽到「' + droppedBy + '」';
      result.selector = droppedBy;
    } else if (!scan.pick) {
      result.detail = scan.note + '；' + dropped.detail + '（该平台只能拖拽上传，请人工核对封面）';
      return result;
    } else {
      method += '（拖拽未成功，改用文件框）';
    }
  }
  if (!submitted && !scan.pick) {
    result.detail = scan.note + '；已尝试点封面入口、hover 封面图、切「本地上传」页签与滚动页面，仍未出现图片输入框（未使用视频框顶替）';
    return result;
  }
  if (!submitted && !looksImage(scan)) {
    /* 命中的是"非图片"文件框（字幕 / 压缩包 / 附件）：不许提交，更不许报成功。
     * 这条路径的存在本身就是"页面上的封面入口还没被点开"，而不是"封面传完了"。 */
    result.detail = '页面里的 file 框都不是图片框（封面入口需要先点开弹窗）：accept=' +
      String(scan.pick.info.accept || '未标注').slice(0, 60);
    return result;
  }
  if (!submitted) {
    if (!usable(scan)) {
      method += '（封面框仍被隐藏，按隐藏框提交）';
    }
    const submit = async (pick) => {
      const frame = (await frames(page))[pick.frameIndex];
      if (!frame) throw new Error('封面输入框所在页面已关闭');
      await setFilesFromDataTransfer(frame.locator('[' + MARK_PICK + '="1"]').first(), coverPath,
        { timeout: Math.min(30000, left()) });
    };
    // ④ 提交；SPA 常在点击入口后整块重渲染，元素可能失效一次，允许重扫后重试一次
    for (let attempt = 0; attempt < 2 && !submitted; attempt += 1) {
      try {
        await submit(scan.pick);
        submitted = true;
      } catch (e) {
        if (attempt === 1) {
          result.detail = '封面提交失败：' + String(e.message || e).split('\n')[0].slice(0, 140);
          return result;
        }
        await sleep(800);
        const again = await scanUntil(page, Math.min(6000, left()), platform);
        if (!again.pick) {
          result.detail = '封面输入框在提交时消失（页面重渲染）：' + String(e.message || e).split('\n')[0].slice(0, 100);
          return result;
        }
        scan = again;
      }
    }
    result.selector = scan.pick.info.accept ? 'accept=' + scan.pick.info.accept : 'input[type=file]';
  }
  if (!submitted) {
    result.detail = '封面提交未完成（页面没有接受文件），请人工核对';
    return result;
  }
  result.ok = true;
  result.method = method;
  /* 直传平台（百家号）的裁剪浮层是 setInputFiles 之后才渲染的，紧接着读会读不到；
   * 等 350ms 再记一次"是否出现过封面浮层"，否则"传完图、浮层开着、确认没点"
   * 会被 weakDirect（直传即生效）洗白成成功。 */
  await sleep(350);
  await noteOverlayState();

  // 前面弹窗还没渲染完时找不到开关，塞图后再试一次（此时弹窗一定在）
  if (syncBoth && !syncBoth.applied) {
    syncBoth = await toggleSyncBoth(page, platform).catch(() => syncBoth);
  }

  let applied = await waitApplied(page, before, Math.min(8000, left()), platform);

  /* ⑤ 弹窗型封面：必须把「确定」点掉，否则弹窗会一直挡着标题正文。
   * 这里有三个坑（2026-11-04 搜狐号实测）：
   *   a) 确认按钮是 <p class="button positive-button">确定</p>，不是 button/div；
   *   b) 它常被挤到视口下方（y=704 > 视口 684），必须先 scrollIntoView 再点；
   *   c) 同一段文字在 DOM 里最多有 3 份同名副本，其中 2 份是 0×0 的模板残留，
   *      只能用"渲染尺寸 > 0"来筛，不能取第一个。
   * 另外「确定」是在图片上传完成、预览出现之后才渲染的，所以给 6s 的轮询窗口，
   * 而不是上传后立刻点一次（点空了就再也不点，就是用户看到的"没点确认"）。
   *
   * 还有多段式的（头条）：本地上传 → 「下一步」→ 封面编辑（裁剪）→ 「完成裁剪」→ 「确定」。
   * 一次点不到底，所以改成"点一次 → 看弹窗还在不在 → 再点一次"，最多 4 轮；
   * 禁用的「确定」（裁剪没完成时是灰的）在 pageMarkConfirm 里已被跳过。 */
  // 提交成功后如果余额快用完，给确认阶段单独补 12s（否则会出现"传上去了但没点确认"）
  if (deadline - Date.now() < 12000) deadline = Date.now() + 12000;
  let confirmed = null;
  let confirmMiss = null;
  const confirmTexts = [];
  /* 懂车帝的「完成后无法继续编辑，是否确定完成？」提示层必须当场点掉：
   * 否则下一轮会在提示层后面再点一次「确定」，每轮叠一层（qa 现场叠了 7 层、卡 777s）。
   * 同时给确认阶段一个 75s 硬上限，失败要能尽快落到 need_confirm。 */
  const confirmUntil = Math.min(deadline, Date.now() + 75000);
  let promptStack = 0;
  for (let round = 0; round < 4 && Date.now() < confirmUntil; round += 1) {
    /* 先清上一轮遗留的二次提示层：每轮只点最上层「确定」，并核对层数真的减少。
     * 层数不降就停手 —— 继续点「完成制作」只会再叠一层（qa 现场叠到 10 层、卡 777s）。 */
    let pr = await readPrompts(page).catch(() => ({ count: 0 }));
    let guard = 0;
    while (pr.count > 0 && guard < 4) {
      const beforeCount = pr.count;
      await clickSecondaryConfirm(page, { platform, timeoutMs: 2500, promptOnly: true }).catch(() => null);
      await sleep(500);
      pr = await readPrompts(page).catch(() => ({ count: beforeCount }));
      if (pr.count >= beforeCount) break;
      guard += 1;
    }
    promptStack = pr.count;
    if (promptStack > 0) {
      // 提示层没关掉：再点主确认只会叠新层，按未确认收尾
      confirmMiss = { none: true, promptStack: promptStack };
      break;
    }
    // 确认按钮按自己的预算等，不跟着"找入口"用剩多少就等多少 ——
    // 头条这套流程（点上传封面 → 切本地上传 → 传图 → 完成裁剪 → 确定）本身就要 40s+，
    // 入口阶段啃掉大半预算后，确认只剩 1.5s 就会"上传成功但没点确认"。
    const hit = await confirmWithSecondLayer(page, { platform, timeoutMs: round === 0 ? Math.max(6000, Math.min(10000, confirmUntil - Date.now())) : 4000 });
    dbg('confirm round', round, '->', JSON.stringify(hit), 'dialogs', JSON.stringify(await readDialogs(page)));
    if (!hit) { confirmMiss = { none: true, candidates: [] }; break; }
    if (hit.none) { confirmMiss = hit; break; }
    confirmTexts.push(hit.text);
    confirmed = Object.assign({}, hit, { text: confirmTexts.join('→') });
    await sleep(700);
    const still = await readDialogs(page);
    if (!still.open) break;
  }
  /* ⑤1.5) 「封面图编辑」二次浮层（t13，一点号 qa 真机 job_78d0cb586e29）。
   * 一点号的确认链是两段：上传 →「确定」（关掉「本地上传」弹窗、打开文字/贴纸编辑器）
   * →「确认」（编辑器底部，点完封面才真正写回表单）。旧逻辑只点第一段，
   * 编辑层就留在屏幕上挡住标题/正文，qa 看到的是"封面编辑态一直开着"。
   *
   * 这里最多点 3 次、每次最多等 25s（编辑器里裁剪图上传/预览很慢，12s 不够），
   * 直到编辑层关闭或封面预览新增。点击器只点最顶层按钮（elementFromPoint 校验），
   * 不做 JS el.click() 兜底 —— 旧 bug 就是 JS 兜底点到了被盖住的底层「确定」。
   * 点不中时把编辑层文案与候选按钮留给 needConfirmReason。 */
  let editConfirm = null;
  let editCandidates = [];
  let editLeft = null;
  /* t13：编辑层在、但「确认」点不中 —— 后续 6s/12s 等待不可能换来结果，
   * 直接缩短等待，让失败在 30s 内可判定（qa 现场不能靠"等满 25s"才发现卡住）。 */
  let editBlocked = false;
  for (let round = 0; round < 3 && Date.now() < deadline; round += 1) {
    editLeft = await readEditLayer(page).catch(() => ({ open: false, text: '' }));
    if (!editLeft.open) break;
    const hit = await clickEditConfirm(page).catch(() => null);
    if (!hit || !hit.clicked) {
      editCandidates = (hit && hit.candidates) || [];
      editBlocked = true;
      dbg('edit layer confirm NOT clicked', JSON.stringify(hit));
      break;
    }
    editConfirm = hit;
    confirmTexts.push(hit.text);
    confirmed = Object.assign({}, confirmed || {}, { text: confirmTexts.join('→') });
    dbg('edit layer confirm clicked', JSON.stringify(hit));
    const until = Date.now() + Math.min(25000, Math.max(0, deadline - Date.now()));
    let done = false;
    while (Date.now() < until) {
      await sleep(700);
      /* 编辑层「确定」点完，懂车帝还会弹一层「完成后无法继续编辑，是否确定完成？」，
       * 不点它编辑层永远不关（qa 手动复证 2026-11-10）。只认 promptOnly，避免又点到编辑层 footer。 */
      const pr = await readPrompts(page).catch(() => null);
      if (pr && pr.count > 0) {
        await clickSecondaryConfirm(page, { platform, timeoutMs: 1200, promptOnly: true }).catch(() => null);
      }
      const st = await readEditLayer(page).catch(() => ({ open: true, text: '' }));
      if (!st.open) { done = true; break; }
      const now = await readState(page, platform).catch(() => null);
      if (now && now.previewCount > before.previewCount) { done = true; break; }
    }
    if (done) break;
  }

  /* 跨域封面编辑器（汽车之家 t2 实测 2026-11-09）：iframe 内传完图后必须在**主页面**点「完成制作」；
   * 主页面 img[alt="cropped"] 的 src 异步更新（2~4s，最晚实测 t+29s），所以点完不能立刻判失败，
   * 给 15s 轮询预览变化（waitApplied 只认"预览增量/平台成功文案"）。 */
  if (frameConfirmWords.length && !applied.applied) {
    /* 等 iframe 里的图片上传完成再点「完成制作」（dcd11 探测：选图后先发
     * POST /openapi/files/upload_img，完成制作过早会把旧图写回面板）。 */
    await sleep(2500);
    frameConfirmed = await clickTrigger(page, frameConfirmWords).catch(() => '');
    if (!frameConfirmed) {
      await sleep(2500);
      frameConfirmed = await clickTrigger(page, frameConfirmWords).catch(() => '');
    }
    if (frameConfirmed) {
      dbg('frame confirm clicked', frameConfirmed);
      /* 「完成制作」点完，主页面 img[alt="cropped"] 的 src 才会异步换新图（实测 2–4s，最晚 t+29s）。
       * 只认这一个证据：平台 toast「上传成功」在拖拽上传阶段就会弹，拿它判成功会把
       * "iframe 还开着、完成制作没点"报成已生效（qa job_6cb1f6151090 的假阳性）。 */
      const until = Date.now() + Math.min(25000, left());
      while (Date.now() < until) {
        const now = await readState(page, platform).catch(() => null);
        if (now && now.croppedSrc && now.croppedSrc !== before.croppedSrc) {
          applied = {
            applied: true,
            selected: true,
            previewGrew: now.previewCount > before.previewCount,
            overlayOpen: now.overlays > 0,
            how: '「完成制作」后主页面封面图已更新',
          };
          break;
        }
        await sleep(600);
      }
      if (!applied.applied) applied = await waitApplied(page, before, Math.min(8000, left()), platform);
    }
  }
  /* t13：编辑层在、但「确认」点不中时，后面这两个等待不可能等出结果，
   * 压缩到 1.5s / 6s，让失败用例在 30s 内可判定（成功路径参数不变）。 */
  if (!applied.applied) applied = await waitApplied(page, before, Math.min(editBlocked ? 1500 : 6000, left()), platform);
  await noteOverlayState();

  /* ⑤2) 整页裁剪视图（微博「编辑封面」）：它不是弹窗，必须单独点「完成」，
   * 否则页面永远停在裁剪视图里，后面的标题/正文/发布按钮全都点不到。 */
  const crop = await clickCropConfirm(page, platform).catch(() => ({ clicked: false, open: false }));
  if (crop.clicked) {
    confirmed = Object.assign({}, confirmed || {}, { text: ((confirmed && confirmed.text) ? confirmed.text + '→' : '') + crop.text });
    dbg('crop confirm', JSON.stringify(crop));
  }

  // 确认点完后弹窗还要等一会儿才真正关掉：头条的「封面编辑」在点完「确定」后
  // 会转圈显示「上传中」，裁剪图上传完才消失。这里最多再等 12s，
  // 而不是刚点完就断言"弹窗没关、确认没生效"。
  // 一点号那种不在 DIALOG_SEL 里的弹层同样适用：readOverlays 才是它的"关没关"判据，
  // 只看 readDialogs 会得到 open:0 的假关闭（旧版本据此把没点确定的封面报成"已确认生效"）。
  for (let i = 0; i < (editBlocked ? 10 : 20); i += 1) {
    const now = await readDialogs(page);
    /* 只把"封面相关"的弹层当成还没关：真实一点号在封面缩略图上常驻一条
     * 「编辑 更换」悬停工具条（class 里带 dialog/popup，会被 DIALOG_SEL 命中，
     * 2026-11-09 冒烟截图 data/probe/shots/impl-cover-yidian-cover-landscape-*.png），
     * 它永远不消失；旧逻辑会因此空等 12s 并把成功判成 needConfirm。
     * 这里与下面的 closed 判定保持同一口径。 */
    const coverish = (now.texts || []).filter((t) => /封面|素材库|上传图片|裁剪|确定/.test(t));
    if (!coverish.length) {
      const ov = await readOverlays(page, platform).catch(() => ({ open: 0, texts: [] }));
      if (!ov.open) {
        // t13：编辑层没被 DIALOG_SEL/overlay 命中时，靠文本特征单独判它关没关
        const ed = await readEditLayer(page).catch(() => ({ open: false }));
        if (!ed.open) break;
      }
    }
    await sleep(600);
  }

  /* ⑤2.5) 确认词一个都没点中、弹层又关不掉 → 兜底点「×」。
   * t3 core-audit F08：一点号「确定」被禁用或改成图标时，弹层会一直挡住标题/正文，
   * 后面的填写全部失败（用户看到的"卡死在封面选择"）。点 × 丢弃本次选择，但能解锁页面；
   * 所以这里只允许"更好地失败"，结果必须是 verified=false + 明确的人工提示。 */
  let closedByCross = null;
  {
    const pre = await readOverlays(page, platform).catch(() => ({ open: 0, texts: [] }));
    const preDialogs = await readDialogs(page);
    if ((pre.open || preDialogs.open) && !applied.applied) {
      closedByCross = await clickOverlayClose(page, platform).catch(() => null);
      if (closedByCross) {
        dbg('close overlay by cross', JSON.stringify(closedByCross));
        await sleep(600);
      }
    }
  }

  /* ⑤3) 生效判定（用户口径：没生效绝不报成功）。
   * 三个独立证据，任一成立才算 verified：
   *   strong   —— 封面遮罩已关闭 +（封面预览比上传前新增 / 平台出现"封面设置成功"类文案）
   *   confirm  —— 点中了确认词 + 遮罩已关闭（头条/一点号这类上传后销毁重建 input 的平台）
   *   weakDirect —— 全程没开过弹窗 + 图片框可见 + 文件确实进了框
   *                （百家号「选择封面」卡这种"选完即生效"的直传形态）
   * 关键：input.files > 0 本身**永远**不算生效。一点号卡死的现场就是"文件进了框、
   * 「本地上传」弹窗还开着、确定没点"，旧 waitApplied 却据 files>0 报了成功。
   * weakDirect 只在从未出现过遮罩时成立，所以不会把上面那种情况洗白。 */
  /* ⑤3 pre) 最终判定前再等 2s 稳定复核（t13）。
   * 编辑层关闭 / 封面写回表单 / 缩略图刷新都是异步的：刚点完「确认」立刻取样，
   * 会读到"层已关、预览还没刷新"或"预览有了、层还在退场"的中间态，qa 看到的
   * "封面明明已经生效却报 need_confirm"就是这么来的。 */
  await sleep(2000);
  const dialogs = await readDialogs(page);
  const overlays = await readOverlays(page, platform).catch(() => ({ open: 0, texts: [] }));
  const editLayer = await readEditLayer(page).catch(() => ({ open: false, text: '' }));
  /* t13 假阴性根因：一点号封面缩略图上常驻一条「编辑 更换」悬停工具条，
   * 它的 class 会命中 DIALOG_SEL，但跟封面弹窗无关、永远不消失。
   * 旧口径 `!dialogs.open` 会因此把成功判成 needConfirm（detail 一半写没关、一半写已生效）。
   * 现在只认"封面相关"的 dialog + 编辑层 + 真实遮罩。 */
  const coverDialog = (dialogs.texts || [])
    .concat(overlays.texts || [])
    .concat(editLayer.open ? [editLayer.text] : [])
    .filter((t) => !isHoverToolbarText(t))
    .filter((t) => /封面|素材库|上传图片|裁剪|编辑/.test(t));
  const closed = !overlays.open && !editLayer.open && coverDialog.length === 0;
  /* 稳定复核的"迟到证据"：waitApplied 的超时窗口过去后，只要编辑层已关、没有封面遮罩，
   * 且预览确实比上传前多（readState 的 previewCount 增量），就补认"已生效"。
   * 这不会洗白"没点确定"的现场：没点确认时编辑层/遮罩通常还开着，或预览根本没增量。 */
  if (!applied.applied && !overlays.open && !editLayer.open) {
    const nowState = await readState(page, platform).catch(() => null);
    if (nowState && before.previewCount !== undefined && nowState.previewCount > before.previewCount) {
      applied = { applied: true, previewGrew: true, overlayOpen: false, how: '稳定复核 2s：编辑层已关闭且封面预览已出现' };
      dbg('stable recheck -> applied', JSON.stringify(nowState));
    }
  }
  const strong = !!applied.applied;
  const confirmOk = !!confirmed && closed;
  const cropDone = !!(crop.clicked && !crop.open);
  /* 汽车之家/懂车帝这类"外层弹层关了 ≠ 封面换了"的平台（impl-platform t5 提醒 2026-11-09）：
   * 已经点过「完成制作/确定」，但 15s 内封面预览没有任何变化 → 不能凭"确认点到了"报 verified，
   * 只能给 needConfirm（qa 复测时看到的是"点了确定但缩略图还是旧的"）。 */
  const frameStale = !!frameConfirmed && !applied.applied;
  const syncVerified = !(platform && platform.publish && platform.publish.coverSyncBoth) || !!(syncBoth && syncBoth.applied);
  result.verified = (strong || confirmOk || cropDone) && !frameStale && syncVerified;
  /* needConfirm 只表达"需要人工点确认"，不表达"没抓到生效证据"：
   * publish.js 把它当硬闸门（缺它 = 阻止自动发布），所以成功路径一律 false。
   * 置 true 的三种现场：a) 全程开过封面弹层/编辑层，但一个确认词都没点中；
   * b) 封面弹层/编辑层现在还没关；c) 已点「完成制作」但预览没更新。 */
  const confirmMissed = !confirmed && (sawOverlay || overlays.open > 0 || editLayer.open);
  result.needConfirm = confirmMissed || !closed || frameStale || !result.verified;
  /* needConfirm 的"为什么"要能一路透传到 publish.js / qa：
   * 哪一层没关、点了哪个确认、候选按钮有哪些 —— 参数化返回，别只写进 detail 文本。 */
  if (result.needConfirm) {
    const why = [];
    if (editLayer.open) why.push('「封面图编辑」浮层仍开着（' + String(editLayer.text || '未识别标题').slice(0, 30).replace(/\s+/g, ' ') + '）');
    else if (!closed) {
      const left = (overlays.texts || []).concat(dialogs.texts || []).filter((t) => !isHoverToolbarText(t))[0];
      why.push('封面弹层未关闭' + (left ? '（' + String(left).slice(0, 24).replace(/\s+/g, ' ') + '）' : ''));
    }
    if (editLayer.open && !editConfirm) {
      /* 上一层「确定」点到了、编辑层却关不掉：reason 必须点名编辑层，而不是笼统说"确认没点到" */
      why.push('确认按钮未点中（「封面图编辑」编辑层里没有可点的「确认」' +
        (editCandidates.length ? '，候选：' + editCandidates.slice(0, 6).map((t) => String(t)).join(' / ') : '') + '）');
    }
    if (confirmMissed) {
      const cand = (editCandidates.length ? editCandidates : (confirmMiss && confirmMiss.candidates)) || [];
      why.push('确认按钮未点中' + (confirmed ? '（已点「' + confirmed.text + '」，但浮层仍未关）' : '') +
        (cand.length ? '（候选：' + cand.slice(0, 6).map((t) => String(t)).join(' / ') + '）' : '（浮层里没有可点的确认词）'));
    }
    if (slotRadio && slotRadio.found && slotRadio.clicked && !slotRadio.selected) {
      why.push('已点「' + (slotRadio.text || slotRadio.slot) + '」切' + (slotRadio.slot === 'portrait' ? '竖版' : '横版') +
        '但读不到选中态（' + String(slotRadio.reason || '未知').slice(0, 60) + '）');
    } else if (slotRadio && slotRadio.found && !slotRadio.clicked) {
      why.push('横/竖版单选点不中（' + String(slotRadio.reason || '未知').slice(0, 60) + '）');
    }
    if (frameStale) why.push('已点「' + frameConfirmed + '」并等待 25s，封面预览仍未变化');
    if (!result.verified && !frameStale) why.push('封面仍无生效证据');
    result.needConfirmReason = why.join('；');
    result.confirmCandidates = editCandidates.length
      ? editCandidates.slice(0, 8)
      : ((confirmMiss && confirmMiss.candidates) || (confirmed ? [confirmed.text] : []));
  } else {
    result.needConfirmReason = '';
    result.confirmCandidates = [];
  }

  /* ⑤3.5) 失败收尾：needConfirm 且封面浮层还开着 → 点「×」，再点「取消/关闭」，把页面解锁。
   * t13 要求 d：只允许"更好地失败"。这里绝不回改 verified/needConfirm，
   * 成功后仅在 detail 里说明"浮层已关，本次未生效，需人工重新选择并确认"。
   * 顺序：× 最不容易误伤（一点号编辑层底部只有「取消/关闭」，没有 × 时再点文字按钮）。 */
  let cleanupNote = '';
  if (result.needConfirm && (overlays.open > 0 || editLayer.open || coverDialog.length > 0)) {
    let closedBy = null;
    const cross = await clickOverlayClose(page, platform).catch(() => null);
    if (cross) closedBy = { how: '×', text: cross.text };
    if (!closedBy) {
      const cancel = await clickCancelClose(page).catch(() => null);
      if (cancel && cancel.clicked) closedBy = { how: '取消/关闭', text: cancel.text };
    }
    if (closedBy) {
      await sleep(500);
      const after = await readEditLayer(page).catch(() => ({ open: false }));
      cleanupNote = '⚠ 已点「' + closedBy.text + '」关闭封面' + (closedBy.how === '×' ? '弹层' : '/编辑浮层') +
        '以解锁页面（' + (after.open ? '编辑层仍未关，请人工关闭' : '本次封面未生效') + '，需人工重新选择并确认）';
      dbg('failure cleanup', JSON.stringify(closedBy));
    }
  }

  /* ⑤4) 百家号双封面卡（横版 + 竖版各一张「选择封面」卡）。
   * 证据：t1 探测的百家号视频发布页是「设置封面」区并排两张卡，页面里有两个
   * accept="image/*" name=media 的 file 框（impl-platform t5 消息 i3/i4）。
   * 一次调用只能填一张卡，所以调用方可以通过 opts.covers 一次给两张图：
   * 主槽传完后在这里补传另一个槽；没给另一张就明确说明"另一槽留空"。
   * 注意：补传是二次进入本函数（covers:null，不会无限递归），失败只降级成提示，
   * 主槽的结论仍然有效。 */
  const dualNotes = [];
  const slotsCfg = (platform && platform.publish && platform.publish.coverSlots) || null;
  if (o.covers && slotsCfg) {
    const primary = o.slot === 'portrait' ? 'portrait' : 'landscape';
    const other = primary === 'portrait' ? 'landscape' : 'portrait';
    const label = other === 'portrait' ? '竖版' : '横版';
    const otherPath = o.covers[other];
    if (otherPath && slotsCfg[other] && fs.existsSync(otherPath)) {
      const sub = await uploadCoverInner(page, platform, otherPath, {
        name: path.basename(otherPath),
        slot: other,
        log: o.log,
        timeout: Math.min(45000, Math.max(4000, deadline - Date.now())),
        covers: null,
      }).catch((e) => ({ ok: false, detail: '补传异常：' + String(e.message || e).slice(0, 100) }));
      dualNotes.push(sub.ok
        ? '已补传「' + label + '」封面 ' + path.basename(otherPath) + (sub.verified ? '' : '（⚠ 未捕获到生效证据）')
        : '⚠ 「' + label + '」封面未上传：' + String(sub.detail || '').slice(0, 120));
    } else {
      dualNotes.push('⚠ 只提供了一张封面图，仅上传到「' + (primary === 'portrait' ? '竖版' : '横版') + '」槽，另一槽留空');
    }
  } else if (!explicitSels.length && platform && platform.id === 'baijiahao' && slotsCfg && (slotsCfg.landscape || slotsCfg.portrait)) {
    /* 百家号没有「先把图放进临时槽再确认」的弹窗：两张卡就是两个独立上传点，
     * 只给一张图时另一张卡必然空着。旧版本对此完全沉默，用户以为两张都传了。
     * 注意：调用方用 opts.inputSelectors 逐槽调用时不上这条提示（另一槽由它自己负责）。 */
    const primary = o.slot === 'portrait' ? 'portrait' : 'landscape';
    dualNotes.push('⚠ 百家号有两张封面卡（横版/竖版），本次只上传到「' + (primary === 'portrait' ? '竖版' : '横版') + '」卡，另一张需人工补');
  }

  const name = (o.name || path.basename(coverPath));
  const parts = ['已上传封面 ' + name, '方式：' + method];
  /* 措辞只声明"我们看到了什么"：点到了元素 + 观察到封面框换成了另一个，
   * 不等于平台真的切了槽，所以不写成「已切到」。 */
  if (slotText) {
    /* 单选切换（一点号）不会改 file input，别照抄"观察到封面框切换"的说法；
     * 页签切换（视频号等）保留原措辞—— scripts/test-cover-upload.js 用例[10] 按它断言。 */
    parts.push(slotRadio && slotRadio.found && slotRadio.selected
      ? '已点「' + slotText + '」封面槽单选并确认选中'
      : '已点「' + slotText + '」并观察到封面框切换');
  }
  if (slotNote) parts.push(slotNote);
  if (slotSoftWarn) parts.push(slotSoftWarn);
  if (confirmed) parts.push('已点「' + confirmed.text + '」应用' + (confirmed.belowFold ? '（按钮在视口下方，已滚动后点击）' : ''));
  if (editConfirm) parts.push('已点「' + editConfirm.text + '」完成封面编辑层确认');
  if (frameConfirmed) parts.push('已点「' + frameConfirmed + '」完成制作' + (frameStale ? '（封面预览 15s 内未更新）' : ''));
  if (strong) parts.push('已确认生效（' + applied.how + '）');
  else if (confirmOk) {
    parts.push('已确认生效（已点「' + String(confirmed.text || '').slice(0, 20) + '」且封面弹窗已关闭）' +
      (applied.previewGrew ? '' : '；⚠ 未捕获到封面缩略图，请人工核对'));
  } else if (submitted && !sawOverlay) {
    /* 直传形态：没有弹窗、没有确认按钮、也读不到缩略图（很多平台把预览画在 canvas 里），
     * 只能确认"文件确实进了可见的图片框"。这句必须保留「输入框已收到文件」措辞——
     * scripts/test-cover-upload.js 的两槽直传用例[10]按这个子串断言。 */
    parts.push('封面已提交到表单封面输入框（输入框已收到文件）；未捕获到缩略图，请人工核对');
  } else if (cropDone) {
    parts.push('已确认生效（封面裁剪视图已退出）');
  } else {
    parts.push('未生效，需人工：' + (frameStale
      ? '已点「' + frameConfirmed + '」但封面预览未更新，请到页面确认'
      : (editLayer.open
        ? '「封面图编辑」浮层仍未关闭，请人工点「确认」'
        : (!closed
          ? '封面弹窗仍未关闭（' + String(coverDialog[0] || '未识别标题').slice(0, 30) + '…），请人工点确认'
          : '未捕获到封面预览，也未点中「确定」'))));
  }
  if (!closed && result.verified) parts.push('⚠ 封面弹窗仍未关闭（' + String(coverDialog[0] || '').slice(0, 30) + '…），请人工点确认');
  if (cleanupNote) parts.push(cleanupNote);
  if (closedByCross && !result.verified) {
    parts.push('⚠ 弹层里点不到可用的「确定」，已点「' + closedByCross.text +
      '」关闭弹层以免挡住标题/正文；本次封面未生效，需人工重新选择并确认');
  }
  if (crop.open) parts.push('⚠ 封面裁剪视图仍未退出（可能挡住了标题/正文），请人工点「完成」');
  // 双比例同步是软失败：点不到不影响"封面主图已上传"这个结论，但必须让人知道要人工看一眼
  if (syncBoth && syncBoth.applied) parts.push(syncBoth.detail);
  else if (syncBoth) parts.push('⚠ ' + syncBoth.detail);
  for (const note of dualNotes) parts.push(note);
  if (result.needConfirm) parts.push('⚠ needConfirm：' + result.needConfirmReason);
  result.detail = parts.join(' · ');
  result.slotText = slotText;
  return result;
}

/** 给视频输入框打标记，封面扫描时跳过它（杜绝"封面塞进视频框"） */
async function markVideoInput(locator) {
  try {
    await locator.evaluate((el, m) => el.setAttribute(m, '1'), MARK_VIDEO);
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { uploadCover, waitForReady, markVideoInput, TRIGGER_WORDS, MARK_VIDEO };
