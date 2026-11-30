'use strict';
/**
 * 登录态到期器（24 小时 TTL）
 *
 * 存在的理由（实测结论，别把这些当成可选项）：
 *   视频号服务端 session 每 24 小时左右必然失效，但 Cookie 仍留在 profile 里。
 *   这意味着「巡检」和「到期」是两件不同的事：
 *     1. 巡检是**事后**发现 —— 接口复核只会在掉线之后才给出 logged_out，
 *        而巡检间隔 30 分钟，最坏情况下用户要等半小时才知道自己掉线了，
 *        这半小时里每一次发布都是在用一张已经被服务端作废的 Cookie 去撞平台。
 *     2. 巡检会**停摆** —— 账号窗口开着、账号正在发布、平台风控冷却、内核缺失，
 *        任何一条都会让这一轮直接跳过。只靠巡检，就等于「巡检瞎掉的时候我们完全不知道」。
 *   所以到期判定必须由本地计时器独立完成：按"最近一次登录刷新时间 + 24 小时"到点即判失效，
 *   不询问任何接口。宁可早一分钟告诉用户去扫码，也不要晚半小时才发现。
 *
 *   为什么到期标记必须是**粘性**的（loginExpiredAt 一旦写入就不再被自动清除）：
 *   判失效之后，平台接口往往还会返回「在线」（服务端 session 有滑动续期、
 *   或 Cookie 里另有长效凭据）。如果巡检每 30 分钟把 logged_out 翻回 logged_in，
 *   结果就是：状态在两者之间来回跳、日志刷屏、用户永远看不到一条持续的"该扫码了"。
 *   解除粘性只有一条路：真的重新登录（扫码打点 / 手工确认），把计时重新开始。
 *
 * 计时基准：
 *   以"打开账号页面弹出二维码、用户扫码登录成功那一刻"为准（用户口径）。
 *   绝不能用 lastLoginCheckAt —— 那个字段会被"打开窗口"这种弱检测刷新，
 *   拿它当基准会让计时器永远到不了 24 小时。
 */

const fs = require('fs');
const path = require('path');
const storeDefault = require('./store');
const platformsDefault = require('./platforms');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const DEFAULT_CONFIG = {
  enabled: true,
  // 视频号服务端 session 的上限就是 24 小时左右，留 0 余量：到点即判失效
  ttlMs: DAY,
  // 只对视频号启用。其它平台没有稳定的 24h 掉线规律，强判会制造误报
  platforms: ['channels'],
  // 5 分钟扫一遍：到期后最多 5 分钟就会落到界面上，成本只是一次内存遍历
  sweepMs: 5 * MINUTE,
  // 启动后先等一会：服务刚起来时巡检 / 平台同步 / 调度器都在抢 IO
  startupDelayMs: 30 * 1000,
};

/** 剩余不足这个量就提示「即将到期」，让用户提前安排扫码，别等掉线了再慌 */
const EXPIRING_MS = 2 * HOUR;

const EXPIRE_REASON = '登录态已满 24 小时未刷新（视频号会话上限），已自动标记失效，需重新扫码登录';

const SOURCE_LABELS = {
  'qr-scan': '扫码登录',
  'watch-transition': '巡检确认在线',
  manual: '手工确认',
  backfill: '历史回填',
};

