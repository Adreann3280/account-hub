'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const store = require('./lib/store');
const browser = require('./lib/browser');
const { collectAccount, searchAccount, ADAPTERS } = require('./lib/collect');
const { policy: collectPolicy } = require('./lib/collect-policy');
const { createCollectEngine } = require('./lib/collect-engine');
const mediaCrawler = require('./lib/media-crawler');
const collectEngine = createCollectEngine({ dataDir: store.DATA_DIR });
const enqueueCollect = require('./lib/collect-queue').createCollectQueue((acc, opts) => {
  const engine = (opts && opts.engine) || collectEngine.get();
  if (engine === 'mediacrawler') return mediaCrawler.collectAccount(acc, opts);
  return opts.screenshotContent
    ? require('./lib/content-screenshots').captureContentScreenshot(opts.screenshotContent, { signal: opts.signal })
    : collectAccount(acc, opts);
});
const { PLATFORMS, getPlatform, supportsContentType, CONTENT_TYPE_LABELS } = require('./lib/platforms');
const { buildFingerprint, summarize } = require('./lib/fingerprint');
const demo = require('./lib/demo');
const mediaSpec = require('./lib/media-spec');
const { parseArticleBlocks } = require('./lib/article-layout');
// 封面分槽规则：与服务端、发布引擎共用同一份（public/cover-resolve.js）
const coverResolve = require('./public/cover-resolve');
const { enterPlatformHome } = require('./lib/publish-entry');
const platformSync = require('./lib/platform-sync');
// 平台同步关联关系：账号管理界面手工维护，分发时据此跳过同步目标账号
const associations = require('./lib/associations');
const accountWatch = require('./lib/account-watch');
// 24 小时登录到期：到点直接判失效，不等巡检复核（视频号服务端 session 上限）
const loginTtl = require('./lib/login-ttl');
const accountHome = require('./lib/account-home');
const homeLinkProbe = require('./lib/home-link-probe');
// 专有平台（星车场这类走 HTTP 接口的内部后台）：默认不进一键分发，需在 /proprietary.html 显式勾选
const proprietary = require('./lib/proprietary');

const app = express();
const PORT = Number(process.env.AH_PORT || 5178);

const uploadSafety = require('./lib/upload-safety');
app.use('/api', uploadSafety.localRequestsOnly);
app.use('/api', (req, res, next) => {
  const persistence = store.persistenceStatus?.();
  if (persistence?.lastError) res.setHeader('X-AccountHub-Storage-Error', encodeURIComponent(persistence.lastError.message));
  next();
});
// PS 导出允许前端把合成好的图（dataURL）回传落盘，比全局 2MB 大得多；必须在全局
// 解析器之前挂，否则请求体先被 2MB 拦掉（body-parser 见到已解析的 body 会跳过）。
app.use('/api/ps/export', express.json({ limit: '48mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// 路由里抛出的异常统一在这里收口。响应已经发出去（比如下载/流式输出中途失败）时
// 不能再写第二次响应，只留一行日志。
const wrap = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((e) => {
    // 兼容 throw '字符串' / throw undefined 这类非 Error 抛出
    const message = e && e.message ? String(e.message) : String(e);
    if (res.headersSent) return console.error('[api] 响应已发出后报错', req.method, req.originalUrl, message, e);
    console.error('[api]', e);
    const status = Number.isInteger(e && e.status) && e.status >= 400 && e.status <= 599 ? e.status : 500;
    res.status(status).json({ ok: false, error: message, ...(e && e.code ? { code: e.code } : {}) });
  });
};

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
    // 采集引擎二选一：原生适配器 / MediaCrawler。前端把状态渲染到内容页工具栏。
    collectEngine: Object.assign({}, collectEngine.state(), { mediaCrawler: mediaCrawler.status() }),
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

/* ---------------- 采集引擎（原生 / MediaCrawler 二选一） ---------------- */

function collectEngineState() {
  return Object.assign({}, collectEngine.state(), { mediaCrawler: mediaCrawler.status() });
}

app.get('/api/collect-engine', (req, res) => {
  res.json(Object.assign({ ok: true }, collectEngineState()));
});

app.post('/api/collect-engine', wrap(async (req, res) => {
  const body = req.body || {};
  const next = collectEngine.set(body.engine, body.by || 'content-page');
  res.json(Object.assign({ ok: true, engine: next.engine }, collectEngineState()));
}));

/* ---------------- 浏览器扩展（侧载） ---------------- */

// 侧载状态：配置层的「该不该挂」+ 运行时的「真的挂上了吗」。
// 扩展只能随窗口启动（--load-extension），所以这里没登录态可改，纯只读。
app.get('/api/extensions', wrap(async (req, res) => {
  const extensionsLib = require('./lib/extensions');
  const sessions = [];
  for (const [accountId, session] of browser.sessions) {
    if (!session || !(session.extensions || []).length) continue;
    const acc = store.getAccount(accountId);
    sessions.push({
      accountId,
      platform: acc ? acc.platform : '',
      platformName: acc ? (getPlatform(acc.platform)?.name || acc.platform) : '',
      extensions: session.extensions,
      loaded: !!(session.extensionState && session.extensionState.ok),
      state: session.extensionState || null,
    });
  }
  res.json({ ok: true, items: [extensionsLib.yiban()], sessions });
}));

/* ---------------- 服务自身（状态 / 重启） ---------------- */

const serviceControl = require('./lib/service-control');
require('./lib/updates').registerRoutes(app, wrap);

// 控制台左下角「⟳ 重启服务」的状态行：前端靠 pid 是否变化判断新代码是否生效，
// runningJobs/runningItems 用来在确认弹窗里说清楚「会打断什么」。
app.get('/api/system/info', wrap(async (req, res) => {
  const info = serviceControl.info();
  let runningJobs = 0, runningItems = 0;
  try {
    for (const job of (store.load() || {}).jobs || []) {
      if (!job || job.status !== 'running') continue;
      runningJobs++;
      for (const item of job.items || []) if (item && item.status === 'running') runningItems++;
    }
  } catch (e) {
    // 统计只是弹窗里的提示文案，读库失败不能把「服务是否活着」这个接口拖死
    console.error('[api] 统计运行中任务失败', e && e.message);
  }
  res.json(Object.assign({}, info, { runningJobs, runningItems }));
}));

// 重启：服务先拉一个「接管进程」（新的 node，独立 stdio），再走正常 shutdown。
// confirm 必须是布尔 true —— 这个操作会关掉所有账号浏览器并中断发布，
// 不能让 JSON 里漏个字段就随手触发。
// restarting 是防重入闸门：双击按钮会并发发出两个请求，第二次进来时旧进程还在，
// 若不拦住就会起两个接管进程抢同一个端口。
let restarting = false;
app.post('/api/system/restart', wrap((req, res) => {
  const b = req.body || {};
  if (b.confirm !== true) {
    return res.status(400).json({ ok: false, code: 'CONFIRM_REQUIRED', error: '重启服务需要显式确认（confirm:true）' });
  }
  if (restarting) {
    return res.status(409).json({ ok: false, code: 'RESTART_IN_PROGRESS', error: '已经在重启中，请稍候' });
  }
  restarting = true;
  // delayMs 只是前端文案用的名义值：接管进程不固定 sleep，而是在 listen 拿到
  // EADDRINUSE 时自己 1 秒一次重试（最多 45 次），所以旧进程关得慢也不会停摆。
  const delayMs = 8000;
  // 顺序是硬要求：先把接管进程拉起来，再关自己。反过来接管进程还没起、旧进程先退出，
  // 服务就停了没人接管。也正因为要先 spawn，失败时还能回 500；所以 spawn 放在响应之前，
  // 不用 res.on('finish')（keep-alive 连接上 finish 不一定及时触发）。
  let spawned;
  try {
    spawned = serviceControl.spawnRestart({ delayMs });
    console.log('[system] 接管进程已启动（PID ' + (spawned.pid || '?') + '），日志：' + spawned.logPath);
  } catch (e) {
    // spawn 失败时不会走 shutdown，闸门必须放开，否则这个进程再也重启不了
    restarting = false;
    console.error('[system] 启动接管进程失败，已取消本次重启：', e);
    return res.status(500).json({ ok: false, code: e.code || 'RESTART_FAILED', error: e.message });
  }
  res.json({ ok: true, pid: process.pid, port: PORT, restarting: true, delayMs });
  // 固定延时，等响应刷出去再关浏览器 / flush 数据库 / server.close。
  // shutdown() 自己带 12 秒硬兜底，这里只负责把「万一它 reject」也变成明确退出。
  setTimeout(() => {
    // 最坏情况的拦网：接管进程要是刚起来就死了（路径权限、node 缺失、被杀软拦），
    // 还继续 shutdown 就等于「把唯一活着的服务关掉」—— 用户只能手动重开。
    // 前端会走到 60 秒超时并提示双击 启动.bat，但至少这里不主动把服务弄死。
    if (spawned.pid && !serviceControl.isAlive(spawned.pid)) {
      restarting = false;
      console.error('[system] 接管进程已退出（PID ' + spawned.pid + '），取消本次重启，服务继续运行。请查看 ' + spawned.logPath);
      return;
    }
    shutdown().catch((e) => {
      console.error('[system] 关闭失败，强制退出：', e);
      try { store.flush(); } catch (_) {}
      process.exit(1);
    });
  }, 400);
}));

/* ---------------- 账号 ---------------- */

const bitbrowser = require('./lib/bitbrowser');
const bitIsolation = require('./lib/bitbrowser-isolation');

app.get('/api/bitbrowser/settings', wrap((req, res) => res.json({ ok: true, ...bitbrowser.getSettings() })));
app.post('/api/bitbrowser/settings', wrap((req, res) => {
  if (store.listAccounts().some(acc => acc.browserBinding && (browser.isOpening(acc.id) || browser.isRunning(acc.id)))) {
    return res.status(409).json({ ok: false, error: '请先关闭已绑定账号窗口，再修改比特 API 配置' });
  }
  res.json({ ok: true, ...bitbrowser.saveSettings(req.body || {}) });
}));
app.post('/api/bitbrowser/health', wrap(async (req, res) => {
  await bitbrowser.health();
  res.json({ ok: true, ...bitbrowser.getSettings() });
}));
app.get('/api/bitbrowser/profiles', wrap(async (req, res) => {
  const result = await bitbrowser.listProfiles({ page: Number(req.query.page || 0), pageSize: Number(req.query.pageSize || 100), name: req.query.name || '' });
  res.json({ ok: true, ...result });
}));

function assertBindingEditable(acc) {
  if (browser.isRunning(acc.id) || browser.isOpening(acc.id)) throw bitIsolation.isolationError('请先关闭该账号浏览器，再修改环境绑定');
}

app.post('/api/accounts/:id/bitbrowser', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  if (getPlatform(acc.platform)?.engine === 'xccqc-api') return res.status(400).json({ ok: false, error: '该平台使用独立 HTTP 接口，不支持绑定浏览器环境' });
  assertBindingEditable(acc);
  const binding = await bitIsolation.prepareBinding(req.body?.profileId, acc.id);
  assertBindingEditable(acc);
  if (store.getAccount(acc.id) !== acc) throw bitIsolation.isolationError('账号已变更，请刷新后重新绑定');
  bitIsolation.assertUniqueProfile(binding.profileId, acc.id);
  const next = store.updateAccount(acc.id, { browserBinding: binding, networkIsolation: null,
    egressIp: null, egressIpAt: null, egressIpSource: null, egressIpRegion: '', loginState: 'unknown', lastLoginCheckAt: null });
  store.flush();
  store.addLog(acc.id, 'bitbrowser', '已绑定比特环境 ' + binding.profileName + '，等待实际出口验证', 'info');
  res.json({ ok: true, account: decorate(next) });
}));
app.delete('/api/accounts/:id/bitbrowser', wrap((req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  assertBindingEditable(acc);
  const next = store.updateAccount(acc.id, { browserBinding: null, networkIsolation: null,
    egressIp: null, egressIpAt: null, egressIpSource: null, egressIpRegion: '', loginState: 'unknown', lastLoginCheckAt: null });
  store.flush();
  res.json({ ok: true, account: decorate(next) });
}));
app.post('/api/accounts/:id/bitbrowser/check', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  if (!acc.browserBinding) return res.status(400).json({ ok: false, error: '账号尚未绑定比特浏览器环境' });
  const result = await require('./lib/ip').probeEgressIp(acc);
  if (!result.ok) return res.status(409).json({ ok: false, error: result.reason });
  res.json({ ...result, account: decorate(store.getAccount(acc.id)) });
}));

