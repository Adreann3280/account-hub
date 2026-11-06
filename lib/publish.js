'use strict';
/**
 * 一键分发执行引擎
 *
 * 目标：把"一条内容 → 多个平台账号"的执行过程变成可观测、可重试的并行任务。
 *
 * 三种模式（PARSE_MODE）：
 *   preview  只验证"发布页能打开 + 表单能定位"，不上传、不填、不提交（默认最安全的巡检）
 *   fill     上传视频 + 填标题正文，停在发布按钮前，等人工确认
 *   submit   真点发布按钮。注意：各平台 publish.verified 目前都是 false，
 *            选择器是按 UI 习惯写的候选，**首次跑请先用 preview/fill 校准**
 *
 * 设计约束（为什么这么写）：
 *   1. 有界并发：视频任务共享上传槽位，默认同时处理 3 个账号，同一账号仍按顺序处理
 *   2. 单账号异常绝不外溢：每个账号都在自己的 try/catch 里，失败只影响自己
 *   3. 步骤全量留痕：steps 里每一步都记 ok/detail，前端能直接展示"卡在哪一步"
 *   4. 截图兜底：无论成功失败都留一张现场图，便于事后复盘选择器是否失效
 *   5. 上传完成才继续：开始上传不算完成，失败/超时/状态不明时保留页面，不点击确认或发布
 */
const fs = require('fs');
const path = require('path');
const store = require('./store');
const browser = require('./browser');
const coverUpload = require('./cover-upload');
const { getPlatform } = require('./platforms');
const { enterPublishPage, routeMatches } = require('./publish-entry');
const { fillDeclaration } = require('./declaration');
const videoUploads = require('./video-upload-queue');
const { waitForUploadComplete } = require('./video-upload');
const coverResolve = require('../public/cover-resolve');

/**
 * 该平台这次用哪张封面。
 * 操作台的发布界面准备了竖版/横版两张（content.covers），按平台展示位分：
 * 抖音/视频号/快手等拿竖版，B 站/微博/头条等拿横版；人为指定（coverRoute）优先。
 * 老任务只有 content.cover，这里原样返回，行为不变。
 */
function resolveCoverFor(content, platformId) {
  const c = content || {};
  const covers = c.covers;
  if (!covers || (!covers.portrait && !covers.landscape)) {
    return { slot: '', cover: c.cover || null, fallback: false, meta: null };
  }
  return coverResolve.resolve(covers, platformId, c.coverRoute || {});
}

/**
 * 平台专属表单钩子：填完标题/正文后补齐该平台的必选项。
 * 微博的视频编辑页有「类型*（原创/二创）」和「内容声明*（下拉+确定）」，
 * 不补齐点发布会被平台拦下，所以单独抽模块（lib/weibo-form.js）。
 * 易车的视频表单有「*版权（原创/非原创）」，同样是必选且默认空着（lib/yiche-form.js）；
 * 它的「*添加内容声明」是标准单选组，走 lib/declaration.js 的统一通道。
 */
const PLATFORM_FORMS = {
  weibo: require('./weibo-form'),
  yiche: require('./yiche-form'),
};

const ROOT = path.resolve(__dirname, '..');

const PARSE_MODE = {
  PREVIEW: 'preview',
  FILL: 'fill',
  SUBMIT: 'submit',
};
const MODES = new Set(Object.keys(PARSE_MODE).map((k) => PARSE_MODE[k]));

/**
 * 提交后用于判断"到底发成功了没有"的页面文案。
 *
 * 判定顺序：失败 → 成功 → 审核中 → 未知。
 * **必须先判失败**：像"发布失败，请重试"这种文案里也含"发布"，先判成功会把它误判成发成功，
 * 后果是用户以为已发布、实际没发出去（比失败更糟）。
 * 反过来"提交成功，正在审核"会先命中成功正则 —— 这是有意为之：提交动作已经确定完成，
 * 审核只是平台后续流程，判 success 可以避免用户重试造成重复投稿。
 */
const REJECTED_RE = /转码(?:(?:发生|出现)(?:了)?)?(?:失败|错误|异常|出错)|视频解析失败|视频处理失败|发布失败|提交失败|上传失败|审核不通过|违规|不支持的内容|请上传|必填|不能为空|图片?尺寸|超出限制/;
const SUCCESS_RE = /发布成功|发表成功|提交成功|投稿成功|已发布|已提交|发布完成/;
const REVIEWING_RE = /审核中|正在审核|待审核|审核通过后/;

/**
 * 把一段页面正文归类成四种发布终态（纯函数，不依赖浏览器，可单测）
 * @param {string} text 页面可见文字
 * @returns {{state:'success'|'reviewing'|'rejected'|'unknown', matched:string}} matched 为命中的原文片段
 */
function classifyPublishText(text) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return { state: 'unknown', matched: '' };
  const hit = (re) => {
    const m = s.match(re);
    return m ? String(m[0]) : '';
  };
  let matched = hit(REJECTED_RE);
  if (matched) return { state: 'rejected', matched };
  matched = hit(SUCCESS_RE);
  if (matched) return { state: 'success', matched };
  matched = hit(REVIEWING_RE);
  if (matched) return { state: 'reviewing', matched };
  return { state: 'unknown', matched: '' };
}

/**
 * 点完发布后多轮采样页面状态（纯浏览器侧，不写库）。
 *
 * 固定等 6s 再读一次页面，在 SPA 上经常读到"还没刷新的编辑页"：
 * 内容其实已经发出去了，却因为没有成功文案被判成 need_confirm。
 * 这里改成边等边看，一旦出现明确状态（成功/审核/被拒）立刻收敛，
 * 全部采样都无结论才返回 unknown —— 由调用方转交后台作品列表核验。
 *
 * @param {import('playwright').Page} page
 * @param {{beforeUrl?:string, timeoutMs?:number, stepMs?:number}} options
 * @returns {Promise<{state:string, matched:string, text:string, url:string, urlChanged:boolean, samples:number, ms:number}>}
 */
async function waitPublishSettled(page, options = {}) {
  const timeoutMs = options.timeoutMs || 32000;
  const stepMs = options.stepMs || 2500;
  const beforeUrl = options.beforeUrl || page.url();
  const started = Date.now();
  let text = '';
  let url = beforeUrl;
  let samples = 0;
  let cls = { state: 'unknown', matched: '' };

  while (Date.now() - started < timeoutMs) {
    await page.waitForTimeout(stepMs).catch(() => {});
    samples += 1;
    try {
      text = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 4000) : ''));
    } catch (e) {
      text = '';
    }
    try { url = page.url(); } catch (e) { /* 页面已关闭时沿用上一次的 url */ }
    cls = classifyPublishText(text);
    if (cls.state !== 'unknown') break;
  }

  return {
    state: cls.state,
    matched: cls.matched,
    text,
    url,
    urlChanged: url !== beforeUrl,
    samples,
    ms: Date.now() - started,
  };
}

/**
 * 404 / 页面不存在 的标题特征。
 * 知乎把错误页标题写成「(13 封私信 / 36 条消息) 404 - 知乎」，URL 却原样保留，
 * 于是"地址没变"会被误认为"已经进到发布页"，再白等 25s 表单只得到含糊的选择器失效。
 */
const NOT_FOUND_RE = /(^|\D)404(\D|$)|页面不存在|页面走丢|网页不存在|该页面无法访问|not\s+found|page\s+not\s+found/i;

/**
 * 判定"当前打开的是不是视频发布页"（纯函数，可单测）
 *
 * 为什么需要：懂车号的视频任务曾打开 /profile_v2/publish/article（文章编辑器），
 * 视频文件找不到输入框，标题和正文却被当文章草稿填了进去 —— 视频没发出去、稿子还写错了。
 * 这类错误一旦发生，用户看到的只是"提交后状态不对"，很难定位，所以在**填任何字段之前**
 * 先用页面标题 + URL 判一次类型，明确是文章编辑器就立刻中止。
 *
 * 判定刻意保守：只有"有文章证据、且没有任何视频迹象"时才判 mismatch，
 * 避免平台把视频页标题写成"发布"之类笼统文案时被误杀。
 * 页面本身 404 时优先返回 kind='missing'，由调用方直接判"地址已失效"。
 *
 * @param {string} title 页面标题
 * @param {string} url 页面 URL
 * @returns {{mismatch:boolean, kind:'video'|'article'|'missing'|'unknown', detail:string}}
 */
function classifyPublishPage(title, url) {
  const t = String(title == null ? '' : title);
  const u = String(url == null ? '' : url);

  /* 第一优先：页面本身就打不开。平台换发布入口后旧地址会静默 404，
   * 这时谈"页面类型"没有意义，必须先把"地址已失效"这个结论抛出来。 */
  if (NOT_FOUND_RE.test(t)) {
    return {
      mismatch: true,
      kind: 'missing',
      detail: '页面标题「' + shortText(t, 30) + '」，发布页地址已失效（平台换了入口）· ' + shortText(u, 60),
    };
  }

  const articleEvidence = [];
  if (/文章发布|发布文章|图文发布|写文章|长文发布|文章编辑/.test(t)) articleEvidence.push('页面标题「' + shortText(t, 30) + '」');
  if (/publish\/article|graphic\/publish|type=imageText|type=news(?!\w)/i.test(u)) articleEvidence.push('URL 指向文章编辑器');

  const videoEvidence = [];
  if (/视频发布|发布视频|上传视频|视频投稿|视频上传|视频作品/.test(t)) videoEvidence.push('标题是视频编辑器');
  // B 站的投稿页标题只有「创作中心 - 哔哩哔哩…」，URL 是 /platform/upload/video/frame，
  // 以前 upload/video 既不算文章也不算视频，被判成"未识别"，白白丢掉一次校验机会
  if (/publish\/video|upload\/video|upload-video|type=video|addvideo/i.test(u)) videoEvidence.push('URL 指向视频编辑器');

  if (articleEvidence.length && !videoEvidence.length) {
    return {
      mismatch: true,
      kind: 'article',
      detail: articleEvidence.join('；') + '，但当前任务是视频发布（视频任务不能落在文章编辑器里）',
    };
  }
  if (videoEvidence.length) {
    return { mismatch: false, kind: 'video', detail: '视频发布页（' + videoEvidence.join('、') + '）' };
  }
  return {
    mismatch: false,
    kind: 'unknown',
    detail: '未识别出页面类型' + (t ? '（标题「' + shortText(t, 30) + '」）' : ''),
  };
}

