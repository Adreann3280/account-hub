'use strict';
/**
 * 浏览器内核层：一个账号 = 一个持久化浏览器上下文
 *
 * 隔离手段（从硬到软）：
 *   1. 独立 userDataDir   -> Cookie / localStorage / IndexedDB / Cache / ServiceWorker 天然分离
 *   2. 独立进程           -> 上下文之间不共享内存、不共享 GPU 缓存
 *   3. 独立代理           -> 出口 IP 分离
 *   4. 指纹注入           -> UA / UA-CH / 屏幕 / 硬件 / WebGL / Canvas / Audio / 时区 一致化
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { chromium } = require('playwright-core');
const { buildInjection } = require('./inject');
const { humanizeWaits } = require('./human-pacing');
const { buildUAData, readBrowserVersion, alignFingerprint } = require('./fingerprint');
const { getPlatform } = require('./platforms');
const { authLike } = require('./authlike');
const extensions = require('./extensions');
const store = require('./store');

/* ---------- 可执行文件定位 ---------- */
function findChromium() {
  if (process.env.AH_CHROME_PATH && fs.existsSync(process.env.AH_CHROME_PATH)) {
    return { path: process.env.AH_CHROME_PATH, kind: 'custom' };
  }
  const pwRoot = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  if (fs.existsSync(pwRoot)) {
    const dirs = fs
      .readdirSync(pwRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const d of dirs) {
      for (const sub of ['chrome-win64', 'chrome-win']) {
        const p = path.join(pwRoot, d, sub, 'chrome.exe');
        if (fs.existsSync(p)) return { path: p, kind: 'chromium', version: d };
      }
    }
  }
  const edges = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ];
  for (const p of edges) if (fs.existsSync(p)) return { path: p, kind: 'edge' };
  return null;
}

const EXEC = findChromium();

/* ---------- 会话表 ---------- */
const sessions = new Map(); // accountId -> { context, headless, startedAt, lastUsedAt }

function isRunning(accId) {
  const s = sessions.get(accId);
  return !!s && !!s.context;
}

function sessionInfo(accId) {
  const s = sessions.get(accId);
  if (!s) return null;
  return { running: true, headless: s.headless, background: !!s.background, windowPlacement: s.windowPlacement,
    startedAt: s.startedAt, pages: s.context.pages().length,
    extensions: s.extensions || [], extensionState: s.extensionState || null,
    ...(s.provider ? { provider: s.provider, profileId: s.profileId } : {}) };
}

/* ---------- 启动参数 ---------- */
function launchArgs(fp, display) {
  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,OptimizationHints,MediaRouter,CalculateNativeWinOcclusion',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--lang=' + (fp.locale || 'zh-CN'),
    ...(display ? require('./browser-display').launchArgs(display) : ['--window-position=0,0', '--start-maximized']),
    '--font-render-hinting=none',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
  // 注意：不要手动加 --remote-debugging-*，Playwright 自己接管调试连接
  return args;
}

async function applyCDP(context, page, fp) {
  try {
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setUserAgentOverride', {
      userAgent: fp.ua,
      acceptLanguage: fp.languages.join(','),
      platform: fp.platform,
      userAgentMetadata: buildUAData(fp),
    });
    // 触摸点、时区、语言在渲染进程层面的兜底
    await session.send('Emulation.setTimezoneOverride', { timezoneId: fp.timezone });
    await session.send('Emulation.setLocaleOverride', { locale: fp.locale });
  } catch (e) {
    // CDP 在个别页面上会失效，不影响主流程
  }
}

// Exclusive publishing uses an account lease and verifies the actual display.
// Legacy headless requests now select a headed window on the virtual display.
async function openStrict(acc, options = {}) {
  require('./task-control').assertOpen(acc.id, options.manualAccess);
  const leaseMod = require('./account-lease');
  const background = options.background ??
    (options.executionMode ? options.executionMode !== 'headed' : options.headless !== false);
  const owner = String(options.owner || ('strict:' + acc.id));
  const reason = String(options.reason || '后台任务');

  const ownLease = !options.lease;
  const lease = options.lease || await leaseMod.acquire(acc.id, {
    owner,
    ttlMs: options.leaseTtlMs,
    waitMs: options.waitMs,
    reason,
  });

  try {
    const existing = sessions.get(acc.id);
    if (background && existing?.context && !existing.background && !existing.headless) {
      if (options.allowSwitch) await close(acc.id);
      else throw Object.assign(new Error('账号的人工操作窗口正在使用，请关闭该窗口后重试虚拟屏幕任务'),
        { code: 'HEADED_SESSION_ACTIVE' });
    }
    const r = await open(acc, { ...options, background, headless: false });
    if (r.actualMode !== 'headed' || background && r.windowPlacement?.kind !== 'virtual') {
      throw Object.assign(new Error('浏览器窗口未处于请求的虚拟显示器上'), { code: 'VIRTUAL_DISPLAY_PLACEMENT_FAILED' });
    }
    leaseMod.renew(lease);
    return Object.assign({}, r, {
      lease,
      sessionOwner: lease.owner,
      generation: lease.generation,
    });
  } catch (e) {
    // 只释放自己拿的租约。调用方传进来的由调用方负责，否则会把外层还在用的租约放掉。
    if (ownLease) leaseMod.release(lease);
    throw e;
  }
}