/* ---------------- 平台同步关联关系（账号管理界面手工维护） ----------------
 * 平台侧的「发布后同步到另一个账号」开关由用户在这里登记：源账号 → 目标账号。
 * 分发时目标账号不直接发送，等源账号同步后核验结果。系统不再自动探测平台开关。 */
app.get('/api/associations', (req, res) => {
  const accounts = store.listAccounts()
    .filter((account) => !account.deleted && !account.archived)
    .map((account) => ({
      id: account.id,
      platform: account.platform,
      platformName: (getPlatform(account.platform) || {}).name || account.platform,
      nickname: accountDisplayName(account),
    }));
  res.json({ ok: true, relations: associations.list(), accounts });
});
app.post('/api/associations', (req, res) => {
  const b = req.body || {};
  try {
    const relations = associations.upsert({ id: b.id, sourceAccountId: b.sourceAccountId, targetAccountId: b.targetAccountId,
      contentTypes: b.contentTypes, enabled: b.enabled, note: b.note });
    res.json({ ok: true, relations });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});
app.delete('/api/associations/:id', (req, res) => {
  if (!associations.remove(req.params.id)) return res.status(404).json({ ok: false, error: '关联不存在' });
  res.json({ ok: true, relations: associations.list() });
});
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
    // 专有平台标记：前端据此决定"是否受「调用专有外部链接」开关控制"
    proprietary: !!(platform && platform.proprietary),
    summary: store.accountSummary(acc.id),
  });
}

app.get('/api/accounts', (req, res) => {
  const kw = (req.query.q || '').trim().toLowerCase();
  let rows = store.listAccounts().map(decorate);
  if (kw) {
    rows = rows.filter((a) =>
      [a.nickname, a.nameGroup, a.group, a.note, a.platformName].join(' ').toLowerCase().includes(kw)
    );
  }
  res.json({ ok: true, accounts: rows, mergeEvents: store.listAccountMergeEvents(20) });
});

app.post('/api/account-groups/merge', (req, res) => {
  const group = store.mergeAccountNameGroups(req.body || {});
  res.json({ ok: true, group: { key: group.key, name: group.name, count: group.count },
    accounts: store.listAccounts().map(decorate) });
});

app.get('/api/accounts/:id', (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const contents = store.listContents({ accountId: acc.id }).slice(0, 200);
  const metrics = store.listMetrics({ accountId: acc.id });
  res.json({ ok: true, account: decorate(acc), contents, metrics });
});

app.post('/api/accounts', wrap(async (req, res) => {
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
  let binding;
  if (b.browserBinding) {
    if (b.browserBinding.provider !== 'bitbrowser') return res.status(400).json({ ok: false, error: '浏览器绑定类型无效' });
    if (getPlatform(b.platform)?.engine === 'xccqc-api') return res.status(400).json({ ok: false, error: '该平台不支持绑定浏览器环境' });
    binding = await bitIsolation.prepareBinding(b.browserBinding.profileId);
    bitIsolation.assertUniqueProfile(binding.profileId);
    if (store.listAccounts().some(a => !a.deleted && a.fingerprint?.seed === fp.seed)) {
      return res.status(409).json({ ok: false, error: '指纹种子已被其他账号使用，请使用新的种子或留空自动生成' });
    }
  }
  const acc = store.createAccount({
    platform: b.platform,
    nickname: '',
    group: b.group,
    note: b.note,
    proxy: b.proxy,
    fingerprint: fp,
    browserBinding: binding,
  });
  fs.mkdirSync(store.profileDir(acc.id), { recursive: true });
  store.addLog(acc.id, 'create', `新建账号 ${accountDisplayName(acc)}（${getPlatform(b.platform).name}），指纹种子 ${seed}`, 'success');
  res.json({ ok: true, account: decorate(acc) });
}));

app.patch('/api/accounts/:id', (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const b = req.body || {};
  if (b.overrides && Object.hasOwn(b.overrides, 'seed')) return res.status(400).json({ ok: false, error: '请使用重新生成指纹的种子字段，不能在覆盖项中修改种子' });
  const patch = {};
  if (acc.browserBinding && (b.proxy !== undefined || b.regenerateFingerprint || b.overrides || b.egressIp !== undefined)) {
    return res.status(409).json({ ok: false, error: '已绑定比特环境，请在比特浏览器中配置代理与指纹，出口 IP 由实际验证记录' });
  }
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

/* ---------------- 专有平台（自家后台 + 外部链接） ----------------
   星车场这类平台不发大众平台，但也不该被"全选"顺手带上：
   默认不参与一键分发，必须在 /proprietary.html 里显式勾选（全局开关 + 平台开关两道闸，
   判定逻辑唯一收口在 lib/proprietary.js#allows，前端只读不被信任）。
   这里的路由只负责拼展示字段与调唯一的配置层，不重复实现任何判定。 */

/** 各专有平台对外的后台链接。只有这里一处口径，前端不再自己拼 URL。 */
const PROPRIETARY_LINKS = {
  xccqc: [
    { label: '后台首页', url: 'https://admin.xccqc.net/' },
    { label: '视频列表', url: 'https://admin.xccqc.net/#/video/videoList' },
    { label: '资讯列表', url: 'https://admin.xccqc.net/#/Information/informationList' },
    { label: '直播管理', url: '/xccqc-live.html' },
  ],
};

/** 凭据状态：只回布尔，绝不把邮箱/密码/token 明文带到前端 */
function proprietaryCredentialState(platform) {
  if (!platform || platform.engine !== 'xccqc-api') return { hasEmail: false, hasPassword: false, hasToken: false };
  try {
    const xccqc = require('./lib/xccqc');
    const cred = xccqc.readCred();
    return {
      hasEmail: !!cred.email,
      hasPassword: !!cred.password,
      hasToken: !!(cred.token && xccqc.tokenAlive(cred.token)),
    };
  } catch (_) {
    return { hasEmail: false, hasPassword: false, hasToken: false };
  }
}

function proprietaryRow(id) {
  const platform = getPlatform(id);
  const cfg = proprietary.read();
  const item = (cfg.platforms && cfg.platforms[id]) || {};
  const account = proprietary.accountOf(id);
  const credential = proprietaryCredentialState(platform);
  return {
    id,
    name: platform.name,
    role: platform.role || '',
    color: platform.color || '',
    accent: platform.accent || '',
    icon: platform.icon || '',
    engine: platform.engine || '',
    homeUrl: platform.homeUrl || '',
    entryUrl: item.entryUrl || platform.homeUrl || '',
    note: platform.note || '',
    contentTypes: platform.contentTypes || [],
    proprietaryEnabled: !!item.enabled,
    // 连通性：走 HTTP 引擎的平台有凭据即视为可用；其它平台先看有没有绑定账号
    connected: platform.engine === 'xccqc-api'
      ? require('./lib/xccqc').hasCredential()
      : !!account,
    credential,
    account: account ? { id: account.id, name: accountDisplayName(account) } : null,
    links: PROPRIETARY_LINKS[id] || [],
  };
}

function proprietaryPayload() {
  const cfg = proprietary.read();
  return {
    ok: true,
    enabled: cfg.enabled,
    updatedAt: cfg.updatedAt,
    platforms: proprietary.platformIds().map(proprietaryRow),
    // 给主界面用的极简快照（开关 + 每个平台是否勾选），省一次请求
    snapshot: proprietary.snapshot(),
  };
}

/**
 * 把专有平台账号的显示名同步成后台真实身份（星车场 user/info → username）。
 * accountDisplayName 只认 platformProfile.name，不读 nickname —— 不同步就会一直显示「待同步昵称」。
 * 拉不到身份不算失败：账号照样可用，只是名字先留空。
 */
async function syncProprietaryIdentity(platformId) {
  const platform = getPlatform(platformId);
  const account = proprietary.accountOf(platformId);
  if (!platform || !account) return null;
  if (String((account.platformProfile || {}).name || '').trim()) return account;
  if (platform.engine !== 'xccqc-api') return account;
  try {
    const xccqc = require('./lib/xccqc');
    if (!xccqc.hasCredential()) return account;
    const me = await xccqc.whoami();
    const name = String((me && me.username) || '').trim();
    if (!name) return account;
    return store.updateAccount(account.id, {
      platformProfile: { name, id: me && me.id != null ? String(me.id) : '' },
    }) || account;
  } catch (_) {
    return account;
  }
}

app.get('/api/proprietary', (req, res) => res.json(proprietaryPayload()));

app.post('/api/proprietary/settings', (req, res) => {
  const b = req.body || {};
  if (typeof b.enabled !== 'boolean') return res.status(400).json({ ok: false, error: 'enabled 必须是布尔值' });
  proprietary.setEnabled(b.enabled);
  res.json(proprietaryPayload());
});

app.post('/api/proprietary/:id/enable', wrap(async (req, res) => {
  const id = String(req.params.id || '');
  if (!proprietary.isProprietary(id)) return res.status(400).json({ ok: false, error: '该平台不是专有平台' });
  const b = req.body || {};
  if (typeof b.enabled !== 'boolean') return res.status(400).json({ ok: false, error: 'enabled 必须是布尔值' });
  proprietary.setPlatformEnabled(id, b.enabled);
  // 勾选后顺手把身份拉一次：不这么做，目标账号列表里会是一条「星车场 · 待同步昵称」
  const account = b.enabled ? await syncProprietaryIdentity(id) : proprietary.accountOf(id);
  const payload = proprietaryPayload();
  payload.account = account ? { id: account.id, name: accountDisplayName(account) } : null;
  res.json(payload);
}));

/** 接入：确保账号条目存在，并真的打一次平台接口确认凭据可用（失败要明确说原因，别假装成功） */
app.post('/api/proprietary/:id/connect', wrap(async (req, res) => {
  const id = String(req.params.id || '');
  if (!proprietary.isProprietary(id)) return res.status(400).json({ ok: false, error: '该平台不是专有平台' });
  const platform = getPlatform(id);
  const created = proprietary.ensureAccount(id);
  let accountInfo = { id: created.id, name: accountDisplayName(created) };
  if (platform.engine === 'xccqc-api') {
    const xccqc = require('./lib/xccqc');
    if (!xccqc.hasCredential()) {
      return res.status(400).json({ ok: false, error: '未配置后台邮箱与密码（data/xccqc.json），无法接入', account: accountInfo });
    }
    try {
      // 用视频列表探活：比 user/info 稳（后者对部分角色返回无权限），且是发布链路必经接口
      await xccqc.videoList({ page: 1, page_size: 1 });
    } catch (e) {
      return res.status(400).json({ ok: false, error: '后台连接失败：' + (e && e.message ? e.message : String(e)), account: accountInfo });
    }
  }
  const account = (await syncProprietaryIdentity(id)) || created;
  accountInfo = { id: account.id, name: accountDisplayName(account) };
  const payload = proprietaryPayload();
  payload.connected = true;
  payload.account = accountInfo;
  store.addLog(account.id, 'proprietary', `专有平台「${platform.name}」已接入（账号 ${accountInfo.name}）`, 'success');
  res.json(payload);
}));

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
  await browser.close(acc.id, { force: true });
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
  const creatorEntry = acc.platform === 'qctt' && !explicitUrl && req.body?.entry !== 'login';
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
    : creatorEntry ? require('./lib/qctt-entry').HOME_URL : explicitUrl || platform.loginUrl;
  const r = await browser.open(acc, { url: target, headless: false });
  let navigation = null;
  if (creatorEntry) {
    if (!r.page) throw new Error('汽车头条浏览器页面尚未就绪，请重新打开');
    navigation = await require('./lib/qctt-entry').enterCreator(r.page);
  }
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
  // 侧载的浏览器扩展（公众号 → 壹伴）：扩展只能随窗口启动，所以这里报告真实结果，
  // 不能只报"请求过"——没等到 service worker 就等于没挂上，得让用户看见。
  const sessionExtensions = (() => {
    const info = browser.sessionInfo(acc.id);
    if (!info || !(info.extensions || []).length) return null;
    const state = info.extensionState || null;
    return { requested: info.extensions, loaded: !!(state && state.ok), state };
  })();
  if (sessionExtensions) {
    const names = sessionExtensions.requested.map((item) => `${item.name}${item.version ? ' ' + item.version : ''}`).join('、');
    store.addLog(acc.id, 'open', sessionExtensions.loaded
      ? `已侧载扩展 ${names}（已生效）`
      : `已请求侧载扩展 ${names}，但没检测到扩展 service worker`, sessionExtensions.loaded ? 'info' : 'warn');
  }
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
  const atIso = new Date().toISOString();
  if (['logged_in', 'logged_out', 'unknown'].includes(login.state)) {
    patch.loginState = login.state;
    patch.lastLoginCheckAt = atIso;
    patch.loginReason = login.reason || '';
  }
  if (homeNav && homeNav.landedLogin) {
    patch.loginState = 'logged_out';
    patch.loginReason = '打开创作者后台被跳回登录页，登录态已失效，请重新扫码登录';
  }
  if (login.profile) patch.platformProfile = login.profile;
  // 二维码已经摆在用户眼前：记下时间当辅助证据，真扫上了会在下面被清掉
  if (qrTab) patch.loginQrAt = atIso;
  /**
   * 打开窗口时确认在线 = 一次登录刷新（用户很可能刚扫码回来）。
   * 计时基准按用户口径取「扫码登录成功那一刻」，例行复核通过不算刷新，
   * 否则每 30 分钟一轮巡检就把计时归零，永远到不了 24 小时。
   */
  const refreshed = login.state === 'logged_in' && !(homeNav && homeNav.landedLogin)
    && loginTtl.shouldRefresh(acc, login);
  if (refreshed) Object.assign(patch, loginTtl.refreshFields(atIso, 'qr-scan'), { loginQrAt: null });
  if (Object.keys(patch).length) store.updateAccount(acc.id, patch);
  // 日志落在状态之后，避免排查时日志早于状态
  if (refreshed) loginTtl.logRefresh(acc, 'qr-scan', store);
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
    url: navigation?.url || target,
    ...(navigation ? { navigation } : {}), login, qrTab, home: homeNav }, accountMerge.responseFields(merge), {
    ...(sessionExtensions ? { extensions: sessionExtensions } : {}),
    account: merge.account ? decorate(merge.account) : null,
  }));
}));

