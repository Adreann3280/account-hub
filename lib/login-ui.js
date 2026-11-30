'use strict';
/**
 * 登录态 UI 探针 —— 打开平台后台，用「登录界面到底变成了哪一套」判定登录态。
 *
 * 为什么需要它（2026-11-16 视频号实测，acc_example / acc_example）：
 *   视频号掉线时服务端会话失效，但 sessionid / wxuin **仍然留在 profile 里**，
 *   两个账号的 Cookie 名单一模一样（都只剩 sessionid + wxuin），
 *   所以「读 Cookie」这件事在视频号上永远分不出真假登录态 —— 掉线的号会被稳定判成在线。
 *   原来的兜底是打 post_list 接口看 errCode，但那是"接口还能不能用"，
 *   不是"网页端还是不是登录态"，而且会被风控/网络抖动拖成 uncertain。
 *
 * 真正有区别的是页面（同一份 profile，两套 UI 互斥，已用保存的 HTML 交叉验证）：
 *   未登录：打开 /platform 会被弹回 /login.html，渲染二维码面板
 *           .login-content / .login-qrcode-wrap / .qrcode-tip「登录视频号助手」/ #wx-oauth-container
 *   已登录：停在 /platform，约 3s 后渲染后台骨架
 *           #side-bar / .account-info（昵称在 .account-info .name，正文里有「视频号ID: sph...」）
 *
 * 三条坑，都是实测踩出来的：
 *   1. 必须探 homeUrl（/platform）。**已登录账号访问 loginUrl 也照样是二维码登录页**，
 *      拿 loginUrl 当探针会把所有账号都判成未登录。
 *   2. 登录页正文里也有「内容管理 / 数据中心 / 设置」这些营销文案，
 *      所以只能看结构（#side-bar / .account-info），不能用文案关键词判后台。
 *   3. 探针必须新开标签页，并且开完立刻把用户原来的标签切回前台：
 *      用户正盯着二维码等扫码，探针页抢焦点会把二维码盖掉。
 *      探针页带 Node 侧标记 page.accountHubProbe = true —— 任何按 context.pages() 挑
 *      "用户当前页面"的调用方都必须排除它（见 lib/browser.js 的 openAccount、
 *      lib/browser-takeover.js 的接管选页）。
 *
 * 判定不出来（断网、风控页、超时）时返回 kind:'unknown'，由 checkLogin 回退到原来的
 * Cookie + 接口逻辑 —— 探针只负责"看见了什么"，绝不因为探测失败就把账号判成未登录。
 */

const DEFAULT_TIMEOUT_MS = 10000;
const POLL_MS = 200;
const NAV_TIMEOUT_MS = 20000;

const DEFAULT_SELECTORS = {
  // 二维码登录页（未登录）。实测这三个 + #wx-oauth-container 同时出现，任一命中即可。
  loginPanel: ['.login-content', '.login-qrcode-wrap', '.qrcode-tip', '#wx-oauth-container'],
  // 创作者后台骨架（已登录）。实测约 3s 后 #side-bar 与 .account-info 一起出现。
  consoleShell: ['#side-bar', '.account-info'],
  // 昵称：回答"现在登的是哪个号"，比再打一次身份接口快，也不需要凭据。
  accountName: ['.account-info .name', '.account-info .user-name'],
  // 二维码面板顶部文案，只用于日志/提示里说明卡在哪一步。
  qrTip: ['.qrcode-tip'],
};

// 同一账号并发探测（前端 6s 轮询 + 打开浏览器/巡检可能撞车）共享一次导航，
// 否则两个探针会在同一个标签页上互相把对方导航走。
const inflightProbes = new Map();
// 上一次看到的界面类型：只用于在结果里标注「这次和上次比变了没有」。
const lastSeen = new Map();

function selectorsOf(platform) {
  const custom = platform && platform.loginUi && platform.loginUi.selectors;
  const out = {};
  for (const key of Object.keys(DEFAULT_SELECTORS)) {
    const list = custom && Array.isArray(custom[key]) ? custom[key].filter((s) => typeof s === 'string' && s) : [];
    out[key] = list.length ? list : DEFAULT_SELECTORS[key];
  }
  return out;
}

function isLoginPath(pathname, loginPath) {
  const p = String(pathname || '');
  if (loginPath && p === String(loginPath)) return true;
  return /\/login(?:\.html?)?$/i.test(p);
}

/**
 * 把一次页面快照归类。
 * 顺序很重要：登录面板优先 —— 万一后台骨架和登录面板同时短暂存在，
 * 也要判成未登录（宁可让用户重新扫码，也不能把掉线账号放去发内容）。
 */
function classify(snap, opts = {}) {
  if (!snap) return 'unknown';
  if (snap.loginPanel) return 'login';
  if (snap.consoleShell) return 'console';
  if (isLoginPath(snap.path, opts.loginPath)) return 'login';
  return 'unknown';
}

