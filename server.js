'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const store = require('./lib/store');
const browser = require('./lib/browser');
const { collectAccount, searchAccount, ADAPTERS } = require('./lib/collect');
const { policy: collectPolicy } = require('./lib/collect-policy');
const enqueueCollect = require('./lib/collect-queue').createCollectQueue((acc, opts) =>
  opts.screenshotContent
    ? require('./lib/content-screenshots').captureContentScreenshot(opts.screenshotContent)
    : collectAccount(acc, opts));
const { PLATFORMS, getPlatform, supportsContentType, CONTENT_TYPE_LABELS } = require('./lib/platforms');
const { buildFingerprint, summarize } = require('./lib/fingerprint');
const demo = require('./lib/demo');
const mediaSpec = require('./lib/media-spec');
const { parseArticleBlocks } = require('./lib/article-layout');
// 封面分槽规则：与服务端、发布引擎共用同一份（public/cover-resolve.js）
const coverResolve = require('./public/cover-resolve');
const { enterPlatformHome } = require('./lib/publish-entry');
const platformSync = require('./lib/platform-sync');
const accountWatch = require('./lib/account-watch');
const accountHome = require('./lib/account-home');
const homeLinkProbe = require('./lib/home-link-probe');

const app = express();
const PORT = Number(process.env.AH_PORT || 5178);

const uploadSafety = require('./lib/upload-safety');
app.use('/api', uploadSafety.localRequestsOnly);
app.use('/api', (req, res, next) => {
  const persistence = store.persistenceStatus?.();
  if (persistence?.lastError) res.setHeader('X-AccountHub-Storage-Error', encodeURIComponent(persistence.lastError.message));
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

const wrap = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((e) => {
    console.error('[api]', e);
    const status = Number.isInteger(e.status) && e.status >= 400 && e.status <= 599 ? e.status : 500;
    res.status(status).json({ ok: false, error: e.message, ...(e.code ? { code: e.code } : {}) });
  });
};

// Apply before content validation so stale clients cannot enqueue manual-only platforms.
function manualPublishingTargets(accountIds) {
  return accountIds.map(accountId => {
    const account = store.getAccount(accountId);
    const platform = account && getPlatform(account.platform);
    return platform && platform.publishingMode === 'manual'
      ? { accountId, platform: platform.id, message: platform.publishingNotice } : null;
  }).filter(Boolean);
}

function rejectManualPublishing(req, res, targets) {
  discardUploads(req);
  return res.status(422).json({
    ok: false, code: 'MANUAL_PUBLISH_REQUIRED',
    error: targets[0].message + ' 请取消勾选该平台后再执行其他账号。',
    manualTargets: targets,
  });
}

/* ---------------- 元信息 ---------------- */

app.get('/api/meta', (req, res) => {
  res.json({
    ok: true,
    platforms: PLATFORMS,
    collectPolicy,
    contentScreenshots: { enabled: true, exportFormat: 'xlsx', maxRows: 500 },
    // 视频/封面规格：前端选完文件就能按同一份规则先拦一道，不用等预览往返
    mediaSpecs: mediaSpec.publicSpecs(),
    engine: browser.EXEC,
    dataDir: store.DATA_DIR,
    profilesDir: store.PROFILES_DIR,
    adapters: Object.keys(ADAPTERS).map((id) => ({
      platform: id,
      version: ADAPTERS[id].version || 1,
      label: ADAPTERS[id].label,
      probes: ADAPTERS[id].probes.length,
    })),
    // 版本号读 package.json，避免两处各写一份对不上
    version: (() => {
      try {
        return require('./package.json').version;
      } catch (e) {
        return 'unknown';
      }
    })(),
  });
});

/* ---------------- 账号 ---------------- */

app.get('/api/platform-sync', (req, res) => res.json({ ok: true, accounts: platformSync.status() }));
app.post('/api/platform-sync/refresh', wrap(async (req, res) => {
  const b = req.body || {}, contentType = ['video', 'imageText', 'article'].includes(b.contentType) ? b.contentType : 'video';
  const ids = Array.isArray(b.accountIds) ? b.accountIds.map(String) : store.listAccounts().map(account => account.id);
  if (ids.length > 1000) return res.status(400).json({ ok: false, error: '每次最多查询1000个账号' });
  await platformSync.refresh(ids, contentType);
  res.json({ ok: true, accounts: platformSync.status() });
}));
app.post('/api/distribute/sync-plan', (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.accountIds) ? b.accountIds.map(String) : [];
  const contentType = ['video', 'imageText', 'article'].includes(b.contentType) ? b.contentType : 'video';
  res.json({ ok: true, plan: platformSync.plan(ids, contentType) });
});

const { accountDisplayName } = require('./lib/account-name');
const accountMerge = require('./lib/account-merge');

function decorate(acc) {
  const s = browser.sessionInfo(acc.id);
  const platform = getPlatform(acc.platform);
  const displayName = accountDisplayName(acc);
  return Object.assign({}, acc, {
    // 名称统一走平台昵称，前端不需要各自判断
    nickname: displayName,
    rawNickname: acc.nickname,
    displayName,
    running: !!s,
    session: s,
    platformName: platform ? platform.name : acc.platform,
    platformColor: platform ? platform.color : '#888',
    fingerprintSummary: summarize(acc.fingerprint),
    environment: require('./lib/environment').inspectEnvironment(acc, store.listAccounts()),
    effectiveFingerprint: s && browser.sessions.get(acc.id)?.fingerprint || null,
    versionAligned: !!(s && browser.sessions.get(acc.id)?.versionAligned),
    hasProfile: fs.existsSync(store.profileDir(acc.id)),
    // 星车场走 HTTP API，不存在浏览器登录态可探测：只要 data/xccqc.json 里有邮箱密码就算可用。
    // 其它平台仍用 store 里记录的 loginState（由登录巡检写入）。
    loginState: acc.platform === 'xccqc'
      ? (require('./lib/xccqc').hasCredential() ? 'logged_in' : 'logged_out')
      : acc.loginState,
    summary: store.accountSummary(acc.id),
  });
}

app.get('/api/accounts', (req, res) => {
  const kw = (req.query.q || '').trim().toLowerCase();
  let rows = store.listAccounts().map(decorate);
  if (kw) {
    rows = rows.filter((a) =>
      [a.nickname, a.group, a.note, a.platformName].join(' ').toLowerCase().includes(kw)
    );
  }
  res.json({ ok: true, accounts: rows, mergeEvents: store.listAccountMergeEvents(20) });
});

app.get('/api/accounts/:id', (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const contents = store.listContents({ accountId: acc.id }).slice(0, 200);
  const metrics = store.listMetrics({ accountId: acc.id });
  res.json({ ok: true, account: decorate(acc), contents, metrics });
});

app.post('/api/accounts', (req, res) => {
  const b = req.body || {};
  if (b.overrides && Object.hasOwn(b.overrides, 'seed')) return res.status(400).json({ ok: false, error: '请使用独立的种子字段，不能在指纹覆盖项中修改种子' });
  if (!b.platform || !getPlatform(b.platform)) {
    return res.status(400).json({ ok: false, error: '请选择有效平台' });
  }
  const seed = b.seed && String(b.seed).trim() ? String(b.seed).trim() : require('crypto').randomBytes(6).toString('hex');
  const fp = buildFingerprint(seed, b.overrides || {});
  if (typeof fp.seed !== 'string' || !fp.seed.trim()) return res.status(400).json({ ok: false, error: '指纹种子不能为空' });
  fp.seed = fp.seed.trim();
  if (store.listAccounts().some(a => !a.deleted && a.fingerprint?.seed === fp.seed)) {
    return res.status(409).json({ ok: false, error: '指纹种子已被其他账号使用，请使用新的种子或留空自动生成' });
  }
  const acc = store.createAccount({
    platform: b.platform,
    nickname: '',
    group: b.group,
    note: b.note,
    proxy: b.proxy,
    fingerprint: fp,
  });
  fs.mkdirSync(store.profileDir(acc.id), { recursive: true });
  store.addLog(acc.id, 'create', `新建账号 ${accountDisplayName(acc)}（${getPlatform(b.platform).name}），指纹种子 ${seed}`, 'success');
  res.json({ ok: true, account: decorate(acc) });
});

app.patch('/api/accounts/:id', (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const b = req.body || {};
  if (b.overrides && Object.hasOwn(b.overrides, 'seed')) return res.status(400).json({ ok: false, error: '请使用重新生成指纹的种子字段，不能在覆盖项中修改种子' });
  const patch = {};
  if ((b.proxy !== undefined || b.regenerateFingerprint || b.overrides) && (browser.isRunning(acc.id) || browser.isOpening(acc.id))) {
    return res.status(409).json({ ok: false, error: '请先关闭该账号浏览器，再修改代理或指纹，避免声明值与实际环境不一致' });
  }
  for (const k of ['group', 'note']) if (b[k] !== undefined) patch[k] = String(b[k]);
  if (b.proxy !== undefined) patch.proxy = b.proxy && b.proxy.server ? b.proxy : null;
  // 手工填写的公开主页链接：清空即删除，填了必须能规范成 http(s) 地址
  if (b.homePage !== undefined) {
    const raw = String(b.homePage == null ? '' : b.homePage).trim();
    const url = accountHome.normalizeHomeUrl(raw);
    if (raw && !url) return res.status(400).json({ ok: false, error: '主页链接格式不正确，请填完整网址（以 http:// 或 https:// 开头）' });
    patch.homePage = url || null;
    patch.homePageSource = url ? 'manual' : null;
    patch.homePageAt = url ? new Date().toISOString() : null;
  }
  // 手工指定出口 IP（自动探测不准时兜底）
  if (b.egressIp !== undefined) {
    patch.egressIp = b.egressIp ? String(b.egressIp).trim() : null;
    patch.egressIpSource = 'manual';
    patch.egressIpAt = new Date().toISOString();
  }
  if (b.regenerateFingerprint) {
    const seed = b.seed && String(b.seed).trim() || require('crypto').randomBytes(6).toString('hex');
    patch.fingerprint = buildFingerprint(seed, b.overrides || {});
  } else if (b.overrides) {
    patch.fingerprint = buildFingerprint(acc.fingerprint.seed, b.overrides);
  }
  if (patch.fingerprint) {
    if (typeof patch.fingerprint.seed !== 'string' || !patch.fingerprint.seed.trim()) return res.status(400).json({ ok: false, error: '指纹种子不能为空' });
    patch.fingerprint.seed = patch.fingerprint.seed.trim();
    if (patch.fingerprint.seed !== acc.fingerprint.seed && store.listAccounts().some(a => a.id !== acc.id && !a.deleted && a.fingerprint?.seed === patch.fingerprint.seed)) {
      return res.status(409).json({ ok: false, error: '该指纹种子已用于其他账号，请使用独立种子' });
    }
  }
  const next = store.updateAccount(acc.id, patch);
  res.json({ ok: true, account: decorate(next) });
});

/**
 * 批量解析所选账号的公开主页链接。
 * 规则与来源判定全部收口在 lib/account-home.js：这里只负责取账号、排序、统计缺失，
 * 不在这里拼任何 URL（否则又会出现第二份口径）。
 * 视频号没有公开主页、抖音/头条拿不到 sec_uid / user_token、搜狐易车没有规则 ——
 * 凡按规则算不出链接的账号，用它自己的一条代表作顶上（作品列表在这里注入，按账号懒加载）。
 */
