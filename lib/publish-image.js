'use strict';
/**
 * 图文一键分发执行引擎
 *
 * 与 lib/publish.js（视频分发）刻意同构：同样的三种模式、同样的步骤留痕、同样的截图兜底、
 * 同样的"单账号异常不中断整批"。区别只在载体：
 *   - 内容取 job.content.images（数组，每项 {name, sizeMB, path}），通过 File/DataTransfer 批量交付
 *   - 适配走 lib/adapt.js 的 adaptImageText（多图片张数/单张体积校验）
 *   - 平台规则取 platform.publish.imageText
 *
 * 三种模式（PARSE_MODE）：
 *   preview  只打开图文发布页并探测表单（图片框/标题框/正文框/发布按钮），不上传不提交
 *   fill     一次上传全部图片 + 填标题正文，停在发布按钮前，等人工确认
 *   submit   真点发布按钮。注意：imageText.verified 目前全部为 false，
 *            选择器是按各平台 UI 习惯写的候选，**首次跑务必先 preview/fill 校准**
 *
 * 设计约束：
 *   1. 不同平台并行、同一平台严格逐个（见 lib/platform-sync.js 的派发节律；
 *      默认并发 3 条平台道，AH_PUBLISH_PARALLEL=false 可退回严格串行）
 *   2. 单账号异常只判自己失败，绝不影响整批
 *   3. 每步 store.updateJobItem 实时落盘，前端能直接显示"卡在哪一步"
 *   4. 无论成败都留一张现场截图，便于事后判断选择器是否失效
 *   5. 不硬等图片处理完成：多图上传/压缩可能几十秒到几分钟，只确认"已提交"
 */
const fs = require('fs');
const path = require('path');
const store = require('./store');
const browser = require('./browser');
/* 拟人输入层（lib/rpa.js）。两点说明：
 *   1. 变量名必须叫 rpaLib 而不是 rpa —— fillField 的第 3 个形参就叫 rpa（platform.rpa）。
 *   2. 延迟 require：scripts/test-distribute-continuation.js 用 vm + 白名单 require 装载
 *      这个文件，顶层多挂一个依赖会让那个 fixture 直接抛 "Unexpected dependency: ./rpa"。 */
let rpaLib = null;
const getRpaLib = () => {
  if (!rpaLib) rpaLib = require('./rpa');
  return rpaLib;
};
/* 分步断点模块（lib/publish-stages.js）：同样延迟 require，理由同上 ——
 * vm + 白名单 require 时，fixture 顶层多挂一个依赖就会抛 "Unexpected dependency"。 */
let stagesLib = null;
const getStages = () => {
  if (!stagesLib) stagesLib = require('./publish-stages');
  return stagesLib;
};
const { getPlatform } = require('./platforms');
const { enterPublishPage } = require('./publish-entry');
const { fillDeclaration } = require('./declaration');
/* 任务终止（lib/job-cancel.js）：用户在「一键分发」点刷新时把手上这批分发停下来。
 * 延迟 require，理由同上；缺失时按"没有人要求终止"处理，行为与改动前一致。 */
let jobCancelLib;
const getJobCancel = () => {
  if (jobCancelLib === undefined) {
    try { jobCancelLib = require('./job-cancel'); } catch (e) { jobCancelLib = null; }
  }
  return jobCancelLib;
};
/** 这个任务是不是已经被用户终止（刷新）—— 条件收敛都在这里，调用处只问一次 */
function cancelledByUser(jobId) {
  const lib = getJobCancel();
  return !!(lib && lib.isCancelled(jobId, store));
}
const {
  shortText, parseTopics, formatTopics, blockedReason, pickSelector, clickElement, snapshot, shotPath, setFilesFromDataTransfer,
  probeForm, createRetainedPages, closePageQuietly, readBodyText,
  summarizeJobItems, updateItemOrWarn, claimItem, releaseItem, itemStillDispatchable, fillDetail,
} = require('./publish-common');

const PARSE_MODE = {
  PREVIEW: 'preview',
  FILL: 'fill',
  SUBMIT: 'submit',
};
const MODES = new Set(Object.keys(PARSE_MODE).map((k) => PARSE_MODE[k]));

/* 提交后判成功的文案表已统一到 lib/publish.js 的 SUCCESS_RE/REJECTED_RE/REVIEWING_RE。
 * 原来这里还有一份 SUCCESS_TEXTS 是拿整页 HTML 源码做 indexOf 的 —— 导航栏、历史列表里
 * 就写着「已发布」，等于无条件判成功，已删除（详见提交段的注释）。 */

// 正在执行的 jobId：防止前端连点"重试"把同一个任务跑成两次。
const running = new Set();

/* ---------------- 保留页回收 ---------------- */
/* 保留页登记表在 lib/publish-common.js（三条发布链共用一份实现） */
const retained = createRetainedPages();

/* ---------------- 小工具 ---------------- */
/* shortText / parseTopics / formatTopics / blockedReason 在 lib/publish-common.js */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 该平台是否配置了图文发布规则 */
function imageRuleOf(platform) {
  const pub = platform && platform.publish ? platform.publish : null;
  const rule = pub && pub.imageText ? pub.imageText : null;
  return rule && rule.url ? rule : null;
}

/* ---------------- 内容适配（降级友好） ---------------- */

/**
 * 调 lib/adapt.js 的 adaptImageText 做平台化改写。
 * 适配模块缺失/抛错时降级为"直接用原始文本"+ 原始图片列表"。
 * 绝不让"适配失败"变成"图文分发不可用"。
 */
function safeAdaptImage(content, platform) {
  const c = content && typeof content === 'object' ? content : {};
  const images = Array.isArray(c.images) ? c.images.filter((x) => x && typeof x === 'object') : [];
  const base = {
    title: String(c.title || ''),
    desc: String(c.desc || ''),
    topics: parseTopics(c.topics),
    images,
    imageCount: images.length,
  };
  try {
    // 传平台对象而不是 id：adaptImageText 会优先读 publish.imageText 的图文规则
    const adapter = require('./adapt');
    if (adapter && typeof adapter.adaptImageText === 'function') {
      const r = adapter.adaptImageText(base, platform, {});
      if (r && typeof r === 'object') return r;
    }
  } catch (e) {
    // 适配模块异常：静默降级，下面统一返回原始文案
  }
  return {
    platform: platform.id,
    platformName: platform.name,
    title: base.title,
    desc: base.desc,
    topics: base.topics,
    cover: { ratio: '', note: '' },
    warnings: [{ level: 'warn', message: '适配模块未就绪，已直接使用原始标题与文案' }],
    blocked: false,
    titleTruncated: false,
    descTruncated: false,
    charCount: { title: base.title.length, desc: base.desc.length },
    images: { count: images.length, maxCount: 0, maxMB: 0, ratio: '', over: false },
  };
}

/** 从 blocked 里取出第一条可读原因 —— 实现见 lib/publish-common.js（兜底文案见调用处） */

/* ---------------- 页面操作原语 ---------------- */
/* pickSelector 从 lib/publish-common.js：原来这里只取 .first()，会抓到隐藏的备用框。
 * 统一后遍历 nth(i) 并要求可见，比原来更稳。 */

/**
 * 找图片文件输入框：先按平台候选级联，再退化为"页面上第一个 input[type=file]"。
 * 与视频不同，图文的 file input 数量可能很多（有的平台每张图一个框），
 * 所以这里返回 Locator 列表：优先用第一个支持 multiple 的框，一次性传完更接近真实操作。
 */
async function pickImageInputs(page, list) {
  const selectors = Array.isArray(list) ? list : [];
  const collect = async (sel) => {
    try {
      const all = page.locator(sel);
      const n = await all.count().catch(() => 0);
      const out = [];
      for (let i = 0; i < n; i++) out.push(all.nth(i));
      return { locators: out, selector: sel };
    } catch (e) {
      return null;
    }
  };

  for (const sel of selectors) {
    if (!sel) continue;
    const got = await collect(sel);
    if (got && got.locators.length) return { locators: got.locators, selector: sel, heuristic: false };
  }
  // 启发式兜底：平台换了结构，只要页面上还有 file input 就还能救
  const any = await collect('input[type=file]');
  if (any && any.locators.length) return { locators: any.locators, selector: 'input[type=file]（启发式）', heuristic: true };
  return null;
}

/**
 * 往标题/正文里写文本。
 *   - opts.rpa 未启用：input/textarea 用 fill，contenteditable 用 insertText 一次性插入（原逻辑，一字不动）
 *   - opts.rpa.enabled 为真时 **不论 input/textarea 还是 contenteditable 都走 humanType**。
 *     input 框同样需要拟人输入，否则标题栏的输入痕迹和正文对不上），返回 'human:<mode>'；
 *     humanType 抛错则退回原逻辑并返回 'human-failed:fill' / 'human-failed:insertText'，
 *     让 steps 里看得到降级发生过。
 *
 * @param {object} [opts] 第三个可选参数：{ rpa, report }。report 是出参对象，humanType 的
 *   {mode, chars, elapsed, keydowns} 会写进去，供 steps detail 显示用时与挡位。
 */
