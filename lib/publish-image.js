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
 *   1. 严格串行，一个账号走完再走下一个（并发更容易触发风控）
 *   2. 单账号异常只判自己失败，绝不影响整批
 *   3. 每步 store.updateJobItem 实时落盘，前端能直接显示"卡在哪一步"
 *   4. 无论成败都留一张现场截图，便于事后判断选择器是否失效
 *   5. 不硬等图片处理完成：多图上传/压缩可能几十秒到几分钟，只确认"已提交"
 */
const fs = require('fs');
const path = require('path');
const store = require('./store');
const browser = require('./browser');
const { getPlatform } = require('./platforms');
const { enterPublishPage } = require('./publish-entry');
const { fillDeclaration } = require('./declaration');

const ROOT = path.resolve(__dirname, '..');

const PARSE_MODE = {
  PREVIEW: 'preview',
  FILL: 'fill',
  SUBMIT: 'submit',
};
const MODES = new Set(Object.keys(PARSE_MODE).map((k) => PARSE_MODE[k]));

// 提交后用于判断"到底发成功了没有"的页面文案，命中任一即认为成功
const SUCCESS_TEXTS = ['发布成功', '发表成功', '提交成功', '发布完成', '已发布', '上传成功，正在审核'];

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
  // adaptImageText 把"为什么不能发"写在 warnings 的 error 条目里，blocked 只给一个 true
  const warn = (Array.isArray(warnings) ? warnings : []).find(
    (w) => w && typeof w === 'object' && (w.level === 'error' || w.level === 'fatal')
  );
  if (warn && warn.message) return String(warn.message);
  return '内容未通过该平台图文规则校验';
}

/* ---------------- 页面操作原语 ---------------- */

/** 按候选选择器列表，返回第一个"存在且可见"的 Locator；全不命中返回 null */
async function pickSelector(page, list) {
  const selectors = Array.isArray(list) ? list : [];
  for (const sel of selectors) {
    if (!sel) continue;
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) === 0) continue;
      if (!(await loc.isVisible().catch(() => false))) continue;
      return loc;
    } catch (e) {
      // 非法选择器 / 页面正在跳转，继续试下一个
    }
  }
  return null;
}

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