app.post('/api/accounts/home-links', (req, res) => {
  const raw = req.body && req.body.ids;
  const ids = Array.isArray(raw) ? [...new Set(raw.map((x) => String(x || '').trim()).filter(Boolean))] : [];
  if (!ids.length) return res.status(422).json({ ok: false, error: '请先勾选要导出的账号' });
  const byId = new Map(store.listAccounts().map((a) => [a.id, a]));
  const picked = ids.map((id) => byId.get(id)).filter(Boolean);
  const unknownIds = ids.filter((id) => !byId.has(id));
  if (!picked.length) return res.status(404).json({ ok: false, error: '所选账号不存在，请刷新页面后重试' });
  const workCache = new Map();
  const contentLookup = (accountId) => {
    if (!workCache.has(accountId)) workCache.set(accountId, accountId ? store.listContents({ accountId }) : []);
    return workCache.get(accountId);
  };
  const rows = accountHome.buildHomeLinks(picked, undefined, { contentLookup });
  // 前端据此判断"导出前要不要先进浏览器补全"：平台支持探针，且当前还没拿到真主页链接
  // （空 / 作品代替 都算没拿到；规则推导和手工填写不用再探）
  for (const row of rows) {
    row.probeable = homeLinkProbe.PROBE_PLATFORMS.includes(row.platform) && (!row.url || row.source === 'work');
  }
  res.json({
    ok: true,
    rows,
    total: rows.length,
    missing: rows.filter((r) => !r.url).length,
    probeable: rows.filter((r) => r.probeable).length,
    unknownIds,
  });
});

/**
 * 浏览器读取主页链接（单个账号）。
 * 抖音创作者中心只回数字 uid、头条号后台只回纯数字 media_id —— 接口拼不出主页，
 * 只能进账号自己的浏览器把主页点出来（lib/home-link-probe.js）。
 * 探到就写 homePage（homePageSource=probe），手工填写的不会被覆盖。
 */
app.post('/api/accounts/:id/home-link/probe', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const r = await homeLinkProbe.probeAndSave(acc, { headless: req.body && req.body.headless !== false });
  const fresh = store.getAccount(acc.id);
  const row = accountHome.buildHomeLinks([fresh], undefined, {
    contentLookup: (accountId) => store.listContents({ accountId }),
  })[0];
  res.json(Object.assign({ ok: r.ok }, r, { row }));
}));

/**
 * 批量补全：只探「平台支持浏览器读取、且当前来源不是手工/浏览器」的账号。
 * 串行跑（每个账号用自己的浏览器环境，并发会互相抢资源），一次最多 20 个。
 */
app.post('/api/accounts/home-links/probe', wrap(async (req, res) => {
  const raw = req.body && req.body.ids;
  const ids = Array.isArray(raw) ? [...new Set(raw.map((x) => String(x || '').trim()).filter(Boolean))] : [];
  if (!ids.length) return res.status(422).json({ ok: false, error: '请先勾选要补全的账号' });
  if (ids.length > 20) return res.status(422).json({ ok: false, error: '一次最多补全 20 个账号，请分批操作' });
  const byId = new Map(store.listAccounts().map((a) => [a.id, a]));
  const contentLookup = (accountId) => store.listContents({ accountId });
  const picked = ids.map((id) => byId.get(id)).filter(Boolean);
  if (!picked.length) return res.status(404).json({ ok: false, error: '所选账号不存在，请刷新页面后重试' });

  const rows = accountHome.buildHomeLinks(picked, undefined, { contentLookup });
  const rowById = new Map(rows.map((r) => [r.accountId, r]));
  const targets = picked.filter((acc) => {
    if (!homeLinkProbe.PROBE_PLATFORMS.includes(acc.platform)) return false;
    const row = rowById.get(acc.id);
    // 手工填写 / 已经浏览器读过的不用再探
    return !!row && row.source !== 'manual' && row.source !== 'probe';
  });
  const skipped = picked.length - targets.length;

  const results = [];
  for (const acc of targets) {
    const r = await homeLinkProbe.probeAndSave(acc, { headless: req.body && req.body.headless !== false });
    const fresh = store.getAccount(acc.id) || acc;
    const row = accountHome.buildHomeLinks([fresh], undefined, { contentLookup })[0];
    results.push({
      accountId: acc.id,
      nickname: acc.nickname,
      platform: acc.platform,
      ok: !!r.ok && !!r.url,
      url: (row && row.url) || '',
      source: (row && row.source) || '',
      via: r.via || '',
      saved: !!r.saved,
      needLogin: !!r.needLogin,
      reason: r.reason || '',
      attempts: r.attempts || [],
    });
  }

  res.json({
    ok: true,
    total: targets.length,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    skipped,
    results,
    rows: accountHome.buildHomeLinks(picked.map((a) => store.getAccount(a.id) || a), undefined, { contentLookup }),
  });
}));

app.delete('/api/accounts/:id', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  await browser.close(acc.id);
  store.deleteAccount(acc.id);
  if (req.query.purgeProfile === '1') {
    try {
      store.removeProfileDir(acc.id);
    } catch (e) {}
  }
  res.json({ ok: true });
}));

/* ---------------- 浏览器控制 ---------------- */

/**
 * 未登录时把登录页自动切到「扫码登录」标签。
 * 快手（以及同类平台）默认停在「密码登录」，二维码藏在右上角另一个标签里，
 * 打开账号后看到的是一个要填密码的表单，很容易以为没法扫码。
 * 找不到对应标签就原样返回，不影响手动操作。
 */
async function switchToQrTab(page) {
  if (!page || page.isClosed()) return '';
  for (const text of ['扫码登录', '扫一扫登录', '二维码登录', '扫码']) {
    try {
      const loc = page.getByText(text, { exact: false }).first();
      if (!(await loc.count())) continue;
      await loc.click({ timeout: 2500 });
      await page.waitForTimeout(800);
      return text;
    } catch (e) {}
  }
  return '';
}

app.post('/api/accounts/:id/open', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const platform = getPlatform(acc.platform);
  const explicitUrl = req.body && req.body.url;
  const wechatEntry = acc.platform === 'wechat' ? require('./lib/wechat-entry') : null;
  // Resolve from this account's current pages before navigation discards them.
  const existingEntry = wechatEntry
    ? await wechatEntry.resolveContentUrl(browser.sessions.get(acc.id)?.context) : null;
  if (wechatEntry && explicitUrl && !['official-content', 'login'].includes(wechatEntry.classifyUrl(explicitUrl))) {
    return res.status(400).json({ ok: false, error: '公众号账号只能打开微信公众平台登录页或文章列表页' });
  }
  // A pasted backend link supplies the route, never another account's token.
  const target = wechatEntry
    ? (explicitUrl && wechatEntry.classifyUrl(explicitUrl) === 'login' ? wechatEntry.LOGIN_URL : existingEntry.url)
    : explicitUrl || platform.loginUrl;
  const r = await browser.open(acc, { url: target, headless: false });
  let navigation = null;
  if (wechatEntry && r.page) {
    // A fresh login page can redirect to an authenticated home. Build its
    // content URL in memory using only this account's browser context.
    const resolved = await wechatEntry.resolveContentUrl(r.context);
    if (resolved && !resolved.requiresLogin && wechatEntry.classifyUrl(r.page.url()) !== 'official-content') {
      try { await r.page.goto(resolved.url, { waitUntil: 'domcontentloaded', timeout: 30000 }); }
      catch { /* Inspect the actual landing below; never trust a requested URL. */ }
    }
    await r.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    // Sample repeatedly across delayed SPA redirects before reporting success.
    let kind = wechatEntry.classifyUrl(r.page.url());
    for (let sample = 0; sample < 3; sample++) {
      await r.page.waitForTimeout(1000);
      kind = wechatEntry.classifyUrl(r.page.url());
      if (kind === 'mini-program' || kind === 'unknown') break;
    }
    navigation = { ok: kind === 'official-content' || kind === 'login', kind,
      url: wechatEntry.redactUrl(r.page.url()), requiresLogin: kind === 'login' };
    if (!navigation.ok) {
      const error = kind === 'mini-program'
        ? '当前进入了微信小程序页面，未打开公众号后台；请在该账号窗口登录公众号后重试'
        : '未能确认公众号登录页或内容管理页，已保留窗口，请检查实际页面';
      store.addLog(acc.id, 'open', error, 'warn');
      return res.status(502).json({ ok: false, error, navigation });
    }
  }
  store.updateAccount(acc.id, { lastOpenedAt: new Date().toISOString() });
  const displayTarget = wechatEntry ? wechatEntry.redactUrl(target) : target;
  store.addLog(acc.id, 'open', `启动浏览器 → ${displayTarget}`, 'info');
  const login = await browser.checkLogin(acc);
  // 没登录就把二维码摆到眼前（传 {qrcode:false} 可以关掉这个行为）
  let qrTab = '';
  if (login.state !== 'logged_in' && r.page && !(req.body && req.body.qrcode === false)) {
    qrTab = await switchToQrTab(r.page).catch(() => '');
    if (qrTab) store.addLog(acc.id, 'open', `已切到「${qrTab}」标签，扫码即可登录`, 'info');
  }
  /**
   * 已登录的账号不该停在登录页：视频号助手实测 /login.html 在登录态有效时
   * **也不会**自动跳 /platform，用户看到的就是「打不开创作者界面」。
   * 所以这里显式把窗口送到创作者后台首页；只有落到登录页才算登录态真失效。
   */
  let homeNav = null;
  if (login.state === 'logged_in' && !explicitUrl && r.page && platform.homeUrl) {
    homeNav = await enterPlatformHome(r.page, platform).catch(() => null);
    if (homeNav && homeNav.ok) {
      store.addLog(acc.id, 'open', `已登录 → 进入创作者后台 ${homeNav.url}`, 'info');
    } else if (homeNav && homeNav.landedLogin) {
      store.addLog(acc.id, 'open', '打开后台被跳回登录页，登录态已失效，请重新扫码', 'warn');
      // Cookie 还在但平台已经不认：把二维码摆到眼前，省得用户自己找
      if (!qrTab && !(req.body && req.body.qrcode === false)) {
        qrTab = await switchToQrTab(r.page).catch(() => '');
      }
    }
  }
  const patch = {};
  if (['logged_in', 'logged_out', 'unknown'].includes(login.state)) {
    patch.loginState = login.state;
    patch.lastLoginCheckAt = new Date().toISOString();
    patch.loginReason = login.reason || '';
  }
  if (homeNav && homeNav.landedLogin) {
    patch.loginState = 'logged_out';
    patch.loginReason = '打开创作者后台被跳回登录页，登录态已失效，请重新扫码登录';
  }
  if (login.profile) patch.platformProfile = login.profile;
  if (Object.keys(patch).length) store.updateAccount(acc.id, patch);
  const merge = await accountMerge.mergeDuplicates(acc.id);
  // 登录成功的话，稍等页面渲染完再自动补一次"昵称 + 头像"识别（不阻塞本次响应）
  if (login.state === 'logged_in' && !merge.merged) {
    setTimeout(() => {
      require('./lib/profile')
        .fetchProfile(acc)
        .catch(() => {});
    }, 2500);
  }
  res.json(Object.assign({ ok: true, reused: r.reused,
    url: navigation ? navigation.url : target,
    ...(navigation ? { navigation } : {}), login, qrTab, home: homeNav }, accountMerge.responseFields(merge), {
    account: merge.account ? decorate(merge.account) : null,
  }));
}));

app.post('/api/accounts/:id/close', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const closed = await browser.close(acc.id);
  store.addLog(acc.id, 'close', closed ? '关闭浏览器（环境状态已保存）' : '浏览器未在运行', 'info');
  res.json({ ok: true, closed });
}));

app.get('/api/accounts/:id/login', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  // 浏览器没开就先静默拉起一个（读完立刻关），否则用户点"检测登录态"只会得到 unknown
  let tempOpened = false;
  if (!browser.isRunning(acc.id)) {
    try {
      await browser.open(acc, { headless: true });
      tempOpened = true;
    } catch (e) {
      return res.json({ ok: true, login: { state: 'unknown', reason: '启动浏览器失败：' + e.message } });
    }
  }
  const login = await browser.checkLogin(acc);
  const patch = {};
  if (['logged_in', 'logged_out', 'unknown'].includes(login.state)) {
    patch.loginState = login.state;
    patch.lastLoginCheckAt = new Date().toISOString();
    patch.loginReason = login.reason || '';
  }
  if (login.profile) patch.platformProfile = login.profile;
  if (Object.keys(patch).length) store.updateAccount(acc.id, patch);
  const merge = await accountMerge.mergeDuplicates(acc.id);
  if (tempOpened) await browser.close(acc.id).catch(() => {});
  res.json(Object.assign({ ok: true, login }, accountMerge.responseFields(merge), {
    account: merge.account ? decorate(merge.account) : null,
  }));
}));

