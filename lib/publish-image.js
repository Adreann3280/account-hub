'use strict';
/**
 * 图文一键分发执行引擎
 *
 * 与 lib/publish.js（视频分发）刻意同构：同样的三种模式、同样的步骤留痕、同样的截图兜底、
 * 同样的"单账号异常不中断整批"。区别只在载体：
 *   - 内容取 job.content.images（数组，每项 {name, sizeMB, path}），一次 setInputFiles 传多张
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
 *      这个文件，顶层多挂一个依赖会让那套 fixture 直接抛 "Unexpected dependency: ./rpa"。 */
let rpaLib = null;
const getRpaLib = () => {
  if (!rpaLib) rpaLib = require('./rpa');
  return rpaLib;
};
/* 分步断点模块（lib/publish-stages.js）：同样延迟 require，理由同上 ——
 * vm + 白名单 require 的 fixture 顶层多挂一个依赖就会抛 "Unexpected dependency"。 */
let stagesLib = null;
const getStages = () => {
  if (!stagesLib) stagesLib = require('./publish-stages');
  return stagesLib;
};
const { getPlatform } = require('./platforms');
const { enterPublishPage } = require('./publish-entry');
const { fillDeclaration } = require('./declaration');
const {
  shortText, parseTopics, formatTopics, blockedReason, pickSelector, snapshot, shotPath,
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

// 正在执行的 jobId：防止前端连点"重试"把同一个任务跑成两份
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
 * 适配模块缺失/抛错时降级为"直接用原始文案 + 原始图片列表"，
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
/* pickSelector 在 lib/publish-common.js：原来这里只取 .first()，会抓到隐藏的备用框；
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
 *   - opts.rpa.enabled 为真：**不论 input/textarea 还是 contenteditable 都走 humanType**（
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
        console.warn('[publish-image] 拟人输入降级为 bulk-insert（整段 insertText，无逐字符 keydown）：' +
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

/* snapshot / shotPath 在 lib/publish-common.js（路径规则 data/uploads/<jobId>/<accountId>.png 不变） */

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
 * 传 rule.selectors 进去，images 候选存在时返回里会多一个 imageCount。 */
const probeSelectorsOf = (rule) => (rule && rule.selectors) || {};

/**
 * 轮询等待表单挂载完成。图文的编辑器同样是异步渲染的，
 * 固定 sleep 容易截到白屏，把"页面慢"误判成"选择器失效"。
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

/* ---------------- 单账号执行 ---------------- */

async function runItem(job, item, mode, opts = {}) {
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
    /* 排队期间可能已经被「另一个平台道的页面同步发现」覆盖成同步目标：
     * 这条内容会由源账号同步过去，这里再直接发一次就是重复投稿。 */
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
    /* 分步断点上下文：账号/平台已定，后面每个阶段边界都用它记一行 */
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
        '平台「' + (item.platformName || item.platform || (platform && platform.name) || '未知') + '」未配置图文发布页');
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
      if (r.extId) store.updateJobItem(job.id, item.accountId, { extId: r.extId });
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
      '图片 ' + imgInfo.count + ' 张（上限 ' + imgInfo.maxCount + '） / 标题 ' + String(adapted.title || '').length +
      ' 字 / 正文 ' + String(adapted.desc || '').length + ' 字' +
      (adapted.titleTruncated ? ' / 标题已截断' : '') +
      (adapted.descTruncated ? ' / 正文已截断' : '') +
      (warnList.length ? ' / 提示 ' + warnList.length + ' 条' : ''));

    /* 3) 预览可后台运行；填写与提交使用可见窗口供人工继续操作。
     * entryWarmup 的平台（搜狐号）先落首页：SPA 冷启动直接打开发布页会被路由守卫打回首页。 */
    const headless = mode === PARSE_MODE.PREVIEW;
    const entryUrl = platform.entryWarmup ? platform.homeUrl || rule.url : rule.url;
    // 上一轮留给人工确认的那张页先回收，再开新页：句柄数量因此有上限（每账号 1 张）
    if (!headless) await retained.release(acc.id);
    const r = await browser.open(acc, { headless, newPage: true, url: entryUrl });
    opened = r;
    page = r.page;
    if (!headless && page) retained.retain(acc.id, page);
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
        ' · 页面标题「' + shortText(title, 30) + '」'
    );
    /* 阶段边界 1/7：进入发布页（图文链没有"页面类型"守卫，表单就绪即视为进入了编辑器） */
    await stages.pass(ctx, 'entry', { ok: true, detail:
      waited.total > 0 ? '图文表单已就绪，标题框与正文框可定位' : '表单未在预期时间内出现' });

    /* 6) preview：只探测，不动手 */
    if (mode === PARSE_MODE.PREVIEW) {
      const probe = await probeForm(page, probeSelectorsOf(rule));
      const total = probe.files + probe.titleCount + probe.descCount;
      step('探测表单', total > 0,
        '图片框 ' + Math.max(probe.imageCount || 0, probe.files) + ' 个 / 标题框 ' + probe.titleCount +
        ' 个 / 正文框 ' + probe.descCount + ' 个 / 发布按钮 ' + probe.submitCount + ' 个');
      finalStatus = 'need_confirm';
      finalMessage = total > 0
        ? '仅预览：图文发布页可访问且定位到表单，未上传图片、未提交'
        : '仅预览：页面可访问但未定位到表单（选择器可能已失效，需人工确认；截图已保存）';
      return finalStatus;
    }

    /* 7) 上传图片 —— 一次传多张，这是图文链路的核心 */
    const sel = rule.selectors || {};
    const files = usableImages(content);
    let uploadOk = false;
    let uploadDetail = '';
    if (!files.exists.length) {
      step('上传图片', false, files.missing.length
        ? '图片文件均不存在或已被清理：' + shortText(files.missing.join('、'), 120)
        : '任务里没有图片文件，无法分发图文内容');
    } else {
      try {
        const found = await pickImageInputs(page, sel.images);
        if (!found) {
          step('上传图片', false, '未找到图片文件输入框');
        } else {
          // 优先用第一个支持多选的框；都不支持 multiple 时退化为只传第一张，剩余图片提示人工补齐
          const first = found.locators[0];
          const multiple = await first.evaluate((el) => !!el.multiple).catch(() => false);
          const batch = multiple ? files.exists : files.exists.slice(0, 1);
          await first.setInputFiles(batch, { timeout: 120000 });
          uploadOk = true;
          uploadDetail = '已提交 ' + batch.length + ' 张（共 ' + files.exists.length + ' 张）via ' + found.selector +
            (found.heuristic ? '，平台选择器未命中，已用启发式兜底' : '') +
            (!multiple && files.exists.length > 1 ? '；该输入框不支持多选，剩余 ' + (files.exists.length - 1) + ' 张需人工补齐' : '');
          step('上传图片', true, uploadDetail);
        }
      } catch (e) {
        step('上传图片', false, shortText('提交图片失败：' + e.message, 160));
      }
    }

    /* 阶段边界 2/7：上传素材（只在真的提交成功后记；传不上去后面直接判失败） */
    if (uploadOk) await stages.pass(ctx, 'upload', { ok: true, detail: uploadDetail });

    /* 8) 等图片处理：只等"已开始处理"，不硬等多图压缩完成 */
    if (uploadOk) {
      await page.waitForTimeout(6000);
      step('等待图片处理', true, '已提交图片 6s，平台仍在压缩/转存（多图需要更久，此处不硬等）');
      /* 阶段边界 3/7：等待平台处理（这里明确不硬等，只记"已经等过一轮"） */
      await stages.pass(ctx, 'processing', { ok: true, detail: '已提交图片并等待 6s，平台仍在压缩/转存' });
    }

    /* 9) 标题 */
    const titleText = String(adapted.title || '').trim();
    let titleOk = false;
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

    /* 10) 正文 */
    const bodyText = composeBody(adapted, rule);
    let descOk = false;
    if (!bodyText) {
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
    /* 阶段边界 4/7：填写文案（标题 + 正文 + 话题）。
     * titleAsText 的平台没有独立标题框，但这一段确实走过了 —— 固定 ok:true + 说明。 */
    await stages.pass(ctx, 'describe', { ok: true, detail: '标题 ' + (titleOk ? titleText.length + ' 字' : '未填入')
      + ' / 正文 ' + (descOk ? bodyText.length + ' 字' : '未填入') });

    /* 图片上传与正文全失败 → 这个平台已经没有意义，直接判失败 */
    if (!uploadOk && !descOk) {
      step('校验结果', false, '图片上传与正文填写均失败，放弃该平台');
      finalStatus = 'failed';
      finalMessage = '图片上传与正文填写均失败：' + shortText([uploadDetail, '正文未写入'].filter(Boolean).join(' / '), 120);
      return finalStatus;
    }

    /* 图片传上去了、正文没写进去 → 发出去就是一组没有文案的图，撤回代价远高于停在这里。
     * 拟人输入把正文变成几分钟的连续动作，编辑区中途重挂就会漏段，必须单独拦一道。 */
    if (uploadOk && !descOk && bodyText) {
      step('校验结果', false, '正文未写入，已阻止发布（避免发出无文案作品）');
      finalStatus = 'need_confirm';
      finalMessage = '图片已上传，但正文没写进去，已阻止自动发布；浏览器窗口已保留，'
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
      step('复查平台同步', sync.ok, sync.ok ? '已核对本次发布页同步设置' : sync.reason);
      if (!sync.ok) { finalStatus = 'need_confirm'; finalMessage = sync.reason; return finalStatus; }
    }
    if (mode === PARSE_MODE.FILL) {
      step('等待人工确认', true, '已上传图片并填好标题正文，未点击发布（fill 模式不提交）');
      finalStatus = 'need_confirm';
      finalMessage = '已上传图片并填好内容，待人工确认发布';
      return finalStatus;
    }

    /* 11.4) 风控闸门：页面出现验证码 / 滑块 / 限流提示就绝不点发布 */
    const riskHit = await require('./page-risk').detectPageRisk(page);
    if (riskHit && mode === PARSE_MODE.SUBMIT) {
      const tripped = require('./platform-risk').trip(platform.id, { reason: '图文发布页出现「' + riskHit + '」', source: 'publish-image' });
      const msg = '平台要求验证（' + riskHit + '），已中止本次任务并冷却「' + platform.name + '」至 ' + (tripped ? tripped.retryAt : '稍后');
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
    /* 点发布前抓一次基线：图文页上「请上传」「必填」这类静态提示本来就写着，
     * 提交后 2.5s 采样时表单还在，会被 REJECTED_RE 当成"发布被拒"。 */
    const baselineText = await readBodyText(page);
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
      finalMessage = '图文已填好，但未找到/未点到发布按钮，请人工确认';
      return finalStatus;
    }

    /* 13) 回查：多轮采样，SPA 的成功提示/跳转常常晚于 6s。
     * 判终态只认 waitPublishSettled 的 innerText + 统一词表结论：
     * 原来这里还有一段 `page.content()` + SUCCESS_TEXTS.indexOf 的兜底，
     * 而整页 HTML 源码里本来就含导航栏/历史作品列表的「已发布」，
     * 等于无条件判成功（既冗余又会导致误判）。已删除。 */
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
      finalMessage = '图文发布成功（' + evidence + '）';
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
     * 已经点过发布且拿到明确结论时不停（停在这里没有意义，继续一次就是重复投稿）；
     * 只有页面没给出可判定文案（need_confirm）时才真的停 —— 那正是要人进后台看一眼的时刻。 */
    await stages.pass(ctx, 'verify', {
      ok: finalStatus !== 'failed',
      force: finalStatus === 'success',
      detail: (settled.state ? '识别为：' + settled.state + ' · ' : '') + (finalMessage || finalStatus),
    });
    return finalStatus;
  } catch (e) {
    /* 断点不是失败：先识别 StagePause，落成 paused（可继续）并保留页面，绝不写 error。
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
    // 单账号异常：只判自己失败，绝不中断整批
    step('执行异常', false, shortText(e && e.message ? e.message : String(e), 200));
    finalStatus = 'failed';
    finalMessage = shortText(e && e.message ? e.message : String(e), 200);
    return finalStatus;
  } finally {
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
    store.updateJob(jobId, { status: 'running', finishedAt: null, error: null });

    const queue = (job.items || []).filter((it) => it.status === 'pending');
    if (job.nativeSyncEnabled && mode !== PARSE_MODE.PREVIEW) {
      await require('./platform-sync').runItems(job, mode, queue, item => runItem(job, item, mode, { breakAt }));
    } else for (const item of queue) {
      // 串行：一个账号走完再走下一个
      await runItem(job, item, mode, { breakAt });
    }

    /* 按条目结果收敛任务终态（全失败 → failed；有成功有失败 → finished + summary；
     * 有条目停在断点上 → paused） */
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
      summary: (after && after.items || []).map((it) => ({ accountId: it.accountId, status: it.status, message: it.message })),
    };
  } catch (e) {
    const wrote = store.updateJob(jobId, {
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error: shortText(e && e.message ? e.message : String(e), 500),
    });
    if (!wrote) console.error('[publish] 任务已不存在，状态未写入', jobId, 'failed');
    throw e;
  } finally {
    running.delete(jobId);
  }
}

module.exports = { runImageJob, PARSE_MODE };