async function fillField(loc, text, opts = {}) {
  const rpa = (opts && opts.rpa) || null;
  const report = (opts && opts.report) || null;
  const tag = await loc.evaluate((el) => (el.tagName || '').toLowerCase()).catch(() => '');
  if (rpa && rpa.enabled) {
    try {
      const typed = await getRpaLib().humanType(loc.page(), loc, text, Object.assign({}, rpa));
      if (report) Object.assign(report, typed);
      if (typed.mode === 'bulk-insert') {
        // 退化路径：整段 insertText 与改动前行为等价，逐字符 keydown 痕迹全无，必须显式告警
        console.warn('[publish-image] 拟人输入降级为 bulk-insert（整段 insertText，无逐字的 keydown）：' +
          typed.chars + ' 字，回读' + (typed.verified ? '一致' : '仍不一致') +
          (typed.keydownDiff ? '；LV1 差异 ' + typed.keydownDiff : '') +
          (typed.insertDiff ? '；LV2 差异 ' + typed.insertDiff : ''));
      }
      return 'human:' + typed.mode;
    } catch (e) {
      if (tag === 'input' || tag === 'textarea') {
        await loc.fill(text, { timeout: 15000 });
        return 'human-failed:fill';
      }
      await loc.click({ timeout: 15000 });
      await loc.page().keyboard.insertText(text);
      return 'human-failed:insertText';
    }
  }
  if (tag === 'input' || tag === 'textarea') {
    await loc.fill(text, { timeout: 15000 });
    return 'fill';
  }
  await loc.click({ timeout: 15000 });
  await loc.page().keyboard.insertText(text);
  return 'insertText';
}

/* snapshot / shotPath 从 lib/publish-common.js（路径规则：data/uploads/<jobId>/<accountId>.png 不变）。 */

/* ---------------- 正文组装 ---------------- */

/**
 * 组装正文框文本：
 *   - titleAsText 的平台（微博）没有独立标题框，标题必须并进正文首行
 *   - 话题按平台写法追加；已出现在正文里的不再重复追加（避免被当成两个话题）
 */
function composeBody(adapted, rule) {
  const desc = String(adapted.desc || '').trim();
  const title = String(adapted.title || '').trim();

  const parts = [];
  if (rule.titleAsText && title) parts.push(title);
  if (desc) parts.push(desc);

  const names = parseTopics(adapted.topics).map((t) => t.replace(/^#+/, '').replace(/#+$/, ''));
  const missing = names.filter((t) => desc.indexOf(t) < 0);
  const line = formatTopics(missing, rule.topicStyle || 'hash');
  if (line) parts.push(line);

  return parts.join('\n\n').trim();
}

/* preview 模式：只探测表单结构，不上传不填写（实现见 lib/publish-common.js）。
 * 传 rule.selectors 进去，images 候选存在时返回里会多一个 imageCount。*/
const probeSelectorsOf = (rule) => (rule && rule.selectors) || {};

/**
 * 轮询等待表单挂载完成。图文的编辑器同样是异步渲染的，
 * 固定 sleep 容易截到白屏，把"页面白"误判成"选择器失效"。
 */
async function waitForForm(page, rule, timeoutMs = 25000) {
  const t0 = Date.now();
  let last = { files: 0, imageCount: 0, titleCount: 0, descCount: 0, submitCount: 0 };
  while (Date.now() - t0 < timeoutMs) {
    last = await probeForm(page, probeSelectorsOf(rule));
    const total = last.files + (last.imageCount || 0) + last.titleCount + last.descCount;
    if (total > 0) break;
    await page.waitForTimeout(1500);
  }
  return {
    counts: last,
    total: last.files + (last.imageCount || 0) + last.titleCount + last.descCount,
    ms: Date.now() - t0,
  };
}

/** 从 content.images 里挑出真实存在、可上传的本地路径 */
function usableImages(content) {
  const list = Array.isArray(content && content.images) ? content.images : [];
  const exists = [];
  const missing = [];
  for (const it of list) {
    const p = it && it.path ? String(it.path) : '';
    if (p && fs.existsSync(p)) exists.push(p);
    else if (p) missing.push(path.basename(p));
  }
  return { exists, missing };
}

/* ---------------- 图集型平台（易车「发布图集」） ---------------- */

/**
 * 图集页没有正文编辑器：内容 = 标题 + 图片组（每张图各自一条「图片说明」）+ 一张独立封面。
 * 这不是"选择器写错了"，而是平台的数据结构如此 —— 通用链路在这里必然报
 * 「图片已上传，但正文没写进去」（job_b09205bb4ae4 的现场），所以单开一条分支。
 * 页面事实见 lib/platforms.js 里 yiche.imageText 的注释，文案切分见 lib/gallery-content.js。
 */
const galleryLib = () => require('./gallery-content');

/** 某一个选择器下的全部 可见"元素 —— 说明框是一图一个，绝不能用 .first() */
async function collectVisible(page, selectors) {
  for (const sel of selectors || []) {
    if (!sel) continue;
    try {
      const all = page.locator(sel);
      const n = await all.count();
      const out = [];
      for (let i = 0; i < n; i++) {
        const one = all.nth(i);
        if (await one.isVisible().catch(() => false)) out.push(one);
      }
      if (out.length) return out;
    } catch (e) { /* 页面正在跳转，换下一个候选 */ }
  }
  return [];
}

/**
 * 等说明框渲染。说明框只有"某张图处理完成"之后才出现，所以张数是渐进的；
 * 等够 expected 个就返回，等太久也先返回已有的（宁可少填几张，也不让整条任务停在等框上）。
 */
async function waitCaptionBoxes(page, selectors, expected, timeoutMs = 30000) {
  const t0 = Date.now();
  const want = Math.max(1, Math.min(Number(expected) || 1, 50));
  let boxes = [];
  while (Date.now() - t0 < timeoutMs) {
    boxes = await collectVisible(page, selectors);
    if (boxes.length >= want) return boxes;
    if (boxes.length && Date.now() - t0 > 15000) return boxes;
    await page.waitForTimeout(1000);
  }
  return boxes;
}

/**
 * 把正文写进「图片说明」。
 *
 * 易车对说明有**前端硬校验*：超过 150 字点保存/提交时弹 toast「图片说明文字不能超过 150个字」
 * 并且一个请求都不发（2026-11-24 实测），所以必须按 150 字 张切开写满再算数。
 *
 * @returns {{ok:boolean, filled:number, overflow:number, detail:string}}
 *   overflow > 0 = 这份正文超出了「图片张数 × 上限」的容量，写不全 —— 调用方必须转人工，
 *   不能把截断过的内容发出去。
 */
async function fillGalleryCaptions(page, rule, bodyText, imageCount, o = {}) {
  const step = o.step || (() => {});
  const sel = (rule && rule.selectors) || {};
  const perImage = Math.max(1, Number((rule && rule.galleryDescMax) || 150));
  const text = String(bodyText || '').trim();
  if (!text) {
    step('填图片说明', false, '正文为空，图集没有可填的说明');
    return { ok: false, filled: 0, overflow: 0, detail: '正文为空' };
  }

  const boxes = await waitCaptionBoxes(page, sel.imageDesc, imageCount || 1, 30000);
  if (!boxes.length) {
    step('填图片说明', false, '未找到「图片说明」输入框（图片可能仍在处理，或平台改了结构）');
    return { ok: false, filled: 0, overflow: text.length, detail: '未找到说明框' };
  }

  const plan = galleryLib().splitImageCaptions(text, perImage, boxes.length);
  let filled = 0;
  const notes = [];
  for (let i = 0; i < plan.chunks.length; i++) {
    const chunk = plan.chunks[i];
    if (!chunk) continue;
    try {
      const how = await fillField(boxes[i], chunk, { rpa: o.rpa });
      const back = await boxes[i].inputValue().catch(() => chunk);
      // 回读校验：平台偶尔会把超出部分吃掉，读回长度不一致就算这一张没写全
      if (String(back || '').length > 0) {
        filled += 1;
        if (String(back).length !== chunk.length) notes.push('第' + (i + 1) + ' 张回读' + String(back).length + '/' + chunk.length + ' 字');
      }
    } catch (e) {
      notes.push('第' + (i + 1) + ' 张写入失败：' + shortText(e.message, 60));
    }
  }

  const capacity = boxes.length * perImage;
  const detail = '已写入 ' + filled + '/' + boxes.length + ' 张（每张 ' + perImage + ' 字，共 ' + plan.written + ' 字）'
    + (plan.overflow > 0 ? '；正文共 ' + plan.total + ' 字，容量仅 ' + capacity + ' 字，剩余 ' + plan.overflow + ' 字写不进去' : '')
    + (notes.length ? '；' + notes.join('') : '');
  step('填图片说明', filled > 0 && plan.overflow === 0, detail);
  return { ok: filled > 0, filled, overflow: plan.overflow, capacity, total: plan.total, written: plan.written, detail };
}

/**
 * 设置「新版本封面图」。这是易车的必填项（不传保存/提交会被拦）。
 * 上传后要过 *两层**弹窗才算设置好：
 *   1) 「封面编辑」裁剪层（3:4 / 4:3 单选 + 裁剪框）→ 点「完成裁剪」
 *   2) 同一标题的**模板层**（vue-image-editor，可套封面模板）→ 点主「确定」（el-button--danger）
 * 两层都点完，.article-cover 里才会出现「更换 | 删除」，也就是封面真的就位了。
 * 模板层默认选中第一个模板，直接确定即可（与人工操作一致）。
 */
async function setGalleryCover(page, rule, sourcePath, o = {}) {
  const step = o.step || (() => {});
  const sel = (rule && rule.selectors) || {};
  const spec = (rule && rule.galleryCover) || {};
  let made = null;
  try {
    made = await galleryLib().cropToRatio(sourcePath, {
      width: spec.width || 900,
      height: spec.height || 1200,
      qscale: 2,
      dir: o.tmpDir || path.dirname(sourcePath),
    });
    const input = await pickSelector(page, sel.coverNew);
    if (!input) {
      step('设置封面', false, '未找到「新版本封面图」上传框');
      return { ok: false, detail: '未找到封面框' };
    }
    await setFilesFromDataTransfer(input, [made.path], { timeout: 120000 });

    // 第 1 层：裁剪弹窗
    let cropDone = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 25000 && !cropDone) {
      await page.waitForTimeout(800);
      const list = await collectVisible(page, sel.coverCropDone);
      cropDone = list[0] || null;
    }
    if (!cropDone) {
      step('设置封面', false, '封面裁剪弹窗未出现（平台可能改了交互，待人工确认）');
      return { ok: false, detail: '裁剪弹窗未出现' };
    }
    await clickElement(page, cropDone, { timeout: 15000 });
    await page.waitForTimeout(2500);

    // 第 2 层：模板层（可能不存在，逐层点到底为止，最多 3 层防死循环）
    let layers = 0;
    for (let i = 0; i < 3; i++) {
      const dialogs = await collectVisible(page, ['.el-dialog']);
      if (!dialogs.length) break;
      const top = dialogs[dialogs.length - 1];
      const confirm = top.locator('.el-button--danger, .el-button--primary').filter({ hasText: '确定' }).first();
      if (!(await confirm.count().catch(() => 0))) break;
      await confirm.click({ timeout: 15000 }).catch(() => {});
      layers += 1;
      await page.waitForTimeout(2500);
    }

    // 复核：封面槽里出现「更换| 删除」= 已就位（这是平台自己的文案）
    const state = await page.evaluate(() => {
      const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
      const wrap = document.querySelector('.article-cover, .newPic');
      return { text: norm(wrap ? wrap.innerText : '').slice(0, 160), dialogs: 0 };
    }).catch(() => ({ text: '' }));
    const ok = /更换|删除/.test(state.text);
    step('设置封面', ok, ok
      ? '新版本封面图已就位（裁剪 + 模板层共 ' + (layers + 1) + ' 步）'
      : '封面已上传但未确认就位（弹层可能未关死，后续点击会被遮挡）');
    return { ok, detail: ok ? '已就位' : '未就位' };
  } catch (e) {
    step('设置封面', false, shortText('设置封面失败：' + e.message, 160));
    return { ok: false, detail: shortText(e.message, 80) };
  } finally {
    if (made && made.cleanup) await made.cleanup();
  }
}

/**
 * fill 模式下把图集存成平台草稿：用户在易车后台点开草稿就能直接提交。
 * 比停在按钮前 更实在 —— 图集的必填项（封面、车系）只有平台自己最清楚。
 * 点一次保存草稿等于让平台替我们做完整校验。
 */
async function saveGalleryDraft(page, o = {}) {
  const step = o.step || (() => {});
  const btn = await pickSelector(page, ['.el-button:has-text("保存草稿")', 'button:has-text("保存草稿")']);
  if (!btn) {
    step('保存草稿', false, '未找到「保存草稿」按钮');
    return { ok: false, detail: '未找到按钮' };
  }
  await clickElement(page, btn, { timeout: 15000 });
  // 平台提示只有 3s 级 toast，必须 300ms 采样，否则会以为"什么都没发"
  const seen = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 9000) {
    const batch = await page.evaluate(() => {
      const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
      const out = [];
      for (const el of document.querySelectorAll('.el-message,.el-notification,.el-form-item__error,.el-message__content')) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const t = norm(el.innerText);
        if (t) out.push(t.slice(0, 160));
      }
      return out;
    }).catch(() => []);
    for (const t of batch) if (!seen.includes(t)) seen.push(t);
    await page.waitForTimeout(300);
  }
  const text = seen.join('');
  const ok = /成功|已保存|保存成功/.test(text);
  step('保存草稿', ok, text || '未捕获到提示（草稿可能已保存，需到平台后台确认）');
  return { ok, detail: text };
}

