'use strict';
/**
 * 登录态巡检器
 *
 * 存在的理由（实测结论，别把这些当成可选项）：
 *   视频号约 24 小时会掉一次线，但掉线的方式是「Cookie 还留在 profile 里、
 *   服务端 session 已经失效」。只看 sessionid / wxuin 存不存在，会稳定误判成
 *   「已登录」，一直误判到真正发起发布、被平台打回为止。
 *   所以巡检必须走 authoritative 复核：让平台接口自己回答"还认不认这个 Cookie"。
 *
 * 设计约束：
 *   1. 串行执行。一个账号 = 一个 Chromium 进程，9 个并行启动会把机器打死，
 *      也会互相抢 CPU 让平台接口超时。宁可慢，不要假阴性。
 *   2. 绝不抢用户窗口。账号浏览器已经以有头模式开着（人正在操作），
 *      本轮直接跳过；否则 headless 打开会撞 profile 锁。
 *   3. 发布中的账号跳过。此时 Cookie 正在被真正使用，多打一次接口没意义，
 *      还有可能干扰风控判定。
 *   4. 接口没给出明确结论（uncertain）时**不改已存登录态**。
 *      网络抖动、平台风控都会让接口返回空，把这种情况写成"掉线"就是误报。
 *   5. 告警只在状态迁移时发一次。掉线后会连着几十轮都是 logged_out，
 *      每轮都写日志等于刷屏，用户会直接无视告警。
 */

const fs = require('fs');
const path = require('path');
const storeDefault = require('./store');
const platformsDefault = require('./platforms');
const browserDefault = require('./browser');
// 只用到纯函数（shouldRefresh / refreshFields）和一条日志方法，不构成循环依赖：
// login-ttl 只依赖 store + platforms，从不 require account-watch
const loginTtlDefault = require('./login-ttl');

const DEFAULT_CONFIG = {
  enabled: true,
  // 30 分钟：视频号 24h 掉线，这个粒度足够在掉线后半小时内发现，一天 48 轮成本可控
  intervalMs: 30 * 60 * 1000,
  // 只巡视频号。其余平台掉线频率低，全量 56 个账号一轮要十几分钟，没必要
  platforms: ['channels'],
  // 启动后先等一会再首轮：服务刚起来时 platform-sync / 调度器都在抢 IO
  startupDelayMs: 45 * 1000,
};

function clampInterval(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  // 比 1 分钟更频繁没有意义：单轮最短也要几十秒
  return Math.min(Math.max(Math.round(n), 60 * 1000), 24 * 60 * 60 * 1000);
}

