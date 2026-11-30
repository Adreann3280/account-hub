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
/* 拟人输入层（lib/rpa.js）。两点说明：
 *   1. 变量名必须叫 rpaLib 而不是 rpa —— fillEditorField 的 opts.rpa 就是平台级配置
 *      platform.rpa，同名容易读串，模块名保持独立。
 *   2. 延迟 require：scripts/test-distribute-continuation.js 用 vm + 白名单 require 装载
 *      这个文件，顶层多挂一个依赖会让那套 fixture 直接抛 "Unexpected dependency: ./rpa"。
 *      本模块只在平台开启拟人输入时才用到，按需取即可，node 自身有 require 缓存无额外开销。 */
let rpaLib = null;
const getRpaLib = () => {
  if (!rpaLib) rpaLib = require('./rpa');
  return rpaLib;
};
/* 分步断点模块（lib/publish-stages.js）：同样延迟 require，理由同上 ——
 * scripts/test-rpa-type.js / test-distribute-continuation.js 用 vm + 白名单 require 装载本文件，
 * 顶层多挂一个依赖会让那套 fixture 直接抛 "Unexpected dependency: ./publish-stages"。
 * 纯逻辑模块、node 自身有缓存，按需取没有额外开销。 */
let stagesLib = null;
const getStages = () => {
  if (!stagesLib) stagesLib = require('./publish-stages');
  return stagesLib;
};
const coverUpload = require('./cover-upload');
const coverDerive = require('./cover-derive');
const { getPlatform } = require('./platforms');
const { enterPublishPage, routeMatches } = require('./publish-entry');
const { fillDeclaration } = require('./declaration');
const videoUploads = require('./video-upload-queue');
const { classifyUpload, readUploadSnapshot, waitForUploadComplete } = require('./video-upload');
const coverResolve = require('../public/cover-resolve');

/* 缺方向封面自动补裁（lib/cover-autocrop.js）延迟 require：理由同下面那批语义模块 ——
 * scripts/test-distribute-continuation.js / test-rpa-type.js 用 vm + 依赖白名单装载本文件，
 * 顶层多挂一个依赖会让夹具直接抛 "Unexpected dependency: ./cover-autocrop"。
 * 取不到时退回改造前的行为（缺图 → need_confirm），不允许"模块缺失"变成"发错图"。 */
let coverAutocropLib;
const getCoverAutocrop = () => {
  if (coverAutocropLib === undefined) {
    try { coverAutocropLib = require('./cover-autocrop'); } catch (e) { coverAutocropLib = null; }
  }
  return coverAutocropLib;
};
const {
  shortText, parseTopics, formatTopics, blockedReason, pickSelector, clickElement, locatorRoots, snapshot, shotPath, readEditableText,
  setFilesFromDataTransfer, dropFilesFromDataTransfer,
  probeForm, createRetainedPages, closePageQuietly, readBodyText, freshMatch,
  summarizeJobItems, updateItemOrWarn, claimItem, releaseItem, itemStillDispatchable, fillDetail,
} = require('./publish-common');

/* 新语义模块（job-status / job-validation / job-checkpoint / platform-capability / account-lease）：
 * 和上面的 rpa / publish-stages 一样延迟 require，理由完全相同 ——
 * scripts/test-distribute-continuation.js、scripts/test-rpa-type.js 用 vm + 依赖白名单装载本文件，
 * 顶层多挂一个依赖会让那套夹具直接抛 "Unexpected dependency: ./xxx"。
 * 这五个模块要么是纯函数、要么是纯内存状态，node 自身有 require 缓存，按需取没有额外开销。
 * 访问器在模块不可用时返回 null：此时整条链退回改造前的旧行为（夹具里跑的就是这条路径），
 * 绝不允许"语义模块缺失"变成"发布直接抛错"。 */
let jobStatusLib;
const getJobStatus = () => {
  if (jobStatusLib === undefined) {
    try { jobStatusLib = require('./job-status'); } catch (e) { jobStatusLib = null; }
  }
  return jobStatusLib;
};
let jobValidationLib;
const getJobValidation = () => {
  if (jobValidationLib === undefined) {
    try { jobValidationLib = require('./job-validation'); } catch (e) { jobValidationLib = null; }
  }
  return jobValidationLib;
};
let jobCheckpointLib;
const getJobCheckpoint = () => {
  if (jobCheckpointLib === undefined) {
    try { jobCheckpointLib = require('./job-checkpoint'); } catch (e) { jobCheckpointLib = null; }
  }
  return jobCheckpointLib;
};
let platformCapabilityLib;
const getPlatformCapability = () => {
  if (platformCapabilityLib === undefined) {
    try { platformCapabilityLib = require('./platform-capability'); } catch (e) { platformCapabilityLib = null; }
  }
  return platformCapabilityLib;
};
let accountLeaseLib;
const getAccountLease = () => {
  if (accountLeaseLib === undefined) {
    try { accountLeaseLib = require('./account-lease'); } catch (e) { accountLeaseLib = null; }
  }
  return accountLeaseLib;
};
/* 任务终止（lib/job-cancel.js）：用户在「一键分发」点了刷新，要把手上这批分发停下来。
 * 同样延迟 require —— 理由和上面几个一样，夹具里没有这个依赖。
 * 缺失时按"没有人要求终止"处理，行为与改动前完全一致。 */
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

/* ---------------- 语义收口：goal / 执行状态 / 平台状态 ---------------- */

/**
 * 旧 status → 新执行状态。
 * 为什么出口统一换算而不是每个分支各写一套：runItem 有二十多个 return，逐个改必然会漏，
 * 漏掉的那个分支就成了"一边说完成、一边说待处理"。所有分支照旧只决定 status，
 * 出口一处折算 executionStatus。
 */
const EXECUTION_OF_LEGACY_STATUS = {
  success: 'completed',
  need_confirm: 'blocked',
  paused: 'blocked',
  failed: 'failed',
  skipped: 'cancelled',
  pending: 'queued',
  running: 'running',
};

// Background jobs use headed windows on the virtual display.
// Saved headless jobs are mapped on read.
function executionModeOf(job) {
  return require('./browser-display').executionMode(job && job.executionMode);
}

/** 本次任务生效的 goal；旧任务返回空串，表示"不套用新语义、结论保持原样" */
function goalOfJob(job) {
  const js = getJobStatus();
  return js && js.isGoalJob(job) ? js.normalizeGoal(job.goal, job.mode) : '';
}

/** 租约持有者标识：同一条目的重试复用同一个 owner（重入只续期，不排队） */
function ownerOf(job, item) {
  return String((job && job.id) || '') + ':' + String((item && item.accountId) || '');
}

/**
 * 该平台这次用哪张封面。
 * 操作台的发布界面准备了竖版/横版两张（content.covers），按平台展示位分：
 * 抖音/视频号/快手等拿竖版，B 站/头条等拿横版；
 * 微博的展示位跟视频画幅走（竖屏视频用竖版封面），所以要把 content.video 一起算进去；
 * 人为指定（coverRoute）优先。
 * 老任务只有 content.cover，这里原样返回，行为不变。
 */
function resolveCoverFor(content, platformId) {
  const c = content || {};
  const covers = c.covers;
  const video = c.video || null;
  if (!covers || (!covers.portrait && !covers.landscape)) {
    if (!c.cover) return { slot: '', cover: null, fallback: false, meta: null };
    const slot = coverResolve.slotOfImage(c.cover.width, c.cover.height);
    return coverResolve.resolve(slot ? { [slot]: c.cover } : {}, platformId, c.coverRoute || {}, video);
  }
  return coverResolve.resolve(covers, platformId, c.coverRoute || {}, video);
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
  sohu: { fillRequired: (...args) => require('./sohu').fillRequired(...args) },
};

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
const SUCCESS_RE = /发布成功|发表成功|提交成功|投稿成功|已发布|已提交|发布完成|视频已上传成功[，,]\s*将在转码后发布/;
const REVIEWING_RE = /审核中|正在审核|待审核|审核通过后/;

/**
 * 风控 / 环境失败判定统一来自 lib/page-risk.js —— 三条发布链（视频 / 图文 / 文章）
 * 共用同一套词表，改一处就全生效。原来这三个文件对「风控 / 验证码 / captcha / 429」
 * 是零命中的，采集被滑块挡住之后发布链完全不知道，照样重试。
 */
const { matchRiskText, isFatalEnvFailure, detectPageRisk } = require('./page-risk');

/**
 * 把一段页面正文归类成四种发布终态（纯函数，不依赖浏览器，可单测）
 *
 * baselineText（可选）是"点发布之前的页面正文"。提交后采样到的文字里，
 * 静态表单文案会一直存在 —— 微博视频页默认写着「请进行内容声明（必填）」，
 * 而 REJECTED_RE 含「必填」，于是已发布被判成"发布被拒"。
 * 传了 baselineText 时，命中片段如果在基线里也出现过就算静态文案，跳过该词继续看
 * 同一类别的下一个词；整类都被排除才顺延到下一个类别（顺序仍是 失败 → 成功 → 审核中）。
 * 不传 baselineText 时行为与改造前逐字一致。
 *
 * @param {string} text 页面可见文字
 * @param {{baselineText?:string}} [options]
 * @returns {{state:'success'|'reviewing'|'rejected'|'unknown', matched:string}} matched 为命中的原文片段
 */
function classifyPublishText(text, options) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return { state: 'unknown', matched: '' };
  const baseline = String((options && options.baselineText) || '');
  const hit = (re) => freshMatch(s, baseline, re);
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
 * @param {{beforeUrl?:string, timeoutMs?:number, stepMs?:number, baselineText?:string}} options
 *        baselineText：点发布**之前**抓的页面正文，用来排除静态表单文案（见 classifyPublishText）
 * @returns {Promise<{state:string, matched:string, text:string, url:string, urlChanged:boolean, samples:number, ms:number}>}
 */
async function waitPublishSettled(page, options = {}) {
  const timeoutMs = options.timeoutMs || 32000;
  const stepMs = options.stepMs || 2500;
  const beforeUrl = options.beforeUrl || page.url();
  const baselineText = options.baselineText || '';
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
    cls = classifyPublishText(text, { baselineText });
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
  /* publish/long 是汽车之家文章编辑器的新地址（creator.autohome.com.cn/web/publish/long）。
   * 漏了它，视频任务落在文章编辑器里不会被拦 —— 平台换了 URL 而守卫没跟上，等于没守卫。 */
  if (/publish\/article|publish\/long|article\/publish|graphic\/publish|Writing\/articleEditor|type=imageText|type=news(?!\w)/i.test(u)) articleEvidence.push('URL 指向文章编辑器');

  const videoEvidence = [];
  if (/视频发布|发布视频|上传视频|视频投稿|视频上传|视频作品/.test(t)) videoEvidence.push('标题是视频编辑器');
  // B 站的投稿页标题只有「创作中心 - 哔哩哔哩…」，URL 是 /platform/upload/video/frame，
  // 以前 upload/video 既不算文章也不算视频，被判成"未识别"，白白丢掉一次校验机会
  if (/publish\/video|upload\/video|upload-video|Writing\/videoEditor|type=video|addvideo/i.test(u)) videoEvidence.push('URL 指向视频编辑器');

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

/* ---------------- 保留页回收 ---------------- */
/* 保留页登记表在 lib/publish-common.js（三条发布链共用一份实现，注释也一并搬过去） */
const retained = createRetainedPages();

/* ---------------- 小工具 ---------------- */
/* shortText / parseTopics / formatTopics / blockedReason 已在 lib/publish-common.js */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 从 blocked 里取出第一条可读原因 —— 实现见 lib/publish-common.js（图文链只差兜底文案） */

/* ---------------- 页面操作原语 ---------------- */
/* pickSelector 在 lib/publish-common.js（统一后视频链是基准实现：遍历 nth + 可见 + 可编辑） */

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
  const roots = locatorRoots(page);
  const collect = async (root, frameIndex, sel, priority) => {
    let n = 0;
    try { n = await root.locator(sel).count(); } catch (e) { return; }
    for (let i = 0; i < n; i += 1) {
      const loc = root.locator(sel).nth(i);
      let info;
      try { info = await loc.evaluate(videoInputInfo); } catch (e) { continue; }
      const key = frameIndex + ':' + info.sig;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!info.isVideo) continue;
      const heuristic = priority === selectors.length;
      out.push({ locator: loc, selector: sel, score: info.score, priority, info, heuristic });
    }
  };
  for (const [frameIndex, root] of roots.entries()) {
    for (const [priority, sel] of selectors.entries()) await collect(root, frameIndex, sel, priority);
    await collect(root, frameIndex, 'input[type=file]', selectors.length);
  }
  // The extracted RPA locates the platform component before its file input.
  // Preserve that order across frames, ahead of generic accept/context scores.
  out.sort((a, b) => a.priority - b.priority || b.score - a.score);
  return out;
}

/** 在页面里跑：判断一个 file input 是不是"视频上传入口"，并打分（必须自包含） */
function videoInputInfo(el) {
  const accept = String(el.getAttribute('accept') || '').toLowerCase().replace(/\s+/g, '');
  const hasVideo = /video|\.(mp4|mov|m4v|avi|mkv|flv|webm|wmv|ts|m2ts|mpeg4)/.test(accept);
  const hasImage = /image|\.(jpe?g|png|webp|bmp|gif)/.test(accept);
  const acceptsAny = !accept || accept === '*' || accept.split(',').includes('*/*');
  let ctx = '';
  let node = el.parentElement;
  for (let d = 0; d < 5 && node; d += 1, node = node.parentElement) {
    const t = String(node.innerText || '').replace(/\s+/g, ' ').trim();
    if (t) { ctx = t.slice(0, 200); break; }
  }
  let score = 0;
  if (hasVideo) score += 12;
  if (acceptsAny) score += 4; // 空值或通配符都允许任意文件，按可尝试处理
  if (/点击上传|拖拽|拖到此|拖入|上传视频|上传文件|添加视频\s*$/u.test(ctx)) score += 10;
  if (/更换视频|重新上传|替换视频|添加分P|添加视频/.test(ctx)) score -= 8;
  if (/字幕|弹幕|封面|cover|图片|image/i.test(ctx)) score -= 10;
  const labels = [el.id, el.name, el.getAttribute('aria-label'), el.getAttribute('title')].join(' ');
  const wrongPurpose = !hasVideo && /cover|封面|subtitle|字幕|attachment|附件|word|文档/i.test(labels);
  const isFileInput = !el.matches || el.matches('input[type="file"]');
  // Inputs may be hidden inside a visible uploader. Inactive tabs and hidden
  // dialogs cannot be upload targets, including hosts of open shadow roots.
  let active = true;
  for (let parent = el.parentElement || el.getRootNode?.().host; parent;
    parent = parent.parentElement || parent.getRootNode?.().host) {
    const style = getComputedStyle(parent);
    // A hidden label can be the real upload proxy inside an active component.
    const hiddenProxy = parent.tagName === 'LABEL' && style.display === 'none';
    if (parent.hidden || parent.getAttribute('aria-hidden') === 'true' ||
        (!hiddenProxy && (style.display === 'none' || style.visibility === 'hidden'))) { active = false; break; }
  }
  const isVideo = isFileInput && !el.disabled && active && !wrongPurpose && (hasVideo || acceptsAny);
  // Equal id/name/accept/class values can belong to different inputs. Include
  // the actual DOM position, traversing open shadow roots, before deduplicating.
  const position = [];
  let current = el;
  while (current) {
    if (current.parentElement) {
      position.push(Array.prototype.indexOf.call(current.parentElement.children || [], current));
      current = current.parentElement;
    } else {
      const root = current.getRootNode && current.getRootNode();
      if (!root || !root.host) break;
      position.push('shadow');
      current = root.host;
    }
  }
  const sig = [position.reverse().join('/'), el.id || '', el.name || '', accept, String(el.className || '')].join('|');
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
/** 读 input.files：setInputFiles 成功后文件是真的挂在 input 上了，平台 JS 迟早会读它。
 *  这是"文件已交付给平台"的最强证据 —— 比等页面文案可靠得多，也是百家号这次的病根：
 *  文件已经在传（截图里到 19%），页面却没有旧实现认得的那几个词。 */
async function countInputFiles(locator) {
  try {
    const n = await locator.evaluate((el) => (el && el.files ? el.files.length : 0));
    return typeof n === 'number' && n > 0 ? n : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * 判断"平台到底有没有开始接收文件"。
 *
 * 2026-11-09 百家号现场（job_47dae6ac1b89）：进度已经到 19%，旧实现却判成"提交后平台无反应"，
 * 整条链在第一步 abort。旧实现有三个盲区：
 *   1) 只看 innerText 里的「上传中 / 0.5MB / 1.0MB」这类词 —— 进度画在进度条/aria-valuenow 上时看不到；
 *   2) 完全不读 input.files —— setInputFiles 已经把文件交付了，平台在慢慢传；
 *   3) 只等 15s，大文件/慢接口根本来不及露出任何迹象。
 * 现在按证据强弱依次认：上传请求 > 平台进度/百分比 > 输入框已收到文件 > 文件名出现。
 * 返回 kind 说明"凭什么判定开始了"，失败时区分"确实没开始"和"开始了但没检测到"（uncertain）。
 *
 * @param {object} page
 * @param {string} fileName
 * @param {number} timeoutMs
 * @param {{hits:string[]}|null} probe watchUploadRequests() 的返回值（必须在提交文件前挂上）
 * @param {object} [opts]
 * @param {object} [opts.statusSelectors] 平台上传状态选择器（ready/failed/uploading）
 * @param {object} [opts.input] 本次提交文件的 Locator（读 input.files 用）
 * @param {number} [opts.pollMs=1000]
 * @param {boolean} [opts.allowPreview=false] 把"页面已渲染视频预览"也算已开始。
 *   草稿恢复类平台（汽车之家）不能开：上次那条视频的预览会让新文件"秒开始"，最后发出去的是旧视频。
 * @returns {Promise<{ok:boolean, kind?:string, evidence:string, uncertain?:boolean, detail?:string}>}
 */
/**
 * 平台遮挡检测：懂车号未实名账号会被「身份校验」arco-modal 盖住，坐标点击全部落在遮罩上。
 * 平台在 publish.blockingHints 里声明这类文案，命中就停在 need_confirm，不再做任何填写。
 * 只读页面文字，不点任何东西；读不到就当作没有遮挡（避免把偶发异常当成阻断）。
 */
async function detectBlockingHints(page, hints) {
  if (!Array.isArray(hints) || !hints.length) return '';
  try {
    const found = await page.evaluate((list) => {
      const text = document.body ? document.body.innerText : '';
      return list.find((word) => word && text.indexOf(word) >= 0) || '';
    }, hints);
    return found || '';
  } catch (e) {
    return '';
  }
}

/**
 * 平台自有"上传完成"证据（配置在 publish.upload.readyProbe）：
 *   { selectors: string[], minCount?: number, absent?: string[] }
 * selectors 累计命中数 >= minCount，且 absent 里的选择器都没有可见元素 → 判定完成。
 * 百家号（2026-11-09 实测）就是这种平台：没有"上传完成"文案，进度节点 tabCoverPrecent
 * 完成后消失，唯一可靠的完成证据是平台已经生成了视频封面帧（bjhvideocover 缩略图）。
 */
async function readUploadReadyProbe(page, cfg) {
  const selectors = (cfg && cfg.selectors) || [];
  if (!selectors.length) return null;
  for (const root of locatorRoots(page)) {
    try {
      const r = await root.evaluate(({ selectors, absent, remoteVideo }) => {
        const roots = [document];
        for (const root of roots) for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) roots.push(el.shadowRoot);
        }
        const queryAll = selector => roots.flatMap(root => [...root.querySelectorAll(selector)]);
        const visible = (el) => !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
        // 封面截帧播放器放在隐藏弹层内。已解码的远端视频仍能证明文件已被平台接收。
        const ready = el => !remoteVideo || (el.tagName === 'VIDEO' &&
          /^https?:\/\//i.test(el.currentSrc || el.src || '') && el.readyState >= 2 && !el.error);
        const count = selectors.reduce((n, sel) => n + queryAll(sel).filter(ready).length, 0);
        const blockers = (absent || []).filter((sel) => queryAll(sel).some(visible)).length;
        return { count, blockers };
      }, { selectors, absent: (cfg && cfg.absent) || [], remoteVideo: !!cfg.remoteVideo });
      if (r && r.count >= Number((cfg && cfg.minCount) || 1) && !r.blockers) {
        return { state: 'ready', detail: cfg.remoteVideo
          ? '平台已加载远端视频资源，判定上传完成'
          : '平台已生成视频封面帧，判定上传完成' };
      }
    } catch (e) { /* 探测失败按"没有证据"处理，继续检查其它 frame */ }
  }
  return null;
}

/**
 * 「页面切到发布表单」型完成证据（配置在 publish.upload.formUrl）。
 *
 * 抖音（2026-11-16 实测）就是这种平台：上传页 /content/upload 把文件交给 SPA，
 * 平台自己在**上传完成时**才跳到 /content/post/video，并把视频挂进表单。
 * 这条跳转比任何进度文案都可靠 —— 上传期间页面根本不在表单上。
 *
 * 判据：URL 命中任一 formUrl ┬ 表单里已有已解码的 video（blob 预览或远端源都算）
 *                          └ 或者表单自己的封面槽已经渲染出来（视频被平台接管）
 * 独立复核一条"还在上传"的否定证据：页面主体文字里还有未满的百分比时不算完成，
 * 避免平台把预览先挂出来、文件还在后台传时被误判。
 * @returns {Promise<{state:'ready',detail:string}|null>}
 */