// 正在执行的 jobId：防止前端连点"重试"把同一个任务跑成两份
const running = new Set();

/* ---------------- 保留页回收 ----------------
 * 填写/提交结束后刻意保留窗口供人工接手（产品行为，不动它）。
 * 但账号的持久化 context 是常驻的：每轮任务都往里追加一张带编辑器的页面，
 * 10 个账号跑 3 轮就是 30 个渲染进程 + 30 张页，最后 launchPersistentContext
 * 会报 Target closed，或者 profile 被上一个进程锁住。
 * 所以"保留"要有上限：同一账号只留最近一张，下一轮任务开新页前先回收上一张。
 */
const retainedPages = new Map(); // accountId -> Page
async function closePageQuietly(page) {
  if (!page || typeof page.close !== 'function') return false;
  try {
    if (typeof page.isClosed === 'function' && page.isClosed()) return false;
    await page.close();
    return true;
  } catch (e) {
    return false;
  }
}
async function releaseRetainedPage(accId) {
  const page = retainedPages.get(accId);
  if (!page) return false;
  retainedPages.delete(accId);
  await closePageQuietly(page);
  return true;
}

/* ---------------- 小工具 ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function shortText(s, max = 200) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/** 把任意 topics 输入（数组 / 逗号分隔字符串）规整成字符串数组 */
function parseTopics(input) {
  if (!input) return [];
  if (Array.isArray(input)) return input.map((t) => String(t).trim()).filter(Boolean);
  return String(input)
    .split(/[,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** 按平台话题写法生成 "#话题" / "#话题#" */
function formatTopics(list, style) {
  const rows = parseTopics(list)
    .map((t) => t.replace(/^#+/, '').replace(/#+$/, '').trim())
    .filter(Boolean);
  if (!rows.length) return '';
  return rows.map((t) => (style === 'hash-tight' ? '#' + t + '#' : '#' + t)).join(style === 'hash-tight' ? '' : ' ');
}

/* ---------------- 分平台内容微调（overrides） ---------------- */

// 这些键属于"平台规则"，可以直接交给 adapt 的第三个参数；title/desc/topics 不是规则键
const OVERRIDE_RULE_KEYS = [
  'titleMax', 'titleMin', 'descMax', 'topicMax', 'maxMB', 'maxSec', 'coverRatio', 'topicStyle', 'titleAsText', 'name',
];

const textOf = (v) => {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
};

/**
 * 取出某个平台的微调项：content.overrides = { [platformId]: { title?, desc?, topics? } }
 *
 * 注意 adapt() 只把 title/desc/topics 当作"上限"的简写（titleMax/descMax/topicMax），
 * 不会替换正文文字。所以真正的文字覆盖必须在**调 adapt 之前**换掉 base，
 * 这里把"文字覆盖"和"规则覆盖"分开返回，避免混淆。
 *
 * 没配微调时返回 used=false，调用方据此保持"原样适配"（与改造前完全一致）。
 */
function platformOverride(content, platformId) {
  const empty = { used: false, fields: [], title: '', desc: '', topics: [], rule: {} };
  try {
    const map = content && content.overrides;
    if (!map || typeof map !== 'object' || Array.isArray(map) || !platformId) return empty;
    const raw = map[platformId];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;

    const title = textOf(raw.title);
    const desc = textOf(raw.desc);
    const topics = raw.topics ? parseTopics(raw.topics) : [];
    const rule = {};
    for (const k of OVERRIDE_RULE_KEYS) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') rule[k] = raw[k];
    }

    const fields = [];
    if (title) fields.push('标题');
    if (desc) fields.push('正文');
    if (topics.length) fields.push('话题');
    if (!fields.length && Object.keys(rule).length) fields.push('规则');
    return { used: fields.length > 0, fields, title, desc, topics, rule };
  } catch (e) {
    return empty;
  }
}

/* ---------------- 内容适配（降级友好） ---------------- */

/**
 * 调并行开发的 lib/adapt.js 做平台化改写。
 * 适配模块可能还没就绪（或自身抛错），此时降级为"直接用原始文案"，
 * 绝不让"适配失败"变成"分发不可用"。
 *
 * @param {object} content  任务内容
 * @param {object} platform 平台对象（lib/platforms.js）
 * @param {object} [override] platformOverride() 的结果；省略则内部现算
 */
function safeAdapt(content, platform, override) {
  const ov = override || platformOverride(content, platform.id);
  const base = {
    // 有微调就用微调文字，没有就沿用原始文案（空 overrides 时与原行为逐字一致）
    title: ov.title || String((content && content.title) || ''),
    desc: ov.desc || String((content && content.desc) || ''),
    topics: ov.topics.length ? ov.topics.slice() : parseTopics(content && content.topics),
    // 封面提示要按"这个平台真正会收到的那张"算，否则竖版平台会拿横图比例报裁剪警告
    cover: resolveCoverFor(content, platform.id).cover || null,
  };
  try {
    const adapter = require('./adapt');
    if (adapter && typeof adapter.adapt === 'function') {
      const r = adapter.adapt(base, platform.id, ov.rule);
      if (r && typeof r === 'object') return r;
    }
  } catch (e) {
    // 适配模块缺失或抛错：静默降级，下面统一返回原始文案
  }
  return {
    platform: platform.id,
    platformName: platform.name,
    title: base.title,
    desc: base.desc,
    topics: base.topics,
    cover: base.cover,
    warnings: [{ level: 'warn', message: '适配模块未就绪，已直接使用原始标题与文案' }],
    blocked: false,
    titleTruncated: false,
    descTruncated: false,
    charCount: base.desc.length,
  };
}

/** 从 blocked 里取出第一条可读原因：兼容 true / {errors:[{message}]} / [{message}] 三种写法 */
function blockedReason(blocked, warnings) {
  if (blocked && typeof blocked === 'object') {
    const list = Array.isArray(blocked) ? blocked : blocked.errors || blocked.reasons || [];
    const first = Array.isArray(list) && list.length ? list[0] : null;
    if (first) {
      if (typeof first === 'string') return first;
      if (first.message) return String(first.message);
      if (first.msg) return String(first.msg);
    }
    if (blocked.message) return String(blocked.message);
  }
  if (typeof blocked === 'string' && blocked) return blocked;
  // 适配模块把"为什么不能发"写在 warnings 的 error 条目里，blocked 只给一个 true
  const warn = (Array.isArray(warnings) ? warnings : []).find(
    (w) => w && typeof w === 'object' && (w.level === 'error' || w.level === 'fatal')
  );
  if (warn && warn.message) return String(warn.message);
  return '内容未通过该平台规则校验';
}

/* ---------------- 页面操作原语 ---------------- */

/**
 * 按候选选择器列表，返回第一个"存在且可见"的 Locator；全不命中返回 null。
 * 只用于可见的普通控件（标题、正文、发布按钮）。
 */
async function pickSelector(page, list, { editable = false } = {}) {
  const selectors = Array.isArray(list) ? list : [];
  for (const sel of selectors) {
    if (!sel) continue;
    try {
      const matches = page.locator(sel);
      const count = await matches.count();
      for (let i = 0; i < count; i++) {
        const loc = matches.nth(i);
        if (!(await loc.isVisible().catch(() => false))) continue;
        if (editable && loc.isEditable && !(await loc.isEditable().catch(() => false))) continue;
        return loc;
      }
    } catch (e) {
      // 非法选择器 / 页面正在跳转，继续试下一个
    }
  }
  return null;
}

/**
 * 找文件输入框：先按平台候选级联，再退化为"页面上第一个 input[type=file]"。
 * 注意：**不能要求可见**——各平台的文件框基本都是 display:none，靠 label 触发点击，
 * 但 Playwright 的 setInputFiles 对隐藏 input 同样有效，所以这里只要求"已挂载"；
 * 同时候选里如果同时存在可见和隐藏的，优先用可见的那个（更接近真实交互）。
 */
async function pickFileInput(page, list, opts) {
  const selectors = Array.isArray(list) ? list : [];
  const skipImageOnly = !!(opts && opts.skipImageOnly);
  const isImageOnly = async (loc) => {
    try {
      const accept = await loc.evaluate((el) => String(el.getAttribute('accept') || '').toLowerCase());
      if (!accept) return false;
      const hasVideo = /video|\.(mp4|mov|m4v|avi|mkv|flv|webm)/.test(accept);
      const hasImage = /image|\.(jpe?g|png|webp|bmp|gif)/.test(accept);
      return hasImage && !hasVideo;
    } catch (e) {
      return false;
    }
  };
  const trySelector = async (sel) => {
    try {
      const all = page.locator(sel);
      const n = await all.count();
      if (!n) return null;
      let fallback = null;
      for (let i = 0; i < n; i++) {
        const loc = all.nth(i);
        // 传视频时不能退化成封面框（accept 只有 image），否则视频会塞进封面框
        if (skipImageOnly && (await isImageOnly(loc))) continue;
        if (await loc.isVisible().catch(() => false)) return loc;
        if (!fallback) fallback = loc;
      }
      return fallback;
    } catch (e) {
      return null;
    }
  };

  for (const sel of selectors) {
    if (!sel) continue;
    const loc = await trySelector(sel);
    if (loc) return { locator: loc, selector: sel, heuristic: false };
  }
  // 启发式兜底：平台把文件框换了结构，只要页面上还有 file input 就还能救
  const any = await trySelector('input[type=file]');
  if (any) return { locator: any, selector: 'input[type=file]（启发式）', heuristic: true };
  return null;
}

/**
 * 视频输入框候选（按可信度排序）
 *
 * 为什么不能只"取第一个可见框"（2026-11-04 B 站实测）：
 *   投稿页 landing 上有 3 个 file 框 ——
 *     #0 隐藏、上下文「点击上传或将视频拖拽到此区域」，**塞文件才会真的开始上传**；
 *     #1 可见、name=buploader，是分P/合集的装饰框，塞文件页面毫无反应；
 *     #2 accept=.txt，字幕导入。
 *   旧逻辑"优先可见"正好选中 #1，于是日志写「已提交 via input[type=file]」，
 *   平台侧却什么都没有 —— 这就是"B 站视频没能上传"的根因。
 *
 * 现在的判据（与"可见"无关）：
 *   - accept 必须是视频（或空）；只收 .txt/.zip 这类非媒体的一律剔除；
 *   - 上下文里出现「点击上传 / 拖拽 / 上传视频」加权重；
 *   - 上下文里出现「更换视频 / 添加视频 / 添加分P / 重新上传/替换视频」降权（那是传完之后的入口）。
 */
async function pickVideoCandidates(page, list) {
  const selectors = (Array.isArray(list) ? list : []).filter(Boolean);
  const seen = new Set();
  const out = [];
  const collect = async (sel, fromPlatform) => {
    let n = 0;
    try { n = await page.locator(sel).count(); } catch (e) { return; }
    for (let i = 0; i < n; i += 1) {
      const loc = page.locator(sel).nth(i);
      let info;
      try { info = await loc.evaluate(videoInputInfo); } catch (e) { continue; }
      const key = info.sig;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!info.isVideo) continue;
      let score = info.score;
      if (fromPlatform) score += 2; // 平台配置的选择器本身更可信
      out.push({ locator: loc, selector: sel, score, info, heuristic: !fromPlatform });
    }
  };
  for (const sel of selectors) await collect(sel, true);
  // 启发式兜底：平台换了结构，只要页面上还有像视频的 file 框就还能救
  await collect('input[type=file]', false);
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** 在页面里跑：判断一个 file input 是不是"视频上传入口"，并打分（必须自包含） */
function videoInputInfo(el) {
  const accept = String(el.getAttribute('accept') || '').toLowerCase().replace(/\s+/g, '');
  const hasVideo = /video|\.(mp4|mov|m4v|avi|mkv|flv|webm|wmv|ts|m2ts|mpeg4)/.test(accept);
  const hasImage = /image|\.(jpe?g|png|webp|bmp|gif)/.test(accept);
  let ctx = '';
  let node = el.parentElement;
  for (let d = 0; d < 5 && node; d += 1, node = node.parentElement) {
    const t = String(node.innerText || '').replace(/\s+/g, ' ').trim();
    if (t) { ctx = t.slice(0, 200); break; }
  }
  let score = 0;
  if (hasVideo) score += 12;
  if (!accept) score += 4; // 没写 accept 的框可能是任意媒体，按可尝试处理
  if (/点击上传|拖拽|拖到此|拖入|上传视频|上传文件|添加视频\s*$/u.test(ctx)) score += 10;
  if (/更换视频|重新上传|替换视频|添加分P|添加视频/.test(ctx)) score -= 8;
  if (/字幕|弹幕|封面|cover|图片|image/i.test(ctx)) score -= 10;
  const isVideo = hasVideo || (!accept && !hasImage);
  const sig = [el.id || '', el.name || '', accept, String(el.className || '')].join('|');
  return { score, isVideo: !!isVideo, hasVideo, hasImage, accept, ctx, sig };
}

/**
 * 提交文件后校验"平台真的开始收了"。
 * 只看 setInputFiles 不抛错是不够的：B 站把文件塞进装饰框时一点异常都没有。
 *
 * 而且**不能只靠页面文字**（2026-11-04 微博实测）：
 *   微博上传视频时页面文案一个字都不变（没有"上传中"、没有文件名、没有进度条），
 *   但网络层已经在往 fileplatform 分片上传了。旧实现只扫 innerText，
 *   15s 后判定"平台无反应"，于是把一条正在正常上传的视频报成失败并放弃整个平台。
 * 所以现在有三路证据：① 上传类网络请求（最灵敏）② 进度文案 ③ 文件名出现。
 *
 * @param {string} fileName
 * @param {number} timeoutMs
 * @param {{hits:string[]}} [probe] watchUploadRequests() 的返回值
 * @returns {Promise<{ok:boolean, evidence:string}>}
 */
async function waitUploadStarted(page, fileName, timeoutMs = 20000, probe = null) {
  const base = String(fileName || '').replace(/\.[^.]+$/, '').slice(0, 24);
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    if (probe && probe.hits && probe.hits.length) {
      return { ok: true, evidence: '已发出上传请求（' + probe.hits[0] + '）' };
    }
    let text = '';
    for (const frame of page.frames()) {
      try {
        const t = await frame.evaluate(() => (document.body ? document.body.innerText : ''));
        if (t) text += ' ' + t;
      } catch (e) { /* 跨域帧忽略 */ }
    }
    text = text.replace(/\s+/g, ' ');
    const hit = /上传中|正在上传|已经上传|上传完成|上传成功|解析中|转码中|上传速度|剩余时间|\d+(?:\.\d+)?MB\s*\/\s*\d+(?:\.\d+)?MB/i.exec(text);
    if (hit) return { ok: true, evidence: hit[0] };
    if (base && text.indexOf(base) >= 0) return { ok: true, evidence: '页面已出现文件名' };
    last = text.slice(0, 60);
    await page.waitForTimeout(1000);
  }
  return { ok: false, evidence: last };
}

/** 上传类请求的特征（用于在没有进度 UI 的平台上判断"平台已经在收文件了"） */
const UPLOAD_URL_RE = /(fileplatform|upload\.json|upload\/fragment|upload\/complete|upload\/resume|multipart|chunk|oss|kodo|tos-|cos\.ap)/i;

/**
 * 监听页面发出的"上传类"请求。
 * 必须在提交文件**之前**开始监听，否则会漏掉第一包。
 * @returns {{hits:string[], stop:Function}}
 */
function watchUploadRequests(page) {
  const hits = [];
  const onRequest = (req) => {
    try {
      if (req.method() === 'GET') return;
      const url = String(req.url() || '');
      if (!UPLOAD_URL_RE.test(url)) return;
      const short = url.replace(/^https?:\/\//, '').split('?')[0].slice(0, 70);
      if (hits.indexOf(short) < 0) hits.push(short);
    } catch (e) { /* 单个请求解析失败不影响结论 */ }
  };
  try { page.on('request', onRequest); } catch (e) { /* 页面可能已关闭 */ }
  return {
    hits,
    stop() {
      try { page.off('request', onRequest); } catch (e) { /* 忽略 */ }
    },
  };
}

/**
 * 拖拽上传：把文件"真的拖进"页面
 *
 * 为什么需要这条通道（2026-11-04 微博 weibo.com/upload/channel 实测）：
 *   页面上确实有一个 input[type=file]（accept 含 video），setInputFiles 之后
 *   fileplatform 会收到分片、接口全部 200 —— 但页面**永远停在"上传视频"落地页**，
 *   标题框/正文框/发布按钮一个都不出现，等于"传了但没法发"。
 *   换成 CDP Input.dispatchDragEvent 派发真实 dragEnter/dragOver/drop 后，
 *   2 秒内就展开完整编辑表单。也就是说这个页面只认 drop 事件。
 *
 * @returns {Promise<{ok:boolean, detail:string, at?:{x:number,y:number}}>}
 */
async function dropFileOnPage(page, targetSelectors, filePath) {
  const list = (Array.isArray(targetSelectors) ? targetSelectors : [targetSelectors]).filter(Boolean);
  let box = null;
  let used = '';
  for (const sel of list) {
    try {
      const loc = page.locator(sel).first();
      if (!(await loc.count())) continue;
      const b = await loc.boundingBox();
      if (!b || b.width < 4 || b.height < 4) continue;
      box = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
      used = sel;
      break;
    } catch (e) { /* 继续下一个候选 */ }
  }
  if (!box) {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    box = { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
    used = '视口中心（未命中平台声明的拖拽区）';
  }

  try {
    const cdp = await page.context().newCDPSession(page);
    const data = { items: [], files: [filePath], dragOperationsMask: 1 };
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: box.x, y: box.y, data });
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: box.x, y: box.y, data });
    await page.waitForTimeout(250);
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: box.x, y: box.y, data });
    return { ok: true, detail: '已拖入 ' + used, at: box };
  } catch (e) {
    return { ok: false, detail: '拖拽派发失败：' + String(e.message || e).slice(0, 120) };
  }
}