function shortError(e) {
  const msg = String((e && e.message) || e || '').replace(/\s+/g, ' ').trim();
  return msg.length > 160 ? msg.slice(0, 160) + '…' : msg;
}

function isAbortLike(e, signal) {
  if (signal && signal.aborted) return true;
  if (!e) return false;
  if (e.name === 'AbortError') return true;
  return /已转为人工接管|自动操作已停止|aborted|Target closed|浏览器已关闭/i.test(String(e.message || ''));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 页内采样：只读 DOM，不点任何东西、不发任何平台请求。 */
async function readSnapshot(page, selectors) {
  return page.evaluate((sel) => {
    const pick = (list) => {
      for (const s of list) {
        try {
          const el = document.querySelector(s);
          if (el) return el;
        } catch (e) { /* 选择器不支持就跳过 */ }
      }
      return null;
    };
    const text = (el) => (el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim() : '');
    const body = document.body && typeof document.body.innerText === 'string' ? document.body.innerText : '';
    const vid = body.match(/视频号ID[:：]\s*([A-Za-z0-9_-]{3,})/);
    return {
      url: location.href,
      path: location.pathname,
      title: document.title,
      readyState: document.readyState,
      loginPanel: !!pick(sel.loginPanel),
      consoleShell: !!pick(sel.consoleShell),
      qrTip: text(pick(sel.qrTip)),
      accountName: text(pick(sel.accountName)),
      vid: vid ? vid[1] : '',
      bodyLen: body.length,
    };
  }, selectors);
}

/**
 * 取（或建）该账号的探针标签页。
 * 新开标签页一定会被浏览器激活，所以建完必须把用户原来的标签切回前台 ——
 * 否则正在等扫码的用户会看到二维码被一张空白页盖住。
 */
async function acquireProbePage(session) {
  const context = session.context;
  const existing = session.probePage;
  if (existing && !existing.isClosed()) return existing;
  let before = [];
  try {
    before = context.pages().filter((p) => p && !p.isClosed());
  } catch (e) { /* 上下文正在关闭 */ }
  const page = await context.newPage();
  try {
    page.accountHubProbe = true;
  } catch (e) { /* 只影响我们自己选页，加不上就算了 */ }
  session.probePage = page;
  page.once('close', () => {
    if (session.probePage === page) session.probePage = null;
  });
  const previous = before[before.length - 1];
  if (previous) await previous.bringToFront().catch(() => {});
  return page;
}

function reasonOf(res, opts = {}) {
  if (res.kind === 'console') {
    return '登录界面已进入创作者后台' + (res.accountName ? '（当前账号：' + res.accountName + '）' : '') + '，判定为已登录';
  }
  if (res.kind === 'login') {
    return '登录界面停在二维码登录页' +
      (res.qrTip ? '（' + res.qrTip + '）' : '') +
      '，打开创作者后台被弹回登录页，判定为未登录，请重新扫码登录';
  }
  const timeoutSec = Math.round((opts.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000);
  const tail = res.navError ? '：' + res.navError : '';
  return '登录界面探测未取得明确结果（' + timeoutSec + 's 内既没等到后台骨架，也没等到二维码面板）' + tail;
}

async function runProbe(session, platform, opts) {
  const cfg = (platform && platform.loginUi) || {};
  const selectors = selectorsOf(platform);
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs || cfg.timeoutMs || DEFAULT_TIMEOUT_MS));
  const startedAt = Date.now();
  const res = {
    kind: 'unknown',
    url: '',
    accountName: '',
    vid: '',
    qrTip: '',
    elapsedMs: 0,
    at: new Date(startedAt).toISOString(),
    timedOut: false,
    navError: null,
    snapshot: null,
  };
  const page = await acquireProbePage(session);
  try {
    const target = cfg.url || (platform && platform.homeUrl) || '';
    if (!target) return Object.assign(res, { elapsedMs: Date.now() - startedAt, reason: '平台没有声明 loginUi.url，无法探测登录界面' });
    try {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: Math.min(Math.max(timeoutMs, 5000), NAV_TIMEOUT_MS) });
    } catch (e) {
      // goto 超时/中断不代表页面没加载出来：可能已经跳到登录页了，继续采样
      if (isAbortLike(e, opts.signal)) throw e;
      res.navError = shortError(e);
    }
    const deadline = startedAt + timeoutMs;
    for (;;) {
      if (opts.signal && opts.signal.aborted) throw Object.assign(new Error('登录界面探测已中止'), { name: 'AbortError' });
      if (page.isClosed()) break;
      let snap = null;
      try {
        snap = await readSnapshot(page, selectors);
      } catch (e) {
        if (isAbortLike(e, opts.signal)) throw e;
        // 页面正在导航时 execution context 会被销毁，下一轮再采样
        res.navError = res.navError || shortError(e);
      }
      if (snap) {
        res.snapshot = snap;
        res.url = snap.url || res.url;
        res.accountName = snap.accountName || '';
        res.vid = snap.vid || '';
        res.qrTip = snap.qrTip || '';
        const kind = classify(snap, { loginPath: cfg.loginPath });
        if (kind !== 'unknown') {
          res.kind = kind;
          break;
        }
      }
      if (Date.now() >= deadline) {
        res.timedOut = true;
        break;
      }
      await sleep(POLL_MS);
    }
    if (!res.url && !page.isClosed()) res.url = String(page.url() || '');
    res.elapsedMs = Date.now() - startedAt;
    // 判定完就把探针页退到空白页，别在账号窗口里留第二张视频号页面：
    //   - 已登录时留一张后台 /platform，用户会分不清在哪张页面上操作；
    //   - 未登录时它会和用户那张二维码页并排出现两个二维码，扫码时更迷惑。
    // 退回 about:blank 不联网、瞬时完成，下一次探测重新导航的成本和从 /platform 出发一样。
    if (res.kind !== 'unknown' && !page.isClosed()) await page.goto('about:blank', { timeout: 5000 }).catch(() => {});
    res.reason = reasonOf(res, { timeoutMs });
    return res;
  } catch (e) {
    res.elapsedMs = Date.now() - startedAt;
    if (isAbortLike(e, opts.signal)) throw e;
    res.navError = res.navError || shortError(e);
    res.reason = reasonOf(res, { timeoutMs });
    return res;
  }
}