async function readUploadPublishForm(page, cfg) {
  const urls = (cfg && cfg.formUrl) || [];
  if (!Array.isArray(urls) || !urls.length) return null;
  const url = String((page && page.url && page.url()) || '');
  const hit = urls.find((part) => part && url.indexOf(part) >= 0);
  if (!hit) return null;
  let formReady = false;
  for (const frame of page.frames()) {
    try {
      const r = await frame.evaluate(() => {
        const visible = (el) => !!el.getClientRects().length &&
          getComputedStyle(el).visibility !== 'hidden';
        const videos = [...document.querySelectorAll('video')]
          .filter((v) => visible(v) && v.readyState >= 2 && !v.error);
        if (videos.length) return { ready: true, why: '视频已挂进发布表单' };
        // 没有 video 时退回封面槽：抖音表单一旦收了视频就会渲染「选择封面」
        const cover = [...document.querySelectorAll('*')]
          .filter((el) => el.children.length === 0 && visible(el) &&
            /选择封面|上传封面|设置封面/.test(String(el.textContent || '')));
        return cover.length ? { ready: true, why: '表单已渲染封面槽' } : { ready: false, why: '' };
      });
      if (r && r.ready) { formReady = true; break; }
    } catch (e) { /* 跨域帧 / 页面正在跳转 */ }
  }
  if (!formReady) return null;
  // 否定证据：页面还在报进度（例如「上传中 45%」）时不能算完成
  try {
    const busy = await page.evaluate(() => {
      /* 静态提示语不算进度证据：抖音表单常驻一句「点击发布后，如作品还在上传中，
       * 请勿关闭页面，等待上传发布完成。」，它会命中下面的 /上传中/，把「已经传到 100%」
       * 永远判成「还在上传」，导致「等待视频上传完成」一直空转到 30 分钟超时。 */
      const raw = String(document.body ? document.body.innerText : '');
      const text = raw.replace(/[，,;；]?\s*(?:如果?|若)?(?:作品|视频)?(?:还)?(?:在|正在)?上传中\s*[，,]?\s*请勿(?:关闭|刷新)页面[，,]?\s*等待[^。\n]{0,20}完成[。.！!]?/g, '');
      if (/上传中|正在上传|转码中|视频处理中|正在处理文件/.test(text)) return true;
      const pct = /(\d{1,3})\s*%/g;
      let m;
      while ((m = pct.exec(text))) if (Number(m[1]) < 100) return true;
      return false;
    });
    if (busy) return null;
  } catch (e) { /* 读不到文案时按"没有否定证据"处理 */ }
  return { state: 'ready', detail: '页面已切到发布表单（' + hit + '），视频已挂进表单' };
}

async function waitUploadStarted(page, fileName, timeoutMs = 20000, probe = null, opts = {}) {
  const base = String(fileName || '').replace(/\.[^.]+$/, '').slice(0, 24);
  const statusSelectors = (opts && opts.statusSelectors) || {};
  const inputLocator = (opts && opts.input) || null;
  const pollMs = Math.max(200, Number((opts && opts.pollMs) || 1000));
  const allowPreview = !!(opts && opts.allowPreview);
  const learnedSelector = (opts && opts.learnedSelector) || '';
  /* 「页面切到发布表单」型证据（抖音）：返回 {state:'ready',detail} 或 null。
   * 由调用方按平台配置（publish.upload.formUrl）注入，这里只负责问。 */
  const formProbe = (opts && typeof opts.formProbe === 'function') ? opts.formProbe : null;
  /* 平台自有的「上传后预览」证据（publish.upload.readyProbe）。
   * 视频号（wujie 微前端 + shadow DOM）实测：文件交给上传区后，既不发出能被 page.on('request')
   * 抓到的上传请求，输入框也被重挂（files 读不到），30s 后会被判「平台没有开始接收」，
   * 但页面其实已经渲染出视频预览、封面也生成了（2026-11-16 验收 job_2721096ce44b）。
   * 这里把它当作「已接收但读不到进度」的证据，交给后面的完成判定继续等，不再直接判失败。 */
  const readyProbeCfg = (opts && opts.readyProbe) || null;
  // 允许注入精简桩（只提供 waitForUploadComplete）：此时退回"只读页面文案"的旧口径，
  // 不让检测能力缺失把整条链拖垮。
  const snapshotOf = typeof readUploadSnapshot === 'function' ? readUploadSnapshot : null;
  const classify = typeof classifyUpload === 'function' ? classifyUpload : null;
  const plainVerdict = (text) => (/上传中|正在上传|正在重试|转码中|正在转码|转码排队|排队中|视频处理中|视频解析中/.test(text)
    ? { state: 'uploading', detail: '页面出现上传中/转码中' }
    : { state: 'unknown', detail: '' });
  const t0 = Date.now();
  let last = '';
  let filesSeen = 0;
  let requestsSeen = 0;
  let readySamples = 0;
  while (Date.now() - t0 < timeoutMs) {
    const hits = (probe && Array.isArray(probe.hits)) ? probe.hits : [];
    if (hits.length) {
      requestsSeen = hits.length;
      return { ok: true, kind: 'request', evidence: '已发出上传请求（' + hits[0] + '）' };
    }
    const parts = [];
    const percents = [];
    let uploadedVideo = false;
    let previewVideo = false;
    let declaredStatus = '';
    for (const frame of page.frames()) {
      try {
        const snap = await frame.evaluate(snapshotOf || (() => (document.body ? document.body.innerText : '')), statusSelectors);
        // 测试替身/注入失败的帧可能直接返回字符串：当纯文案用
        if (typeof snap === 'string') { parts.push(snap); continue; }
        if (!snap || typeof snap !== 'object') continue;
        if (snap.text) parts.push(snap.text);
        if (Array.isArray(snap.progress)) {
          for (const n of snap.progress) if (Number.isFinite(n) && n >= 0 && n <= 100) percents.push(n);
        }
        if (snap.uploadedVideo) uploadedVideo = true;
        if (snap.previewVideo) previewVideo = true;
        if (snap.status === 'failed') declaredStatus = 'failed';
        else if (snap.status === 'uploading' && declaredStatus !== 'failed') declaredStatus = 'uploading';
        else if (snap.status === 'ready' && !declaredStatus) declaredStatus = 'ready';
      } catch (e) { /* 跨域帧 / 页面已关闭 */ }
    }
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    // 平台状态属性比文案先翻成功（汽车之家 t+18s 已 success、文本仍 58.21%），
    // 以状态节点为准；否则会被残留文案拖成 0% 卡死或误判失败。
    if (declaredStatus === 'failed') {
      return { ok: false, kind: 'failed', evidence: '平台状态标记上传失败' };
    }
    if (declaredStatus === 'ready') {
      return { ok: true, kind: 'ready', evidence: '平台状态标记上传完成' };
    }
    // 平台进度节点可能只闪一下就消失（百家号 100% 只存在 <1s）：任何一次采样 ≥95%
    // 就足以证明"文件确实被接收并在处理"，不能等连续两帧。
    if (percents.length) {
      const peak = Math.max(...percents);
      if (peak >= 95) return { ok: true, kind: 'progress', evidence: '采样到上传进度 ' + peak + '%' };
    }
    const verdict = classify ? classify({ text, progress: percents, uploadedVideo, status: declaredStatus }) : plainVerdict(text);
    if (verdict.state === 'failed') {
      return { ok: false, kind: 'failed', evidence: '上传失败：' + shortText(verdict.detail, 80) };
    }
    if (verdict.state === 'ready') {
      // 单帧 ready 可能是"草稿里那条旧视频"，连续两帧才认（与 waitForUploadComplete 同一口径）
      readySamples += 1;
      if (readySamples >= 2) return { ok: true, kind: 'ready', evidence: verdict.detail };
    } else {
      readySamples = 0;
      if (verdict.state === 'uploading') return { ok: true, kind: 'progress', evidence: verdict.detail };
    }
    if (allowPreview && (uploadedVideo || previewVideo)) {
      return { ok: true, kind: 'preview', evidence: uploadedVideo ? '平台已确认视频上传并生成预览' : '页面已渲染视频预览' };
    }
    // 平台配了 readyProbe（视频号 wujie / 百家号封面帧这类）时，探针命中就说明文件确实被接住了：
    // 判 uncertain 而不是 ok —— 让后面的「等待上传完成」继续按平台进度/预览收敛。
    if (readyProbeCfg) {
      try {
        const rp = await readUploadReadyProbe(page, readyProbeCfg);
        if (rp) {
          return {
            ok: false,
            kind: 'uncertain',
            uncertain: true,
            evidence: rp.detail,
            detail: '平台已渲染上传后的预览（' + rp.detail + '），继续等待上传完成',
          };
        }
      } catch (e) { /* 探针失败按没有证据处理 */ }
    }
    // 平台配置了 formUrl 时，「页面已切到发布表单且表单里有视频」就是接收证据。
    // 抖音的上传页会在完成时整页换成表单，文件交付后输入框不复存在、也没有进度文案，
    // 只有这条判据能证明"平台确实收下了文件"（job_8fd7ea22528e 就是在这里被误杀的）。
    if (formProbe) {
      try {
        const form = await formProbe();
        if (form && form.state === 'ready') return { ok: true, kind: 'form', evidence: form.detail };
      } catch (e) { /* 探测失败不改变其它判据 */ }
    }
    if (base && text.indexOf(base) >= 0) return { ok: true, kind: 'name', evidence: '页面已出现文件名' };
    // 上传区文案从「点击上传/拖动入此区域」变成「更换/重新上传」= 平台已接收文件。
    // 百家号实测（2026-11-09）：上传期间既不出现"上传中"也没有任何百分比文字，
    // 但上传区会从「点击上传或将文件拖动入此区域」变成「更换」，这是唯一的页面级证据。
    const replaceHints = (opts && opts.replaceHints) || [];
    if (replaceHints.length && text) {
      const hit = replaceHints.find((word) => word && text.indexOf(word) >= 0);
      if (hit && !/点击上传|拖动入此区域/.test(text)) {
        return { ok: true, kind: 'area', evidence: '上传区已切换为「' + hit + '」' };
      }
    }
    if (inputLocator) {
      const count = await countInputFiles(inputLocator);
      if (count > 0) {
        filesSeen = count;
        return { ok: true, kind: 'files', evidence: '文件输入框已接收文件（' + count + ' 个）' };
      }
    }
    // AI 学到的本地规则（t9）：selector 出现就当作"平台已经开始接收"的补充证据。
    // 只追加、不替代上面的判据；selector 无效/页面没有它时静默跳过。
    if (learnedSelector) {
      try {
        const seen = await page.locator(learnedSelector).first().count();
        if (seen) return { ok: true, kind: 'learned', evidence: 'AI 规则命中：' + learnedSelector };
      } catch (e) { /* 无效 selector 当作没命中 */ }
    }
    if (text) last = text.slice(0, 80);
    try {
      await page.waitForTimeout(pollMs);
    } catch (e) {
      break;
    }
  }
  const waited = Math.round((Date.now() - t0) / 1000);
  // 只有"文件确实交付了 / 确实看到了上传请求"才算 uncertain：
  // 其余情况（塞进装饰框）必须继续如实判"没开始"，否则会白等 30 分钟。
  const uncertain = !!(filesSeen || requestsSeen);
  return {
    ok: false,
    kind: uncertain ? 'uncertain' : 'none',
    uncertain,
    evidence: last || '页面没有出现任何上传迹象',
    detail: uncertain
      ? '平台已接收文件（' + (requestsSeen ? '已发出上传请求' : '输入框里已有文件') + '），'
        + waited + 's 内没读到进度/完成文案；可能用的是自有进度组件，继续等待上传完成'
      : '提交后 ' + waited + 's 内：上传请求 0 个、输入框未收到文件、页面也没有进度文字 —— 判断为平台没有开始接收',
  };
}

/** 上传类请求的特征（用于在没有进度 UI 的平台上判断"平台已经在收文件了"） */
// 上传请求的特征串。百家号 2026-11-09 实测走的是 materialui/video/preuploadvideo →
// materialui/video/uploadvideo（分片）→ materialui/video/compuploadvideo → pcui/video/process，
// 原来的 fileplatform/upload.json/chunk/oss/tos- 一个都不命中，导致"上传已开始"没证据。
const UPLOAD_URL_RE = /(fileplatform|upload\.json|upload\/fragment|upload\/complete|upload\/resume|uploadvideo|preuploadvideo|compuploadvideo|pcui\/video\/process|multipart|chunk|oss|kodo|tos-|cos\.ap)/i;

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
 *   此入口围绕已定位的上传区构造 File/DataTransfer，派发 DOM 拖拽事件。
 *   拖拽交付后仍由上传状态与编辑器校验判断组件是否真正处理文件。
 *
 * @returns {Promise<{ok:boolean, detail:string, at?:{x:number,y:number}}>}
 */
async function dropFileOnPage(page, targetSelectors, filePath) {
  const list = (Array.isArray(targetSelectors) ? targetSelectors : [targetSelectors]).filter(Boolean);
  let box = null;
  let used = '';
  let target;
  const roots = locatorRoots(page);
  for (const sel of list) {
    for (const root of roots) {
      try {
        const matches = root.locator(sel);
        for (let i = 0, count = await matches.count(); i < count; i++) {
          const b = await matches.nth(i).boundingBox();
          if (!b || b.width < 4 || b.height < 4) continue;
          box = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
          used = sel;
          target = matches.nth(i);
          break;
        }
      } catch (e) { /* Continue with other frames and candidates. */ }
      if (box) break;
    }
    if (box) break;
  }
  if (!box) {
    return { ok: false, detail: '未定位到有效的平台拖拽上传区，请检查上传入口' };
  }

  try {
    await dropFilesFromDataTransfer(target, filePath);
    return { ok: true, detail: '已通过 File/DataTransfer 拖入 ' + used, at: box, target: used };
  } catch (e) {
    return { ok: false, detail: '拖拽派发失败：' + String(e.message || e).slice(0, 120) };
  }
}


/* 视频号正文（含话题）：落笔方式照抄蚁小二 shipinghaoRun.js:314-344。
 *
 * 参考实现（生产在跑的版本）是：
 *   1. 在 .wujie_iframe 的 shadowRoot（无 shadow 时就是 micro iframe 的 document）里
 *      找 .input-editor 与 .quick-btns > .finder-tag-wrap.btn；
 *   2. 纯文本用 document.execCommand('insertText') 直接写进编辑器元素；
 *   3. 每个话题先 tag.click()，再写话题名 —— 快捷按钮负责插入 '#' 并摆好光标。
 *
 * 旧实现用 page.keyboard.insertText 跟着键盘走：点完快捷按钮焦点落在按钮上，
 * 字符全写进了按钮，回读一句都对不上，最终报「编辑区重新挂载或内容未保留」
 * （2026-11-16 视频号 job_a664941f27ab 实测两次，正文一直空着）。
 * 这里改成"元素级写入选区"，与参考实现同一条路；快捷按钮找不到时退回字面量话题串，
 * 保证正文一定落地（宁可少一个话题标签，也不能整段正文写不进去）。
 */
