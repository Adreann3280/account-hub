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
 */

const fs = require('fs');
const path = require('path');

const MARK_PICK = 'data-ah-cover-pick';
const MARK_TRIGGER = 'data-ah-cover-trigger';
const MARK_CONFIRM = 'data-ah-cover-confirm';
// 视频框由 publish.js 打标记，这里必须跳过，绝不复用
const MARK_VIDEO = 'data-ah-video';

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
    // 纯视频框（或 video+image 混用但没写 image 的）一律不要
    if (hasVideo && !hasImage) continue;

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

  if (!cands.length) return { found: false, total: inputs.length, reason: 'video-only' };
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  const info = {
    score: best.score, accept: best.accept, ctx: best.ctx.slice(0, 80),
    total: inputs.length, blocked: best.blocked,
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
 * @param {{timeout?:number, log?:Function}} [opts]
 * @returns {Promise<{ok:boolean, detail:string, method:string, selector:string, verified:boolean}>}
 */
async function uploadCover(page, platform, coverPath, opts) {
  const o = opts || {};
  const budget = o.timeout || 60000;
  let deadline = Date.now() + budget;
  const left = () => Math.max(1500, deadline - Date.now());
  const result = { ok: false, detail: '', method: '', selector: '', verified: false };

  if (!coverPath) {
    result.detail = '任务里没有封面文件';
    return result;
  }
  if (!fs.existsSync(coverPath)) {
    result.detail = '封面文件不存在：' + path.basename(coverPath);
    return result;
  }

  const before = await readState(page);
  // 平台可以自带更贴切的入口文案（platform.publish.coverTriggers），排在通用词前面
  const custom = platform && platform.publish && Array.isArray(platform.publish.coverTriggers)
    ? platform.publish.coverTriggers.filter(Boolean) : [];
  const triggerWords = custom.length ? custom.concat(TRIGGER_WORDS) : TRIGGER_WORDS;
  let method = '直接命中';
  // "可用"= 找到了框，且祖先没有被 display:none 藏起来。
  // 隐藏框只能作为最后兜底：小红书那种"缩略图 hover 才出入口"的页面，
  // DOM 里躺着一个藏在未展开弹窗里的 image input，一旦把它当成命中，
  // 就会"文件塞进去了、界面什么也没变、确认按钮也点不到"，用户看到的就是封面没导进去。
  const usable = (s) => !!(s && s.pick && !(s.pick.info && s.pick.info.blocked));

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

  let scan = await scanUntil(page, Math.min(6000, left()), platform);
  if (openedBy) method = '点封面缩略图后';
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
  }

  dbg('scan', JSON.stringify({ pick: !!scan.pick, info: scan.pick && scan.pick.info, note: scan.note, method }));
  if (!scan.pick) {
    result.detail = scan.note + '；已尝试点封面入口、hover 封面图、切「本地上传」页签与滚动页面，仍未出现图片输入框（未使用视频框顶替）';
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
  if (confirmed) parts.push('已点「' + confirmed.text + '」应用' + (confirmed.belowFold ? '（按钮在视口下方，已滚动后点击）' : ''));
  if (applied.applied) parts.push('已确认生效（' + applied.how + '）');
  else if (result.verified) parts.push('已确认生效（弹窗已关闭，封面已写入表单）');
  else parts.push('已提交，未捕获到封面预览（请人工确认）');
  if (!dialogClosed) parts.push('⚠ 封面弹窗仍未关闭（' + String(coverDialog[0]).slice(0, 30) + '…），请人工点确认');
  if (crop.open) parts.push('⚠ 封面裁剪视图仍未退出（可能挡住了标题/正文），请人工点「完成」');
  if (crop.clicked && !crop.open) result.verified = true;
  result.detail = parts.join(' · ');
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
