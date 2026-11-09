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
 *   ④ 提交文件后校验：输入框是否真的收下文件 / 是否出现新预览图。
 *   ⑤ 若弹出了封面弹窗，补点「确定 / 完成 / 保存」，否则弹窗会挡住后面的标题正文。
 *   ⑥ 平台有多个封面槽位（视频号 3:4 / 4:3、抖音竖封面 / 横封面）时，先点到对应的槽再传图 —
 *      否则图会被塞进默认激活的那个槽，平台按它的比例重新框一遍，用户看到的就是"乱裁切"。
 */

const fs = require('fs');
const path = require('path');

const MARK_PICK = 'data-ah-cover-pick';
const MARK_TRIGGER = 'data-ah-cover-trigger';
const MARK_CONFIRM = 'data-ah-cover-confirm';
const MARK_SLOT = 'data-ah-cover-slot';
// 视频框由 publish.js 打标记，这里必须跳过，绝不复用
const MARK_VIDEO = 'data-ah-video';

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
  for (const el of inputs) {
    if (el.getAttribute(videoMark) === '1') continue;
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
    if (blocked) score -= 6;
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

function pageMarkConfirm(args) {
  const mark = args.mark;
  const words = args.words;
  const dialogSel = args.dialogSel;
  for (const el of Array.prototype.slice.call(document.querySelectorAll('[' + mark + ']'))) {
    el.removeAttribute(mark);
  }
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const hitWord = (t) => {
    if (!t || t.length > 8) return '';
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i];
      if (t === w) return w;
      if ((w === '确定' || w === '确认' || w === '完成') && t.indexOf(w) === 0) return w;
    }
    return '';
  };

  // 先按"排除整页包裹层"严格筛（搜狐号的外层遮罩是全屏的，真正内容在里面的 .el-dialog 上）；
  // 一个都没筛到再放宽 —— 头条的封面弹窗本身就是 1574×900，比视口还大，
  // 严格筛会把它整个丢掉，结果就是"图传上去了但「完成裁剪」「确定」一次都没点"。
  const pickDialogs = function (allowBig) {
    return Array.prototype.slice.call(document.querySelectorAll(dialogSel)).filter(function (d) {
      const r = d.getBoundingClientRect();
      if (!(r.width > 80 && r.height > 80)) return false;
      if (!allowBig && r.width > vw * 0.98 && r.height > vh * 0.9) return false;
      const cs = getComputedStyle(d);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity || 1) > 0.1;
    });
  };
  const collect = function (allowBig) {
  const dialogs = pickDialogs(allowBig);
  const hits = [];
  const seen = [];
  for (const d of dialogs) {
    // 关键：不按标签名筛。搜狐号的「确定」是 <p>，抖音是 div，B 站是 button。
    const nodes = Array.prototype.slice.call(d.querySelectorAll('*'));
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
      hits.push({
        el: el, text: t, word: word,
        area: r.width * r.height,
        // 弹窗比视口高时，「确定」会被挤到视口下方（搜狐号实测 y=704 > 684）
        belowFold: r.top > vh,
        wordRank: words.indexOf(word),
      });
    }
  }
  return hits;
  };
  let hits = collect(false);
  if (!hits.length) hits = collect(true);
  if (!hits.length) return null;
  // 先按按钮语义（确定 > 确认 > 完成 > 保存…），再按面积（正按钮比文字链大）
  hits.sort(function (a, b) {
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
  };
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

function pageState(args) {
  const pick = document.querySelector('[' + args.pickMark + ']');
  const files = pick && pick.files ? pick.files.length : 0;
  const blobs = document.querySelectorAll('img[src^="blob:"],img[src^="data:image"]').length;
  const dialogs = document.querySelectorAll('[role="dialog"],[class*="modal"],[class*="Modal"]').length;
  return { files: files, blobs: blobs, dialogs: dialogs, marked: !!pick };
}

/* ---------------- 主流程 ---------------- */

async function frames(page) {
  try { return page.frames(); } catch (e) { return []; }
}

async function scanOnce(page, platform) {
  const scope = coverScopeOf(platform);
  const list = await frames(page);
  let best = null;
  let note = '';
  for (let i = 0; i < list.length; i++) {
    let info = null;
    try {
      info = await list[i].evaluate(pageScan, {
        pickMark: MARK_PICK, videoMark: MARK_VIDEO, threshold: SCORE_THRESHOLD, dialogSel: DIALOG_SEL,
        scope: scope.length ? scope : null,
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
  return { ratio: typeof cfg.ratio === 'string' ? cfg.ratio : '', selectors: selectors, picks: picks };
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

/**
 * 找到"点开封面弹窗"的元素，但不点。
 *
 * 快手（2026-11-05 实测）：封面区只有一块缩略图 + 「智能推荐封面」，点标题「封面设置」毫无反应，
 * 必须点缩略图才会弹出「封面截取」的 ant-modal。弹窗里才有「上传封面」页签与真正的图片输入框。
 */
async function findCoverOpener(page, sels) {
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

async function openCoverPanel(page, sels) {
  const target = await findCoverOpener(page, sels);
  if (!target) return '';
  try {
    await target.loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    await target.loc.click({ timeout: 6000 });
    return target.sel;
  } catch (e) {
    // 缩略图上可能盖着浮层（PK 封面开关之类），兜底 force
    try {
      await target.loc.click({ timeout: 4000, force: true });
      return target.sel;
    } catch (e2) {
      return '';
    }
  }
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
 * @returns {Promise<{text:string, belowFold:boolean, dialog:string, candidates:number}|null>}
 */
async function clickConfirm(page, opts) {
  const o = opts || {};
  const deadline = Date.now() + (o.timeoutMs || 0);
  for (;;) {
    const list = await frames(page);
    for (const frame of list) {
      let hit = null;
      try {
        hit = await frame.evaluate(pageMarkConfirm, {
          mark: MARK_CONFIRM, words: CONFIRM_WORDS, dialogSel: DIALOG_SEL,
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
    if (Date.now() >= deadline) return null;
    await sleep(600);
  }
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


async function readState(page) {
  const list = await frames(page);
  let blobs = 0;
  let files = 0;
  for (const frame of list) {
    try {
      const s = await frame.evaluate(pageState, { pickMark: MARK_PICK });
      blobs += s.blobs;
      files += s.files;
    } catch (e) { /* 忽略 */ }
  }
  return { blobs: blobs, files: files };
}

/** 提交后等"确实收下了"：输入框留存文件 或 页面新增了 blob/data 预览图 */
async function waitApplied(page, before, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    const now = await readState(page);
    if (now.files > 0) return { applied: true, how: '输入框已收到文件' };
    if (now.blobs > before.blobs) return { applied: true, how: '页面出现封面预览' };
    if (Date.now() - t0 >= timeoutMs) return { applied: false, how: now };
    await sleep(600);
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
 * @param {{timeout?:number, log?:Function, name?:string, slot?:'portrait'|'landscape'}} [opts]
 *   opts.slot：这次要走哪个封面槽位。给了且平台配了 publish.coverSlots 时，
 *   会先点开对应槽位/页签再传图（否则图会进页面默认激活的那个槽，被平台按它的比例裁）。
 * @returns {Promise<{ok:boolean, detail:string, method:string, selector:string, verified:boolean, slotText:string}>}
 */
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
  const result = { ok: false, detail: '', method: '', selector: '', verified: false, slotText: '' };

  if (!coverPath) {
    result.detail = '任务里没有封面文件';
    return result;
  }
  if (!fs.existsSync(coverPath)) {
    result.detail = '封面文件不存在：' + path.basename(coverPath);
    return result;
  }

  // 切槽（见下方 ③2）之后要重取一次，所以这里不能是 const
  let before = await readState(page);
  // 平台可以自带更贴切的入口文案（platform.publish.coverTriggers），排在通用词前面
  const custom = platform && platform.publish && Array.isArray(platform.publish.coverTriggers)
    ? platform.publish.coverTriggers.filter(Boolean) : [];
  const triggerWords = custom.length ? custom.concat(TRIGGER_WORDS) : TRIGGER_WORDS;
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
  const usable = (s) => !!(s && s.pick && !(s.pick.info && s.pick.info.blocked) && looksImage(s));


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
  const openSels = coverOpenOf(platform);
  let openedBy = '';
  if (openSels.length) {
    openedBy = await openCoverPanel(page, openSels);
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
  let slotRetried = false;
  const slotCfg = coverSlotOf(platform, o.slot);
  const slotLabel = o.slot === 'portrait' ? '竖版' : '横版';
  /**
   * @param {number} waitMs 槽位元素还没渲染出来时，最多再等多久（0 = 只找一次）
   *   为什么要有这个等待：页签往往比封面框晚渲染。第一次调用（封面区刚出现）时页签常常还不在，
   *   等到"封面框已经可用"这个时点页签可能刚好挂上来；只找一次的做法会在几毫秒的窗口里全部落空。
   */
  const trySelectSlot = async (waitMs) => {
    if (!slotCfg) return false;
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
    before = await readState(page);
    const label = hitSlot.text || hitSlot.sel || slotLabel;
    /* 只有"切之前能扫到、切之后能扫到、文件框总数没变、而且最优候选换成了另一个输入框"
     * 才算**观察到切换**。其余情况一律降级成告警：
     *   - 还是同一个输入框 → 点在容器/说明文字上，仍在默认槽；
     *   - 文件框总数变了 → DOM 结构动了（新增/销毁了框），此时序号漂移会让"同一个框"看起来变了，
     *     没法判断到底切没切；
     *   - 切之前或切之后扫不到 → 更无从判断。
     * 宁可多一条告警，也不把猜测写成成功 —— 假成功比明确失败难查得多。 */
    const switched = !!(sigBefore && sigAfter &&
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
    dbg('slot', o.slot, JSON.stringify(hitSlot), '->', JSON.stringify({ slotText, slotNote }));
    return switched;
  };
  await trySelectSlot();

  /* 双比例同步（B 站）：必须在**塞图之前**打开。
   * 弹窗里是「首页推荐封面 4:3」+「个人空间封面 16:9」两个位，开关默认关闭，
   * 只塞一张图时 4:3 位换成我们的图、16:9 位还是平台默认蓝底 —— 用户看到的是"封面只配了一半"。
   * 这个开关的语义是"改动时同步另一个比例"，所以要让"塞图"这次改动发生在它打开之后。 */
  let syncBoth = null;
  if (platform && platform.publish && platform.publish.coverSyncBoth) {
    syncBoth = await toggleSyncBoth(page, platform).catch(() => ({ applied: false, detail: '同步开关检查异常' }));
  }

  let scan = await scanUntil(page, Math.min(6000, left()), platform);
  if (openedBy) method = '点封面缩略图后';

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
    // a) 再点文案入口
    if (!usable(scan)) {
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

  dbg('scan', JSON.stringify({ pick: !!scan.pick, info: scan.pick && scan.pick.info, note: scan.note, method }));
  if (!scan.pick) {
    result.detail = scan.note + '；已尝试点封面入口、hover 封面图、切「本地上传」页签与滚动页面，仍未出现图片输入框（未使用视频框顶替）';
    return result;
  }
  /* 命中的是"非图片"文件框（字幕 / 压缩包 / 附件）：不许提交，更不许报成功。
   * 这条路径的存在本身就是"页面上的封面入口还没被点开"，而不是"封面传完了"。 */
  if (!looksImage(scan)) {
    result.detail = '页面里的 file 框都不是图片框（封面入口需要先点开弹窗）：accept=' +
      String(scan.pick.info.accept || '未标注').slice(0, 60);
    return result;
  }
  if (!usable(scan)) {
    method += '（封面框仍被隐藏，按隐藏框提交）';
  }

  const submit = async (pick) => {
    const frame = (await frames(page))[pick.frameIndex];
    if (!frame) throw new Error('封面输入框所在页面已关闭');
    await frame.locator('[' + MARK_PICK + '="1"]').first()
      .setInputFiles(coverPath, { timeout: Math.min(30000, left()) });
  };

  // ④ 提交；SPA 常在点击入口后整块重渲染，元素可能失效一次，允许重扫后重试一次
  let submitted = false;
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

  result.ok = true;
  result.method = method;
  result.selector = scan.pick.info.accept ? 'accept=' + scan.pick.info.accept : 'input[type=file]';

  // 前面弹窗还没渲染完时找不到开关，塞图后再试一次（此时弹窗一定在）
  if (syncBoth && !syncBoth.applied) {
    syncBoth = await toggleSyncBoth(page, platform).catch(() => syncBoth);
  }

  let applied = await waitApplied(page, before, Math.min(8000, left()));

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
  const confirmTexts = [];
  for (let round = 0; round < 4 && Date.now() < deadline; round += 1) {
    // 确认按钮按自己的预算等，不跟着"找入口"用剩多少就等多少 ——
    // 头条这套流程（点上传封面 → 切本地上传 → 传图 → 完成裁剪 → 确定）本身就要 40s+，
    // 入口阶段啃掉大半预算后，确认只剩 1.5s 就会"上传成功但没点确认"。
    const hit = await clickConfirm(page, { timeoutMs: round === 0 ? Math.max(6000, Math.min(10000, deadline - Date.now())) : 4000 });
    dbg('confirm round', round, '->', JSON.stringify(hit), 'dialogs', JSON.stringify(await readDialogs(page)));
    if (!hit) break;
    confirmTexts.push(hit.text);
    confirmed = Object.assign({}, hit, { text: confirmTexts.join('→') });
    await sleep(700);
    const still = await readDialogs(page);
    if (!still.open) break;
  }
  if (!applied.applied) applied = await waitApplied(page, before, Math.min(6000, left()));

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
  for (let i = 0; i < 20; i += 1) {
    const now = await readDialogs(page);
    if (!now.open) break;
    await sleep(600);
  }

  // 封面弹窗若还开着，说明确认没生效（这正是"少点一次确认"的现场），必须报出来
  const dialogs = await readDialogs(page);
  const coverDialog = (dialogs.texts || []).filter((t) => /封面|素材库|上传图片/.test(t));
  const dialogClosed = coverDialog.length === 0;

  // "确认点到了 + 弹窗关掉了"同样算生效：头条这类平台上传后会把 input 销毁重建，
  // 输入框里读不到文件、也没有 blob 预览，但封面其实已经写进表单了。
  result.verified = dialogClosed && (!!applied.applied || !!confirmed);
  const name = (o.name || path.basename(coverPath));
  const parts = ['已上传封面 ' + name, '方式：' + method];
  /* 措辞只声明"我们看到了什么"：点到了元素 + 观察到封面框换成了另一个，
   * 不等于平台真的切了槽，所以不写成「已切到」。 */
  if (slotText) parts.push('已点「' + slotText + '」并观察到封面框切换');
  if (slotNote) parts.push(slotNote);
  if (confirmed) parts.push('已点「' + confirmed.text + '」应用' + (confirmed.belowFold ? '（按钮在视口下方，已滚动后点击）' : ''));
  if (applied.applied) parts.push('已确认生效（' + applied.how + '）');
  else if (result.verified) parts.push('已确认生效（弹窗已关闭，封面已写入表单）');
  else parts.push('已提交，未捕获到封面预览（请人工确认）');
  if (!dialogClosed) parts.push('⚠ 封面弹窗仍未关闭（' + String(coverDialog[0]).slice(0, 30) + '…），请人工点确认');
  if (crop.open) parts.push('⚠ 封面裁剪视图仍未退出（可能挡住了标题/正文），请人工点「完成」');
  // 双比例同步是软失败：点不到不影响"封面主图已上传"这个结论，但必须让人知道要人工看一眼
  if (syncBoth && syncBoth.applied) parts.push(syncBoth.detail);
  else if (syncBoth) parts.push('⚠ ' + syncBoth.detail);
  if (crop.clicked && !crop.open) result.verified = true;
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