async function insertIntoEditable(field, text) {
  const value = String(text == null ? '' : text);
  if (!value) return false;
  try {
    return await field.evaluate((el, val) => {
      const doc = el.ownerDocument;
      const view = doc.defaultView;
      try { el.focus(); } catch (e) { /* 已是焦点 */ }
      const range = doc.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = view.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      let ok = false;
      try { ok = doc.execCommand('insertText', false, val); } catch (e) { ok = false; }
      if (!ok) {
        // execCommand 被页面禁用时退回 Range 插入：不触发平台的话题联想，但文字一定落地
        const node = doc.createTextNode(val);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      el.dispatchEvent(new view.InputEvent('input', { bubbles: true, inputType: 'insertText', data: val }));
      return true;
    }, value);
  } catch (e) {
    return false;
  }
}

async function clickChannelsTopicBtn(field) {
  // 快捷话题按钮与编辑器必须属于同一个 root（shadowRoot 或 frame document），
  // 否则就会点到外层页面的按钮上；找不到时返回 false，由调用方走字面量路线。
  try {
    return await field.evaluate((el) => {
      const root = el.getRootNode();
      const buttons = [...root.querySelectorAll('.quick-btns > .finder-tag-wrap.btn')]
        .filter((btn) => btn.getClientRects().length && getComputedStyle(btn).visibility !== 'hidden');
      if (!buttons.length) return false;
      buttons[0].click();
      return true;
    });
  } catch (e) {
    return false;
  }
}

async function fillChannelsDescription(page, field, text, timeout) {
  const value = String(text == null ? '' : text);
  // 先清空：重试是幂等的，光标也必须贴着编辑器末尾话题按钮才拿得到正确插入点
  try { await field.fill('', { timeout }); } catch (e) { /* 旧版编辑器不认 fill，继续 */ }
  try { await field.focus({ timeout: Math.min(timeout, 10000) }); } catch (e) { /* 继续 */ }
  let cursor = 0;
  let plainTopics = 0;
  const topics = [...value.matchAll(/#[^#\s]+#?/gu)];
  for (const match of topics) {
    const before = value.slice(cursor, match.index);
    if (before) await insertIntoEditable(field, before);
    const clicked = await clickChannelsTopicBtn(field);
    if (clicked) {
      // 快捷按钮会重设光标位置，等它落位再写字（参考实现同样 wait 500ms）
      await page.waitForTimeout(300);
    } else {
      plainTopics++;
      await insertIntoEditable(field, '#');
    }
    await insertIntoEditable(field, match[0].slice(1));
    cursor = match.index + match[0].length;
    // 空格既结束话题联想，也保证相邻话题不会粘在一起；原文本紧跟换行/标点时不补，
    // 否则会把「话题后换行」写成「话题后空格+换行」，回读就与原稿对不上
    if (cursor >= value.length || value[cursor] === ' ') {
      await insertIntoEditable(field, ' ');
      if (value[cursor] === ' ') cursor += 1;
    }
  }
  if (cursor < value.length) await insertIntoEditable(field, value.slice(cursor));
  if (!topics.length) return 'channels:plain';
  return plainTopics ? 'channels:topics' + plainTopics + '/' + topics.length : 'channels:topics';
}

/* 回读比对：普通平台逐字比对；视频号会把话题渲染成标签节点，回读里的 '#'
 * 可能被吃掉、补上或被换成标签文本，所以去掉 '#' 与所有空白后再比一次。 */
function editableTextMatches(actual, expected, looseTopics) {
  const norm = (value) => String(value == null ? '' : value)
    .replace(/\r\n/g, '\n')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    /* 连续空行折叠：抖音的 editor-kit（ace-line）会把 body 里的 '\n\n' 折成一个换行，
     * 而 composeBody 用 '\n\n' 拼接话题行 —— 2026-11-16 job_4064b8614bef 就是因此
     * 回读永远对不上、被判「正文没写进去」，截图里正文其实已经在了。 */
    .replace(/\n{2,}/g, '\n');
  const a = norm(actual).trim();
  const b = norm(expected).trim();
  if (a === b) return true;
  if (!looseTopics) return false;
  const strip = (s) => s.replace(/#/g, '').replace(/\s+/g, '');
  return strip(a) === strip(b);
}


/**
 * 等待可编辑字段，并在上传结束后的 SPA 重建期间重新定位重试。
 *
 * @param {object} [opts] 第 5 个可选参数：
 *   - rpa：平台级拟人输入配置（platform.rpa）。为 null / enabled 为假时走原的一次性 fill，
 *     行为与改动前完全一致；为真时先用 getRpaLib().humanType 逐字符真按键（三级降级在它内部）。
 *   - report：可选出参对象，humanType 完成后把 {mode, chars, elapsed, keydowns} 写进去，
 *     让 steps detail 能显示「拟人输入(keydown) 用时 41s」，降级到 bulk-insert 一目了然。
 * @returns {Promise<string>} 'fill' | 'human:<mode>' | 'human-failed:fill'
 *   humanType 抛错（连 hover/点击/清空都失败）时退回一次性 fill，返回值带前缀，
 *   否则"降级了"就没人知道。两条分支都走同一套回读校验。
 */
async function fillEditorField(page, selectors, text, timeoutMs = 45000, opts = {}) {
  const started = Date.now();
  let lastError = null;
  const rpa = (opts && opts.rpa) || null;
  const report = (opts && opts.report) || null;
  const useRpa = !!(rpa && rpa.enabled);
  /* 拟人输入按字数计费：默认 45s 只够约 180 字（实测 255 字要 49s），1000 字正文必然把预算耗尽，
   * 重试时 remaining 直接 ≤0 会跳过重试抛「超时」，看起来像选择器坏了。
   * 系数按实际速度的 2 倍留余量：typeDelay 上限 420ms/字 + 标点停顿 + 每 8~16 字一次思考停顿，
   * 1000 字最慢约 10 分钟，取 800ms/字 + 30s 挂载余量（约 14 分钟）覆盖一次完整重试。
   * 非 rpa 平台仍是原 45s，行为一字不变。 */
  const budgetMs = useRpa
    ? Math.max(timeoutMs, Array.from(String(text == null ? '' : text)).length * 800 + 30000)
    : timeoutMs;
  do {
    if (page.isClosed && page.isClosed()) throw new Error('编辑页面已关闭');
    const field = await pickSelector(page, selectors, { editable: true });
    if (field) {
      try {
        let how = 'fill';
        const fillTimeout = () => Math.max(1, Math.min(10000, budgetMs - (Date.now() - started)));
        if (opts.inputMode === 'channels') {
          how = await fillChannelsDescription(page, field, text, fillTimeout());
        } else if (useRpa) {
          try {
            // humanType 自带清空 + 回读，但编辑器可能在上传完成后重挂，所以外层 do-while
            // 仍重新 pickSelector 做一次独立回读；不一致就重试（humanType 先 clearField，幂等）。
            const typed = await getRpaLib().humanType(page, field, text, Object.assign({}, rpa));
            how = 'human:' + typed.mode;
            if (report) Object.assign(report, typed);
            if (typed.mode === 'bulk-insert') {
              // 退化路径：整段 insertText 与改动前行为等价，逐字符 keydown 痕迹全无。
              // 静默降级会把"拟人输入已生效"变成假话，必须显式告警。
              console.warn('[publish] 拟人输入降级为 bulk-insert（整段 insertText，无逐字符 keydown）：' +
                typed.chars + ' 字，回读' + (typed.verified ? '一致' : '仍不一致') +
                (typed.keydownDiff ? '；LV1 差异 ' + typed.keydownDiff : '') +
                (typed.insertDiff ? '；LV2 差异 ' + typed.insertDiff : ''));
            }
          } catch (e) {
            // humanType 内部已三级降级，还抛说明连 hover/点击/清空都失败：退回一次性 fill，
            // 不要让整个字段直接判失败。
            await field.fill(text, { timeout: fillTimeout() });
            how = 'human-failed:fill';
          }
        } else {
          // fill also supports contenteditable. Replacement makes retries idempotent.
          await field.fill(text, { timeout: fillTimeout() });
        }
        // Upload completion can rebuild the editor just after input. Verify
        // the newly resolved field, rather than trusting a detached old node.
        await page.waitForTimeout(250);
        const current = await pickSelector(page, selectors, { editable: true });
        const actual = current && await readEditableText(current);
        if (current && editableTextMatches(actual, text, opts.inputMode === 'channels')) return how;
        lastError = new Error('编辑区重新挂载或内容未保留，正在重试填写');
      } catch (error) {
        lastError = error;
      }
    }
    const remaining = budgetMs - (Date.now() - started);
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(1000, remaining));
  } while (Date.now() - started < budgetMs);
  throw lastError || new Error('等待标题/正文输入框可编辑超时');
}


/**
 * 复核某个字段当前内容是否就是我们写进去的那段（只读，不写入）。
 *
 * 为什么需要独立的"只读复核"：上传中先把文案写上（fillWhileUploading）之后，
 * 上传完成时 SPA 常会重建编辑区，内容可能被冲掉。只看"我之前填成功过"这个变量
 * 就是典型的"以为填了、页面上其实是空的"，所以填完还要能回读一次。
 */
async function fieldMatches(page, selectors, text, looseTopics = false) {
  try {
    const field = await pickSelector(page, selectors, { editable: true });
    if (!field) return false;
    const actual = await readEditableText(field);
    return editableTextMatches(actual, text, looseTopics);
  } catch (e) {
    return false;
  }
}

/**
 * 只读回读字段当前内容（带 actual），用于"被平台覆盖"类问题的取证。
 * fieldMatches 只给布尔值，排障时看不出页面里到底是什么，所以单独留一份原文。
 */
async function readFieldValue(page, selectors) {
  try {
    const field = await pickSelector(page, selectors, { editable: true });
    if (!field) return { found: false, actual: '' };
    const actual = await readEditableText(field);
    return { found: true, actual: String(actual == null ? '' : actual) };
  } catch (e) {
    return { found: false, actual: '' };
  }
}

async function verifyField(page, selectors, text) {
  const read = await readFieldValue(page, selectors);
  const normalize = value => String(value == null ? '' : value).replace(/\r\n/g, '\n').replace(/\u200b/g, '').replace(/\u00a0/g, ' ').trim();
  return {
    ok: read.found && normalize(read.actual) === normalize(text),
    found: read.found,
    actual: read.actual,
  };
}

/* ---------------- AI 学到的本地规则（t9） ----------------
 * 数据源：data/ai-assist/learned.json（AI 调试期通过 ai-assist.learn() 写入）。
 * 原则：learned 只做「追加证据 / 追加候选」，永远不替代现有判据；learned 为空或
 * ai-assist 不可用时，行为必须和以前完全一致。
 *   - 上传开始/完成：规则里的 selector 作为额外证据（命中即算已开始/已完成）；
 *   - 封面：现有入口都失败时，用规则里的 selector 直接塞 file input 再试一次；
 *   - 标题/正文：规则 selector 插到候选列表最前面，后面的通用兜底保持不变。
 * 每次真正用到规则都记一条「AI 规则命中：…」步骤，并回写 success/fail 次数。
 */
let aiAssistRef;
let aiAssistBroken = false;

function getAiAssist() {
  if (aiAssistBroken) return null;
  if (aiAssistRef !== undefined) return aiAssistRef;
  try {
    aiAssistRef = require('./ai-assist');
  } catch (e) {
    aiAssistBroken = true;
    aiAssistRef = null;
  }
  return aiAssistRef;
}

/** 读环境变量：vm 测试沙箱里可能没有 process，读不到就当没配。 */
function aiEnv(name) {
  try {
    return typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
  } catch (e) {
    return undefined;
  }
}

function aiAssistEnabled() {
  return String(aiEnv('AH_AI_ASSIST') || '') === '1';
}

function aiLearnThreshold() {
  const raw = Number(aiEnv('AH_AI_LEARN_MIN'));
  return Number.isFinite(raw) && raw > 0 ? raw : 2;
}

/** 查一条可用规则：有 selector、successCount 达阈值、失败次数没压过成功次数。 */
function aiRuleFor(platform, step) {
  const ai = getAiAssist();
  if (!ai || !platform || !platform.id || !step) return null;
  let rule = null;
  try { rule = ai.lookup({ platform: platform.id, step }); } catch (e) { return null; }
  if (!rule || !rule.selector) return null;
  const success = Number(rule.successCount) || 0;
  const fail = Number(rule.failCount) || 0;
  if (success < aiLearnThreshold()) return null;
  // 失败次数追平成功次数就降级：这条规则在这台机器上已经不可靠了
  if (fail >= success) return null;
  return rule;
}

/** 便捷取规则 selector；没有可用规则时返回空串。 */
function aiRuleSelector(platform, step) {
  const rule = aiRuleFor(platform, step);
  return rule ? String(rule.selector || '').trim() : '';
}

/** 把学到的 selector 插到候选列表最前面（去重，避免同一个框被填两遍）。 */
function aiPrependedSelectors(platform, step, selectors) {
  const list = Array.isArray(selectors) ? selectors.slice() : [];
  const rule = aiRuleFor(platform, step);
  if (!rule) return list;
  const selector = String(rule.selector || '').trim();
  if (!selector) return list;
  return [selector].concat(list.filter((s) => s !== selector));
}

/** 规则命中结果回写：成功 +1、失败 +1（失败多了下次 aiRuleFor 会跳过）。 */
function aiRuleFeedback(platform, step, rule, ok, note) {
  if (!rule) return;
  const ai = getAiAssist();
  if (!ai) return;
  try {
    ai.learn({
      platform: platform.id,
      step,
      selector: rule.selector,
      ref: rule.ref || '',
      evidence: rule.evidence || '',
      note: String(note || '').slice(0, 300),
      success: !!ok,
    });
  } catch (e) { /* 规则库写失败不影响发布 */ }
}

/** 规则里的 selector 若在页面上出现，就作为「上传已开始/已完成」的补充证据。 */
async function aiRuleSelectorVisible(page, platform, step) {
  const rule = aiRuleFor(platform, step);
  if (!rule) return null;
  try {
    const count = await page.locator(rule.selector).count();
    if (count > 0) return { rule, detail: 'AI 规则命中：' + step + ' → ' + rule.selector };
  } catch (e) { /* 无效 selector 当作没命中 */ }
  return null;
}

/** 上传完成检测的补充证据：只有 ai-assist 规则命中时才返回 ready。 */
async function aiLearnedReadyProbe(page, platform) {
  const hit = await aiRuleSelectorVisible(page, platform, 'upload-done');
  if (!hit) return null;
  return { state: 'ready', detail: hit.detail };
}

/** AH_AI_ASSIST=1 时导出快照+轨迹给外部 AI/人工接入；失败只记步骤，不阻断。 */
async function aiExportSnapshot(acc, reason) {
  if (!aiAssistEnabled() || !acc || !acc.id) return null;
  const ai = getAiAssist();
  if (!ai) return null;
  try {
    const shot = await ai.snapshot({ accountId: acc.id });
    if (!shot || !shot.ok) {
      return { ok: false, detail: (shot && shot.error) || '快照导出失败' };
    }
    return {
      ok: true,
      detail: '已导出 AI 快照 ' + (shot.screenshotRel || shot.pageId || '') +
        '（ref ' + (shot.refCount || 0) + '）',
    };
  } catch (e) {
    return { ok: false, detail: '快照导出失败：' + ((e && e.message) || e) };
  }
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
  // 所有平台都要按 descMax 兜一次：adapt 只截 desc 本身，话题行是后面追加的，
  // 而且 titleAsText 之外的平台（百家号 作品描述 50 字）超长会被平台静默截掉，
  // 截在平台手里不如截在我们这里（步骤里还能看到字数）。
  if (pub.descMax > 0 && Array.from(text).length > pub.descMax) {
    text = Array.from(text).slice(0, pub.descMax).join('');
  }
  return text;
}

/* preview 模式：只探测表单结构，不上传不填写（实现见 lib/publish-common.js） */
const probeSelectorsOf = (platform) => (platform && platform.publish && platform.publish.selectors) || {};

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
 * **页面打开过久一直不出表单时刷新页面重试，而不是直接判失败**：
 *   1. 2026-11-04 快手实测：直连发布页有概率渲染成「应用加载失败，请刷新重试」，
 *      页面里一个 file 框都没有，刷一次就好；
 *   2. 2026-11-08 快手实测：页面只剩侧栏空壳（正文 146 字、0 个 file 框，连失败文案
 *      都没有），旧逻辑只认失败文案，于是等满 25s 就判「视频未开始上传」——
 *      这种空壳同样只有刷新能救。
 * 现在口径统一为「打开时间过久 = 等满一轮仍没有表单」：reload 后继续等，
 * 最多刷新 maxReloads 次。被路由守卫踢回内容管理/登录页时不在这里刷，
 * 交给调用方重新进入发布页（刷一张内容管理页没有意义）。
 *
 * @param {{maxReloads?:number, reloadWaitMs?:number, onReload?:(n:number, elapsedMs:number)=>void}} [options]
 */
const FORM_RELOAD_MAX = 2;         // 等不到表单时最多刷新几次（0 = 保持旧行为，只等一轮）
const FORM_RELOAD_WAIT_MS = 20000; // 每次刷新页面后继续等表单的时间

async function waitForForm(page, platform, timeoutMs = 25000, options = {}) {
  const t0 = Date.now();
  const maxReloads = Number.isInteger(options.maxReloads) ? Math.max(0, options.maxReloads) : FORM_RELOAD_MAX;
  const reloadWaitMs = Number.isInteger(options.reloadWaitMs) && options.reloadWaitMs > 0
    ? options.reloadWaitMs
    : Math.min(timeoutMs, FORM_RELOAD_WAIT_MS);
  let last = { files: 0, titleCount: 0, descCount: 0, submitCount: 0 };
  const loop = async (budget) => {
    const start = Date.now();
    while (Date.now() - start < budget) {
      last = await probeForm(page, probeSelectorsOf(platform));
      const total = last.files + last.titleCount + last.descCount;
      if (total > 0) return total;
      await page.waitForTimeout(1500);
    }
    return 0;
  };

  let total = await loop(timeoutMs);
  let reloads = 0;
  let offRoute = false;
  const targetUrl = platform && platform.publish && platform.publish.url;

  while (!total && reloads < maxReloads) {
    if (page.isClosed && page.isClosed()) break;
    offRoute = !!targetUrl && !routeMatches(page.url(), targetUrl);
    if (offRoute) break;
    if (typeof page.reload !== 'function') break; // 测试桩/旧页面对象没有 reload：保持旧行为
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (e) {
      break; // 页面正在跳转/已经关闭：再等也只会得到一堆采样错误
    }
    reloads += 1;
    // 表单和上传分别核验，持续轮询页面无需等待 networkidle。
    if (typeof options.onReload === 'function') {
      try { options.onReload(reloads, Date.now() - t0); } catch (e) {}
    }
    total = await loop(reloadWaitMs);
  }

  return { counts: last, total, ms: Date.now() - t0, reloaded: reloads > 0, reloads, offRoute };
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
    try { await btn.click({ timeout: 8000 }); } catch (e) { return false; }
    await page.waitForTimeout(1500);
    return true;
  };

  if (cfg.resumeFirst) {
    if (await clickText(cfg.resume || '继续编辑')) {
      return '已继续编辑平台保留的草稿，本次视频及文案将在后续步骤替换，请核对后确认';
    }
    return '检测到未发布草稿，但未能进入编辑区（需人工处理）';
  }

  if (await clickText(cfg.discard || '放弃')) {
    return '检测到上次未发布的草稿，已点「' + (cfg.discard || '放弃') + '」开新的发布任务（旧草稿已丢弃）';
  }
  if (await clickText(cfg.resume || '继续编辑')) {
    return '检测到未发布草稿，未能点「放弃」，已点「' + (cfg.resume || '继续编辑') +
      '」进入编辑区 —— 旧草稿的文案可能仍在，请核对后再发布';
  }
  return '检测到未发布草稿，但没找到「放弃/继续编辑」按钮（需人工处理）';
}

/**
 * 视频号「草稿自动恢复」清理。
 *
 * 现场规律（2026-11-16 真实账号 + 截图取证）：视频号会把上一次没发出去的稿件
 * 自动恢复进「发表视频」表单 —— 打开 /platform/post/create 时视频、封面都已经在，
 * 页面上根本没有上传 input，于是上传步报「已尝试 0 个视频输入框，平台均未开始接收」；
 * 更糟的是如果继续按流程填表发表，会把**上一次的旧视频**当成本次内容发出去。
 *
 * 所以进发布页后先确认表单是空的：已经有视频就先点视频下方的「删除」，
 * 再点确认弹层「删除后需重新上传」里的「删除」，等上传区回来。
 * 全部用 Playwright locator（会穿透 shadow DOM），evaluate/querySelectorAll 在视频号上
 * 看不见这些节点（wujie 微前端把界面渲染在 shadow root 里）。
 */
async function clearChannelsDraft(page) {
  /* 草稿态的唯一可靠标志：视频下方那个小「删除」按钮**可见**。
   * 不能用「有没有 file input / 有没有『支持上传』文案」判断 —— 上传区隐藏后
   * 那些节点仍留在 DOM 里，看不见但 count 不为 0，会把草稿态误判成空表单。 */
  const findDeleteBtn = async () => {
    for (const f of page.frames()) {
      /* 用 text= 引擎而不是 getByText(exact)：视频号的按钮是 shadow DOM 里的 div，
       * text= 能稳定命中（已用 ai-assist 的 dryRun 验证过 frame0/tag=div/text=删除），
       * 而 getByText 的 exact 在带空白的包装节点上常常一个都挑不出来。 */
      const cands = f.locator('text=删除');
      const n = Math.min(await cands.count().catch(() => 0), 30);
      for (let i = 0; i < n; i += 1) {
        const c = cands.nth(i);
        if (!(await c.isVisible().catch(() => false))) continue;
        const box = await c.boundingBox().catch(() => null);
        if (!box || box.width > 160 || box.height > 60) continue;
        return c;
      }
    }
    return null;
  };

  /* 视频号那个「删除」按钮是悬停才渲染的：页面停着不动时 DOM 里根本没有这段文字
   * （实测 counts f0=0,f1=0,f2=0，但鼠标移上去就出现）。所以找不到就先 hover 视频区再找。 */
  const findDeleteBtnWithHover = async () => {
    const direct = await findDeleteBtn();
    if (direct) return direct;
    for (const f of page.frames()) {
      const vids = f.locator('video');
      const n = Math.min(await vids.count().catch(() => 0), 3);
      for (let i = 0; i < n; i += 1) {
        const v = vids.nth(i);
        if (!(await v.isVisible().catch(() => false))) continue;
        const box = await v.boundingBox().catch(() => null);
        if (!box) continue;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
        await page.waitForTimeout(700);
        const hit = await findDeleteBtn();
        if (hit) return hit;
      }
    }
    return null;
  };

  const dbg = (msg) => {
    try {
      const fs = require('fs');
      const path = require('path');
      const dir = path.join(process.cwd(), 'data', 'ai-assist');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'draft-debug.log'), new Date().toISOString() + ' [channels-draft] ' + msg + '\n');
    } catch (e) { /* 诊断日志失败不能影响主流程 */ }
  };

  /* 视频号那个「删除」按钮只在鼠标停在视频区上时才渲染，而且草稿表单是懒加载的：
   * 进页面时 DOM 里常常一个字都没有（实测 counts f0=0,f1=0,f2=0，几秒后才有）。
   * 所以这里不能"看一眼没有就走人"，要在 12 秒内反复 hover 左栏（视频/封面预览所在的一列）
   * 并重扫，确认这次发布页到底是"空表单"还是"恢复了上一次的草稿"。 */
  const hoverPoints = [[420, 300], [700, 380], [700, 560], [860, 240], [700, 240]];
  const delBtn = await (async () => {
    /* 空表单有"支持上传 8 小时以内…"的可见提示，有它就不用陪 12 秒 */
    for (const f of page.frames()) {
      const hint = f.locator('text=支持上传');
      if (await hint.count().catch(() => 0) && await hint.first().isVisible().catch(() => false)) {
        dbg('blank form (visible upload hint)');
        return null;
      }
    }
    const until = Date.now() + 12000;
    let hit = null;
    let round = 0;
    while (Date.now() < until) {
      round += 1;
      hit = await findDeleteBtn();
      if (hit) { dbg('delete btn found at round ' + round); return hit; }
      for (const [x, y] of hoverPoints) {
        await page.mouse.move(x, y).catch(() => {});
        await page.waitForTimeout(220);
        hit = await findDeleteBtn();
        if (hit) { dbg('delete btn found after hover(' + x + ',' + y + ') round ' + round); return hit; }
      }
      await page.waitForTimeout(600);
    }
    return null;
  })();
  if (!delBtn) {
    const counts = [];
    for (let fi = 0; fi < page.frames().length; fi += 1) {
      const f = page.frames()[fi];
      counts.push(`f${fi}=` + await f.locator('text=删除').count().catch(() => -1));
    }
    dbg('no delete btn, url=' + page.url() + ' counts=' + counts.join(','));
    return { removed: false, ok: true, detail: '' };
  }

  try {
    await delBtn.click({ timeout: 5000 });
  } catch (e) {
    await delBtn.click({ force: true, timeout: 5000 }).catch(() => {});
  }

  /* 二次确认弹层：「删除后需重新上传」→ 删除 */
  let confirmBox = null;
  for (let round = 0; round < 2 && !confirmBox; round += 1) {
    await page.waitForTimeout(400);
    for (const f of page.frames()) {
      const pop = f.locator('div:has-text("删除后需重新上传")').last();
      const btn = pop.locator('button:has-text("删除")').last();
      if (await btn.isVisible().catch(() => false)) { confirmBox = btn; break; }
    }
  }
  if (confirmBox) {
    try { await confirmBox.click({ timeout: 5000 }); } catch (e) { await confirmBox.click({ force: true, timeout: 5000 }).catch(() => {}); }
  }

  const until = Date.now() + 20000;
  let ok = false;
  while (Date.now() < until) {
    if (!(await findDeleteBtnWithHover())) { ok = true; break; }
    await page.waitForTimeout(400);
  }
  return {
    removed: true,
    ok,
    detail: ok
      ? '已删除平台恢复的上一次草稿，回到空的上传区（避免把旧视频当成这次的内容发出去）'
      : '已点「删除」，但 20s 内上传区没有回来 —— 建议人工看一眼这个页面',
  };
}

/* ---------------- 单账号执行 ---------------- */

/**
 * 账号环境租约外框：整条 runItem 在"这个账号此刻只有我在动浏览器"的前提下执行。
 *
 * 为什么必须在最外层拿：openStrict 自己也会拿同一把租约，外层先拿住之后内层就是重入
 * （同 owner 只续期，不排队、不递增代次），于是上传/填表/提交这一长段不会被采集、
 * 巡检、另一条发布插进来把页面导航走。裸 acquire + finally release 会踩到重入的坑
 * （内层释放会把外层还在用的租约放掉），所以统一用 withLease 的深度计数。
 *
 * 专有 API 平台（星车场）不碰浏览器，不为它占账号环境；租约模块不可用时退化为无租约，
 * 绝不让"互斥"这件事把整条发布链拖垮。
 */
async function runItem(job, item, mode, opts = {}) {
  let control;
  try { control = require('./task-control'); } catch (_) { /* isolated legacy fixtures */ }
  if (control) return control.run(job.id, item.accountId, () => runControlledItem(job, item, mode, opts));
  return runControlledItem(job, item, mode, opts);
}
async function runControlledItem(job, item, mode, opts = {}) {
  const acc = store.getAccount(item.accountId);
  const platform = acc ? getPlatform(acc.platform) : null;
  const needsBrowser = !(platform && platform.engine === 'xccqc-api');
  const leaseMod = getAccountLease();
  if (!acc || !needsBrowser || !leaseMod) return runItemBody(job, item, mode, opts, null);

  const owner = ownerOf(job, item);
  try {
    return await leaseMod.withLease(item.accountId, {
      owner, ttlMs: 15 * 60 * 1000, waitMs: 90000, reason: '发布任务（' + mode + '）',
    }, (lease) => runItemBody(job, item, mode, opts, lease));
  } catch (e) {
    if (!e || !e.isLeaseError) throw e;
    /* 账号环境被别的流程占着：不抢占、不判失败，落 blocked 并给一个 60s 后的重试时间。
     * 判失败会让整批任务收敛成 failed，而实际情况只是"这个账号此刻有人用"。 */
    const holder = (e.holder && e.holder.reason) || e.message;
    const msg = '账号环境正在被占用（' + shortText(holder, 80) + '），本次未执行，已排队等待；不会抢占正在编辑的窗口';
    const cpLib = getJobCheckpoint();
    store.updateJobItem(job.id, item.accountId, {
      status: 'need_confirm',
      executionStatus: 'blocked',
      message: msg,
      ...(cpLib ? { checkpoint: cpLib.mergeCheckpoint(item, { nextRunAt: new Date(Date.now() + 60000).toISOString() }) } : {}),
    });
    try { store.addLog(item.accountId, 'publish', '[租约] ' + msg, 'warn'); } catch (err) { /* 日志失败不影响结论 */ }
    return 'need_confirm';
  }
}

/**
 * runItem 主体。lease 是外层已持有的账号租约（没有则为 null）。
 * 拆成独立函数只是为了能把它整体包在 withLease 里，业务逻辑一行没动。
 */