function galleryCoverSource(content, files) {
  const list = (files && files.exists) || [];
  return list.length ? list[0] : '';
}

/* ---------------- 单账号执行 ---------------- */

/**
 * 文章型图文= 标题 + 富文本正文 + 正文配图 + 两种封面，与"把图一次灌进图集"。
 * 通用链路不是同一套交互：
 *   - 正文是 quill（div.ql-editor），不是 textarea，回车即分段
 *   - 配图不是拖进 file input，而是走工具栏「图片」按钮弹出的对话框
 *   - 封面是页面上几个**看不出区别的隐藏 input**，只能按祖先文案里的提示语认
 * 页面事实与实测结论见 lib/platforms.js 里 yiche.imageText 的注释。
 */

/** 正文编辑器里的纯文字长度（去掉空白后再数，平台计数口径含标点，不能直接比较）*/
async function readArticleText(page, selectors) {
  const list = Array.isArray(selectors) && selectors.length ? selectors : ['div.ql-editor'];
  for (const sel of list) {
    const n = await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return -1;
      return String(el.innerText || '').replace(/\s+/g, '').length;
    }, sel).catch(() => -1);
    if (n >= 0) return n;
  }
  return -1;
}

/**
 * 从祖先元素文案里的提示语找出封面用的隐藏 file input，打上 data-ah-cover 标记
 *
 * 为什么不用 nth(i)：段落顺序会随平台改版和"已上传几张图"变化，而提示语文案是写在
 * 封面槽里的固定文案（「建议图片比例为3:4 或 4:3」「建议尺寸：630*420」）。
 * 逐层向上只看最近的一层归属，避免父级的整块文案把两个提示都说成"匹配"。
 */
async function findCoverInput(page, want) {
  const ok = await page.evaluate(({ want }) => {
    const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    const rePortrait = /建议图片比例为\s*3[:：]4/;
    const reWide = /建议尺寸[:：]?\s*630/;
    for (const el of document.querySelectorAll('input[data-ah-cover]')) el.removeAttribute('data-ah-cover');
    let node = null;
    for (const el of document.querySelectorAll('input[type=file]')) {
      node = el.parentElement;
      for (let up = 0; up < 5 && node; up++, node = node.parentElement) {
        const text = norm(node.innerText || '');
        if (!text) continue;
        const isPortrait = rePortrait.test(text);
        const isWide = reWide.test(text);
        if (!isPortrait && !isWide) continue;
        if ((want === 'portrait' && isPortrait) || (want === 'wide' && isWide)) {
          el.setAttribute('data-ah-cover', want);
          return true;
        }
        break; // 这一层已经归属于另一个槽位，继续向上只会越找越错
      }
    }
    return false;
  }, { want }).catch(() => false);
  return ok ? page.locator('input[data-ah-cover="' + want + '"]').first() : null;
}

/** 等一个可见的 Element UI 弹窗，返回它的 Locator（找不到返回 null）*/
async function waitDialog(page, re, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const dialogs = await collectVisible(page, ['.el-dialog']);
    for (const d of dialogs) {
      const text = await d.innerText().catch(() => '');
      if (re.test(String(text || ''))) return d;
    }
    await page.waitForTimeout(500);
  }
  return null;
}

/** 当前可见的 .el-dialog 数量（封面弹层关没关，就靠它和「完成裁剪」是否还在判断） */
async function visibleDialogCount(page) {
  const list = await collectVisible(page, ['.el-dialog']);
  return list.length;
}

/**
 * 封面裁剪层 + 模板层：两层都点完，封面才算真的设置好。
 *   第 1 层「封面编辑」裁剪（3:4 / 4:3 单选）→ 点「完成裁剪」
 *   第 2 层同标题的模板层（vue-image-editor）→ 点主按钮「确定」（el-button--danger）
 * 宽封面（630×420）在实测里不弹任何窗，所以这函数把"没有弹窗"要当作正常情况"
 *
 * @returns {{ok:boolean, layers:number, detail:string}}
 */
async function confirmCoverCrop(page, rule, o = {}) {
  const sel = (rule && rule.selectors) || {};
  const cropDone = [];
  const t0 = Date.now();
  let shown = false;
  while (Date.now() - t0 < 25000) {
    const list = await collectVisible(page, sel.coverCropDone);
    if (list.length) { cropDone.push(list[0]); shown = true; break; }
    if (Date.now() - t0 > 8000 && !(await visibleDialogCount(page))) break; // 没有弹窗 = 平台直接吃掉这张图
    await page.waitForTimeout(800);
  }
  if (!shown) {
    return {
      ok: !(await visibleDialogCount(page)),
      layers: 0,
      detail: '上传后无裁剪弹窗（该槽位直接生效）',
    };
  }
  await clickElement(page, cropDone[0], { timeout: 15000 });
  await page.waitForTimeout(2500);

  // 模板层可能不止一层（实测 1 层：选封面模板后点「确定」）；最多点 3 次防死循环
  let layers = 0;
  for (let i = 0; i < 3; i++) {
    const dialogs = await collectVisible(page, ['.el-dialog']);
    if (!dialogs.length) break;
    const top = dialogs[dialogs.length - 1];
    const confirm = top.locator('.el-button--danger, .el-button--primary').filter({ hasText: '确定' }).first();
    if (!(await confirm.count().catch(() => 0))) break;
    await confirm.click({ timeout: 15000 }).catch(() => {});
    layers += 1;
    await page.waitForTimeout(2500);
  }
  const left = await visibleDialogCount(page);
  return {
    ok: left === 0,
    layers,
    detail: left === 0
      ? '裁剪 + 确认完成（模板层 ' + layers + ' 层）'
      : '裁剪弹层未关死（仍有 ' + left + ' 个弹层，后续点击会被遮挡）',
  };
}

/**
 * 设置文章的两种必填封面：*竖版封面图（3:4）与 *封面图（630×420）。
 * 都用 ffmpeg 先裁成目标比例再塞 —— 平台裁剪框对非目标比例的图会留白边。
 */
