'use strict';
/**
 * 文章（长文及正文配图）分发引擎
 *
 * 与 lib/publish.js（视频）、lib/publish-image.js（图文）同构：
 * 不同平台并行、同平台逐个 → 检查登录 → 等编辑器就绪 → 填标题/正文 →（可选）提交 → 截图。
 * 派发节律见 lib/platform-sync.js（默认 3 条平台道并发，AH_PUBLISH_PARALLEL=false 退回串行）。
 * 正文写进富文本编辑器后，所选图片按顺序经平台正文上传入口插入。
 */

const store = require('./store');
const browser = require('./browser');
const { getPlatform } = require('./platforms');
const { adaptArticle } = require('./adapt');
const { enterPublishPage } = require('./publish-entry');
const { fillDeclaration } = require('./declaration');
const { findArticleBody, insertArticleImages, verifyArticleImages, prepareArticleBlocks, fillArticleBlocks } = require('./article-images');
const {
  shortText, pickSelector, clickElement, shotPath, probeForm, createRetainedPages, closePageQuietly,
  readBodyText, freshMatch, summarizeJobItems, updateItemOrWarn, itemStillDispatchable,
} = require('./publish-common');

/* 新语义模块与租约：延迟 require，原因与 publish.js 相同 ——
 * scripts/test-distribute-continuation.js 用 vm + 依赖白名单装载本文件，
 * 顶层多挂一个依赖会让那套夹具直接抛 "Unexpected dependency"。
 * 访问器在模块不可用时返回 null，此时整条链退回改造前的旧行为（不抛错）。 */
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
let accountLeaseLib;
const getAccountLease = () => {
  if (accountLeaseLib === undefined) {
    try { accountLeaseLib = require('./account-lease'); } catch (e) { accountLeaseLib = null; }
  }
  return accountLeaseLib;
};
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

/* 旧 status → 新执行状态：出口一处折算，避免每个 return 分支各写一套 */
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

/** 本次任务生效的 goal；旧任务返回空串（不套用新语义） */
function goalOfJob(job) {
  const js = getJobStatus();
  return js && js.isGoalJob(job) ? js.normalizeGoal(job.goal, job.mode) : '';
}

/** 正文规范化：只抹掉空白差异，内容必须逐字一致（不允许"字数差不多"当作通过） */
function normalizeBodyText(value) {
  return String(value == null ? '' : value).replace(/\s+/g, '');
}

/** 只读回读正文（含图片编辑器的 innerText），读不到返回空串 */
async function readArticleBodyText(bodyLoc) {
  if (!bodyLoc) return '';
  try {
    return (await require('./article-images').readArticleContent(bodyLoc)).text;
  } catch (e) {
    return '';
  }
}

const PARSE_MODE = { PREVIEW: 'preview', FILL: 'fill', SUBMIT: 'submit' };
const running = new Set();

/* ---------------- 保留页回收 ---------------- */
/* 保留页登记表在 lib/publish-common.js（三条发布链共用一份实现） */
const retained = createRetainedPages();

/* shortText 在 lib/publish-common.js：默认长度统一为 200（这里原来是 160） */

function articleRuleOf(platform) {
  const a = platform && platform.publish && platform.publish.article;
  return a || null;
}

function safeAdapt(content, platform) {
  try {
    return adaptArticle(content, platform, {});
  } catch (e) {
    return {
      title: content.title || '',
      desc: content.desc || '',
      topics: content.topics || [],
      warnings: [{ level: 'warn', message: '适配模块异常，已直接使用原始内容：' + e.message }],
      blocked: false,
      charCount: { title: String(content.title || '').length, desc: String(content.desc || '').length },
      limits: {},
    };
  }
}

function blockedReason(adapted) {
  const errs = (adapted.warnings || []).filter((w) => w.level === 'error');
  if (!errs.length) return '';
  return errs.map((w) => w.message).join('；');
}

/* shotPath 在 lib/publish-common.js：统一返回 { abs, rel }（这里原来返回字符串），
 * 落盘路径规则不变：data/uploads/<jobId>/<accountId>.png */

/* blockedReason 有意保留本文件版本（与另外两链语义不同）：这里返回"所有 error 警告"拼接，
 * 没有 error 时返回空串由调用方决定是否算被拦；公共版是"取第一条 + 兜底文案"。 */

/* pickSelector 在 lib/publish-common.js。
 * 原来这里是 `.first()` + `isVisible().catch(() => true)` —— evaluate 抛错时把隐藏元素
 * 判成可见（假阳性），且只看第一个候选节点。统一后遍历 nth(i) 且必须真可见；
 * 个别平台若把编辑器容器藏在 display:none 里，调用处显式传 { visible: false }（见标题/发布按钮处）。
 */

/** 正文写入：contenteditable 用 insertText（一次插入，不逐字），input/textarea 用 fill */
async function fillField(loc, text) {
  const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'div');
  const editable = await loc.evaluate((el) => el.isContentEditable).catch(() => false);
  if (tag === 'input' || tag === 'textarea') {
    await loc.fill(text);
    return { ok: true, how: 'fill' };
  }
  if (editable) {
    await loc.fill(text);
    return { ok: true, how: 'fill(contenteditable)' };
  }
  return { ok: false, how: 'unsupported' };
}

/**
 * 文章链的探测结果口径与其他两链不同（title/body/submit，正文区靠 findArticleBody 判活），
 * 所以这里只把"数元素"交给公共 probeForm，body 仍在本文件补，step 文案一字不动。
 */
async function probeArticleForm(page, rule) {
  const sel = (rule && rule.selectors) || {};
  const counts = await probeForm(page, sel);
  return {
    title: counts.titleCount,
    body: (await findArticleBody(page, sel.body)) ? 1 : 0,
    submit: counts.submitCount,
  };
}

/** 编辑器是 SPA，轮询等它挂载，而不是死等固定秒数 */
async function waitForForm(page, rule, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const f = await probeArticleForm(page, rule);
    if (f.title > 0 || f.body > 0) return { ready: true, waited: Math.round((Date.now() - start) / 1000), form: f };
    await page.waitForTimeout(1200);
  }
  return { ready: false, waited: Math.round((Date.now() - start) / 1000), form: await probeArticleForm(page, rule) };
}