/** 等待可编辑字段，并在上传结束后的 SPA 重建期间重新定位重试。 */
async function fillEditorField(page, selectors, text, timeoutMs = 45000) {
  const started = Date.now();
  let lastError = null;
  do {
    if (page.isClosed && page.isClosed()) throw new Error('编辑页面已关闭');
    const field = await pickSelector(page, selectors, { editable: true });
    if (field) {
      try {
        // fill also supports contenteditable. Replacement makes retries idempotent.
        await field.fill(text, { timeout: Math.max(1, Math.min(10000, timeoutMs - (Date.now() - started))) });
        // Upload completion can rebuild the editor just after input. Verify
        // the newly resolved field, rather than trusting a detached old node.
        await page.waitForTimeout(250);
        const current = await pickSelector(page, selectors, { editable: true });
        const actual = current && await current.evaluate(el =>
          /^(INPUT|TEXTAREA)$/.test(el.tagName) ? el.value : el.innerText);
        const normalize = value => String(value == null ? '' : value).replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trim();
        if (current && normalize(actual) === normalize(text)) return 'fill';
        lastError = new Error('编辑区重新挂载或内容未保留，正在重试填写');
      } catch (error) {
        lastError = error;
      }
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(1000, remaining));
  } while (Date.now() - started < timeoutMs);
  throw lastError || new Error('等待标题/正文输入框可编辑超时');
}