async function setArticleCovers(page, rule, sourcePath, o = {}) {
  const step = o.step || (() => {});
  const lib = galleryLib();
  const dir = o.tmpDir || path.dirname(sourcePath);
  const made = [];
  const out = { portrait: false, wide: false, ok: false, detail: '' };
  const notes = [];
  try {
    /* 1) *竖版封面图（必填） */
    const pSpec = (rule && rule.coverPortrait) || { width: 900, height: 1200 };
    let input = await findCoverInput(page, 'portrait');
    if (!input) {
      step('设置竖版封面', false, '未找到「竖版封面图」上传框（提示语「建议图片比例为3:4 或 4:3」未命中）');
    } else {
      const p = await lib.cropToRatio(sourcePath, { width: pSpec.width, height: pSpec.height, qscale: 2, dir });
      made.push(p);
      await setFilesFromDataTransfer(input, [p.path], { timeout: 120000 });
      const layer = await confirmCoverCrop(page, rule, o);
      out.portrait = layer.ok;
      step('设置竖版封面', layer.ok, layer.ok ? layer.detail : shortText(layer.detail, 160));
    }

    /* 2) *封面图 630×420（必填；单图/三图模式，单图模式下只需一张） */
    const wSpec = (rule && rule.coverWide) || { width: 630, height: 420 };
    input = await findCoverInput(page, 'wide');
    if (!input) {
      notes.push('未找到「封面图」上传框');
      step('设置封面图', false, '未找到「封面图」上传框（提示语「建议尺寸：630*420」未命中）');
    } else {
      const w = await lib.cropToRatio(sourcePath, { width: wSpec.width, height: wSpec.height, qscale: 2, dir });
      made.push(w);
      await setFilesFromDataTransfer(input, [w.path], { timeout: 120000 });
      const layer = await confirmCoverCrop(page, rule, o);
      out.wide = layer.ok;
      step('设置封面图', layer.ok, layer.ok ? layer.detail : shortText(layer.detail, 160));
    }

    out.ok = out.portrait && out.wide;
    out.detail = [out.portrait ? '竖版封面已就位' : '竖版封面未就位', out.wide ? '封面图已就位' : '封面图未就位']
      .concat(notes).join('；');
    return out;
  } catch (e) {
    out.detail = shortText('设置封面失败：' + e.message, 160);
    step('设置封面', false, out.detail);
    return out;
  } finally {
    for (const m of made) {
      if (m && m.cleanup) await m.cleanup();
    }
  }
}

/**
 * 往正文里插配图。
 *
 * 易车正文的插图不是"拖进 file input"，而是：点工具栏「图片」→ 弹「上传图片」对话框 。
 * 点「从电脑中添加图片」→ **这时才会触发 filechooser** → 选文件 → 点对话框「保存」。
 * 整批一次交过去（对话框自己支持一次 100 张），比逐张开对话框稳得多。
 *
 * @returns {{ok:boolean, images:number, detail:string}}
 */
async function insertBodyImages(page, rule, paths, o = {}) {
  const sel = (rule && rule.selectors) || {};
  const list = (paths || []).filter(Boolean);
  if (!list.length) return { ok: true, images: 0, detail: '没有图片需要插入正文' };
  const countImages = () => page.evaluate(() => document.querySelectorAll('div.ql-editor img').length).catch(() => 0);

  try {
    const trigger = await pickSelector(page, sel.bodyImageTrigger);
    if (!trigger) return { ok: false, images: 0, detail: '未找到正文「插入图片」按钮（选择器 bodyImageTrigger 未命中）' };
    const before = await countImages();
    await clickElement(page, trigger, { timeout: 15000 });
    const dialog = await waitDialog(page, /上传图片|添加图片|从电脑中添加图片/, 15000);
    if (!dialog) return { ok: false, images: 0, detail: '点「插入图片」后未弹出上传对话框' };

    // 「从电脑中添加图片」 本地上传页签；点它的同一瞬间把 filechooser 接住
    let chooser = null;
    const localText = (sel.bodyImageLocal && sel.bodyImageLocal[0]) || '从电脑中添加图片';
    const opener = dialog.getByText(localText, { exact: false }).first();
    if (!(await opener.count().catch(() => 0))) {
      return { ok: false, images: 0, detail: '上传对话框里未找到「' + localText + '」入口' };
    }
    const chooserWait = page.waitForEvent('filechooser', { timeout: 12000 }).catch(() => null);
    await opener.click({ timeout: 15000 }).catch(() => {});
    chooser = await chooserWait;
    if (chooser) {
      await chooser.setFiles(list);
    } else {
      // 少数版本不触发 filechooser，退化为直接给对话框里的 input 塞文件
      const inDialog = dialog.locator('input[type=file]').first();
      if (!(await inDialog.count().catch(() => 0))) {
        return { ok: false, images: 0, detail: '未收到 filechooser，对话框里也没有 file input' };
      }
      await setFilesFromDataTransfer(inDialog, list, { timeout: 120000 });
    }

    // 等对话框把文件收进去（会出现「共 N 张图」这类计数文案）
    const t0 = Date.now();
    let accepted = false;
    while (Date.now() - t0 < 25000) {
      const text = await dialog.innerText().catch(() => '');
      if (/共\s*\d+\s*张|已选\s*\d+|张图/.test(String(text || ''))) { accepted = true; break; }
      await page.waitForTimeout(500);
    }

    const saveText = (sel.bodyImageSave && sel.bodyImageSave[0]) || '保存';
    /* 点「保存」是整个插图流程里最脆的一步：对话框会随着图片转存重渲染，
     * 第一次点常常落在重渲染前的节点上（clickElement 会吞掉 Playwright 的超时）。
     * 所以不看"点了没报错"，只看"编辑器里的图张数有没有变多"，没变就换个方式重点。 */
    const saveButtons = async () => {
      const found = [];
      for (const d of await collectVisible(page, ['.el-dialog'])) {
        const btns = d.locator('button');
        const n = await btns.count().catch(() => 0);
        for (let i = 0; i < n; i += 1) {
          const b = btns.nth(i);
          const text = String(await b.innerText().catch(() => '')).trim();
          if (text === saveText) found.push(b);
        }
      }
      return found;
    };

    let after = before;
    for (let attempt = 0; attempt < 3 && after <= before; attempt += 1) {
      const candidates = await saveButtons();
      if (!candidates.length) {
        if (attempt === 0) return { ok: false, images: after, detail: '上传对话框里未找到「' + saveText + '」按钮' };
        break;
      }
      const btn = candidates[candidates.length - 1];
      const clickedOk = await clickElement(page, btn, { timeout: 8000 }).catch(() => false);
      if (!clickedOk) {
        // DOM click 兜底：Vue 的按钮监听原生 click 事件，直接派发一次同样会走平台逻辑
        await btn.evaluate((el) => el.click()).catch(() => {});
      }
      const t1 = Date.now();
      while (Date.now() - t1 < 12000) {
        after = await countImages();
        if (after > before) break;
        await page.waitForTimeout(400);
      }
      if (after <= before) await page.waitForTimeout(1200);
    }

    const added = Math.max(0, after - before);
    /* 插图成功后对话框一般自己关；万一还挂着，后面的「保存草稿」会被它挡住，顺手点掉 */
    if (added > 0) {
      for (const d of await collectVisible(page, ['.el-dialog'])) {
        const close = d.locator('.el-dialog__headerbtn').first();
        if (await close.count().catch(() => 0)) await close.click({ timeout: 3000 }).catch(() => {});
      }
    }
    /* 平台会把插进去的图转存成密文 key 的 <img>（实际 src 是一长串 base64 风格串）。
     * 所以这里只数张数，不核对 src。 */
    const ok = added > 0 || after >= list.length;
    return {
      ok,
      images: after,
      accepted,
      detail: '正文插入 ' + added + ' 张（编辑器现有 ' + after + ' 张，提交 ' + list.length + ' 张）' +
        (accepted ? '' : '；未捕获到对话框的文件计数，可能仍在处理'),
    };
  } catch (e) {
    return { ok: false, images: 0, detail: shortText('正文插图失败：' + e.message, 160) };
  }
}

/**
 * 文章型图文主流程：标题 → 正文 → 正文配图 → 两种封面。
 * 每一步都落 steps（前端能直接看到卡在哪），返回值交给 runItemBody 继续走提交或草稿。
 *
 * @returns {{titleOk:boolean, bodyOk:boolean, imagesOk:boolean, coversOk:boolean,
 *            bodyLen:number, expected:number, images:number, detail:string}}
 */