const opening = new Map();
function isOpening(accId) { return opening.has(accId); }
async function open(acc, options = {}) {
  options = { ...options, background: options.background ??
    (options.executionMode ? options.executionMode !== 'headed' : options.headless === true) };
  require('./task-control').assertOpen(acc.id, options.manualAccess);
  const previous = opening.get(acc.id) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => openAccount(acc, options));
  opening.set(acc.id, pending);
  try {
    const result = await pending;
    require('./task-control').protectContext(result.context);
    if (require('./task-control').cancelled()) {
      if (!require('./task-control').isHeld(acc.id)) {
        await require('./task-control').cleanup(() => result.context.close()).catch(() => {});
      }
      require('./task-control').assertOpen(acc.id, false);
    }
    const task = require('./task-control').current();
    if (task && result.page) result.page.accountHubTask = { jobId: task.jobId, accountId: task.accountId };
    return result;
  } finally { if (opening.get(acc.id) === pending) opening.delete(acc.id); }
}
async function openAccount(acc, options = {}) {
  require('./task-control').assertOpen(acc.id, options.manualAccess);
  options.signal?.throwIfAborted();
  if (options.extra && Object.keys(options.extra).length) throw Error('禁止覆盖账号浏览器的隔离启动参数');
  if (acc.browserBinding) {
    if (acc.browserBinding.provider !== 'bitbrowser') throw Error('账号浏览器绑定类型无效');
    return openBitBrowser(acc, options);
  }
  const accId = acc.id;
  const existing = sessions.get(accId);
  const background = options.background;
  const display = background ? await require('./browser-display').target() : null;

  if (existing && existing.context && existing.headless) {
    await close(accId);
  } else if (existing && existing.context) {
    // 登录态 UI 探针页（lib/login-ui.js）不是"用户正在看的页面"：它停在后台，
    // 交给调用方会让 open 把探针页导航走、二维码也开在探针页上，用户反而看不到登录页。
    const pages = existing.context.pages().filter((p) => !p.accountHubProbe && !p.isClosed());
    // 分发使用独立标签页，避免下一条内容覆盖尚待人工确认的编辑器。
    // newPage=true 时必须新开一张：这样 navigateIfReused=false 就绝不会把
    // 用户正在看/正在填的那张页面导航走（后台核验依赖这一点）。
    const separateWindow = background && !existing.background && pages.length;
    const page = separateWindow ? await require('./browser-display').newWindow(existing.context, display)
      : options.newPage || !pages.length ? await existing.context.newPage() : pages[pages.length - 1];
    existing.lastUsedAt = Date.now();
    if (options.signal?.aborted) {
      if (options.newPage || separateWindow) await require('./collect-policy').boundedCleanup(() => page.close());
      options.signal.throwIfAborted();
    }
    if (page) {
      try {
        if (display) await require('./browser-display').place(existing.context, page, display);
        else if (existing.background || page.accountHubDisplay?.kind === 'virtual') {
          await require('./browser-display').place(existing.context, page, await require('./browser-display').target('primary'));
          existing.background = false;
          existing.windowPlacement = page.accountHubDisplay;
        }
      } catch (error) {
        if (options.newPage || separateWindow) await page.close().catch(() => {});
        throw error;
      }
      // bringToFront=false 用于后台任务：别把用户正在操作的窗口顶到最前面、抢走焦点
      if (!background && options.bringToFront !== false) await page.bringToFront().catch(() => {});
      if (options.url && options.navigateIfReused !== false) await page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    }
    // 统一在出口套一层「等待抖动」，覆盖全部 waitForTimeout 调用点（含以后新增的）
    humanizeWaits(page);
    return { reused: true, context: existing.context, page, actualMode: 'headed', windowPlacement: page.accountHubDisplay };
  }

  if (!EXEC) throw new Error('未找到可用的 Chromium / Edge 内核，请设置环境变量 AH_CHROME_PATH');

  const version = await readBrowserVersion(EXEC.path);
  options.signal?.throwIfAborted();
  if (version) EXEC.fullVersion = version;
  const fp = alignFingerprint(acc.fingerprint, version);
  const userDataDir = require('./environment').profilePath(store.PROFILES_DIR, accId);
  fs.mkdirSync(userDataDir, { recursive: true });
  const realRoot = fs.realpathSync(store.PROFILES_DIR), realProfile = fs.realpathSync(userDataDir);
  if (realProfile.toLowerCase() !== path.join(realRoot, accId).toLowerCase()) throw Error('账号目录存在跨目录链接，已阻止环境混用');

  const proxy = acc.proxy && acc.proxy.server
    ? {
        server: acc.proxy.server,
        username: acc.proxy.username || undefined,
        password: acc.proxy.password || undefined,
      }
    : undefined;

  // 扩展只能在启动时侧载：公众号账号（默认）起窗口就带壹伴，起来以后补不了
  const extList = extensions.forPlatform(acc.platform);
  const extArgs = extensions.launchArgs(extList);

  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(options.signal ? { timeout: 45000 } : {}),
    executablePath: EXEC.path,
    headless: false,
    args: [
      ...launchArgs(fp, display),
      ...extArgs,
      ...(getPlatform(acc.platform)?.bypassSystemProxy && !proxy ? ['--no-proxy-server'] : []),
    ],
    // 侧载扩展时必须把 Playwright 默认塞进来的 --disable-extensions 一起摘掉，
    // 否则 --load-extension 静默失效（见 lib/extensions.js 顶部说明）
    ignoreDefaultArgs: extensions.ignoreDefaultArgs(extList, ['--enable-automation']),
    proxy,
    locale: fp.locale,
    timezoneId: fp.timezone,
    userAgent: fp.ua,
    viewport: null,
    colorScheme: 'light',
    acceptDownloads: true,
    bypassCSP: false,
  });
  require('./task-control').protectContext(context);

  // 扩展是启动参数决定的，起来以后确认一下有没有真的挂上（MV3 会以 service worker 出现）
  const extensionState = extList.length
    ? await extensions.inspect(context, 2500).catch(() => ({ ok: false, workers: [], ids: [] }))
    : null;
  if (extensionState && !extensionState.ok) {
    console.error('[extensions] 已请求侧载 ' + extList.map((item) => item.name).join('/') + '，但没等到扩展 service worker');
  }

  try {
    async function checkCancellation() {
      if (!options.signal?.aborted) return;
      await require('./collect-policy').boundedCleanup(() => require('./task-control').cleanup(() => context.close()));
      options.signal.throwIfAborted();
    }
    try {
      await checkCancellation();
      const initialPage = context.pages()[0] || await context.newPage();
      if (display) await require('./browser-display').place(context, initialPage, display);
    } catch (error) {
      await require('./task-control').cleanup(() => context.close()).catch(() => {});
      throw error;
    }

    // 关键：注入脚本必须先于页面任何 JS 执行
    const injection = buildInjection(fp, { emulateScreen: false });
    await context.addInitScript({ content: injection });

    const pages = context.pages();
    const firstPage = pages[0] || (await context.newPage());
    if (!display) firstPage.accountHubDisplay = { kind: 'primary' };
    await firstPage.addInitScript({ content: injection }).catch(() => {});
    await applyCDP(context, firstPage, fp);
    await checkCancellation();

    context.on('page', async (p) => {
      await p.addInitScript({ content: injection }).catch(() => {});
      humanizeWaits(p);
      applyCDP(context, p, fp).catch(() => {});
      const opener = typeof p.opener === 'function' ? await p.opener().catch(() => null) : null;
      if (opener?.accountHubTask) p.accountHubTask = { ...opener.accountHubTask };
      if (opener?.accountHubDisplay?.kind === 'virtual') {
        require('./browser-display').target().then(target => require('./browser-display').place(context, p, target))
          .catch(error => console.error('[browser-display]', error.message));
      }
    });

    context.on('close', () => {
      if (sessions.get(accId)?.context === context) sessions.delete(accId);
    });

    sessions.set(accId, { context, headless: false, background, windowPlacement: firstPage.accountHubDisplay,
      startedAt: Date.now(), lastUsedAt: Date.now(), fingerprint: fp, versionAligned: !!version,
      extensions: extList.map((item) => ({ id: item.id, name: item.name, version: item.version, dir: extensions.dirName(item) })),
      extensionState });
    startIdleSweeper();

    if (options.url) {
      await firstPage.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    }

    humanizeWaits(firstPage);
    return { reused: false, context, page: firstPage, actualMode: 'headed', windowPlacement: firstPage.accountHubDisplay };
  } catch (error) {
    const control = require('./task-control');
    if (!(control.isHeld(accId) && sessions.get(accId)?.context === context)) {
      await control.cleanup(() => context.close()).catch(() => {});
    }
    throw error;
  }
}