// 识别登录身份：昵称 / 平台 ID / 头像（头像会下载到本地再返回）
app.post('/api/accounts/:id/profile', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const r = await require('./lib/profile').fetchProfile(acc);
  if (!r.ok) return res.status(502).json({ ok: false, error: r.reason });
  res.json(Object.assign({ ok: true }, r, r.account ? { account: decorate(r.account) } : {}));
}));

app.get('/api/accounts/:id/fingerprint', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const probe = await browser.fingerprintProbe(acc);
  res.json({ ok: true, probe, declared: acc.fingerprint });
}));

/* ---------------- 采集 ---------------- */

app.post('/api/accounts/:id/collect', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const result = await enqueueCollect(acc, { headless: !(req.body && req.body.headless === false) });
  res.json(Object.assign({ ok: result.ok }, result));
}));

// 按需搜索：只在用户搜索时向平台逐页取数，命中即入库（不做全量翻页）
app.post('/api/accounts/:id/fetch-search', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const b = req.body || {};
  const q = String(b.q || b.keyword || '').trim();
  if (!q) return res.status(400).json({ ok: false, error: '请输入搜索关键词' });
  const result = await searchAccount(acc, { q, maxPages: b.maxPages, limit: b.limit });
  res.json(Object.assign({ ok: result.ok }, result));
}));

app.post('/api/accounts/:id/seed-demo', (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const preset = demo.PRESETS.find((p) => p.platform === acc.platform) || demo.PRESETS[0];
  demo.seedAccount(Object.assign({}, preset, { nickname: acc.nickname }), { withData: true });
  res.json({ ok: true });
});

app.post('/api/demo/reset', wrap(async (req, res) => {
  await browser.closeAll();
  demo.resetAll();
  res.json({ ok: true });
}));

// 只删示例账号，保留真实账号
app.post('/api/demo/purge', wrap(async (req, res) => {
  const r = demo.purgeDemoAccounts();
  res.json(Object.assign({ ok: true }, r));
}));

/* ---------------- 出口 IP 与分组 ---------------- */

// 探测单个账号的出口 IP（走账号自己的代理，等价于浏览器真实出口）
app.post('/api/accounts/:id/probe-ip', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const ipmod = require('./lib/ip');
  const r = await ipmod.probeEgressIp(acc);
  if (!r.ok) {
    store.addLog(acc.id, 'ip', '出口 IP 探测失败：' + r.reason, 'error');
    return res.status(502).json({ ok: false, error: r.reason });
  }
  const patch = {
    egressIp: r.ip,
    egressIpAt: new Date().toISOString(),
    egressIpSource: r.source,
    egressIpRegion: r.region || '',
  };
  store.updateAccount(acc.id, patch);
  store.addLog(
    acc.id,
    'ip',
    `出口 IP ${r.ip}（${r.source === 'proxy' ? '代理' : '直连'}）${r.region ? ' · ' + r.region : ''}`,
    'info'
  );
  res.json(Object.assign({ ok: true }, patch));
}));

// 批量探测：串行跑，避免同时打回显服务被限流
app.post('/api/accounts/probe-ip-all', wrap(async (req, res) => {
  const ipmod = require('./lib/ip');
  const list = store.listAccounts();
  const results = [];
  for (const acc of list) {
    const r = await ipmod.probeEgressIp(acc);
    if (r.ok) {
      store.updateAccount(acc.id, {
        egressIp: r.ip,
        egressIpAt: new Date().toISOString(),
        egressIpSource: r.source,
        egressIpRegion: r.region || '',
      });
      results.push({
        id: acc.id,
        nickname: accountDisplayName(acc),
        platform: acc.platform,
        ok: true,
        ip: r.ip,
        region: r.region || '',
        source: r.source,
      });
    } else {
      results.push({ id: acc.id, nickname: accountDisplayName(acc), platform: acc.platform, ok: false, error: r.reason });
    }
  }
  const probed = results.filter((x) => x.ok).length;
  store.addLog(null, 'ip', `批量探测出口 IP：${probed}/${list.length} 成功`, probed === list.length ? 'success' : 'info');
  res.json({ ok: true, total: list.length, probed, results });
}));

// 同名账号跨平台分组；保留旧路由，出口 IP 不再作为分组键
app.get('/api/ip-groups', (req, res) => {
  const ipmod = require('./lib/ip');
  const list = store.listAccounts().map((a) => decorate(a));
  const groups = ipmod.groupByAccountName(list);
  res.json({
    ok: true,
    total: list.length,
    probed: list.filter((a) => a.egressIp).length,
    groupBy: 'account-name',
    groups,
  });
});

// IP 备注（给 IP 起个人类可读的名字，如「公司出口」）
app.post('/api/ip-labels', wrap(async (req, res) => {
  const b = req.body || {};
  const labels = store.setIpLabel(b.ip, b.label);
  res.json({ ok: true, labels });
}));

/* ---------------- 内容与流量 ---------------- */

require('./lib/content-screenshot-routes').installContentScreenshotRoutes(app, { store, enqueueCollect });
require('./lib/xccqc-live-routes').installXccqcLiveRoutes(app, wrap);

// 单条内容详情（爆款列表点击展开用）
app.get('/api/contents/:id', (req, res) => {
  const d = store.load();
  const c = (d.contents || []).find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ ok: false, error: '内容不存在' });
  const acc = (d.accounts || []).find((a) => a.id === c.accountId);
  const platform = getPlatform(c.platform);
  res.json({
    ok: true,
    content: Object.assign({}, c, {
      accountName: acc ? accountDisplayName(acc) : '已删除账号',
      platformName: platform ? platform.name : c.platform,
    }),
    account: acc ? decorate(acc) : null,
  });
});

app.get('/api/contents', (req, res) => {
  const rows = store.listContents({
    q: req.query.q,
    accountId: req.query.accountId,
    platform: req.query.platform,
    from: req.query.from,
    to: req.query.to,
  });
  res.json({ ok: true, total: rows.length, contents: rows.slice(0, 500) });
});

app.get('/api/analytics', (req, res) => {
  const days = Math.min(Number(req.query.days || 30), 90);
  const accounts = store.listAccounts();
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

  const byDate = new Map();
  const byPlatform = {};
  let totals = { views: 0, likes: 0, comments: 0, shares: 0, fans: 0 };
  let derived = false;

  for (const a of accounts) {
    const platform = getPlatform(a.platform);
    let m = store.listMetrics({ accountId: a.id, from: since });

    // 真实采集只有"作品级"数据，没有平台侧的日粒度曲线：
    // 这种情况按发布日把作品指标聚合出来，保证看板有数可看（粉丝增量无法反推，记 0）
    if (!m.length) {
      const rows = store.listContents({ accountId: a.id, from: since });
      if (rows.length) {
        const byDay = new Map();
        for (const c of rows) {
          const day = String(c.publishedAt || '').slice(0, 10);
          if (!day) continue;
          const cur = byDay.get(day) || { date: day, views: 0, likes: 0, comments: 0, shares: 0, fans: 0, derived: true };
          cur.views += Number(c.stats.views) || 0;
          cur.likes += Number(c.stats.likes) || 0;
          cur.comments += Number(c.stats.comments) || 0;
          cur.shares += Number(c.stats.shares) || 0;
          byDay.set(day, cur);
        }
        m = Array.from(byDay.values());
        if (m.length) derived = true;
      }
    }

    const p = (byPlatform[a.platform] = byPlatform[a.platform] || {
      platform: a.platform,
      name: platform ? platform.name : a.platform,
      color: platform ? platform.color : '#888',
      views: 0,
      fans: 0,
      accounts: 0,
    });
    p.accounts++;
    for (const row of m) {
      const d = byDate.get(row.date) || { date: row.date, views: 0, likes: 0, comments: 0, shares: 0, fans: 0 };
      d.views += row.views || 0;
      d.likes += row.likes || 0;
      d.comments += row.comments || 0;
      d.shares += row.shares || 0;
      d.fans += row.fans || 0;
      byDate.set(row.date, d);
      totals.views += row.views || 0;
      totals.likes += row.likes || 0;
      totals.comments += row.comments || 0;
      totals.shares += row.shares || 0;
      totals.fans += row.fans || 0;
      p.views += row.views || 0;
      p.fans += row.fans || 0;
    }
  }

  const series = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  const top = store
    .listContents({ from: since })
    .sort((a, b) => (b.stats.views || 0) - (a.stats.views || 0))
    .slice(0, 8);

  res.json({
    ok: true,
    days,
    totals,
    series,
    platforms: Object.values(byPlatform),
    top,
    accountCount: accounts.length,
    derived,
    running: browser.sessions.size,
  });
});

/* ---------------- 日志 ---------------- */

app.get('/api/logs', (req, res) => {
  res.json({ ok: true, logs: store.listLogs(Number(req.query.limit || 60)) });
});

/* ---------------- 一键分发 ---------------- */

const multer = require('multer');
const { runJob, PARSE_MODE } = require('./lib/publish');
const { confirmItem } = require('./lib/job-finalize');

const UPLOAD_DIR = path.join(store.DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const uploadLifecycle = require('./lib/upload-lifecycle').createUploadLifecycle({
  uploadDir: UPLOAD_DIR,
  isReferenced: filename => uploadCleanup.references().has(path.resolve(filename).toLowerCase()),
});
const uploadCleanup = require('./lib/upload-cleanup').createUploadCleanup({
  store, uploadDir: UPLOAD_DIR,
  isBusy: () => uploadLifecycle.isBusy() || (store.load().jobs || []).some(job => ['pending', 'queued', 'running'].includes(job.status)),
});

app.get('/api/storage/cleanup', wrap(async (req, res) => res.json(await uploadCleanup.status())));
app.get('/api/storage/persistence', (req, res) => res.json({ ok: true, persistence: store.persistenceStatus() }));
app.patch('/api/storage/cleanup', wrap(async (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ ok: false, error: '请指定是否启用自动清理' });
  uploadCleanup.configure({ enabled: req.body.enabled });
  res.json(await uploadCleanup.status());
}));
app.post('/api/storage/cleanup/run', wrap(async (req, res) => {
  await uploadCleanup.run();
  res.json(await uploadCleanup.status());
}));
app.post('/api/storage/cleanup/plan', wrap(async (req, res) => {
  res.json({ ok: true, plan: await uploadCleanup.run({ dryRun: true }) });
}));

// 注意：不用 multer 的 dest 简写——那样落盘文件没有扩展名，
// Playwright 的 setInputFiles 会按扩展名推断 MIME，没扩展名会被平台的文件框拒收
const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(fixOriginalName(file.originalname) || '') || '';
    const filename = Date.now() + '-' + require('crypto').randomBytes(4).toString('hex') + ext;
    try {
      if (!uploadLifecycle.track(req, path.join(UPLOAD_DIR, filename))) throw Error('无法登记本次上传文件');
      cb(null, filename);
    }
    catch (error) { cb(error); }
  },
});
const upload = multer({ storage: uploadStorage, fileFilter: uploadSafety.fileFilter, limits: { fileSize: 1024 * 1024 * 1024 } });

// 任务截图/素材静态访问：前端结果表可以直接预览"现场截图"
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '1h', setHeaders: uploadSafety.staticHeaders }));