app.post('/api/accounts/:id/close', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const closed = await browser.close(acc.id, { force: true });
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
  // 临时开的窗口无论成功失败都必须关：否则 profile 锁一直挂着，
  // 该账号之后再 open 会直接失败，用户看到的是「这个账号再也打不开了」。
  try {
    const login = await browser.checkLogin(acc);
    const patch = {};
    if (['logged_in', 'logged_out', 'unknown'].includes(login.state)) {
      patch.loginState = login.state;
      patch.lastLoginCheckAt = new Date().toISOString();
      patch.loginReason = login.reason || '';
    }
    if (login.profile) patch.platformProfile = login.profile;
    /* 身份同步每 6s 轮询这里：从掉线变在线的那一刻就是「扫码登录成功」，
     * 立刻把 24 小时计时重新开始（这是最准的扫码打点位置）。 */
    const refreshed = loginTtl.shouldRefresh(acc, login);
    if (refreshed) Object.assign(patch, loginTtl.refreshFields(new Date().toISOString(), 'qr-scan'), { loginQrAt: null });
    if (Object.keys(patch).length) store.updateAccount(acc.id, patch);
    if (refreshed) loginTtl.logRefresh(acc, 'qr-scan', store);
    const merge = await accountMerge.mergeDuplicates(acc.id);
    res.json(Object.assign({ ok: true, login }, accountMerge.responseFields(merge), {
      account: merge.account ? decorate(merge.account) : null,
    }));
  } finally {
    if (tempOpened) await browser.close(acc.id).catch(() => {});
  }
}));

// 手工确认「已经重新登录」：只把 24 小时计时重新开始，不替用户断言登录态
// （登录态仍由扫码轮询 / 巡检复核写入，避免一句手工确认就把发布闸门打开）
app.post('/api/accounts/:id/login-refresh', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const updated = loginTtl.markRefresh(acc.id, { source: 'manual' });
  if (!updated) return res.status(404).json({ ok: false, error: '账号不存在' });
  res.json({ ok: true, account: decorate(updated) });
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
  const body = req.body || {};
  if (body.refreshScope !== undefined && !['recent', 'all'].includes(body.refreshScope)) {
    return res.status(400).json({ ok: false, error: '刷新范围只能选择最近 7 天或所有项目' });
  }
  const opts = { headless: body.headless !== false, refreshScope: body.refreshScope === 'all' ? 'all' : 'recent' };
  // 界面上的「刷新 / 采集」是用户的显式动作：必须真正回源平台，不能被 60 秒采集缓存吞掉
  if (body.cache === false) opts.cache = false;
  const result = await enqueueCollect(acc, opts);
  res.json(Object.assign({ ok: result.ok }, result));
}));