async function runArticleImageText(page, opts) {
  const { rule, adapted, files, bodyText, platform, step } = opts;
  const sel = (rule && rule.selectors) || {};
  const out = {
    titleOk: false, bodyOk: false, imagesOk: false, coversOk: false,
    bodyLen: 0, expected: 0, images: 0, detail: '',
  };

  /* 1) 标题 */
  const titleText = String(adapted.title || '').trim();
  if (!titleText) {
    step('填标题', false, '标题为空，跳过');
  } else {
    try {
      const field = await pickSelector(page, sel.title);
      if (!field) {
        step('填标题', false, '未找到标题输入框');
      } else {
        const report = {};
        const how = await fillField(field, titleText, { rpa: platform.rpa, report });
        out.titleOk = true;
        step('填标题', true, titleText.length + ' 字' + fillDetail(how, report));
      }
    } catch (e) {
      step('填标题', false, shortText('标题写入失败：' + e.message, 160));
    }
  }

  /* 2) 正文：quill 编辑器，insertText 整段写入，写完回读字数 */
  out.expected = String(bodyText || '').replace(/\s+/g, '').length;
  if (!bodyText) {
    step('填正文', false, '正文为空，跳过');
  } else {
    try {
      const body = await pickSelector(page, sel.desc);
      if (!body) {
        step('填正文', false, '未找到正文编辑器（文章页正文是 div.ql-editor）');
      } else {
        const report = {};
        const how = await fillField(body, bodyText, { rpa: platform.rpa, report });
        await page.waitForTimeout(1200);
        out.bodyLen = await readArticleText(page, sel.desc);
        /* 平台「正文字数」口径与纯文本不同（实测纯文本 440 字 → 计数 445），
         * 所以只要求回读不少于预期的 98%：少一个数量级才是真丢内容。*/
        out.bodyOk = out.bodyLen > 0 && out.bodyLen >= Math.floor(out.expected * 0.98);
        step('填正文', out.bodyOk, bodyText.length + ' 字' + fillDetail(how, report) +
          '；回读 ' + (out.bodyLen < 0 ? '未找到编辑器' : out.bodyLen + ' 字 / 预期 ' + out.expected + ' 字') +
          (out.bodyOk ? '' : '（回读明显偏少，正文可能被截断）'));
      }
    } catch (e) {
      step('填正文', false, shortText('正文写入失败：' + e.message, 160));
    }
  }

  /* 3) 正文配图 */
  if (!files.exists.length) {
    out.imagesOk = true;
    step('正文配图', true, '任务里没有图片，只发纯文字');
  } else {
    const r = await insertBodyImages(page, rule, files.exists, opts);
    out.imagesOk = r.ok;
    out.images = r.images;
    step('正文配图', r.ok, r.detail);
  }

  /* 4) 两种必填封面 */
  const src = (files.exists && files.exists[0]) || '';
  if (!src) {
    step('设置封面', false, '没有可用图片生成封面');
  } else {
    const cov = await setArticleCovers(page, rule, src, opts);
    out.coversOk = cov.ok;
    out.detail = cov.detail;
  }

  return out;
}

/* ---------------- 单账号执行 ---------------- */

