'use strict';
/**
 * 登录到期（24 小时 TTL）回归
 *
 * 只测纯逻辑（注入 mock store + 固定 now），不启动浏览器、不打任何平台接口。
 * 重点守住四件事：
 *   1. 满 24 小时必须**直接**判失效（用户口径：不复核），且只告警一次；
 *   2. 粘性：判过失效的账号不能被重复处理，日志不许刷屏；
 *   3. 只有真正的登录刷新（扫码 / 巡检迁移 / 手工确认）才能重开计时；
 *   4. 回填只会让到期时间偏晚（安全侧），绝不提前把在线账号判死。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLoginTtl, DEFAULT_CONFIG } = require('../lib/login-ttl');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-08T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

function makeStore(accounts) {
  const db = { accounts: accounts.map((a) => ({ ...a })) };
  const logs = [];
  return {
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ah-ttl-')),
    listAccounts: () => db.accounts,
    getAccount: (id) => db.accounts.find((a) => a.id === id) || null,
    updateAccount(id, patch) {
      const acc = db.accounts.find((a) => a.id === id);
      if (acc) Object.assign(acc, patch);
      return acc;
    },
    addLog(accountId, action, detail, level) { logs.push({ accountId, action, detail, level }); },
    logs,
    db,
  };
}

const KNOWN = new Map([['channels', '微信视频号'], ['douyin', '抖音']]);
const platforms = {
  getPlatform: (id) => KNOWN.has(id) ? { id, name: KNOWN.get(id) } : null,
};

const acc = (id, patch = {}) => Object.assign({
  id, platform: 'channels', nickname: id.toUpperCase(), loginState: 'logged_in',
}, patch);

function setup(accounts, opts = {}) {
  const store = makeStore(accounts);
  const ttl = createLoginTtl({
    store, platforms,
    now: () => (opts.now === undefined ? NOW : opts.now),
    configFile: opts.configFile || path.join(store.DATA_DIR, 'login-ttl.json'),
    log: () => {},
  });
  return { store, ttl };
}

function writeConfig(store, patch) {
  const file = path.join(store.DATA_DIR, 'login-ttl.json');
  fs.writeFileSync(file, JSON.stringify(patch, null, 2));
  return file;
}

(async () => {
  /* 1) 满 24 小时 → 直接判失效，一条 warn 留痕 */
  {
    const { store, ttl } = setup([acc('a', { loginRefreshAt: iso(NOW - DAY - 1000) })]);
    const r = ttl.sweep({ at: NOW });
    assert.deepEqual(r.expired, ['a']);
    const a = store.getAccount('a');
    assert.equal(a.loginState, 'logged_out');
    assert.equal(a.loginExpiredAt, iso(NOW));
    assert.equal(a.watchState, 'expired');
    assert.equal(a.loginTtl, 'expired');
    assert.ok(a.watchAlert && a.watchAlert.at, '必须留告警记录给界面展示');
    assert.match(a.watchReason, /已满 24 小时未刷新/);
    const warns = store.logs.filter((l) => l.level === 'warn');
    assert.equal(warns.length, 1);
    assert.match(warns[0].detail, /A/);
    assert.match(warns[0].detail, /上次刷新 24 小时前/);
    assert.match(warns[0].detail, /已自动标记失效，请重新扫码/);
    console.log('PASS: 满 24 小时直接判失效，留一条 warn 日志');
  }

  /* 2) 23h59m → 不动 */
  {
    const { store, ttl } = setup([acc('b', { loginRefreshAt: iso(NOW - (DAY - 60 * 1000)) })]);
    const r = ttl.sweep({ at: NOW });
    assert.deepEqual(r.expired, []);
    const b = store.getAccount('b');
    assert.equal(b.loginState, 'logged_in');
    assert.equal(b.loginExpiredAt, undefined);
    assert.equal(store.logs.length, 0);
    // 剩不到 2 小时算「即将到期」，只在状态里提示，不判死
    assert.equal(r.counts.expiring, 1);
    console.log('PASS: 差 1 分钟不到 24 小时不判失效，只计入即将到期');
  }

  /* 3) 粘性：已判失效的账号连扫两轮，日志不增 */
  {
    const { store, ttl } = setup([acc('c', {
      loginState: 'logged_out',
      loginRefreshAt: iso(NOW - 2 * DAY),
      loginExpiredAt: iso(NOW - DAY),
      watchState: 'expired',
    })]);
    ttl.sweep({ at: NOW });
    const r2 = ttl.sweep({ at: NOW + 5 * 60 * 1000 });
    assert.equal(store.logs.length, 0, '粘性标记存在时不许重复写日志');
    assert.equal(r2.counts.alreadyExpired, 1, '已判失效的账号只计入 alreadyExpired');
    assert.equal(r2.counts.expired, 0, 'counts.expired 只算本轮新判的');
    const c = store.getAccount('c');
    assert.equal(c.loginExpiredAt, iso(NOW - DAY), '已有失效时间不能被覆盖');
    console.log('PASS: 粘性标记生效，重复扫描不再告警');
  }

  /* 4) markRefresh：清粘性、重开计时、一条 success 留痕 */
  {
    const { store, ttl } = setup([acc('d', {
      loginState: 'logged_out',
      loginRefreshAt: iso(NOW - 2 * DAY),
      loginExpiredAt: iso(NOW - DAY),
      loginQrAt: iso(NOW - 2 * DAY),
    })]);
    const updated = ttl.markRefresh('d', { at: iso(NOW), source: 'manual' });
    assert.ok(updated);
    assert.equal(updated.loginRefreshAt, iso(NOW));
    assert.equal(updated.loginRefreshSource, 'manual');
    assert.equal(updated.loginExpiredAt, null);
    assert.equal(updated.loginQrAt, null, '重新登录后二维码辅助证据要清掉');
    assert.equal(updated.loginTtl, 'fresh');
    // 手工确认后界面不能还挂着「已失效」：结论要落到 refreshed，告警要摘掉
    assert.equal(updated.watchState, 'refreshed');
    assert.equal(updated.watchAlert, null, '重新计时后必须摘掉旧的掉线告警');
    const success = store.logs.filter((l) => l.level === 'success');
    assert.equal(success.length, 1);
    assert.match(success[0].detail, /登录已刷新（手工确认）/);
    assert.equal(ttl.markRefresh('nope', {}), null, '账号不存在要返回 null 让路由回 404');
    console.log('PASS: markRefresh 清空粘性标记并重开 24 小时计时');
  }

  /* 5) shouldRefresh：只有状态迁移 / 已判失效才刷新（"缺基准"不算刷新，防止重启把基准归零） */
  {
    const { ttl } = setup([]);
    const IN = { state: 'logged_in' };
    assert.equal(ttl.shouldRefresh(acc('x', { loginState: 'logged_in', loginRefreshAt: iso(NOW) }), IN), false,
      '例行复核通过不能刷新，否则永远到不了 24 小时');
    assert.equal(ttl.shouldRefresh(acc('x', { loginState: 'logged_out' }), IN), true);
    // 防止重启把基准归零：巡检 / 扫码轮询首轮会把基准写成 now，一旦认作刷新，24h 计时每次重启都从头开始
    assert.equal(ttl.shouldRefresh(acc('x', { loginState: 'logged_in', loginRefreshAt: null }), IN), false,
      '已在线但没有基准不是登录刷新（基准由 backfill 负责），否则重启即重置计时');
    assert.equal(ttl.shouldRefresh(acc('x', { loginState: 'logged_in', loginRefreshAt: iso(NOW), loginExpiredAt: iso(NOW) }), IN), true);
    assert.equal(ttl.shouldRefresh(acc('x', { loginState: 'logged_out' }), { state: 'logged_out' }), false);
    assert.equal(ttl.shouldRefresh(acc('x', { loginState: 'logged_out' }), { state: 'unknown' }), false);
    console.log('PASS: shouldRefresh 只认可真正的登录刷新');
  }

  /* 6) platforms 过滤：非视频号账号一律不动 */
  {
    const { store, ttl } = setup([
      acc('e', { platform: 'douyin', loginRefreshAt: iso(NOW - 3 * DAY) }),
      acc('f', { loginRefreshAt: iso(NOW - 3 * DAY) }),
    ]);
    const r = ttl.sweep({ at: NOW });
    assert.deepEqual(r.expired, ['f']);
    const e = store.getAccount('e');
    assert.equal(e.loginState, 'logged_in', '抖音不在 24h 范围内');
    assert.equal(e.loginExpiredAt, undefined);
    assert.equal(store.logs.filter((l) => l.accountId === 'e').length, 0);
    console.log('PASS: 平台过滤只作用于配置内的平台');
  }

  /* 7) 回填：用最近检测时间兜底，且方向偏晚 */
  {
    const { store, ttl } = setup([
      acc('g', { lastLoginCheckAt: iso(NOW - 3 * HOUR), lastWatchAt: iso(NOW - 2 * HOUR) }),
      acc('h', {}),
    ]);
    const r = ttl.backfill();
    assert.deepEqual(r.backfilled.map((x) => x.accountId), ['g']);
    assert.equal(r.skipped, 1, '没有任何检测时间的账号只能跳过');
    const g = store.getAccount('g');
    assert.equal(g.loginRefreshAt, iso(NOW - 3 * HOUR), '优先用 lastLoginCheckAt');
    assert.equal(g.loginRefreshSource, 'backfill');
    const info = store.logs.filter((l) => l.level === 'info');
    // 回填只写一条汇总：按账号逐条写会在首发时顶掉 500 条上限里的历史日志
    assert.equal(info.length, 1);
    assert.match(info[0].detail, /已回填 1 个账号的登录刷新基准/);
    assert.equal(store.getAccount('h').loginRefreshAt, undefined);
    console.log('PASS: backfill 按最近检测时间回填且不覆盖已有基准');
  }

  /* 8) status()：remainingMs 与 state 派生 */
  {
    const { store, ttl } = setup([
      acc('i', { loginRefreshAt: iso(NOW - HOUR) }),
      acc('j', { loginRefreshAt: iso(NOW - 23 * HOUR) }),
      acc('k', { loginState: 'logged_out', loginRefreshAt: iso(NOW - 30 * HOUR), loginExpiredAt: iso(NOW - 6 * HOUR) }),
      acc('l', { loginState: 'logged_in' }),
      acc('m', { loginState: 'logged_out' }),
    ]);
    const s = ttl.status();
    assert.equal(s.ok, true);
    assert.equal(s.ttlMs, DAY);
    assert.deepEqual(s.platforms, ['channels']);
    const byId = Object.fromEntries(s.accounts.map((a) => [a.accountId, a]));
    assert.equal(byId.i.state, 'fresh');
    assert.equal(byId.i.remainingMs, 23 * HOUR);
    assert.equal(byId.i.expiresAt, iso(NOW + 23 * HOUR));
    assert.equal(byId.j.state, 'expiring');
    assert.equal(byId.j.remainingMs, HOUR);
    assert.equal(byId.k.state, 'expired');
    assert.equal(byId.l.state, 'unknown', '没有基准就是 unknown');
    assert.equal(byId.l.remainingMs, null);
    assert.equal(byId.m.state, 'offline');
    assert.equal(s.expiringCount, 1);
    assert.equal(s.expiredCount, 1);
    console.log('PASS: status() 的 remainingMs 与 state 派生正确（fresh / expiring / expired / offline / unknown）');
  }

  /* 9) 真掉线（logged_out 但不是 24h 判的）不写日志，交给巡检 */
  {
    const { store, ttl } = setup([acc('n', { loginState: 'logged_out', loginRefreshAt: iso(NOW - 2 * DAY) })]);
    const r = ttl.sweep({ at: NOW });
    assert.deepEqual(r.expired, []);
    assert.equal(r.counts.offline, 1);
    assert.equal(store.logs.length, 0);
    assert.equal(store.getAccount('n').loginExpiredAt, undefined);
    console.log('PASS: 真掉线不重复告警');
  }

  /* 10) 配置：夹紧、关闭后不动作、坏文件静默回落 */
  {
    const { store, ttl } = setup([acc('o', { loginRefreshAt: iso(NOW - 2 * DAY) })]);
    assert.equal(ttl.readConfig().ttlMs, DEFAULT_CONFIG.ttlMs);
    assert.equal(ttl.readConfig().platforms.join(), 'channels');
    writeConfig(store, { ttlMs: 1, sweepMs: 1 });
    assert.equal(ttl.readConfig().ttlMs, 60 * 1000, '下限 1 分钟');
    assert.equal(ttl.readConfig().sweepMs, 60 * 1000, '扫描间隔下限 1 分钟');
    writeConfig(store, { ttlMs: 999 * DAY, sweepMs: 999 * DAY, platforms: ['not-a-platform'] });
    assert.equal(ttl.readConfig().ttlMs, 7 * DAY, '上限 7 天');
    assert.equal(ttl.readConfig().sweepMs, HOUR, '扫描间隔上限 1 小时');
    assert.equal(ttl.readConfig().platforms.join(), 'channels', '非法平台回落默认值');
    writeConfig(store, { enabled: false });
    const r = ttl.sweep({ at: NOW });
    assert.equal(r.expired.length, 0, '关闭后不许判失效');
    assert.equal(store.getAccount('o').loginState, 'logged_in');
    fs.writeFileSync(path.join(store.DATA_DIR, 'login-ttl.json'), '{ 坏掉的 JSON');
    assert.equal(ttl.readConfig().enabled, true, '配置读不出来要静默回落默认值');
    console.log('PASS: 配置夹紧 / 关闭不动作 / 坏文件回落默认值');
  }

  /* 11) writeConfig / ensureConfigFile：用户可改可关，非法值一律夹紧 */
  {
    const { store, ttl } = setup([acc('p', { loginRefreshAt: iso(NOW - 2 * DAY) })]);
    const file = path.join(store.DATA_DIR, 'login-ttl.json');
    assert.equal(fs.existsSync(file), false);
    assert.equal(ttl.ensureConfigFile(), true, '文件不存在时要落一份默认值');
    assert.equal(ttl.ensureConfigFile(), false, '已存在时不许每次启动重写');
    assert.equal(ttl.readConfig().ttlMs, DAY);
    const c1 = ttl.writeConfig({ ttlMs: 1, sweepMs: 1, platforms: ['nope'] });
    assert.equal(c1.ttlMs, 60 * 1000, 'TTL 下限夹到 1 分钟');
    assert.equal(c1.sweepMs, 60 * 1000, '扫描间隔下限夹到 1 分钟');
    assert.deepEqual(c1.platforms, ['channels'], '非法平台不采用，保持原范围');
    const c2 = ttl.writeConfig({ ttlMs: 999 * DAY, sweepMs: 999 * DAY, platforms: ['channels', 'douyin'] });
    assert.equal(c2.ttlMs, 7 * DAY, 'TTL 上限夹到 7 天');
    assert.equal(c2.sweepMs, HOUR, '扫描间隔上限夹到 1 小时');
    assert.deepEqual(c2.platforms, ['channels', 'douyin']);
    const c3 = ttl.writeConfig({ enabled: false });
    assert.equal(c3.enabled, false);
    assert.equal(ttl.readConfig().enabled, false, '写入口的配置要真落盘');
    console.log('PASS: writeConfig 合并写入并夹紧，ensureConfigFile 只补一次默认文件');
  }

  console.log('\n全部通过：登录到期（24h 直接判失效 / 粘性 / 刷新口径 / 回填 / 平台过滤 / 状态派生 / 配置）');
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e && e.message);
  process.exit(1);
});