// 账号头像（识别登录身份时下载到本地，避免平台 CDN 防盗链导致裂图）
const AVATAR_DIR = path.join(store.DATA_DIR, 'avatars');
fs.mkdirSync(AVATAR_DIR, { recursive: true });
app.use('/avatars', express.static(AVATAR_DIR, { maxAge: '1h' }));

// multipart 的文件名按 latin1 解码，中文会变乱码；能还原就还原
function fixOriginalName(name) {
  if (!name) return '';
  if (/[\u0080-\u00ff]/.test(name) && !/[\u4e00-\u9fa5]/.test(name)) {
    try {
      const t = Buffer.from(name, 'latin1').toString('utf8');
      if (t.indexOf('\ufffd') < 0) return t;
    } catch (e) {}
  }
  return name;
}

const multipartFields = upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'cover', maxCount: 1 },
  // 操作台把封面拆成两个槽：竖版（9:16）给抖音/视频号等，横版（16:9）给 B 站/微博等
  { name: 'coverPortrait', maxCount: 1 },
  { name: 'coverLandscape', maxCount: 1 },
  { name: 'images', maxCount: 20 }, // 图文分发：一次最多 20 张
]);

const COVER_FIELDS = { portrait: 'coverPortrait', landscape: 'coverLandscape' };

function uploadFields(req, res, next) {
  uploadLifecycle.begin(req, res);
  if (['/api/distribute/preview', '/api/distribute/media'].includes(req.path)) uploadLifecycle.cleanupPreview(req);
  multipartFields(req, res, error => {
    uploadLifecycle.capture(req);
    if (error) {
      uploadLifecycle.cleanupPreview(req); uploadLifecycle.complete(req);
      return res.status(error.status || 400).json({ ok: false, error: error.message });
    }
    uploadSafety.validateUploads(req).then(() => require('./lib/image-upload').normalizeImageUploads(req)).then(() => {
      uploadLifecycle.complete(req); next();
    }).catch(error => {
      uploadLifecycle.cleanupPreview(req); uploadLifecycle.complete(req);
      res.status(error.status || 422).json({ ok: false, error: error.status ? error.message : '图片自动缩小失败：' + error.message });
    });
  });
}

function fileInfo(file) {
  if (!file) return null;
  return {
    name: fixOriginalName(file.originalname) || file.filename,
    sizeMB: Math.round((file.size / 1048576) * 10) / 10,
    path: file.path,
    ...(file.imageResize ? { imageResize: file.imageResize } : {}),
  };
}

function pickFile(req, field) {
  const rows = req.files && req.files[field];
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

const wordUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 0 },
  fileFilter(req, file, cb) {
    cb(/\.docx?$/i.test(fixOriginalName(file.originalname)) ? null : Object.assign(new Error('请选择Word文档（.docx）'), { status: 415 }), true);
  },
}).single('document');
app.post('/api/article/import-word', (req, res, next) => {
  wordUpload(req, res, error => {
    if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : error.status || 400).json({ ok: false,
      error: error.code === 'LIMIT_FILE_SIZE' ? 'Word文档不能超过25MB，请拆分后导入' : error.message });
    next();
  });
}, wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: '请选择或拖入Word文档' });
  const result = await require('./lib/word-import-worker').convertWord(req.file.buffer, fixOriginalName(req.file.originalname));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...result });
}));

function requestArticleBlocks(req, images, desc, raw = req.body && req.body.articleBlocks) {
  try { return parseArticleBlocks(raw, images, desc); }
  catch (error) { uploadLifecycle.cleanupPreview(req); throw error; }
}

/* ---------------- 视频 / 封面规格校验 ----------------
 * 规则本体在 public/media-spec-core.js（前端加载同一份），这里只负责
 * "把上传文件探成参数 → 按目标平台逐个判 → 汇总成可直接展示的错误清单"。
 */

/** multer 文件 + 前端上报的元数据 → 媒体描述（分辨率/时长/方向/描述语） */
function mediaInfo(file, role, client) {
  if (!file) return null;
  if (file.previewDescriptor) return file.previewDescriptor;
  const d = mediaSpec.describeFile(file, role, client);
  if (!d) return null;
  const base = fileInfo(file);
  return Object.assign({}, base, {
    width: d.width,
    height: d.height,
    durationSec: d.durationSec,
    orientation: d.orientation,
    ratio: d.ratio,
    description: d.description,
    format: d.format,
    probed: d.source,
  });
}

/**
 * 读请求里的视频 / 封面（竖版 + 横版两个槽），并按每个目标账号所属平台逐个校验。
 * 每个平台只判"它真正会收到的那张封面"——竖版平台拿竖版，横版平台拿横版，
 * 规则在 public/cover-resolve.js，与发布引擎共用。
 * @returns {{video:object|null, cover:object|null, covers:object, route:object, rows:Array, errors:Array, warnings:Array}}
 */
function validateMediaForAccounts(req, body, accountIds) {
  const b = body || {};
  const client = mediaSpec.parseClientMeta(b);
  const route = parseCoverRoute(b.coverRoute);
  const videoFile = pickFile(req, 'video');
  const video = mediaInfo(videoFile, 'video', client.video);

  const covers = {};
  for (const slot of Object.keys(COVER_FIELDS)) {
    const file = pickFile(req, COVER_FIELDS[slot]);
    if (!file) continue;
    const info = mediaInfo(file, 'cover', (client.covers && client.covers[slot]) || null);
    if (info) covers[slot] = info;
  }
  const hasCovers = Object.keys(covers).length > 0;
  // 兼容单封面调用（老的 /api/distribute/* 带 cover 参数）
  const legacyCover = mediaInfo(pickFile(req, 'cover'), 'cover', client.cover);

  const core = mediaSpec.core;
  const accounts = (accountIds || [])
    .map((id) => store.getAccount(id))
    .filter(Boolean);

  const rows = [];
  if (!accounts.length) {
    // 还没选账号：只跑跨平台通用规格，不推断平台封面展示位
    const r = core.validateMedia({ video, cover: legacyCover, covers: hasCovers ? covers : undefined, route, platforms: [] });
    rows.push({ accountId: '', platform: '', platformName: '通用', errors: r.errors, warnings: r.warnings });
  } else {
    for (const acc of accounts) {
      const p = getPlatform(acc.platform);
      const r = core.validateMedia({
        video,
        cover: legacyCover,
        covers: hasCovers ? covers : undefined,
        route,
        platforms: [{ id: acc.platform, name: p ? p.name : acc.platform }],
      });
      rows.push({
        accountId: acc.id,
        platform: acc.platform,
        platformName: p ? p.name : acc.platform,
        errors: r.errors,
        warnings: r.warnings,
        spec: core.specSummary(acc.platform),
        coverSlot: hasCovers ? (r.assignments[acc.platform] || {}).slot || '' : '',
      });
    }
  }

  const errors = [];
  const warnings = [];
  for (const row of rows) {
    (row.errors || []).forEach((e) => errors.push(e));
    (row.warnings || []).forEach((w) => warnings.push(w));
  }
  return {
    video,
    cover: legacyCover || covers.portrait || covers.landscape || null,
    covers,
    hasCovers,
    route,
    rows,
    errors,
    warnings,
    client,
  };
}

/** 分平台封面槽位的人为指定：{ [platformId]: 'portrait'|'landscape' }，非法值直接丢掉 */
function parseCoverRoute(raw) {
  if (!raw) return {};
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [pid, slot] of Object.entries(obj)) {
      if (slot === 'portrait' || slot === 'landscape') out[String(pid)] = slot;
    }
    return out;
  } catch (e) {
    return {};
  }
}

/** 校验失败时清掉本次上传的临时文件，避免素材目录堆垃圾 */
function discardUploads(req) {
  for (const field of ['video', 'cover', 'coverPortrait', 'coverLandscape', 'images']) {
    const rows = (req.files && req.files[field]) || [];
    for (const f of rows) {
      if (!f || !f.path) continue;
      try { fs.unlinkSync(f.path); } catch (e) {}
      if (f.imageResize && f.imageResize.originalPath) {
        try { fs.unlinkSync(f.imageResize.originalPath); } catch (e) {}
      }
    }
  }
}

/** 取多文件字段（图文分发的 images） */
function pickFiles(req, field) {
  const rows = req.files && req.files[field];
  return Array.isArray(rows) ? rows.map(fileInfo) : [];
}

/** 解析分平台微调：{ [platform]: {title,desc,topics} }，容错非法 JSON */
function parseOverrides(raw) {
  if (!raw) return {};
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [pid, v] of Object.entries(obj)) {
      if (!v || typeof v !== 'object') continue;
      const row = {};
      if (v.title != null) row.title = String(v.title);
      if (v.desc != null) row.desc = String(v.desc);
      if (Array.isArray(v.topics)) row.topics = v.topics.map(String);
      else if (typeof v.topics === 'string') row.topics = v.topics.split(/[,，\s]+/).filter(Boolean);
      if (Object.keys(row).length) out[pid] = row;
    }
    return out;
  } catch (e) {
    return {};
  }
}

/** 解析 accountIds：前端传的是 JSON 数组字符串，容错掉"逗号分隔"的旧写法 */
function parseAccountIds(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  const text = String(raw).trim();
  try {
    const arr = JSON.parse(text);
    if (Array.isArray(arr)) return arr.map(String).filter(Boolean);
  } catch (e) {}
  return text.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
}

function parseTopicsInput(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((t) => String(t).trim()).filter(Boolean);
  return String(raw).split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean);
}

/** 预览用的内容适配：优先走 lib/adapt.js，模块缺失或抛错时退回原始文案 */
/**
 * 预演用的适配封装
 * opts.contentType = 'video' | 'imageText'；opts.overrides = 该平台的手工微调
 *
 * 注意：lib/adapt.js 的 overrides 只认「数值型规则」（title 会被当成 titleMax），
 * 所以文字微调必须先合并进 base，再把 {} 传给 adapt，否则界面上保存的微调等于没生效。
 */
function mergeOverrideText(base, ov) {
  const o = ov || {};
  const merged = Object.assign({}, base);
  if (o.title != null && String(o.title) !== '') merged.title = String(o.title);
  if (o.desc != null && String(o.desc) !== '') merged.desc = String(o.desc);
  if (Array.isArray(o.topics) && o.topics.length) merged.topics = o.topics.map(String);
  return merged;
}

function adaptForPreview(base, platformId, platformName, opts) {
  const o = opts || {};
  const merged = mergeOverrideText(base, o.overrides);
  const platform = getPlatform(platformId);
  const typeLabel = o.contentType === 'imageText' ? '图文' : o.contentType === 'article' ? '文章' : '视频';
  const rule = platform && platform.publish && (o.contentType === 'imageText' || o.contentType === 'article' ? platform.publish[o.contentType] : platform.publish);
  if (typeLabel && !(rule && rule.url)) {
    return {
      platform: platformId, platformName: platformName || platformId,
      title: merged.title, desc: merged.desc, topics: merged.topics, cover: merged.cover,
      supported: false, blocked: true,
      warnings: [{ level: 'error', message: `当前尚未接入${platformName || platformId}的${typeLabel}分发，请选择已接入的内容类型` }],
      charCount: { title: String(merged.title || '').length, desc: String(merged.desc || '').length },
    };
  }
  try {
    const adapter = require('./lib/adapt');
    if (o.contentType === 'article' && adapter && typeof adapter.adaptArticle === 'function') {
      const plat = getPlatform(platformId);
      const r = adapter.adaptArticle(merged, plat || platformId, {});
      if (r && typeof r === 'object') return r;
    }
    if (o.contentType === 'imageText' && adapter && typeof adapter.adaptImageText === 'function') {
      // 注意：adaptImageText 只有在传「平台对象」时才会用 publish.imageText 规则，
      // 传字符串 id 会降级成视频规则并加 warn，所以这里必须取平台对象
      const plat = getPlatform(platformId);
      const r = adapter.adaptImageText(merged, plat || platformId, {});
      if (r && typeof r === 'object') {
        return Object.assign({ supported: !!(plat && plat.publish && plat.publish.imageText) }, r);
      }
    }
    if (adapter && typeof adapter.adapt === 'function') {
      const r = adapter.adapt(merged, platformId, {});
      if (r && typeof r === 'object') {
        // 视频内容投给图文预演时，说明该平台没配图文规则
        if (o.contentType === 'imageText') {
          r.supported = false;
          r.warnings = (r.warnings || []).concat([
            { level: 'error', message: '该平台尚未配置图文发布规则，请改用视频分发' },
          ]);
          r.blocked = true;
        }
        return r;
      }
    }
  } catch (e) {}
  return {
    platform: platformId,
    platformName: platformName || platformId,
    title: merged.title,
    desc: merged.desc,
    topics: merged.topics,
    cover: merged.cover,
    warnings: [{ level: 'warn', message: '适配模块未就绪，已直接使用原始标题与文案' }],
    blocked: false,
    supported: o.contentType !== 'imageText',
    titleTruncated: false,
    descTruncated: false,
    charCount: { title: String(merged.title || '').length, desc: String(merged.desc || '').length },
  };
}