async function runItem(job, item, mode, opts = {}) {
  let control;
  try { control = require('./task-control'); } catch (_) { /* isolated legacy fixtures */ }
  if (control) return control.run(job.id, item.accountId, () => runItemBody(job, item, mode, opts));
  return runItemBody(job, item, mode, opts);
}
async function runItemBody(job, item, mode, opts = {}) {
  const acc = store.getAccount(item.accountId);
  const steps = [];
  /* 浏览器打开后拿到的账号租约。声明在这里（而不是就用 opened.lease）是因为
   * step() 在浏览器还没打开时就会被调用，直接引用后声明的 opened 会踩 TDZ。 */
  let activeLease = null;
  const step = (name, ok, detail) => {
    steps.push({ name, ok: !!ok, detail: detail || '' });
    store.updateJobItem(job.id, item.accountId, { steps });
    /* 顺手续租：Word 导入 + 多图上传 + 等保存经常超过租约的默认 TTL，
     * 到期后账号环境会被别的流程拿走，两个流程同时开同一个 profile 的新页面。 */
    if (activeLease) {
      try { const lm = getAccountLease(); if (lm) lm.renew(activeLease); } catch (e) { /* TTL 兜底 */ }
    }
  };

  /* ---- 新语义（goal / 执行状态 / 平台状态 / 自校验）的本次执行状态 ---- */
  const js = getJobStatus();
  const validLib = getJobValidation();
  const cpLib = getJobCheckpoint();
  const goal = goalOfJob(job);
  const goalJob = !!goal;
  // executionMode is passed through by runArticleJob.
  const execMode = ['virtual-display', 'headless', 'headed'].includes(opts.executionMode)
    ? (opts.executionMode === 'headless' ? 'virtual-display' : opts.executionMode)
    : executionModeOf(job);
  const background = execMode === 'virtual-display';
  // Background publishing requires an exclusive virtual-display session.
  /* 本次要写进条目的平台事实（空串 = 本次不写） */
  let platformOut = '';
  let report = null;
  /* 阶段：文章链没有分步断点（不接 publish-stages），这里只如实记录当前走到哪 */
  const setStage = (name) => {
    if (!name) return;
    store.updateJobItem(job.id, item.accountId, { stage: String(name) });
  };

  if (!acc) {
    store.updateJobItem(job.id, item.accountId, {
      status: 'skipped',
      message: '账号已删除',
      steps: [{ name: '检查账号', ok: false, detail: '账号不存在' }],
    });
    return;
  }
  const platform = getPlatform(acc.platform);
  setStage('precheck');
  /* 跨链风控冷却：同平台刚撞出验证 / 限流时，文章链也一条都不发 */
  if (platform && require('./platform-risk').blocked(platform.id).blocked) {
    const msg = require('./platform-risk').describe(platform.id);
    step('风控冷却检查', false, msg);
    store.updateJobItem(job.id, item.accountId, {
      status: 'need_confirm', message: msg, steps,
      riskLimited: true, retryAt: require('./platform-risk').blocked(platform.id).retryAt,
    });
    return;
  }
  const rule = platform && articleRuleOf(platform);
  if (!rule) {
    step('读取平台规则', false, (platform ? platform.name : acc.platform) + ' 未配置文章发布');
    store.updateJobItem(job.id, item.accountId, { status: 'skipped', message: '该平台暂不支持纯文章分发', steps });
    return;
  }
  /* 星车场这类「后台开放接口」平台：不启浏览器，也不建浏览器向的自校验报告，
   * 直接复用 publish-xccqc 的同一条 HTTP 通道；步骤、状态与回执口径和视频链一致。 */
  if (platform.engine === 'xccqc-api') {
    let r;
    try {
      r = await require('./publish-xccqc').runItem(job, item, mode, platform, step);
    } catch (e) {
      const detail = shortText((e && e.message) || String(e), 200);
      step('执行异常', false, detail);
      store.updateJobItem(job.id, item.accountId, { status: 'failed', message: detail, steps });
      return;
    }
    if (r && r.skippedByLock) return;
    const status = (r && r.status) || 'failed';
    const patch = { status, message: (r && r.message) || '', steps };
    if (EXECUTION_OF_LEGACY_STATUS[status]) patch.executionStatus = EXECUTION_OF_LEGACY_STATUS[status];
    if (goalJob) patch.goal = goal;
    store.updateJobItem(job.id, item.accountId, patch);
    if (r && r.extId) {
      store.updateJobItem(job.id, item.accountId, {
        extId: r.extId, publishedExtId: String(r.extId), platformStatus: 'submitted',
      });
      try {
        require('./publish-receipt').track(job, item, {
          submittedAt: new Date().toISOString(),
          expectedTexts: [(job.content && job.content.title) || ''],
        });
      } catch (e) { /* 回执登记失败不影响发布结论 */ }
    }
    return;
  }
  step('读取平台规则', true, `${platform.name} · 标题≤${rule.titleMax} 字 / 正文≤${rule.descMax} 字 · 选择器未实测（建议先跑 preview）`);
  /* 自校验报告：一条目一份，逐项 append，出口（finally）统一落库。
   * 不重写平台逻辑，只在已有判定点旁边记"期望是什么、实际读到什么、凭什么"。 */
  if (validLib) {
    report = validLib.createReport({
      jobId: job.id,
      accountId: item.accountId,
      platform: platform.id,
      contentType: 'article',
      goal: goal || job.mode || '',
    });
    /* 草稿持久化：19 个平台都没有"保存草稿并重开可读回"的入口，只许写 unverified。
     * 写成 pass 就是一遍"我们保存过草稿"的谎话。 */
    report.unverified('save', {
      label: '保存草稿（重开可读回）', required: false, source: 'capability',
      expected: '平台把文章保存为可重开的草稿', actual: '未持久化',
      detail: '当前平台都没有文章草稿保存入口，只能停在「已填好未提交」',
    });
  }

  const adapted = safeAdapt(job.content || {}, platform);
  step('内容适配', true, `标题 ${adapted.charCount ? adapted.charCount.title : 0} 字 / 正文 ${adapted.charCount ? adapted.charCount.desc : 0} 字`);
  if (adapted.blocked) {
    const why = blockedReason(adapted);
    step('内容校验', false, why);
    store.updateJobItem(job.id, item.accountId, { status: 'failed', message: why || '内容不符合平台要求', steps });
    store.addLog(acc.id, 'publish-article', `[${mode}] 内容被拦下 · ${platform.name}：${shortText(why)}`, 'error');
    return;
  }

  const images = Array.isArray(job.content && job.content.images) ? job.content.images : [];
  const blocks = job.content && job.content.articleBlocks;
  const layoutPlan = blocks == null ? null : prepareArticleBlocks(blocks, images, job.content.desc, adapted.desc);
  if (layoutPlan && !layoutPlan.ok) {
    step('检查图文顺序', false, layoutPlan.detail);
    store.updateJobItem(job.id, item.accountId, { status: 'failed', message: layoutPlan.detail, steps });
    return;
  }

  let opened = null;
  let page = null;
  let receiptWatch = null;
  try {
    // entryWarmup 的平台（搜狐号）先落首页：SPA 冷启动直接打开发布页会被路由守卫打回首页
    const entryUrl = platform.entryWarmup ? platform.homeUrl || rule.url : rule.url;
    // 上一轮留给人工确认的那张页先回收，再开新页：句柄数量因此有上限（每账号 1 张）
    if (!background) await retained.release(acc.id);
    const owner = String(job.id) + ':' + String(item.accountId);
    setStage('session');
    if (background) {
      // Use the account lease and verify virtual-display placement.
      try {
        opened = await browser.openStrict(acc, {
          background: true, owner, newPage: true, url: entryUrl, waitMs: 90000, reason: '后台文章发布任务',
        });
      } catch (e) {
        const code = e && e.code;
        const blocked = code === 'HEADED_SESSION_ACTIVE'
          ? '账号窗口正在使用，已排队等待；不会抢占正在编辑的窗口（' + shortText(e.message, 80) + '）'
          : code === 'VIRTUAL_DISPLAY_UNAVAILABLE'
            ? 'Virtual Display Driver 扩展屏幕不可用，请检查驱动及 Windows 显示设置'
            : code === 'VIRTUAL_DISPLAY_PLACEMENT_FAILED'
              ? '浏览器窗口未能定位到虚拟显示器，请检查显示器布局后重试'
              : '';
        if (!blocked) throw e;
        step('打开浏览器', false, blocked);
        const cp = cpLib ? { checkpoint: cpLib.mergeCheckpoint(item, { nextRunAt: new Date(Date.now() + 60000).toISOString() }) } : {};
        store.updateJobItem(job.id, item.accountId, Object.assign({
          status: 'need_confirm', message: blocked, steps,
        }, cp));
        store.addLog(acc.id, 'publish-article', `[${mode}] 虚拟屏幕通道不可用 · ${platform.name}：${shortText(blocked, 120)}`, 'warn');
        return;
      }
      if (opened.actualMode !== 'headed' || opened.windowPlacement?.kind !== 'virtual') {
        const msg = '浏览器实际运行模式是「' + (opened.actualMode || '未知') + '」，虚拟显示器窗口定位校验未通过，任务已停止';
        step('打开浏览器', false, msg);
        store.updateJobItem(job.id, item.accountId, {
          status: 'need_confirm', message: msg, steps, actualMode: opened.actualMode || 'headed', windowPlacement: opened.windowPlacement,
        });
        return;
      }
    } else {
      opened = await browser.open(acc, { background, newPage: true, url: entryUrl });
    }
    page = opened.page;
    // openStrict 把租约一起返回，后续每一步靠它续期（见 step 里的 renew）
    if (opened.lease) activeLease = opened.lease;
    store.updateJobItem(job.id, item.accountId, {
      actualMode: opened.actualMode || 'headed', windowPlacement: opened.windowPlacement,
    });
    if (!background && page) retained.retain(acc.id, page);
    step('打开浏览器', true,
      `${background ? '虚拟屏幕有头' : '主屏有头'}窗口 → ${entryUrl} · 实际模式 ${opened.actualMode || 'headed'}`);

    const login = await browser.checkLogin(acc);
    if (login.state !== 'logged_in') {
      step('检查登录态', false, login.reason || '未登录');
      if (report) {
        report.fail('session', {
          label: '登录身份核对', required: true, source: login.source || 'cookie',
          expected: '已登录且能确认是哪个账号', actual: login.state,
          evidence: login.reason, detail: '未登录或登录已失效',
        });
      }
      store.updateJobItem(job.id, item.accountId, { status: 'failed', message: '未登录，请先在账号里完成登录', steps });
      store.addLog(acc.id, 'publish-article', `[${mode}] 未登录 · ${platform.name}`, 'error');
      return;
    }
    step('检查登录态', true, login.reason || '已登录');
    if (report) {
      report.pass('session', {
        label: '登录身份核对', required: true, source: login.source || 'cookie',
        expected: '已登录且能确认是哪个账号',
        actual: (login.profile && (login.profile.name || login.profile.id)
          ? [login.profile.name, login.profile.id ? 'ID ' + login.profile.id : ''].filter(Boolean).join(' · ')
          : '已登录（平台未返回昵称/ID）') + ' · 运行模式 ' + (opened.actualMode || ''),
        evidence: login.reason,
      });
    }

    // 进入发布页：验证路由真的停在发布页上（搜狐号会被重定向回「我的内容」）
    setStage('entry');
    const route = await enterPublishPage(page, platform, rule.url);
    step('进入发布页', route.ok,
      route.ok ? `${route.via} · ${shortText(page.url(), 90)}` : `发布页未打开，当前停在 ${shortText(page.url(), 90)}`);
    if (!route.ok) {
      store.updateJobItem(job.id, item.accountId, {
        status: 'failed',
        message: '未能进入发布内容界面（页面停在 ' + shortText(page.url(), 90) + '）',
        steps,
      });
      return;
    }

    try {
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
    } catch (e) {}
    try {
      await page.waitForLoadState('networkidle', { timeout: 12000 });
    } catch (e) {}

    const ready = await waitForForm(page, rule);
    const title0 = await page.title().catch(() => '');
    if (!ready.ready) {
      step('等待编辑器', false, `等待 ${ready.waited}s 仍未定位到编辑器（页面标题「${shortText(title0, 30)}」）`);
      store.updateJobItem(job.id, item.accountId, {
        status: 'failed',
        message: '未找到文章编辑器，可能是选择器失效或登录态异常',
        steps,
      });
      return;
    }
    step('等待编辑器', true, `编辑器已就绪（等待 ${ready.waited}s）· 页面标题「${shortText(title0, 30)}」`);

    const form = ready.form;
    if (mode === PARSE_MODE.PREVIEW) {
      step('探测表单', true, `标题框 ${form.title} 个 / 正文框 ${form.body} 个 / 发布按钮 ${form.submit} 个`);
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm',
        message: '仅预览：已确认文章编辑器可访问并定位到表单，未填写未提交',
        steps,
      });
      return;
    }

    // These five article editors use their document import entry. Import the
    // complete current article before its cover; do not retry a failed Word
    // import by partially writing text/pictures through a different uploader.
    const nativeWord = require('./article-word-upload').usesWordImport(platform.id);
    let bodyLoc = null, orderedUpload = null, bodyOk = false;
    if (nativeWord) {
      if (report) report.pending('body.import', { label: '原稿与平台图文比对', required: true, source: 'editor',
        expected: '正文、配图及段落位置与原稿一致', actual: '等待平台解析' });
      orderedUpload = await require('./article-word-upload').importWordArticle(page, platform.id, rule, job.content || {}, adapted);
      step('导入原稿图文', orderedUpload.ok, orderedUpload.detail);
      store.updateJobItem(job.id, item.accountId, { articleComparison: orderedUpload.evidence || null,
        articleImport: { method: orderedUpload.method || 'word', ok: orderedUpload.ok, attempted: orderedUpload.attempted, code: orderedUpload.code || null },
        articleImages: { requested: images.length, inserted: orderedUpload.inserted || 0, ok: orderedUpload.ok } });
      if (!orderedUpload.ok) {
        if (report) report.unverified('body.import', { label: '原稿与平台图文比对', required: true, source: 'editor',
          expected: '正文、配图及段落位置与原稿一致', actual: orderedUpload.detail });
        store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: orderedUpload.detail, steps });
        return;
      }
      bodyLoc = orderedUpload.body; bodyOk = true;
      if (report) report.pass('body.import', { label: '原稿与平台图文比对', required: true, source: 'editor',
        expected: '正文、配图及段落位置与原稿一致', actual: orderedUpload.detail });
    }

    /* 标题：Word 导入可能覆盖标题，所以在导入完成后写入并回读。 */
    setStage('describe');
    const titleSelectors = (rule.selectors.title || []).concat([
      'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]', '[contenteditable="true"][data-placeholder*="标题"]',
    ]);
    const titleLoc = (await pickSelector(page, titleSelectors)) ||
      (!nativeWord && await pickSelector(page, titleSelectors, { visible: false }));
    let titleOk = false;
    if (!titleLoc) {
      step('填写标题', false, '未找到标题输入框');
      if (report) {
        report.fail('title', {
          label: '标题回读一致', required: true, source: 'editor',
          expected: adapted.title, actual: '未找到标题输入框',
        });
      }
    } else {
      try {
        await titleLoc.fill(adapted.title);
        titleOk = await titleLoc.evaluate((el, text) => String(el.value === undefined ? el.textContent : el.value).trim() === text.trim(), adapted.title);
        step('填写标题', titleOk, titleOk ? `${adapted.title.length} 字，回读一致` : '标题回读与原稿不一致');
        if (report) {
          /* 标题要回读：平台会在失焦/保存时把标题截断或改写，写进去不等于留在那里 */
          const actualTitle = await titleLoc
            .evaluate((el) => String(el.value === undefined ? el.textContent : el.value))
            .catch(() => '');
          const opts = {
            label: '标题回读一致', required: true, source: 'editor',
            expected: adapted.title, actual: actualTitle,
          };
          if (titleOk) report.pass('title', opts);
          else report.fail('title', Object.assign(opts, { evidence: '回读与目标标题不一致' }));
        }
      } catch (e) {
        step('填写标题', false, e.message.slice(0, 80));
        if (report) {
          report.fail('title', {
            label: '标题回读一致', required: true, source: 'editor',
            expected: adapted.title, actual: '写入异常', evidence: String(e.message || e).slice(0, 120),
          });
        }
      }
    }

    /* 正文 */
    if (!nativeWord) bodyLoc = await findArticleBody(page, rule.selectors.body);
    if (!bodyLoc) {
      step('填写正文', false, '未找到正文编辑器');
    } else if (!nativeWord) {
      try {
        const r = layoutPlan ? await fillArticleBlocks(page, bodyLoc, layoutPlan, images) : await fillField(bodyLoc, adapted.desc);
        if (layoutPlan) orderedUpload = r;
        bodyOk = r.ok;
        step('填写正文', r.ok, layoutPlan ? r.detail : r.ok ? `${adapted.charCount.desc} 字（${r.how}）` : '该编辑器类型暂不支持写入');
      } catch (e) {
        step('填写正文', false, e.message.slice(0, 80));
      }
    }

    if (layoutPlan && !bodyOk) {
      store.updateJobItem(job.id, item.accountId, { status: 'failed', message: orderedUpload && orderedUpload.detail || '原图文顺序未能完整写入；已阻止提交', steps,
        articleImages: { requested: images.length, inserted: orderedUpload && orderedUpload.inserted || 0, ok: false } });
      return;
    }

    if (!bodyOk || !titleOk) {
      store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: !titleOk ? '标题未能写入或回读不一致；已阻止发布，请在平台检查标题' : '正文未能完整写入；已阻止发布', steps });
      return;
    }

    /* 正文整段比对：只抹空白差异，内容必须逐字一致。
     * 只比字数或开头会把"后半段被平台截断/改写"当成通过 —— 那正是文章链最典型的废稿形态。 */
    if (report) {
      const expectedBody = (orderedUpload && orderedUpload.layout && typeof orderedUpload.layout.text === 'string')
        ? orderedUpload.layout.text
        : (layoutPlan && layoutPlan.text ? layoutPlan.text : adapted.desc);
      const actualRaw = await readArticleBodyText(bodyLoc);
      const opts = {
        label: '正文整段一致', required: true, source: 'editor',
        expected: expectedBody, actual: actualRaw,
      };
      if (normalizeBodyText(actualRaw) === normalizeBodyText(expectedBody)) {
        report.pass('body', opts);
      } else if (nativeWord) {
        /* Word 导入通道：正文由平台把 docx 转成 HTML，整段文本可能带平台侧格式化差异，
         * 单看文本不一致无法区分"平台格式化"和"内容丢失"，所以写 unverified 且不作必需项
         * （不默认 pass）。正文/配图位置的实质核对由导入模块的 verifyArticleImages 完成。 */
        report.unverified('body', Object.assign(opts, {
          required: false,
          detail: 'Word 导入通道的整段文本可能与原文存在平台侧格式化差异；正文与配图位置由导入校验单独核对',
        }));
      } else {
        report.fail('body', Object.assign(opts, { evidence: '编辑器里的正文与原文不一致（可能被截断或改写）' }));
      }
    }

    let articleImageSnapshot = null;
    let articleLayoutSnapshot = orderedUpload && orderedUpload.layout;
    setStage('upload');
    if (Array.isArray(images) && images.length) {
      const uploaded = bodyOk
        ? orderedUpload || await insertArticleImages(page, bodyLoc, images)
        : { ok: false, detail: '正文未能写入，不能继续插入图片；已阻止提交' };
      step(nativeWord ? '校验 Word 正文配图' : '插入正文图片', uploaded.ok, uploaded.detail);
      store.updateJobItem(job.id, item.accountId, { articleImages: { requested: images.length, inserted: uploaded.inserted || 0, ok: uploaded.ok } });
      if (!uploaded.ok) {
        store.updateJobItem(job.id, item.accountId, { status: 'failed', message: uploaded.detail, steps });
        return;
      }
      articleImageSnapshot = uploaded.snapshot;
    }
    /* 正文图片逐项记账。
     * 平台不给"图片 → 源文件"的资源映射证据，所以"顺序"只能写 unverified：
     * 数量和加载状态能查，第 N 张是不是源文件第 N 张查不了 —— 不许默认 pass。 */
    const recordImageChecks = (verified) => {
      if (!report) return;
      const ok = !!(verified && verified.ok);
      const actualCount = verified && Number.isFinite(Number(verified.actualCount)) ? Number(verified.actualCount) : null;
      const countOpts = {
        label: '正文图片数量', required: true, source: 'editor',
        expected: images.length + ' 张', actual: actualCount == null ? '未能读取' : actualCount + ' 张',
      };
      if (actualCount == null) report.unverified('images.count', Object.assign(countOpts, { required: false, detail: '编辑器里的图片数量读不到' }));
      else if (actualCount === images.length) report.pass('images.count', countOpts);
      else report.fail('images.count', countOpts);

      const orderCheck = {
        label: '正文图片顺序', required: false, source: 'editor',
        expected: '与所选顺序一致', actual: '平台未提供图片与源文件的映射证据',
        detail: '只能证明数量与位置稳定，不能证明第 N 张就是源文件第 N 张',
      };
      if (orderedUpload?.evidence?.identity?.ok) report.pass('images.order', { ...orderCheck, required: true,
        actual: '已按原稿顺序逐张比对平台图片像素', detail: orderedUpload.evidence.identity.detail });
      else report.unverified('images.order', orderCheck);

      const positionOpts = {
        label: '正文图片位置（前后段落锚点）', required: true, source: 'editor',
        expected: articleLayoutSnapshot ? '与原文的图文顺序一致（每张图前的文字锚点相同）' : '按所选顺序插入正文',
        actual: ok ? '位置复核通过' : '位置复核未通过', evidence: verified && verified.detail,
      };
      if (ok) report.pass('images.position', positionOpts);
      else report.fail('images.position', positionOpts);

      const loadedOpts = {
        label: '正文图片加载完成（尺寸有效、无错误占位）', required: true, source: 'editor',
        expected: '每张图都加载完成，且不是 blob:/data: 占位',
        actual: ok ? '逐张加载完成' : '存在未加载或占位图', evidence: verified && verified.detail,
      };
      if (ok) report.pass('images.loaded', loadedOpts);
      else report.fail('images.loaded', loadedOpts);
    };
    if (report && !(Array.isArray(images) && images.length)) {
      const labels = {
        'images.count': '正文图片数量', 'images.order': '正文图片顺序',
        'images.position': '正文图片位置（前后段落锚点）', 'images.loaded': '正文图片加载完成（尺寸有效、无错误占位）',
      };
      for (const key of Object.keys(labels)) {
        report.skip(key, { label: labels[key], required: false, detail: '本次文章没有正文图片' });
      }
    }
    const verifyPendingImages = async () => {
      if (nativeWord) {
        const currentTitle = await pickSelector(page, titleSelectors);
        const matches = currentTitle && await currentTitle.evaluate((el, text) => String(el.value === undefined ? el.textContent : el.value).trim() === text.trim(), adapted.title).catch(() => false);
        if (!matches) {
          step('复查文章标题', false, '标题在导入或封面处理后丢失或变化');
          store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: '文章标题已变化，已阻止发布，请在平台检查标题', steps });
          return false;
        }
      }
      if (!images.length && !articleLayoutSnapshot) return true;
      setStage('validate');
      const verified = await verifyArticleImages(bodyLoc, articleImageSnapshot || [], articleLayoutSnapshot);
      step('复查正文图片', verified.ok, verified.detail);
      recordImageChecks(verified);
      if (!verified.ok) {
        store.updateJobItem(job.id, item.accountId, { status: 'failed', message: verified.detail, steps,
          articleImages: { requested: images.length, inserted: verified.actualCount || 0, ok: false } });
      }
      return verified.ok;
    };

    if (nativeWord) {
      if (!await verifyPendingImages()) return;
      setStage('cover');
      const policy = require('../public/article-cover').getRule(platform.id);
      const slots = policy.slots && policy.slots.length ? policy.slots : [{ id: 'main', label: '文章封面', required: null }];
      const preparedCovers = job.content && job.content.articleCovers && job.content.articleCovers[platform.id] || {};
      const coverResults = {};
      for (const slot of slots) {
        const cover = preparedCovers[slot.id] || (slot.id === 'main' ? job.content && job.content.cover : null);
        if (!cover && slot.required === false) continue;
        /* 局部变量名不能用 report：外层那个是自校验报告，重名会把校验记录写到封面返回值上 */
        const coverReport = await require('./article-word-upload').uploadArticleCover(page, platform, cover, slot.id,
          { timeoutMs: rule.articleCoverTimeoutMs });
        const applied = !!(coverReport.ok && coverReport.verified);
        if (coverReport.ok && !coverReport.verified) coverReport.detail = '封面文件已选择，但未确认平台应用成功，请检查并完成封面裁剪';
        coverResults[slot.id] = { ok: applied, detail: coverReport.detail, verified: !!coverReport.verified, identity: coverReport.identity };
        step('上传文章' + (slot.id === 'portrait' ? '竖版封面' : '主封面'), applied, coverReport.detail);
        store.updateJobItem(job.id, item.accountId, { articleCoverResults: coverResults });
        if (report) {
          /* 文章封面按 public/article-cover.js 的槽位定义逐槽记录，和视频封面是两套独立规则 */
          const opts = {
            label: '文章' + (slot.label || slot.id) + '（比例 ' + (slot.ratio || '未定') + '）',
            required: slot.required === true, source: 'article-cover',
            expected: (cover && (cover.name || cover.path)) || '按平台要求准备的封面',
            actual: applied ? '已应用（独立缩略图复核通过）' : (coverReport.ok ? '文件已选择，未确认生效' : '未应用'),
            evidence: coverReport.detail,
          };
          if (applied) report.pass('cover.' + slot.id, opts);
          else if (coverReport.ok) report.unverified('cover.' + slot.id, opts);
          else report.fail('cover.' + slot.id, opts);
        }
        if (!applied) {
          store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: '原稿图文已导入，' + (coverReport.detail || '文章封面未完成') + '；已停在发布前', steps });
          return;
        }
      }
      // A cover dialog may replace or remount the article editor. Locate the
      // body again and verify the original import before any declaration/submit.
      bodyLoc = await findArticleBody(page, rule.selectors.body);
      if (!bodyLoc) {
        store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: '封面处理后未找回文章正文编辑器，已阻止发布，请在平台检查图文', steps });
        return;
      }
      if (!await verifyPendingImages()) return;
    }

    // 必选声明（搜狐号「创作声明 → *必选声明」默认不选，不勾发布会被拦）
    // 内容没显式声明时不替用户勾 —— 虚假声明比漏填严重，submit 模式下直接拦下转人工。
    setStage('required');
    let declNeedsChoice = false;
    let declFound = false;
    let declOk = true;
    try {
      const decl = await fillDeclaration(page, platform, {
        option: (job.content && job.content.declaration) || undefined,
        timeoutMs: 6000,
      });
      declNeedsChoice = !!decl.needsChoice;
      declFound = !!decl.found;
      declOk = !decl.found || !!decl.ok || !!decl.skipped;
      step('填写创作声明', !decl.found ? true : (decl.ok || decl.skipped),
        decl.found ? decl.detail : decl.detail + '（不阻断）');
      if (decl.found && !decl.ok) {
        store.addLog(acc.id, 'publish-article', `[${mode}] 创作声明未生效 · ${platform.name}`, 'warn');
      }
      if (report) {
        /* 必选声明要如实记：本页没有这一项写 skip（没查过 ≠ 查过通过），有但没勾上写 fail */
        const opts = {
          label: '创作声明等必选项', required: true, source: 'declaration',
          expected: '平台要求的声明项已选中',
          actual: decl.found ? (decl.ok || decl.skipped ? '已选中' : '未选中') : '本页没有声明控件',
          evidence: decl.detail,
        };
        if (!decl.found) report.skip('required', Object.assign(opts, { required: false, detail: '该平台这一页没有需要回读的必选项' }));
        else if (declOk) report.pass('required', opts);
        else if (goal === 'upload' && decl.needsChoice) report.unverified('required', {
          ...opts, required: false, detail: '文章上传后，可在发布前选择创作声明',
        });
        else report.fail('required', opts);
      }
    } catch (e) {
      declOk = false;
      step('填写创作声明', false, '创作声明填写异常：' + String(e.message || e).slice(0, 100));
      if (report) {
        report.fail('required', {
          label: '创作声明等必选项', required: true, source: 'declaration',
          expected: '平台要求的声明项已选中', actual: '填写异常',
          evidence: String(e.message || e).slice(0, 120),
        });
      }
    }

    if (mode === PARSE_MODE.SUBMIT && declNeedsChoice) {
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm',
        message: '未填完整，已阻止自动发布：创作声明未设置',
        steps,
      });
      store.addLog(acc.id, 'publish-article', `[${mode}] 创作声明未设置，已阻止自动发布 · ${platform.name}`, 'warn');
      return;
    }

    await page.waitForTimeout(1200);

    if (!await verifyPendingImages()) return;

    if (job.nativeSyncEnabled) {
      const sync = await require('./platform-sync').guard(job, item, page);
      step('核对同步计划', sync.ok, sync.ok ? '已按账号管理的关联表核对本次同步计划' : sync.reason);
      if (!sync.ok) {
        store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: sync.reason, steps });
        return;
      }
    }
    if (mode === PARSE_MODE.FILL) {
      /* 非 Word 导入的平台这一版没有封面步骤：如实写 skip，别留一条"封面通过"的空口供 */
      if (report && !nativeWord && !report.checks.some((c) => c.key.indexOf('cover') === 0)) {
        report.skip('cover', {
          label: '文章封面', required: false, source: 'platform',
          detail: '该平台的封面不在文章链里处理（只有 Word 导入类平台有独立封面位）',
        });
      }
      if (goal === 'upload') {
        /* 新语义的 upload 目标：填好 + 整段回读通过即达成，不需要人再点"确认"。
         * 只承诺 editor_ready —— 内容只在当前浏览器会话里，平台没有可靠的草稿保存入口，
         * 所以这里绝不写 draft_saved。 */
        const sum = report ? report.summarize() : null;
        if (sum && sum.verdict !== 'pass') {
          step('自校验', false, (sum.note || '存在未通过的必需项') + '，已停止自动收口');
          store.updateJobItem(job.id, item.accountId, {
            status: 'need_confirm',
            message: '已填好标题与正文，但自校验未全部通过（' + (sum.note || '见校验报告') + '），请人工核对后再提交',
            steps,
            platformStatus: 'editor_ready',
          });
        } else {
          step('自校验', true, '必需检查项全部通过' + (sum ? '（' + sum.total + ' 项）' : ''));
          store.updateJobItem(job.id, item.accountId, {
            status: 'success',
            message: declNeedsChoice ? '文章已上传并核对通过，发布前请补选创作声明' : '已填好未提交（内容仅存于当前浏览器会话，未持久化为平台草稿）',
            steps,
            platformStatus: 'editor_ready',
            readyForPublish: declOk,
          });
        }
        store.addLog(acc.id, 'publish-article', `[${mode}] 已填好待确认 · ${platform.name}`, 'info');
        return;
      }
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm',
        message: '已填好标题与正文' + (Array.isArray(images) && images.length ? '，已插入 ' + images.length + ' 张正文图片' : '') + '，停在发布前，请人工确认后提交',
        steps,
      });
      store.addLog(acc.id, 'publish-article', `[${mode}] 已填好待确认 · ${platform.name}`, 'info');
      return;
    }

    /* submit */
    setStage('submit');
    /* 风控闸门：页面出现验证码 / 滑块 / 限流提示就绝不点发布 */
    const riskHit = await require('./page-risk').detectPageRisk(page);
    if (riskHit) {
      const tripped = require('./platform-risk').trip(platform.id, { reason: '文章发布页出现「' + riskHit + '」', source: 'publish-article' });
      const msg = '平台要求验证（' + riskHit + '），已中止本次任务并冷却「' + platform.name + '」至 ' + (tripped ? tripped.retryAt : '稍后');
      step('风控命中', false, msg);
      store.addLog(acc.id, 'publish-article', '[风控] ' + msg, 'error');
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm', message: msg, steps,
        riskLimited: true, retryAt: tripped ? tripped.retryAt : null,
      });
      return;
    }
    const submitLoc = (await pickSelector(page, rule.selectors.submit)) ||
      (await pickSelector(page, rule.selectors.submit, { visible: false }));
    if (!submitLoc) {
      step('点击发布', false, '未找到发布按钮');
      store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: '未找到发布按钮，请人工提交', steps });
      return;
    }
    const urlBefore = page.url();
    /* 点发布前抓一次基线：文章后台的「请填写」「必填」这类提示默认就挂在页面上，
     * 提交后 2.5s 采样时表单还在，会被当成"平台拦下了"。 */
    const baselineText = await readBodyText(page);
    const submittedAt = new Date().toISOString();
    const knownExtIds = store.listContents({ accountId: acc.id }).map((c) => String(c.extId));
    if (!await verifyPendingImages()) return;
    /* 自校验闸门：必需检查项只要不是 pass，就不许点发布。
     * 文章链的 title / body / images.* / cover.* 都是 required（报告默认 required:true），
     * 少了这段闸门，"图片错位""正文少一段"只会体现在报告里，内容照样提交出去 ——
     * 而文章发出去改不回来，比视频更需要这道闸。只对新语义任务生效，旧任务保持原行为。 */
    if (goalJob && report) {
      const sum = report.summarize();
      if (sum.verdict !== 'pass') {
        step('自校验', false, (sum.note || '存在未通过的必需项') + '，已阻止发布');
        store.updateJobItem(job.id, item.accountId, {
          status: 'need_confirm',
          executionStatus: 'blocked',
          message: '自校验未通过，已阻止发布：' + (sum.note || '见校验报告') + '。请人工核对后再发',
          steps,
        });
        return;
      }
      step('自校验', true, '必需检查项全部通过（共 ' + sum.total + ' 项）');
    }
    /* 写前意图：点发布**之前**先落盘"我要提交"。写不进去就不点 ——
     * 点了却没记录，进程一崩就无从判断平台收没收到，只能盲目重发（重复投稿）。
     * 旧任务也走这条：重复投稿的风险与任务新旧无关，而旧任务的 mode 同样是 submit。
     * 只给新任务落意图的话，旧任务点完崩了会被判成"可安全重跑"，于是再点一次。 */
    if (cpLib) {
      const intent = cpLib.markIntent(store, job, item, {
        action: 'submit',
        generation: (item.checkpoint && item.checkpoint.generation) || 0,
        baselineIds: knownExtIds,
      });
      if (!intent.ok) {
        step('记录提交意图', false, intent.error || '检查点写盘失败');
        store.updateJobItem(job.id, item.accountId, {
          status: 'failed',
          message: '提交前无法写入检查点，已放弃本次点击：' + (intent.error || '未知原因'),
          steps,
        });
        return;
      }
      step('记录提交意图', true,
        '已落盘提交意图（第 ' + ((intent.checkpoint && intent.checkpoint.attempt) || 1) + ' 次发起）；结果不明时只回查、不重发');
    }
    try {
      if (job.nativeSyncEnabled) { store.updateJobItem(job.id, item.accountId, { syncSubmitAttemptedAt: new Date().toISOString() }); store.flush(); }
      receiptWatch = require('./publish-receipt').start(page, acc, job, item);
      require('./publish-receipt').track(job, item, { submittedAt, knownExtIds, expectedTexts: [adapted.title] });
      await clickElement(page, submitLoc);
      if (platform.id === 'toutiao') {
        const confirmation = page.getByRole('button', { name: '确认发布', exact: true });
        await confirmation.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        if (await confirmation.count() === 1 && await confirmation.isVisible()) {
          const confirmationRisk = await require('./page-risk').detectPageRisk(page);
          if (confirmationRisk) throw new Error('发布预览页要求验证：' + confirmationRisk);
          if (!await verifyPendingImages()) return;
          await clickElement(page, confirmation);
          step('确认文章发布', true, '已在文章预览页点击确认发布');
        }
      }
      step('点击发布', true, '已点击发布');
    } catch (e) {
      step('点击发布', false, e.message.slice(0, 80));
      store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: '点击发布失败，请人工提交', steps });
      return;
    }

    /* 多轮采样：SPA 的成功提示/跳转常常晚于 6s，一次性读取很容易把已发布判成"未捕获" */
    setStage('reconcile');
    const settled = await require('./publish').waitPublishSettled(page, {
      beforeUrl: urlBefore, timeoutMs: 32000, baselineText,
    });
    const text = settled.text;
    /* 拆开 success 与 reviewing：合并成一个 okHit 会让"审核中"和"已发布"拿到同一个结论。
     * 平台事实按真实值写 —— 页面说成功但没拿到作品记录证据，只能算已提交（submitted）。 */
    const successHit = settled.state === 'success';
    const reviewingHit = settled.state === 'reviewing';
    /* 文章后台的校验文案比通用表多一个"请填写"，沿用旧的补充规则 ——
     * 但必须是**基线里没有的新文案**：表单自带的静态「请填写」不能让已发布的稿子判失败。 */
    const freshReject = freshMatch(text, baselineText, /请填写/);
    const rejHit = settled.state === 'rejected' || !!freshReject;
    const jumped = settled.urlChanged;

    if (report) {
      const opts = {
        label: '提交结果确认', required: true, source: 'publish-page',
        expected: '点过发布后拿到平台的明确结果',
      };
      if (!goalJob || !js.goalSubmits(goal)) {
        report.skip('submit', Object.assign(opts, {
          required: false, actual: '本次目标不提交', detail: '本次目标：' + (goal || job.mode),
        }));
      } else if (rejHit) {
        report.fail('submit', Object.assign(opts, {
          actual: '被拒/被拦截：' + (settled.matched || freshReject), evidence: shortText(text, 140),
        }));
      } else if (successHit) {
        report.pass('submit', Object.assign(opts, {
          actual: '已提交（页面确认：' + settled.matched + '）', evidence: shortText(text, 140),
          detail: '页面文案只证明平台收下了，是否公开可见要等回查',
        }));
      } else if (reviewingHit) {
        report.pass('submit', Object.assign(opts, { actual: '平台审核中', evidence: shortText(text, 140) }));
      } else {
        report.pending('submit', Object.assign(opts, {
          actual: '页面未给出明确结果', evidence: shortText(text, 140),
          detail: '已点过发布，只允许回查，禁止再次点击',
        }));
      }
    }

    if (rejHit) {
      step('回查发布状态', false, '页面出现失败/拦截提示：' + shortText(settled.matched || freshReject, 60));
      store.updateJobItem(job.id, item.accountId, { status: 'failed', message: '平台提示发布失败或被拦截，请到后台确认', steps, platformStatus: 'rejected' });
      return;
    }
    if (successHit || reviewingHit) {
      step('回查发布状态', true, '页面出现「' + settled.matched + '」');
      /* 顺序要紧：先把平台事实（platformStatus）落盘，再落 settledAt。
       * 反过来做的话，两步之间崩溃会留下"意图已 settled、但平台状态还是空的"，
       * decideResume 既不认 settled、也看不到平台事实，最后判成可安全重跑 —— 于是再点一次。
       * 先写事实的话，即使 settledAt 没写成，也能从 platformStatus 看出"已经发出去了"。 */
      store.updateJobItem(job.id, item.accountId, {
        status: 'success',
        // 「发布成功」只是页面文案：没有作品记录/公开可见证据就只能说"提交完成"
        message: successHit
          ? '提交完成（页面确认：' + settled.matched + '），等待作品记录核验'
          : '提交完成 · 平台审核中' + (settled.matched ? '（页面确认：' + settled.matched + '）' : ''),
        steps,
        platformStatus: successHit ? 'submitted' : 'reviewing',
      });
      if (cpLib) {
        try { cpLib.markResult(store, job, item, { lastVerifiedStage: 'submit' }); } catch (e) { /* 结果写盘失败不改变结论 */ }
      }
      store.addLog(acc.id, 'publish-article', `[${mode}] ${successHit ? '提交完成' : '提交完成·审核中'} · ${platform.name}`, 'success');
      return;
    }

    // 已点过发布、但状态没识别出来 → 交给后台按作品列表核验，命中即自动收口
    let verifiable = false;
    try {
      verifiable = require('./auto-confirm').canVerify(acc.platform);
    } catch (e) {
      verifiable = false;
    }
    if (verifiable) {
      try {
        const ok = require('./auto-confirm').register(job, item, {
          submittedAt,
          expectedTexts: [adapted.title],
          knownExtIds,
        });
        step('转入自动核验', ok,
          (jumped ? '未捕获明确提示，但页面已跳转（' + shortText(settled.url, 60) + '）；' : '未捕获明确提示；') +
          (ok ? '任务结束后自动核对作品列表' : '标题为空，无法自动核验'));
      } catch (e) {
        step('转入自动核验', false, String(e.message || e).slice(0, 120));
      }
    } else {
      step('回查发布状态', true, jumped ? '未捕获明确提示，但页面已跳转（' + shortText(settled.url, 60) + '）' : '未捕获明确提示');
    }
    /* 本链的终态写入分散在各 return 分支上，这里是最容易"最后一步丢掉"的收尾处，
     * 用 updateItemOrWarn 兜住：条目已不存在时至少留一条 console.error，不再完全静默。 */
    updateItemOrWarn(store, job.id, item.accountId, {
      status: 'need_confirm',
      message: verifiable
        ? '已点击发布，未捕获明确成功提示，已转入后台自动核验'
        : '已点击发布，未捕获明确成功提示，请到平台后台确认',
      steps,
      /* 点过发布但结果不明：这不在平台状态词表里写 unknown（读方会折成 none = "平台上没痕迹"），
       * 必须写 submit_unknown，语义才是"可能已经发出去了，只许回查"。 */
      platformStatus: 'submit_unknown',
    });
  } catch (e) {
    step('执行异常', false, String(e.message || e).slice(0, 160));
    updateItemOrWarn(store, job.id, item.accountId, { status: 'failed', message: String(e.message || e).slice(0, 200), steps });
  } finally {
    if (receiptWatch) await receiptWatch.stop();
    /* 先清掉本次流程留在页面上的 data-ah-* 锚点：残留属性是零成本可检测的工具指纹。
     * 必须吞错：页面已关闭时这一步会抛，抛出去会穿透 finally，
     * 后面的截图、关页、终态落库全被跳过 —— 条目就永远停在 running。 */
    if (page) {
      try {
        await require('./dom-marks').clearMarks(page);
      } catch (e) {
        // 清理失败不影响任务结论
      }
    }

    if (page) {
      try {
        const shot = shotPath(job.id, item.accountId);
        await page.screenshot({ path: shot.abs });
        store.updateJobItem(job.id, item.accountId, { screenshot: shot.rel });
        step('现场截图', true, shot.rel);
      } catch (e) {}
    }
    // Preview pages close after inspection. Background editors remain available for takeover.
    if (opened && !opened.reused && mode === PARSE_MODE.PREVIEW) {
      await closePageQuietly(opened.page);
      await browser.close(acc.id).catch(() => {});
    } else if (opened && mode === PARSE_MODE.PREVIEW) {
      // 复用了已有会话时浏览器不能关，但本次为预览新开的页仍要关
      const closed = await closePageQuietly(opened.page);
      step('关闭预览页', true, closed ? '本次预览标签页已关闭（账号窗口保留）' : '预览标签页已不存在');
    } else if (opened && !background && mode !== PARSE_MODE.PREVIEW) {
      // 保留的是"最近一张"：更早的保留页已在本次开页前回收
      if (acc && !retained.has(acc.id) && opened.page) retained.retain(acc.id, opened.page);
      step('保留窗口', true, '发布页面已保留，可人工确认或继续操作（同一账号只保留最近一张，上一轮的保留页已回收）');
    } else if (opened && background) {
      step('虚拟屏幕会话', true, '本次使用虚拟显示器上的有头浏览器执行，窗口留在虚拟屏幕复用（空闲 10 分钟自动回收）；可点击“接管浏览器”切回主屏');
    }

    /* 本次由 openStrict 自己拿的租约必须放掉：成功路径上它不释放，漏一次就占满一个 TTL */
    if (opened && opened.lease) {
      try {
        const lm = getAccountLease();
        if (lm) lm.release(opened.lease);
      } catch (e) { /* 释放失败交给 TTL 过期兜底 */ }
    }

    /* 出口统一补：执行状态（由旧 status 折算）+ 自校验报告。
     * 状态本身仍由各分支自己写（改动前就是这样），这里只补新字段，
     * 保证"条目有结论就一定有对应的校验记录"。 */
    try {
      const rec = ((store.getJob(job.id) || {}).items || []).find((x) => x.accountId === item.accountId);
      const patch = {};
      if (rec && EXECUTION_OF_LEGACY_STATUS[rec.status]) patch.executionStatus = EXECUTION_OF_LEGACY_STATUS[rec.status];
      if (goalJob) patch.goal = goal;
      if (report) {
        const sum = report.summarize();
        patch.validation = {
          status: sum.verdict,
          counts: {
            total: sum.total, pass: sum.pass, fail: sum.fail,
            pending: sum.pending, skip: sum.skip, unverified: sum.unverified,
          },
          requiredMissing: sum.requiredMissing,
          finishedAt: new Date().toISOString(),
        };
        patch.validationReport = report.toJSON();
      }
      if (Object.keys(patch).length) store.updateJobItem(job.id, item.accountId, patch);
    } catch (e) { /* 报告/状态补写失败不影响任务结论 */ }
  }
}