async function runItem(job, item, mode, opts = {}) {
  /* 用户已经点了刷新把这批分发停掉：还没开跑的账号直接标取消，不进浏览器。
   * 放在 control.run 之前 —— 进了作用域之后 store.updateJobItem 会把回写丢掉
   * （那是为了保护被中止条目的状态，这里要的正是先写进去）。*/
  if (cancelledByUser(job.id)) {
    const lib = getJobCancel();
    if (lib) lib.cancelItem(store, job.id, item, { message: '已终止：刷新时还没开跑' });
    return 'cancelled';
  }
  let control;
  try { control = require('./task-control'); } catch (_) { /* isolated legacy fixtures */ }
  if (control) return control.run(job.id, item.accountId, () => runItemBody(job, item, mode, opts));
  return runItemBody(job, item, mode, opts);
}
async function runItemBody(job, item, mode, opts = {}) {
  /* 分步断点：不传 breakAt 时全链路行为与改动前一致（pass 只往 item.stageTrace 记一行） */
  const stages = getStages();
  const breakAt = stages.normalizeBreakAt(opts && opts.breakAt);
  const steps = [];
  // 每加一步就落盘，前端轮询能看到"正在做第几步"
  const flush = () => store.updateJobItem(job.id, item.accountId, { steps: steps.slice() });
  const step = (name, ok, detail) => {
    steps.push({ name, ok: !!ok, detail: detail || '' });
    flush();
  };

  const content = job.content || {};
  const shot = shotPath(job.id, item.accountId);
  let opened = null;
  let page = null;
  let receiptWatch = null;
  let acc = null;
  let finalStatus = 'failed';
  let finalMessage = '';
  /* false = 这次派发没有真正执行（同一条目被另一次派发占着），出口不写任何状态 */
  let finalize = true;

  /* 并发派发保护：必须卡在把条目重置成 running 之前，否则会抹掉正在执行那一次的 steps。
   * 第一层互斥在这里，xccqc 内部的 jobId::accountId 锁是第二层。 */
  if (!claimItem(job.id, item.accountId)) {
    console.warn('[publish-image] 该条目正在执行中，本次派发已跳过（不改动状态）', job.id, item.accountId);
    return 'running';
  }

  try {
    /* 排队期间可能已经被同步计划覆盖成同步目标（源来自账号管理页手工维护的关联表）。
     * 那不是失败，是用户让它停的。 */
    if (!itemStillDispatchable(store, job.id, item.accountId)) {
      finalize = false;
      return 'skipped';
    }
    /* 重置成 running 放在 try 内：这一步会落盘，抛出点在 try 外的话 finally 不执行 → 占位永不释放 */
    store.updateJobItem(job.id, item.accountId, { status: 'running', message: '开始处理', steps: [], screenshot: null });

    /* 1) 账号与平台 */
    acc = store.getAccount(item.accountId);
    if (!acc) {
      step('读取账号', false, '账号已删除，跳过');
      finalStatus = 'skipped';
      finalMessage = '账号已删除';
      return finalStatus;
    }
    const platform = getPlatform(acc.platform);
    /* 分步断点上下文：账号/平台已定，后面每个阶段边界都用它记一笔 */
    const ctx = stages.createContext({
      store, job, item, acc, breakAt,
      label: item.accountName || (platform && platform.name) || '',
    });
    /* 跨链风控冷却：同平台刚被采集 / 发布 / 巡检撞出验证或限流时，一条都不发。
       拦在这一层而不是等页面报错 —— 一旦打到平台就已经算风险行为了。 */
    if (platform && require('./platform-risk').blocked(platform.id).blocked) {
      const msg = require('./platform-risk').describe(platform.id);
      step('风控冷却检查', false, msg);
      finalStatus = 'need_confirm';
      finalMessage = msg;
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm', message: msg, steps,
        riskLimited: true, retryAt: require('./platform-risk').blocked(platform.id).retryAt,
      });
      return finalStatus;
    }
    const rule = imageRuleOf(platform);
    if (!platform || !rule) {
      step('读取平台规则', false,
        '平台「' + (item.platformName || item.platform || (platform && platform.name) || '未知') + '」未配置图文发布器');
      finalStatus = 'skipped';
      finalMessage = '该平台暂不支持图文分发';
      return finalStatus;
    }
    // 星车场后台有开放接口，图文也走 HTTP 引擎（不启浏览器）：放在规则校验后、适配前，
    // 因为 API 引擎自己按 platform.publish.imageText 适配，不依赖选择器。
    if (platform.engine === 'xccqc-api') {
      const r = await require('./publish-xccqc').runItem(job, item, mode, platform, step);
      if (r && r.skippedByLock) {
        /* 同一条目正被另一次派发执行：一句都不写库，否则这次的空 steps 和陈旧 status 会盖掉在跑那条 */
        finalize = false;
        return 'running';
      }
      finalStatus = r.status || 'failed';
      finalMessage = r.message || '';
      if (r.extId) {
        store.updateJobItem(job.id, item.accountId, { extId: r.extId, publishedExtId: String(r.extId), platformStatus: 'submitted' });
        require('./publish-receipt').track(job, item, { submittedAt: new Date().toISOString(), expectedTexts: [job.content?.title || ''] });
      }
      return finalStatus;
    }
    step('读取平台规则', true,
      platform.name + ' · 标题≤' + rule.titleMax + ' 字 / 正文≤' + rule.descMax + ' 字 / ' +
      '图片≤' + rule.imageMax + ' 张、单张≤' + rule.imageMaxMB + 'MB · ' + rule.ratio +
      ' · 发布规则' + (rule.verified ? '已实测' : '未实测（选择器为候选，建议先跑 preview 校准）'));

    /* 2) 内容适配：张数/体积/字数在这一步定生死 */
    const adapted = safeAdaptImage(content, platform);
    if (adapted.blocked) {
      const reason = blockedReason(adapted.blocked, adapted.warnings, '内容未通过该平台图文规则校验');
      step('内容适配', false, reason);
      finalStatus = 'failed';
      finalMessage = shortText(reason, 120);
      return finalStatus;
    }
    const warnList = Array.isArray(adapted.warnings) ? adapted.warnings : [];
    const imgInfo = adapted.images || { count: 0 };
    step('内容适配', true,
      '图片 ' + imgInfo.count + ' 张（上限 ' + imgInfo.maxCount + '）/ 标题 ' + String(adapted.title || '').length +
      ' 字 / 正文 ' + String(adapted.desc || '').length + ' 字' +
      (adapted.titleTruncated ? ' / 标题已截断' : '') +
      (adapted.descTruncated ? ' / 正文已截断' : '') +
      (warnList.length ? ' / 提示 ' + warnList.length + ' 条' : ''));

    /* 3) 后台任务使用虚拟显示器上的有头窗口。
     * entryWarmup 的平台（搜狐号）先落首页：SPA 冷启动直接打开发布页会被路由守卫打回首页。 */
    const background = job.executionMode !== 'headed';
    const entryUrl = platform.entryWarmup ? platform.homeUrl || rule.url : rule.url;
    // 上一轮留给人工确认的那张页先回收，再开新页：句柄数量因此有上限（每账号 1 张）
    await retained.release(acc.id);
    const r = background
      ? await browser.openStrict(acc, { background: true, owner: job.id + ':' + item.accountId, newPage: true, url: entryUrl })
      : await browser.open(acc, { background: false, newPage: true, url: entryUrl });
    opened = r;
    page = r.page;
    if (page && mode !== PARSE_MODE.PREVIEW) retained.retain(acc.id, page);
    store.updateJobItem(job.id, item.accountId, { actualMode: r.actualMode, windowPlacement: r.windowPlacement });
    await sleep(1200);
    step('打开浏览器', true,
      (r.reused ? '复用已有窗口' : '新开' + (background ? '虚拟屏幕有头' : '主屏有头') + '窗口') + ' → ' + entryUrl);

    /* 4) 登录态必须先过：未登录时后面所有操作都是白搭 */
    const login = await browser.checkLogin(acc);
    if (login.state !== 'logged_in') {
      step('检查登录态', false, shortText(login.reason || ('当前状态：' + login.state), 160));
      finalStatus = 'failed';
      finalMessage = '未登录，请先在账号里完成登录';
      return finalStatus;
    }
    step('检查登录态', true, shortText(login.reason || '已登录', 120));
    if (login.profile && (login.profile.name || login.profile.id)) {
      step('确认登录身份', true,
        [login.profile.name, login.profile.id ? 'ID ' + login.profile.id : ''].filter(Boolean).join(' · '));
    }

    /* 4.5) 进入图文发布页：验证路由真的停在发布页上（搜狐号会被重定向回首页） */
    const route = await enterPublishPage(page, platform, rule.url);
    step('进入发布页', route.ok,
      route.ok
        ? route.via + ' · ' + shortText(page.url(), 90)
        : '发布页未打开，当前停在 ' + shortText(page.url(), 90));
    if (!route.ok) {
      finalStatus = 'failed';
      finalMessage = '未能进入图文发布界面（页面停在 ' + shortText(page.url(), 90) + '）';
      return finalStatus;
    }

    /* 5) 等页面稳定：轮询等表单出现，而不是死等固定秒数 */
    await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const waited = await waitForForm(page, rule, 25000);
    const title = await page.title().catch(() => '');
    const bodyLen = await page.evaluate(() => (document.body ? document.body.innerText.length : 0)).catch(() => 0);
    step(
      '等待页面稳定',
      waited.total > 0,
      (waited.total > 0
        ? '表单已就绪（等待 ' + Math.round(waited.ms / 1000) + 's）'
        : '表单在 ' + Math.round(waited.ms / 1000) + 's 内未出现，页面文字 ' + bodyLen + ' 字') +
        ' · 页面标题：' + shortText(title, 30)
    );
    /* 阶段边界 1/7：进入发布页（图文链没有"页面类型"守卫，表单就绪即视为进入了编辑器）*/
    await stages.pass(ctx, 'entry', { ok: true, detail:
      waited.total > 0 ? '图文表单已就绪，标题框与正文框可定位' : '表单未在预期时间内出现' });

    /* 6) preview：只探测，不动手 */
    if (mode === PARSE_MODE.PREVIEW) {
      const probe = await probeForm(page, probeSelectorsOf(rule));
      const total = probe.files + probe.titleCount + probe.descCount;
      step('探测表单', total > 0,
        '图片框 ' + Math.max(probe.imageCount || 0, probe.files) + ' 张 / 标题框 ' + probe.titleCount +
        ' 张 / 正文框 ' + probe.descCount + ' 个 / 发布按钮 ' + probe.submitCount + ' 个');
      finalStatus = 'need_confirm';
      finalMessage = total > 0
        ? '仅预览：图文发布页可访问且定位到表单，未上传图片、未提交'
        : '仅预览：页面可访问但未定位到表单（选择器可能已失效，需人工确认；截图已保存）';
      return finalStatus;
    }

    /* 7) 上传图片 —— 一次传多张，这是图文链路的核心 */
    const sel = rule.selectors || {};
    const files = usableImages(content);
    const bodyText = composeBody(adapted, rule);
    const titleText = String(adapted.title || '').trim();
    /* 文章型图文（易车「文章」页）：标题 + 富文本正文 + 正文配图 + 两种封面。
     * 与"把图一次性灌进图集"的通用链路是两套完全不同的交互 —— 平台规则里的
     * articleStyle: true 就代表走这条（见 lib/platforms.js 里 yiche.imageText）。*/
    const articleMode = !!rule.articleStyle;
    let uploadOk = false;
    let uploadDetail = '';
    let titleOk = false;
    let descOk = false;
    let capInfo = null;
    let galleryMode = false;
    let articleInfo = null;

    if (articleMode) {
      articleInfo = await runArticleImageText(page, {
        rule, adapted, files, bodyText, platform, step, tmpDir: path.dirname(shot.abs),
      });
      /* 这条分支里 uploadOk 的含义是"素材已就位"：有图看配图是否进了正文，没图算无需上传 */
      uploadOk = files.exists.length ? articleInfo.imagesOk : true;
      uploadDetail = files.exists.length
        ? '正文配图 ' + articleInfo.images + ' 张（提交 ' + files.exists.length + ' 张）'
        : '任务里没有图片，纯文字图文';
      titleOk = articleInfo.titleOk;
      descOk = articleInfo.bodyOk;
      /* 阶段边界 2/7、/7：配图是与"插入正文"一起交给平台的，插入即转存 */
      if (uploadOk) await stages.pass(ctx, 'upload', { ok: true, detail: uploadDetail });
      await stages.pass(ctx, 'processing', { ok: true, detail: '正文配图在插入时由平台自行转存' });
    } else {
    if (!files.exists.length) {
      step('上传图片', false, files.missing.length
        ? '图片文件均不存在或已被清理：' + shortText(files.missing.join('、'), 120)
        : '任务里没有图片文件，无法分发图文内容');
    } else {
      if (!uploadOk) {
        try {
          const found = await pickImageInputs(page, sel.images);
          if (!found) {
            step('上传图片', false, '未找到图片文件输入框');
          } else {
            // 优先用第一个支持多选的框；都不支持 multiple 时退化为只传第一张，剩余图片提示人工补齐
            const first = found.locators[0];
            const multiple = await first.evaluate((el) => !!el.multiple).catch(() => false);
            const batch = multiple ? files.exists : files.exists.slice(0, 1);
            await setFilesFromDataTransfer(first, batch, { timeout: 120000 });
            uploadOk = true;
            uploadDetail = '已通过 File/DataTransfer 提交 ' + batch.length + ' 张（共 ' + files.exists.length + ' 张）via ' + found.selector +
              (found.heuristic ? '，平台选择器未命中，已用启发式兜底' : '') +
              (!multiple && files.exists.length > 1 ? '；该输入框不支持多选，剩余 ' + (files.exists.length - 1) + ' 张需人工补齐' : '');
            step('上传图片', true, uploadDetail);
          }
        } catch (e) {
          step('上传图片', false, shortText('提交图片失败：' + e.message, 160));
        }
      }
    }

    /* 阶段边界 2/7：上传素材（只在真的提交成功后记；传不上去后面直接判失败）*/
    if (uploadOk) await stages.pass(ctx, 'upload', { ok: true, detail: uploadDetail });

    /* 8) 等图片处理：只等"已开始处理"，不硬等多图压缩完成 */
    if (uploadOk) {
      await page.waitForTimeout(6000);
      step('等待图片处理', true, '已提交图片 6s，平台仍在压缩/转存（多图需要更久，此处不硬等）');
      /* 阶段边界 3/7：等待平台处理（这里明确不硬等，只记"已经等过一轮"）*/
      await stages.pass(ctx, 'processing', { ok: true, detail: '已提交图片并等待 6s，平台仍在压缩/转存' });
    }

    /* 9) 标题 */
    if (rule.titleAsText || !(sel.title || []).length) {
      step('填标题', true, '该平台无独立标题框，标题已并入正文');
      titleOk = true;
    } else if (!titleText) {
      step('填标题', false, '标题为空，跳过');
    } else {
      try {
        const field = await pickSelector(page, sel.title);
        if (!field) {
          step('填标题', false, '未找到标题输入框');
        } else {
          const report = {};
          const how = await fillField(field, titleText, { rpa: platform.rpa, report });
          titleOk = true;
          step('填标题', true, titleText.length + ' 字' + fillDetail(how, report));
        }
      } catch (e) {
        step('填标题', false, shortText('标题写入失败：' + e.message, 160));
      }
    }

    /* 10) 正文 —— 图集型平台（易车「发布图集」）没有正文框：正文要按每张 150 字落到「图片说明」里 */
    galleryMode = !!(rule && rule.gallery) && uploadOk;
    descOk = false;
    capInfo = null;
    if (galleryMode) {
      capInfo = await fillGalleryCaptions(page, rule, bodyText, files.exists.length, { rpa: platform.rpa, step });
      descOk = capInfo.ok;
    } else if (!bodyText) {
      step('填正文', false, '正文为空，跳过');
    } else {
      try {
        const field = await pickSelector(page, sel.desc);
        if (!field) {
          step('填正文', false, '未找到正文输入框');
        } else {
          const report = {};
          const how = await fillField(field, bodyText, { rpa: platform.rpa, report });
          descOk = true;
          step('填正文', true, bodyText.length + ' 字' + fillDetail(how, report));
        }
      } catch (e) {
        step('填正文', false, shortText('正文写入失败：' + e.message, 160));
      }
    }
    } /* ← 通用链路（非 articleStyle）到此为止*/

    /* 阶段边界 4/7：填写文案（标题 + 正文 + 话题）。
     * titleAsText 的平台没有独立标题框，但这一段确实走过了 —— 固定 ok:true + 说明。 */
    const describeDetail = articleMode
      ? '标题 ' + (titleOk ? titleText.length + ' 字' : '未填写')
        + ' / 正文 ' + (descOk ? bodyText.length + ' 字（回读 ' + articleInfo.bodyLen + ' 字）' : '未填写')
        + ' / 正文配图 ' + (articleInfo.imagesOk ? articleInfo.images + ' 张' : '未插入')
        + ' / 封面 ' + (articleInfo.coversOk ? '已就位' : '未确认')
      : '标题 ' + (titleOk ? titleText.length + ' 字' : '未填写')
        + (galleryMode ? ' / 图片说明 ' + (descOk ? capInfo.filled + ' 张' : '未填写') : ' / 正文 ' + (descOk ? bodyText.length + ' 字' : '未填写'));
    await stages.pass(ctx, 'describe', { ok: true, detail: describeDetail });

    /* 图片上传与正文全失败 → 这个平台已经没有意义，直接判失败 */
    if (!uploadOk && !descOk) {
      step('校验结果', false, '图片上传与正文填写均失败，放弃该平台');
      finalStatus = 'failed';
      finalMessage = '图片上传与正文填写均失败：' + shortText([uploadDetail, '正文未写入'].filter(Boolean).join(' / '), 120);
      return finalStatus;
    }

    /* 图集容量不够：正文比「图片张数 × 150 字」长，硬发出去就是一篇被截断的内容。
     * 这类情况不猜、不截断 —— 停在人工确认，让用户决定补图还是精简正文。 */
    if (galleryMode && capInfo && capInfo.overflow > 0) {
      const msg = '正文 ' + (capInfo.total || bodyText.length) + ' 字，' + files.exists.length + ' 张图最多写 '
        + capInfo.capacity + ' 字，还有 ' + capInfo.overflow + ' 字写不进去；已阻止自动发布（补图或精简正文后再发）';
      step('校验结果', false, msg);
      finalStatus = 'need_confirm';
      finalMessage = msg;
      return finalStatus;
    }

    /* 图集封面（易车必填）：裁剪层 + 模板层两层弹窗都要点完，封面才会真的就位 */
    if (galleryMode) {
      const src = galleryCoverSource(content, files);
      if (src) await setGalleryCover(page, rule, src, { step, tmpDir: path.dirname(shot.abs) });
      else step('设置封面', false, '没有可用图片生成封面');
    }

    /* 图片传上去了、正文没写进去 → 发出去就是一组没有文案的图，撤回代价远高于停在这里。
     * 拟人输入把正文变成几分钟的连续动作，编辑区中途重挂就会漏段，必须单独拦一道。 */
    if (uploadOk && !descOk && bodyText) {
      step('校验结果', false, '正文未写入，已阻止发布（避免发出无文案作品）');
      finalStatus = 'need_confirm';
      finalMessage = '图片已上传，但正文没写进去，已阻止自动发布；浏览器窗口已保留；'
        + '可以在窗口里把正文补上后手动发布，或对该账号点重试';
      return finalStatus;
    }

    /* 10.5) 必选声明（搜狐号「创作声明 → *必选声明」默认不选，不勾发布会被拦）
     * 内容没显式声明时不替用户勾 —— 虚假声明比漏填严重，直接把提交拦下来转人工。 */
    let declNeedsChoice = false;
    try {
      const decl = await fillDeclaration(page, platform, {
        option: (content && content.declaration) || undefined,
        timeoutMs: 6000,
      });
      declNeedsChoice = !!decl.needsChoice;
      step('填写创作声明', !decl.found ? true : (decl.ok || decl.skipped),
        decl.found ? decl.detail : decl.detail + '（不阻断）');
    } catch (e) {
      step('填写创作声明', false, shortText('创作声明填写异常：' + e.message, 160));
    }
    /* 阶段边界 5/7：必选项（图文链目前只有创作声明这一项） */
    await stages.pass(ctx, 'required', { ok: true, detail:
      '创作声明' + (declNeedsChoice ? '需要人工选择' : '无需选择') });

    /* 11) fill：停在发布按钮前 */
    if (job.nativeSyncEnabled) {
      const sync = await require('./platform-sync').guard(job, item, page);
      step('核对同步计划', sync.ok, sync.ok ? '已按账号管理的关联表核对本次同步计划' : sync.reason);
      if (!sync.ok) { finalStatus = 'need_confirm'; finalMessage = sync.reason; return finalStatus; }
    }
    if (mode === PARSE_MODE.FILL) {
      /* 图集 / 文章型图文：填完顺手点「保存草稿」，内容就落在平台草稿箱里，
       * 用户后台看一遍直接提交。这一步同时等于让平台替我们做完整校验
       * （封面必填、正文字数、车系等），比 停在按钮前 有用得多。 */
      if (galleryMode || articleMode) {
        const draft = await saveGalleryDraft(page, { step });
        finalStatus = draft.ok ? 'success' : 'need_confirm';
        const filled = galleryMode ? '标题/图片说明/封面' : '标题/正文/正文配图/封面';
        finalMessage = draft.ok
          ? '已填好 ' + filled + '并保存为' + platform.name + '草稿：' + shortText(draft.detail, 80)
          : '已填好 ' + filled + '，但保存草稿未确认成功（' + shortText(draft.detail || '无提示', 80) + '），请人工确认';
        return finalStatus;
      }
      step('等待人工确认', true, '已上传图片并填好标题正文，未点击发布（fill 模式不提交）');
      finalStatus = 'need_confirm';
      finalMessage = '已上传图片并填好内容，待人工确认发布';
      return finalStatus;
    }

    /* 11.4) 风控闸门：页面出现验证码 / 滑块 / 限流提示就绝不点发布 */
    const riskHit = await require('./page-risk').detectPageRisk(page);
    if (riskHit && mode === PARSE_MODE.SUBMIT) {
      const tripped = require('./platform-risk').trip(platform.id, { reason: '图文发布页出现了 ' + riskHit + '', source: 'publish-image' });
      const msg = '平台要求验证（' + riskHit + '），已中止本次任务并冷却 ' + platform.name + '」至 ' + (tripped ? tripped.retryAt : '稍后');
      step('风控命中', false, msg);
      store.addLog(acc.id, 'publish-image', '[风控] ' + msg, 'error');
      finalStatus = 'need_confirm';
      finalMessage = msg;
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm', message: msg, steps,
        riskLimited: true, retryAt: tripped ? tripped.retryAt : null,
      });
      return finalStatus;
    }

    /* 阶段边界 6/7：点击发布 —— 断点主战场。
     * 放在提交前检查之前：选了「停在这一步」就绝不能走到点按钮那一段。
     * fill 模式上面已经 return 了，不会到这里。 */
    await stages.pass(ctx, 'submit', { ok: true, detail:
      '已到发布按钮前，未点击发布（图片 ' + (uploadOk ? '已上传' : '未上传') + ' / 正文 ' + (descOk ? '已填' : '未填') + '）' });

    /* 11.5) submit 前：创作声明没定就不发，避免以「无需声明」的名义替用户做虚假陈述 */
    if (mode === PARSE_MODE.SUBMIT && declNeedsChoice) {
      step('提交前检查', false, '创作声明未设置，已阻止自动发布');
      finalStatus = 'need_confirm';
      finalMessage = '未填完整，已阻止自动发布：创作声明未设置';
      return finalStatus;
    }

    /* 12) submit：点发布并尝试识别成功 */
    const submittedAt = new Date().toISOString();
    const knownExtIds = store.listContents({ accountId: acc.id }).map((c) => String(c.extId));
    const beforeUrl = page.url();
    /* 点发布前抓一次基线：图文页上「请上传」「必填」这类静态提示本来就写着。
     * 提交后 2.5s 采样时表单还在，会被 REJECTED_RE 当成"发布被拒"。 */
    const baselineText = await readBodyText(page);
    let clicked = false;
    try {
      const btn = await pickSelector(page, sel.submit);
      if (!btn) {
        step('点击发布', false, '未找到发布按钮');
      } else {
        if (job.nativeSyncEnabled) { store.updateJobItem(job.id, item.accountId, { syncSubmitAttemptedAt: new Date().toISOString() }); store.flush(); }
        receiptWatch = require('./publish-receipt').start(page, acc, job, item);
        require('./publish-receipt').track(job, item, { submittedAt, knownExtIds, expectedTexts: [titleText] });
        await clickElement(page, btn, { timeout: 20000 });
        clicked = true;
        step('点击发布', true, '已点击发布按钮');
      }
    } catch (e) {
      step('点击发布', false, shortText('点击失败：' + e.message, 160));
    }

    if (!clicked) {
      finalStatus = 'need_confirm';
      finalMessage = '图文已填好，但未找到/未点到发布按钮，请人工确认';
      return finalStatus;
    }

    /* 13) 回查：多轮采样，SPA 的成功提示/跳转常常晚于 6s
     * 判终态只认 waitPublishSettled 的 innerText + 统一词表结论：
     * 原来这里还有一段 `page.content()` + SUCCESS_TEXTS.indexOf 的兜底，
     * 而整页 HTML 源码里本来就含导航栏/历史作品列表的「已发布」，
     * 等于无条件判成功（既冗余又会导致误判）。已删除。*/
    const settled = await require('./publish').waitPublishSettled(page, { beforeUrl, timeoutMs: 32000, baselineText });
    const urlMoved = settled.urlChanged;
    // 能核验的平台才把"跳转"降级为待确认；不能核验的也不能当成功，一律转人工/自动核验
    let verifiable = false;
    try {
      verifiable = require('./auto-confirm').canVerify(acc.platform);
    } catch (e) {
      verifiable = false;
    }
    if (settled.state === 'rejected') {
      step('确认发布结果', false, '页面出现失败/拦截提示：' + shortText(settled.matched, 60));
      finalStatus = 'failed';
      finalMessage = '图文发布失败或被拦截：' + settled.matched;
    } else if (settled.state === 'success' || settled.state === 'reviewing') {
      const evidence = '页面确认：' + settled.matched;
      step('确认发布结果', true, evidence);
      finalStatus = 'success';
      finalMessage = '图文提交完成：' + evidence + '';
      store.updateJobItem(job.id, item.accountId, { platformStatus: settled.state === 'reviewing' ? 'reviewing' : 'submitted' });
    } else {
      /* 没拿到可判定文案。以前「URL 变了」在不能核验的平台上是直接判成功的 ——
       * 跳转不等于平台收稿（草稿箱、列表页、登录失效都会跳），
       * 现在统一转 need_confirm + 后台自动核验，与 lib/publish.js 的判定一致。 */
      step('确认发布结果', false,
        (urlMoved ? '提交后跳转到 ' + shortText(settled.url, 120) + '，' : '未捕获到成功提示，URL 未变化，') +
        '未捕获明确状态');
      finalStatus = 'need_confirm';
      finalMessage = verifiable
        ? '已点击发布，未捕获到明确成功提示，已转入后台自动核验'
        : '已点击发布，未捕获到明确成功提示，请到平台后台确认';
      if (verifiable) {
        try {
          const ok = require('./auto-confirm').register(job, item, {
            submittedAt,
            expectedTexts: [titleText],
            knownExtIds,
          });
          step('转入自动核验', ok, ok ? '任务结束后自动核对作品列表，命中即确认为已发布' : '标题为空，无法自动核验');
        } catch (e) {
          step('转入自动核验', false, shortText(e.message, 120));
        }
      }
    }
    /* 阶段边界 7/7：结果确认。
     * 已经点过发布且拿到明确结论时不停（停在这里没有意义，继续一次就是重复投稿）。
     * 只有页面没给出可判定文案（need_confirm）时才真的停 —— 那正是要人进后台看一眼的时刻。 */
    await stages.pass(ctx, 'verify', {
      ok: finalStatus !== 'failed',
      force: finalStatus === 'success',
      detail: (settled.state ? '识别为：' + settled.state + ' · ' : '') + (finalMessage || finalStatus),
    });
    return finalStatus;
  } catch (e) {
    /* 断点不是失败：先识别 StagePause，落到 paused（可继续）并保留页面，绝不写 error。
     * 顺序很关键 —— 落到下面的"判失败"分支，用户会在保留窗口里看到一条红色失败记录，
     * 而页面其实好端端停在发布按钮前。 */
    if (stages.isPause(e)) {
      const patch = stages.mapPauseToItem(e);
      try {
        store.updateJobItem(job.id, item.accountId, { pausedAt: patch.pausedAt });
      } catch (err) {
        // 落盘失败不改变结论：finally 里的终态写入才是兜底
      }
      step('阶段暂停', true, patch.message);
      finalStatus = 'paused';
      finalMessage = patch.message;
      return finalStatus;
    }
    // 单账号异常：只判自己失败，绝不中断整批。
    step('执行异常', false, shortText(e && e.message ? e.message : String(e), 200));
    finalStatus = 'failed';
    finalMessage = shortText(e && e.message ? e.message : String(e), 200);
    return finalStatus;
  } finally {
    if (receiptWatch) await receiptWatch.stop();
    /* 解锁条目占位：异常路径也必须放锁，否则该条目之后每次派发都会被自己挡住 */
    releaseItem(job.id, item.accountId);
    /* 先清掉本次流程留在页面上的 data-ah-* 锚点：残留属性是零成本可检测的工具指纹。
     * 必须吞错：页面已关闭 / context 崩掉时这一步会抛，抛出去会穿透 finally，
     * 后面的截图、关页、终态落库全被跳过 —— 条目就永远停在 running。 */
    if (page) {
      try {
        await require('./dom-marks').clearMarks(page);
      } catch (e) {
        // 清理失败不影响任务结果
      }
    }

    /* 无论成败都留一张现场图 */
    if (page) {
      const ok = await snapshot(page, shot.abs);
      store.updateJobItem(job.id, item.accountId, { screenshot: ok ? shot.rel : null });
      if (ok) steps.push({ name: '现场截图', ok: true, detail: shot.rel });
      else steps.push({ name: '现场截图', ok: false, detail: '截图失败（不影响任务结论）' });
    }

    /* 预览可关闭；填写和提交必须保留窗口供人工确认或继续操作（语义不变）。 */
    const shouldClose = !!(opened && !opened.reused && mode === PARSE_MODE.PREVIEW);
    if (shouldClose && acc) {
      await closePageQuietly(opened.page);
      const closed = await browser.close(acc.id).catch(() => false);
      steps.push({ name: '关闭浏览器', ok: true, detail: closed ? '已关闭（环境状态已保存）' : '浏览器未在运行' });
    } else if (mode === PARSE_MODE.PREVIEW && opened) {
      // 复用了已有会话时 shouldClose 为 false，但本次为预览新开的页仍要关，
      // 否则每跑一次预览就多留一张死页。
      const closed = await closePageQuietly(opened.page);
      steps.push({ name: '关闭预览页', ok: true, detail: closed ? '本次预览标签页已关闭（账号窗口保留）' : '预览标签页已不存在' });
    } else if (mode !== PARSE_MODE.PREVIEW && opened) {
      // 保留的是"最近一张"：更早的保留页已在本次开页前回收
      if (acc && !retained.has(acc.id) && opened.page) retained.retain(acc.id, opened.page);
      steps.push({ name: '保留窗口', ok: true, detail: '发布页面已保留，可人工确认或继续操作（同一账号只保留最近一张，上一轮的保留页已回收）' });
    }

    if (opened?.lease) require('./account-lease').release(opened.lease);
    const note = mode !== PARSE_MODE.PREVIEW && opened ? '（窗口已保留，可继续操作）' : '';
    /* 终态写入用 updateItemOrWarn：条目已不存在时 store 返回 null，
     * 原来这里静默丢掉 status/message，条目就永久停在 running。
     * finalize=false 表示这次派发被并发占位挡住，一个字都不能写。 */
    if (finalize) {
      updateItemOrWarn(store, job.id, item.accountId, {
        status: finalStatus,
        message: (finalMessage || '').slice(0, 300) + (finalStatus === 'failed' && note ? note : ''),
        steps: steps,
      });
    }
    if (acc && finalize) {
      const level = finalStatus === 'success' ? 'success' : finalStatus === 'failed' ? 'error' : 'info';
      store.addLog(acc.id, 'publish-image',
        '[图文/' + mode + '] ' + (finalMessage || finalStatus) + (item.platformName ? ' · ' + item.platformName : ''),
        level);
    }
  }
}

