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
  shortText, pickSelector, shotPath, probeForm, createRetainedPages, closePageQuietly,
  readBodyText, freshMatch, summarizeJobItems, updateItemOrWarn, itemStillDispatchable,
} = require('./publish-common');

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

async function runItem(job, item, mode) {
  const acc = store.getAccount(item.accountId);
  const steps = [];
  const step = (name, ok, detail) => {
    steps.push({ name, ok: !!ok, detail: detail || '' });
    store.updateJobItem(job.id, item.accountId, { steps });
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
  step('读取平台规则', true, `${platform.name} · 标题≤${rule.titleMax} 字 / 正文≤${rule.descMax} 字 · 选择器未实测（建议先跑 preview）`);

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
  try {
    // entryWarmup 的平台（搜狐号）先落首页：SPA 冷启动直接打开发布页会被路由守卫打回首页
    const entryUrl = platform.entryWarmup ? platform.homeUrl || rule.url : rule.url;
    const headless = mode === PARSE_MODE.PREVIEW;
    // 上一轮留给人工确认的那张页先回收，再开新页：句柄数量因此有上限（每账号 1 张）
    if (!headless) await retained.release(acc.id);
    opened = await browser.open(acc, { headless, newPage: true, url: entryUrl });
    page = opened.page;
    if (!headless && page) retained.retain(acc.id, page);
    step('打开浏览器', true, `${mode === PARSE_MODE.PREVIEW ? '无头' : '有头'}窗口 → ${entryUrl}`);

    const login = await browser.checkLogin(acc);
    if (login.state !== 'logged_in') {
      step('检查登录态', false, login.reason || '未登录');
      store.updateJobItem(job.id, item.accountId, { status: 'failed', message: '未登录，请先在账号里完成登录', steps });
      store.addLog(acc.id, 'publish-article', `[${mode}] 未登录 · ${platform.name}`, 'error');
      return;
    }
    step('检查登录态', true, login.reason || '已登录');

    // 进入发布页：验证路由真的停在发布页上（搜狐号会被重定向回「我的内容」）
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

    /* 标题 */
    const titleLoc = (await pickSelector(page, rule.selectors.title)) ||
      (await pickSelector(page, rule.selectors.title, { visible: false }));
    if (!titleLoc) {
      step('填写标题', false, '未找到标题输入框');
    } else {
      try {
        await titleLoc.fill(adapted.title);
        step('填写标题', true, `${adapted.title.length} 字`);
      } catch (e) {
        step('填写标题', false, e.message.slice(0, 80));
      }
    }

    /* 正文 */
    let bodyOk = false;
    let orderedUpload = null;
    const bodyLoc = await findArticleBody(page, rule.selectors.body);
    if (!bodyLoc) {
      step('填写正文', false, '未找到正文编辑器');
    } else {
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

    if (!bodyOk && !titleLoc) {
      store.updateJobItem(job.id, item.accountId, { status: 'failed', message: '标题与正文都未能写入', steps });
      return;
    }

    let articleImageSnapshot = null;
    let articleLayoutSnapshot = orderedUpload && orderedUpload.layout;
    if (Array.isArray(images) && images.length) {
      const uploaded = bodyOk
        ? orderedUpload || await insertArticleImages(page, bodyLoc, images)
        : { ok: false, detail: '正文未能写入，不能继续插入图片；已阻止提交' };
      step('插入正文图片', uploaded.ok, uploaded.detail);
      store.updateJobItem(job.id, item.accountId, { articleImages: { requested: images.length, inserted: uploaded.inserted || 0, ok: uploaded.ok } });
      if (!uploaded.ok) {
        store.updateJobItem(job.id, item.accountId, { status: 'failed', message: uploaded.detail, steps });
        return;
      }
      articleImageSnapshot = uploaded.snapshot;
    }
    const verifyPendingImages = async () => {
      if (!images.length && !articleLayoutSnapshot) return true;
      const verified = await verifyArticleImages(bodyLoc, articleImageSnapshot || [], articleLayoutSnapshot);
      step('复查正文图片', verified.ok, verified.detail);
      if (!verified.ok) {
        store.updateJobItem(job.id, item.accountId, { status: 'failed', message: verified.detail, steps,
          articleImages: { requested: images.length, inserted: verified.actualCount || 0, ok: false } });
      }
      return verified.ok;
    };

    // 必选声明（搜狐号「创作声明 → *必选声明」默认不选，不勾发布会被拦）
    // 内容没显式声明时不替用户勾 —— 虚假声明比漏填严重，submit 模式下直接拦下转人工。
    let declNeedsChoice = false;
    try {
      const decl = await fillDeclaration(page, platform, {
        option: (job.content && job.content.declaration) || undefined,
        timeoutMs: 6000,
      });
      declNeedsChoice = !!decl.needsChoice;
      step('填写创作声明', !decl.found ? true : (decl.ok || decl.skipped),
        decl.found ? decl.detail : decl.detail + '（不阻断）');
      if (decl.found && !decl.ok) {
        store.addLog(acc.id, 'publish-article', `[${mode}] 创作声明未生效 · ${platform.name}`, 'warn');
      }
    } catch (e) {
      step('填写创作声明', false, '创作声明填写异常：' + String(e.message || e).slice(0, 100));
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
      step('复查平台同步', sync.ok, sync.ok ? '已核对本次发布页同步设置' : sync.reason);
      if (!sync.ok) {
        store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: sync.reason, steps });
        return;
      }
    }
    if (mode === PARSE_MODE.FILL) {
      store.updateJobItem(job.id, item.accountId, {
        status: 'need_confirm',
        message: '已填好标题与正文' + (Array.isArray(images) && images.length ? '，已插入 ' + images.length + ' 张正文图片' : '') + '，停在发布前，请人工确认后提交',
        steps,
      });
      store.addLog(acc.id, 'publish-article', `[${mode}] 已填好待确认 · ${platform.name}`, 'info');
      return;
    }

    /* submit */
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
    try {
      if (job.nativeSyncEnabled) { store.updateJobItem(job.id, item.accountId, { syncSubmitAttemptedAt: new Date().toISOString() }); store.flush(); }
      await submitLoc.click();
      step('点击发布', true, '已点击发布');
    } catch (e) {
      step('点击发布', false, e.message.slice(0, 80));
      store.updateJobItem(job.id, item.accountId, { status: 'need_confirm', message: '点击发布失败，请人工提交', steps });
      return;
    }

    /* 多轮采样：SPA 的成功提示/跳转常常晚于 6s，一次性读取很容易把已发布判成"未捕获" */
    const settled = await require('./publish').waitPublishSettled(page, {
      beforeUrl: urlBefore, timeoutMs: 32000, baselineText,
    });
    const text = settled.text;
    const okHit = settled.state === 'success' || settled.state === 'reviewing';
    /* 文章后台的校验文案比通用表多一个"请填写"，沿用旧的补充规则 ——
     * 但必须是**基线里没有的新文案**：表单自带的静态「请填写」不能让已发布的稿子判失败。 */
    const freshReject = freshMatch(text, baselineText, /请填写/);
    const rejHit = settled.state === 'rejected' || !!freshReject;
    const jumped = settled.urlChanged;

    if (rejHit) {
      step('回查发布状态', false, '页面出现失败/拦截提示：' + shortText(settled.matched || freshReject, 60));
      store.updateJobItem(job.id, item.accountId, { status: 'failed', message: '平台提示发布失败或被拦截，请到后台确认', steps, platformStatus: 'rejected' });
      return;
    }
    if (okHit) {
      step('回查发布状态', true, '页面出现「' + settled.matched + '」');
      store.updateJobItem(job.id, item.accountId, { status: 'success', message: '已发布（页面确认：' + settled.matched + '）', steps, platformStatus: 'success' });
      store.addLog(acc.id, 'publish-article', `[${mode}] 发布成功 · ${platform.name}`, 'success');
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
      platformStatus: 'unknown',
    });
  } catch (e) {
    step('执行异常', false, String(e.message || e).slice(0, 160));
    updateItemOrWarn(store, job.id, item.accountId, { status: 'failed', message: String(e.message || e).slice(0, 200), steps });
  } finally {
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
    /* 预览可关闭；填写和提交必须保留窗口供人工确认或继续操作（语义不变）。 */
    if (opened && !opened.reused && mode === PARSE_MODE.PREVIEW) {
      await closePageQuietly(opened.page);
      await browser.close(acc.id).catch(() => {});
    } else if (opened && mode === PARSE_MODE.PREVIEW) {
      // 复用了已有会话时浏览器不能关，但本次为预览新开的页仍要关
      const closed = await closePageQuietly(opened.page);
      step('关闭预览页', true, closed ? '本次预览标签页已关闭（账号窗口保留）' : '预览标签页已不存在');
    } else if (opened && mode !== PARSE_MODE.PREVIEW) {
      // 保留的是"最近一张"：更早的保留页已在本次开页前回收
      if (acc && !retained.has(acc.id) && opened.page) retained.retain(acc.id, opened.page);
      step('保留窗口', true, '发布页面已保留，可人工确认或继续操作（同一账号只保留最近一张，上一轮的保留页已回收）');
    }
  }
}