async function runArticleJob(jobId, options = {}) {
  const job = store.getJob(jobId);
  if (!job) return { ok: false, reason: '任务不存在' };
  if (running.has(jobId)) return { ok: false, jobId, reason: '该任务正在执行中' };
  running.add(jobId);
  const mode = Object.values(PARSE_MODE).includes(job.mode) ? job.mode : PARSE_MODE.FILL;
  /* executionMode 由调用方（server.js）透传，缺省读任务上的字段：
   * 运行方式属于任务属性，不能靠 mode 推导（见 executionModeOf）。 */
  const executionMode = ['virtual-display', 'headless', 'headed'].includes(options.executionMode)
    ? options.executionMode
    : (job.executionMode || '');
  try {
    /* 已经终止的任务不许被翻回「进行中」（刷新正好落在引擎启动的缝里） */
    if (cancelledByUser(job.id)) return { ok: true, cancelled: true, processed: 0 };
    store.updateJob(job.id, { status: 'running', finishedAt: null, error: null });
    const queue = (job.items || []).filter(item => item.status === 'pending');
    const execute = async item => {
      /* 用户已经点了刷新把这批分发停掉：还没开跑的账号直接标取消。
       * 必须在下面那句 updateJobItem('running') 之前判，否则会把「已取消」翻回去。 */
      if (cancelledByUser(job.id)) {
        const lib = getJobCancel();
        if (lib) lib.cancelItem(store, job.id, item, { message: '已终止：刷新时还没开始' });
        return;
      }
      /* 排队期间可能已经被同步计划覆盖成同步目标（源来自账号管理页手工维护的关联表）：
       * 这条内容会由源账号同步过去，这里再直接发一次就是重复投稿。 */
      if (!itemStillDispatchable(store, job.id, item.accountId)) return;
      store.updateJobItem(job.id, item.accountId, { status: 'running', message: '正在执行' });
      await runItem(job, item, mode, { executionMode });
    };
    if (job.nativeSyncEnabled && mode !== PARSE_MODE.PREVIEW) {
      await require('./platform-sync').runItems(job, mode, queue, execute);
    } else for (const item of queue) {
      if (item.status !== 'pending') continue; // 只跑待执行的，重试时不会重发已成功的
      await execute(item);
    }
    /* 用户中途点了刷新：终态已由 lib/job-cancel.js 写成 'cancelled'，
     * 这里再按条目结果收敛回 finished/failed 会把它盖掉。 */
    if (cancelledByUser(job.id)) return { ok: true, cancelled: true };
    /* 按条目结果收敛任务终态（全失败 → failed；有成功有失败 → finished + summary） */
    const after = store.getJob(job.id);
    const outcome = summarizeJobItems(after && after.items);
    /* 终态字面量写全：任务要么 finished，要么（全部条目硬失败时）failed。
     * 不用 outcome.status 直接透传，是为了让"这个任务只会收敛到哪两个状态"在源码里可读可查。 */
    const patch = outcome.status === 'failed'
      ? { status: 'failed', finishedAt: new Date().toISOString() }
      : { status: 'finished', finishedAt: new Date().toISOString() };
    if (outcome.hasFailure) {
      patch.summary = { success: outcome.success, failed: outcome.failed, needConfirm: outcome.needConfirm };
    }
    const wrote = store.updateJob(job.id, patch);
    if (!wrote) console.error('[publish] 任务已不存在，状态未写入', job.id, patch.status);
    return { ok: true };
  } catch (e) {
    /* 被终止的任务不写 failed：中止必然抛错，不是失败，是用户让它停的 */
    if (cancelledByUser(job.id)) return { ok: false, cancelled: true, reason: e.message };
    const wrote = store.updateJob(job.id, { status: 'failed', error: String(e.message || e), finishedAt: new Date().toISOString() });
    if (!wrote) console.error('[publish] 任务已不存在，状态未写入', job.id, 'failed');
    return { ok: false, reason: e.message };
  } finally {
    running.delete(jobId);
  }
}

module.exports = { runArticleJob, PARSE_MODE };