function sourceLabel(source) {
  return SOURCE_LABELS[source] || SOURCE_LABELS.manual;
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

function createLoginTtl({
  store = storeDefault,
  platforms = platformsDefault,
  now = Date.now,
  configFile = null,
  log = (msg, level) => (level === 'error' ? console.error(msg) : console.log(msg)),
} = {}) {
  const file = configFile || path.join(store.DATA_DIR, 'login-ttl.json');
  let timer = null;
  let startupTimer = null;
  let lastSweep = null; // { at, expired, counts }

  /* ---------- 配置 ---------- */

  function readConfig() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG };
      const list = Array.isArray(parsed.platforms)
        ? parsed.platforms.filter((id) => !!platforms.getPlatform(id))
        : [];
      return {
        enabled: parsed.enabled !== false,
        // 上下限都不许放开：小于 1 分钟必然误杀，大于 7 天已经失去"按 24h 掉线"的意义
        ttlMs: clampNumber(parsed.ttlMs, DEFAULT_CONFIG.ttlMs, MINUTE, 7 * DAY),
        platforms: list.length ? list : [...DEFAULT_CONFIG.platforms],
        sweepMs: clampNumber(parsed.sweepMs, DEFAULT_CONFIG.sweepMs, MINUTE, HOUR),
        startupDelayMs: Number.isFinite(Number(parsed.startupDelayMs))
          ? Math.max(Number(parsed.startupDelayMs), 0) : DEFAULT_CONFIG.startupDelayMs,
      };
    } catch (e) {
      // 文件不存在 / 被写坏都不该让到期判定停摆，静默回落到默认值
      return { ...DEFAULT_CONFIG };
    }
  }

  /**
   * 配置文件不存在时落一份默认值。
   * 没有这份文件，用户既看不到有哪些可调项，也改不了 TTL / 关不掉判定。
   */
  function ensureConfigFile() {
    try {
      if (fs.existsSync(file)) return false;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2), { mode: 0o600 });
      return true;
    } catch (e) {
      log('[login-ttl] 配置文件初始化失败：' + e.message, 'error');
      return false;
    }
  }

  /** 合并写入配置：上下限一律夹紧，非法平台忽略，避免把判定改坏 */
  function writeConfig(patch = {}) {
    const cur = readConfig();
    const body = patch && typeof patch === 'object' ? patch : {};
    const next = { ...cur };
    if (body.enabled !== undefined) next.enabled = !!body.enabled;
    if (body.ttlMs !== undefined) next.ttlMs = clampNumber(body.ttlMs, cur.ttlMs, MINUTE, 7 * DAY);
    if (body.sweepMs !== undefined) next.sweepMs = clampNumber(body.sweepMs, cur.sweepMs, MINUTE, HOUR);
    if (Array.isArray(body.platforms)) {
      const list = body.platforms.map(String).filter((id) => !!platforms.getPlatform(id));
      // 空列表/全是非法平台时保持原值：清空平台范围等于把功能关掉，那是 enabled 的职责
      if (list.length) next.platforms = [...new Set(list)];
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
    } catch (e) {
      throw Object.assign(new Error('登录到期配置写入失败：' + e.message), { status: 500 });
    }
    // 间隔/开关改了要重启定时器，否则新配置要等下次进程启动才生效
    if (timer || startupTimer) {
      stop();
      if (next.enabled) start({ immediate: false });
    }
    return next;
  }

  /* ---------- 基础工具 ---------- */

  function platformNameOf(acc) {
    const p = platforms.getPlatform(acc.platform);
    return p ? p.name : acc.platform;
  }

  function nicknameOf(acc) {
    return (acc && (acc.nickname || acc.id)) || '未知账号';
  }

  function toIso(ms) {
    return new Date(ms).toISOString();
  }

  /* ---------- 登录刷新的公共口径 ---------- */

  /**
   * 登录刷新后应落库的字段（纯函数，不碰 store，方便单测与复用）。
   * loginExpiredAt 必须一起清空 —— 那是"粘性"标记，不清就会把刚扫码的账号继续判失效。
   */
  function refreshFields(atIso, source) {
    return {
      loginRefreshAt: atIso,
      loginRefreshSource: source,
      loginExpiredAt: null,
      loginTtl: 'fresh',
      // 重新登录后旧的掉线告警必须一起摘掉，否则界面还在喊「已掉线」，与状态胶囊自相矛盾
      watchAlert: null,
    };
  }

  /**
   * 这次检测结果算不算"登录刷新"。
   * 例行复核通过（本来就在线、计时正常）必须返回 false，
   * 否则每 30 分钟巡检一次就把计时归零，永远到不了 24 小时，整个功能等于没做。
   */
  function shouldRefresh(acc, login) {
    if (!acc || !login || login.state !== 'logged_in') return false;
    // 不能拿"没有基准"当刷新理由：重启后巡检 / 扫码轮询先跑一轮就会把基准写成 now，
    // 24 小时计时被静默归零。首次识别到登录时 loginState 必然不是 logged_in，那一支已经覆盖了这种情况。
    return acc.loginState !== 'logged_in' || !!acc.loginExpiredAt;
  }

  /**
   * 写"登录已刷新"日志。
   * 第三个参数是 store 覆盖：巡检模块注入的是 mock store，日志必须落在同一个 store 上，
   * 否则单测会往真实 db.json 里写日志。
   */
  function logRefresh(acc, source, storeRef = store) {
    const detail = platformNameOf(acc) + '登录已刷新（' + sourceLabel(source) + '），24 小时失效计时重新开始';
    storeRef.addLog(acc.id, 'watch', detail, 'success');
  }

  /**
   * 唯一的手工/扫码刷新入口：清粘性标记 + 重新计时 + 留痕。
   * 返回更新后的账号；账号不存在返回 null（路由据此回 404）。
   */
  function markRefresh(accId, opts = {}) {
    const acc = store.getAccount(accId);
    if (!acc) return null;
    // 坏时间值会让 toISOString 抛 RangeError，宁可回落当前时间也不能让手工确认失败
    const rawAt = opts.at === undefined ? now() : (typeof opts.at === 'number' ? opts.at : Date.parse(opts.at));
    const atMs = Number.isFinite(rawAt) ? rawAt : now();
    const atIso = toIso(atMs);
    const source = opts.source || 'manual';
    // 二维码已经用掉了，辅助证据同步清掉，免得界面上还挂着"二维码弹出中"
    // watchState 也要落到 refreshed：否则巡检结论还停在 expired，列表里继续显示已失效
    const patch = Object.assign(refreshFields(atIso, source), { loginQrAt: null, watchState: 'refreshed' });
    const updated = store.updateAccount(accId, patch) || Object.assign(acc, patch);
    logRefresh(updated, source);
    return updated;
  }

  /* ---------- 历史回填 ---------- */

  /**
   * 老数据没有 loginRefreshAt，直接上 TTL 会全部变成"无基准 → 永不判失效"。
   * 用 lastLoginCheckAt || lastWatchAt 回填：这两个时间点必然**早于**真实扫码时间，
   * 所以算出来的到期时间只会偏晚（安全侧），绝不会提前把在线账号判死。
   */
  function backfill() {
    const cfg = readConfig();
    const at = toIso(now());
    // 基准缺失或被写坏（字段被外部改坏）都必须回填，否则该账号永久免疫 24 小时判定
    const list = store.listAccounts().filter((acc) => {
      if (!cfg.platforms.includes(acc.platform) || acc.loginState !== 'logged_in') return false;
      const raw = Date.parse(acc.loginRefreshAt || '');
      return !acc.loginRefreshAt || !Number.isFinite(raw);
    });
    const filled = [];
    let skipped = 0;
    for (const acc of list) {
      const base = acc.lastLoginCheckAt || acc.lastWatchAt;
      if (!base || !Number.isFinite(Date.parse(base))) { skipped++; continue; }
      store.updateAccount(acc.id, refreshFields(base, 'backfill'));
      filled.push({ accountId: acc.id, loginRefreshAt: base });
    }
    // 只写一条汇总：按账号逐条写会在首启时顶掉 500 条上限里的历史日志
    if (filled.length) {
      store.addLog(null, 'watch',
        '已回填 ' + filled.length + ' 个账号的登录刷新基准（按最近检测时间推算，可能早于真实扫码时间），24 小时计时从现在开始'
          + (skipped ? '；' + skipped + ' 个无检测记录，暂不计时' : ''), 'info');
    }
    return { ok: true, at, backfilled: filled, skipped };
  }

  /* ---------- 到点判失效 ---------- */

  /**
   * 扫描一轮，把满 24 小时没刷新的在线账号直接判失效。
   * 不调用任何平台接口（用户口径：到点直接判，不复核）。
   */
  function sweep(opts = {}) {
    const cfg = readConfig();
    // 允许传毫秒数或 ISO 串（单测固定时间用），不传就走注入的 now()
    const requested = opts.at === undefined ? now()
      : (typeof opts.at === 'number' ? opts.at : Date.parse(opts.at));
    const atMs = Number.isFinite(requested) ? requested : now();
    const at = toIso(atMs);
    // expired 只算本轮新判的；alreadyExpired 是历史上已判过、本轮跳过扫描的
    const counts = { scanned: 0, fresh: 0, expiring: 0, expired: 0, alreadyExpired: 0, offline: 0, noBaseline: 0 };
    if (!cfg.enabled) return { ok: true, enabled: false, at, expired: [], counts };

    const expired = [];
    const list = store.listAccounts().filter((acc) => cfg.platforms.includes(acc.platform));
    for (const acc of list) {
      counts.scanned++;
      // 粘性：已经判过的账号不再重复处理，否则每 5 分钟一条 warn，日志会被刷穿
      if (acc.loginExpiredAt) { counts.alreadyExpired++; continue; }
      // 真掉线由巡检负责告警，这里不能重复报一遍
      if (acc.loginState !== 'logged_in') { counts.offline++; continue; }
      let base = Date.parse(acc.loginRefreshAt || '');
      if (!Number.isFinite(base)) { counts.noBaseline++; continue; }
      // 时钟回拨 / 数据被写坏后基准可能落在未来，夹到当前时间，否则这个账号会免疫判定很多天。
      // 必须把修正值写回：只夹不写的话每轮都会从"未来"重新夹一次，等于永久免疫。
      if (base > atMs) {
        base = atMs;
        store.updateAccount(acc.id, { loginRefreshAt: at });
      }
      const remainingMs = base + cfg.ttlMs - atMs;
      if (remainingMs >= 0) {
        if (remainingMs < EXPIRING_MS) counts.expiring++;
        else counts.fresh++;
        continue;
      }

      const platformName = platformNameOf(acc);
      store.updateAccount(acc.id, {
        loginState: 'logged_out',
        loginReason: EXPIRE_REASON,
        watchState: 'expired',
        watchReason: EXPIRE_REASON,
        loginExpiredAt: at,
        loginTtl: 'expired',
        watchAlert: { at, platform: acc.platform, platformName, reason: EXPIRE_REASON },
      });
      const hours = Math.max(1, Math.floor((atMs - base) / HOUR));
      store.addLog(acc.id, 'watch',
        platformName + '登录态已满 24 小时未刷新（' + nicknameOf(acc) + '），上次刷新 ' + hours
          + ' 小时前，已自动标记失效，请重新扫码登录', 'warn');
      counts.expired++;
      expired.push(acc.id);
    }

    lastSweep = { at, expired: expired.length, counts };
    if (expired.length) {
      log('[login-ttl] 本轮按 24 小时规则判失效 ' + expired.length + ' 个账号', 'error');
    }
    return { ok: true, enabled: true, at, expired, counts };
  }

  /* ---------- 状态查询 ---------- */

  function sweepOne(acc, cfg, atMs) {
    const base = Date.parse(acc.loginRefreshAt || '');
    const hasBase = Number.isFinite(base);
    const expiresMs = hasBase ? base + cfg.ttlMs : null;
    const remainingMs = expiresMs === null ? null : expiresMs - atMs;
    let state;
    if (acc.loginExpiredAt) state = 'expired';
    else if (acc.loginState !== 'logged_in') state = 'offline';
    else if (!hasBase) state = 'unknown';
    else if (remainingMs < EXPIRING_MS) state = 'expiring';
    else state = 'fresh';
    return {
      accountId: acc.id,
      nickname: nicknameOf(acc),
      platform: acc.platform,
      platformName: platformNameOf(acc),
      loginState: acc.loginState || 'unknown',
      loginRefreshAt: acc.loginRefreshAt || null,
      loginRefreshSource: acc.loginRefreshSource || null,
      loginExpiredAt: acc.loginExpiredAt || null,
      loginTtl: acc.loginTtl || (hasBase ? (state === 'expired' ? 'expired' : 'fresh') : 'unknown'),
      expiresAt: expiresMs === null ? null : toIso(expiresMs),
      remainingMs,
      state,
      reason: acc.watchReason || acc.loginReason || '',
    };
  }

  function status() {
    const cfg = readConfig();
    const atMs = now();
    const accounts = store.listAccounts()
      .filter((acc) => cfg.platforms.includes(acc.platform))
      .map((acc) => sweepOne(acc, cfg, atMs));
    return {
      ok: true,
      enabled: cfg.enabled,
      ttlMs: cfg.ttlMs,
      sweepMs: cfg.sweepMs,
      platforms: cfg.platforms,
      lastSweep,
      accounts,
      expiringCount: accounts.filter((a) => a.state === 'expiring').length,
      expiredCount: accounts.filter((a) => a.state === 'expired').length,
    };
  }

  /* ---------- 生命周期 ---------- */

  function runOnce() {
    try {
      // 回填已由启动流程同步完成，这里再做一次等于把刚建的基准又推算一遍
      sweep();
    } catch (e) {
      log('[login-ttl] 启动首轮判定异常：' + e.message, 'error');
    }
  }

  function start(opts = {}) {
    ensureConfigFile();
    if (timer || startupTimer) return false;
    const cfg = readConfig();
    if (!cfg.enabled) return false;

    const arm = () => {
      timer = setInterval(() => {
        try {
          sweep();
        } catch (e) {
          log('[login-ttl] 到期判定异常：' + e.message, 'error');
        }
      }, cfg.sweepMs);
      if (typeof timer.unref === 'function') timer.unref();
    };

    const delay = opts.immediate ? 0 : cfg.startupDelayMs;
    if (delay > 0) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        arm();
        runOnce();
      }, delay);
      if (typeof startupTimer.unref === 'function') startupTimer.unref();
    } else {
      arm();
      if (opts.immediate) runOnce();
    }
    return true;
  }

  function stop() {
    const had = !!(timer || startupTimer);
    if (timer) { clearInterval(timer); timer = null; }
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
    return had;
  }

  return {
    sweep, status, backfill, markRefresh, refreshFields, shouldRefresh, logRefresh,
    readConfig, writeConfig, ensureConfigFile, start, stop, isRunning: () => !!(timer || startupTimer),
  };
}

const service = createLoginTtl();
module.exports = Object.assign(service, { createLoginTtl, DEFAULT_CONFIG, EXPIRE_REASON });