async function runArticleJob(jobId) {
  const job = store.getJob(jobId);
  if (!job) return { ok: false, reason: '任务不存在' };
  if (running.has(jobId)) return { ok: false, jobId, reason: '该任务正在执行中' };
  running.add(jobId);
  const mode = Object.values(PARSE_MODE).includes(job.mode) ? job.mode : PARSE_MODE.FILL;
  try {
    store.updateJob(job.id, { status: 'running', finishedAt: null, error: null });
    const queue = (job.items || []).filter(item => item.status === 'pending');
    const execute = async item => {
      /* 排队期间可能已经被「另一个平台道的页面同步发现」覆盖成同步目标：
       * 这条内容会由源账号同步过去，这里再直接发一次就是重复投稿。 */
      if (!itemStillDispatchable(store, job.id, item.accountId)) return;
      store.updateJobItem(job.id, item.accountId, { status: 'running', message: '正在执行' });
      await runItem(job, item, mode);
    };
    if (job.nativeSyncEnabled && mode !== PARSE_MODE.PREVIEW) {
      await require('./platform-sync').runItems(job, mode, queue, execute);
    } else for (const item of queue) {
      if (item.status !== 'pending') continue; // 只跑待执行的，重试时不会重发已成功的
      await execute(item);
    }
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
    const wrote = store.updateJob(job.id, { status: 'failed', error: String(e.message || e), finishedAt: new Date().toISOString() });
    if (!wrote) console.error('[publish] 任务已不存在，状态未写入', job.id, 'failed');
    return { ok: false, reason: e.message };
  } finally {
    running.delete(jobId);
  }
}

module.exports = { runArticleJob, PARSE_MODE };