async function runItemBody(job, item, mode, opts = {}, lease = null) {
  /* 分步断点（lib/publish-stages.js）。断点默认关闭：只有 options.breakAt 命中白名单时才停。
   * 全链路所有 pass() 调用点都是"这一步的边界"，不传 breakAt 时它们只往 item.stageTrace 记一行。 */
  const stages = getStages();
  const breakAt = stages.normalizeBreakAt(opts && opts.breakAt);
  const steps = [];
  // 每加一步就落盘，前端轮询能看到"正在做第几步"
  const flush = () => store.updateJobItem(job.id, item.accountId, { steps: steps.slice() });
  const step = (name, ok, detail) => {
    steps.push({ name, ok: !!ok, detail: detail || '', at: new Date().toISOString() });
    store.updateJobItem(job.id, item.accountId, { currentStep: name, heartbeatAt: new Date().toISOString() });
    flush();
    /* 顺手续租。发布一条大视频要"上传 + 等转码 + 填表 + 封面"，十几分钟很常见，
     * 而租约默认 10-15 分钟到期。到期后账号环境会被别的流程拿走，
     * 两个流程同时开同一个 profile 的新页面 —— 界面看不出来，填写会被互相导航掉。
     * step() 是这条链唯一稳定的心跳点（每一步都走它），比到处插 renew 可靠。 */
    if (lease) {
      try { const lm = getAccountLease(); if (lm) lm.renew(lease); } catch (e) { /* 续租失败交给 TTL 兜底 */ }
    }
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
  let receiptWatch = null;
  let acc = null;
  let finalStatus = 'failed';
  let finalMessage = '';
  /* false = 这次派发没有真正执行（同一条目被另一次派发占着），出口不写任何状态，
   * 否则会把正在跑那一条的 status/steps 覆盖成「这次」的空壳。 */
  let finalize = true;
  // Track background placement for cleanup and manual handoff.
  let backgroundRun = false;

  /* ---- 新语义（goal / executionStatus / platformStatus / 自校验）的本次执行状态 ---- */
  const js = getJobStatus();
  const validLib = getJobValidation();
  const cpLib = getJobCheckpoint();
  const capLib = getPlatformCapability();
  /* 新语义是否可用：vm 夹具（白名单 require）里这些模块取不到，此时整条链退回旧行为。
   * 旧任务（没有 schemaVersion）走的也是这条路 —— 它们的收口结论必须一字不变。 */
  const semantic = !!(js && validLib && cpLib && capLib);
  const goal = goalOfJob(job);
  const goalJob = !!goal;
  /* 旧任务也要能回答"这次跑的是什么"：goal 写空串而不是编一个值，
   * 让读方一眼看出这是旧语义任务。 */
  let report = null;
  /* 本次要写进条目的平台事实。空串 = 本次不写（旧任务保持原样）。 */
  let platformOut = '';
  /* 当前阶段（job-status.STAGES 词表），随流程推进覆盖 */
  let stageOut = '';
  const setStage = (name) => {
    stageOut = String(name || '');
    if (!stageOut) return;
    store.updateJobItem(job.id, item.accountId, { stage: stageOut });
  };

  /* 并发派发保护：必须在把条目重置成 running 之前判定 —— 晚一步就会把正在执行的那一次的
   * steps 抹掉、状态随后被后来者覆盖。这是第一层互斥，引擎内部（xccqc 的 jobId::accountId 锁）是第二层。 */
  if (!claimItem(job.id, item.accountId)) {
    console.warn('[publish] 该条目正在执行中，本次派发已跳过（不改动状态）', job.id, item.accountId);
    return 'running';
  }

  try {
    /* 排队期间可能已经被同步计划覆盖成同步目标（源来自账号管理页手工维护的关联表）：
     * 这条内容会由源账号同步过去，这里再直接发一次就是重复投稿。
     * 判定放在试跑之前，finalize=false 让出口一个字都不写。 */
    if (!itemStillDispatchable(store, job.id, item.accountId)) {
      finalize = false;
      return 'skipped';
    }
    /* 重置成 running 放在 try 内：这一步会落盘，磁盘满/文件被锁时会抛；
     * 抛出点若在 try 外，finally 不执行 → 占位永不释放，该条目之后每次派发都会被自己挡住。 */
    store.updateJobItem(job.id, item.accountId, { status: 'running', readyForPublish: false, message: '开始处理', steps: [], screenshot: null });

    /* 1) 账号与平台 */
    acc = store.getAccount(item.accountId);
    if (!acc) {
      step('读取账号', false, '账号已删除，跳过');
      finalStatus = 'skipped';
      finalMessage = '账号已删除';
      return finalStatus;
    }
    const platform = getPlatform(acc.platform);
    /* 分步断点的上下文：账号/平台已定，后面每个阶段边界都用它记一行（命中断点时抛 StagePause） */
    const ctx = stages.createContext({
      store, job, item, acc, breakAt,
      label: item.accountName || (platform && platform.name) || '',
    });
    /* 1.2) 任务语义一次写清：goal / 内容修订号 / 平台能力快照。
     * 为什么要在所有 return 之前写：平台与内容此时都已确定，后面每个分支（风控冷却、
     * API 引擎、素材不合格…）只需要补"执行状态 + 平台事实"；语义字段如果写在后面，
     * 提前返回的条目就会缺 goal，另一条链读不到它。
     * contentRevision 任务级算一次、条目上冗余写 —— 收口 / 自动核验靠它判断
     * "这一条执行的是不是同一版内容"，没有它就没法区分"重试同一条"和"改了内容再发"。 */
    if (semantic && platform) {
      const contentRevision = cpLib.revisionOf(content);
      const capability = capLib.of(platform.id, content.contentType || 'video');
      // 先同步到内存对象：operationKey 要读 item.contentRevision
      item.contentRevision = contentRevision;
      store.updateJobItem(job.id, item.accountId, {
        /* goal 只在旧任务以外写：旧任务没有目标语义，写空串会让读方以为"有 goal 但值是空的" */
        ...(goalJob ? { goal } : {}),
        contentRevision,
        capability: capability.capabilities,
        checkpoint: cpLib.mergeCheckpoint(item, {
          operationKey: cpLib.operationKey(job, item),
          generation: lease ? lease.generation : 0,
          contentRevision,
        }),
      });
    }
    setStage('precheck');
    /* 自校验报告：一条目一份，逐项 append，出口统一落库（见 finally）。
     * 不重写平台逻辑，只在已有判定点旁边记"期望是什么、实际读到什么、凭什么"。
     * 专有 API 平台不建报告：它不经过浏览器，视频链的检查项一个都不适用。 */
    if (validLib && platform && platform.engine !== 'xccqc-api') {
      report = validLib.createReport({
        jobId: job.id,
        accountId: item.accountId,
        platform: platform.id,
        contentType: content.contentType || 'video',
        goal: goal || (job.mode || ''),
      });
    }
    /* 跨链风控冷却：同平台刚被采集 / 巡检撞出验证或限流时，发布一律不发。
       这是拦在这一层而不是等页面报错，因为一旦打到平台就已经算风险行为了。 */
    if (platform) {
      const risk = require('./platform-risk').blocked(platform.id);
      if (risk.blocked) {
        const msg = require('./platform-risk').describe(platform.id);
        step('风控冷却检查', false, msg);
        finalStatus = 'need_confirm';
        finalMessage = msg;
        store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: msg, riskLimited: true, retryAt: risk.retryAt, steps });
        return finalStatus;
      }
    }
    // 星车场这类「后台有开放接口」的平台走 HTTP 引擎：不启浏览器，步骤与落盘由下面的 finally 统一处理。
    // 放在 publish.url 校验之前，因为 API 平台不依赖发布页地址。
    if (platform && platform.engine === 'xccqc-api') {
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
    let coverContent = content;
    if (content.cover && !content.covers && !(content.cover.width && content.cover.height)) {
      const metadata = require('./media-spec').describeFile({ path: content.cover.path }, 'cover');
      if (metadata) coverContent = { ...content, cover: { ...content.cover, ...metadata } };
    }
    let pickedCover = resolveCoverFor(coverContent, platform.id);
    coverInfo = pickedCover.cover;
    const hasRequestedCover = !!(content.cover || (content.covers && (content.covers.portrait || content.covers.landscape)));
    if (platform.publish.required && platform.publish.required.cover && !hasRequestedCover && mode !== PARSE_MODE.PREVIEW) {
      const detail = platform.name + '要求视频封面，请准备封面后重新上传';
      step('检查必需封面', false, detail);
      if (report) report.fail('cover', { label: '必需视频封面', source: 'platform-rule', actual: '本次未提供封面', evidence: detail });
      finalStatus = 'need_confirm';
      finalMessage = detail;
      return finalStatus;
    }

    /* 1.45) 缺目标方向封面 → 用它方向的封面自动裁一张补上
     *
     * 为什么要这样做：平台 A 要横版、用户只给了竖版，是很常见的现实情况（手机拍的就是竖图）。
     * 改动前这里直接 need_confirm 停掉整个平台，用户得回去另找一张横图，或手动进裁剪器裁一次 ——
     * 而"竖图裁横图"本来就是一次确定性的裁切，只是需要判断主体在哪一边（public/cover-focus.js）。
     *
     * 边界：
     *   - 只在真发布（非 PREVIEW）时做：这一步要往磁盘写派生图，preview 是只读规划；
     *   - 只在"用户确实给了一张封面"时做：完全没封面的情况仍走上面的必需封面校验；
     *   - 裁不出来（ffmpeg 缺失 / 源图读不出 / 结果方向不对）就退回下面的"缺图"分支，
     *     绝不拿方向不对的图去发 —— 平台会按自己的裁剪框乱裁，用户看到的是"封面坏了"。 */
    let autoCoverNote = '';
    if (hasRequestedCover && !pickedCover.slot && mode !== PARSE_MODE.PREVIEW) {
      const autocrop = getCoverAutocrop();
      const wantedName = ((coverResolve.SLOT_META[pickedCover.wanted] || {}).name) || '目标方向封面';
      const filled = autocrop
        ? await autocrop.fillMissingCover(content, platform, { video: !!content.video })
        : { ok: false, wantedName: wantedName, reason: '自动裁切模块不可用' };
      if (filled.ok) {
        // content.covers 里多了一张，重新算一遍：pickedCover.slot 就对上平台要求了
        coverContent = content;
        pickedCover = resolveCoverFor(coverContent, platform.id);
        coverInfo = pickedCover.cover;
        autoCoverNote = filled.note || ('已自动裁出' + wantedName);
      } else {
        step('选择封面', false, '缺少' + wantedName + '，自动裁剪也失败了：' + filled.reason);
        finalStatus = 'need_confirm';
        finalMessage = '缺少' + wantedName + '，已停止该账号上传（自动裁剪失败：' +
          String(filled.reason || '').slice(0, 80) + '）';
        return finalStatus;
      }
    }

    if (hasRequestedCover && (!coverInfo || coverResolve.slotOfImage(coverInfo.width, coverInfo.height) !== pickedCover.slot) && mode !== PARSE_MODE.PREVIEW) {
      step('选择封面', false, '缺少目标方向封面或原图尺寸未知，请补充后重试');
      finalStatus = 'need_confirm';
      finalMessage = '缺少' + ((coverResolve.SLOT_META[pickedCover.wanted] || {}).name || '目标方向封面') + '，已停止该账号上传';
      return finalStatus;
    }
    coverPath = coverInfo && coverInfo.path ? coverInfo.path : '';
    /* 原图路径留一份：预裁产物有可能在"生成成功"和"上传"之间消失（同伴进程清理、磁盘被清），
     * 那时要能退回原图继续传，而不是静默跳过封面上传。 */
    const srcCoverPath = coverPath;

    /* 1.6) 封面本地预裁：平台封面位有确定比例时（coverSlots[slot].ratio），先把图按这个比例
     * 裁好再传。为什么必须在本地裁：平台不在服务端静默裁图，裁切发生在它自己的裁剪框里 ——
     * 把 9:16 塞进视频号默认激活的 4:3 槽，平台就按 4:3 框从中间裁一刀，
     * 用户看到的就是"竖版封面被乱裁切"。先裁好，平台那一侧就没有可裁的余量了。
     * 裁不出来是**软失败**：继续用原图上传，只在日志里写明为什么没裁。 */
    const slotCfg = (platform.publish.coverSlots && pickedCover.slot)
      ? platform.publish.coverSlots[pickedCover.slot] : null;
    let coverNote = '';
    let coverRatioLabel = '';   // 预裁生效时平台展示位的比例（口径以它为准）
    if (slotCfg && slotCfg.ratio && coverPath) {
      const d = await coverDerive.deriveCover(coverPath, slotCfg.ratio);
      if (d.derived) {
        /* 派生图必须真的在。deriveCover 现在原子落地 + 单飞，正常情况下一定存在；
         * 但"报告成功、文件却没了"是最坏的一种结果（后面 existsSync 为假 → 整张封面被跳过），
         * 所以这里再确认一次，不在了就退回原图，绝不带着一个不存在的路径往下走。 */
        if (fs.existsSync(d.path)) {
          coverPath = d.path;
          coverRatioLabel = slotCfg.ratio;
          coverNote = '封面已按平台 ' + slotCfg.ratio + ' 展示位预裁为 ' + d.width + '×' + d.height +
            (d.reused ? '（复用已有派生图）' : '');
        } else {
          coverPath = srcCoverPath;
          coverNote = '派生图丢失，退回原图上传';
        }
      } else if (d.same) {
        // 素材本来就是这个比例：这是最好的结果，日志要写"已经对了"，不能写成"未预裁"（那会让人以为有问题）
        coverRatioLabel = slotCfg.ratio;
        // 自动补裁出来的图必然 already 是这个比例，再说一遍"无需预裁"只是重复同一句话
        coverNote = autoCoverNote
          ? ''
          : '封面已是 ' + slotCfg.ratio + ' 展示位比例（' + d.width + '×' + d.height + '），无需预裁';
      } else {
        coverNote = '封面未预裁：' + d.reason;
      }
    } else if (slotCfg && !slotCfg.ratio && coverPath) {
      /* 平台有这个槽位、但没有可靠的比例证据（例如抖音横版：4:3 只是二手描述，
       * 而我们的横版母版是 16:9，猜错就是白裁两侧再被放大）。
       * 不预裁是对的，但必须让日志能解释"为什么横版还是被平台裁了"。 */
      coverNote = '未按平台比例预裁，可能被平台裁切';
    }

    if (content.covers && (content.covers.portrait || content.covers.landscape)) {
      const slotName = pickedCover.slot ? coverResolve.SLOT_META[pickedCover.slot].name : '未准备';
      /* 素材比例（SLOT_META：竖版恒为 9:16）与平台展示位比例（coverSlots.ratio：视频号 3:4）是两回事。
       * 预裁成功或"本来就是这个比例"时，同一行写两个比例会让人看不懂到底裁成了什么，
       * 所以这两种情况都以展示位口径为准；只有"没预裁/预裁失败"时才写素材比例
       * （那才是真正决定"会不会被平台裁"的东西）。 */
      const ratioText = !pickedCover.slot ? ''
        : (coverRatioLabel ? ' 展示位 ' + coverRatioLabel : ' ' + coverResolve.SLOT_META[pickedCover.slot].ratio);
      step('选择封面', true,
        slotName + ratioText +
        (pickedCover.fallback ? '（平台偏好的方向没有图，用这张兜底，可能被平台裁切）' : '') +
        (autoCoverNote ? ' · ' + autoCoverNote : '') +
        (coverNote ? ' · ' + coverNote : ''));
    } else if (coverNote || autoCoverNote) {
      // 老任务只有 content.cover（没有双槽）时上面那条 step 不会执行，补一行，
      // 否则"预裁失败了"这件事在日志里彻底看不到。
      step('选择封面', true, autoCoverNote || coverNote);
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

    // Register required copy checks before any early return can finish the report.
    if (report && mode !== PARSE_MODE.PREVIEW) {
      if (!platform.publish.noDesc && composeBody(adapted, platform)) {
        report.pending('desc', { label: '正文回读一致', source: 'editor', expected: composeBody(adapted, platform) });
      }
      if (!platform.publish.titleAsText && (platform.publish.selectors.title || []).length && adapted.title) {
        report.pending('title', { label: '标题回读一致', source: 'editor', expected: adapted.title });
      }
    }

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
          if (report) {
            /* 本地视频可读 + 格式/大小/时长合规：这一项是硬闸门，
             * 证据直接取规格校验的第一条错误，避免"通过了但不知道为什么通过"。 */
            report.fail('videoFile', {
              label: '本地视频可读、格式/大小/时长合规', required: true, source: 'media-spec',
              expected: platform.name + ' 的规格要求', actual: '[' + first.type + '] ' + first.reason,
              evidence: (first.fileName || '') + '｜修正要求：' + first.fix,
              detail: mediaErrs.length > 1 ? '另有 ' + (mediaErrs.length - 1) + ' 项问题' : '',
            });
          }
          step('素材规格校验', false,
            '[' + first.type + '] ' + first.reason + '｜涉及文件：' + (first.fileName || '—') +
            '｜修正要求：' + first.fix +
            (mediaErrs.length > 1 ? '｜另有 ' + (mediaErrs.length - 1) + ' 项问题' : ''));
          finalStatus = 'failed';
          finalMessage = '规格不符已阻止发送：' + shortText(first.type + ' · ' + first.reason, 140);
          return finalStatus;
        }
        const mediaWarns = check.warnings || [];
        if (report) {
          report.pass('videoFile', {
            label: '本地视频可读、格式/大小/时长合规', required: true, source: 'media-spec',
            expected: platform.name + ' 的规格要求',
            actual: (check.video && (check.video.description || '尺寸未知')) || '未提供',
            evidence: (mediaWarns.length ? '提示 ' + mediaWarns.length + ' 项（不阻断）：' + mediaWarns.map((w) => w.reason || w.type || '').join('；') : '与平台规格一致')
              + (check.cover && check.cover.description ? ' · 封面 ' + check.cover.description : ''),
          });
        }
        step('素材规格校验', true,
          '视频 ' + (check.video && (check.video.description || '尺寸未知') || '未提供') +
          ' · 封面 ' + (check.cover && (check.cover.description || '尺寸未知') || '未提供') +
          (mediaWarns.length ? ' · 提示 ' + mediaWarns.length + ' 项（不阻断）' : ' · 与 ' + platform.name + ' 规格一致'));
      } catch (e) {
        // 校验自身出错不能变成"发不出去"，降级为提示
        if (report) {
          /* 校验本身没跑成 ≠ 素材不合规：写 unverified（"平台没给证据"这一档），
           * 结论仍是不能收口完成，但不会把用户引去改一个可能没问题的文件。 */
          report.unverified('videoFile', {
            label: '本地视频可读、格式/大小/时长合规', required: true, source: 'media-spec',
            expected: platform.name + ' 的规格要求', actual: '本地校验未完成',
            evidence: shortText(e.message, 120),
          });
        }
        step('素材规格校验', false, '校验未完成：' + shortText(e.message, 120));
        finalStatus = 'need_confirm';
        finalMessage = '素材预检未完成，请检查后重试';
        return finalStatus;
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

    // Warmup platforms enter their home page before opening the editor.
    const execMode = executionModeOf(job);
    const background = execMode === 'virtual-display';
    backgroundRun = background;
    const entryUrl = platform.entryWarmup ? platform.homeUrl || platform.publish.url : platform.publish.url;
    // 上一轮留给人工确认的那张页先回收，再开新页：句柄数量因此有上限（每账号 1 张）
    if (!background) await retained.release(acc.id);
    const owner = ownerOf(job, item);
    /* 严格通道把外层租约直接传进去：openStrict 内部就不再重复 acquire（同 owner 重入虽然安全，
     * 但传租约能保证"成功路径一定只有一个租约持有者"，off 掉重复续期带来的歧义）。 */
    const openBrowser = () => (background
      ? browser.openStrict(acc, {
        background: true, owner, lease: lease || undefined, newPage: true, url: entryUrl,
        reason: '后台发布任务',
      })
      : browser.open(acc, { background, newPage: true, url: entryUrl }));
    // Display/setup conflicts leave the item available for retry.
    const strictBlock = (e) => {
      const code = e && e.code;
      if (code === 'HEADED_SESSION_ACTIVE') {
        return '账号窗口正在使用，已排队等待；不会抢占正在编辑的窗口（' + shortText(e.message, 80) + '）';
      }
      if (code === 'VIRTUAL_DISPLAY_UNAVAILABLE') {
        return 'Virtual Display Driver 扩展屏幕不可用，请检查驱动及 Windows 显示设置';
      }
      if (code === 'VIRTUAL_DISPLAY_PLACEMENT_FAILED') {
        return '浏览器窗口未能定位到虚拟显示器，请检查显示器布局后重试';
      }
      return '';
    };
    let r;
    try {
      r = await openBrowser();
    } catch (e) {
      const blocked = background ? strictBlock(e) : '';
      if (!blocked) throw e;
      step('打开浏览器', false, blocked);
      finalStatus = 'need_confirm';
      finalMessage = blocked;
      platformOut = '';
      if (cpLib) {
        const cp = cpLib.mergeCheckpoint(item, { nextRunAt: new Date(Date.now() + 60000).toISOString() });
        store.updateJobItem(job.id, item.accountId, { checkpoint: cp, executionStatus: 'blocked' });
      }
      return finalStatus;
    }
    opened = r;
    page = r.page;
    // Verify placement before any editor actions.
    if (background && (r.actualMode !== 'headed' || r.windowPlacement?.kind !== 'virtual')) {
      const msg = '浏览器实际运行模式是「' + (r.actualMode || '未知') + '」，虚拟显示器窗口定位校验未通过，任务已停止';
      step('打开浏览器', false, msg);
      finalStatus = 'need_confirm';
      finalMessage = msg;
      store.updateJobItem(job.id, item.accountId, { actualMode: r.actualMode || 'headed', windowPlacement: r.windowPlacement, executionStatus: 'blocked' });
      return finalStatus;
    }
    store.updateJobItem(job.id, item.accountId, {
      actualMode: r.actualMode || 'headed', windowPlacement: r.windowPlacement,
    });
    if (!background && page) retained.retain(acc.id, page);
    await sleep(1200);
    step('打开浏览器', true,
      (r.reused ? '复用已有窗口' : '新开' + (background ? '虚拟屏幕有头' : '主屏有头') + '窗口') + ' → ' + entryUrl +
      ' · 实际模式 ' + (r.actualMode || 'headed'));

    setStage('session');
    /* 4) 登录态必须先过：未登录时后面所有操作都是白做 */
    let login = await browser.checkLogin(acc);
    /* 打开后会话瞬断（并发 close / Chrome 刚崩）时这里拿不到 session，会误报「浏览器未启动」。
     * 这属于环境抖动不是未登录：补开一次再判，避免整条平台链被误杀（job_cc25137d8ec0 懂车帝）。 */
    if (login.state !== 'logged_in' && /浏览器未启动/.test(String(login.reason || ''))) {
      try {
        await browser.close(acc.id).catch(() => false);
        opened = await openBrowser();
        page = opened.page;
        if (!background && page) retained.retain(acc.id, page);
        await sleep(800);
      } catch (e) {
        /* 重开失败则保留下面的失败结论；严格通道的拒绝原因也走这里，
         * 由下面的未登录结论兜住（不会误点发布） */
      }
      login = await browser.checkLogin(acc);
    }
    if (login.state !== 'logged_in') {
      step('检查登录态', false, shortText(login.reason || ('当前状态：' + login.state), 160));
      if (report) {
        report.fail('session', {
          label: '登录身份核对', required: true, source: login.source || 'cookie',
          expected: '已登录且能确认是哪个账号', actual: login.state,
          evidence: login.reason, detail: '未登录或登录已失效',
        });
      }
      finalStatus = 'failed';
      finalMessage = '未登录，请先在账号里完成登录';
      return finalStatus;
    }
    step('检查登录态', true, shortText(login.reason || '已登录', 120));
    if (login.profile && (login.profile.name || login.profile.id)) {
      step('确认登录身份', true,
        [login.profile.name, login.profile.id ? 'ID ' + login.profile.id : ''].filter(Boolean).join(' · '));
    }
    if (report) {
      // Record the platform identity result together with the actual browser mode.
      const who = login.profile && (login.profile.name || login.profile.id)
        ? [login.profile.name, login.profile.id ? 'ID ' + login.profile.id : ''].filter(Boolean).join(' · ')
        : '';
      report.pass('session', {
        label: '登录身份核对', required: true, source: login.source || 'cookie',
        expected: '已登录且能确认是哪个账号',
        actual: (who || '已登录（平台未返回昵称/ID）') + ' · 运行模式 ' + (opened && opened.actualMode || ''),
        evidence: login.reason,
        detail: login.uncertain ? '接口未能确认，结论来自 Cookie 名单（仅供参考）' : '',
      });
    }

    /* 4.5) 进入发布页：验证路由**真的**停在发布页上。
     * 搜狐号的 Vue 路由守卫会把冷启动的发布页重定向回「我的内容」，
     * 此时页面里仍有 input[placeholder*="标题"]（列表筛选框），
     * 后面会出现"表单已就绪"却什么都填不进去的假成功，必须在这里拦下。 */
    setStage('entry');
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
    // 表单和上传分别核验，持续轮询页面无需等待 networkidle。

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

    /* 5.0.2) 认证/入驻遮挡必须在「等表单」之前判。
     * 一点号（2026-11-16 实测 acc_example）：账号已登录，但 `#/Writing/videoEditor`
     * 渲染的是「1.账号注册 2.入驻类型 3.详细信息」的入驻引导页，页面里永远不会有上传框。
     * 旧顺序要白等 25s + 刷新 2 次（≈70s）才走到 6.5 的遮挡判断，最后还报成
     * 「选择器可能已失效」，把「账号没入驻」误诊成「平台改版」，排查方向全错。
     * 这里先读一次正文，命中就立刻停在 need_confirm（不上传、不填写）。 */
    const earlyHint = await detectBlockingHints(page, platform.publish.blockingHints);
    if (earlyHint) {
      step('检查页面遮挡', false, '页面出现「' + earlyHint + '」，本次未上传、未填写');
      finalStatus = 'need_confirm';
      finalMessage = platform.publish.blockingHintNote
        || ('页面被「' + earlyHint + '」挡住，请先在浏览器窗口里完成认证后重试');
      store.addLog(acc.id, 'publish', '[' + mode + '] 页面遮挡 · ' + platform.name + '：' + earlyHint, 'warn');
      return finalStatus;
    }

    let waited = await waitForForm(page, platform, 25000, {
      onReload: (n, elapsedMs) => step('刷新发布页', true,
        '页面打开 ' + Math.round(elapsedMs / 1000) + 's 仍没有出现表单，已自动刷新页面重试（第 ' + n + ' 次）'),
    });
    /* 5.0.1) 页面被静默踢走：SPA 冷启动时偶尔会先渲染成发布页、再被路由踢回
     * 「内容管理 / 我的内容」（快手实测过一次，搜狐号是必然行为）。
     * 这时 URL 已经不是发布页了，光 reload 没用 —— 重新进一次发布页再等。 */
    if (waited.total === 0 && !routeMatches(page.url(), platform.publish.url)) {
      const again = await enterPublishPage(page, platform, platform.publish.url);
      if (again.ok) {
        const retried = await waitForForm(page, platform, 25000, {
          onReload: (n, elapsedMs) => step('刷新发布页', true,
            '重新进入发布页后 ' + Math.round(elapsedMs / 1000) + 's 仍没有出现表单，已自动刷新页面重试（第 ' + n + ' 次）'),
        });
        waited = Object.assign({}, retried, {
          ms: waited.ms + retried.ms,
          reloaded: !!(waited.reloaded || retried.reloaded),
          reloads: (waited.reloads || 0) + (retried.reloads || 0),
          routeRetried: again.via,
        });
      }
    }
    const title = await page.title().catch(() => '');
    const bodyLen = await page.evaluate(() => (document.body ? document.body.innerText.length : 0)).catch(() => 0);
    step(
      '等待页面稳定',
      waited.total > 0,
      (waited.total > 0
        ? '表单已就绪（等待 ' + Math.round(waited.ms / 1000) + 's' +
          (waited.reloads ? '，页面打开过久已自动刷新 ' + waited.reloads + ' 次后恢复' : '') +
          (waited.routeRetried ? '，页面曾被踢回内容管理，已重新进入发布页' : '') + '）'
        : '表单在 ' + Math.round(waited.ms / 1000) + 's 内未出现，页面文字 ' + bodyLen + ' 字' +
          (waited.reloads ? '（已自动刷新页面 ' + waited.reloads + ' 次仍未恢复）' : '') +
          (waited.routeRetried ? '（页面曾被踢回内容管理，已重新进入发布页）' : '')) +
        ' · 页面标题「' + shortText(title, 30) + '」'
    );

    /* 5.1) 视频号会恢复上一次未完成的草稿：表单里已有视频就没有上传框，
     * 上传步会以「0 个视频输入框」失败，继续填表还可能把旧视频发出去。
     * 必须在填任何字段之前先把旧草稿删掉，回到空的上传区。 */
    if (platform.id === 'channels' && mode !== PARSE_MODE.PREVIEW) {
      try {
        const cleared = await clearChannelsDraft(page);
        if (cleared.removed) step('清理未完成草稿', cleared.ok, cleared.detail);
      } catch (e) {
        step('清理未完成草稿', false, '清理草稿异常：' + shortText(e.message, 120));
      }
    }

    /* 5.2) 未发布草稿弹窗（快手）：会盖住上传区，必须先处理再上传 */
    try {
      const draftNote = mode === PARSE_MODE.PREVIEW ? '' : await handleDraftDialog(page, platform);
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
    // 阶段边界 1/8：发布页已确认是视频编辑器，可以开始传文件了
    await stages.pass(ctx, 'entry', { ok: true, detail: pageKind.detail });

    /* 6) preview：只探测，不动手 */
    if (mode === PARSE_MODE.PREVIEW) {
      const probe = await probeForm(page, probeSelectorsOf(platform));
      const total = probe.files + probe.titleCount + probe.descCount;
      step('探测表单', total > 0,
        '文件框 ' + probe.files + ' 个 / 标题框 ' + probe.titleCount + ' 个 / 正文框 ' + probe.descCount +
        ' 个 / 发布按钮 ' + probe.submitCount + ' 个');
      finalStatus = 'need_confirm';
      finalMessage = total > 0
        ? '仅预览：已确认发布页可访问并定位到表单，未上传未提交'
        : '仅预览：发布页可访问，但未定位到表单（选择器可能已失效，需人工确认；截图已保存）';
      /* 预览不动内容，平台上确实什么都没有：写 none 而不是留空。
       * 执行状态按原逻辑（need_confirm → blocked）：预览本身就不是"完成发布"。 */
      platformOut = 'none';
      return finalStatus;
    }

    /* 6.5) 实名/认证遮挡：懂车号在未实名账号上会盖一层「身份校验」arco-modal，
     * 所有坐标点击都落在遮罩上（2026-11-09 现场 probed），继续填只会得到一串假失败。
     * 平台在 publish.blockingHints 里声明这类文案，命中就 need_confirm，不做任何填写。 */
    const blockingHint = await detectBlockingHints(page, platform.publish.blockingHints);
    if (blockingHint) {
      step('检查页面遮挡', false, '页面出现「' + blockingHint + '」，需要先在平台完成认证；本次未上传、未填写');
      finalStatus = 'need_confirm';
      finalMessage = '页面被「' + blockingHint + '」挡住，请先在浏览器窗口里完成认证后重试';
      return finalStatus;
    }

    /* 7) 视频上传 —— 整条链路的核心，失败则整体失败
     *    上传通道由 platform.publish.upload.mode 决定：
     *      input（默认）往 input[type=file] 塞文件；
     *      drop  用 CDP 派发真实拖拽（微博 /upload/channel 只认拖拽，塞文件不会进编辑表单）。
     *    两条通道都必须在提交前先挂网络监听：微博这类页面在传大文件时**没有任何进度文案**，
     *    只看页面文字会把"正在上传"误判成"平台无反应"。 */
    setStage('upload');
    const sel = platform.publish.selectors || {};
    const uploadCfg = platform.publish.upload || {};
    const uploadMode = uploadCfg.mode === 'drop' ? 'drop' : 'input';
    // AI 学到的上传规则（t9）：只作为 waitUploadStarted 的补充证据，不改变原有判据顺序。
    const aiUploadRule = aiRuleFor(platform, 'upload-start') || aiRuleFor(platform, 'upload');
    const aiUploadSelector = aiUploadRule ? String(aiUploadRule.selector || '').trim() : '';
    const videoName = (uploadVideo && uploadVideo.name) || path.basename(videoPath || '');
    let videoOk = false;
    /* 上传三态：started=平台已回报开始上传；unknown=文件已交付但读不到任何进度/完成证据；
     * failed=平台明确拒绝或完全没反应。unknown 时继续写文案与封面，但禁止自动提交。 */
    let uploadUncertain = false;
    let videoDetail = '';
    let videoUploadTarget = '';
    if (!videoPath) {
      step('上传视频', false, '任务里没有视频文件，无法分发视频内容');
    } else if (!fs.existsSync(videoPath)) {
      step('上传视频', false, '视频文件不存在或已被清理：' + path.basename(videoPath));
    } else {
      /* 上传请求观察器必须在交付动作之前挂好：平台的 upload 请求可能就在提交文件时发出，
       * 事后再挂就抓不到了。 */
      const uploadProbe = watchUploadRequests(page);
      if (!videoOk) {
        try {
          if (uploadMode === 'drop') {
            const dropped = await dropFileOnPage(page, uploadCfg.target, videoPath);
            videoUploadTarget = dropped.target || '';
            if (!dropped.ok) {
              step('上传视频', false, dropped.detail);
            } else {
              /* 拖拽通道没有 input 可读，只能靠网络请求/页面进度。
               * 25s 太短：汽车之家拖入后先 0% 停一阵才转码，微博大文件也没有进度文案。 */
              const startWait = Number(uploadCfg.startTimeoutMs) > 0 ? Number(uploadCfg.startTimeoutMs) : 60000;
              const started = await waitUploadStarted(page, videoName, startWait, uploadProbe, {
                statusSelectors: uploadCfg.statusSelectors,
                allowPreview: !!(uploadCfg.previewReady || uploadCfg.readyProbe),
                  readyProbe: uploadCfg.readyProbe || null,
                replaceHints: uploadCfg.replaceHints,
                formProbe: uploadCfg.formUrl ? () => readUploadPublishForm(page, uploadCfg) : null,
                learnedSelector: aiUploadSelector,
              });
              if (started.ok || started.uncertain) {
                // 拖拽通道下页面里仍可能有 file 框，封面扫描一律绕开视频框
                for (const cand of await pickVideoCandidates(page, sel.video)) {
                  if (cand.info && cand.info.hasVideo && !cand.info.hasImage) {
                    await coverUpload.markVideoInput(cand.locator);
                  }
                }
                videoOk = true;
                if (started.uncertain && !started.ok) uploadUncertain = true;
                const sizeMB = uploadVideo && uploadVideo.sizeMB;
                videoDetail = '已拖入视频 ' + videoName + (sizeMB ? '（' + sizeMB + 'MB）' : '') +
                  (started.ok
                    ? '，平台已开始接收（' + started.evidence + '）'
                    : '，文件已交付但暂未读到进度（' + shortText(started.detail, 80) + '）') +
                  ' · ' + dropped.detail;
                step('上传视频', true, videoDetail);
              } else {
                step('上传视频', false, started.kind === 'failed'
                  ? started.evidence
                  : '已把文件拖入发布页，但平台未开始接收：' + shortText(started.detail || started.evidence, 160) +
                    '（' + dropped.detail + '）');
              }
            }
          } else {
            let cands = await pickVideoCandidates(page, sel.video);
            // 视频号的描述框会先挂载，视频输入框稍后才出现。
            const inputDeadline = Date.now() + (Number(uploadCfg.inputWaitMs) || 0);
            while (!cands.length && Date.now() < inputDeadline) {
              await page.waitForTimeout(500);
              cands = await pickVideoCandidates(page, sel.video);
            }
            if (!cands.length) {
              const fileCount = await page.locator('input[type=file]').count().catch(() => 0);
              step('上传视频', false, fileCount === 0
                ? '页面里没有任何文件输入框（SPA 可能没加载完，或没真正进入发布页）'
                : '未找到可用的视频文件输入框（' + fileCount + ' 个 file 框都不是视频框）');
            } else {
              // 逐个候选试着传，直到"平台真的开始收文件"为止。
              // 只认 setInputFiles 不报错是不够的：塞进装饰框时同样不报错，但平台毫无反应。
              const tried = [];
              const inputStartWait = Number(uploadCfg.inputStartTimeoutMs) > 0 ? Number(uploadCfg.inputStartTimeoutMs) : 30000;
              let uploadFailedDetail = '';
              /* 页面刚打开时微前端还会把上传区重挂一遍（视频号的 wujie、抖音的 semi-tabs），
               * 刚塞进旧 input 的文件会跟着旧节点一起被丢掉：job_544b3be02d33 的抖音和
               * 视频号都报了「输入框未收到文件」。整轮都没反应就隔 3s 重新取框再试一轮，
               * 多给一次机会，仍然不行才判失败。 */
              uploadLoop: for (let round = 1; round <= 2 && !videoOk; round += 1) {
                if (round > 1) {
                  await page.waitForTimeout(3000);
                  cands = await pickVideoCandidates(page, sel.video);
                  if (!cands.length) break;
                }
              for (const cand of cands) {
                let applied = false;
                try {
                  await setFilesFromDataTransfer(cand.locator, videoPath, { timeout: 60000 });
                  applied = true;
                } catch (e) {
                  tried.push(cand.selector + '：提交失败 ' + shortText(e.message, 40));
                }
                if (!applied) continue;
                const started = await waitUploadStarted(page, videoName, inputStartWait, uploadProbe, {
                  input: cand.locator,
                  statusSelectors: uploadCfg.statusSelectors,
                  replaceHints: uploadCfg.replaceHints,
                  pollMs: 700,
                  /* 平台收到文件后可能直接把上传页换成发布表单（抖音 /content/upload →
                   * /content/post/video）：输入框整颗被换掉，files 读不到、进度文案也不在
                   * 同一棵节点里，只按"请求/输入框/进度文字"判就会把已经开始的上传判成
                   * 「平台没有开始接收」（job_8fd7ea22528e 就是这么误杀的）。
                   * 平台配了 previewReady / formUrl 时，这两条证据也算"平台已接收"。 */
                  allowPreview: !!(uploadCfg.previewReady || uploadCfg.readyProbe),
                  readyProbe: uploadCfg.readyProbe || null,
                  formProbe: uploadCfg.formUrl ? () => readUploadPublishForm(page, uploadCfg) : null,
                  learnedSelector: aiUploadSelector,
                });
                // uncertain：文件确实交付给输入框了，只是平台用自有进度组件显示。
                // 以前这里直接判"平台无反应"并 abort，百家号就是这样被误杀的。
                if (started.ok || started.uncertain) {
                  await coverUpload.markVideoInput(cand.locator);
                  // 其余视频框也打上标记：封面扫描绝不能再碰它们（B 站的装饰框就是这种坑）
                  for (const other of cands) {
                    if (other === cand) continue;
                    if (other.info && other.info.hasVideo && !other.info.hasImage) {
                      await coverUpload.markVideoInput(other.locator);
                    }
                  }
                  videoOk = true;
                  if (started.uncertain && !started.ok) uploadUncertain = true;
                  const sizeMB = uploadVideo && uploadVideo.sizeMB;
                  videoDetail = '已提交视频 ' + videoName +
                    (sizeMB ? '（' + sizeMB + 'MB）' : '') +
                    (started.ok
                      ? '，平台已开始接收（' + started.evidence + '）'
                      : '，文件已交付但暂未读到进度（' + shortText(started.detail, 80) + '）') +
                    ' via File/DataTransfer · ' + cand.selector +
                    (cand.heuristic ? '，平台选择器未命中，已用启发式兜底' : '') +
                    (tried.length ? '；已跳过 ' + tried.length + ' 个无效输入框' : '');
                  step('上传视频', true, videoDetail);
                  break;
                }
                if (started.kind === 'failed') {
                  // 平台已经明确报"上传/转码失败"，继续往别的框里塞只会掩盖错误
                  uploadFailedDetail = started.evidence;
                  break uploadLoop;
                }
                tried.push(cand.selector + '：提交后平台无反应（' + shortText(started.detail || '未出现上传进度', 80) + '）');
              }
              }
              if (!videoOk) {
                step('上传视频', false, uploadFailedDetail ||
                  ('已尝试 ' + cands.length + ' 个视频输入框，平台均未开始接收：' + shortText(tried.join('；'), 200)));
              }
            }
          }
        } catch (e) {
          step('上传视频', false, shortText('提交文件失败：' + e.message, 160));
        } finally {
          uploadProbe.stop();
        }
      }
    }

    /* 6.6) AI 学到的本地规则兜底（t9）：平台选择器 + 启发式全都没让平台开始接收时，
     * 才用 learned.json 里的 selector 再试一次（追加，不替代原有判据）。 */
    if (!videoOk && aiUploadRule && aiUploadSelector) {
      try {
        const input = page.locator(aiUploadSelector).first();
        await setFilesFromDataTransfer(input, videoPath, { timeout: 60000 });
        const again = await waitUploadStarted(page, videoName, 30000, null, {
          input,
          statusSelectors: uploadCfg.statusSelectors,
          replaceHints: uploadCfg.replaceHints,
          formProbe: uploadCfg.formUrl ? () => readUploadPublishForm(page, uploadCfg) : null,
          pollMs: 700,
        });
        const ok = !!(again.ok || again.uncertain);
        aiRuleFeedback(platform, 'upload-start', aiUploadRule, ok, 'learned selector 用于视频输入框');
        step('AI 规则命中', ok, '上传视频 → ' + aiUploadSelector + (ok
          ? '（' + (again.evidence || again.detail || '平台已开始接收') + '）'
          : ' 仍未让平台开始接收'));
        if (ok) {
          videoOk = true;
          if (again.uncertain && !again.ok) uploadUncertain = true;
          try { await coverUpload.markVideoInput(input); } catch (e) { /* 标记失败不影响上传结论 */ }
          videoDetail = '已提交视频 ' + videoName + '，平台已开始接收（' +
            (again.evidence || 'AI 规则命中') + '） via AI 规则 ' + aiUploadSelector;
        }
      } catch (e) {
        aiRuleFeedback(platform, 'upload-start', aiUploadRule, false, (e && e.message) || '执行失败');
        step('AI 规则命中', false, '上传视频 → ' + aiUploadSelector + '：' + shortText(e.message, 100));
      }
    }

    /* 阶段边界 2/8：上传素材。
     * 只在上传真的提交成功后记（平台已开始接收）；传不上去的情况整条链马上判失败，
     * 断点也不该停在"失败之前"。 */
    if (videoOk) await stages.pass(ctx, 'upload', { ok: true, detail: videoDetail });

    if (!videoOk) {
      if (report) {
        /* 平台没开始收文件：这是"平台未接收"的硬结论，不是没查。
         * evidence 用上传阶段的真实观测（哪个框、什么响应），别写成一句"失败"。 */
        report.fail('uploadReceived', {
          label: '平台已接收视频文件', required: true, source: 'page/network',
          expected: videoName + ' 被平台接收并显示上传迹象',
          actual: '平台未开始接收', evidence: videoDetail || '所有候选输入框均无上传迹象',
        });
      }
      // t9：AI 辅助开关打开时，把现场导出成快照+轨迹，让外部 AI/人工接手；仍不自动提交。
      const shot = await aiExportSnapshot(acc, 'upload-start');
      if (shot) {
        step('导出 AI 快照', shot.ok, shot.detail);
        finalStatus = 'need_confirm';
        finalMessage = '视频未开始上传，已停止后续确认和发布；' + shot.detail +
          '，可用 /api/ai-assist 接入调试（或人工在保留页面继续）';
        return finalStatus;
      }
      finalMessage = '视频未开始上传，已停止后续确认和发布';
      return finalStatus;
    }

    /* 7.5) 上传中先把文案落下去（fillWhileUploading 平台）
     *
     * 为什么插在这里：大文件上传动辄十几分钟（2026-11-08 20:16 现场：179.9MB 传了 8.7 分钟
     * 后页面被中断），而文案填写排在上传完成之后 —— 一旦中断，标题/简介一步都没执行，
     * 用户看到的就是"视频传完、文案空白"，只能在保留页面里从零手打。
     * B 站投稿页在塞入视频后 3 秒就把标题/分区/简介框渲染出来了，完全来得及先填。
     *
     * 只提前填文案，不提前动封面：封面要开弹窗，弹窗会盖住表单、干扰上传进度的采样。
     * 上传完成后仍会复核一次（SPA 重建可能把内容冲掉），未通过就按原流程重填。 */
    let preTitleOk = false;
    let preDescOk = false;
    // 提前填写有"预算"：onProgress 每采一帧都会调它，若每次都给满 45s 预算，
    // 上传采样会被文案填写卡住几十秒，进度条看起来像卡死（2026-11-16 视频号实测）。
    let earlyFillAt = 0;
    // 上一次预填是否失败：失败说明编辑区还没挂出来，隔 10s 就该重试；
    // 成功过就说明已经在编辑区里，60s 再复核一次即可，别一直占着上传采样。
    let earlyFillFailed = false;
    // t9：AI 学到的 selector 插到候选最前面（追加候选，不替代平台配置）。
    const titleSelectors = aiPrependedSelectors(platform, 'title', sel.title);
    const descSelectors = aiPrependedSelectors(platform, 'desc', [...(sel.desc || []),
      'div.input-editor[contenteditable="true"]', '.input-editor[contenteditable="true"]',
      'div[contenteditable="true"]', '[contenteditable="true"]',
    ]);
    // AI 规则是否真的被采用（用于填完后的日志与失败回退判定）
    const aiTitleRule = aiRuleFor(platform, 'title');
    const aiDescRule = aiRuleFor(platform, 'desc');
    const fillDuringUpload = async (timeoutMs, logWaiting = false) => {
      earlyFillAt = Date.now();
      let failed = false;
      try {
        const earlyTitle = String(adapted.title || '').trim();
        const earlyBody = composeBody(adapted, platform);
        const early = await waitForEditor(page, platform, timeoutMs, {
          title: !!earlyTitle, desc: !!earlyBody,
        });
        if (early.ready) {
          if (!preTitleOk && earlyTitle && !platform.publish.titleAsText && (sel.title || []).length) {
            try {
              // 变量名与自校验报告（外层 validation 报告）区分开：这个只是 fillEditorField 的出参
              const fillReport = {};
              const how = await fillEditorField(page, sel.title, earlyTitle, timeoutMs > 0 ? timeoutMs : undefined, { rpa: platform.rpa, report: fillReport });
              preTitleOk = true;
              step('上传中填写标题', true, earlyTitle.length + ' 字' + fillDetail(how, fillReport) + '（上传完成后会复核）');
            } catch (e) {
              failed = true;
              step('上传中填写标题', false, shortText('上传期间标题写不进去，上传完成后会再试：' + e.message, 160));
            }
          }
          if (!preDescOk && earlyBody && platform.publish.noDesc !== true) {
            try {
              const fillReport = {};
              const how = await fillEditorField(page, descSelectors, earlyBody, timeoutMs > 0 ? timeoutMs : undefined, { rpa: platform.rpa, report: fillReport, inputMode: platform.publish.descInput });
              preDescOk = true;
              step('上传中填写正文', true, earlyBody.length + ' 字' + fillDetail(how, fillReport) + '（上传完成后会复核）');
            } catch (e) {
              failed = true;
              step('上传中填写正文', false, shortText('上传期间正文写不进去，上传完成后会再试：' + e.message, 160));
            }
          }
        } else if (logWaiting) {
          failed = true;
          step('上传中填写文案', true,
            '上传期间编辑区未在 15s 内就绪（标题框 ' + early.titleCount + ' / 正文框 ' + early.descCount + '），继续随上传进度检查');
        }
      } catch (e) {
        /* 预填的本质是"顺手先写一句"，任何异常都不能打断主流程：
         * 视频还在上传，后面还有封面/复核/提交，不能因为提前填表失败就整条断掉。 */
        failed = true;
        step('上传中填写文案', false, shortText('预填异常，改为上传完成后再填：' + e.message, 160));
      }
      earlyFillFailed = failed;
    };
    if (uploadCfg.fillWhileUploading) await fillDuringUpload(15000, true);

    /* 8) 等上传完成后，再处理封面和发布。
     * 请求已发出/出现文件名只说明开始上传，不能作为完成依据。 */
    const uploadTimeoutMs = Number(uploadCfg.timeoutMs) > 0 ? Number(uploadCfg.timeoutMs) : 30 * 60 * 1000;
    setStage('processing');
    store.updateJobItem(job.id, item.accountId, { videoUpload: 'uploading' });
    step('等待视频上传完成', true, '正在上传，完成前不会点击确认或发布（最多等待 ' + Math.round(uploadTimeoutMs / 60000) + ' 分钟）');
    const uploadStep = steps[steps.length - 1];
    let lastProgress = '';
    let lastProgressAt = 0;
    let aiDoneLogged = false;
    const completed = await waitForUploadComplete(page, {
      timeoutMs: uploadTimeoutMs,
      // 进度节点闪得很快的平台（百家号）由配置把采样压到 400ms
      stepMs: Number(uploadCfg.stepMs) > 0 ? Number(uploadCfg.stepMs) : undefined,
      // 快手这类"上传完成也没有文案"的平台由平台配置打开：只认
      // 「视频预览已就绪 + 出现重新上传 + 没有上传中/失败文案」，不像其它平台那样只看进度文案。
      allowPreview: !!(uploadCfg.previewReady || uploadCfg.readyProbe),
      statusSelectors: uploadCfg.statusSelectors,
      statusOverridesProgress: !!uploadCfg.statusOverridesProgress,
      // 平台自有完成证据（百家号：生成封面帧 / 进度节点消失）；t9：learned 规则里的
      // selector 作为追加证据（只追加，不替代平台配置）。
      readyProbe: (uploadCfg.readyProbe || uploadCfg.formUrl || aiRuleSelector(platform, 'upload-done'))
        ? async () => {
          // 「页面已切到发布表单」优先：抖音的完成信号就是这条跳转
          const form = uploadCfg.formUrl ? await readUploadPublishForm(page, uploadCfg) : null;
          if (form && form.state === 'ready') return form;
          const own = uploadCfg.readyProbe ? await readUploadReadyProbe(page, uploadCfg.readyProbe) : null;
          if (own && own.state === 'ready') return own;
          const learned = await aiLearnedReadyProbe(page, platform);
          if (learned && !aiDoneLogged) {
            aiDoneLogged = true;
            aiRuleFeedback(platform, 'upload-done', aiRuleFor(platform, 'upload-done'), true, 'learned selector 判定上传完成');
            step('AI 规则命中', true, learned.detail);
          }
          return learned || own;
        }
        : null,
      // 百家号进度 100% 只存在 <1s，连续两帧采样必然错过，按平台的闪现代理锁存
      latchProgress: !!uploadCfg.latchProgress,
      async onProgress(result) {
        // 上一次还失败（编辑区没挂出来）就 10s 后重试；成功过则 60s 再复核。
        // 单次 15s 预算：填写绝不能把上传采样卡成"进度不动"。
        const earlyGateMs = earlyFillFailed ? 10000 : 60000;
        if (uploadCfg.fillWhileUploading && result.state !== 'failed' &&
            Date.now() - earlyFillAt > earlyGateMs &&
            (!preDescOk || (!preTitleOk && !platform.publish.titleAsText && titleSelectors.length))) {
          await fillDuringUpload(15000);
        }
        const now = Date.now();
        if (result.detail === lastProgress && now - lastProgressAt < 15000) return;
        store.updateJobItem(job.id, item.accountId, { heartbeatAt: new Date(now).toISOString(),
          ...(result.detail !== lastProgress ? { progressAt: new Date(now).toISOString() } : {}) });
        lastProgress = result.detail;
        lastProgressAt = now;
        uploadStep.detail = result.detail + (result.state === 'ready' ? '，正在复核' : '，完成前不会点击确认或发布');
        flush();
      },
    });
    store.updateJobItem(job.id, item.accountId, { videoUpload: completed.state });
    uploadStep.ok = completed.state === 'ready';
    /* 起点没读到进度（uploadUncertain）但后面拿到了平台自己的完成证据，说明文件确实处理完了：
     * 这条 uncertain 已经被后续证据消解，不该再拖着让 FILL 收口成 need_confirm。
     * 只有完成判据仍然不是 ready 时才保留它（channels 的 wujie 微前端就属于这条路径）。 */
    if (completed.state === 'ready' && uploadUncertain) uploadUncertain = false;
    uploadStep.detail = completed.detail;
    flush();
    if (report) {
      /* 平台接收与平台处理是两件事：ready 只说明"平台收下了并给了完成证据"，
       * 转码是否真的完成，只有那些完成判据本身就是转码证据的平台才敢写 pass。 */
      if (completed.state === 'ready') {
        report.pass('uploadReceived', {
          label: '平台已接收视频文件', required: true, source: 'page/network',
          expected: videoName + ' 被平台完整接收',
          actual: '平台已接收', evidence: completed.detail,
        });
        /* 抖音/快手这类平台的完成判据是"视频预览就绪"，那是播放器挂载，不是转码完成；
         * 这时候如实写 unverified，而不是拿"预览出来了"冒充"转码好了"。
         * required 为假是刻意的：这个平台的完成判据本身就是平台配置定的（previewReady），
         * 我们结构上拿不到独立的转码证据 —— 记成必需项会让这个平台永远无法收口。 */
        if (uploadCfg.previewReady) {
          report.unverified('processing', {
            label: '平台处理完成（转码）', required: false, source: 'page',
            expected: '平台给出转码完成/可发布的明确证据',
            actual: '只看到「视频预览已就绪」', evidence: completed.detail,
            detail: '该平台按配置以「预览就绪 + 出现重新上传 + 无失败文案」作为完成判据，转码结果在平台侧，取不到独立证据',
          });
        } else {
          report.pass('processing', {
            label: '平台处理完成（转码）', required: true, source: 'page',
            expected: '平台给出转码完成/可发布的明确证据',
            actual: '平台已报告处理完成', evidence: completed.detail,
          });
        }
      } else if (completed.state === 'failed') {
        report.fail('uploadReceived', {
          label: '平台已接收视频文件', required: true, source: 'page/network',
          expected: videoName + ' 被平台完整接收', actual: '上传失败', evidence: completed.detail,
        });
      } else {
        report.pending('uploadReceived', {
          label: '平台已接收视频文件', required: true, source: 'page/network',
          expected: videoName + ' 被平台完整接收',
          actual: '等待中：' + completed.state, evidence: completed.detail,
        });
      }
    }
    if (completed.state !== 'ready') {
      finalStatus = completed.state === 'failed' ? 'failed' : 'need_confirm';
      finalMessage = completed.detail + '；已停止后续确认和发布，请在保留页面核对';
      return finalStatus;
    }
    /* 阶段边界 3/8：平台处理（接收/转码）已完成，可以开始填表和动封面了 */
    await stages.pass(ctx, 'processing', { ok: true, detail: completed.detail });

    const formTips = PLATFORM_FORMS[platform.id];
    if (formTips && typeof formTips.dismissTips === 'function') {
      const tips = await formTips.dismissTips(page);
      if (!tips.skipped) step('关闭表单提示', tips.ok, tips.detail);
    }

    /* 上传结束后等待封面入口挂载。
     * 判据是"原图或派生图任一还在"：只看 coverPath 的话，派生图若在这一步之前消失，
     * 这里会跳过等待，后面等封面区时页面还没挂载 → 白等一次超时。 */
    if (!platform.publish.noCover &&
        ((coverPath && fs.existsSync(coverPath)) || (srcCoverPath && fs.existsSync(srcCoverPath)))) {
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

    /* 9) 封面：非必需，失败只告警
     * 上传前再确认一次文件真在：预裁产物可能在"生成成功"和"上传"之间被清掉
     * （清理任务、磁盘策略、同伴进程），此时退回原图继续传 ——
     * 静默跳过封面上传是用户最难发现的一种失败（页面看起来一切正常，封面却是平台截帧）。 */
    if (!(coverPath && fs.existsSync(coverPath)) &&
        srcCoverPath && srcCoverPath !== coverPath && fs.existsSync(srcCoverPath)) {
      coverPath = srcCoverPath;
      step('封面回退', true, '派生封面已不在，改用原图上传');
    }
    let coverDetail = '';
    /* 封面弹层没关 / 确认没点到：这不算成功。上传器会把它放在 needConfirm 里，
     * 不能当"封面已生效"直接去点发布，否则用户看到的就是"封面没换，内容已经发出去了"。 */
    let coverNeedsConfirm = '';
    let coverOk = false;
    let aiCoverNote = '';
    /* 逐槽位记账：封面有两个方向（竖版 / 横版），一个布尔值说不清"哪一张没生效"。
     * 只记"真正被要求的那几张"，没要求的方向不进报告，避免拿另一个方向的图兜底顶替。 */
    const coverSlotResults = {};
    const primarySlotKey = pickedCover.slot || 'main';
    if (platform.publish.noCover) {
      /* 懂车帝这类平台没有自定义封面入口：封面=平台从视频里自动截的关键帧，
       * 页面上只有一张 132×186 的缩略图，hover/点击/双击都不会弹面板（t2 实测）。
       * 之前会白等 30s 封面区 + 白跑 90s 上传器，日志里还挂着一条"封面未生效"的假失败，
       * 用户会以为封面出问题。这里直接声明"平台自动截帧"。 */
      step('上传封面', true, '该平台封面由平台自动截取关键帧（无自定义封面入口），已跳过');
      coverDetail = '封面由平台自动截取关键帧';
      coverOk = true;
    } else if (coverPath && fs.existsSync(coverPath)) {
      try {
        // 该槽有多个同选择器的 input 时（百家号两个 input[name=media]），
        // 用 cover-upload 的 pickIndex 精确取第 N 个，避免竖版覆盖横版。
        const primarySlotCfg = pickedCover.slot ? ((platform.publish.coverSlots || {})[pickedCover.slot] || null) : null;
        const cover = await coverUpload.uploadCover(page, platform, coverPath, {
          name: (coverInfo && coverInfo.name) || '',
          // 告诉上传器这次该进哪个封面槽（视频号 3:4 / 4:3、抖音竖封面 / 横封面）。
          // 不传这一项，图就会进页面默认激活的槽，平台再按那个槽的比例裁一遍。
          slot: pickedCover.slot || '',
          // 头像条那种"点入口 → 切页签 → 传图 → 裁剪 → 两步确认"的平台（头条）走完要 60s+，
          // 给 90s，避免"封面传上去了但确认没点"的假失败
          timeout: 90000,
          ...(primarySlotCfg && Array.isArray(primarySlotCfg.selectors) && primarySlotCfg.selectors.some(s => /input\b[^,]*\[type\s*=\s*["']?file/i.test(s))
            ? { inputSelectors: primarySlotCfg.selectors, pickIndex: Number.isInteger(primarySlotCfg.pickIndex) ? primarySlotCfg.pickIndex : undefined }
            : {}),
        });
        if (cover.needConfirm) {
          // 原因优先用上传器给的 needConfirmReason（具体到哪一步没确认），没有才退回 detail。
          // 不再截断成「弹层未关闭/确认没点到」——用户拿这条去人工处理时需要知道缺什么。
          const reason = String(cover.needConfirmReason || cover.detail || '封面弹层未关闭');
          coverNeedsConfirm = reason;
          coverDetail = '封面待确认：' + reason;
          const actual = cover.ok ? '封面已提交但未确认' : '封面未提交';
          coverSlotResults[primarySlotKey] = { status: 'fail', actual, evidence: reason };
          step('上传封面', false, actual + '：' + reason);
        } else {
          step('上传封面', cover.ok, cover.detail);
          coverOk = !!cover.ok && cover.verified === true;
          coverDetail = (cover.ok ? '' : '封面未生效：') + (cover.detail || '');
          /* verified=false 只说明"文件选上了、没看到生效证据"，和"确定没生效"是两回事：
           * 前者写 unverified，后者写 fail —— 两者都不能算通过。 */
          coverSlotResults[primarySlotKey] = {
            status: coverOk ? 'pass' : (cover.ok ? 'unverified' : 'fail'),
            actual: cover.ok ? (cover.verified ? '已生效（缩略图复核通过）' : '文件已选择，未确认生效') : '上传未成功',
            evidence: cover.detail || '',
          };
        }
      } catch (e) {
        step('上传封面', false, shortText('封面提交失败，需补齐：' + e.message, 160));
        coverDetail = '封面提交失败，需补齐：' + e.message;
        coverSlotResults[primarySlotKey] = { status: 'fail', actual: '上传异常', evidence: shortText(e.message, 120) };
      }
    } else if (coverPath) {
      coverNeedsConfirm = '指定封面文件不存在';
      step('上传封面', false, '封面文件不存在，跳过');
      coverDetail = '封面文件不存在，需补齐';
      coverSlotResults[primarySlotKey] = { status: 'fail', actual: '本地封面文件不存在', evidence: coverPath };
    } else {
      step('上传封面', true, '本次未上传封面，使用平台自动截帧');
      coverDetail = '本次未上传封面，使用平台自动截帧';
      coverOk = true;
    }

    /* 9.4) 双槽封面（百家号：横版 16:9 + 竖版 3:4 各一张）。
     * 只传主槽会留下另一张平台占位图；这里按槽位逐次调用上传器（B 方案：opts.inputSelectors），
     * 每个槽用各自的 file input，互不覆盖。content.covers 里没有另一张就跳过并说明留空。 */
    if (platform.publish.coverSingleEntry && content.covers && typeof content.covers === 'object' && pickedCover.slot) {
      /* 一点号这类平台只有一个封面入口（横/竖版在同一个弹窗里切），再调一次上传器
       * 只会重新打开同一个弹窗、还可能扫到 accept 为通配符的框 —— qa 真机 job_78d0cb586e29
       * 就是在这里把弹窗留在打开状态，用户看到「卡在封面选择」。整段跳过并如实记录。
       * TODO: 汽车之家/懂车帝等单入口平台若需要第二个方向，等 qa 真机确认弹窗内切换方式后再接。 */
      step('上传第二张封面', true, '该平台只有一个封面入口，另一方向留空（需在弹窗内切换）');
    } else if (!platform.publish.noCover && content.covers && typeof content.covers === 'object' && pickedCover.slot) {
      const slotMap = platform.publish.coverSlots || {};
      const otherSlot = pickedCover.slot === 'portrait' ? 'landscape' : 'portrait';
      const otherCfg = slotMap[otherSlot];
      if (otherCfg && (otherCfg.selectors || otherCfg.picks) && content.covers[otherSlot]) {
        try {
          const second = coverResolve.resolve(content.covers, platform.id, { [platform.id]: otherSlot }, content.video);
          if (second && second.slot === otherSlot && second.cover && second.cover.path && fs.existsSync(second.cover.path)) {
            let secondPath = second.cover.path;
            if (otherCfg.ratio) {
              try {
                const derived = await coverDerive.deriveCover(secondPath, otherCfg.ratio);
                if (derived && derived.path && fs.existsSync(derived.path)) secondPath = derived.path;
              } catch (e) { /* 派生失败就用原图，平台会自己裁 */ }
            }
            const again = await coverUpload.uploadCover(page, platform, secondPath, {
              name: second.cover.name || '',
              slot: otherSlot,
              timeout: 90000,
              // 直接对槽位自己的 input 塞文件（百家号两个 input[name=media] 各管一张）；
              // pickIndex 精确取第 N 个，避免覆盖主槽。
              ...(Array.isArray(otherCfg.selectors) && otherCfg.selectors.some(s => /input\b[^,]*\[type\s*=\s*["']?file/i.test(s))
                ? { inputSelectors: otherCfg.selectors, pickIndex: Number.isInteger(otherCfg.pickIndex) ? otherCfg.pickIndex : undefined }
                : {}),
            });
            const slotName = (coverResolve.SLOT_META[otherSlot] || {}).name || otherSlot;
            if (again.needConfirm) {
              const reason = again.needConfirmReason || again.detail || '封面弹层未关闭';
              coverNeedsConfirm = coverNeedsConfirm || reason;
              coverSlotResults[otherSlot] = {
                status: 'fail', actual: again.ok ? '封面已提交但未确认' : '封面未提交',
                evidence: reason,
              };
              step('上传第二张封面', false, slotName + '：' + shortText(reason, 100));
            } else {
              step('上传第二张封面', again.ok, slotName + '：' + (again.detail || ''));
              if (!again.ok || !again.verified) coverNeedsConfirm = '第二张封面未核验成功';
              if (!again.ok) coverDetail = (coverDetail ? coverDetail + '；' : '') + '第二张封面未生效：' + (again.detail || '');
              /* 第二张封面单独记一条：两张封面是不同的展示位，
               * 一张生效不能顶替另一张（"用另一个方向的图兜底"正是要禁止的）。 */
              coverSlotResults[otherSlot] = {
                status: again.ok && again.verified ? 'pass' : (again.ok ? 'unverified' : 'fail'),
                actual: again.ok ? (again.verified ? '已生效（缩略图复核通过）' : '文件已选择，未确认生效') : '上传未成功',
                evidence: again.detail || '',
              };
            }
          } else {
            step('上传第二张封面', true, '另一槽没有可用封面，留平台默认图');
          }
        } catch (e) {
          step('上传第二张封面', false, shortText('第二张封面提交失败，需补齐：' + e.message, 160));
          coverSlotResults[otherSlot] = { status: 'fail', actual: '上传异常', evidence: shortText(e.message, 120) };
        }
      }
    }

    /* 9.4.1) AI 学到的封面规则兜底（t9）：现有入口/缩略图/hover 全都没成功时，
     * 才用 learned.json 里的 selector 直接对 file input 塞图再试一次（追加，不替代 t4 流程）。 */
    if (!coverOk && !platform.publish.noCover && platform.id !== 'autohome' && coverPath && fs.existsSync(coverPath)) {
      const learnedCover = aiRuleFor(platform, 'cover');
      if (learnedCover) {
        try {
          step('AI 规则命中', true, '上传封面 → ' + learnedCover.selector + '（现有入口都没成功，改用学到的）');
          const extra = await coverUpload.uploadCover(page, platform, coverPath, {
            name: (coverInfo && coverInfo.name) || '',
            slot: pickedCover.slot || '',
            timeout: 60000,
            inputSelectors: [learnedCover.selector],
          });
          const extraOk = !!(extra && extra.ok && extra.verified);
          aiRuleFeedback(platform, 'cover', learnedCover, extraOk,
            extraOk ? 'learned selector 上传封面成功' : 'learned selector 上传封面未生效');
          if (extra && extra.needConfirm) {
            coverNeedsConfirm = extra.needConfirmReason || extra.detail || coverNeedsConfirm || '封面弹层未关闭';
            coverSlotResults[primarySlotKey] = {
              status: 'fail', actual: '封面已提交但未确认', evidence: coverNeedsConfirm,
            };
            step('上传封面', false, '封面已提交但未确认：' + coverNeedsConfirm);
          } else {
            coverOk = extraOk;
            coverDetail = (extraOk ? '' : '封面未生效：') + ((extra && extra.detail) || '');
            /* 同一槽位后一次结果覆盖前一次：AI 规则兜底成功了，就该按成功记，
             * 否则报告里会留着前面那次"未生效"的假失败。 */
            coverSlotResults[primarySlotKey] = {
              status: extraOk ? 'pass' : (extra && extra.ok ? 'unverified' : 'fail'),
              actual: extraOk ? '已生效（缩略图复核通过）' : ((extra && extra.ok) ? '文件已选择，未确认生效' : '上传未成功'),
              evidence: (extra && extra.detail) || ('AI 规则 ' + learnedCover.selector),
            };
            step('上传封面', extraOk, (extra && extra.detail) || '');
          }
        } catch (e) {
          aiRuleFeedback(platform, 'cover', learnedCover, false, (e && e.message) || '执行失败');
          step('AI 规则命中', false, '上传封面 → ' + learnedCover.selector + '：' + shortText(e.message, 100));
        }
      }
    }
    /* 9.4.2) 封面仍然没成功且开了 AI 辅助：导出快照，交给外部 AI/人工；终态走 need_confirm
     * （封面是软失败，但既然用户开了 AI 调试，就让任务停在这里而不是带着空封面发出去）。 */
    if (!coverOk && !platform.publish.noCover) {
      const shot = await aiExportSnapshot(acc, 'cover');
      if (shot) {
        aiCoverNote = shot.detail;
        step('导出 AI 快照', shot.ok, shot.detail);
        coverDetail = (coverDetail ? coverDetail + '；' : '') + '封面未生效，' + shot.detail +
          '，可用 /api/ai-assist 接入调试';
      }
    }

    /* 9.4.3) 封面逐槽位入报告：一个布尔值说不清"哪一张没生效"。
     * 规则：任一**被要求**的槽位不通过 → 该项 fail，绝不用另一个方向的图兜底顶替。
     * expected 只写目标图的文件名（报告会落盘、可能贴进工单，不写完整本地路径）。 */
    if (report) {
      const slotIds = Object.keys(coverSlotResults);
      if (platform.publish.noCover) {
        report.skip('cover', {
          label: '封面', required: false, source: 'platform',
          detail: '该平台没有自定义封面入口，封面由平台从视频里自动截帧',
        });
      } else if (!slotIds.length) {
        report.skip('cover', {
          label: '封面', required: false, source: 'platform',
          detail: '本次没有指定封面，使用平台自动截帧',
        });
      } else {
        const slotTargetOf = (slotId) => {
          const prepared = content.covers && content.covers[slotId] && content.covers[slotId].path;
          if (prepared) return path.basename(prepared);
          if (slotId === primarySlotKey && coverPath) return path.basename(coverPath);
          return '';
        };
        for (const slotId of slotIds) {
          const r = coverSlotResults[slotId];
          const opts = {
            label: '封面 · ' + ((coverResolve.SLOT_META[slotId] || {}).name || slotId),
            required: hasRequestedCover,
            source: 'cover-upload',
            expected: slotTargetOf(slotId),
            actual: r.actual,
            evidence: r.evidence,
          };
          if (r.status === 'pass') report.pass('cover.' + slotId, opts);
          else if (r.status === 'unverified') report.unverified('cover.' + slotId, opts);
          else report.fail('cover.' + slotId, opts);
        }
      }
    }

    /* 9.5) 封面处理完，编辑区可能被重建（微博：点了「完成」退出裁剪视图后，
     * 标题/正文框会重新挂载，立刻去填会扑空 —— 表现为"封面之后标题正文全都填不进去"）。
     * 这里等它稳住；本来就还在的直接返回，不浪费时间。 */
    setStage('cover');
    if (!platform.publish.noCover && coverPath && fs.existsSync(coverPath)) {
      const back = await waitForEditor(page, platform, 20000, {
        title: !!String(adapted.title || '').trim(), desc: !!composeBody(adapted, platform),
      });
      if (!back.ready) {
        step('等待编辑区恢复', false, '封面处理完成后 20s 内没找回标题/正文框，后续步骤会按选择器再试');
      } else if (back.ms > 1200) {
        step('等待编辑区恢复', true, '封面处理完成后编辑区重新挂载（' + Math.round(back.ms / 1000) + 's）');
      }
    }
    /* 阶段边界 4/8：封面（含"未上传封面用自动截帧"这条分支）。
     * 封面是软失败，不阻断发布 —— 所以这一段固定 ok:true，失败原因写进 detail，
     * 保证用户在「停在上传封面」时不会因为封面没生效而被跳过断点。 */
    await stages.pass(ctx, 'cover', { ok: coverOk && !coverNeedsConfirm, detail: coverDetail });

    /* 10) 标题 */
    setStage('describe');
    let titleOk = false;
    // t9：文案框找不到时导出 AI 快照的提示（只在 AH_AI_ASSIST=1 时写入）
    let aiSnapshotNote = '';
    const titleText = String(adapted.title || '').trim();
    if (platform.publish.titleAsText || !(titleSelectors || []).length) {
      step('填写标题', true, platform.publish.titleAsText
        ? '该平台无独立标题框，标题已并入正文'
        : '该平台视频页没有独立标题框，已跳过填写（平台用文件名或正文生成标题）');
      titleOk = true;
    } else if (!titleText) {
      step('填写标题', false, '标题为空，跳过');
    } else if (preTitleOk && await fieldMatches(page, titleSelectors, titleText)) {
      /* 上传期间已经写过、且此刻回读仍然是同一段内容 → 不必重复写（重复写会触发平台
       * 的"标题重复/超长"类前端校验，也白白多一次输入痕迹）。 */
      titleOk = true;
      step('填写标题', true, '上传中已填并复核通过（' + titleText.length + ' 字）');
    } else {
      try {
        const fillReport = {};
        const how = await fillEditorField(page, titleSelectors, titleText, undefined, { rpa: platform.rpa, report: fillReport });
        titleOk = true;
        step('填写标题', true, titleText.length + ' 字' + fillDetail(how, fillReport) +
          (preTitleOk ? '（上传期间填的内容已被编辑区重建冲掉，已重填）' : ''));
        if (aiTitleRule) {
          const seen = await page.locator(aiTitleRule.selector).count().catch(() => 0);
          if (seen) {
            const ruleOk = (await verifyField(page, [aiTitleRule.selector], titleText)).ok;
            aiRuleFeedback(platform, 'title', aiTitleRule, ruleOk,
              ruleOk ? 'learned selector 填写标题成功' : 'learned selector 填写标题后回读不一致');
            if (ruleOk) step('AI 规则命中', true, '填写标题 → ' + aiTitleRule.selector);
          }
        }
      } catch (e) {
        aiRuleFeedback(platform, 'title', aiTitleRule, false, (e && e.message) || '标题写入失败');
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
    } else if (preDescOk && await fieldMatches(page, descSelectors, bodyText, platform.publish.descInput === 'channels')) {
      descOk = true;
      step('填写正文', true, '上传中已填并复核通过（' + bodyText.length + ' 字）');
    } else {
      try {
        const fillReport = {};
        const how = await fillEditorField(page, descSelectors, bodyText, undefined, { rpa: platform.rpa, report: fillReport, inputMode: platform.publish.descInput });
        descOk = true;
        step('填写正文', true, bodyText.length + ' 字' + fillDetail(how, fillReport) +
          (preDescOk ? '（上传期间填的内容已被编辑区重建冲掉，已重填）' : ''));
        if (aiDescRule) {
          const seen = await page.locator(aiDescRule.selector).count().catch(() => 0);
          if (seen) {
            const ruleOk = (await verifyField(page, [aiDescRule.selector], bodyText)).ok;
            aiRuleFeedback(platform, 'desc', aiDescRule, ruleOk,
              ruleOk ? 'learned selector 填写正文成功' : 'learned selector 填写正文后回读不一致');
            if (ruleOk) step('AI 规则命中', true, '填写正文 → ' + aiDescRule.selector);
          }
        }
      } catch (e) {
        aiRuleFeedback(platform, 'desc', aiDescRule, false, (e && e.message) || '正文写入失败');
        step('填写正文', false, shortText('正文写入失败：' + e.message, 160));
        if (report) {
          const read = await readFieldValue(page, descSelectors);
          report.fail('desc', {
            label: '正文回读一致', required: true, source: 'editor',
            expected: bodyText, actual: read.found ? read.actual : '未找到正文框',
            evidence: e.message,
          });
        }
      }
    }
    /* 阶段边界 5/8：填写文案（标题 + 正文 + 话题）。
     * titleAsText / noDesc 的平台没有这些框，但"这一段走过了"仍然是事实 ——
     * 固定 ok:true + 说明跳过原因，否则这些平台永远缺一格。 */
    await stages.pass(ctx, 'describe', { ok: titleOk && (descOk || !bodyText), detail: '标题 ' + (titleOk ? titleText.length + ' 字' : '未填入')
      + ' / 正文 ' + (noDesc ? '该平台无正文框' : descOk ? bodyText.length + ' 字' : '未填入') });

    /* 9.6) 文案框缺失/写入失败的 AI 快照回退（t9）：只要标题或正文有一个没填上，
     * 且 AH_AI_ASSIST=1，就把现场导出给外部 AI/人工；随后仍走原有完整性检查 → need_confirm。
     * 不硬猜、不自动提交。 */
    if (aiAssistEnabled() && (!titleOk || (!descOk && bodyText))) {
      const shot = await aiExportSnapshot(acc, 'describe');
      if (shot) {
        aiSnapshotNote = shot.detail;
        step('导出 AI 快照', shot.ok, shot.detail);
      }
    }

    /* 视频 + 正文全失败 → 这个平台已经没有意义，直接判失败 */
    if (!videoOk && !descOk) {
      step('校验结果', false, '视频上传与正文填写均失败，放弃该平台');
      finalStatus = 'failed';
      finalMessage = '视频上传与正文填写均失败：' + shortText([videoDetail, '正文未写入'].filter(Boolean).join(' / '), 120);
      return finalStatus;
    }

    /* 视频传上去了、正文没写进去 → 同样是废稿：发出去就是一条没有文案的作品，
     * 而撤回要人工去平台操作，代价远高于停在这里。
     * 这道门以前只在"视频+正文双失败"时才拦，是因为 insertText 一次就能写完、正文失败概率极低；
     * 拟人输入把正文变成几分钟的连续动作（1000 字约 5~8 分钟），编辑区中途重挂就会漏字或漏整段，
     * 概率不再是可忽略的量级。平台本来没有正文框（noDesc）或本次内容没有正文时不拦。 */
    if (videoOk && !descOk && bodyText) {
      step('校验结果', false, '正文未写入，已阻止发布（避免发出无文案作品）');
      finalStatus = 'need_confirm';
      finalMessage = '视频已上传，但正文没写进去，已阻止自动发布；浏览器窗口已保留，'
        + '可以在窗口里把正文补上后手动发布，或对该账号点重试';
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
      declOk = platform.publish.declaration ? !!decl.found && !!decl.ok : !decl.found || !!decl.ok || !!decl.skipped;
      step('填写创作声明', declOk, declFound ? decl.detail : decl.detail + '（不阻断）');
    } catch (e) {
      declOk = false;
      step('填写创作声明', false, shortText('创作声明填写异常：' + e.message, 160));
    }
    /* 阶段边界 6/8：必选项（平台专属必填 + 创作声明）。
     * 这里仍按"走过了"记 ok:true，缺项由后面的提交前检查拦下 ——
     * 断点的意义是让人看一眼再发，不是替提交前检查做决定。 */
    setStage('required');
    if (report) {
      /* 分类/声明这类必选项必须回读：平台把它们画成单选组，"点了一下"不等于"选中了"。
       * 本页没有这一项（模板差异）时写 skip，而不是写 pass —— 没查过和查过通过是两回事。 */
      const needExtra = formHook && typeof formHook.fillRequired === 'function';
      const opts = {
        label: '分类/声明等必选项回读', required: true, source: 'declaration/form-hook',
        expected: '平台要求的必选项都已选中',
        actual: [needExtra ? '平台必选项' + (extraOk ? '已填' : '未填') : '',
          declFound ? '创作声明' + (declOk ? '已勾选' : '未勾选') : ''].filter(Boolean).join(' / ') || '本页没有必选项',
        evidence: [
          platform.publish.declaration ? '平台声明了必选声明项' : '',
          declFound ? '' : '本页未出现声明控件（按跳过处理）',
        ].filter(Boolean).join('；'),
      };
      if (!needExtra && !declFound) report.skip('required', Object.assign(opts, { required: false, detail: '该平台这一页没有需要回读的必选项' }));
      else if (extraOk && (declOk || !declFound)) report.pass('required', opts);
      else report.fail('required', opts);
    }
    await stages.pass(ctx, 'required', { ok: true, detail:
      '平台必选项' + (extraFound ? (extraOk ? '已填' : '未填') : '无此项')
      + ' / 创作声明' + (declFound ? (declOk ? '已勾选' : '未勾选') : '无此项') });

    // 接收了文件不代表平台转码成功。未知/仍在处理时保留页面，禁止自动提交。
    if (platform.id === 'autohome') {
      step('检查汽车之家转码', true, '等待平台明确返回转码结果，最多 90 秒');
      const processing = await require('./autohome-video').waitForProcessing(page, {
        uploaderId: videoUploadTarget, fileName: videoName,
      });
      store.updateJobItem(job.id, item.accountId, { videoProcessing: processing.state });
      step('检查汽车之家转码', processing.state === 'ready', processing.detail);
      if (report) {
        /* 这个平台的转码结果要单独等一次：同 key 覆盖前面那条"平台已接收"时的粗判，
         * 报告里只留最终结论，免得出现"processing: pass"而实际转码失败了。 */
        const opts = {
          label: '平台处理完成（转码）', required: true, source: 'autohome-video',
          expected: '平台明确返回转码完成', actual: '平台返回：' + processing.state,
          evidence: processing.detail,
        };
        if (processing.state === 'ready') report.pass('processing', opts);
        else if (processing.state === 'failed') report.fail('processing', opts);
        else report.pending('processing', opts);
      }
      if (processing.state !== 'ready') {
        finalStatus = processing.state === 'failed' ? 'failed' : 'need_confirm';
        finalMessage = processing.state === 'failed'
          ? '平台转码失败，已阻止发布：' + processing.detail + '；请稍后重试或重新导出视频'
          : '平台转码仍在处理或状态未确认，已阻止自动发布，请在保留页面核对转码结果';
        return finalStatus;
      }
    }

    /* 11.9) 提交前复核：上传完成 / 封面写入 / 转码结束后，平台常会重建编辑区，
     * 把标题或正文覆盖成文件名。百家号 2026-11-09 现场就是这样：作品描述被自动填成
     * 「1794230764024-38eb1f8c」（截图里 11/50），我们写进去的正文被冲掉，发出去是废稿。
     * 这里只读回读，不一致就重填一次；重填后仍不一致就按"未填入"走已有的拦截逻辑，
     * 绝不在文案不对的情况下点发布。
     * 防误伤：如果正文框读回来的内容恰好是标题（选择器串到标题框了），不做重填，
     * 否则会把标题覆盖成正文 —— 那比不发还糟。 */
    setStage('validate');
    if (!noDesc && bodyText && descOk) {
      const check = await verifyField(page, descSelectors, bodyText);
      if (!check.ok) {
        let refilled = false;
        try {
          await fillEditorField(page, descSelectors, bodyText, 60000, { rpa: platform.rpa, report: {}, inputMode: platform.publish.descInput });
          refilled = (await verifyField(page, descSelectors, bodyText)).ok;
        } catch (e) { /* 重填失败按未通过处理 */ }
        if (refilled) {
          step('复核正文', true, '平台在上传/封面处理后覆盖了正文，已重填并复核通过（' + bodyText.length + ' 字）');
        } else {
          descOk = false;
          step('复核正文', false, '正文被平台覆盖成「' + shortText(check.actual, 60) + '」，重填后仍不一致');
        }
      }
    }
    if (!platform.publish.titleAsText && (sel.title || []).length && titleText && titleOk) {
      const check = await verifyField(page, sel.title, titleText);
      if (!check.ok) {
        let refilled = false;
        try {
          await fillEditorField(page, sel.title, titleText, 60000, { rpa: platform.rpa, report: {} });
          refilled = (await verifyField(page, sel.title, titleText)).ok;
        } catch (e) { /* 重填失败按未通过处理 */ }
        if (refilled) {
          step('复核标题', true, '平台在上传/封面处理后覆盖了标题，已重填并复核通过（' + titleText.length + ' 字）');
        } else {
          titleOk = false;
          step('复核标题', false, '标题被平台覆盖成「' + shortText(check.actual, 60) + '」，重填后仍不一致');
        }
      }
    }

    /* 11.5) 上传三态里的 unknown：文件确实交付给平台了，但没读到任何完成证据。
     * 文案和封面照常写（用户接手时少一步），但绝不自动点发布 —— 平台可能还没收完。
     * 注意：这个分支必须在封面/标题/正文之后、提交前检查之前。 */
    // 重填标题可能误命中正文，全部修复结束后同时回读，避免字段互相覆盖。
    if (!noDesc && bodyText) {
      const descCheck = await verifyField(page, descSelectors, bodyText);
      descOk = descCheck.ok;
      if (report) {
        /* 正文回读一致：期望是这次要写的正文，实际是编辑器里此刻真正的内容。
         * verifyField 的规范化只处理换行/不换行空格/首尾空白，不做"看起来差不多"的模糊匹配。 */
        const opts = {
          label: '正文回读一致', required: true, source: 'editor',
          expected: bodyText, actual: descCheck.found ? descCheck.actual : '未找到正文框',
        };
        if (descOk) report.pass('desc', opts);
        else report.fail('desc', Object.assign(opts, { evidence: '编辑器里的内容与我们写入的不一致' }));
      }
    } else if (report) {
      report.skip('desc', {
        label: '正文回读一致', required: false, detail: noDesc ? '该平台视频页没有正文框（标题+封面即完整内容）' : '本次内容没有正文',
      });
    }
    if (!platform.publish.titleAsText && (sel.title || []).length && titleText) {
      const titleCheck = await verifyField(page, titleSelectors, titleText);
      titleOk = titleCheck.ok;
      if (report) {
        const opts = {
          label: '标题回读一致', required: true, source: 'editor',
          expected: titleText, actual: titleCheck.found ? titleCheck.actual : '未找到标题框',
        };
        if (titleOk) report.pass('title', opts);
        else report.fail('title', Object.assign(opts, { evidence: '编辑器里的标题与我们写入的不一致（可能被平台改写或截断）' }));
      }
    } else if (report) {
      report.skip('title', {
        label: '标题回读一致', required: false,
        detail: platform.publish.titleAsText
          ? '该平台没有独立标题框，标题已并入正文'
          : (titleText ? '该平台视频页没有独立标题框，标题由平台按文件名/正文生成' : '本次内容没有标题'),
      });
    }
    /* 12) fill：停在发布按钮前
     * 文案必须说实话：以前只要"视频传上或正文填上"任一成功就报「已上传并填好」，
     * 即使标题根本没填进去，用户以为万事俱备、点发布才发现是空的。 */
    if (job.nativeSyncEnabled && mode === PARSE_MODE.FILL) {
      const sync = await require('./platform-sync').guard(job, item, page);
      step('核对同步计划', sync.ok, sync.ok ? '已按账号管理的关联表核对本次同步计划' : sync.reason);
      if (!sync.ok) { finalStatus = 'need_confirm'; finalMessage = sync.reason; return finalStatus; }
    }
    /* 上传证据不足必须在"同步计划核对"**之后**判：
     * 这个账号如果本来就是同步目标，它根本不该直发，要立刻打上 syncFromAccountId；
     * 放到 guard 之前会让同步目标以"上传证据缺失"收口，漏掉覆盖标记，
     * 下次重试时它会被当成直发账号，等于同一个内容发两遍。 */
    if (mode === PARSE_MODE.FILL && uploadUncertain) {
      step('确认视频上传完成', false,
        '文件已交付，但平台没有回传上传完成证据（可能用的是自有进度组件）；文案与封面已尽力填好，未点击发布');
      finalStatus = 'need_confirm';
      finalMessage = '视频文件已交付，但没读到平台的上传完成证据，已阻止自动发布；请在保留页面确认视频状态后手动发布';
      return finalStatus;
    }
    if (mode === PARSE_MODE.FILL) {
      const missing = [];
      if (!videoOk) missing.push('视频未上传成功');
      if (!titleOk) missing.push('标题未填入');
      if (!descOk && bodyText) missing.push('正文未填入');
      if (!extraOk) missing.push('平台必选项未填');
      if (!declOk) missing.push('创作声明未勾选');
      if (hasRequestedCover && !coverOk) missing.push('指定封面未核验成功');
      if (coverNeedsConfirm) missing.push('封面弹窗未确认：' + coverNeedsConfirm);
      if (aiCoverNote) missing.push('封面未生效（已导出 AI 快照）');
      if (aiSnapshotNote) missing.push('文案未填（已导出 AI 快照）');
      if (missing.length) {
        step('等待人工确认', false, '未填完整：' + missing.join('、') + '，请人工补齐后再发布');
        finalStatus = 'need_confirm';
        finalMessage = '未填完整，待人工补齐：' + missing.join('、');
      } else if (goal === 'upload') {
        /* 新语义的 upload 目标：填好 + 全量回读通过就算本次目标达成，不再要人点一下"确认"。
         *
         * 能承诺的只有 editor_ready —— 内容只在当前浏览器会话里，一关窗口就没了。
         * 现有 19 个平台没有任何一个提供"保存草稿并重开可读回"的入口
         * （快手/汽车之家的 draftDialog 是"恢复上次草稿"弹窗），所以这里绝不写 draft_saved。 */
        if (report) {
          report.unverified('draftPersistence', {
            label: '草稿持久化（重开可读回）', required: false, source: 'capability',
            expected: '平台把内容保存为可重开的草稿', actual: '未持久化：内容只在当前浏览器会话里',
            detail: '当前 19 个平台都没有"保存草稿并重开可读回"的入口，只能承诺「已填好未提交」',
          });
        }
        const sum = report ? report.summarize() : null;
        if (sum && sum.verdict !== 'pass') {
          /* 必需项没全过：不许收口成完成。这里不判失败 —— 素材/页面都在，只是证据不足或某项没生效，
           * 人进保留窗口补一下就能继续。 */
          step('自校验', false, (sum.note || '存在未通过的必需项') + '，已停止自动收口');
          finalStatus = 'need_confirm';
          finalMessage = '已上传并填好，但自校验未全部通过（' + (sum.note || '见校验报告') + '），请人工核对后再继续';
          platformOut = 'editor_ready';
        } else {
          step('自校验', true, '必需检查项全部通过：' + (sum ? sum.total + ' 项' : '未生成报告'));
          finalStatus = 'success';
          finalMessage = '已填好未提交（内容仅存于当前浏览器会话，未持久化为平台草稿）';
          platformOut = 'editor_ready';
          store.updateJobItem(job.id, item.accountId, { readyForPublish: true });
        }
      } else {
        step('等待人工确认', true, '已上传并填好，未点击发布（fill 模式不提交）');
        finalStatus = 'need_confirm';
        finalMessage = '已上传并填好，待人工确认发布';
        store.updateJobItem(job.id, item.accountId, { readyForPublish: true });
      }
      return finalStatus;
    }

    /* 12.4) 风控闸门：页面已经出现验证码 / 滑块 / 限流提示时，绝不再点发布。
     * 命中即写跨链冷却并中止整个任务，让同平台的其它账号也不再被派出去。 */
    const riskHit = await detectPageRisk(page);
    if (riskHit) {
      const tripped = require('./platform-risk').trip(platform.id, { reason: '发布页出现「' + riskHit + '」', source: 'publish' });
      const msg = '平台要求验证（' + riskHit + '），已中止本次任务并冷却「' + platform.name + '」至 ' + (tripped ? tripped.retryAt : '稍后');
      step('风控命中', false, msg);
      store.addLog(acc.id, 'publish', '[风控] ' + msg, 'error');
      finalStatus = 'need_confirm';
      finalMessage = msg;
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm', message: msg, steps,
        riskLimited: true, retryAt: tripped ? tripped.retryAt : null,
      });
      return finalStatus;
    }

    /* 阶段边界 7/8：点击发布 —— 断点主战场。
     * 放在提交前检查**之前**：选了「停在这一步」就绝不能走到点按钮那一段，
     * 抛出的 StagePause 会一路冒到最外层 catch，条目落成 paused、窗口保留、不写 error。
     * fill 模式在上面已经 return 了，不会到这里。 */
    await stages.pass(ctx, 'submit', { ok: true, detail:
      '已到发布按钮前，未点击发布（正文 ' + (descOk ? '已填' : '未填') + ' / 标题 ' + (titleOk ? '已填' : '未填') + '）' });

    /* 12.4) 同步计划核对。
     * 必须排在下面所有"提前返回"的检查之前：这个账号如果本来就是同步目标，
     * 它根本不该直发，得立刻打上 syncFromAccountId。放到检查之后的话，
     * 一条填得不完整的条目会以"未填完整"收口、漏掉覆盖标记，
     * 下次重试时它被当成直发账号 —— 同一个内容就发了两遍。
     * guard 只读不写页面，提前跑不会改动编辑器。 */
    if (job.nativeSyncEnabled) {
      const sync = await require('./platform-sync').guard(job, item, page);
      step('核对同步计划', sync.ok, sync.ok ? '已按账号管理的关联表核对本次同步计划' : sync.reason);
      if (!sync.ok) { finalStatus = 'need_confirm'; finalMessage = sync.reason; return finalStatus; }
    }
    /* 上传证据不足同理：要拦在点发布之前，但不能抢在同步核对之前。 */
    if (uploadUncertain) {
      step('确认视频上传完成', false,
        '文件已交付，但平台没有回传上传完成证据（可能用的是自有进度组件）；文案与封面已尽力填好，未点击发布');
      finalStatus = 'need_confirm';
      finalMessage = '视频文件已交付，但没读到平台的上传完成证据，已阻止自动发布；请在保留页面确认视频状态后手动发布';
      return finalStatus;
    }

    /* 12.5) submit 前的完整性检查：标题/正文没填上就点发布，等于把半成品发出去。
     * 这类错误对账号是不可逆的（发出去的内容改不回来），所以宁可不发，转人工确认。 */
    if (mode === PARSE_MODE.SUBMIT) {
      const missing = [];
      if (!videoOk || completed.state !== 'ready') missing.push('视频未上传完成');
      if (!titleOk) missing.push('标题未填入');
      if (!descOk && bodyText) missing.push('正文未填入');
      if (!extraOk) missing.push('平台必选项未填');
      if (!declOk) missing.push('创作声明未勾选');
      if (hasRequestedCover && !coverOk) missing.push('指定封面未核验成功');
      if (coverNeedsConfirm) missing.push('封面弹窗未确认：' + coverNeedsConfirm);
      if (aiCoverNote) missing.push('封面未生效（已导出 AI 快照）');
      if (aiSnapshotNote) missing.push('文案未填（已导出 AI 快照）');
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

    /* 12.6) 自校验闸门：必需检查项只要不是 pass，就不许把这次执行收口成"完成"。
     * 只对新语义任务生效 —— 旧任务没有这份契约，结论必须与改造前逐字一致。
     * 注意放在提交动作之前：这一步拦下来的是"证据不足还要点发布"。 */
    if (goalJob && report) {
      const sum = report.summarize();
      if (sum.verdict !== 'pass') {
        step('自校验', false, (sum.note || '存在未通过的必需项') + '，已阻止自动发布');
        finalStatus = 'need_confirm';
        finalMessage = '自校验未通过，已阻止自动发布：' + (sum.note || '见校验报告') + '。请人工核对后再发';
        return finalStatus;
      }
      step('自校验', true, '必需检查项全部通过（共 ' + sum.total + ' 项）');
    }

    /* 13) submit：点发布并尝试识别成功。
     * 同步计划核对与上传证据闸门已在 12.4 提前做完，这里不再重复 —— 重复跑 guard
     * 会让同一个条目被核对两次，并且"是否同步目标"的判定应当只有一次。 */
    if (report) {
      report.pending('submit', { label: '提交结果确认', source: 'publish-page', expected: '平台明确接收本次提交' });
    }
    const submittedAt = new Date().toISOString();
    const knownExtIds = store.listContents({ accountId: acc.id }).map(c => String(c.extId));
    const beforeUrl = page.url();
    /* 点发布前先抓一次页面正文当基线：提交后表单还没消失时，
     * 「请进行内容声明（必填）」这类静态文案会被 REJECTED_RE 命中，
     * 把已发布误判成"发布被拒"。判终态时排除基线里已有的片段。 */
    const baselineText = await readBodyText(page);
    setStage('submit');
    let clicked = false;
    try {
      const btn = await pickSelector(page, sel.submit);
      if (!btn) {
        step('点击发布', false, '未找到发布按钮');
      } else {
        if (job.nativeSyncEnabled) { store.updateJobItem(job.id, item.accountId, { syncSubmitAttemptedAt: new Date().toISOString() }); store.flush(); }
        /* 写前意图（write-ahead）：点下去**之前**必须先落盘"我要提交"，写不进去就绝不点。
         * 点了却没记录，进程一崩就无从判断平台收没收到，只能盲目重发 —— 那就是重复投稿。
         *
         * 旧任务也走这条，不再只给新语义任务。理由：重复投稿的风险跟任务是新是旧无关，
         * 而旧任务的 mode 同样是 submit。只给新任务落意图的话，旧任务点完崩了
         * 重启后 decideResume 看到"没有任何意图"就判成可安全重跑 —— 于是再点一次。
         * 旧任务多出来的这个 checkpoint 字段不影响它原来的收口结论。 */
        if (cpLib) {
          const intent = cpLib.markIntent(store, job, item, {
            action: 'submit',
            generation: lease ? lease.generation : ((item.checkpoint && item.checkpoint.generation) || 0),
            baselineIds: knownExtIds,
          });
          if (!intent.ok) {
            step('记录提交意图', false, intent.error || '检查点写盘失败');
            finalStatus = 'failed';
            finalMessage = '提交前无法写入检查点，已放弃本次点击：' + (intent.error || '未知原因');
            return finalStatus;
          }
          step('记录提交意图', true,
            '已落盘提交意图（第 ' + ((intent.checkpoint && intent.checkpoint.attempt) || 1) + ' 次发起）；结果不明时只回查、不重发');
        }
        receiptWatch = require('./publish-receipt').start(page, acc, job, item);
        require('./publish-receipt').track(job, item, { submittedAt, knownExtIds, expectedTexts: [titleText, bodyText] });
        await clickElement(page, btn, { timeout: 20000 });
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
    setStage('reconcile');
    const settled = await waitPublishSettled(page, { beforeUrl, timeoutMs: 32000, baselineText });
    const pageText = settled.text;

    /* 14.2) 提交后也可能弹验证：先看风控词，命中就冷却整个平台 */
    const postRisk = matchRiskText(pageText) || await detectPageRisk(page);
    if (postRisk) {
      const tripped = require('./platform-risk').trip(platform.id, { reason: '提交后出现「' + postRisk + '」', source: 'publish' });
      const msg = '提交后平台要求验证（' + postRisk + '），已中止任务并冷却「' + platform.name + '」至 ' + (tripped ? tripped.retryAt : '稍后');
      step('风控命中', false, msg);
      store.addLog(acc.id, 'publish', '[风控] ' + msg, 'error');
      finalStatus = 'need_confirm';
      finalMessage = msg;
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm', message: msg, steps,
        riskLimited: true, retryAt: tripped ? tripped.retryAt : null,
      });
      return finalStatus;
    }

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
    /* 平台事实按真实值写，不再把"页面有成功文案"抬成"已发布"：
     *   success   → submitted（页面说发布成功，但没有作品记录/公开可见证据，只能算已提交）
     *   reviewing → reviewing
     *   rejected  → rejected
     *   unknown   → submit_unknown（点过发布、结果不明 ⇒ 只许回查，禁止再点一次）
     * 旧任务（没有 goal）保留原来的取值，只把 'unknown' 换成 submit_unknown：
     * 'unknown' 不在平台状态词表里，读方会折成 none（"平台上没有痕迹"），那是更严重的误报。 */
    const goalSubmit = !!(goalJob && js.goalSubmits(goal));
    if (cls.state === 'success') platformOut = 'submitted';
    else if (cls.state === 'reviewing') platformOut = 'reviewing';
    else if (cls.state === 'rejected') platformOut = 'rejected';
    else platformOut = 'submit_unknown';
    try {
      store.updateJobItem(job.id, item.accountId, {
        platformStatus: goalJob ? platformOut : (cls.state === 'unknown' ? 'submit_unknown' : cls.state),
      });
    } catch (e) {
      // 落盘失败不影响结论判定
    }
    /* 拿到明确结果就把意图落定（写 submissionSettledAt）：
     * 这一步不做的话，重启后 decideResume 会把"已提交"当成"结果不明"，只会重复回查。 */
    if (goalSubmit && cls.state !== 'unknown') {
      try {
        cpLib.markResult(store, job, item, { lastVerifiedStage: 'submit' });
      } catch (e) {
        // 结果写盘失败不改变结论：平台事实已经写在 platformStatus 上
      }
    }
    /* 阶段边界 8/8：结果确认。
     * 已经点过发布且拿到明确结论时不在这里停 —— 停在这里毫无意义，而且"paused"的条目
     * 会被当成可继续的，继续一次就是重复投稿。只有页面没给出明确状态（unknown）时才真的停，
     * 那正是需要人进后台看一眼的时刻。 */
    await stages.pass(ctx, 'verify', {
      ok: cls.state !== 'rejected',
      force: cls.state === 'success' || cls.state === 'reviewing',
      detail: '识别为：' + (STATE_LABEL[cls.state] || STATE_LABEL.unknown),
    });

    if (report) {
      /* 提交结果只有 submit 目标才必需：upload/preview 根本不点发布，写 skip 而不是 pass。 */
      const opts = {
        label: '提交结果确认', required: true, source: 'publish-page',
        expected: '点过发布后拿到平台的明确结果',
      };
      if (!goalSubmit) {
        report.skip('submit', Object.assign(opts, {
          required: false, actual: '本次目标不提交', detail: '本次目标：' + (goal || job.mode),
        }));
      } else if (cls.state === 'success') {
        report.pass('submit', Object.assign(opts, {
          actual: '已提交（页面确认：' + cls.matched + '）', evidence: shortText(pageText, 140),
          detail: '页面文案只证明平台收下了，作品是否公开可见要等回查',
        }));
      } else if (cls.state === 'reviewing') {
        report.pass('submit', Object.assign(opts, {
          actual: '平台审核中', evidence: shortText(pageText, 140),
        }));
      } else if (cls.state === 'rejected') {
        report.fail('submit', Object.assign(opts, {
          actual: '被拒/失败：' + cls.matched, evidence: shortText(pageText, 140),
        }));
      } else {
        report.pending('submit', Object.assign(opts, {
          actual: '页面未给出明确结果', evidence: shortText(pageText, 140),
          detail: '已点过发布，只允许回查，禁止再次点击',
        }));
      }
    }

    if (cls.state === 'success') {
      /* "发布成功"只是页面文案，平台上是否真有这条作品、是否公开可见，这一层看不到。
       * 所以结论只写"提交完成 · 等待作品记录核验"，绝不写"已发布" —— 那句要等回查拿到公开可见的证据。 */
      finalStatus = 'success';
      finalMessage = '提交完成（页面确认：' + cls.matched + '），等待作品记录核验' +
        (REVIEWING_RE.test(pageText) ? '；页面同时提到审核中' : '');
    } else if (cls.state === 'reviewing') {
      // 审核中 = 提交动作已完成、等平台放行（重试会造成重复投稿），但绝不能说已发布
      finalStatus = 'success';
      finalMessage = '提交完成 · 平台审核中' + (cls.matched ? '（页面确认：' + cls.matched + '）' : '');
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
    /* 断点不是失败：先识别 StagePause，落成 paused（可继续）并保留页面，绝不写 error。
     * 顺序很关键 —— 落到下面的"判失败"分支，用户就会在保留窗口里看到一条红色的失败记录，
     * 而实际上页面正好好地停在发布按钮前等着他看一眼。 */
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
    // 单账号抛出异常：本条判失败，是否中止整批由 runJob 依据失败类别决定
    // （未登录 / 浏览器崩溃 / 上传中断 会中止整批，避免失败级联变成扫射）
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
        // 清理失败不影响任务结论
      }
    }

    /* 无论成败都留一张现场图 */
    if (page) {
      const ok = await snapshot(page, shot.abs);
      store.updateJobItem(job.id, item.accountId, { screenshot: ok ? shot.rel : null });
      if (ok) steps.push({ name: '现场截图', ok: true, detail: shot.rel });
      else steps.push({ name: '现场截图', ok: false, detail: '截图失败（不影响任务结论）' });
    }

    // Preview pages close after inspection. Background editors remain available for takeover.
    const shouldClose = !!(opened && !opened.reused && mode === PARSE_MODE.PREVIEW);
    if (shouldClose && acc) {
      await closePageQuietly(opened.page);
      const closed = await browser.close(acc.id).catch(() => false);
      steps.push({ name: '关闭浏览器', ok: true, detail: closed ? '已关闭（环境状态已保存）' : '浏览器未在运行' });
    } else if (mode === PARSE_MODE.PREVIEW && opened) {
      // 复用了已有会话时 shouldClose 为 false，
      // 但本次为预览新开的这张页仍然要关，否则每跑一次预览就多留一张死页。
      const closed = await closePageQuietly(opened.page);
      steps.push({ name: '关闭预览页', ok: true, detail: closed ? '本次预览标签页已关闭（账号窗口保留）' : '预览标签页已不存在' });
    } else if (!backgroundRun && mode !== PARSE_MODE.PREVIEW && opened) {
      // 保留的是"最近一张"：更早的保留页已在本次开页前回收
      if (acc && !retained.has(acc.id) && opened.page) retained.retain(acc.id, opened.page);
      steps.push({ name: '保留窗口', ok: true, detail: '发布页面已保留，可人工确认或继续操作（同一账号只保留最近一张，上一轮的保留页已回收）' });
    } else if (backgroundRun && opened) {
      steps.push({ name: '虚拟屏幕会话', ok: true, detail: '本次使用虚拟显示器上的有头浏览器执行，窗口留在虚拟屏幕复用（空闲 10 分钟自动回收）；可点击“接管浏览器”切回主屏' });
    }

    /* 本次由 openStrict 自己拿的租约（外层没有租约时才会发生）必须在这里放掉：
     * 成功路径上 openStrict 不释放自己拿到的租约，漏一次就把账号环境占满一整个 TTL。 */
    if (!lease && opened && opened.lease) {
      try {
        const lm = getAccountLease();
        if (lm) lm.release(opened.lease);
      } catch (e) { /* 释放失败交给 TTL 过期兜底 */ }
    }

    /* 自校验报告统一在这里落库：runItem 有二十多个 return，逐分支写必然漏；
     * 出口写一次，保证"条目有结论就一定有对应的校验记录"。 */
    if (finalize && report) {
      try {
        const sum = report.summarize();
        store.updateJobItem(job.id, item.accountId, {
          validation: {
            status: sum.verdict,
            counts: {
              total: sum.total, pass: sum.pass, fail: sum.fail,
              pending: sum.pending, skip: sum.skip, unverified: sum.unverified,
            },
            requiredMissing: sum.requiredMissing,
            finishedAt: new Date().toISOString(),
          },
          validationReport: report.toJSON(),
        });
      } catch (e) { /* 报告写盘失败不影响任务结论 */ }
    }

    const note = !backgroundRun && mode !== PARSE_MODE.PREVIEW && opened ? '（窗口已保留，可继续操作）' : '';
    /* 终态写入用 updateItemOrWarn：条目已不存在时 store 返回 null，
     * 原来这里静默丢掉 status/message，条目就永久停在 running。
     * finalize=false 表示这次派发没真正执行（被并发占位挡住），一个字都不能写。 */
    if (finalize) {
      const patch = {
        status: finalStatus,
        message: (finalMessage || '').slice(0, 300) + (finalStatus === 'failed' && note ? note : ''),
        steps: steps,
      };
      /* 执行状态是"这次跑到哪"，旧 status 是它的等价物：一处折算，避免每个分支各写一套。
       * 平台事实按流程里记下的真实值写，没记到就不写（写 none 会被读成"确认过平台上没有"）。 */
      const exec = EXECUTION_OF_LEGACY_STATUS[finalStatus] || 'blocked';
      patch.executionStatus = exec;
      if (platformOut) patch.platformStatus = platformOut;
      if (goalJob) patch.goal = goal;
      if (stageOut) patch.stage = stageOut;
      updateItemOrWarn(store, job.id, item.accountId, patch);
    }
    if (acc && finalize) {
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
async function runJob(jobId, options = {}) {
  const job = store.getJob(jobId);
  if (!job) throw new Error('任务不存在：' + jobId);
  if (running.has(jobId)) return { ok: false, jobId, reason: '该任务正在执行中' };
  /* 分步断点：只有显式传 breakAt 才生效，未传时是 null → 全链路行为与改动前完全一致。
   * 白名单归一化在这里做一次，脏值（'null'、空串、旧名字）静默当"不停"。 */
  const breakAt = getStages().normalizeBreakAt(options && options.breakAt);

  running.add(jobId);
  try {
    const mode = MODES.has(job.mode) ? job.mode : PARSE_MODE.FILL;
    /* 存量任务迁移：旧任务都没有 nativeSyncEnabled 字段（undefined → falsy），
     * 于是全部掉进并发路径。这里在真正执行前补成 true 并落库 ——
     * 走同步计划路径（不同平台并行、同平台串行），重试老任务也一致。 */
    if (job.nativeSyncEnabled === undefined) {
      job.nativeSyncEnabled = true;
      store.updateJob(jobId, { nativeSyncEnabled: true });
    }
    /* 已经终止的任务不许被翻回「进行中」：用户在"点了开始分发 → 引擎还没起来"
     * 的缝里点了刷新时，这里如果照样写 running，任务会一直挂在进行中到本条跑完。 */
    if (cancelledByUser(jobId)) return { ok: true, jobId, cancelled: true, processed: 0 };
    store.updateJob(jobId, { status: 'running', finishedAt: null, error: null, uploadConcurrency: videoUploads.concurrency });

    const queue = (job.items || []).filter((it) => it.status === 'pending');

    /* 账号级派发间隔下限。
     * 并发上限约束的是「同时存活数」，不是启动速率：槽位一空就立刻派下一个，
     * 实测同一任务内相邻账号可以在 0.05s 内接连开跑，平台侧看到的是
     * 「同一 IP 上一串账号接连建立又立刻断开」，很像账号池探活。
     * 这里给每次派发之间一个下限（默认 8s）+ ±40% 抖动，只影响派发节奏，不动并发结构。
     */
    const MIN_GAP = (() => {
      // 沙箱里跑单测时没有 process，这里必须容错（不能直接读 process.env）
      const raw = typeof process !== 'undefined' && process.env ? Number(process.env.AH_PUBLISH_MIN_GAP_MS) : NaN;
      return Number.isFinite(raw) && raw >= 0 ? raw : 8000;
    })();
    let nextDispatchAt = 0;
    const waitDispatchSlot = async () => {
      const now = Date.now();
      const target = Math.max(now, nextDispatchAt);
      // 抖动 ±40%：固定节律本身就是风控特征，宁可慢一点也不要整齐
      nextDispatchAt = target + MIN_GAP * (0.6 + Math.random() * 0.8);
      const wait = target - now;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    };

    // 登录和页面故障按平台暂停，独立平台继续通过自己的健康检查。
    const stoppedPlatforms = new Map();
    const abortOnFatal = !(typeof process !== 'undefined' && process.env && String(process.env.AH_ABORT_ON_FATAL) === 'false');

    const runOne = (item) => async () => {
      /* 用户已经点了刷新把这批分发停掉：排队中的账号一个都不许再开跑。
       * 必须在 waitDispatchSlot 之前判 —— 否则每条还要白等 8s 的派发间隔，
       * 十几个账号排下来，取消看起来像没生效。 */
      if (cancelledByUser(job.id)) {
        const lib = getJobCancel();
        if (lib) lib.cancelItem(store, job.id, item, { message: '已终止：刷新时还没开始' });
        return 'cancelled';
      }
      const stopReason = stoppedPlatforms.get(item.platform);
      if (stopReason) {
        store.updateJobItem(job.id, item.accountId, { status: 'skipped', message: stopReason });
        return 'skipped';
      }
      const platformRisk = require('./platform-risk');
      const risk = platformRisk.blocked(item.platform);
      if (risk.blocked) {
        const msg = platformRisk.describe(item.platform);
        store.updateJobItem(job.id, item.accountId, {
          status: 'need_confirm', message: msg, riskLimited: true, retryAt: risk.retryAt,
        });
        return 'need_confirm';
      }
      await waitDispatchSlot();
      const status = await runItem(job, item, mode, { breakAt });
      const rec = (store.getJob(job.id).items || []).find((x) => x.accountId === item.accountId);
      if (rec && rec.riskLimited) {
        const reason = '该平台要求验证，剩余同平台账号已暂停，请完成验证后重试';
        stoppedPlatforms.set(item.platform, reason);
        store.addLog(item.accountId, 'publish', '[风控] ' + reason, 'error');
      } else if (abortOnFatal && rec && rec.status === 'failed' && isFatalEnvFailure(rec.message)) {
        const reason = '该平台账号环境异常，剩余同平台账号已暂停：' + String(rec.message || '').slice(0, 80);
        stoppedPlatforms.set(item.platform, reason);
        store.addLog(item.accountId, 'publish', '[中止] ' + reason, 'error');
      }
      return status;
    };

    const results = job.nativeSyncEnabled && mode !== PARSE_MODE.PREVIEW
      ? (await require('./platform-sync').runItems(job, mode, queue, item =>
        videoUploads.enqueue(item.accountId, runOne(item), item.platform)), [])
      : await Promise.allSettled(queue.map(item =>
        videoUploads.enqueue(item.accountId, runOne(item), item.platform)));
    // Even an unexpected storage/cleanup failure must wait for the other accounts.
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;

    /* 用户中途点了刷新把这批分发停掉：任务终态已经由 lib/job-cancel.js 写成
     * 'cancelled'，这里绝不能再按条目结果收敛回 finished/failed ——
     * 那正是「点了刷新，任务列表还显示已完成/失败」的来源。 */
    if (cancelledByUser(jobId)) {
      return { ok: true, jobId, mode, cancelled: true, processed: queue.length };
    }

    /* 按条目结果收敛任务终态：原来无条件写 finished，13 个账号全失败的任务
     * 在列表里和全部成功长一样。全失败 → failed；有成功有失败 → finished + summary。 */
    const after = store.getJob(jobId);
    const outcome = summarizeJobItems(after && after.items);
    /* 终态字面量写全：任务要么 finished，要么（全部条目硬失败时）failed，
     * 要么（有条目停在断点上时）paused。不用 outcome.status 直接透传，
     * 是为了让"这个任务只会收敛到哪几个状态"在源码里可读可查。
     * paused 不设 finishedAt：它没结束，只是停下来等人点「继续」。 */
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
      summary: (after && after.items || []).map((it) => ({
        accountId: it.accountId,
        status: it.status,
        platformStatus: it.platformStatus || null,
        message: it.message,
      })),
    };
  } catch (e) {
    /* 被终止的任务不写 failed：中止本身必然抛错（AbortError / 浏览器动作被拦），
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
  waitForForm,
  pickVideoCandidates,
  waitUploadStarted,
  readUploadReadyProbe,
  watchUploadRequests,
  dropFileOnPage,
  waitPublishSettled,
  waitForEditor,
  fillEditorField,
  handleDraftDialog,
  matchRiskText,
  isFatalEnvFailure,
  // t9：learned 规则接入的内部函数，仅供回归测试（不参与运行时逻辑）
  _aiAssistTest: {
    aiRuleFor,
    aiPrependedSelectors,
    aiRuleFeedback,
    aiExportSnapshot,
    resetAiAssistCache: () => { aiAssistRef = undefined; aiAssistBroken = false; },
  },
};