// 平台识别：从一段文字里认出是哪个平台（粘贴分享链接/口令的场景）
app.post('/api/accounts/detect', wrap(async (req, res) => {
  const text = String((req.body && req.body.text) || '').trim();
  if (!text) return res.status(400).json({ ok: false, error: '请输入要识别的文本或链接' });
  let detect;
  try {
    detect = require('./lib/detect');
  } catch (e) {
    return res.status(503).json({ ok: false, error: '平台识别模块未就绪' });
  }
  const fn = detect.detectPlatform || detect.detect;
  if (typeof fn !== 'function') return res.status(503).json({ ok: false, error: '平台识别模块未就绪' });
  const result = await fn(text);
  res.json(Object.assign({ ok: true }, result));
}));

// 接口嗅探：在账号自己的浏览器环境里打开某个页面，把它发出的 JSON 请求抓回来。
// 用于校准采集/发布适配器（平台改接口时先跑这个看真实请求，而不是靠猜）。
app.get('/api/accounts/:id/sniff', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const platform = getPlatform(acc.platform);
  const target = String(req.query.url || (platform && platform.contentUrl) || platform.loginUrl);
  const waitMs = Math.min(Math.max(Number(req.query.wait || 9000), 2000), 40000);
  const filter = String(req.query.filter || '').trim();

  let tempOpened = false;
  if (!browser.isRunning(acc.id)) {
    try {
      await browser.open(acc, { headless: true });
      tempOpened = true;
    } catch (e) {
      return res.status(409).json({ ok: false, error: '启动浏览器失败：' + e.message });
    }
  }
  const sess = browser.sessions.get(acc.id);
  if (!sess) return res.status(409).json({ ok: false, error: '账号浏览器不可用' });
  const ctx = sess.context;
  const page = ctx.pages()[0] || (await ctx.newPage());

  const hits = [];
  const onResp = async (r) => {
    try {
      const ct = String(r.headers()['content-type'] || '').toLowerCase();
      if (!ct.includes('json')) return;
      const u = r.url();
      if (/\.(png|jpe?g|webp|css|js|woff2?|svg)(\?|$)/.test(u)) return;
      if (filter && !u.includes(filter)) return;
      let body = '';
      try {
        body = (await r.text()).slice(0, 400);
      } catch (e) {}
      hits.push({ url: u, status: r.status(), body: body.replace(/\s+/g, ' ') });
    } catch (e) {}
  };
  ctx.on('response', onResp);
  let title = '';
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(waitMs);
    title = await page.title();
  } catch (e) {
    // 打不开也返回已抓到的内容
  } finally {
    ctx.off('response', onResp);
  }

  // 同路径只留一条，响应体更短，便于人眼扫
  const seen = new Set();
  const unique = [];
  for (const h of hits) {
    const key = h.url.split('?')[0] + '|' + h.status;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(h);
  }
  if (tempOpened) await browser.close(acc.id).catch(() => {});

  res.json({ ok: true, target, finalUrl: page.url(), title, total: hits.length, unique: unique.length, hits: unique });
}));
// 分发预演：只算"每个平台会变成什么样"，不启动浏览器
/* ================= 待发布收件箱 =================
   素材由人在小程序里手动选择文件后提交，落进收件箱；页面确认后再走 /api/distribute/run。
   这里只负责收取、编辑、丢弃；发布动作复用现有分发链路，不重复实现。 */

function inboxFileInfo(file) {
  if (!file) return null;
  return {
    name: fixOriginalName(file.originalname) || file.filename,
    sizeMB: Math.round((file.size / 1048576) * 10) / 10,
    path: file.path,
    url: '/uploads/' + path.basename(file.path),
    ...(file.imageResize ? { imageResize: file.imageResize } : {}),
  };
}

// A retry may upload the same thumbnail again. Keep referenced files and remove only this request's unused copies.
function discardUnusedInboxUploads(req, item) {
  const retained = new Set();
  for (const file of [item.video, item.cover, ...(item.images || [])].filter(Boolean)) {
    for (const filename of [file.path, file.imageResize?.originalPath].filter(Boolean)) retained.add(path.resolve(filename));
  }
  for (const file of Object.values(req.files || {}).flat()) {
    for (const filename of [file.path, file.imageResize?.originalPath].filter(Boolean)) {
      const resolved = path.resolve(filename);
      if (path.dirname(resolved) !== path.resolve(UPLOAD_DIR) || retained.has(resolved)) continue;
      try { fs.unlinkSync(resolved); } catch (e) {}
    }
  }
}

/** 「视频未落盘 / 图片本地没有」这类提示只用于进度展示，不该混进正文 */
const { stripMediaNotes } = require('./lib/inbox-media');

function parseMediaHint(raw) {
  if (!raw) return {};
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    return {};
  }
}

app.get('/api/inbox', (req, res) => {
  const rows = store.listInbox({
    status: req.query.status,
    sourceChat: req.query.sourceChat,
    limit: Math.min(Number(req.query.limit) || 200, 500),
  });
  res.json({
    ok: true,
    total: rows.length,
    pending: rows.filter((x) => x.status === 'pending').length,
    items: rows,
  });
});

/* ---------- 收件箱接收状态：仅手动上传 ----------
   微信聊天记录的自动采集（启动/定时/转发触发/按日期回补）已整体移除，
   这里只剩「最近一次手动上传」的接收记录，不再有任何扫描或采集入口。 */
const wechatSync = () => require('./lib/wechat-sync');