/** 往标题/正文里写文本：input/textarea 用 fill，contenteditable 用 insertText 一次性插入 */
async function fillField(loc, text) {
  const tag = await loc.evaluate((el) => (el.tagName || '').toLowerCase()).catch(() => '');
  if (tag === 'input' || tag === 'textarea') {
    await loc.fill(text, { timeout: 15000 });
    return 'fill';
  }
  await loc.click({ timeout: 15000 });
  await loc.page().keyboard.insertText(text);
  return 'insertText';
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

/** preview 模式：只探测表单结构，不上传不填写 */
async function probeForm(page, rule) {
  const sel = (rule && rule.selectors) || {};
  const countAll = async (list) => {
    let total = 0;
    for (const s of Array.isArray(list) ? list : []) {
      if (!s) continue;
      total = Math.max(total, await page.locator(s).count().catch(() => 0));
    }
    return total;
  };
  const files = await page.locator('input[type=file]').count().catch(() => 0);
  const imageCount = await countAll(sel.images);
  const titleCount = await countAll(sel.title);
  const descCount = await countAll(sel.desc);
  const submitCount = await countAll(sel.submit);
  return { files, imageCount, titleCount, descCount, submitCount };
}

/**
 * 轮询等待表单挂载完成。图文的编辑器同样是异步渲染的，
 * 固定 sleep 容易截到白屏，把"页面慢"误判成"选择器失效"。
 */
async function waitForForm(page, rule, timeoutMs = 25000) {
  const t0 = Date.now();
  let last = { files: 0, imageCount: 0, titleCount: 0, descCount: 0, submitCount: 0 };
  while (Date.now() - t0 < timeoutMs) {
    last = await probeForm(page, rule);
    const total = last.files + last.imageCount + last.titleCount + last.descCount;
    if (total > 0) break;
    await page.waitForTimeout(1500);
  }
  return { counts: last, total: last.files + last.imageCount + last.titleCount + last.descCount, ms: Date.now() - t0 };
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

async function runItem(job, item, mode) {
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
      const reason = blockedReason(adapted.blocked, adapted.warnings);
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

    /* 6) preview：只探测，不动手 */
    if (mode === PARSE_MODE.PREVIEW) {
      const probe = await probeForm(page, rule);
      const total = probe.files + probe.titleCount + probe.descCount;
      step('探测表单', total > 0,
        '图片框 ' + Math.max(probe.imageCount, probe.files) + ' 个 / 标题框 ' + probe.titleCount +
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

    /* 8) 等图片处理：只等"已开始处理"，不硬等多图压缩完成 */
    if (uploadOk) {
      await page.waitForTimeout(6000);
      step('等待图片处理', true, '已提交图片 6s，平台仍在压缩/转存（多图需要更久，此处不硬等）');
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
          const how = await fillField(field, titleText);
          titleOk = true;
          step('填标题', true, titleText.length + ' 字，写入方式 ' + how);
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
          const how = await fillField(field, bodyText);
          descOk = true;
          step('填正文', true, bodyText.length + ' 字，写入方式 ' + how);
        }
      } catch (e) {
        step('填正文', false, shortText('正文写入失败：' + e.message, 160));
      }
    }

    /* 图片上传与正文全失败 → 这个平台已经没有意义，直接判失败 */
    if (!uploadOk && !descOk) {
      step('校验结果', false, '图片上传与正文填写均失败，放弃该平台');
      finalStatus = 'failed';
      finalMessage = '图片上传与正文填写均失败：' + shortText([uploadDetail, '正文未写入'].filter(Boolean).join(' / '), 120);
      return finalStatus;
    }

    /* 10.5) 必选声明（搜狐号「创作声明 → *必选声明」默认不选，不勾发布会被拦） */
    try {
      const decl = await fillDeclaration(page, platform, {
        option: (content && content.declaration) || undefined,
        timeoutMs: 6000,
      });
      step('填写创作声明', !decl.found ? true : (decl.ok || decl.skipped),
        decl.found ? decl.detail : decl.detail + '（不阻断）');
    } catch (e) {
      step('填写创作声明', false, shortText('创作声明填写异常：' + e.message, 160));
    }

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

    /* 12) submit：点发布并尝试识别成功 */
    const submittedAt = new Date().toISOString();
    const knownExtIds = store.listContents({ accountId: acc.id }).map((c) => String(c.extId));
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
      finalMessage = '图文已填好，但未找到/未点到发布按钮，请人工确认';
      return finalStatus;
    }

    /* 13) 回查：多轮采样，SPA 的成功提示/跳转常常晚于 6s */
    const settled = await require('./publish').waitPublishSettled(page, { beforeUrl, timeoutMs: 32000 });
    let html = '';
    try {
      html = await page.content();
    } catch (e) {}
    const hit = SUCCESS_TEXTS.find((t) => html.indexOf(t) >= 0);
    const urlMoved = settled.urlChanged;
    // 能核验的平台才把"跳转"降级为待确认；不能核验的保持原判定，别让用户无缘无故多点一次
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
    } else if (hit || settled.state === 'success' || settled.state === 'reviewing') {
      const evidence = hit ? '页面提示「' + hit + '」' : '页面确认：' + settled.matched;
      step('确认发布结果', true, evidence);
      finalStatus = 'success';
      finalMessage = '图文发布成功（' + evidence + '）';
    } else if (urlMoved && !verifiable) {
      step('确认发布结果', true, '提交后跳转到 ' + shortText(settled.url, 120));
      finalStatus = 'success';
      finalMessage = '图文发布成功（页面已跳转）';
    } else if (urlMoved) {
      // 提交后离开了编辑页 → 基本可以认为收下了；但最终仍以作品列表为准
      step('确认发布结果', true, '提交后跳转到 ' + shortText(settled.url, 120) + '，转入后台自动核验');
      finalStatus = 'need_confirm';
      finalMessage = '已点击发布并跳转，等待后台核验作品列表';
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
    } else {
      step('确认发布结果', false, '未捕获到成功提示，URL 未变化');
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
      // 复用了已有会话时 shouldClose 为 false，但本次为预览新开的页仍要关，
      // 否则每跑一次预览就多留一张死页。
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
      store.addLog(acc.id, 'publish-image',
        '[图文/' + mode + '] ' + (finalMessage || finalStatus) + (item.platformName ? ' · ' + item.platformName : ''),
        level);
    }
  }
}

/* ---------------- 任务执行 ---------------- */

/**
 * 执行一个图文分发任务（串行处理所有 pending 条目）。
 *
 * 只处理 status === 'pending' 的条目：重试只需把目标条目重置为 pending，
 * 已 success 的条目不会被二次发布（重复发布比失败更麻烦）。
 */
async function runImageJob(jobId) {
  const job = store.getJob(jobId);
  if (!job) throw new Error('任务不存在：' + jobId);
  if (running.has(jobId)) return { ok: false, jobId, reason: '该任务正在执行中' };

  running.add(jobId);
  try {
    const mode = MODES.has(job.mode) ? job.mode : PARSE_MODE.FILL;
    store.updateJob(jobId, { status: 'running', finishedAt: null, error: null });

    const queue = (job.items || []).filter((it) => it.status === 'pending');
    if (job.nativeSyncEnabled && mode !== PARSE_MODE.PREVIEW) {
      await require('./platform-sync').runItems(job, mode, queue, item => runItem(job, item, mode));
    } else for (const item of queue) {
      // 串行：一个账号走完再走下一个
      await runItem(job, item, mode);
    }

    store.updateJob(jobId, { status: 'finished', finishedAt: new Date().toISOString() });
    const after = store.getJob(jobId);
    return {
      ok: true,
      jobId,
      mode,
      processed: queue.length,
      summary: (after.items || []).map((it) => ({ accountId: it.accountId, status: it.status, message: it.message })),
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
  }
}

module.exports = { runImageJob, PARSE_MODE };