/** 截图，失败忽略（截图失败不该影响任务结论） */
async function snapshot(page, absPath) {
  try {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    await page.screenshot({ path: absPath, timeout: 20000, fullPage: false });
    return true;
  } catch (e) {
    return false;
  }
}

/** 截图落盘路径：data/uploads/<jobId>/<accountId>.png，返回相对项目根的正斜杠路径 */
function shotPath(jobId, accountId) {
  const abs = path.join(store.DATA_DIR, 'uploads', String(jobId), String(accountId) + '.png');
  return { abs, rel: path.relative(ROOT, abs).replace(/\\/g, '/') };
}

/* ---------------- 正文组装 ---------------- */

/**
 * 组装要写进正文框的完整文本。
 * 适配器已经把标题/正文/话题按平台规则改写过，这里只负责"拼一句人话"：
 *   - titleAsText 的平台（如微博）没有独立标题框，标题必须并进正文首行
 *   - 话题按平台写法追加；若适配器已把它们写进正文，则不重复追加
 */
function composeBody(adapted, platform) {
  const pub = platform.publish || {};
  const desc = String(adapted.desc || '').trim();
  const title = String(adapted.title || '').trim();

  const parts = [];
  // adapt 对 titleAsText 的平台通常已把标题并进 desc 首行，这里避免重复拼接
  if (pub.titleAsText && title && !desc.startsWith(title)) parts.push(title);
  if (desc) parts.push(desc);

  // 只追加"正文里还没出现"的话题：适配器常已把话题写进正文，重复追加会被平台当成两个话题
  const topicNames = parseTopics(adapted.topics).map((t) => t.replace(/^#+/, '').replace(/#+$/, ''));
  const missing = topicNames.filter((t) => desc.indexOf(t) < 0);
  const topicsLine = formatTopics(missing, pub.topicStyle || 'hash');
  if (topicsLine) parts.push(topicsLine);

  let text = parts.join('\n\n').trim();
  // titleAsText 时标题是原样并入的，总长必须再由正文上限兜一次（视频号描述 1000 字）
  if (pub.titleAsText && pub.descMax > 0 && Array.from(text).length > pub.descMax) {
    text = Array.from(text).slice(0, pub.descMax).join('');
  }
  return text;
}

/** 一组候选选择器里，命中数量最多的那个（0 表示都没命中） */
async function countSelectors(page, list) {
  let total = 0;
  for (const s of Array.isArray(list) ? list : []) {
    if (!s) continue;
    total = Math.max(total, await page.locator(s).count().catch(() => 0));
  }
  return total;
}

/** preview 模式：只探测表单结构，不上传不填写 */
async function probeForm(page, platform) {
  const sel = (platform.publish && platform.publish.selectors) || {};
  const titleCount = await countSelectors(page, sel.title);
  const descCount = await countSelectors(page, sel.desc);
  const files = await page.locator('input[type=file]').count().catch(() => 0);
  const submitCount = await countSelectors(page, sel.submit);
  return { files, titleCount, descCount, submitCount };
}

/**
 * 轮询等待"真正的编辑区"（标题/正文框）挂载。
 *
 * 与 waitForForm 的区别：waitForForm 把文件输入框也算作"表单已就绪"，
 * 而视频平台的上传页一开始就只有 file input，标题/简介要等视频解析完才渲染出来。
 * 懂车号就是这种结构：只看 files 会立刻返回"就绪"，然后标题填了个空。
 *
 * 只数**可见**的框：微博点完封面「完成」后浏览器还要"裁切处理中"5~8s，
 * 这期间标题/正文框已经在 DOM 里（count>0）但被裁剪视图盖着想点也点不到，
 * 按 count 判会误报"编辑区就绪"，接着填就全失败。
 */
async function waitForEditor(page, platform, timeoutMs = 120000, required = {}) {
  const pub = platform.publish || {};
  const sel = pub.selectors || {};
  const needsTitle = required.title !== false && !pub.titleAsText && (sel.title || []).length > 0;
  const needsDesc = required.desc !== false && !pub.noDesc;
  const started = Date.now();
  let titleCount = 0, descCount = 0;
  do {
    if (page.isClosed && page.isClosed()) break;
    titleCount = await pickSelector(page, sel.title, { editable: true }) ? 1 : 0;
    descCount = await pickSelector(page, sel.desc, { editable: true }) ? 1 : 0;
    if ((!needsTitle || titleCount) && (!needsDesc || descCount)) {
      return { ready: true, titleCount, descCount, ms: Date.now() - started };
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(1000, remaining));
  } while (Date.now() - started < timeoutMs);
  return { ready: false, titleCount, descCount, ms: Date.now() - started };
}

/**
 * 轮询等待表单挂载完成。SPA 的编辑器经常在 5~20s 才渲染出来，
 * 固定 sleep 会截到白屏，把"页面慢"误判成"选择器失效"。
 *
 * SPA 冷启动还会直接渲染失败页（2026-11-04 快手实测：直连发布页
 * 有概率显示「应用加载失败，请刷新重试」，页面里一个 file 框都没有）。
 * 这种不是选择器问题，也不是账号问题，刷一次就好 —— 所以这里加一次
 * 自动 reload 重试，并把"是否重载过"回传给调用方写进步骤里。
 */
async function waitForForm(page, platform, timeoutMs = 25000) {
  const t0 = Date.now();
  let last = { files: 0, titleCount: 0, descCount: 0, submitCount: 0 };
  const loop = async (budget) => {
    const start = Date.now();
    while (Date.now() - start < budget) {
      last = await probeForm(page, platform);
      const total = last.files + last.titleCount + last.descCount;
      if (total > 0) return total;
      await page.waitForTimeout(1500);
    }
    return 0;
  };

  let total = await loop(timeoutMs);
  let reloaded = false;

  if (!total) {
    const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    if (/应用加载失败|页面加载失败|请刷新重试|网络异常[，,]?\s*请|load failed/i.test(String(text))) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      reloaded = true;
      total = await loop(Math.min(timeoutMs, 20000));
    }
  }
  return { counts: last, total, ms: Date.now() - t0, reloaded };
}

/**
 * 处理平台的「未发布草稿」弹窗（快手：还有上次未发布的视频，是否继续编辑？）
 *
 * 默认点「放弃」开一个新任务：
 *   「继续编辑」会把草稿的标题/正文/封面/声明整套带出来，本次内容再 insertText 进去
 *   就和旧文案混在一起了（实测一条描述里出现两版内容），属于"发出去才发现串稿"的事故。
 * 放弃不掉时退回「继续编辑」，并明确告诉用户这次是在旧草稿上改的。
 * @returns {Promise<string>} 处理说明（空串 = 本页没有这个弹窗）
 */
async function handleDraftDialog(page, platform) {
  const cfg = platform && platform.publish && platform.publish.draftDialog;
  if (!cfg || !cfg.text) return '';
  const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
  if (!text || text.indexOf(cfg.text) < 0) return '';

  const clickText = async (label) => {
    if (!label) return false;
    const btn = page.getByText(label, { exact: true }).first();
    if (!(await btn.count().catch(() => 0))) return false;
    await btn.click({ timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1500);
    return true;
  };

  if (await clickText(cfg.discard || '放弃')) {
    return '检测到上次未发布的草稿，已点「' + (cfg.discard || '放弃') + '」开新的发布任务（旧草稿已丢弃）';
  }
  if (await clickText(cfg.resume || '继续编辑')) {
    return '检测到未发布草稿，未能点「放弃」，已点「' + (cfg.resume || '继续编辑') +
      '」进入编辑区 —— 旧草稿的文案可能仍在，请核对后再发布';
  }
  return '检测到未发布草稿，但没找到「放弃/继续编辑」按钮（需人工处理）';
}

/* ---------------- 单账号执行 ---------------- */

async function runItem(job, item, mode) {
  const steps = [];
  // 每加一步就落盘，前端轮询能看到"正在做第几步"
  const flush = () => store.updateJobItem(job.id, item.accountId, { steps: steps.slice() });
  const step = (name, ok, detail) => {
    steps.push({ name, ok: !!ok, detail: detail || '' });
    flush();
  };

  const content = job.content || {};
  let videoPath = content.video && content.video.path ? content.video.path : '';
  let uploadVideo = content.video;
  // 封面要等拿到平台才知道用哪张（竖版 / 横版），先留空，1) 之后按平台解析
  let coverPath = '';
  let coverInfo = content.cover || null;
  const shot = shotPath(job.id, item.accountId);
  let opened = null;
  let page = null;
  let acc = null;
  let finalStatus = 'failed';
  let finalMessage = '';

  store.updateJobItem(job.id, item.accountId, { status: 'running', message: '开始处理', steps: [], screenshot: null });

  try {
    /* 1) 账号与平台 */
    acc = store.getAccount(item.accountId);
    if (!acc) {
      step('读取账号', false, '账号已删除，跳过');
      finalStatus = 'skipped';
      finalMessage = '账号已删除';
      return finalStatus;
    }
    const platform = getPlatform(acc.platform);
    if (platform && platform.publishingMode === 'manual') {
      finalStatus = 'need_confirm';
      finalMessage = platform.publishingNotice;
      store.updateJobItem(job.id, item.accountId, { manualPublishing: true, autoConfirm: null });
      step('转为人工发布', true, finalMessage);
      return finalStatus;
    }
    // 星车场这类「后台有开放接口」的平台走 HTTP 引擎：不启浏览器，步骤与落盘由下面的 finally 统一处理。
    // 放在 publish.url 校验之前，因为 API 平台不依赖发布页地址。
    if (platform && platform.engine === 'xccqc-api') {
      const r = await require('./publish-xccqc').runItem(job, item, mode, platform, step);
      finalStatus = r.status || 'failed';
      finalMessage = r.message || '';
      if (r.extId) store.updateJobItem(job.id, item.accountId, { extId: r.extId });
      return finalStatus;
    }
    if (!platform || !platform.publish || !platform.publish.url) {
      step('读取平台规则', false, '平台「' + (item.platformName || item.platform || '未知') + '」未配置发布页');
      finalStatus = 'skipped';
      finalMessage = '该平台暂不支持分发';
      return finalStatus;
    }
    step('读取平台规则', true,
      platform.name + ' · 标题≤' + platform.publish.titleMax + ' 字 / 正文≤' + platform.publish.descMax +
      ' 字 · 发布规则' + (platform.publish.verified ? '已实测' : '未实测（选择器为候选，建议先跑 preview 校准）'));

    /* 1.5) 封面按平台分槽取：横竖两张在操作台统一准备，这里只决定用哪一张 */
    const pickedCover = resolveCoverFor(content, platform.id);
    coverInfo = pickedCover.cover || coverInfo;
    coverPath = coverInfo && coverInfo.path ? coverInfo.path : '';
    if (content.covers && (content.covers.portrait || content.covers.landscape)) {
      const slotName = pickedCover.slot ? coverResolve.SLOT_META[pickedCover.slot].name : '未准备';
      step('选择封面', true,
        slotName + (pickedCover.slot ? ' ' + coverResolve.SLOT_META[pickedCover.slot].ratio : '') +
        (pickedCover.fallback ? '（平台偏好的方向没有图，用这张兜底，可能被平台裁切）' : ''));
    }

    /* 2) 内容适配（先按平台微调覆盖文字，再交给适配器裁切） */
    const ov = platformOverride(content, platform.id);
    if (ov.used) {
      const parts = [];
      if (ov.title) parts.push('标题 ' + ov.title.length + ' 字');
      if (ov.desc) parts.push('正文 ' + ov.desc.length + ' 字');
      if (ov.topics.length) parts.push('话题 ' + ov.topics.length + ' 个');
      if (!parts.length) parts.push('仅调整平台规则');
      step('应用平台微调', true,
        ov.fields.join('/') + '已按该平台自定义覆盖（' + parts.join(' / ') + '）');
    }

    const adapted = safeAdapt(content, platform, ov);
    if (adapted.blocked) {
      const reason = blockedReason(adapted.blocked, adapted.warnings);
      step('内容适配', false, reason);
      finalStatus = 'failed';
      finalMessage = shortText(reason, 120);
      return finalStatus;
    }
    const warnList = Array.isArray(adapted.warnings) ? adapted.warnings : [];
    step('内容适配', true,
      '标题 ' + String(adapted.title || '').length + ' 字 / 正文 ' + String(adapted.desc || '').length + ' 字' +
      (adapted.titleTruncated ? ' / 标题已截断' : '') +
      (adapted.descTruncated ? ' / 正文已截断' : '') +
      (ov.used ? ' / 已含平台微调' : '') +
      (warnList.length ? ' / 提示 ' + warnList.length + ' 条' : ''));

    /* 2.5) 素材规格闸门：视频与封面按本平台规格校验，封面裁剪提示不作为同向硬限制。
     * 建任务时已经拦过一道，这里再拦是因为：定时任务、单账号重试、旧任务里的素材
     * 都可能在执行时才被换掉或过期，最后一道闸必须自己判一次，绝不能"上传了再说"。 */
    if (content.contentType !== 'imageText' && content.contentType !== 'article') {
      try {
        const check = require('./media-spec').validateContent(content, platform);
        const mediaErrs = check.errors || [];
        if (mediaErrs.length) {
          const first = mediaErrs[0];
          store.updateJobItem(job.id, item.accountId, { mediaErrors: mediaErrs });
          step('素材规格校验', false,
            '[' + first.type + '] ' + first.reason + '｜涉及文件：' + (first.fileName || '—') +
            '｜修正要求：' + first.fix +
            (mediaErrs.length > 1 ? '｜另有 ' + (mediaErrs.length - 1) + ' 项问题' : ''));
          finalStatus = 'failed';
          finalMessage = '规格不符已阻止发送：' + shortText(first.type + ' · ' + first.reason, 140);
          return finalStatus;
        }
        const mediaWarns = check.warnings || [];
        step('素材规格校验', true,
          '视频 ' + (check.video && (check.video.description || '尺寸未知') || '未提供') +
          ' · 封面 ' + (check.cover && (check.cover.description || '尺寸未知') || '未提供') +
          (mediaWarns.length ? ' · 提示 ' + mediaWarns.length + ' 项（不阻断）' : ' · 与 ' + platform.name + ' 规格一致'));
      } catch (e) {
        // 校验自身出错不能变成"发不出去"，降级为提示
        step('素材规格校验', true, '校验模块异常，已放行：' + shortText(e.message, 120));
      }
    }

    // 汽车之家单独使用本地兼容副本；共享任务中的原视频仍供其它平台使用。
    if (platform.id === 'autohome' && mode !== PARSE_MODE.PREVIEW) {
      step('汽车之家视频预检', true, '正在本地检查并生成兼容版，完成前不会上传（原视频保留）');
      try {
        uploadVideo = await require('./autohome-video').prepareVideo(videoPath,
          path.join(store.DATA_DIR, 'video-compat', 'autohome'));
        videoPath = uploadVideo.path;
        step('汽车之家兼容处理', true,
          (uploadVideo.reused ? '兼容副本复检通过' : '已生成兼容副本并通过完整解码检查') +
          ' · MP4 / H.264 / AAC（有音轨时）/ 8bit yuv420p / 30fps · ' +
          uploadVideo.width + '×' + uploadVideo.height + ' · ' + uploadVideo.sizeMB + 'MB');
      } catch (e) {
        step('汽车之家视频预检', false, e.message);
        finalMessage = '视频预检未通过，已阻止上传：' + shortText(e.message, 180);
        return finalStatus;
      }
    }

    /* 3) 预览可后台运行；填写与提交使用可见窗口供人工继续操作。
     * entryWarmup 的平台（搜狐号）先落首页：SPA 冷启动直接打开发布页会被路由守卫打回首页。 */
    const headless = mode === PARSE_MODE.PREVIEW;
    const entryUrl = platform.entryWarmup ? platform.homeUrl || platform.publish.url : platform.publish.url;
    // 上一轮留给人工确认的那张页先回收，再开新页：句柄数量因此有上限（每账号 1 张）
    if (!headless) await releaseRetainedPage(acc.id);
    const r = await browser.open(acc, { headless, newPage: true, url: entryUrl });
    opened = r;
    page = r.page;
    if (!headless && page) retainedPages.set(acc.id, page);
    await sleep(1200);
    step('打开浏览器', true,
      (r.reused ? '复用已有窗口' : '新开' + (headless ? '无头' : '有头') + '窗口') + ' → ' + entryUrl);

    /* 4) 登录态必须先过：未登录时后面所有操作都是白做 */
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

    /* 4.5) 进入发布页：验证路由**真的**停在发布页上。
     * 搜狐号的 Vue 路由守卫会把冷启动的发布页重定向回「我的内容」，
     * 此时页面里仍有 input[placeholder*="标题"]（列表筛选框），
     * 后面会出现"表单已就绪"却什么都填不进去的假成功，必须在这里拦下。 */
    const route = await enterPublishPage(page, platform, platform.publish.url);
    step('进入发布页', route.ok,
      route.ok
        ? route.via + ' · ' + shortText(page.url(), 90)
        : '发布页未打开，当前停在 ' + shortText(page.url(), 90));
    if (!route.ok) {
      finalStatus = 'failed';
      finalMessage = '未能进入发布内容界面（页面停在 ' + shortText(page.url(), 90) + '）';
      return finalStatus;
    }

    /* 5) 等页面稳定：SPA 的编辑器是异步挂载的，固定等待很容易"截到白屏"，改成轮询等表单出现 */
    await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    /* 5.1) 先确认"发布页本身存在"。
     * 平台改发布入口后旧地址会静默 404（知乎 /creator/video/upload 就是这样），
     * URL 不变、路由校验也通过，再等 25s 表单只会得到含糊的"选择器失效"，
     * 既白等又误导排查方向 —— 这里先用页面标题判一次，直接把"地址已失效"抛出来。 */
    const deadTitle = await page.title().catch(() => '');
    const early = classifyPublishPage(deadTitle, page.url());
    if (early.kind === 'missing') {
      step('校验发布页类型', false, early.detail);
      finalStatus = 'failed';
      finalMessage = '发布页地址已失效（' + shortText(deadTitle, 40) + '），请更新该平台的发布入口';
      store.addLog(acc.id, 'publish', '[' + mode + '] 发布页 404 · ' + platform.name + '：' + shortText(platform.publish.url, 80), 'error');
      return finalStatus;
    }

    let waited = await waitForForm(page, platform, 25000);
    /* 5.0.1) 页面被静默踢走：SPA 冷启动时偶尔会先渲染成发布页、再被路由踢回
     * 「内容管理 / 我的内容」（快手实测过一次，搜狐号是必然行为）。
     * 这时 URL 已经不是发布页了，光 reload 没用 —— 重新进一次发布页再等。 */
    if (waited.total === 0 && !routeMatches(page.url(), platform.publish.url)) {
      const again = await enterPublishPage(page, platform, platform.publish.url);
      if (again.ok) {
        const retried = await waitForForm(page, platform, 25000);
        waited = Object.assign({}, retried, { ms: waited.ms + retried.ms, routeRetried: again.via });
      }
    }
    const title = await page.title().catch(() => '');
    const bodyLen = await page.evaluate(() => (document.body ? document.body.innerText.length : 0)).catch(() => 0);
    step(
      '等待页面稳定',
      waited.total > 0,
      (waited.total > 0
        ? '表单已就绪（等待 ' + Math.round(waited.ms / 1000) + 's' +
          (waited.reloaded ? '，SPA 加载失败已自动刷新重试' : '') +
          (waited.routeRetried ? '，页面曾被踢回内容管理，已重新进入发布页' : '') + '）'
        : '表单在 ' + Math.round(waited.ms / 1000) + 's 内未出现，页面文字 ' + bodyLen + ' 字' +
          (waited.reloaded ? '（已自动刷新重试过一次）' : '')) +
        ' · 页面标题「' + shortText(title, 30) + '」'
    );

    /* 5.2) 未发布草稿弹窗（快手）：会盖住上传区，必须先处理再上传 */
    try {
      const draftNote = await handleDraftDialog(page, platform);
      if (draftNote) step('处理平台草稿', !/需人工处理/.test(draftNote), draftNote);
    } catch (e) {
      step('处理平台草稿', false, '草稿弹窗处理异常：' + shortText(e.message, 120));
    }

    /* 5.5) 发布页类型守卫：视频任务绝不能落在文章/图文编辑器里。
     * 一旦走错页，文件输入框找不到，标题正文却会被当文章草稿写进去（懂车号踩过），
     * 所以必须在填任何字段之前拦下，宁可失败也不留一条"填错信息"的任务。 */
    const pageKind = classifyPublishPage(title, page.url());
    if (pageKind.mismatch) {
      step('校验发布页类型', false, pageKind.detail);
      finalStatus = 'failed';
      finalMessage = '发布页类型不符，已停止填表：' + pageKind.detail;
      return finalStatus;
    }
    step('校验发布页类型', true, pageKind.detail);

    /* 6) preview：只探测，不动手 */
    if (mode === PARSE_MODE.PREVIEW) {
      const probe = await probeForm(page, platform);
      const total = probe.files + probe.titleCount + probe.descCount;
      step('探测表单', total > 0,
        '文件框 ' + probe.files + ' 个 / 标题框 ' + probe.titleCount + ' 个 / 正文框 ' + probe.descCount +
        ' 个 / 发布按钮 ' + probe.submitCount + ' 个');
      finalStatus = 'need_confirm';
      finalMessage = total > 0
        ? '仅预览：已确认发布页可访问并定位到表单，未上传未提交'
        : '仅预览：发布页可访问，但未定位到表单（选择器可能已失效，需人工确认；截图已保存）';
      return finalStatus;
    }

    /* 7) 视频上传 —— 整条链路的核心，失败则整体失败
     *    上传通道由 platform.publish.upload.mode 决定：
     *      input（默认）往 input[type=file] 塞文件；
     *      drop  用 CDP 派发真实拖拽（微博 /upload/channel 只认拖拽，塞文件不会进编辑表单）。
     *    两条通道都必须在提交前先挂网络监听：微博这类页面在传大文件时**没有任何进度文案**，
     *    只看页面文字会把"正在上传"误判成"平台无反应"。 */
    const sel = platform.publish.selectors || {};
    const uploadCfg = platform.publish.upload || {};
    const uploadMode = uploadCfg.mode === 'drop' ? 'drop' : 'input';
    const videoName = (uploadVideo && uploadVideo.name) || path.basename(videoPath || '');
    let videoOk = false;
    let videoDetail = '';
    if (!videoPath) {
      step('上传视频', false, '任务里没有视频文件，无法分发视频内容');
    } else if (!fs.existsSync(videoPath)) {
      step('上传视频', false, '视频文件不存在或已被清理：' + path.basename(videoPath));
    } else {
      const uploadProbe = watchUploadRequests(page);
      try {
        if (uploadMode === 'drop') {
          const dropped = await dropFileOnPage(page, uploadCfg.target, videoPath);
          if (!dropped.ok) {
            step('上传视频', false, dropped.detail);
          } else {
            const started = await waitUploadStarted(page, videoName, 25000, uploadProbe);
            if (started.ok) {
              // 拖拽通道下页面里仍可能有 file 框，封面扫描一律绕开视频框
              for (const cand of await pickVideoCandidates(page, sel.video)) {
                if (cand.info && cand.info.hasVideo && !cand.info.hasImage) {
                  await coverUpload.markVideoInput(cand.locator);
                }
              }
              videoOk = true;
              const sizeMB = uploadVideo && uploadVideo.sizeMB;
              videoDetail = '已拖入视频 ' + videoName + (sizeMB ? '（' + sizeMB + 'MB）' : '') +
                '，平台已开始接收（' + started.evidence + '）· ' + dropped.detail;
              step('上传视频', true, videoDetail);
            } else {
              step('上传视频', false,
                '已把文件拖入发布页，但平台未开始接收：' + shortText(started.evidence, 120) +
                '（' + dropped.detail + '）');
            }
          }
        } else {
          const cands = await pickVideoCandidates(page, sel.video);
          if (!cands.length) {
            const fileCount = await page.locator('input[type=file]').count().catch(() => 0);
            step('上传视频', false, fileCount === 0
              ? '页面里没有任何文件输入框（SPA 可能没加载完，或没真正进入发布页）'
              : '未找到可用的视频文件输入框（' + fileCount + ' 个 file 框都不是视频框）');
          } else {
            // 逐个候选试着传，直到"平台真的开始收文件"为止。
            // 只认 setInputFiles 不报错是不够的：塞进装饰框时同样不报错，但平台毫无反应。
            const tried = [];
            for (const cand of cands) {
              let applied = false;
              try {
                await cand.locator.setInputFiles(videoPath, { timeout: 60000 });
                applied = true;
              } catch (e) {
                tried.push(cand.selector + '：提交失败 ' + shortText(e.message, 40));
              }
              if (!applied) continue;
              const started = await waitUploadStarted(page, videoName, 15000, uploadProbe);
              if (started.ok) {
                await coverUpload.markVideoInput(cand.locator);
                // 其余视频框也打上标记：封面扫描绝不能再碰它们（B 站的装饰框就是这种坑）
                for (const other of cands) {
                  if (other === cand) continue;
                  if (other.info && other.info.hasVideo && !other.info.hasImage) {
                    await coverUpload.markVideoInput(other.locator);
                  }
                }
                videoOk = true;
                const sizeMB = uploadVideo && uploadVideo.sizeMB;
                videoDetail = '已提交视频 ' + videoName +
                  (sizeMB ? '（' + sizeMB + 'MB）' : '') +
                  '，平台已开始接收（' + started.evidence + '）via ' + cand.selector +
                  (cand.heuristic ? '，平台选择器未命中，已用启发式兜底' : '') +
                  (tried.length ? '；已跳过 ' + tried.length + ' 个无效输入框' : '');
                step('上传视频', true, videoDetail);
                break;
              }
              tried.push(cand.selector + '：提交后平台无反应（未出现上传进度）');
            }
            if (!videoOk) {
              step('上传视频', false,
                '已尝试 ' + cands.length + ' 个视频输入框，平台均未开始接收：' + shortText(tried.join('；'), 200));
            }
          }
        }
      } catch (e) {
        step('上传视频', false, shortText('提交文件失败：' + e.message, 160));
      } finally {
        uploadProbe.stop();
      }
    }

    if (!videoOk) {
      finalMessage = '视频未开始上传，已停止后续确认和发布';
      return finalStatus;
    }

    /* 8) 所有平台都必须等上传完成，再点封面确认、填写表单或发布。
     * 请求已发出/出现文件名只说明开始上传，不能作为完成依据。 */
    store.updateJobItem(job.id, item.accountId, { videoUpload: 'uploading' });
    step('等待视频上传完成', true, '正在上传，完成前不会点击确认或发布（最多等待 30 分钟）');
    const uploadStep = steps[steps.length - 1];
    let lastProgress = '';
    let lastProgressAt = 0;
    const completed = await waitForUploadComplete(page, {
      // 快手这类"上传完成也没有文案"的平台由平台配置打开：只认
      // 「视频预览已就绪 + 出现重新上传 + 没有上传中/失败文案」，不像其它平台那样只看进度文案。
      allowPreview: !!uploadCfg.previewReady,
      onProgress(result) {
        const now = Date.now();
        if (result.detail === lastProgress && now - lastProgressAt < 15000) return;
        lastProgress = result.detail;
        lastProgressAt = now;
        uploadStep.detail = result.detail + (result.state === 'ready' ? '，正在复核' : '，完成前不会点击确认或发布');
        flush();
      },
    });
    store.updateJobItem(job.id, item.accountId, { videoUpload: completed.state });
    uploadStep.ok = completed.state === 'ready';
    uploadStep.detail = completed.detail;
    flush();
    if (completed.state !== 'ready') {
      finalStatus = completed.state === 'failed' ? 'failed' : 'need_confirm';
      finalMessage = completed.detail + '；已停止后续确认和发布，请在保留页面核对';
      return finalStatus;
    }

    /* 上传结束后等待封面入口挂载。 */
    if (coverPath && fs.existsSync(coverPath)) {
      const ready = await coverUpload.waitForReady(page, 30000, platform);
      step('等待封面区就绪', ready.ready, ready.detail);
    }

    /* 8.5) 等标题/正文框真正挂载出来。
     * 视频类发布页普遍是"先传文件、再渲染表单"，文件框一开始就存在，
     * 所以前面 waitForForm 会立刻判"已就绪"。如果不单独等编辑区，
     * 后面填标题就会在一个还没出现的输入框上失败 —— 用户看到的是"视频传了但信息没填/填错"。 */
    if (videoOk) {
      const editor = await waitForEditor(page, platform, 120000, {
        title: !!String(adapted.title || '').trim(), desc: !!composeBody(adapted, platform),
      });
      step('等待编辑区就绪', editor.ready,
        editor.ready
          ? '标题框 ' + editor.titleCount + ' 个 / 正文框 ' + editor.descCount + ' 个（等待 ' + Math.round(editor.ms / 1000) + 's）'
          : '2 分钟内未等到全部必需输入框可编辑，将逐字段重新定位并重试');
    }

    /* 9) 封面：非必需，失败只告警 */
    if (coverPath && fs.existsSync(coverPath)) {
      try {
        const cover = await coverUpload.uploadCover(page, platform, coverPath, {
          name: (coverInfo && coverInfo.name) || '',
          // 头像条那种"点入口 → 切页签 → 传图 → 裁剪 → 两步确认"的平台（头条）走完要 60s+，
          // 给 90s，避免"封面传上去了但确认没点"的假失败
          timeout: 90000,
        });
        step('上传封面', cover.ok, cover.detail);
      } catch (e) {
        step('上传封面', false, shortText('封面提交失败（不影响发布）：' + e.message, 160));
      }
    } else if (coverPath) {
      step('上传封面', false, '封面文件不存在，跳过');
    } else {
      step('上传封面', true, '本次未上传封面，使用平台自动截帧');
    }

    /* 9.5) 封面处理完，编辑区可能被重建（微博：点了「完成」退出裁剪视图后，
     * 标题/正文框会重新挂载，立刻去填会扑空 —— 表现为"封面之后标题正文全都填不进去"）。
     * 这里等它稳住；本来就还在的直接返回，不浪费时间。 */
    if (coverPath && fs.existsSync(coverPath)) {
      const back = await waitForEditor(page, platform, 20000, {
        title: !!String(adapted.title || '').trim(), desc: !!composeBody(adapted, platform),
      });
      if (!back.ready) {
        step('等待编辑区恢复', false, '封面处理完成后 20s 内没找回标题/正文框，后续步骤会按选择器再试');
      } else if (back.ms > 1200) {
        step('等待编辑区恢复', true, '封面处理完成后编辑区重新挂载（' + Math.round(back.ms / 1000) + 's）');
      }
    }

    /* 10) 标题 */
    let titleOk = false;
    const titleText = String(adapted.title || '').trim();
    if (platform.publish.titleAsText || !(sel.title || []).length) {
      step('填写标题', true, '该平台无独立标题框，标题已并入正文');
      titleOk = true;
    } else if (!titleText) {
      step('填写标题', false, '标题为空，跳过');
    } else {
      try {
        const how = await fillEditorField(page, sel.title, titleText);
        titleOk = true;
        step('填写标题', true, titleText.length + ' 字，写入方式 ' + how);
      } catch (e) {
        step('填写标题', false, shortText('标题写入失败：' + e.message, 160));
      }
    }

    /* 11) 正文
     * 有的视频发布页**根本没有简介框**（头条/西瓜只有「标题 + 封面 + 作品声明」），
     * 平台配置 noDesc 时直接跳过。以前这里会走"通用兜底"，把正文塞进页面上的搜索框/textarea，
     * 或者在 submit 模式以"正文未填入"拦下发布 —— 两种都是错。 */
    let descOk = false;
    const bodyText = composeBody(adapted, platform);
    const noDesc = platform.publish.noDesc === true;
    if (noDesc) {
      step('填写正文', true, '该平台视频发布页没有简介/正文输入框，已跳过（标题+封面即完整内容）');
      descOk = true;
    } else if (!bodyText) {
      step('填写正文', false, '正文为空，跳过');
    } else {
      try {
        const selectors = [...(sel.desc || []),
          'div.input-editor[contenteditable="true"]', '.input-editor[contenteditable="true"]',
          'div[contenteditable="true"]', '[contenteditable="true"]', 'textarea',
        ];
        const how = await fillEditorField(page, selectors, bodyText);
        descOk = true;
        step('填写正文', true, bodyText.length + ' 字，写入方式 ' + how);
      } catch (e) {
        step('填写正文', false, shortText('正文写入失败：' + e.message, 160));
      }
    }

    /* 视频 + 正文全失败 → 这个平台已经没有意义，直接判失败 */
    if (!videoOk && !descOk) {
      step('校验结果', false, '视频上传与正文填写均失败，放弃该平台');
      finalStatus = 'failed';
      finalMessage = '视频上传与正文填写均失败：' + shortText([videoDetail, '正文未写入'].filter(Boolean).join(' / '), 120);
      return finalStatus;
    }

    /* 11.3) 平台必选项（目前是微博）：类型*（原创/二创）+ 内容声明*（下拉）
     * 这两项是必填，不补齐点「发布」会被平台拦下，以前只能人工回来点。 */
    let extraOk = true;
    let extraFound = false;
    const formHook = PLATFORM_FORMS[platform.id];
    if (formHook && typeof formHook.fillRequired === 'function') {
      try {
        const extra = await formHook.fillRequired(page, platform, content);
        extraFound = true;
        extraOk = !!extra.ok;
        step('填写平台必选项', extraOk, extra.detail);
      } catch (e) {
        extraOk = false;
        step('填写平台必选项', false, shortText('必选项填写异常：' + e.message, 160));
      }
    }

    /* 11.5) 必选声明（搜狐号）：创作声明里的「*必选声明」默认一个都不选，
     * 不勾就点「发布」会被平台拦下（"请选择声明"），以前只能人工回来点一下。 */
    let declOk = true;
    let declFound = false;
    try {
      const decl = await fillDeclaration(page, platform, {
        option: content.declaration,
        timeoutMs: 8000,
      });
      declFound = !!decl.found;
      // 本页没有这一项（比如某些模板）= 不算失败，否则会误伤
      declOk = !decl.found ? true : (!!decl.ok || !!decl.skipped);
      step('填写创作声明', declOk, declFound ? decl.detail : decl.detail + '（不阻断）');
    } catch (e) {
      declOk = false;
      step('填写创作声明', false, shortText('创作声明填写异常：' + e.message, 160));
    }

    // 接收了文件不代表平台转码成功。未知/仍在处理时保留页面，禁止自动提交。
    if (platform.id === 'autohome') {
      step('检查汽车之家转码', true, '等待平台明确返回转码结果，最多 90 秒');
      const processing = await require('./autohome-video').waitForProcessing(page);
      store.updateJobItem(job.id, item.accountId, { videoProcessing: processing.state });
      step('检查汽车之家转码', processing.state === 'ready', processing.detail);
      if (processing.state !== 'ready') {
        finalStatus = processing.state === 'failed' ? 'failed' : 'need_confirm';
        finalMessage = processing.state === 'failed'
          ? '平台转码失败，已阻止发布：' + processing.detail + '；请稍后重试或重新导出视频'
          : '平台转码仍在处理或状态未确认，已阻止自动发布，请在保留页面核对转码结果';
        return finalStatus;
      }
    }

    /* 12) fill：停在发布按钮前
     * 文案必须说实话：以前只要"视频传上或正文填上"任一成功就报「已上传并填好」，
     * 即使标题根本没填进去，用户以为万事俱备、点发布才发现是空的。 */
    if (job.nativeSyncEnabled && mode === PARSE_MODE.FILL) {
      const sync = await require('./platform-sync').guard(job, item, page);
      step('复查平台同步', sync.ok, sync.ok ? '已核对本次发布页同步设置' : sync.reason);
      if (!sync.ok) { finalStatus = 'need_confirm'; finalMessage = sync.reason; return finalStatus; }
    }
    if (mode === PARSE_MODE.FILL) {
      const missing = [];
      if (!videoOk) missing.push('视频未上传成功');
      if (!titleOk) missing.push('标题未填入');
      if (!descOk && bodyText) missing.push('正文未填入');
      if (extraFound && !extraOk) missing.push('平台必选项未填');
      if (declFound && !declOk) missing.push('创作声明未勾选');
      if (missing.length) {
        step('等待人工确认', false, '未填完整：' + missing.join('、') + '，请人工补齐后再发布');
        finalStatus = 'need_confirm';
        finalMessage = '未填完整，待人工补齐：' + missing.join('、');
      } else {
        step('等待人工确认', true, '已上传并填好，未点击发布（fill 模式不提交）');
        finalStatus = 'need_confirm';
        finalMessage = '已上传并填好，待人工确认发布';
      }
      return finalStatus;
    }

    /* 12.5) submit 前的完整性检查：标题/正文没填上就点发布，等于把半成品发出去。
     * 这类错误对账号是不可逆的（发出去的内容改不回来），所以宁可不发，转人工确认。 */
    if (mode === PARSE_MODE.SUBMIT) {
      const missing = [];
      if (!videoOk || completed.state !== 'ready') missing.push('视频未上传完成');
      if (!titleOk) missing.push('标题未填入');
      if (!descOk && bodyText) missing.push('正文未填入');
      if (extraFound && !extraOk) missing.push('平台必选项未填');
      if (declFound && !declOk) missing.push('创作声明未勾选');
      if (missing.length) {
        step('提交前检查', false, missing.join('、') + '，已阻止自动发布');
        finalStatus = 'need_confirm';
        finalMessage = '未填完整，已阻止自动发布：' + missing.join('、');
        return finalStatus;
      }
      step('提交前检查', true,
        '标题与正文均已填入' +
        (extraFound ? (extraOk ? '，平台必选项已填' : '，平台必选项未填') : '') +
        (declFound ? '，创作声明已勾选' : ''));
    }

    /* 13) submit：点发布并尝试识别成功 */
    if (job.nativeSyncEnabled) {
      const sync = await require('./platform-sync').guard(job, item, page);
      step('复查平台同步', sync.ok, sync.ok ? '已核对本次发布页同步设置' : sync.reason);
      if (!sync.ok) { finalStatus = 'need_confirm'; finalMessage = sync.reason; return finalStatus; }
    }
    const submittedAt = new Date().toISOString();
    const knownExtIds = store.listContents({ accountId: acc.id }).map(c => String(c.extId));
    const beforeUrl = page.url();
    let clicked = false;
    try {
      const btn = await pickSelector(page, sel.submit);
      if (!btn) {
        step('点击发布', false, '未找到发布按钮');
      } else {
        if (job.nativeSyncEnabled) { store.updateJobItem(job.id, item.accountId, { syncSubmitAttemptedAt: new Date().toISOString() }); store.flush(); }
        await btn.click({ timeout: 20000 });
        clicked = true;
        step('点击发布', true, '已点击发布按钮');
      }
    } catch (e) {
      step('点击发布', false, shortText('点击失败：' + e.message, 160));
    }

    if (!clicked) {
      finalStatus = 'need_confirm';
      finalMessage = '内容已填好，但未找到/未点到发布按钮，请人工确认';
      return finalStatus;
    }

    /* 14) 回查发布终态：多轮采样，别只赌一个 6s 时间点 */
    const settled = await waitPublishSettled(page, { beforeUrl, timeoutMs: 32000 });
    const pageText = settled.text;
    const cls = { state: settled.state, matched: settled.matched };
    const STATE_LABEL = {
      success: '发布成功',
      reviewing: '已提交，平台审核中',
      rejected: '发布失败/被拒',
      unknown: '未识别到明确状态',
    };
    const urlChanged = settled.urlChanged;
    step('回查发布状态', cls.state !== 'rejected',
      '识别为：' + (STATE_LABEL[cls.state] || STATE_LABEL.unknown) +
      '｜原文片段：' + (cls.matched ? shortText(cls.matched, 60) : '（未命中任何状态关键词）') +
      (urlChanged ? '｜补充：提交后页面已跳转' : '') +
      '｜采样 ' + settled.samples + ' 次 / ' + Math.round(settled.ms / 1000) + 's');
    try {
      store.updateJobItem(job.id, item.accountId, { platformStatus: cls.state });
    } catch (e) {
      // 落盘失败不影响结论判定
    }

    if (cls.state === 'success') {
      finalStatus = 'success';
      // 「提交成功，正在审核」也会归为 success（提交动作已确定完成），
      // 但文案里带审核的，结论按"已提交待审核"写，别把审核中报成已发布
      finalMessage = '已发布（页面确认：' + cls.matched + '）' +
        (REVIEWING_RE.test(pageText) ? '，平台仍在审核中' : '');
    } else if (cls.state === 'reviewing') {
      // 审核中 = 提交成功、等平台放行，算成功（失败重试会造成重复投稿）
      finalStatus = 'success';
      finalMessage = '已提交，平台审核中' + (cls.matched ? '（页面确认：' + cls.matched + '）' : '');
    } else if (cls.state === 'rejected') {
      finalStatus = 'failed';
      finalMessage = '发布被拒/失败：' + cls.matched + (urlChanged ? '（页面已跳转，建议复核）' : '');
    } else {
      /* 已经点过发布、但页面没给出可判定文案 —— 以前只能挂着等人点「确认已完成」。
       * 现在登记一条后台核验任务：稍后去平台作品列表找这条内容，命中就自动收口成成功。 */
      finalStatus = 'need_confirm';
      let verifiable = false;
      try {
        verifiable = require('./auto-confirm').canVerify(acc.platform);
      } catch (e) {
        verifiable = false;
      }
      finalMessage = verifiable
        ? '已点击发布，页面未给出明确状态，已转入后台自动核验' + (urlChanged ? '（页面已跳转）' : '')
        : '已点击发布，未捕获明确状态，请到平台后台确认' + (urlChanged ? '（页面已跳转，可能已成功）' : '');
      if (verifiable) {
        try {
          const ok = require('./auto-confirm').register(job, item, {
            submittedAt,
            expectedTexts: [titleText],
            knownExtIds,
          });
          step('转入自动核验', ok,
            ok ? '任务结束后自动核对作品列表，命中即确认为已发布（无需手动点击）'
              : '标题为空，无法自动核验，请人工确认');
        } catch (e) {
          step('转入自动核验', false, shortText(e.message, 120));
        }
      }
    }
    if (finalStatus === 'success') {
      try {
        require('./auto-share').enqueue(job, item, { submittedAt, knownExtIds, expectedTexts: [titleText, bodyText] });
        step('自动保存分享链接', true, '已加入后台获取队列，作品可分享后自动保存到本地');
      } catch (e) {
        step('自动保存分享链接', false, '登记失败：' + shortText(e.message, 160));
      }
    }
    return finalStatus;
  } catch (e) {
    // 单账号异常：只判自己失败，绝不中断整批
    step('执行异常', false, shortText(e && e.message ? e.message : String(e), 200));
    finalStatus = 'failed';
    finalMessage = shortText(e && e.message ? e.message : String(e), 200);
    return finalStatus;
  } finally {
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
      // 复用了已有会话（例如采集留下的无头窗口）时 shouldClose 为 false，
      // 但本次为预览新开的这张页仍然要关，否则每跑一次预览就多留一张死页。
      const closed = await closePageQuietly(opened.page);
      steps.push({ name: '关闭预览页', ok: true, detail: closed ? '本次预览标签页已关闭（账号窗口保留）' : '预览标签页已不存在' });
    } else if (mode !== PARSE_MODE.PREVIEW && opened) {
      // 保留的是"最近一张"：更早的保留页已在本次开页前回收
      if (acc && !retainedPages.has(acc.id) && opened.page) retainedPages.set(acc.id, opened.page);
      steps.push({ name: '保留窗口', ok: true, detail: '发布页面已保留，可人工确认或继续操作（同一账号只保留最近一张，上一轮的保留页已回收）' });
    }

    const note = mode !== PARSE_MODE.PREVIEW && opened ? '（窗口已保留，可继续操作）' : '';
    store.updateJobItem(job.id, item.accountId, {
      status: finalStatus,
      message: (finalMessage || '').slice(0, 300) + (finalStatus === 'failed' && note ? note : ''),
      steps: steps,
    });
    if (acc) {
      const level = finalStatus === 'success' ? 'success' : finalStatus === 'failed' ? 'error' : 'info';
      store.addLog(acc.id, 'publish',
        '[' + mode + '] ' + (finalMessage || finalStatus) + (item.platformName ? ' · ' + item.platformName : ''),
        level);
    }
  }
}

/* ---------------- 任务执行 ---------------- */

/**
 * 执行一个分发任务（按共享并发上限处理所有 pending 条目）。
 *
 * 只处理 status === 'pending' 的条目：这样"重试"只需把目标条目重置为 pending，
 * 已经 success 的条目不会被二次发布（重复发布比失败更麻烦）。
 */
async function runJob(jobId) {
  const job = store.getJob(jobId);
  if (!job) throw new Error('任务不存在：' + jobId);
  if (running.has(jobId)) return { ok: false, jobId, reason: '该任务正在执行中' };

  running.add(jobId);
  try {
    const mode = MODES.has(job.mode) ? job.mode : PARSE_MODE.FILL;
    store.updateJob(jobId, { status: 'running', finishedAt: null, error: null, uploadConcurrency: videoUploads.concurrency });

    const queue = (job.items || []).filter((it) => it.status === 'pending');
    const results = job.nativeSyncEnabled && mode !== PARSE_MODE.PREVIEW
      ? (await require('./platform-sync').runItems(job, mode, queue, item =>
        videoUploads.enqueue(item.accountId, () => runItem(job, item, mode))), [])
      : await Promise.allSettled(queue.map(item =>
        videoUploads.enqueue(item.accountId, () => runItem(job, item, mode))));
    // Even an unexpected storage/cleanup failure must wait for the other accounts.
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;

    store.updateJob(jobId, { status: 'finished', finishedAt: new Date().toISOString() });
    const after = store.getJob(jobId);
    return {
      ok: true,
      jobId,
      mode,
      processed: queue.length,
      summary: (after.items || []).map((it) => ({
        accountId: it.accountId,
        status: it.status,
        platformStatus: it.platformStatus || null,
        message: it.message,
      })),
    };
  } catch (e) {
    store.updateJob(jobId, {
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error: shortText(e && e.message ? e.message : String(e), 500),
    });
    throw e;
  } finally {
    running.delete(jobId);
    require('./auto-share').kick();
    /* 任务一结束就让自动核验尽快接手：平台落库要几秒，10s 后再踢一次
     * 比等 20s 的巡检周期更贴近"分发完就自动确认"的预期。 */
    try {
      const t = setTimeout(() => require('./auto-confirm').kick(), 10000);
      if (t.unref) t.unref();
    } catch (e) {}
  }
}

module.exports = {
  runJob,
  PARSE_MODE,
  classifyPublishText,
  classifyPublishPage,
  composeBody,
  // 供回归测试直接调用（不参与运行时逻辑）
  pickVideoCandidates,
  waitUploadStarted,
  watchUploadRequests,
  dropFileOnPage,
  waitPublishSettled,
  waitForEditor,
  fillEditorField,
};