app.get('/api/wechat-sync', (req, res) => {
  try {
    res.json({ ok: true, sync: wechatSync().status() });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 自动采集相关入口统一显式拒绝，避免旧页面/旧脚本以为还能触发采集
function wechatAutoSyncRemoved(res) {
  return res.status(410).json({
    ok: false,
    code: 'WECHAT_AUTO_SYNC_REMOVED',
    error: '微信聊天记录自动采集已移除：请在小程序里手动选择目标文件后提交上传',
  });
}

app.post('/api/wechat-sync/run', (req, res) => wechatAutoSyncRemoved(res));
app.get('/api/wechat-sync/chats', (req, res) => wechatAutoSyncRemoved(res));
app.patch('/api/wechat-sync', (req, res) => wechatAutoSyncRemoved(res));

app.get('/api/inbox/:id', (req, res) => {
  const item = store.getInboxItem(req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: '收件箱条目不存在' });
  res.json({ ok: true, item });
});

// 收件箱唯一入口：小程序里手动选择文件后提交（multipart）。
// 手动上传没有微信消息 ID，这里生成一个唯一值；带上 uploadId 时沿用它，方便客户端重试去重。
// 建档之后的处理（去重合并、编辑、选账号、分发）与改造前完全一致。
app.post('/api/inbox', uploadFields, wrap(async (req, res) => {
  const b = req.body || {};
  // sourceMsgId 只由微信采集端提供；小程序手动上传带的是 uploadId（可选，用于重试去重）
  const explicitMsgId = String(b.sourceMsgId || '').trim();
  const uploadId = String(b.uploadId || '').trim();
  const manualUpload = !explicitMsgId;
  const sourceMsgId = explicitMsgId || uploadId
    || 'manual-' + Date.now() + '-' + require('crypto').randomBytes(4).toString('hex');

  const sourceChatHash = String(b.sourceChatHash || '');
  const existing = store.findInboxItem(sourceChatHash, sourceMsgId);
  if (existing) {
    if (['wechat', 'manual'].includes(existing.source) && !['pending', 'editing'].includes(existing.status)) {
      discardUnusedInboxUploads(req, existing);
      return res.json({ ok: true, duplicate: true, item: existing });
    }
    // 旧条目落库时视频可能还没落盘；这次采到了就把它补进去，不用重新建条目
    const upVideo = inboxFileInfo(pickFile(req, 'video'));
    const upCover = inboxFileInfo(pickFile(req, 'cover'));
    const upImages = (req.files && req.files.images ? req.files.images : []).map(inboxFileInfo);
    const ups = {};
    const hints = parseMediaHint(b.mediaHint);
    const nextHints = Object.assign({}, existing.mediaHint, hints);
    // Replace only an untouched old record-card placeholder after its contents become readable.
    const wasForwardPlaceholder = existing.mediaHint?.forward?.pending ||
      (!existing.mediaHint?.forward && existing.contentType === 'article' && existing.desc === existing.title);
    if (hints.forward && !hints.forward.pending && wasForwardPlaceholder && existing.status === 'pending' &&
        !existing.video && !(existing.images || []).length) {
      ups.title = String(b.title || '').slice(0, 200);
      ups.desc = stripMediaNotes(String(b.desc || '')).slice(0, 20000);
      ups.topics = parseTopicsInput(b.topics);
      ups.contentType = ['article', 'imageText'].includes(b.contentType) ? b.contentType : 'video';
      ups.messageText = String(b.messageText || '').slice(0, 20000);
      ups.note = String(b.notes || '').slice(0, 2000);
    }
    if (upVideo && !existing.video) {
      ups.video = upVideo;
      ups.contentType = 'video';
    }
    if (existing.source === 'wechat') {
      const { imageId, betterImage, mergeImages } = require('./lib/inbox-images');
      const merged = mergeImages(existing.images, upImages, existing.mediaHint, hints);
      if (hints.forward && Array.isArray(hints.imageOrder)) {
        const order = new Map(hints.imageOrder.map((id, index) => [id, index]));
        merged.sort((a, b) => (order.get(imageId(a)) ?? Infinity) - (order.get(imageId(b)) ?? Infinity));
      }
      if (hints.imageUpgrade && existing.mediaHint?.imageChecked) {
        const oldPending = existing.mediaHint.imageUpgrade?.messageIds || [];
        const remaining = (hints.imageUpgrade.messageIds || []).filter(id => !(existing.images || []).some(image =>
          imageId(image) === id && !oldPending.includes(id) && merged.includes(image)));
        if (remaining.length) nextHints.imageUpgrade = { messageIds: remaining };
        else delete nextHints.imageUpgrade;
      }
      if (merged.length !== (existing.images || []).length || merged.some((image, i) => image !== existing.images[i])) ups.images = merged;
      const followsDefaultCover = hints.forward && hints.coverMessageId &&
        imageId(existing.cover) === existing.mediaHint?.coverMessageId && hints.coverMessageId !== existing.mediaHint.coverMessageId;
      if (upCover && (!existing.cover || followsDefaultCover || (imageId(upCover) && imageId(upCover) === imageId(existing.cover) &&
          betterImage(existing.cover, upCover, existing.mediaHint, hints)))) ups.cover = upCover;
      // A previously selected cover follows the upgraded image only when its message UID matches.
      if (!ups.cover && existing.cover && imageId(existing.cover)) {
        const replacement = merged.find(image => imageId(image) === imageId(existing.cover));
        if (replacement && betterImage(existing.cover, replacement, existing.mediaHint, hints)) ups.cover = replacement;
      }
      if (hints.imageChecked && !hints.imageUpgrade) delete nextHints.imageUpgrade;
      if (hints.forward && !hints.coverPending) delete nextHints.coverPending;
      if (JSON.stringify(nextHints) !== JSON.stringify(existing.mediaHint || {})) ups.mediaHint = nextHints;
    } else {
      if (upCover && !existing.cover) ups.cover = upCover;
      if (upImages.length && !(existing.images || []).length) ups.images = upImages;
    }
    if (Object.keys(ups).length) {
      if (ups.desc === undefined) ups.desc = stripMediaNotes(existing.desc);
      if (ups.note === undefined) ups.note = [stripMediaNotes(existing.note), ...require('./lib/inbox-media').mediaNotes(b.notes)].filter(Boolean).join('\n');
      ups.mediaHint = nextHints;
      if (ups.video || existing.video) delete ups.mediaHint.video;
      const upgraded = store.updateInboxItem(existing.id, ups);
      discardUnusedInboxUploads(req, upgraded);
      store.addLog('', 'inbox.receive', '已更新素材：' + (upgraded.title || upgraded.id), 'info');
      return res.json({ ok: true, duplicate: true, upgraded: true, item: upgraded });
    }
    discardUnusedInboxUploads(req, existing);
    return res.json({ ok: true, duplicate: true, item: existing });
  }

  const rawType = String(b.contentType || 'video').trim();
  const contentType = rawType === 'imageText' || rawType === 'article' ? rawType : 'video';
  const images = (req.files && req.files.images ? req.files.images : []).map(inboxFileInfo);

  const desc = stripMediaNotes(String(b.desc || '')).slice(0, 20000);
  const articleBlocks = requestArticleBlocks(req, images, desc);
  const item = store.createInboxItem({
    source: String(b.source || (manualUpload ? 'manual' : 'wechat')),
    sourceChat: String(b.sourceChat || (manualUpload ? '手动上传' : '')),
    sourceChatHash,
    sourceMsgId,
    receivedAt: String(b.receivedAt || '') || new Date().toISOString(),
    contentType,
    title: String(b.title || '').slice(0, 200),
    // 采集端已经不再把提示写进正文；这里再兜一次，兼容旧版脚本推上来的数据
    desc,
    articleBlocks,
    topics: parseTopicsInput(b.topics),
    video: inboxFileInfo(pickFile(req, 'video')),
    cover: inboxFileInfo(pickFile(req, 'cover')),
    images,
    messageText: String(b.messageText || '').slice(0, 20000),
    links: String(b.links || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 20),
    accountIds: parseAccountIds(b.accountIds),
    note: String(b.notes || b.note || '').slice(0, 2000),
    mediaHint: parseMediaHint(b.mediaHint),
  });

  wechatSync().noteUpload([item], { source: item.source });
  store.addLog('', 'inbox.receive', '收到待发布内容：' + (item.title || item.sourceChat || item.id), 'info');
  res.json({ ok: true, item });
}));

// 人工编辑；只允许改白名单字段（store 层已做过滤）
app.patch('/api/inbox/:id', wrap(async (req, res) => {
  const patch = req.body || {};
  const current = store.getInboxItem(req.params.id);
  if (!current) return res.status(404).json({ ok: false, error: '收件箱条目不存在' });
  if (patch.articleBlocks !== undefined || current.articleBlocks) {
    patch.articleBlocks = requestArticleBlocks(req, patch.images || current.images || [], patch.desc ?? current.desc,
      patch.articleBlocks === undefined ? current.articleBlocks : patch.articleBlocks);
  }
  if (patch.topics !== undefined) patch.topics = parseTopicsInput(patch.topics);
  if (patch.accountIds !== undefined) patch.accountIds = parseAccountIds(patch.accountIds);
  const item = store.updateInboxItem(req.params.id, patch);
  if (!item) return res.status(404).json({ ok: false, error: '收件箱条目不存在' });
  res.json({ ok: true, item });
}));

// 补素材：条目建好之后又补了视频/图片，走这里补进去（同时清掉「未落盘」提示）
app.post('/api/inbox/:id/media', uploadFields, wrap(async (req, res) => {
  const item = store.getInboxItem(req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: '收件箱条目不存在' });
  if (item.status === 'submitted' || item.status === 'discarded') {
    return res.status(409).json({ ok: false, error: '条目已提交或已丢弃，不再补素材' });
  }

  const video = inboxFileInfo(pickFile(req, 'video'));
  const cover = inboxFileInfo(pickFile(req, 'cover'));
  const images = (req.files && req.files.images ? req.files.images : []).map(inboxFileInfo);

  const hint = Object.assign({}, item.mediaHint || {});
  const patch = {};
  if (video) {
    patch.video = video;
    if (item.contentType !== 'video') patch.contentType = 'video';
    delete hint.video;
  }
  if (cover) patch.cover = cover;
  if (images.length) patch.images = (item.images || []).concat(images);
  if (video || images.length) {
    patch.mediaHint = hint;
    patch.desc = stripMediaNotes(item.desc);
    patch.note = stripMediaNotes(item.note);
  }

  const updated = store.updateInboxItem(req.params.id, patch);
  if (video || images.length) {
    store.addLog('', 'inbox.media', '已补齐素材：' + (updated.title || updated.id), 'info');
  }
  res.json({ ok: true, item: updated, filled: { video: !!video, images: images.length } });
}));

app.post('/api/inbox/:id/discard', wrap(async (req, res) => {
  const item = store.updateInboxItem(req.params.id, { status: 'discarded' });
  if (!item) return res.status(404).json({ ok: false, error: '收件箱条目不存在' });
  res.json({ ok: true, item });
}));

app.delete('/api/inbox/:id', wrap(async (req, res) => {
  const item = store.getInboxItem(req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: '收件箱条目不存在' });
  // Files may also belong to task history or another draft. The retention worker
  // checks all current references before eventually removing unused material.
  store.deleteInboxItem(req.params.id);
  res.json({ ok: true });
}));

const previewMediaCache = require('./lib/preview-media').createPreviewMediaCache();

app.post('/api/distribute/media', uploadFields, wrap(async (req, res) => {
  const client = mediaSpec.parseClientMeta(req.body || {});
  const files = {};
  for (const [field, uploads] of Object.entries(req.files || {})) {
    files[field] = uploads.map(file => {
      const row = { ...file };
      if (field !== 'images') {
        const slot = field === 'coverPortrait' ? 'portrait' : field === 'coverLandscape' ? 'landscape' : '';
        row.previewDescriptor = mediaInfo(file, field === 'video' ? 'video' : 'cover',
          field === 'video' ? client.video : slot ? client.covers?.[slot] : client.cover);
      }
      return row;
    });
  }
  res.json({ ok: true, mediaId: previewMediaCache.put(files) });
}));

function previewUploads(req, res, next) {
  if (!req.is('application/json')) return uploadFields(req, res, next);
  if (!req.body?.mediaId) { req.files = {}; return next(); }
  const files = previewMediaCache.get(req.body.mediaId);
  if (!files) return res.status(409).json({ ok: false, code: 'PREVIEW_MEDIA_EXPIRED', error: '预览素材缓存已过期，请重新预览' });
  req.files = files; next();
}

app.post('/api/distribute/preview', previewUploads, wrap(async (req, res) => {
  const b = req.body || {};
  const accountIds = parseAccountIds(b.accountIds);
  if (!accountIds.length) return res.status(400).json({ ok: false, error: '请至少选择一个账号' });

  const rawType = String(b.contentType || 'video').trim();
  const contentType = rawType === 'imageText' || rawType === 'article' ? rawType : 'video';
  const contentLabel = CONTENT_TYPE_LABELS[contentType] || '视频';
  const overrides = parseOverrides(b.overrides);
  const syncPlan = platformSync.plan(accountIds, contentType);
  const videoFile = pickFile(req, 'video');
  const coverFile = pickFile(req, 'cover');
  const images = pickFiles(req, 'images');
  const articleBlocks = contentType === 'article' ? requestArticleBlocks(req, images, b.desc || '') : null;

  // 视频分发：先按目标平台统一校验视频与封面（尺寸/比例/方向/体积/时长）
  const media = contentType === 'video'
    ? validateMediaForAccounts(req, b, accountIds)
    : { video: null, cover: null, covers: {}, hasCovers: false, route: {}, rows: [], errors: [], warnings: [] };
  const content = {
    title: String(b.title || ''),
    desc: String(b.desc || ''),
    topics: parseTopicsInput(b.topics),
    cover: fileInfo(coverFile) || media.cover || null,
    covers: media.hasCovers ? media.covers : null,
    coverRoute: media.route,
    images,
    articleBlocks,
  };
  const mediaRowOf = (accId) => media.rows.find((r) => r.accountId === accId) || { errors: [], warnings: [] };

  const items = [];
  for (const accId of accountIds) {
    const acc = store.getAccount(accId);
    const platform = acc ? getPlatform(acc.platform) : null;
    if (!acc || !platform) {
      items.push({
        accountId: accId,
        accountName: acc ? accountDisplayName(acc) : '账号已删除',
        platform: acc ? acc.platform : '',
        platformName: platform ? platform.name : '未知平台',
        title: content.title,
        desc: content.desc,
        topics: content.topics,
        cover: content.cover,
        warnings: [{ level: 'error', message: '账号不存在或该平台未支持分发' }],
        blocked: true,
        charCount: { title: content.title.length, desc: content.desc.length },
      });
      continue;
    }
    // 这个平台实际会用哪张封面：预览卡片上要看到和真正执行时一致的东西
    const picked = media.hasCovers ? coverResolve.resolve(media.covers, platform.id, media.route) : null;
    // 内容形态能力：不支持的平台不给"换个文案就能发"的错觉，直接标成不支持
    const contentSupported = supportsContentType(platform, contentType);
    const adapted = adaptForPreview(
      picked && picked.cover ? Object.assign({}, content, { cover: picked.cover }) : content,
      platform.id,
      platform.name,
      {
        contentType,
        overrides: overrides[platform.id] || {},
      }
    );
    // 规格问题并进 warnings（level=error），卡片沿用既有的标红 + 跳过逻辑
    const mRow = mediaRowOf(acc.id);
    const mediaWarns = (mRow.errors || []).map((e) => ({
      level: 'error',
      message: '[' + e.type + '] ' + e.reason + ' → ' + e.fix,
    }));
    const manualPublishing = platform.publishingMode === 'manual';
    const capabilityWarns = contentSupported
      ? []
      : [{ level: 'error', message: `${platform.name}不支持${contentLabel}发布，请取消勾选该平台` }];
    const mergedWarnings = capabilityWarns.concat(adapted.warnings || [], mediaWarns,
      manualPublishing ? [{ level: 'warn', message: platform.publishingNotice }] : []);
    items.push({
      accountId: acc.id,
      accountName: accountDisplayName(acc),
      platform: platform.id,
      platformName: platform.name,
      manualPublishing,
      publishingNotice: manualPublishing ? platform.publishingNotice : '',
      title: adapted.title,
      desc: adapted.desc,
      topics: adapted.topics,
      cover: picked && picked.cover ? picked.cover : adapted.cover,
      coverSlot: picked ? picked.slot : '',
      coverSlotName: picked && picked.slot ? coverResolve.SLOT_META[picked.slot].name : '',
      coverFallback: picked ? picked.fallback : false,
      images: adapted.images || null,
      limits: adapted.limits || null, // 前端据此显示「x / 上限」字数
      warnings: mergedWarnings,
      warningsFromAdapt: adapted.warnings || [],
      mediaErrors: mRow.errors || [],
      mediaWarnings: mRow.warnings || [],
      blocked: !contentSupported || !!adapted.blocked || (mRow.errors || []).length > 0,
      support: contentSupported,
      unsupported: !contentSupported,
      hasOverride: !!overrides[platform.id],
      charCount: adapted.charCount != null ? adapted.charCount : { title: String(adapted.title || '').length, desc: String(adapted.desc || '').length },
    });
  }

  res.json({
    ok: true,
    contentType,
    video: media.video || fileInfo(videoFile),
    cover: media.cover || fileInfo(coverFile),
    covers: media.hasCovers ? media.covers : null,
    coverRoute: media.route || {},
    media: { video: media.video, cover: media.cover, covers: media.hasCovers ? media.covers : null },
    mediaErrors: media.errors,
    mediaWarnings: media.warnings,
    mediaOk: media.errors.length === 0,
    images,
    items,
    articleBlocks,
    syncPlan,
  });
}));