function createAccountWatch({
  store = storeDefault,
  platforms = platformsDefault,
  browser = browserDefault,
  loginTtl = loginTtlDefault,
  now = Date.now,
  configFile = null,
  log = (msg, level) => (level === 'error' ? console.error(msg) : console.log(msg)),
} = {}) {
  const file = configFile || path.join(store.DATA_DIR, 'account-watch.json');
  let timer = null;
  let startupTimer = null;
  let running = false;
  let lastRun = null; // { at, total, ok, lost, uncertain, skipped, failed, durationMs, trigger }

  /* ---------- 配置 ---------- */

  function readConfig() {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG };
      return {
        enabled: parsed.enabled !== false,
        intervalMs: clampInterval(parsed.intervalMs, DEFAULT_CONFIG.intervalMs),
        platforms: Array.isArray(parsed.platforms) && parsed.platforms.length
          ? parsed.platforms.filter((id) => !!platforms.getPlatform(id))
          : [...DEFAULT_CONFIG.platforms],
        startupDelayMs: Number.isFinite(Number(parsed.startupDelayMs))
          ? Math.max(Number(parsed.startupDelayMs), 0) : DEFAULT_CONFIG.startupDelayMs,
      };
    } catch (e) {
      // 文件不存在 / 被写坏都不该让巡检停摆，静默回落到默认值
      return { ...DEFAULT_CONFIG };
    }
  }

  function writeConfig(patch = {}) {
    const current = readConfig();
    const next = { ...current };
    if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
    if (patch.intervalMs !== undefined) next.intervalMs = clampInterval(patch.intervalMs, current.intervalMs);
    if (patch.platforms !== undefined) {
      const list = (Array.isArray(patch.platforms) ? patch.platforms : [])
        .map(String).filter((id) => !!platforms.getPlatform(id));
      if (!list.length) throw Object.assign(new Error('至少要选一个平台'), { status: 400 });
      next.platforms = [...new Set(list)];
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
    } catch (e) {
      throw Object.assign(new Error('巡检配置写入失败：' + e.message), { status: 500 });
    }
    // 间隔/开关改了要重启定时器，否则新配置要等到下次进程启动才生效
    if (timer || startupTimer) {
      stop();
      if (next.enabled) start({ immediate: false });
    }
    return next;
  }

  /* ---------- 目标筛选 ---------- */

  function isPublishing(accountId) {
    try {
      return (store.load().jobs || []).some((job) => job.status === 'running'
        && (job.items || []).some((item) => item.accountId === accountId && item.status === 'running'));
    } catch (e) {
      return false;
    }
  }

  function targets() {
    const cfg = readConfig();
    return store.listAccounts().filter((acc) => cfg.platforms.includes(acc.platform));
  }

  /* ---------- 单账号巡检 ---------- */

  function platformNameOf(acc) {
    const p = platforms.getPlatform(acc.platform);
    return p ? p.name : acc.platform;
  }

  /**
   * 把一次检测结果落库，并在状态迁移时产生告警。
   * @returns {'ok'|'lost'|'uncertain'|'failed'|'expired'}
   */
  function applyResult(acc, login) {
    const at = new Date(now()).toISOString();
    const platformName = platformNameOf(acc);
    const prev = acc.loginState;

    // 接口没能给出结论：只记录"查过"，不动登录态，也不告警
    if (!login || login.uncertain || login.state === 'unknown') {
      /* 但如果是风控导致的不确定，必须落到跨链冷却上 —— 否则「撞了验证码」
       * 只会被记成一次无害的 uncertain，下一轮巡检照样再撞一次。 */
      if (login && login.riskLimited) {
        require('./platform-risk').tripFromResult(acc.platform, login, 'account-watch');
        store.addLog(acc.id, 'watch',
          platformNameOf(acc) + '登录巡检命中风控，已冷却该平台：' + String(login.reason || '需要验证').slice(0, 120), 'error');
      }
      store.updateAccount(acc.id, {
        lastWatchAt: at,
        // 已按 24 小时判失效的账号，结论必须留在 expired：被覆盖成 uncertain 后
        // 界面就从「已失效」退回「待确认」，用户会以为不用扫码了
        watchState: acc.loginExpiredAt ? 'expired' : 'uncertain',
        watchReason: (login && login.reason) || '检测未返回结果',
      });
      return 'uncertain';
    }

    const patch = {
      lastWatchAt: at,
      watchState: login.state,
      watchReason: login.reason || '',
      loginState: login.state,
      lastLoginCheckAt: at,
      loginReason: login.reason || '',
    };
    if (login.profile && (login.profile.name || login.profile.id)) patch.platformProfile = login.profile;

    // 已按 24 小时规则判失效：平台接口仍返回在线也不许翻转，否则每轮巡检翻一次、日志刷屏。
    // 只有真正的重新登录（lib/login-ttl.js#markRefresh / 扫码打点）才能解除。
    if (login.state === 'logged_in' && acc.loginExpiredAt) {
      store.updateAccount(acc.id, {
        lastWatchAt: at,
        watchState: 'expired',
        watchReason: '登录态已按 24 小时规则判失效（平台接口仍返回在线），需重新扫码后才会恢复',
      });
      return 'expired';
    }

    if (login.state === 'logged_out') {
      // 只在"从非掉线状态变为掉线"时告警一次；持续掉线不重复刷
      if (prev !== 'logged_out') {
        patch.watchAlert = {
          at,
          platform: acc.platform,
          platformName,
          reason: login.reason || '平台接口判定登录已失效',
        };
        store.addLog(acc.id, 'watch',
          platformName + '登录已失效（' + (acc.nickname || acc.id) + '），需要打开账号窗口重新扫码', 'error');
      }
      store.updateAccount(acc.id, patch);
      return 'lost';
    }

    // logged_in：如果之前挂着告警，说明是掉线后恢复了
    if (acc.watchAlert) {
      patch.watchAlert = null;
      store.addLog(acc.id, 'watch',
        platformName + '登录已恢复（' + (acc.nickname || acc.id) + '）', 'success');
    }
    /* 掉线→在线才是"登录刷新"（用户刚扫完码）。例行复核通过不算，
     * 否则计时每 30 分钟被归零一次，24 小时永远到不了。 */
    const refreshed = loginTtl.shouldRefresh(acc, login);
    if (refreshed) Object.assign(patch, loginTtl.refreshFields(at, 'watch-transition'));
    store.updateAccount(acc.id, patch);
    // 日志必须落在状态之后，否则日志时间早于状态、排查时对不上
    if (refreshed) loginTtl.logRefresh(acc, 'watch-transition', store);
    return 'ok';
  }

  async function checkOne(acc) {
    if (isPublishing(acc.id)) {
      return { accountId: acc.id, status: 'skipped', reason: '账号正在发布，跳过本轮' };
    }
    if (browser.isOpening(acc.id)) {
      return { accountId: acc.id, status: 'skipped', reason: '浏览器正在启动，跳过本轮' };
    }
    /* 跨链风控冷却：同平台刚被采集或发布撞出验证 / 限流时，巡检也不许再打。
     * 原来巡检链对 riskLimited 是零消费，10:00 被 429 冷却后 10:15 照样去校验，
     * 每 30 分钟一次等于持续给平台递证据。 */
    const risk = require('./platform-risk').blocked(acc.platform);
    if (risk.blocked) {
      return { accountId: acc.id, status: 'skipped', reason: require('./platform-risk').describe(acc.platform) };
    }
    const info = browser.isRunning(acc.id) ? browser.sessionInfo(acc.id) : null;
    // 人正开着窗口在操作：不抢窗口，等下一轮
    if (info && !info.headless && !info.background) {
      return { accountId: acc.id, status: 'skipped', reason: '账号窗口正开着，跳过以免打断操作' };
    }

    // 已有的后台虚拟屏幕会话可以复用。
    const reusable = !!info;
    let opened = false;
    try {
      if (!reusable) {
        await browser.open(acc, { headless: true });
        opened = true;
      }
      const login = await browser.checkLogin(acc, { authoritative: true });
      const status = applyResult(acc, login);
      return {
        accountId: acc.id,
        status,
        state: login.state,
        verify: login.verify,
        uncertain: !!login.uncertain,
        reason: login.reason || '',
      };
    } catch (e) {
      // 启动失败（profile 锁、内核缺失、代理不通）都算一次失败，但不改登录态：
      // "打不开浏览器"和"平台说没登录"是两件事，混为一谈会制造假告警。
      const at = new Date(now()).toISOString();
      store.updateAccount(acc.id, { lastWatchAt: at, watchState: 'failed', watchReason: e.message });
      return { accountId: acc.id, status: 'failed', reason: e.message };
    } finally {
      if (opened) await browser.close(acc.id).catch(() => {});
    }
  }

  /* ---------- 整轮巡检 ---------- */

  async function tick(opts = {}) {
    if (running) return { skippedRun: true, reason: '上一轮还在执行' };
    const cfg = readConfig();
    if (!cfg.enabled && !opts.force) return { skippedRun: true, reason: '巡检已关闭' };

    running = true;
    const startedAt = now();
    const trigger = opts.trigger || 'schedule';
    const list = opts.accountIds
      ? targets().filter((acc) => opts.accountIds.includes(acc.id))
      : targets();
    const counts = { ok: 0, lost: 0, uncertain: 0, expired: 0, skipped: 0, failed: 0 };

    try {
      for (const acc of list) {
        const row = await checkOne(acc);
        counts[row.status] = (counts[row.status] || 0) + 1;
      }
    } finally {
      lastRun = {
        at: new Date(now()).toISOString(),
        total: list.length,
        ...counts,
        durationMs: now() - startedAt,
        trigger,
      };
      running = false;
      if (counts.lost > 0) {
        log('[account-watch] 本轮发现 ' + counts.lost + ' 个账号登录已失效', 'error');
      }
    }
    return { ok: true, run: lastRun };
  }

  /* ---------- 状态查询 ---------- */

  function status() {
    const cfg = readConfig();
    const list = targets();
    const accounts = list.map((acc) => ({
      accountId: acc.id,
      nickname: acc.nickname,
      platform: acc.platform,
      platformName: platformNameOf(acc),
      loginState: acc.loginState || 'unknown',
      lastLoginCheckAt: acc.lastLoginCheckAt || null,
      lastWatchAt: acc.lastWatchAt || null,
      watchState: acc.watchState || null,
      watchReason: acc.watchReason || acc.loginReason || '',
      alert: acc.watchAlert || null,
    }));
    return {
      ok: true,
      enabled: cfg.enabled,
      intervalMs: cfg.intervalMs,
      platforms: cfg.platforms,
      running,
      lastRun,
      nextRunAt: lastRun && cfg.enabled
        ? new Date(Date.parse(lastRun.at) + cfg.intervalMs).toISOString()
        : null,
      accounts,
      alerts: accounts.filter((a) => a.loginState === 'logged_out'),
      lostCount: accounts.filter((a) => a.loginState === 'logged_out').length,
      uncertainCount: accounts.filter((a) => a.watchState === 'uncertain').length,
    };
  }

  /* ---------- 生命周期 ---------- */

  function start(opts = {}) {
    if (timer || startupTimer) return false;
    const cfg = readConfig();
    if (!cfg.enabled) return false;

    const delay = opts.immediate ? 0 : cfg.startupDelayMs;
    const arm = () => {
      timer = setInterval(() => {
        tick({ trigger: 'schedule' }).catch((e) => log('[account-watch] 巡检异常：' + e.message, 'error'));
      }, cfg.intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    };

    if (delay > 0) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        arm();
        tick({ trigger: 'startup' }).catch((e) => log('[account-watch] 首轮巡检异常：' + e.message, 'error'));
      }, delay);
      if (typeof startupTimer.unref === 'function') startupTimer.unref();
    } else {
      arm();
      if (opts.immediate) tick({ trigger: 'startup' }).catch((e) => log('[account-watch] 首轮巡检异常：' + e.message, 'error'));
    }
    return true;
  }

  function stop() {
    const had = !!(timer || startupTimer);
    if (timer) { clearInterval(timer); timer = null; }
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
    return had;
  }

  return { tick, start, stop, status, checkOne, applyResult, readConfig, writeConfig, targets, isRunning: () => !!(timer || startupTimer) };
}

const service = createAccountWatch();
module.exports = Object.assign(service, { createAccountWatch, DEFAULT_CONFIG });