async function openBitBrowser(acc, options) {
  const bitbrowser = require('./bitbrowser');
  const isolation = require('./bitbrowser-isolation');
  const binding = acc.browserBinding;
  let session = sessions.get(acc.id);
  let connection;
  let cleanupRequests;
  let opened = false;
  let page;
  let createdPage = false;
  const display = options.background ? await require('./browser-display').target() : null;
  try {
    isolation.assertUniqueProfile(binding.profileId, acc.id);
    const detail = await bitbrowser.detail(binding.profileId);
    const profile = bitbrowser.validateProfile(detail);
    options.signal?.throwIfAborted();
    if (profile.proxyType !== binding.proxyType || profile.host !== binding.proxyHost || profile.port !== binding.proxyPort) {
      throw isolation.isolationError('比特环境的代理配置已改变，请关闭窗口并重新绑定');
    }
    const proxySignature = require('node:crypto').createHash('sha256').update(JSON.stringify([
      detail.proxyType, detail.host, detail.port, detail.proxyUserName, detail.proxyPassword,
    ])).digest('hex');
    if (session && (session.provider !== 'bitbrowser' || session.profileId !== binding.profileId || session.proxySignature !== proxySignature)) {
      throw isolation.isolationError('正在运行的环境与绑定配置不同，请先关闭该账号窗口');
    }
    if (!session) {
      await isolation.assertProfileClosed(binding.profileId);
      // A timeout can arrive after BitBrowser starts the process. Treat the
      // launch as owned from this point so uncertain outcomes get closed too.
      opened = true;
      const remote = await bitbrowser.open(binding.profileId, { args: [
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--proxy-bypass-list=<-loopback>',
        ...(display ? require('./browser-display').launchArgs(display) : ['--window-position=0,0']),
      ], signal: options.signal });
      const endpoint = remote.ws || (remote.http && (remote.http.includes('://') ? remote.http : 'http://' + remote.http));
      if (!endpoint) throw isolation.isolationError('比特浏览器未返回调试连接地址');
      const parsed = new URL(endpoint);
      if (!['ws:', 'http:', 'https:', 'wss:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || parsed.username || parsed.password) {
        throw isolation.isolationError('比特浏览器调试地址必须位于本机');
      }
      connection = await chromium.connectOverCDP(endpoint, { timeout: 30000 });
      const context = connection.contexts()[0];
      if (!context) throw isolation.isolationError('比特浏览器未提供可用的账号上下文');
      // CDP attachment must retain BitBrowser's own fingerprint. Its Node-side
      // API requests need an explicit proxy because CDP does not inherit it.
      cleanupRequests = await require('./bitbrowser-request').attachProxyRequests(context, detail);
      context.on('page', async page => {
        humanizeWaits(page);
        const opener = typeof page.opener === 'function' ? await page.opener().catch(() => null) : null;
        if (opener?.accountHubTask) page.accountHubTask = { ...opener.accountHubTask };
        if (opener?.accountHubDisplay?.kind === 'virtual') {
          require('./browser-display').target().then(target => require('./browser-display').place(context, page, target))
            .catch(error => console.error('[browser-display]', error.message));
        }
      });
      session = { context, connection, cleanupRequests, provider: 'bitbrowser', profileId: binding.profileId,
        proxySignature, headless: false, background: !!options.background, startedAt: Date.now(), lastUsedAt: Date.now() };
      connection.on('disconnected', () => {
        if (sessions.get(acc.id) === session) sessions.delete(acc.id);
        cleanupRequests().catch(() => {});
      });
    }
    await isolation.verifyEgress(acc, session.context);
    options.signal?.throwIfAborted();
    const pages = session.context.pages();
    createdPage = !!(options.newPage || !pages.length || display && !session.background);
    page = display && !session.background && pages.length
      ? await require('./browser-display').newWindow(session.context, display)
      : options.newPage || !pages.length ? await session.context.newPage() : pages[pages.length - 1];
    if (display) await require('./browser-display').place(session.context, page, display);
    else if (session.background || page.accountHubDisplay?.kind === 'virtual') {
      await require('./browser-display').place(session.context, page, await require('./browser-display').target('primary'));
      session.background = false;
    }
    session.windowPlacement = page.accountHubDisplay;
    sessions.set(acc.id, session);
    session.lastUsedAt = Date.now();
    if (!options.background && options.bringToFront !== false) await page.bringToFront().catch(() => {});
    if (options.url && (!opened ? options.navigateIfReused !== false : true)) {
      await page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    }
    humanizeWaits(page);
    return { reused: !opened, context: session.context, page, actualMode: 'headed', windowPlacement: page.accountHubDisplay };
  } catch (error) {
    if (error.code?.startsWith('VIRTUAL_DISPLAY_') && !opened) {
      if (createdPage && page) await page.close().catch(() => {});
      throw error;
    }
    // Navigation/CDP failures may contain token-bearing URLs in their call log.
    const failure = /^(BITBROWSER_|VIRTUAL_DISPLAY_)/.test(error.code || '') ? error : isolation.isolationError(
      options.signal?.aborted ? '比特环境操作已取消' : '比特环境连接或页面打开失败，请检查客户端及代理后重试');
    isolation.recordFailure(acc.id, failure);
    // A failed verification never falls back to the built-in browser.
    if (session && sessions.has(acc.id)) await close(acc.id).catch(() => {});
    else if (opened) {
      await closeBitSession({ profileId: binding.profileId, cleanupRequests, connection }).catch(() => {});
    }
    throw failure;
  }
}

async function closeBitSession(session) {
  await session.cleanupRequests?.().catch(() => {});
  try {
    await require('./bitbrowser').close(session.profileId);
  } catch (error) {
    // Local API may disappear while the browser is still connected. Ask the
    // browser process to exit before dropping the session or its IP guard.
    try {
      const cdp = await session.connection.newBrowserCDPSession();
      await cdp.send('Browser.close');
    } catch {
      throw error;
    }
  }
  await session.connection?.close().catch(() => {});
}

async function close(accId, options = {}) {
  if (!options.force && (require('./task-control').cancelled() || require('./task-control').isHeld(accId))) return false;
  const s = sessions.get(accId);
  if (!s) return false;
  if (s.provider === 'bitbrowser') {
    await closeBitSession(s);
    if (sessions.get(accId) === s) sessions.delete(accId);
    forgetLoginUi(accId);
    return true;
  }
  try {
    await s.context.close();
  } catch (e) {}
  if (sessions.get(accId) === s) sessions.delete(accId);
  forgetLoginUi(accId);
  return true;
}

async function closeAll() {
  const results = await Promise.allSettled([...sessions.keys()].map(accId => close(accId, { force: true })));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/* ---------- 后台虚拟屏幕会话空闲回收 ---------- */
const IDLE_BACKGROUND_MS = 10 * 60 * 1000;
const IDLE_SWEEP_MS = 60 * 1000;
let idleSweeper = null;
function startIdleSweeper() {
  if (idleSweeper || typeof setInterval !== 'function') return;
  idleSweeper = setInterval(() => {
    const now = Date.now();
    for (const [accId, s] of sessions) {
      if (!s || !(s.background || s.headless) || !s.context) continue;
      if (require('./task-control').isHeld(accId)) continue;
      if (require('./task-control').isActive(accId)) continue;
      if (opening.has(accId)) continue; // 正在启动/复用，别插手
      if (now - (s.lastUsedAt || s.startedAt || now) < IDLE_BACKGROUND_MS) continue;
      close(accId).catch(() => {});
    }
  }, IDLE_SWEEP_MS);
  // 定时器不能把进程钉住（服务/测试退出时按 unref 处理）
  if (idleSweeper.unref) idleSweeper.unref();
}

/* ---------- 登录态判定 ---------- */

/**
 * 登录校验接口顺带返回的头像，同样要按平台声明规范化。
 * 易车 home/userinfo 返回的 avator 是 ..._{0}_....jpg 这种尺寸模板，
 * 不替换就请求不到（404），「检测登录态」会把坏地址直接写进账号档案。
 */
function normalizeVerifyProfile(profile, platform) {
  if (!profile) return profile;
  const avatar = require('./profile').normalizeAvatarUrl(profile.avatar, platform && platform.profile);
  return Object.assign({}, profile, { avatar });
}

/**
 * 接口侧复核：平台"谁在线"的权威答案在服务端，不在 Cookie 名单里。
 * 只用于"Cookie 没认出来"时的兜底，不会推翻 Cookie 已经确认的登录态。
 * @returns {'in'|'out'|null} null 表示网络原因无法判断
 */
async function verifyByApi(ctx, platform) {
  if (!platform.verify) return null;
  try {
    const headers = Object.assign({ referer: platform.homeUrl.replace(/\/+$/, '') + '/', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' }, platform.verify.headers || {});
    const r =
      platform.verify.method === 'POST'
        ? await ctx.request.post(platform.verify.url, {
            headers: Object.assign(headers, { 'content-type': 'application/json' }),
            data: typeof platform.verify.body === 'function' ? platform.verify.body() : platform.verify.body || {},
            timeout: 15000,
          })
        : await ctx.request.get(platform.verify.url, { headers, timeout: 15000 });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {}
    const risk = require('./collect-policy').riskResult(r.status(), json, text, typeof r.headers === 'function' ? r.headers()['retry-after'] : null);
    if (risk) return { verdict: null, ...risk };
    if (authLike(r.status(), json, text)) return { verdict: 'out' };
    // 对要求正向证明的平台，错误页、未知业务响应不能当作登录成功。
    if (platform.verify.strict && (r.status() < 200 || r.status() >= 300 || !json || typeof json !== 'object' || Array.isArray(json) || json.success === false)) return null;
    if (typeof platform.verify.parse === 'function') {
      const parsed = platform.verify.parse(json);
      if (parsed && parsed.profile) parsed.profile = normalizeVerifyProfile(parsed.profile, platform);
      return parsed;
    }
    // 平台没有要求登录（哪怕返回业务错误码），就说明鉴权已通过
    if (r.status() >= 500) return null;
    if (platform.verify.successField) {
      let value = json;
      for (const key of platform.verify.successField.split('.')) value = value && typeof value === 'object' ? value[key] : undefined;
      if (String(value) !== String(platform.verify.successValue)) return null;
    }
    if (platform.verify.strict && typeof platform.verify.validate === 'function' && !platform.verify.validate(json)) return null;

    // 布尔标志式判定：如字节系的 { has_login: true/false }，字段路径由 verify.loginFlag 声明
    if (platform.verify.loginFlag) {
      const keys = String(platform.verify.loginFlag).split('.');
      let v = json;
      for (const k of keys) v = v && typeof v === 'object' ? v[k] : undefined;
      if (v === undefined || v === null) return null;
      if (platform.verify.loginFlagType === 'positive-number') return { verdict: Number.isFinite(Number(v)) && Number(v) > 0 ? 'in' : 'out', profile: null };
      return { verdict: v ? 'in' : 'out', profile: null };
    }

    // 顺手把"当前登录的是哪个号"捞出来，多账号场景很关键
    let profile = null;
    const d = json && json.data;
    if (d && typeof d === 'object') {
      const name = d.userName || d.nickName || d.nickname || d.name;
      const uid = d.redId || d.userId || d.uid || d.secUid;
      if (name || uid) profile = { name: name || '', id: uid ? String(uid) : '' };
    }
    return { verdict: 'in', profile: normalizeVerifyProfile(profile, platform) };
  } catch (e) {
    return null;
  }
}

/** 账号转人工接管 / 任务取消引起的异常要原样抛出，不能当成"探测失败"吞掉。 */
function isAbortLike(e, signal) {
  if (signal && signal.aborted) return true;
  if (!e) return false;
  if (e.name === 'AbortError') return true;
  return /已转为人工接管|自动操作已停止|aborted|Target closed/i.test(String(e.message || ''));
}

/** 浏览器关掉之后，"上一次看到的登录界面"就没有意义了（下次 open 可能是重新扫码后的新会话）。 */
function forgetLoginUi(accId) {
  try {
    require('./login-ui').forget(accId);
  } catch (e) { /* 登录界面模块不可用时不影响关浏览器 */ }
}

/**
 * @param {{signal?: AbortSignal, authoritative?: boolean}} [opts]
 *   authoritative=true：不信 Cookie，强制让平台接口确认登录态。
 *   配置了 platform.loginUi 的平台（视频号）先看「登录界面变成了哪一套」：
 *   已登录 / 未登录都有明确界面时直接给结论（source:'ui'），不再打接口；
 *   探测不出结论（unknown）才回落到下面的 Cookie + 接口逻辑。
 *   为什么需要：视频号是「Cookie 残留、服务端 session 已失效」的典型
 *   （24h 左右掉一次线，sessionid/wxuin 仍留在 profile 里），
 *   只读 Cookie 会稳定误判成已登录，直到发布时才炸。
 *   默认 false，发布流程行为完全不变（接口抖动不至于把发布判成未登录）。
 */
async function checkLogin(acc, { signal, authoritative } = {}) {
  signal?.throwIfAborted();
  const platform = getPlatform(acc.platform);
  const s = sessions.get(acc.id);
  if (!s) return { state: 'unknown', reason: '浏览器未启动，无法读取 Cookie' };
  if (platform && platform.loginDetection === 'manual') {
    return { state: 'unknown', source: 'manual', reason: '该平台暂未接入自动登录检测，请在平台窗口确认登录状态', cookies: [], deviceCookies: [] };
  }
  let cookies = [];
  try {
    cookies = await s.context.cookies();
  } catch (e) {
    return { state: 'unknown', reason: '读取 Cookie 失败：' + e.message };
  }
  const names = new Set(cookies.map((c) => c.name));
  signal?.throwIfAborted();

  // 强凭据：只有真正登录后才下发
  const strong = (platform.sessionCookies || []).filter((name) => {
    const c = cookies.find((x) => x.name === name);
    return c && c.value && c.value.length >= 6;
  });
  // 设备标识：未登录就存在，只能证明"环境已建立"
  const device = (platform.deviceCookies || []).filter((n) => names.has(n));

  // 登录界面 UI 判定（视频号这类「Cookie 不可信」的平台）。
  // 2026-11-16 实测：视频号掉线后 sessionid / wxuin 仍然留在 profile 里，掉线账号和
  // 在线账号的 Cookie 名单**完全一样**（都只剩 sessionid + wxuin），读 Cookie 只会把
  // 掉线的号稳定判成在线。真正的信号在页面上：未登录时打开 /platform 会被弹回
  // /login.html（二维码登录页），已登录时停在 /platform 并渲染出后台骨架
  // （#side-bar / .account-info）。详见 lib/login-ui.js。
  // 探针返回 unknown（断网、风控页、超时）时不改结论，照旧走下面的 Cookie + 接口逻辑。
  let ui = null;
  if (platform.loginUi) {
    try {
      ui = await require('./login-ui').probeLoginUi(acc, s, platform, { signal });
    } catch (e) {
      if (isAbortLike(e, signal)) throw e;
      ui = { kind: 'unknown', reason: '登录界面探测失败：' + (e && e.message) };
    }
    if (ui.kind === 'console') {
      return {
        state: 'logged_in',
        source: 'ui',
        authoritative: !!authoritative,
        uncertain: false,
        verify: null,
        profile: ui.accountName ? { name: ui.accountName } : null,
        cookies: strong,
        deviceCookies: device,
        totalCookies: cookies.length,
        reason: ui.reason || '登录界面已进入创作者后台，判定为已登录',
        ui,
      };
    }
    if (ui.kind === 'login') {
      return {
        state: 'logged_out',
        source: 'ui',
        authoritative: !!authoritative,
        uncertain: false,
        verify: null,
        profile: null,
        cookies: strong,
        deviceCookies: device,
        totalCookies: cookies.length,
        reason: ui.reason || '登录界面停在二维码登录页，判定为未登录，请重新扫码登录',
        ui,
      };
    }
  }

  let state = strong.length > 0 ? 'logged_in' : 'logged_out';
  let source = 'cookie';
  let reason;
  let verify = null;
  let profile = null;
  // 这一轮是否已经打过一次身份接口：避免"补用户信息"把同一个接口再打一遍
  // （快手这类接口对非站点请求只会返回 500002，多打一次纯浪费时间）
  let apiCalled = false;

  // 强制接口复核：平台声明 required（易车这类必须接口证明）或调用方要求 authoritative（登录巡检）
  const forceVerify = !!(platform.verify && (platform.verify.required || authoritative));
  // 接口拿不到结论时的退路：required 平台必须降级为 unknown（旧行为），
  // authoritative 平台保留 Cookie 结论但明确标注"未能确认"，避免网络抖动把账号判成未登录。
  let uncertain = false;

  if (forceVerify) {
    // 会话 Cookie 可能已经过期：必须由接口确认，不能覆盖明确的未登录结论。
    verify = await verifyByApi(s.context, platform);
    apiCalled = true;
    source = 'api';
    if (verify && verify.verdict === 'in') {
      state = 'logged_in';
      profile = verify.profile;
      reason = '平台接口已确认登录状态';
    } else if (verify && verify.verdict === 'out') {
      state = 'logged_out';
      reason = '平台接口判定未登录或登录已失效，请打开账号浏览器重新登录';
    } else if (platform.verify.required) {
      state = 'unknown';
      reason = '无法确认登录状态：平台接口连接失败或响应格式不符合预期，请稍后重试或打开账号浏览器检查';
    } else {
      uncertain = true;
      const cookieEvidence = strong.length
        ? '命中会话凭据：' + strong.join(', ')
        : '未找到登录凭据 ' + (platform.sessionCookies || []).join(' / ');
      reason = cookieEvidence + '；平台接口未能确认（网络或风控），这次结论仅供参考';
    }
  } else if (state === 'logged_in') {
    reason = '命中会话凭据：' + strong.join(', ');
  } else {
    // Cookie 名单可能过期（平台换了名字），用接口复核一次，避免把"已登录"误判成"未登录"
    verify = await verifyByApi(s.context, platform);
    apiCalled = true;
    if (verify && verify.verdict === 'in') {
      state = 'logged_in';
      source = 'api';
      profile = verify.profile;
      reason =
        'Cookie 名单里没有已知凭据，但平台接口鉴权通过，判定为已登录' +
        (profile && profile.name ? '（当前账号：' + profile.name + '）' : '') +
        (device.length ? ' · 设备标识：' + device.slice(0, 3).join(', ') : '');
    } else if (verify && verify.verdict === 'out') {
      source = 'api';
      reason = '平台接口判定未登录（' + (platform.sessionCookies || []).join(' / ') + ' 均不存在）';
    } else if (device.length) {
      reason =
        '设备环境已建立（' + device.slice(0, 4).join(', ') + '），但缺少登录凭据，需要完成登录';
    } else {
      reason = '未找到登录凭据 ' + (platform.sessionCookies || []).join(' / ') + '，需要登录';
    }
  }

  // 已登录时也补一次用户信息（用于确认"登的是哪个号"）
  if (state === 'logged_in' && !profile && platform.verify && !platform.verify.required && !apiCalled) {
    signal?.throwIfAborted();
    const extra = await verifyByApi(s.context, platform);
    if (extra && extra.riskLimited) verify = extra;
    if (extra && extra.verdict === 'in' && extra.profile) profile = extra.profile;
  }

  signal?.throwIfAborted();
  return {
    ...(verify && verify.riskLimited ? verify : {}),
    state,
    source,
    // 是否走了强制接口复核，以及接口是否给出了明确结论。
    // 巡检据此决定"能不能覆盖已存登录态"：uncertain 的一律不动原状态。
    authoritative: !!authoritative,
    uncertain,
    verify: verify ? verify.verdict : null,
    profile,
    cookies: strong,
    deviceCookies: device,
    totalCookies: cookies.length,
    // 登录界面探针的原始结论（仅配了 platform.loginUi 的平台才有）：
    // kind='unknown' 说明这次是回退逻辑给的结论，界面本身没给出明确信号。
    ...(ui ? { ui } : {}),
    reason,
  };
}

/* ---------- 指纹自检 ---------- */
async function fingerprintProbe(acc) {
  const s = sessions.get(acc.id);
  if (!s) return { ok: false, reason: '浏览器未启动' };
  const page = await s.context.newPage();
  try {
    await page.goto('about:blank');
    const data = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl');
      let renderer = null;
      let vendor = null;
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) {
          vendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
          renderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        }
      }
      const c = document.createElement('canvas');
      c.width = 60;
      c.height = 20;
      const ctx = c.getContext('2d');
      ctx.textBaseline = 'top';
      ctx.font = '12px Arial';
      ctx.fillStyle = '#f60';
      ctx.fillText('AccountHub', 2, 2);
      return {
        ua: navigator.userAgent,
        webdriver: navigator.webdriver,
        platform: navigator.platform,
        cores: navigator.hardwareConcurrency,
        memory: navigator.deviceMemory || null,
        languages: (navigator.languages || []).join(','),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        screen: screen.width + 'x' + screen.height,
        dpr: window.devicePixelRatio,
        plugins: navigator.plugins.length,
        glVendor: vendor,
        glRenderer: renderer,
        canvasFirst: c.toDataURL(),
        canvasSecond: c.toDataURL(),
        chrome: !!(window.chrome && window.chrome.runtime),
      };
    });
    const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
    data.canvasHash = hash(data.canvasFirst);
    data.canvasStable = data.canvasFirst === data.canvasSecond;
    delete data.canvasFirst; delete data.canvasSecond;
    data.versionAligned = !!s.versionAligned;
    data.engineVersion = s.fingerprint && s.fingerprint.uaFullVersion || null;
    return { ok: true, data, note: '本地参数与稳定性自检，不代表平台认可或无法关联' };
  } catch (e) {
    return { ok: false, reason: e.message };
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = {
  EXEC,
  open,
  openStrict,
  close,
  closeAll,
  isRunning,
  isOpening,
  sessionInfo,
  async showPage(accId, page) {
    const session = sessions.get(accId);
    if (!session?.context) throw Error('浏览器会话不存在');
    if (session.background || page.accountHubDisplay?.kind === 'virtual') {
      await require('./browser-display').place(session.context, page, await require('./browser-display').target('primary'));
      session.background = false;
      session.windowPlacement = page.accountHubDisplay;
    }
    await page.bringToFront();
  },
  checkLogin,
  verifyByApi,
  fingerprintProbe,
  sessions,
};