// 建任务并异步跑：请求立刻返回 jobId，前端靠 GET /api/jobs/:id 轮询进度
app.post('/api/distribute/run', uploadFields, wrap(async (req, res) => {
  const b = req.body || {};
  const requestedAccountIds = parseAccountIds(b.accountIds);
  if (!requestedAccountIds.length) return res.status(400).json({ ok: false, error: '请至少选择一个账号' });

  const rawType = String(b.contentType || 'video').trim();
  const contentType = rawType === 'imageText' || rawType === 'article' ? rawType : 'video';
  const contentLabel = CONTENT_TYPE_LABELS[contentType] || '视频';

  // 内容形态能力：不支持的平台在建任务前就剔除（例：视频号不能发图文）。
  // 全部不支持时直接拒绝，避免建出一个注定失败的任务；账号已删除的保持原样（仍会记进任务）。
  const skippedAccounts = [];
  const accountIds = requestedAccountIds.filter((accId) => {
    const acc = store.getAccount(accId);
    const platform = acc ? getPlatform(acc.platform) : null;
    if (!platform || supportsContentType(platform, contentType)) return true;
    skippedAccounts.push({
      accountId: accId,
      accountName: accountDisplayName(acc),
      platform: platform.id,
      platformName: platform.name,
      reason: `不支持${contentLabel}`,
    });
    return false;
  });
  if (!accountIds.length) {
    discardUploads(req);
    const names = [...new Set(skippedAccounts.map((x) => x.platformName))].join('、');
    return res.status(422).json({
      ok: false,
      code: 'CONTENT_TYPE_UNSUPPORTED',
      error: `所选账号都不支持${contentLabel}发布：${names}。请切换内容类型或改选其他平台`,
      unsupported: skippedAccounts,
    });
  }
  if (skippedAccounts.length) {
    store.addLog('', 'distribute', `已自动跳过 ${skippedAccounts.length} 个不支持${contentLabel}的账号`, 'info');
  }

  const manualTargets = manualPublishingTargets(accountIds);
  if (manualTargets.length) return rejectManualPublishing(req, res, manualTargets);
  if (platformSync.checking(accountIds)) return res.status(409).json({ ok: false, error: '正在查询所选账号同步关系，请等待查询完成后发送' });
  const syncPlan = platformSync.plan(accountIds, contentType);
  platformSync.assertPlan(syncPlan);

  // mode 白名单：只接受三种；同时容忍前端可能传的别名（confirm → fill，auto → submit）
  const MODE_ALIAS = { preview: 'preview', fill: 'fill', submit: 'submit', confirm: 'fill', auto: 'submit', '待确认': 'fill', '自动提交': 'submit' };
  const rawMode = String(b.mode || 'fill').trim();
  const mode = MODE_ALIAS[rawMode];
  if (!mode) {
    return res.status(400).json({ ok: false, error: '不支持的执行模式：' + rawMode + '（可选 preview / fill / submit）' });
  }

  const overrides = parseOverrides(b.overrides);
  const videoFile = pickFile(req, 'video');
  const images = pickFiles(req, 'images');
  const articleBlocks = contentType === 'article' ? requestArticleBlocks(req, images, b.desc || '') : null;

  if (contentType === 'video' && !videoFile) {
    return res.status(400).json({ ok: false, error: '请先选择要分发的视频文件' });
  }
  if (contentType === 'imageText' && !images.length) {
    return res.status(400).json({ ok: false, error: '图文分发至少需要选择 1 张图片' });
  }
  if (contentType === 'article') {
    if (!String(b.title || '').trim()) return res.status(400).json({ ok: false, error: '文章标题不能为空' });
    if (!String(b.desc || '').trim()) return res.status(400).json({ ok: false, error: '文章正文不能为空' });
  }

  // 无时区输入按北京时间解释；无效定时必须拦下，不能意外立即发布。
  let scheduledAt;
  try { scheduledAt = require('./lib/schedule-time').parseScheduledAt(b.scheduledAt); }
  catch (error) { return res.status(400).json({ ok: false, error: error.message }); }

  /* 统一规格校验：视频与封面校验体积等硬规格，封面展示位差异仅给出适配提示，
   * 任一条不过就直接 422 拒绝建任务 —— 上传动作本身不会发生，平台也不会收到半成品。 */
  let videoMeta = null;
  let coverMeta = null;
  let covers = null;
  let coverRoute = {};
  let mediaWarnings = [];
  if (contentType === 'video') {
    const media = validateMediaForAccounts(req, b, accountIds);
    videoMeta = media.video;
    coverMeta = media.cover;
    covers = media.hasCovers ? media.covers : null;
    coverRoute = media.route;
    if (media.errors.length) {
      discardUploads(req);
      return res.status(422).json({
        ok: false,
        code: 'MEDIA_SPEC_MISMATCH',
        error: '视频/封面规格不符合目标平台要求，已阻止发送：' + mediaSpec.core.summarize({ errors: media.errors }, 200),
        errors: media.errors,
        media: { video: media.video, cover: media.cover, covers },
        byPlatform: media.rows.map((r) => ({
          accountId: r.accountId,
          platform: r.platform,
          platformName: r.platformName,
          errors: r.errors,
        })),
      });
    }
    mediaWarnings = media.warnings;
  }

  const content = {
    title: String(b.title || ''),
    desc: String(b.desc || ''),
    topics: parseTopicsInput(b.topics),
    contentType,
    video: videoMeta || fileInfo(videoFile),
    // cover 保留"主封面"给旧代码 / 详情页兜底；covers 才是按平台分发的那两份
    cover: coverMeta || fileInfo(pickFile(req, 'cover')),
    covers,
    coverRoute,
    images,
    overrides,
    articleBlocks,
    // 规格校验的提示项存档：任务详情里能看到"为什么这条能发但有风险"
    mediaWarnings,
  };

  const now = new Date().toISOString();
  const items = accountIds.map((accId) => {
    const acc = store.getAccount(accId);
    const platform = acc ? getPlatform(acc.platform) : null;
    // 每个账号执行时用哪张封面，在建任务时就定下来，任务详情里可直接核对
    const picked = covers && platform ? coverResolve.resolve(covers, platform.id, coverRoute) : null;
    return {
      accountId: accId,
      accountName: acc ? accountDisplayName(acc) : '账号已删除',
      platform: acc ? acc.platform : '',
      platformName: platform ? platform.name : '未知平台',
      coverSlot: picked ? picked.slot : '',
      status: 'pending',
      message: scheduledAt ? '等待定时触发' : '等待执行',
      steps: [],
      screenshot: null,
      at: now,
    };
  });

  const job = store.createJob({
    title: content.title || (content.video && content.video.name) || (images[0] && images[0].name) || '未命名内容',
    mode,
    status: scheduledAt ? 'scheduled' : 'pending',
    scheduledAt,
    contentType,
    content,
    items,
    nativeSyncEnabled: true,
    syncRequestedAccountIds: accountIds.slice(),
    syncPlan,
  });

  // 图文与视频走不同执行器；定时任务交给调度器，不在这里跑
  const runner =
    contentType === 'imageText'
      ? require('./lib/publish-image').runImageJob
      : contentType === 'article'
        ? require('./lib/publish-article').runArticleJob
        : runJob;
  if (!scheduledAt) {
    // 关键：绝不能 await，否则大文件上传与多账号处理会把请求挂到超时
    setImmediate(() => {
      runner(job.id).catch((e) => console.error('[distribute] 任务执行失败', job.id, e && e.message));
    });
  }

  res.json({ ok: true, jobId: job.id, scheduledAt, contentType, mode, skippedAccounts, syncPlan });
}));

// 视频号：取某条作品的分享短链。
// 走账号自己的浏览器环境（Cookie/UA/代理），等价于在页面上点「分享」，不用任何第三方解析。
app.post('/api/contents/:id/share-link', wrap(async (req, res) => {
  const db = store.load();
  const c = (db.contents || []).find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ ok: false, error: '内容不存在' });
  const acc = store.getAccount(c.accountId);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  if (c.platform !== 'channels') {
    return res.status(400).json({ ok: false, error: '分享链接目前只支持微信视频号' });
  }
  const share = require('./lib/share');
  const r = await share.getShareLink(acc, { objectId: c.extId, objectNonce: c.nonceId });
  if (r.ok) {
    // 回写，下次直接复用，不用再取
    c.shareUrl = r.shortUrl;
    if (!c.nonceId && r.objectNonce) c.nonceId = r.objectNonce;
    store.save();
  }
  res.json(Object.assign({ ok: r.ok }, r));
}));

// 按 objectId 取分享链接（不依赖库里已有记录）
app.post('/api/accounts/:id/share-link', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const b = req.body || {};
  const objectId = String(b.objectId || b.extId || '').trim();
  if (!objectId) return res.status(400).json({ ok: false, error: '请提供作品 ID（objectId）' });
  const share = require('./lib/share');
  const r = await share.getShareLink(acc, { objectId, objectNonce: b.objectNonce, scene: b.scene });
  res.json(Object.assign({ ok: r.ok }, r));
}));

/* ---------------- 腾讯文档归档 ---------------- */
// 控制台页面关闭 = 这一轮发布做完了，记下此刻作为归档分界线；
// 真正的写入由 scripts/sync-tencent-docs.js 执行（需要宿主注入的腾讯文档票据）。
const tencentSync = require('./lib/tencent-sync');

app.get('/api/tencent-sync/status', (req, res) => {
  res.json(Object.assign({ ok: true }, tencentSync.status()));
});

app.post('/api/tencent-sync/close', (req, res) => {
  const at = tencentSync.markClosed((req.body || {}).at);
  res.json(Object.assign({ ok: true, closedAt: at }, tencentSync.status()));
});

app.get('/api/jobs', (req, res) => {
  const jobs = store.listJobs(20);
  // 汇总一份全局计数，前端不用自己累加
  const summary = { total: jobs.length, success: 0, failed: 0, need_confirm: 0, auto_confirm: 0, pending: 0, skipped: 0 };
  jobs.forEach((j) => {
    const c = j.counts || {};
    summary.success += c.success || 0;
    summary.failed += c.failed || 0;
    summary.need_confirm += c.need_confirm || 0;
    summary.auto_confirm += c.auto_confirm || 0;
    summary.pending += c.pending || 0;
    summary.skipped += c.skipped || 0;
  });
  res.json({ ok: true, jobs, summary });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在' });
  res.json({ ok: true, job: Object.assign({}, job, {
    items: (job.items || []).map((item) => Object.assign({}, item, {
      accountName: accountDisplayName(store.getAccount(item.accountId)),
    })),
  }) });
});