/* ---------------- 任务执行 ---------------- */

/**
 * 执行一个图文分发任务（不同平台并行、同平台逐个处理所有 pending 条目）。
 *
 * 只处理 status === 'pending' 的条目：重试只需把目标条目重置为 pending，
 * 已 success 的条目不会被二次发布（重复发布比失败更麻烦）。
 */
async function runImageJob(jobId, options = {}) {
  const job = store.getJob(jobId);
  if (!job) throw new Error('任务不存在：' + jobId);
  if (running.has(jobId)) return { ok: false, jobId, reason: '该任务正在执行中' };
  /* 分步断点：只有显式传 breakAt 才生效；未传是 null → 行为与改动前完全一致 */
  const breakAt = getStages().normalizeBreakAt(options && options.breakAt);

  running.add(jobId);
  try {
    const mode = MODES.has(job.mode) ? job.mode : PARSE_MODE.FILL;
    /* 已经终止的任务不许被翻回「进行中」：用户在"点了开始分发、引擎还没起来"
     * 的缝里点了刷新时，这里如果照样写 running，任务会一直挂在进行中。 */
    if (cancelledByUser(jobId)) return { ok: true, jobId, cancelled: true, processed: 0 };
    store.updateJob(jobId, { status: 'running', finishedAt: null, error: null });

    const queue = (job.items || []).filter((it) => it.status === 'pending');
    if (job.nativeSyncEnabled && mode !== PARSE_MODE.PREVIEW) {
      await require('./platform-sync').runItems(job, mode, queue, item => runItem(job, item, mode, { breakAt }));
    } else for (const item of queue) {
      // 串行：一个账号走完再走下一个
      await runItem(job, item, mode, { breakAt });
    }

    /* 用户中途点了刷新：终态已由 lib/job-cancel.js 写成 'cancelled'，
     * 这里再按条目结果收敛回 finished/failed 会把它盖掉。 */
    if (cancelledByUser(jobId)) return { ok: true, jobId, mode, cancelled: true, processed: queue.length };
    /* 按条目结果收敛任务终态（全失败 → failed；有成功有失败 → finished + summary）；
     * 有条目停在断点上 → paused。*/
    const after = store.getJob(jobId);
    const outcome = summarizeJobItems(after && after.items);
    /* 终态字面量写全：任务要么 finished，要么（全部条目硬失败时）failed，
     * 要么（有条目停在断点上时）paused。不把 outcome.status 直接透传，
     * 是为了让"这个任务只会收敛到哪几个状态"在源码里可读可查。
     * paused 不设 finishedAt：它没结束，只是停下来等人点「继续」。*/
    const patch = outcome.status === 'failed'
      ? { status: 'failed', finishedAt: new Date().toISOString() }
      : outcome.status === 'paused'
        ? { status: 'paused', finishedAt: null }
        : { status: 'finished', finishedAt: new Date().toISOString() };
    if (outcome.hasFailure || outcome.paused) {
      patch.summary = {
        success: outcome.success, failed: outcome.failed,
        needConfirm: outcome.needConfirm, paused: outcome.paused,
      };
    }
    const wrote = store.updateJob(jobId, patch);
    if (!wrote) console.error('[publish] 任务已不存在，状态未写入', jobId, patch.status);
    return {
      ok: true,
      jobId,
      mode,
      processed: queue.length,
      summary: (after && after.items || []).map((it) => ({ accountId: it.accountId, status: it.status, message: it.message })),
    };
  } catch (e) {
    /* 被终止的任务不写 failed：中止必然抛错（AbortError / 浏览器动作被拦），
     * 那不是失败，是用户让它停的。 */
    if (!cancelledByUser(jobId)) {
      const wrote = store.updateJob(jobId, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        error: shortText(e && e.message ? e.message : String(e), 500),
      });
      if (!wrote) console.error('[publish] 任务已不存在，状态未写入', jobId, 'failed');
    }
    throw e;
  } finally {
    running.delete(jobId);
  }
}

module.exports = { runImageJob, PARSE_MODE };