/**
 * 探测某个账号当前的登录界面。
 *
 * @param {{id:string}} acc
 * @param {{context:object, probePage?:object}} session browser.sessions 里的会话对象
 * @param {object} platform lib/platforms.js 里带 loginUi 声明的平台
 * @param {{timeoutMs?:number, signal?:AbortSignal}} [opts]
 * @returns {Promise<{kind:'console'|'login'|'unknown', url:string, accountName:string,
 *   vid:string, qrTip:string, elapsedMs:number, at:string, timedOut:boolean, navError:?string,
 *   reason:string, changed:boolean, previousKind:?string}>}
 */
function probeLoginUi(acc, session, platform, opts = {}) {
  // 调用方（任务取消/转人工接管）已经取消时连探针页都不要开，免得留下垃圾标签页。
  if (opts.signal && opts.signal.aborted) {
    return Promise.reject(Object.assign(new Error('登录界面探测已中止'), { name: 'AbortError' }));
  }
  if (!session || !session.context) {
    return Promise.resolve(Object.assign(baseResult('unknown'), {
      reason: '账号浏览器没有运行，无法探测登录界面',
      changed: false,
      previousKind: null,
    }));
  }
  const id = acc && acc.id ? String(acc.id) : '';
  let pending = id ? inflightProbes.get(id) : null;
  if (!pending) {
    pending = runProbe(session, platform, opts);
    if (id) {
      inflightProbes.set(id, pending);
      const clear = () => { if (inflightProbes.get(id) === pending) inflightProbes.delete(id); };
      pending.then(clear, clear);
    }
  }
  const waited = opts.signal ? abortable(pending, opts.signal) : pending;
  return waited.then((res) => remember(id, res));
}

function baseResult(kind) {
  return {
    kind,
    url: '',
    accountName: '',
    vid: '',
    qrTip: '',
    elapsedMs: 0,
    at: new Date().toISOString(),
    timedOut: false,
    navError: null,
    snapshot: null,
    reason: '',
  };
}

/** 探测被调用方的 signal 取消时立刻返回，但共享的探针会继续跑完供别人复用。 */
function abortable(promise, signal) {
  if (signal.aborted) {
    try {
      signal.throwIfAborted();
    } catch (e) {
      return Promise.reject(e);
    }
    return Promise.reject(Object.assign(new Error('登录界面探测已中止'), { name: 'AbortError' }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(Object.assign(new Error('登录界面探测已中止'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

/** 记下这次看到的界面类型，并标注与上一次相比有没有变化。 */
function remember(id, res) {
  const previous = id ? lastSeen.get(id) : null;
  const out = Object.assign({}, res, {
    previousKind: previous ? previous.kind : null,
    changed: !!(previous && previous.kind !== res.kind),
  });
  if (id) lastSeen.set(id, { kind: res.kind, at: res.at });
  return out;
}

/** 账号被删除/环境重建时清掉记忆，避免拿旧的界面类型当"上一次"。 */
function forget(accId) {
  const id = String(accId);
  inflightProbes.delete(id);
  lastSeen.delete(id);
}

module.exports = {
  probeLoginUi,
  classify,
  readSnapshot,
  forget,
  selectorsOf,
  DEFAULT_SELECTORS,
  DEFAULT_TIMEOUT_MS,
  POLL_MS,
};