// 重试：把失败的条目重置回 pending 再跑一遍；已成功的条目不动（避免二次发布）
app.post('/api/jobs/:id/retry', wrap(async (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在' });
  const b = req.body || {};
  const only = b.accountId ? String(b.accountId) : '';
  if (only && (job.items || []).some(item => item.accountId === only && item.syncFromAccountId)) {
    return res.status(409).json({ ok: false, code: 'PLATFORM_SYNC_COVERED', error: '该账号由源平台同步，请先核对同步结果，不能直接重发' });
  }
  if (['pending', 'queued', 'running', 'scheduled'].includes(job.status)) {
    return res.status(409).json({ ok: false, error: '任务仍在执行或等待执行，请结束后再重试' });
  }
  const targets = (job.items || []).filter((it) =>
    !it.syncFromAccountId && ['failed', 'skipped'].includes(it.status) && (!only || it.accountId === only));
  if (!targets.length) return res.status(400).json({ ok: false, error: '没有可重试的账号' });
  if (targets.some(item => item.syncSubmitAttemptedAt)) {
    return res.status(409).json({ ok: false, code: 'PLATFORM_SYNC_UNCERTAIN', error: '该账号已尝试提交，可能已触发平台同步；请先核对两端作品结果，不能自动重发' });
  }

  const manualTargets = manualPublishingTargets(targets.map(it => it.accountId));
  if (manualTargets.length) return rejectManualPublishing(req, res, manualTargets);

  for (const it of targets) {
    store.updateJobItem(job.id, it.accountId, {
      status: 'pending',
      message: '等待重试',
      steps: [],
      screenshot: null,
    });
  }
  store.updateJob(job.id, { status: 'pending', finishedAt: null, error: null, nativeSyncEnabled: true,
    syncRequestedAccountIds: (job.items || []).map(item => item.accountId) });

  // 图文任务要回到图文执行器
  const jobType = job.contentType || (job.content && job.content.contentType) || 'video';
  const retryRunner =
    jobType === 'imageText'
      ? require('./lib/publish-image').runImageJob
      : jobType === 'article'
        ? require('./lib/publish-article').runArticleJob
        : runJob;
  setImmediate(() => {
    retryRunner(job.id).catch((e) => console.error('[distribute] 重试失败', job.id, e && e.message));
  });

  res.json({ ok: true, count: targets.length });
}));

// 删除任务记录：只清历史，不碰账号、操作日志，也不动平台上已发布的作品。
// 状态还是"执行中"的（多半是进程被杀后留下的僵记录）默认拒一次，前端确认后带 force=1 强删 -
// 否则那些错误残留的记录永远删不掉，正是这个接口存在的理由。
app.delete('/api/jobs/:id', wrap(async (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在或已被删除' });
  const force = ['1', 'true', 'yes'].includes(String(req.query.force || '').toLowerCase());
  // 定时任务删除 = 取消排期，属于正常操作，不拦
  const active = ['pending', 'queued', 'running'].includes(job.status);
  if (active && !force) {
    return res.status(409).json({
      ok: false,
      active: true,
      error: '这条任务的状态仍是「执行中」，可能只是进程中断留下的残留记录。确认没有窗口在跑后可以强制删除。',
    });
  }
  const removed = store.deleteJob(job.id);
  if (!removed) return res.status(404).json({ ok: false, error: '任务不存在或已被删除' });
  console.log('[distribute] 已删除任务记录', job.id, job.status, force ? '(force)' : '');
  res.json({ ok: true, id: job.id, status: job.status, forced: !!(active && force) });
}));

// 批量清理已结束的任务记录（保留执行中/队列中的，避免引擎还在回写的记录被摘掉）
app.delete('/api/jobs', wrap(async (req, res) => {
  const scope = String(req.query.scope || 'finished');
  if (scope !== 'finished') {
    return res.status(400).json({ ok: false, error: '只支持 scope=finished（清理已结束的任务）' });
  }
  const removed = store.deleteFinishedJobs();
  console.log('[distribute] 已清理已结束任务', removed, '条');
  res.json({ ok: true, removed });
}));

/**
 * 人工收口：`need_confirm` 与人工修好的 `failed` 都是"引擎已经退出、等人在保留窗口里接手"
 * 的终态，而引擎不会再回查那个窗口 —— 所以人处理完之后必须有一个信号把条目收敛成 success，
 * 否则状态会永远停在「待确认」。这里就是那个信号（不改 platformStatus，不重传视频）。
 *
 * 自动核验（lib/auto-confirm.js）走的是同一段逻辑，只是 source 记为 auto；
 * 所以正常情况下这里已经很少被调用，只作为"自动核验也不确定"时的兜底。
 */
app.post('/api/jobs/:id/items/:accountId/confirm', wrap(async (req, res) => {
  const b = req.body || {};
  const accountId = String(req.params.accountId);
  const platformStatus = ['success', 'reviewing', 'unknown'].includes(b.platformStatus) ? b.platformStatus : '';

  const r = confirmItem(req.params.id, accountId, {
    source: 'manual',
    message: b.message || '人工确认已完成（在保留的平台窗口里手动处理）',
    platformStatus,
    stepName: '人工确认',
    stepDetail: '在保留的平台窗口里手动完成上传/发布后点「确认已完成」',
  });
  if (!r.ok) return res.status(r.code || 400).json({ ok: false, error: r.error });

  store.addLog(accountId, 'publish',
    '人工确认已完成 · ' + ((r.item && (r.item.platformName || r.item.platform)) || '未知平台'), 'success');
  res.json({ ok: true, item: r.item, jobStatus: r.jobStatus });
}));

// 定时队列状态（前端显示"队列中 N 个"）
app.get('/api/scheduler/status', (req, res) => {
  let running = false;
  try {
    running = require('./lib/scheduler').isRunning();
  } catch (e) {}
  res.json({
    ok: true,
    running,
    scheduled: typeof store.countScheduled === 'function' ? store.countScheduled() : 0,
  });
});

/* ---------------- 登录态巡检 ---------------- */

// 巡检状态：哪些账号在线、上次什么时候查的、掉线的有哪些
app.get('/api/account-watch', (req, res) => {
  res.json(accountWatch.status());
});

// 立即巡检（异步启动，前端轮询 /api/account-watch 拿结果）
// 串行执行 9 个账号要 1-2 分钟，同步等待会让请求超时，所以这里只负责点火
app.post('/api/account-watch/run', wrap(async (req, res) => {
  const body = req.body || {};
  const accountIds = Array.isArray(body.accountIds) && body.accountIds.length ? body.accountIds.map(String) : null;
  if (accountWatch.status().running) return res.status(409).json({ ok: false, error: '上一轮巡检还在执行，稍后再试' });
  accountWatch.tick({ accountIds, trigger: 'manual', force: true })
    .catch((e) => console.error('[account-watch] 手动巡检失败：', e.message));
  res.json({ ok: true, started: true, status: accountWatch.status() });
}));

// 巡检配置：开关 / 间隔 / 平台范围
app.post('/api/account-watch/config', wrap(async (req, res) => {
  const config = accountWatch.writeConfig(req.body || {});
  res.json({ ok: true, config, status: accountWatch.status() });
}));

/* ---------------- 全局异常兜底 ---------------- */
// Node 15+ 遇到未捕获的 promise rejection 会直接退出进程，服务凭空消失、用户只看到"打不开了"，
// 日志里什么都没有。这里兜住并打印，让它可查。
// unhandledRejection：多数是某处 promise 忘了 catch，进程状态仍然可信，只记录不退出。
process.on('unhandledRejection', (reason, promise) => {
  const message = reason && reason.message ? reason.message : String(reason);
  console.error('[fatal] 未处理的 Promise 拒绝：' + message);
  if (reason && reason.stack) console.error(reason.stack);
});
// uncaughtException：栈已经不可信，先尽力把内存里的库落盘，再以非零码退出。
process.on('uncaughtException', (error) => {
  console.error('[fatal] 未捕获异常：' + (error && error.message));
  if (error && error.stack) console.error(error.stack);
  try { store.flush(); console.error('[fatal] 已尝试把当前数据落盘'); }
  catch (e) { console.error('[fatal] 落盘也失败了：' + e.message); }
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 1000).unref();
});

/* ---------------- 启动 ---------------- */

const server = app.listen(PORT, '127.0.0.1', () => {
  // 凭据文件里是明文密码，启动时补一次权限收紧（修复历史上被继承成 Authenticated Users 可读）
  try { require('./lib/xccqc').hardenCredentialFile(); } catch (e) { console.warn('[init] 凭据权限收紧失败：' + e.message); }
  uploadCleanup.start();
  platformSync.start();
  for (const job of store.load().jobs || []) if (['pending', 'queued', 'running', 'scheduled'].includes(job.status) && !job.nativeSyncEnabled) {
    store.updateJob(job.id, { nativeSyncEnabled: true, syncRequestedAccountIds: (job.items || []).map(item => item.accountId) });
  }
  const accountCount = store.listAccounts().length;
  if (accountCount === 0 && process.env.AH_NO_SEED !== '1') {
    try {
      demo.seedAll();
      console.log('[init] 已生成 5 个示例账号与示例数据（可在界面上一键清空）');
    } catch (e) {
      console.error('[init] 示例数据生成失败', e.message);
    }
  }
  // Reconcile persisted tasks before any worker can open an account browser.
  const manualPublishing = require('./lib/manual-publishing').reconcile();
  if (manualPublishing.items || manualPublishing.backgroundTasks) {
    console.log('  人工发布 已转交 ' + manualPublishing.items + ' 个旧条目，停止 ' + manualPublishing.backgroundTasks + ' 个后台回查');
  }
  require('./lib/auto-share').start();
  // 发布后自动核验：把"已点发布但状态没识别出来"的条目按作品列表自动收口，不再等人工点确认
  try {
    require('./lib/auto-confirm').start();
    console.log('  自动确认 已启用（每 20s 核对一次待确认条目的作品列表）');
  } catch (e) {
    console.log('  自动确认 未启用（' + e.message + '）');
  }
  // 定时发布调度器：到期任务自动执行（模块缺失时不阻塞启动）
  let sched = null;
  try {
    sched = require('./lib/scheduler');
    const started = sched.start({ intervalMs: 30000 });
    const queued = typeof store.countScheduled === 'function' ? store.countScheduled() : 0;
    console.log('  定时发布 ' + (started ? '已启用（每 30s 检查，队列 ' + queued + ' 个）' : '已在运行'));
  } catch (e) {
    console.log('  定时发布 未启用（' + e.message + '）');
  }

  // 登录态巡检：视频号这类"Cookie 还在但服务端已失效"的掉线，只能靠接口复核发现
  try {
    const started = accountWatch.start();
    const watchStatus = accountWatch.status();
    const platformNames = watchStatus.platforms.map((id) => (getPlatform(id) || {}).name || id).join(' / ');
    console.log('  登录巡检 ' + (started
      ? '已启用（每 ' + Math.round(watchStatus.intervalMs / 60000) + ' 分钟检查 ' + platformNames + '，共 ' + watchStatus.accounts.length + ' 个账号）'
      : watchStatus.enabled ? '已在运行' : '已关闭（可在账号页开启）'));
  } catch (e) {
    console.log('  登录巡检 未启用（' + e.message + '）');
  }

  // 素材接收：微信聊天记录的自动采集已移除，启动阶段不再扫描任何微信数据
  console.log('  素材接收 仅手动上传（微信聊天记录不会自动采集）');

  console.log('');
  console.log('  账号管理平台已启动');
  console.log('  ────────────────────────────────');
  console.log('  控制台   http://127.0.0.1:' + PORT);
  console.log('  数据目录 ' + store.DATA_DIR);
  console.log('  浏览器   ' + (browser.EXEC ? browser.EXEC.kind + ' → ' + browser.EXEC.path : '未找到（请设置 AH_CHROME_PATH）'));
  console.log('');
});

async function shutdown() {
  platformSync.stop();
  accountWatch.stop();
  uploadCleanup.stop();
  require('./lib/auto-share').stop();
  try {
    require('./lib/auto-confirm').stop();
  } catch (e) {}
  console.log('\n[exit] 正在关闭所有账号浏览器…');
  try {
    require('./lib/scheduler').stop();
  } catch (e) {}
  await browser.closeAll();
  let exitCode = 0;
  try { store.flush(); }
  catch (error) { exitCode = 1; console.error('[exit] 数据保存失败，请保留现有数据库和备份：', error.message); }
  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode), 2500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