// 按需搜索：只在用户搜索时向平台逐页取数，命中即入库（不做全量翻页）
app.post('/api/accounts/:id/fetch-search', wrap(async (req, res) => {
  const acc = store.getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const b = req.body || {};
  const q = String(b.q || b.keyword || '').trim();
  if (!q) return res.status(400).json({ ok: false, error: '请输入搜索关键词' });
  const result = collectEngine.get() === 'mediacrawler'
    ? await mediaCrawler.searchAccount(acc, { q, maxPages: b.maxPages, limit: b.limit })
    : await searchAccount(acc, { q, maxPages: b.maxPages, limit: b.limit });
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

// IP 备注（给 IP 起个人类可读的名字）的写入口已随 /api/ip-labels 一并下线：
// 前端 public/* 与 scripts/ 均无调用点，ipLabels 字段本身仍保留在库里不动。

/* ---------------- 内容与流量 ---------------- */

require('./lib/content-screenshot-routes').installContentScreenshotRoutes(app, { store, enqueueCollect });
require('./lib/xccqc-live-routes').installXccqcLiveRoutes(app, wrap);
require('./lib/content-panel-routes').installContentPanelRoutes(app, { store, wrap });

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

/** 与前端「作品 / 分享链接」列同一口径：url / shareUrl 里至少有一个可用的 http(s) 链接。 */
function contentHasUsableLink(c) {
  for (const value of [c && c.url, c && c.shareUrl]) {
    try {
      if (['http:', 'https:'].includes(new URL(String(value)).protocol)) return true;
    } catch (e) { /* 空值、脏值都按无链接处理 */ }
  }
  return false;
}

// 删除单条无链接记录：只删本地内容库记录，不动平台作品，也不碰任务历史。
// 有作品链接或分享链接的记录一律拒绝——删除入口只用于清理「操作台上显示但没有链接」的行。
app.delete('/api/contents/:id', wrap((req, res) => {
  const d = store.load();
  const c = (d.contents || []).find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ ok: false, error: '内容不存在或已被删除' });
  if (contentHasUsableLink(c)) {
    return res.status(409).json({ ok: false, code: 'HAS_LINK', error: '这条记录已有作品链接或分享链接，不能按无链接记录删除' });
  }
  const removed = store.deleteContents([c.id]);
  console.log('[content] 已删除无链接记录', c.id, c.platform || '', c.title || '');
  res.json({ ok: true, id: c.id, removed: removed.length });
}));

app.post('/api/contents/delete', wrap((req, res) => {
  const body = req.body || {};
  const ids = Array.isArray(body.ids)
    ? [...new Set(body.ids.map((value) => String(value || '').trim()).filter(Boolean))]
    : [];
  if (!ids.length) return res.status(400).json({ ok: false, error: '请提供要删除的内容 id' });
  if (ids.length > 5000) return res.status(400).json({ ok: false, error: '一次最多删除 5000 条记录' });
  const d = store.load();
  const byId = new Map((d.contents || []).map((c) => [c.id, c]));
  const removable = [];
  const skipped = [];
  for (const id of ids) {
    const c = byId.get(id);
    if (!c) skipped.push({ id, reason: '记录不存在或已被删除' });
    else if (contentHasUsableLink(c)) skipped.push({ id, reason: '已有作品链接或分享链接' });
    else removable.push(id);
  }
  const removed = removable.length ? store.deleteContents(removable) : [];
  console.log('[content] 批量删除无链接记录', removed.length, '条', skipped.length ? `跳过 ${skipped.length} 条` : '');
  res.json({ ok: true, removed: removed.length, skipped });
}));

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
  // ?days=abc / ?days= 这类脏参数不能直接进 new Date()，否则 NaN → toISOString 抛 RangeError 变 500
  const rawDays = req.query.days;
  const n = rawDays === undefined || rawDays === '' ? NaN : Number(rawDays);
  const days = Number.isFinite(n) ? Math.min(Math.max(n, 1), 90) : 30;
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
      const rows = store.listContents({ accountId: a.id, from: since })
        .filter(c => c.source !== 'distribution' || ['published', 'reviewing'].includes(c.publicationStatus));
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
    .filter(c => c.source !== 'distribution' || ['published', 'reviewing'].includes(c.publicationStatus))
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
/* 任务语义 / 检查点 / 校验报告 / 平台能力 / 账号租约：分发接口与核验接口共用同一份词表，
 * 绝不在路由里各自硬编码 'success' 这类字符串。 */
const jobStatus = require('./lib/job-status');
const jobCheckpoint = require('./lib/job-checkpoint');
const jobReconcile = require('./lib/job-reconcile');
const jobValidation = require('./lib/job-validation');
const platformCapability = require('./lib/platform-capability');
const accountLease = require('./lib/account-lease');
/* 分步断点：阶段定义与白名单来自同一个纯逻辑模块，前后端共用一份（预览接口把它吐出给前端渲染下拉） */
const publishStages = require('./lib/publish-stages');
// 作废任务清理（POST /api/jobs/purge + scripts/purge-void-jobs.js 共用同一份逻辑）
const jobPurge = require('./lib/job-purge');
const jobCancel = require('./lib/job-cancel');

const UPLOAD_DIR = path.join(store.DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const phoneHub = require('./lib/phone-hub').createPhoneHub({ store, uploadDir: UPLOAD_DIR });
require('./lib/phone-routes').registerPhoneRoutes(app, phoneHub, wrap, uploadFields);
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
app.use('/avatars', express.static(AVATAR_DIR, { maxAge: '1h', setHeaders: uploadSafety.staticInlineHeaders }));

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

const ARTICLE_COVER_SLOTS = ['main', 'portrait'];
const ARTICLE_COVER_PLATFORMS = PLATFORMS.filter(p => p.publish && p.publish.article).map(p => p.id);
const articleCoverField = (platform, slot) => 'articleCover_' + platform + '_' + slot;
const multipartFields = upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'cover', maxCount: 1 },
  // 操作台把封面拆成两个槽：竖版（9:16）给抖音/视频号等，横版（16:9）给 B 站/微博等
  { name: 'coverPortrait', maxCount: 1 },
  { name: 'coverLandscape', maxCount: 1 },
  { name: 'images', maxCount: 20 }, // 图文分发：一次最多 20 张
  ...ARTICLE_COVER_PLATFORMS.flatMap(platform => ARTICLE_COVER_SLOTS.map(slot => ({ name: articleCoverField(platform, slot), maxCount: 1 }))),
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
    uploadSafety.validateUploads(req).then(result => {
      // 按真实字节改名后，生命周期里登记的仍是旧路径：先移交所有权，再做缩图/入库
      const corrected = (result && result.corrected) || [];
      for (const item of corrected) {
        if (!uploadLifecycle.adoptRename(req, item.fromPath, item.toPath)) {
          console.warn('[upload] 格式归一化后未能移交临时文件所有权：' + path.basename(item.toPath));
        }
      }
      if (corrected.length) {
        console.log('[upload] 已按真实内容归一化格式：' +
          corrected.map(item => `${item.field}:${item.from || '无扩展名'}→${item.to}`).join('，'));
      }
      // 正文配图统一化后是全新的文件，所有权需要从原文件移交给调用方登记的 lifecycle
      return require('./lib/image-upload').normalizeImageUploads(req, undefined, {
        adoptRename: (request, from, to) => uploadLifecycle.adoptRename(request, from, to),
      });
    }).then(() => {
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
    ...(file.imageNormalize ? { imageNormalize: file.imageNormalize } : {}),
  };
}

function pickFile(req, field) {
  const rows = req.files && req.files[field];
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

/* 批次台（发布批次小窗）：批次 CRUD、视频/封面落盘、海报、链接校验。
 * 复用上面的 uploadFields，素材字节校验/格式归一化与分发链完全同一套。 */
const batchRoutes = require('./lib/batch-routes').installBatchRoutes(app, {
  store,
  uploadFields,
  pickFile,
  fileInfo,
  wrap,
  collectEngine,
  mediaCrawler,
});

/* 微信本机素材（原图 / 原视频）：只读扫描 xwechat_files，DAT 本地解密，
 * 可以导出到 data/wechat-inbox，也可以直接建成发布批次。
 * 传 batches 进去是为了「导入批次台」复用同一个 store（saveAsset 会搬文件，别开第二份）。 */
const wechatMedia = require('./lib/wechat-media-routes').installWechatMediaRoutes(app, {
  wrap,
  dataDir: store.DATA_DIR,
  batches: batchRoutes.batches,
});

const wordUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 1, fields: 0 },
  fileFilter(req, file, cb) {
    cb(/\.docx?$/i.test(fixOriginalName(file.originalname)) ? null : Object.assign(new Error('请选择Word文档（.docx）'), { status: 415 }), true);
  },
}).single('document');
app.post('/api/article/import-word', (req, res, next) => {
  wordUpload(req, res, error => {
    if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : error.status || 400).json({ ok: false,
      error: error.code === 'LIMIT_FILE_SIZE' ? 'Word文档不能超过100MB，请拆分后导入' : error.message });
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

// Article covers have independent crops for each platform and display slot.
// Read only actual multipart/cache files; never accept a client-supplied path.
function articleCoversForRequest(req, accountIds) {
  const selected = new Set(accountIds.map(id => store.getAccount(id)?.platform).filter(Boolean));
  const covers = {};
  for (const platform of ARTICLE_COVER_PLATFORMS) {
    if (!selected.has(platform)) continue;
    for (const slot of ARTICLE_COVER_SLOTS) {
      const file = pickFile(req, articleCoverField(platform, slot));
      if (!file) continue;
      const info = mediaInfo(file, 'cover', null);
      if (info) {
        // Policy limits use exact bytes, rather than the rounded UI summary.
        const format = String(info.format || '').toLowerCase();
        (covers[platform] ||= {})[slot] = { ...info, sizeMB: file.size / 1048576,
          mimeType: /^(jpg|jpeg)$/.test(format) ? 'image/jpeg' : format ? 'image/' + format : '' };
      }
    }
  }
  return covers;
}

function articleCoverErrors(covers) {
  const policy = require('./public/article-cover');
  return Object.entries(covers).flatMap(([platform, slots]) => policy.assess(platform, slots).slots
    .filter(slot => slot.present && ['oversize', 'undersize', 'unreadable', 'unsupported'].includes(slot.state))
    .map(slot => ({ platform, slot: slot.id, state: slot.state,
      message: (getPlatform(platform)?.name || platform) + '的' + slot.label + '不符合已确认的封面尺寸、格式或体积要求，请在操作台重新选择或裁剪' })));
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
  for (const field of Object.keys(req.files || {})) {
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

/**
 * 创作声明接受白名单值。按用户指定，空值默认「无需声明」。
 */
function normalizeDeclaration(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return '无需声明';
  const { OPTIONS } = require('./lib/declaration');
  return OPTIONS.indexOf(v) >= 0 ? v : '';
}

function normalizeCopyright(raw) {
  const value = String(raw == null ? '' : raw).trim();
  return value === '非原创' ? value : '原创';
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

// 接口嗅探的 HTTP 入口（GET /api/accounts/:id/sniff）已下线：它是一个有副作用的 GET，
// 跨站 <img> 就能把已登录的账号浏览器导航到任意页面。同样的能力改用本地脚本
// `npm run sniff -- <accountId> [url]`（scripts/sniff.js，直接调 lib/browser）。

// 分发预演：只算"每个平台会变成什么样"，不启动浏览器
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

// 阶段定义（唯一数据源是 lib/publish-stages.js）：任务详情里的阶段痕迹、「停在哪一步」
// 都读这里显示中文名，前端不再复制一份顺序表 —— 复制就会漂移。
app.get('/api/distribute/stages', (req, res) => {
  res.json({ ok: true, stages: publishStages.STAGE_DEFS });
});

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
    // 用户指定的默认值为「无需声明 / 原创」。
    declaration: normalizeDeclaration(b.declaration),
    copyright: normalizeCopyright(b.copyright),
    cover: fileInfo(coverFile) || media.cover || null,
    covers: media.hasCovers ? media.covers : null,
    coverRoute: media.route,
    articleCovers: contentType === 'article' ? articleCoversForRequest(req, accountIds) : {},
    images,
    articleBlocks,
  };
  const mediaRowOf = (accId) => media.rows.find((r) => r.accountId === accId) || { errors: [], warnings: [] };

  const items = [];
  /* 分步断点的痕迹回显：平台窗口刷新预览时，任务可能已经在跑（或停住了）。
   * 传了 jobId 就把该任务里每个账号的 stageTrace 一并带出去，前端据此渲染「走到第几段」；
   * 不传（首次预览）时没有痕迹，字段直接不出现 —— 老前端读不到也不会有差异。 */
  const traceJob = b.jobId ? store.getJob(String(b.jobId)) : null;
  const stageTraceOf = (accId) => {
    if (!traceJob) return null;
    const it = (traceJob.items || []).find((x) => x.accountId === accId);
    return it && Array.isArray(it.stageTrace) && it.stageTrace.length ? it.stageTrace : null;
  };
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
    const articleCover = contentType === 'article' && content.articleCovers[platform.id]?.main;
    const picked = articleCover ? { cover: articleCover, slot: '', fallback: false } : media.hasCovers ? coverResolve.resolve(media.covers, platform.id, media.route, media.video) : null;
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
    // 专有平台未启用：预览里必须直说"不是文案问题，是开关没开"，
    // 否则用户会以为是适配失败（这两类的修法完全不同）。
    const proprietaryOff = !!platform.proprietary && !proprietary.allows(platform.id);
    const capabilityWarns = contentSupported
      ? []
      : [{ level: 'error', message: `${platform.name}不支持${contentLabel}发布，请取消勾选该平台` }];
    if (proprietaryOff) {
      capabilityWarns.push({
        level: 'error',
        message: `${platform.name}属于专有平台，未启用参与分发；请在「专有平台」界面勾选，或在分发页打开「调用专有外部链接」`,
      });
    }
    const mergedWarnings = capabilityWarns.concat(adapted.warnings || [], mediaWarns);
    items.push({
      accountId: acc.id,
      accountName: accountDisplayName(acc),
      platform: platform.id,
      platformName: platform.name,
      title: adapted.title,
      desc: adapted.desc,
      topics: adapted.topics,
      cover: picked && picked.cover ? picked.cover : adapted.cover,
      coverSlot: picked ? picked.slot : '',
      coverSlotName: articleCover ? '文章主封面' : picked && picked.slot ? coverResolve.SLOT_META[picked.slot].name : '',
      articleCovers: contentType === 'article' ? content.articleCovers[platform.id] || {} : undefined,
      coverFallback: picked ? picked.fallback : false,
      images: adapted.images || null,
      limits: adapted.limits || null, // 前端据此显示「x / 上限」字数
      warnings: mergedWarnings,
      warningsFromAdapt: adapted.warnings || [],
      mediaErrors: mRow.errors || [],
      mediaWarnings: mRow.warnings || [],
      blocked: !contentSupported || proprietaryOff || !!adapted.blocked || (mRow.errors || []).length > 0,
      support: contentSupported,
      unsupported: !contentSupported,
      proprietaryDisabled: proprietaryOff,
      hasOverride: !!overrides[platform.id],
      charCount: adapted.charCount != null ? adapted.charCount : { title: String(adapted.title || '').length, desc: String(adapted.desc || '').length },
      // 有断点痕迹才带这个字段（undefined 会被 JSON.stringify 丢掉，老前端无感）
      stageTrace: stageTraceOf(acc.id) || undefined,
    });
  }

  res.json({
    ok: true,
    contentType,
    // 分步断点的阶段定义：前端拿它渲染「停在哪一步」下拉，不自己复制一份顺序
    stages: publishStages.STAGE_DEFS,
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
    articleCovers: content.articleCovers,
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

  /* 目标（goal）与运行方式（executionMode）在建任务前就定下来 —— 后面的账号能力闸要用。
   * goal 兼容旧的 mode（confirm → upload，auto → submit），旧前端不传 goal 时行为不变。
   * 后台任务使用虚拟显示器上的有头窗口，兼容旧客户端传入的 headless。 */
  const executionMode = require('./lib/browser-display').executionMode(String(b.executionMode || '').trim());
  if (!['virtual-display', 'headed'].includes(executionMode)) {
    return res.status(400).json({ ok: false, error: '不支持的运行方式：' + executionMode + '（支持 virtual-display / headed）' });
  }
  const requestedGoalRaw = String(b.goal || b.mode || 'fill').trim();
  const goal = jobStatus.normalizeGoal(requestedGoalRaw);
  if (!goal) {
    return res.status(400).json({ ok: false, error: '不支持的目标：' + requestedGoalRaw + '（可选 preview / upload / submit）' });
  }
  // 引擎仍按 mode 分支（publish.js 暂不改），goal 是新语义，mode 是引擎入参，两者由词表映射
  const mode = jobStatus.modeForGoal(goal);

  // 内容形态能力：不支持的平台在建任务前就剔除（例：视频号不能发图文）。
  // 全部不支持时直接拒绝，避免建出一个注定失败的任务；账号已删除的保持原样（仍会记进任务）。
  // 专有平台（星车场）再多一道闸：全局开关或平台勾选任一关着，同样在建任务前剔除 ——
  // 前端已经隐藏了它们，这里是防"手改请求/旧页面缓存"绕过前端的服务端兜底。
  const skippedAccounts = [];
  const proprietarySkipped = [];
  /* 能力提示（不拦任务）：走 API 通道的专有平台（星车场）本来就不经过浏览器上传，
   * 它照样能发，只是不能算「无头浏览器上传」。这种情况只提示，不能拒绝 ——
   * 真正该拦的是"结构上没有发布适配"（capability.supported === false），那个在上面已剔除。 */
  const capabilityWarnings = [];
  const accountIds = requestedAccountIds.filter((accId) => {
    const acc = store.getAccount(accId);
    const platform = acc ? getPlatform(acc.platform) : null;
    if (platform && platform.proprietary && !proprietary.allows(platform.id)) {
      proprietarySkipped.push({
        accountId: accId,
        accountName: accountDisplayName(acc),
        platform: platform.id,
        platformName: platform.name,
        reason: '专有平台未启用参与分发',
      });
      return false;
    }
    if (!platform) return true; // 账号已删除 / 未知平台：保持原样，仍会记进任务
    if (!supportsContentType(platform, contentType)) {
      skippedAccounts.push({
        accountId: accId,
        accountName: accountDisplayName(acc),
        platform: platform.id,
        platformName: platform.name,
        reason: `不支持${contentLabel}`,
      });
      return false;
    }
    const cap = platformCapability.of(acc.platform, contentType);
    if (!cap.supported) {
      skippedAccounts.push({
        accountId: accId,
        accountName: accountDisplayName(acc),
        platform: platform.id,
        platformName: platform.name,
        reason: cap.reason || `没有${contentLabel}发布适配`,
      });
      return false;
    }
    if (cap.capabilities.headlessUpload === 'unsupported' && executionMode === 'virtual-display') {
      capabilityWarnings.push({
        accountId: accId,
        accountName: accountDisplayName(acc),
        platform: platform.id,
        platformName: platform.name,
        capability: 'headlessUpload',
        state: cap.capabilities.headlessUpload,
        message: `${platform.name}${cap.reason ? '：' + cap.reason : '不走浏览器上传'}，本次按该平台的接口通道执行`,
      });
    }
    return true;
  });
  if (!accountIds.length) {
    discardUploads(req);
    if (proprietarySkipped.length) {
      const names = [...new Set(proprietarySkipped.map((x) => x.platformName))].join('、');
      return res.status(422).json({
        ok: false,
        code: 'PROPRIETARY_DISABLED',
        error: `所选账号都属于专有平台且未启用参与分发：${names}。请先在「专有平台」界面勾选该平台，或取消勾选这些账号`,
        disabled: proprietarySkipped,
      });
    }
    const names = [...new Set(skippedAccounts.map((x) => x.platformName))].join('、');
    return res.status(422).json({
      ok: false,
      code: 'CONTENT_TYPE_UNSUPPORTED',
      error: `所选账号都不支持${contentLabel}发布：${names}。请切换内容类型或改选其他平台`,
      unsupported: skippedAccounts,
    });
  }
  if (proprietarySkipped.length) {
    store.addLog('', 'distribute', `已自动跳过 ${proprietarySkipped.length} 个未启用参与分发的专有平台账号`, 'info');
  }
  if (skippedAccounts.length) {
    store.addLog('', 'distribute', `已自动跳过 ${skippedAccounts.length} 个不支持${contentLabel}的账号`, 'info');
  }

  // 同步计划只做本地计算（关联表 → 谁直发、谁等同步），不会因为同步配置阻断建任务
  const syncPlan = platformSync.plan(accountIds, contentType);

  /* 分步断点：白名单校验，非法值**静默忽略**而不是报错 —— 前端旧缓存/手改请求都不该
   * 因为一个脏参数把建任务拦在 400 上。不传（或非法）= 不启用断点，
   * publish / publish-image 的行为与改动前完全一致（文章链未接入阶段，breakAt 对它无影响）。 */
  const breakAt = publishStages.normalizeBreakAt(b.breakAt);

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
    const errors = articleCoverErrors(articleCoversForRequest(req, accountIds));
    if (errors.length) {
      discardUploads(req);
      return res.status(422).json({ ok: false, code: 'ARTICLE_COVER_INVALID', error: errors[0].message, errors });
    }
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
    // 用户指定的默认值为「无需声明 / 原创」。
    declaration: normalizeDeclaration(b.declaration),
    copyright: normalizeCopyright(b.copyright),
    contentType,
    video: videoMeta || fileInfo(videoFile),
    // cover 保留"主封面"给旧代码 / 详情页兜底；covers 才是按平台分发的那两份
    cover: coverMeta || fileInfo(pickFile(req, 'cover')),
    covers,
    coverRoute,
    articleCovers: contentType === 'article' ? articleCoversForRequest(req, accountIds) : {},
    images,
    overrides,
    articleBlocks,
    // 规格校验的提示项存档：任务详情里能看到"为什么这条能发但有风险"
    mediaWarnings,
  };

  const now = new Date().toISOString();
  // 内容指纹：同一条内容在重试/回查时靠它判断"还是不是同一份"，内容改过就不该复用旧结论
  const contentRevision = jobCheckpoint.revisionOf(content);
  const items = accountIds.map((accId) => {
    const acc = store.getAccount(accId);
    const platform = acc ? getPlatform(acc.platform) : null;
    // 每个账号执行时用哪张封面，在建任务时就定下来，任务详情里可直接核对
    const picked = covers && platform ? coverResolve.resolve(covers, platform.id, coverRoute, content.video) : null;
    return {
      accountId: accId,
      accountName: acc ? accountDisplayName(acc) : '账号已删除',
      platform: acc ? acc.platform : '',
      platformName: platform ? platform.name : '未知平台',
      coverSlot: picked ? picked.slot : '',
      status: 'pending',
      /* 新语义字段，与旧 status 并存：
       * executionStatus 说"这次执行跑到哪了"，platformStatus 说"平台上到底有什么"。
       * 旧字段继续写，前端历史逻辑还在读它。 */
      executionStatus: 'queued',
      goal,
      platformStatus: 'none',
      actualMode: '',
      contentRevision,
      validation: null,
      message: scheduledAt ? '等待定时触发' : '等待执行',
      steps: [],
      screenshot: null,
      at: now,
    };
  });

  const job = store.createJob({
    title: content.title || (content.video && content.video.name) || (images[0] && images[0].name) || '未命名内容',
    mode,
    // schemaVersion 是"按新语义读这个任务"的开关：旧任务没有它，必须继续按旧 fill/submit 行为跑完
    schemaVersion: jobStatus.SCHEMA_VERSION,
    goal,
    executionMode,
    contentRevision,
    status: scheduledAt ? 'scheduled' : 'pending',
    scheduledAt,
    contentType,
    /* 断点随任务存一份：定时任务是在调度器里跑的，请求早就不在了，
     * 不存下来就等于"选了停在第 7 步，到点却直接点了发布"。 */
    breakAt,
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
      runner(job.id, { breakAt }).catch((e) => console.error('[distribute] 任务执行失败', job.id, e && e.message));
    });
  }

  res.json({ ok: true, jobId: job.id, scheduledAt, contentType, mode, goal, executionMode, breakAt, skippedAccounts, capabilityWarnings, syncPlan });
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

// 只读状态查询（GET /api/tencent-sync/status）无调用点，已删除；
// 前端只在 pagehide 时打 POST /api/tencent-sync/close 记分界线。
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

const browserTakeover = require('./lib/browser-takeover').createService({ browser, store, getPlatform });
app.post('/api/jobs/:id/items/:accountId/takeover', wrap(async (req, res) => {
  const result = await browserTakeover.takeover(req.params.id, req.params.accountId);
  res.json(result);
}));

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
  /* paused 也算可重试：它就是"停在断点上等人"，点「继续」本质上就是把条目重跑一遍。
   * 重跑时不带 breakAt —— 「继续」的意思是一直跑完，而不是在同一个断点上再停一次。
   * cancelled 同理：刷新终止是"这批先停下"，用户随时可以把它重新跑起来。 */
  const targets = (job.items || []).filter((it) =>
    !it.syncFromAccountId && ['failed', 'skipped', 'paused', 'need_confirm', 'cancelled'].includes(it.status) && (!only || it.accountId === only));
  if (!targets.length) return res.status(400).json({ ok: false, error: '没有可重试的账号' });
  if (targets.some(it => require('./lib/task-control').isHeld(it.accountId))) {
    return res.status(409).json({ ok: false, error: '账号正由你接管，请先关闭接管窗口再重试自动执行' });
  }

  /* 每个 target 先问检查点（唯一决策点）：「重试」这个动作到底该做什么。
   *   forbid  —— 平台已拒绝，重发大概率仍被拒 → 剔除，交人工改内容
   *   recheck —— 点过发布但结果不明 → 只读回查；重跑就是第二次投稿
   *   resume / retry —— 确认没产生平台写入，按旧逻辑重置重跑
   * 这是防重复发布的关键：改造前所有 target 一律重置重跑。 */
  const forbidden = [];
  const rechecked = [];
  const rerun = [];
  for (const it of targets) {
    const d = jobCheckpoint.decideResume(job, it);
    if (d.action === 'forbid' || d.action === 'done') {
      forbidden.push({ accountId: it.accountId, accountName: it.accountName, reason: d.reason });
      continue;
    }
    if (d.action === 'recheck') {
      rechecked.push({ accountId: it.accountId, accountName: it.accountName, reason: d.reason });
      continue;
    }
    rerun.push({ item: it, decision: d });
  }

  // 专有平台：开关已关就别偷偷续发。重试是对"这一条"的显式动作，
  // 但"关掉开关"通常意味着临时不想再往内部后台推，直接续发会绕过用户的意图。
  // 只对会被真正重跑的条目生效 —— 只读回查不会向平台写任何东西。
  const proprietaryBlocked = rerun
    .map(({ item }) => store.getAccount(item.accountId))
    .filter((acc) => acc && (getPlatform(acc.platform) || {}).proprietary && !proprietary.allows(acc.platform));
  if (proprietaryBlocked.length) {
    const names = [...new Set(proprietaryBlocked.map((acc) => (getPlatform(acc.platform) || {}).name || acc.platform))].join('、');
    return res.status(422).json({
      ok: false,
      code: 'PROPRIETARY_DISABLED',
      error: `这些账号属于未启用参与分发的专有平台：${names}。请先在「专有平台」界面勾选该平台，再重试`,
      disabled: proprietaryBlocked.map((acc) => ({ accountId: acc.id, accountName: accountDisplayName(acc), platform: acc.platform })),
    });
  }
  if (rerun.some(({ item }) => item.syncSubmitAttemptedAt ||
      (!jobStatus.isGoalJob(job) && job.mode === 'submit' && item.status === 'need_confirm'))) {
    return res.status(409).json({ ok: false, code: 'PLATFORM_SYNC_UNCERTAIN', error: '该账号已尝试提交，可能已触发平台同步；请先核对两端作品结果，不能自动重发' });
  }

  if (rerun.length && (b.declaration !== undefined || b.copyright !== undefined)) {
    const content = { ...job.content };
    if (b.declaration !== undefined) content.declaration = normalizeDeclaration(b.declaration);
    if (b.copyright !== undefined) content.copyright = normalizeCopyright(b.copyright);
    store.updateJob(job.id, { content });
  }

  for (const { item: it } of rerun) {
    store.updateJobItem(job.id, it.accountId, {
      status: 'pending',
      /* 重置必须把平台事实一起清干净：留着上一次的 submitted/published 会让
       * decideResume 下次判成 done，条目看起来"已完成"却从未重新执行过。 */
      executionStatus: 'queued',
      platformStatus: 'none',
      validation: null,
      validationReport: null,
      actualMode: '',
      message: '等待重试',
      readyForPublish: false,
      steps: [],
      screenshot: null,
      // 断点标记随重跑清掉：否则条目会一直显示"停在点击发布"这一类过期信息
      pausedAt: null,
      /* 检查点也要清：上一次"点了重试但在落意图之前就失败"（登录失效/租约被占/openStrict 拒绝）
       * 会留下 submissionAttemptedAt，下次 decideResume 直接判成 recheck，
       * 用户就再也无法通过"重试"真正重跑这条。清意图不等于允许重复发布 ——
       * 能走到这里的前提是 decideResume 已经判过 retry（确认没有产生平台写入）。 */
      checkpoint: null,
      manualTakeover: null,
      publishReceipt: null,
      /* 视频上传标记也要清：刷新终止时可能正停在 videoUpload:'uploading'，
       * 不重置会让这一条看起来"还在传"，作品的登记判断（distribution-content）也会一直拦着它。 */
      videoUpload: null,
      publishedExtId: '',
      extId: '',
      shareUrl: '',
      autoConfirm: null,
      shareLink: null,
    });
  }

  if (rerun.length) {
    /* 重试 = 显式要求"把这条再跑一遍"，必须先把刷新留下的「该停了」标志撤掉，
     * 否则执行器一开跑就问 isCancelled，直接又把自己停掉。 */
    jobCancel.clear(job.id);
    store.updateJob(job.id, { status: 'pending', finishedAt: null, error: null, nativeSyncEnabled: true,
      cancelledAt: null, cancelReason: null,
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
  }

  /* 只回查的那部分：不重置、不重跑，直接问平台。串行执行，避免同时开几个浏览器窗口；
   * 账号被别人占着就如实回报，不排队等 —— 这个接口是同步返回结果的。 */
  const recheckResults = [];
  for (const row of rechecked) {
    let lease = null;
    try {
      lease = await accountLease.acquire(row.accountId, {
        owner: 'retry-recheck:' + job.id + ':' + row.accountId, waitMs: 0, reason: '重试分流：只读回查',
      });
      const r = await jobReconcile.reconcile(job.id, row.accountId, { lease, force: true });
      recheckResults.push({
        accountId: row.accountId,
        accountName: row.accountName,
        ok: !!r.ok,
        action: r.action,
        platformStatus: r.platformStatus,
        message: r.message || r.error || '',
        nextRunAt: r.nextRunAt || null,
        reason: row.reason,
      });
    } catch (e) {
      recheckResults.push({
        accountId: row.accountId,
        accountName: row.accountName,
        ok: false,
        code: e && e.code ? e.code : 'RECHECK_FAILED',
        error: (e && e.message) || String(e),
        reason: row.reason,
      });
    } finally {
      if (lease) accountLease.release(lease);
    }
  }

  if (!rerun.length) {
    // 全部都是 forbid / recheck：这不是失败，只是"没有需要重跑的东西"
    return res.json({ ok: true, count: 0, rechecked: recheckResults, forbidden });
  }

  res.json({ ok: true, count: rerun.length, rechecked: recheckResults, forbidden });
}));

/* 终止正在跑的发布任务 —— 「一键分发」右上角那个刷新按钮打的就是这里。
 *
 * 语义只有一条：把手上这批停下来。控制台里已经填好的视频、文案一概不碰（那是前端的事），
 * 平台上已经发出去的作品也不撤回 —— 取消是"别再往下走"，不是"撤销已经发生的事"。
 *
 * 只停 pending/queued/running：scheduled 是用户给未来排的队，刷新页面不该顺手把
 * 明天的稿子取消掉（要停显式传 includeScheduled）。任务记录一律保留，随时可以重试。
 */
app.post('/api/jobs/cancel', wrap(async (req, res) => {
  const b = req.body || {};
  const reason = String(b.reason == null ? '' : b.reason).replace(/\s+/g, ' ').trim().slice(0, 120) || jobCancel.DEFAULT_REASON;
  const includeScheduled = b.includeScheduled === true || b.includeScheduled === 'true';
  if (b.jobId) {
    const job = store.getJob(String(b.jobId));
    if (!job) return res.status(404).json({ ok: false, error: '任务不存在或已被删除' });
    const row = jobCancel.cancelJob(store, job, { reason, includeScheduled });
    if (!row) {
      return res.status(409).json({
        ok: false, code: 'NOT_ACTIVE', status: job.status,
        error: `这条任务的状态是「${job.status}」，没有在跑，不需要终止`,
      });
    }
    console.log('[distribute] 已终止任务', job.id, '取消条目', row.cancelled, '保留条目', row.kept);
    return res.json({ ok: true, count: 1, cancelled: [row] });
  }
  const result = jobCancel.cancelActive(store, { reason, includeScheduled });
  if (result.count) console.log('[distribute] 刷新终止分发', result.count, '个任务', reason);
  res.json({ ok: true, count: result.count, cancelled: result.cancelled, skipped: result.skipped, scheduled: result.scheduled });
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
 * 一键删除「作废的上传任务」：连任务记录带它独占的素材文件一起回收。
 * - scope=void（默认）：已结束、且一条 success 都没有的任务（纯失败/纯待确认）
 * - scope=finished：所有已结束任务（等价上面 DELETE /api/jobs?scope=finished，但会回收文件）
 * 默认 dryRun=true，必须显式传 { dryRun:false } 才真删 —— 防误触。
 * 只清 jobs 和 uploads，不动 contents / 账号 / 日志。
 */
app.post('/api/jobs/purge', wrap(async (req, res) => {
  const body = req.body || {};
  const scope = body.scope === undefined || body.scope === '' ? 'void' : String(body.scope);
  if (!jobPurge.SCOPES.includes(scope)) {
    return res.status(400).json({ ok: false, code: 'BAD_SCOPE', error: 'scope 只支持 void 或 finished' });
  }
  // 只把真正在跑/排队的算作 busy：scheduled 由 matchesScope 排除，不进删除范围，
  // 用 ACTIVE_STATUS 全集会把一条卡死的历史定时任务变成永久闸门。
  const busy = (store.load().jobs || [])
    .filter((job) => jobPurge.ACTIVE_STATUS.includes(job.status) && job.status !== 'scheduled');
  if (busy.length) {
    return res.status(409).json({
      ok: false, code: 'BUSY',
      error: '还有 ' + busy.length + ' 个任务在执行或排队，等它们结束后再清理（清理会摘掉正在回写的记录）',
    });
  }
  const dryRun = body.dryRun !== false;
  const plan = jobPurge.planPurge(store.load(), { scope, uploadDir: UPLOAD_DIR });
  const summary = {
    ok: true,
    dryRun,
    scope,
    jobs: plan.jobs.length,
    jobIds: plan.jobIds,
    files: plan.files.length,
    bytes: plan.bytes,
    freedHuman: plan.freedHuman,
    // plannedDirs = 计划里目标任务自己的截图目录；dirs 在 apply 时才是「真删掉的空目录数」
    plannedDirs: plan.dirs.length,
    dirs: plan.dirs.length,
    sample: plan.jobs.slice(0, 10).map((job) => job.title || job.id),
  };
  if (dryRun) {
    if (plan.errors.length) summary.errors = plan.errors.slice(0, 20);
    return res.json(summary);
  }
  const result = jobPurge.applyPurge(store, plan);
  console.log('[purge] scope=' + scope + ' 删除任务 ' + result.removedJobs + ' 条 / 文件 ' + result.removedFiles +
    ' 个 / 空目录 ' + result.removedDirs + ' 个 / 释放 ' + jobPurge.humanSize(result.freedBytes));
  res.json({
    ...summary,
    jobs: result.removedJobs,
    files: result.removedFiles,
    bytes: result.freedBytes,
    freedHuman: jobPurge.humanSize(result.freedBytes),
    dirs: result.removedDirs,
    // 计划阶段跳过的（命名不符/越界）+ 执行阶段失败的，一起回给调用方
    errors: plan.errors.concat(result.errors).slice(0, 20),
  });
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
  /* 人工确认可以顺带写下"我看到的平台状态"。词表同时接受新旧两套：
   * 旧值留给历史前端与历史数据，新值（published/reviewing/submitted）是现在的口径。 */
  const CONFIRM_PLATFORM_STATUS = ['published', 'reviewing', 'submitted', 'scheduled',
    'success', 'unknown'];
  const platformStatus = CONFIRM_PLATFORM_STATUS.includes(b.platformStatus) ? b.platformStatus : '';

  const r = confirmItem(req.params.id, accountId, {
    source: 'manual',
    message: b.message || '人工确认已完成（在保留的平台窗口里手动处理）',
    platformStatus,
    /* 「结果未明」的条目必须由人显式表态才允许收口：前端那个二次确认弹窗就是在表态。
     * 不传这个字段的调用方（脚本、旧版前端）会被 409 拦下，只能先去平台后台核对。 */
    allowUnknown: b.acknowledgeUnknown === true,
    stepName: '人工确认',
    stepDetail: '在保留的平台窗口里手动完成上传/发布后点「确认已完成」',
  });
  if (!r.ok) {
    return res.status(r.code || 400).json({ ok: false, code: r.errorCode || undefined, error: r.error });
  }

  store.addLog(accountId, 'publish',
    '人工确认已完成 · ' + ((r.item && (r.item.platformName || r.item.platform)) || '未知平台'), 'success');
  res.json({ ok: true, item: r.item, jobStatus: r.jobStatus });
}));

/* ---------------- 条目核验：只读回查 + 校验报告 ---------------- */

// 正在复核中的条目（jobId::accountId）。同一条目并发 recheck 会各开一个浏览器窗口
// 去打同一个账号，除了抢 profile 没有任何好处。
const recheckInflight = new Set();

/**
 * 读一条条目的校验记录。
 * 报告来自条目上的 validationReport（引擎/核验器写入），这里只负责取出 + 脱敏 ——
 * 旧数据里可能混进 Cookie / token 这类东西，出口必须再过一遍 redact()。
 */
app.get('/api/jobs/:id/items/:accountId/validation', wrap(async (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在' });
  const accountId = String(req.params.accountId);
  const item = (job.items || []).find((it) => String(it.accountId) === accountId);
  if (!item) return res.status(404).json({ ok: false, error: '该账号不在这个任务里' });

  const contentType = job.contentType || (job.content && job.content.contentType) || 'video';
  const acc = store.getAccount(accountId);
  const platform = item.platform || (acc && acc.platform) || '';
  const capability = item.capability || (platform ? platformCapability.of(platform, contentType) : null);
  const report = item.validationReport ||
    { status: 'empty', checks: [], note: '该条目还没有校验记录' };

  res.json({
    ok: true,
    validation: jobValidation.redact(item.validation || null),
    report: jobValidation.redact(report),
    capability: jobValidation.redact(capability),
  });
}));

/**
 * 只读复核：回查平台事实。**绝不上传、绝不提交**。
 *
 * 分三种情况先拦在决策点上（lib/job-checkpoint.decideResume）：
 *   forbid —— 平台已拒绝这类内容，复核没有意义，交人工改内容
 *   done   —— 平台状态已经是终态，直接回报，不再开浏览器
 *   其余    —— 走核验器只读回查
 * 账号租约用 waitMs:0：拿不到就立刻 409，不让请求挂在那里等别人跑完。
 */
app.post('/api/jobs/:id/items/:accountId/recheck', wrap(async (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在' });
  const accountId = String(req.params.accountId);
  const item = (job.items || []).find((it) => String(it.accountId) === accountId);
  if (!item) return res.status(404).json({ ok: false, error: '该账号不在这个任务里' });

  const decision = jobCheckpoint.decideResume(job, item);
  if (decision.action === 'forbid') {
    return res.status(409).json({
      ok: false, code: 'RECHECK_FORBIDDEN', error: decision.reason, reason: decision.reason, decision,
    });
  }
  const curPlatform = jobStatus.normalizePlatformStatus(item.platformStatus);
  const needsResultCheck = ['submitted', 'reviewing', 'scheduled'].includes(curPlatform) ||
    (curPlatform === 'published' && (item.validationReport?.requiredMissing || [])
      .some(check => ['submit', 'reconcile'].includes(check.key)));
  if (decision.action === 'done' && !needsResultCheck) {
    return res.json({
      ok: true,
      action: 'done',
      rechecked: false,
      platformStatus: curPlatform,
      nextRunAt: null,
      message: '平台状态已是「' + (jobStatus.PLATFORM_STATUS_LABEL[curPlatform] || curPlatform) + '」，无需复核',
      decision,
    });
  }

  const key = String(job.id) + '::' + accountId;
  if (recheckInflight.has(key)) {
    return res.status(409).json({ ok: false, code: 'RECHECK_IN_FLIGHT', error: '该条目正在复核中，请稍候' });
  }

  let lease;
  try {
    lease = await accountLease.acquire(accountId, {
      owner: 'recheck:' + key, waitMs: 0, reason: '只读回查平台结果',
    });
  } catch (e) {
    return res.status(409).json({
      ok: false,
      code: 'ACCOUNT_BUSY',
      error: '账号环境正被占用，稍后再复核' + (e && e.holder && e.holder.owner ? '（' + e.holder.owner + '）' : ''),
      holder: (e && e.holder) || null,
    });
  }

  recheckInflight.add(key);
  try {
    const r = await jobReconcile.reconcile(job.id, accountId, { lease, force: true });
    if (!r.ok) return res.status(r.code || 400).json({ ok: false, error: r.error });
    store.addLog(accountId, 'recheck', '只读回查：' + r.message, r.platformStatus === 'rejected' ? 'warn' : 'info');
    res.json({
      ok: true,
      action: r.action,
      rechecked: true,
      platformStatus: r.platformStatus,
      message: r.message,
      nextRunAt: r.nextRunAt,
      checks: jobValidation.redact(r.checks),
      content: jobValidation.redact(r.content || null),
      decision,
    });
  } finally {
    recheckInflight.delete(key);
    accountLease.release(lease);
  }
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
// 登录到期状态挂在同一个响应里（loginTtl），前端复用同一次轮询，不再多开一条通道
app.get('/api/account-watch', (req, res) => {
  res.json(Object.assign(accountWatch.status(), { loginTtl: loginTtl.status() }));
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

// 登录到期配置：TTL / 扫描间隔 / 平台范围 / 开关（改完立刻重启定时器）
app.post('/api/login-ttl/config', wrap(async (req, res) => {
  const config = loginTtl.writeConfig(req.body || {});
  res.json({ ok: true, config, status: loginTtl.status() });
}));

/* ---------------- 跨链风控冷却 ---------------- */
// 采集 / 发布 / 巡检 / 回查 共用同一份冷却状态（lib/platform-risk.js）。
// 前端要能看到「哪个平台现在不能碰」，否则用户只会看到一堆莫名的 need_confirm。
app.get('/api/risk', (req, res) => {
  res.json({ ok: true, cooldownMs: require('./lib/platform-risk').cooldownMs(), paused: require('./lib/platform-risk').list() });
});

// 人工过完验证后手动解除冷却
app.post('/api/risk/:platform/clear', wrap(async (req, res) => {
  const platform = String(req.params.platform || '');
  const removed = require('./lib/platform-risk').clear(platform);
  res.json({ ok: true, platform, cleared: removed, paused: require('./lib/platform-risk').list() });
}));

/* ---------------- AI 辅助调试接口（只追加：不要改动上方任何路由） ----------------
   外部 AI agent（WorkBuddy / Codex / DeepSeek Harness）看页面、按 ref 操作、写回规则；
   用户手动接管浏览器时录制操作。全程只读 data/db.json、只写 data/ai-assist/**。
   安全边界见 docs/ai-assist.md 与 lib/ai-assist.js 头部注释。 */
require('./lib/ai-assist').registerRoutes(app, wrap);
require('./lib/ai-monitor').createMonitor({
  dataDir: store.DATA_DIR, store,
}).registerRoutes(app, wrap);

/* ---------------- Photoshop 图层编辑（本地 PS 桥接） ----------------
   契约见 docs/photoshop-bridge.md，实现见 lib/photoshop.js / lib/ps-jsx.js。
   三条设计约束：
   1) 服务端不做图像合成：每个图层各自导出 PNG（PS 隔离导出 / 模拟后端直接给源图），
      前端用 <img> 叠加渲染，拖动只改 CSS，松手才回写 Photoshop —— 拖动零延迟；
   2) Photoshop 一个实例同时只能跑一段 JSX，lib/photoshop.js 内部把所有调用串行化了；
   3) 本机 Photoshop 过不了正版校验时不许绕过，改用模拟后端（AH_PS=mock 或下面的
      POST /api/ps/mock）演示完整流程。 */
const photoshop = require('./lib/photoshop');
const PS_INPUT_DIR = path.join(photoshop.dirs.DATA_DIR, 'inputs');
fs.mkdirSync(PS_INPUT_DIR, { recursive: true });
const psUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, PS_INPUT_DIR),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + require('crypto').randomBytes(4).toString('hex') + (path.extname(fixOriginalName(file.originalname) || '') || '')),
  }),
  fileFilter: uploadSafety.fileFilter,
  limits: { fileSize: 200 * 1024 * 1024, files: 1 },
});

// 桥接层的错误码 → HTTP 状态，前端按 code 走不同引导（连不上 PS / 图层找不到 / 图片格式不对）
const PS_STATUS_BY_CODE = {
  PS_UNAVAILABLE: 503,
  PS_TIMEOUT: 504,
  PS_NO_DOCUMENT: 409,
  PS_LAYER_NOT_FOUND: 404,
  PS_LAYER_AMBIGUOUS: 409,
  PS_LAYER_READONLY: 409,
  PS_TEXT_CONFLICT: 409,
  PS_LAYER_REQUIRED: 400,
  PS_IMAGE_MISSING: 400,
  PS_IMAGE_UNSUPPORTED: 400,
  PS_BAD_REQUEST: 400,
  PS_DISABLED: 400,
  PS_MOCK_UNSUPPORTED: 400,
  PS_MOCK_NO_SAVE: 409,
  PS_EXPORT_FAILED: 500,
  PS_HOST_FAILED: 500,
  PS_JSX_ERROR: 502,
};

function psStatusOf(error) {
  if (error && !error.status) error.status = PS_STATUS_BY_CODE[error.code] || 500;
  return error;
}

/** 统一出口：桥接层抛的错都带上 HTTP 状态再交给 wrap() 收口 */
const psRoute = (fn) => async (req, res) => {
  try {
    const body = await fn(req, res);
    if (body !== undefined && !res.headersSent) res.json(body);
  } catch (error) {
    throw psStatusOf(error);
  }
};

function psSendFile(res, file, contentType) {
  const name = path.basename(file);
  res.setHeader('Content-Type', contentType || (path.extname(file).toLowerCase() === '.jpg' ? 'image/jpeg' : 'image/png'));
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.sendFile(file);
}

app.get('/api/ps/status', psRoute(async () => {
  const state = await photoshop.status();
  return { ok: true, ...state, mode: photoshop.modeInfo() };
}));

app.post('/api/ps/connect', psRoute(async (req) => {
  const body = req.body || {};
  const result = await photoshop.connect({ launch: body.launch !== false });
  return { ok: !!result.ok, ...result, mode: photoshop.modeInfo() };
}));

// 运行期切换模拟后端：本机 PS 起不来时，用户点一下就能继续用编辑器
app.post('/api/ps/mock', psRoute(async (req) => {
  const body = req.body || {};
  const enabled = body.enabled === null || body.enabled === undefined ? null : !!body.enabled;
  const mode = photoshop.setMock(enabled);
  // reset=true 时把模拟模式的示例文档清回默认那一份（真后端下是空操作）
  const reset = body.reset ? await photoshop.resetMock() : null;
  const state = await photoshop.status();
  return reset ? { ok: true, mode, status: state, reset } : { ok: true, mode, status: state };
}));

app.post('/api/ps/open', psRoute(async (req) => {
  const body = req.body || {};
  const templateId = String(body.templateId || '');
  // 打开/新建之后 PS 的活动文档索引可能不是 0（已经开了别的文档），必须用返回的 index 回查，
  // 否则 inspect 会拿到另一份文档，前端看到的图层和实际操作的不是同一个。
  let docIndex = body.document;
  let opened = null;
  if (templateId === 'builtin-demo') {
    opened = await photoshop.createSample({ width: body.width, height: body.height, title: body.title || 'AccountHub 示例模板' });
  } else if (templateId) {
    const template = photoshop.templates().items.find((item) => item.id === templateId);
    if (!template) throw psStatusOf(new photoshop.PsError(`模板不存在：${templateId}`, 'PS_IMAGE_MISSING'));
    opened = await photoshop.openDocument({ path: template.path });
  } else if (body.path) {
    opened = await photoshop.openDocument({ path: body.path });
  } else {
    throw psStatusOf(new photoshop.PsError('请给出要打开的 PSD 路径或 templateId', 'PS_BAD_REQUEST'));
  }
  if (opened && opened.document && Number.isFinite(Number(opened.document.index))) docIndex = opened.document.index;
  const view = await photoshop.inspectDocument({ document: docIndex, images: body.images });
  return { ok: true, opened, ...view };
}));

app.get('/api/ps/inspect', psRoute(async (req) => {
  const view = await photoshop.inspectDocument({
    document: req.query.document,
    images: req.query.images,
  });
  return { ok: true, ...view };
}));

app.post('/api/ps/replace-layer', psRoute(async (req) => {
  const body = req.body || {};
  const result = await photoshop.replaceLayer({
    document: body.document,
    layer: body.layer,
    imagePath: body.imagePath || body.path,
    fit: body.fit,
    align: body.align,
    name: body.name,
    opacity: body.opacity,
    blend: body.blend,
  });
  return { ok: true, ...result };
}));

app.post('/api/ps/replace-text', psRoute(async (req) => {
  const { document, documentId, layer, text, expectedText } = req.body || {};
  return photoshop.replaceText({ document, documentId, layer, text, expectedText });
}));

// 上传一张本地图片到 PS 输入目录，返回的 path 直接喂给 replace-layer
app.post('/api/ps/upload', psUpload.single('file'), psRoute(async (req) => {
  if (!req.file) throw psStatusOf(new photoshop.PsError('没有收到图片文件（字段名 file）', 'PS_IMAGE_MISSING'));
  const file = req.file;
  return {
    ok: true,
    path: file.path,
    name: fixOriginalName(file.originalname) || path.basename(file.path),
    size: file.size,
    url: photoshop.fileUrl(file.path),
  };
}));

app.post('/api/ps/move-layer', psRoute(async (req) => {
  const body = req.body || {};
  const result = await photoshop.moveLayer({
    document: body.document,
    layer: body.layer,
    x: body.x, y: body.y, dx: body.dx, dy: body.dy,
  });
  return { ok: true, ...result };
}));

app.post('/api/ps/transform-layer', psRoute(async (req) => {
  const body = req.body || {};
  const result = await photoshop.transformLayer({
    document: body.document,
    layer: body.layer,
    scale: body.scale,
    rotation: body.rotation,
    width: body.width,
    height: body.height,
    x: body.x, y: body.y,
    opacity: body.opacity,
    visible: body.visible,
  });
  return { ok: true, ...result };
}));

app.get('/api/ps/layer-image', psRoute(async (req, res) => {
  const file = photoshop.layerImageFile(req.query.k);
  if (!file) {
    res.status(404).json({ ok: false, code: 'PS_LAYER_IMAGE_MISSING', error: '图层图片缓存不存在或已失效，请刷新画布（inspect）后重试' });
    return undefined;
  }
  psSendFile(res, file, 'image/png');
  return undefined;
}));

app.get('/api/ps/file', psRoute(async (req, res) => {
  const file = photoshop.dataFile(req.query.p);
  if (!file) {
    res.status(404).json({ ok: false, code: 'PS_FILE_MISSING', error: '文件不存在' });
    return undefined;
  }
  psSendFile(res, file, path.extname(file).toLowerCase() === '.jpg' || path.extname(file).toLowerCase() === '.jpeg' ? 'image/jpeg' : 'image/png');
  return undefined;
}));

app.get('/api/ps/export-file', psRoute(async (req, res) => {
  const file = photoshop.exportFile(req.query.name);
  if (!file) {
    res.status(404).json({ ok: false, code: 'PS_EXPORT_MISSING', error: '导出文件不存在' });
    return undefined;
  }
  psSendFile(res, file, path.extname(file).toLowerCase() === '.jpg' ? 'image/jpeg' : 'image/png');
  return undefined;
}));

app.post('/api/ps/export', psRoute(async (req) => {
  const body = req.body || {};
  const result = await photoshop.exportDocument({
    document: body.document,
    format: body.format,
    width: body.width,
    quality: body.quality,
    path: body.path,
    dataUrl: body.dataUrl,
  });
  return { ok: true, ...result };
}));

app.post('/api/ps/save', psRoute(async (req) => {
  const body = req.body || {};
  const result = await photoshop.saveDocument({ document: body.document, path: body.path });
  return { ok: true, ...result };
}));

app.get('/api/ps/templates', psRoute(async () => photoshop.templates()));

app.post('/api/ps/sample', psRoute(async (req) => {
  const body = req.body || {};
  const created = await photoshop.createSample({
    width: body.width, height: body.height, title: body.title,
    imagePath: body.imagePath, path: body.path, background: body.background,
  });
  // 新建的文档排在最后，索引不是 0 → 用 createSample 返回的 index 回查，别拿错文档。
  const createdIndex = created && created.document && Number.isFinite(Number(created.document.index))
    ? Number(created.document.index)
    : body.document;
  const view = await photoshop.inspectDocument({ document: createdIndex });
  return { ok: true, created, ...view };
}));

/* ---------------- 未匹配的接口 & 异常兜底 ----------------
   静态目录之后：/api 下没有任何路由命中的请求，回 JSON 而不是 Express 默认的 HTML 404
   （前端 fetch().json() 拿到 HTML 会抛 "Unexpected token <"，把「接口写错了」伪装成解析错误）。 */
app.use('/api', (req, res) => {
  res.status(404).json({
    ok: false,
    code: 'NO_ROUTE',
    error: '接口不存在：' + req.method + ' ' + req.originalUrl,
  });
});

// 4 参数错误中间件：body-parser / multer 这类在进入路由之前就抛错的场景走这里。
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err); // 响应已发出，只能交给 Node 默认处理，不能再写一次
  const message = err && err.message ? String(err.message) : String(err || '未知错误');
  const type = err && err.type;

  if (type === 'entity.too.large') {
    console.error('[api]', req.method, req.originalUrl, '请求体过大：' + message);
    return res.status(413).json({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: '请求体超过限制（当前 2MB）' });
  }
  if (type === 'entity.parse.failed') {
    console.error('[api]', req.method, req.originalUrl, 'JSON 解析失败：' + message);
    return res.status(400).json({ ok: false, code: 'BAD_JSON', error: '请求体不是合法 JSON' });
  }

  const status = [err && err.status, err && err.statusCode].map(Number)
    .find((code) => Number.isInteger(code) && code >= 400 && code <= 599) || 500;
  // 只回 message，不回 stack：栈里有本机路径，不该出现在 HTTP 响应里
  console.error('[api]', req.method, req.originalUrl, message);
  res.status(status).json({ ok: false, code: (err && err.code) || 'INTERNAL', error: message });
});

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

// 由「重启服务」拉起的接管进程：旧进程可能还在关浏览器（最多 12s 才硬退出），
// 端口没释放就 listen 会 EADDRINUSE。手动启动时端口被占应该立刻报错退出（多半是重复启动），
// 但接管模式必须退避重试 —— 否则「重启」等于把服务关掉不还。
const RESTART_TAKEOVER = process.env.AH_RESTART_TAKEOVER === '1';
// 45 × 1s，比旧进程的 12s 硬兜底宽松得多，也给关掉多个账号浏览器留足余量
const TAKEOVER_RETRY_LIMIT = 45;

let server = null;
let listenAttempts = 0;

function startServer() {
  server = app.listen(PORT, '127.0.0.1', (error) => {
    // Express 5 把监听失败（端口被占等）交给回调，而不是抛异常。
    // 不判这个 error 就会「假启动」：控制台照样打印「已启动」，界面却连不上。
    if (error) {
      if (RESTART_TAKEOVER && error.code === 'EADDRINUSE' && listenAttempts < TAKEOVER_RETRY_LIMIT) {
        listenAttempts += 1;
        console.log('[init] 旧进程尚未释放端口，1s 后重试 listen（' + listenAttempts + '/' + TAKEOVER_RETRY_LIMIT + '）');
        try { server.close(); } catch (e) {}
        setTimeout(startServer, 1000);
        return;
      }
      console.error('[init] 监听失败：' + (error.code || '') + ' ' + (error.message || error));
      if (error.code === 'EADDRINUSE') {
        console.error('[init] 127.0.0.1:' + PORT + ' 已被占用：' +
          (RESTART_TAKEOVER
            ? '接管进程重试 ' + TAKEOVER_RETRY_LIMIT + ' 次仍未拿到端口，旧进程可能卡住了。'
            : '可能已有一个实例在跑。请先关掉它，或用 AH_PORT=其它端口 启动。'));
      }
      process.exitCode = 1;
      return;
    }
    onListening();
  });
}

function onListening() {
  // Clear after taking ownership of the port, never while the old service runs.
  try {
    const cleared = require('./lib/content-screenshot-routes').resetContentScreenshots(store);
    console.log('[init] 已清零后台数据截图：' + cleared.files + ' 张图片，' + cleared.rows + ' 条记录');
  } catch (e) { console.error('[init] 清理后台数据截图失败：' + e.message); }
  // 凭据文件里是明文密码，启动时补一次权限收紧（修复历史上被继承成 Authenticated Users 可读）
  try { require('./lib/xccqc').hardenCredentialFile(); } catch (e) { console.warn('[init] 凭据权限收紧失败：' + e.message); }
  uploadCleanup.start();
  platformSync.start();
  for (const job of store.load().jobs || []) if (['pending', 'queued', 'running', 'scheduled'].includes(job.status) && !job.nativeSyncEnabled) {
    store.updateJob(job.id, { nativeSyncEnabled: true, syncRequestedAccountIds: (job.items || []).map(item => item.accountId) });
  }
  /* 服务重启（手动重启、崩溃、关窗口）后，上一个进程里在跑的任务不会再有人推进：
   * 不清理它就永久显示「进行中」，条目永远停在最后一条 message 上。
   * 定时任务（scheduled）交给调度器接管，paused 是等人点「继续」的断点，都不在这里动。
   *
   * 检查点驱动：逐条问 decideResume，而不是把 running/pending 一律改 failed。
   * 最要紧的一条是"提交不明"（点过发布、没有结果记录）—— 标 failed 会诱导人再点一次发布，
   * 那正是重复投稿的来源。这类条目只回查，任务也不直接判失败。 */
  try {
    const at = new Date().toISOString();
    let totalSubmitUnknown = 0;
    for (const job of store.load().jobs || []) {
      if (!['pending', 'queued', 'running'].includes(job.status)) continue;
      let submitUnknown = 0;
      let interrupted = 0;
      // 一次性改完 items 再落盘：updateJobItem 每次都会写整个 db.json，几十个账号启动会被拖慢。
      const items = (job.items || []).map((item) => {
        // 只看这个进程里可能还在跑的条目；已有终态的条目一个字都不动
        const active = ['running', 'pending', 'queued'].includes(item.status) ||
          ['running', 'queued'].includes(String(item.executionStatus || ''));
        if (!active) return item;
        const d = jobCheckpoint.decideResume(job, item);
        if (d.action === 'done') {
          /* 上次重启前其实已经完成 —— 但必须把终态写下来。
           * 原样返回会让条目永远停在 running：重试目标只收 failed/skipped/paused/need_confirm，
           * running 进不去，于是这条既不会自己结束、也没有任何人工收口通道，只能删任务。
           * 结论按平台事实折算，不统一写 success（rejected 就是 failed）。 */
          const plat = jobStatus.normalizePlatformStatus(item.platformStatus);
          const ok = plat !== 'rejected';
          return {
            ...item,
            status: ok ? 'success' : 'failed',
            executionStatus: ok ? 'completed' : 'failed',
            message: item.message || ('平台状态已是「' + (jobStatus.PLATFORM_STATUS_LABEL[plat] || plat) + '」，无需再执行'),
            at,
          };
        }
        const cp = jobCheckpoint.readCheckpoint(item);
        if (d.action === 'recheck' && cp.submissionAttemptedAt) {
          submitUnknown += 1;
          return {
            ...item,
            status: 'need_confirm',
            executionStatus: 'retry_wait',
            platformStatus: 'submit_unknown',
            message: '服务重启时提交结果未确认，将只回查不重发',
            checkpoint: Object.assign({}, cp, { nextRunAt: new Date(Date.now() + 30000).toISOString() }),
            at,
          };
        }
        // 其余保持原有中断处理：跑过一半的标失败，还没开始的只更新文案（下次重试仍可执行）
        interrupted += 1;
        if (item.status === 'running') {
          return { ...item, status: 'failed', executionStatus: 'failed', message: '任务被服务重启中断，请重新发起', at };
        }
        return { ...item, message: '任务已中断，本条未执行', at };
      });

      /* 任务级：还有条目停在 running → failed（旧行为）；
       * 有提交不明 → paused，让它在列表里看得见、可被 recheck/后台核验接手，而不是判死；
       * 条目其实都已收口（success/skipped）→ finished；否则 failed。 */
      const stillRunning = items.some((it) => it.status === 'running');
      const allConcluded = items.length > 0 && items.every((it) => it.status === 'success' || it.status === 'skipped');
      let status = 'failed';
      if (stillRunning) status = 'failed';
      else if (submitUnknown > 0) status = 'paused';
      else if (allConcluded) status = 'finished';

      store.updateJob(job.id, {
        items,
        status,
        finishedAt: status === 'paused' ? null : at,
        syncChecking: false,
        error: status === 'failed'
          ? (job.error || '服务重启导致任务中断；已完成的账号结果保留，未处理的账号需要重新发起')
          : status === 'paused'
            ? '服务重启时有 ' + submitUnknown + ' 条提交结果未确认，只回查不重发'
            : null,
      });
      totalSubmitUnknown += submitUnknown;
      console.warn('[init] 已收尾服务重启遗留的任务 ' + job.id + ' → ' + status +
        (submitUnknown ? '（' + submitUnknown + ' 条提交不明，已转为只回查）' : ''));
    }
    if (totalSubmitUnknown) {
      console.warn('[init] 重启恢复：' + totalSubmitUnknown + ' 条提交结果未明的条目已标记为 submit_unknown，将只回查不重发');
    }
  } catch (e) { console.warn('[init] 收尾遗留任务失败：' + e.message); }
  const accountCount = store.listAccounts().length;
  if (accountCount === 0 && process.env.AH_NO_SEED !== '1') {
    try {
      demo.seedAll();
      console.log('[init] 已生成 5 个示例账号与示例数据（可在界面上一键清空）');
    } catch (e) {
      console.error('[init] 示例数据生成失败', e.message);
    }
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

  // 登录到期：视频号服务端 session 24 小时必失效，到点直接判失效，不等巡检复核
  try {
    // 必须在 start() 之前同步回填：巡检 / 平台同步都可能先跑一轮并写入 "现在"，
    // 那样 24 小时基准每次重启都被归零，功能等于静默失效
    try {
      const bf = loginTtl.backfill();
      if (bf.backfilled.length) {
        console.log('  登录到期 已回填 ' + bf.backfilled.length + ' 个账号的刷新基准（按最近检测时间推算）');
      }
    } catch (e) {
      console.log('  登录到期 回填失败（' + e.message + '）');
    }
    const started = loginTtl.start();
    const t = loginTtl.status();
    const names = t.platforms.map((id) => (getPlatform(id) || {}).name || id).join(' / ');
    console.log('  登录到期 ' + (started
      ? '已启用（满 ' + Math.round(t.ttlMs / 3600000) + ' 小时自动判失效，检查 ' + names + '）'
      : t.enabled ? '已在运行' : '已关闭'));
  } catch (e) {
    console.log('  登录到期 未启用（' + e.message + '）');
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
}

startServer();

async function shutdown() {
  // 硬兜底：关浏览器是逐个 CDP 通信，卡住时既不退出也不释放端口 —— 重启脚本等 40 秒
  // 后放弃、新进程没起来，服务就永久停摆。所以无论如何 12 秒后强制退出。
  // unref 让这个定时器不撑住事件循环：正常路径下 process.exit 会先发生。
  const hardExit = setTimeout(() => {
    console.error('[exit] 关闭超时（12s），强制退出');
    try { store.flush(); } catch (e) { console.error('[exit] 兜底落盘失败：' + e.message); }
    process.exit(1);
  }, 12000);
  hardExit.unref?.();
  await phoneHub.closeAll();
  platformSync.stop();
  accountWatch.stop();
  loginTtl.stop();
  uploadCleanup.stop();
  require('./lib/auto-share').stop();
  try {
    require('./lib/auto-confirm').stop();
  } catch (e) {}
  console.log('\n[exit] 正在关闭所有账号浏览器…');
  try {
    require('./lib/scheduler').stop();
  } catch (e) {}
  // 关浏览器失败不能让后面的落盘 / 关监听 / 退出被跳过，否则端口不释放、数据也丢了
  try {
    await browser.closeAll();
  } catch (e) {
    console.error('[exit] 关闭浏览器失败：' + e.message);
  }
  let exitCode = 0;
  try { store.flush(); }
  catch (error) { exitCode = 1; console.error('[exit] 数据保存失败，请保留现有数据库和备份：', error.message); }
  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode), 2500);
}
if (RESTART_TAKEOVER) {
  // 接管进程刚起来时最容易吃到「用户关旧窗口」那一下 Ctrl+C：此时它还没拿到端口，
  // 一按就死，重启就变成「服务没了」。接管窗口（60s）内忽略，之后恢复正常退出行为，
  // 否则任务栏里会留下一个 Ctrl+C 也杀不掉的进程。
  let takingOver = true;
  const takeoverTimer = setTimeout(() => { takingOver = false; }, 60000);
  takeoverTimer.unref?.();
  const guard = (signal) => {
    if (takingOver) {
      console.log('[init] 接管窗口内忽略 ' + signal + '（正在等待旧进程释放端口）');
      return;
    }
    shutdown();
  };
  process.on('SIGINT', () => guard('SIGINT'));
  process.on('SIGBREAK', () => guard('SIGBREAK'));
  process.on('SIGTERM', shutdown);
} else {
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
