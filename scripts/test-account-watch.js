'use strict';
/**
 * 登录态巡检回归
 *
 * 只测纯逻辑（注入 mock），不启动任何浏览器、不打任何平台接口。
 * 重点守住三件事：
 *   1. 巡检必须传 authoritative —— 否则视频号"Cookie 还在但 session 失效"根本查不出来；
 *   2. 掉线告警只在状态迁移时发一次，持续掉线不能刷屏；
 *   3. 接口没结论（uncertain）绝不能把已登录的账号写成未登录。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAccountWatch, DEFAULT_CONFIG } = require('../lib/account-watch');

function makeStore(accounts) {
  const db = { accounts: accounts.map((a) => ({ ...a })), jobs: [] };
  const logs = [];
  return {
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ah-watch-')),
    load: () => db,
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

function makeBrowser(behaviors) {
  const sessions = new Map();
  const calls = [];
  return {
    sessions,
    calls,
    opens: 0,
    closes: 0,
    isOpening: () => false,
    isRunning: (id) => sessions.has(id),
    sessionInfo: (id) => sessions.get(id) || null,
    async open(acc) { this.opens++; sessions.set(acc.id, { headless: false, background: true }); },
    async close(id) { this.closes++; sessions.delete(id); },
    async checkLogin(acc, opts) {
      calls.push({ accountId: acc.id, opts });
      const next = behaviors[acc.id];
      assert.ok(next, '没有为 ' + acc.id + ' 配置检测结果');
      return typeof next === 'function' ? next() : next;
    },
  };
}

const KNOWN = new Set(['channels', 'douyin']);
const platforms = {
  getPlatform: (id) => KNOWN.has(id) ? { id, name: id === 'channels' ? '微信视频号' : '抖音' } : null,
};

const IN = { state: 'logged_in', verify: 'in', uncertain: false, reason: '平台接口已确认登录状态' };
const OUT = { state: 'logged_out', verify: 'out', uncertain: false, reason: '平台接口判定登录已失效' };
const UNSURE = { state: 'logged_in', verify: null, uncertain: true, reason: '平台接口未能确认（网络或风控）' };

function setup(accounts, behaviors, jobs = []) {
  const store = makeStore(accounts);
  store.db.jobs = jobs;
  const browser = makeBrowser(behaviors);
  const watch = createAccountWatch({
    store, browser, platforms,
    configFile: path.join(store.DATA_DIR, 'account-watch.json'),
    log: () => {},
  });
  return { store, browser, watch };
}

const acc = (id) => ({ id, platform: 'channels', nickname: id.toUpperCase(), loginState: 'unknown' });

(async () => {
  /* 1) 在线 → 无告警；且必须走 authoritative */
  {
    const { store, browser, watch } = setup([acc('a')], { a: IN });
    const r = await watch.tick({ force: true });
    assert.equal(r.run.ok, 1);
    assert.equal(browser.calls.length, 1);
    assert.equal(browser.calls[0].opts.authoritative, true, '巡检必须强制接口复核');
    const a = store.getAccount('a');
    assert.equal(a.loginState, 'logged_in');
    assert.equal(a.watchState, 'logged_in');
    assert.ok(a.lastWatchAt, '必须记录巡检时间');
    // 首次确认为在线 = 一次登录刷新：必须留痕，并落 24h 计时基准（lib/login-ttl.js）
    assert.equal(store.logs.length, 1);
    assert.equal(store.logs[0].level, 'success');
    assert.match(store.logs[0].detail, /登录已刷新（巡检确认在线）/);
    assert.ok(a.loginRefreshAt, '必须记录登录刷新时间作为 24h 计时基准');
    assert.equal(a.loginExpiredAt, null);
    assert.equal(browser.closes, 1, '临时拉起的浏览器必须关掉');
    console.log('PASS: 在线账号走 authoritative 复核，不告警，临时窗口已关闭');
  }

  /* 2) 掉线告警一次，持续掉线不重复刷；恢复后清告警 */
  {
    const store = makeStore([{ ...acc('b'), loginState: 'logged_in' }]);
    const browser = makeBrowser({ b: OUT });
    const watch = createAccountWatch({
      store, browser, platforms,
      configFile: path.join(store.DATA_DIR, 'cfg-b.json'), log: () => {},
    });

    await watch.tick({ force: true });
    let a = store.getAccount('b');
    assert.equal(a.loginState, 'logged_out');
    assert.ok(a.watchAlert && a.watchAlert.at, '掉线必须留告警记录');
    assert.equal(store.logs.filter((l) => l.level === 'error').length, 1);

    // 第二轮仍然掉线：状态没变化，不能再写一条
    await watch.tick({ force: true });
    assert.equal(store.logs.filter((l) => l.level === 'error').length, 1, '持续掉线不许重复告警');

    // 用户重新扫码后恢复
    browser.checkLogin = async () => IN;
    await watch.tick({ force: true });
    a = store.getAccount('b');
    assert.equal(a.loginState, 'logged_in');
    assert.equal(a.watchAlert, null, '恢复后必须清掉告警');
    // 两条 success：一条「登录已恢复」，一条「登录已刷新」（掉线→在线 = 重新计时）
    const success = store.logs.filter((l) => l.level === 'success');
    assert.equal(success.length, 2);
    assert.ok(success.some((l) => /登录已恢复/.test(l.detail)));
    assert.ok(success.some((l) => /登录已刷新（巡检确认在线）/.test(l.detail)));
    assert.ok(a.loginRefreshAt, '恢复后 24h 计时必须重新开始');
    console.log('PASS: 掉线只告警一次，持续掉线不刷屏，恢复后自动清告警');
  }

  /* 3) 接口没结论时不许改写登录态 */
  {
    const { store, watch } = setup(
      [{ ...acc('c'), loginState: 'logged_in' }],
      { c: UNSURE },
    );
    await watch.tick({ force: true });
    const a = store.getAccount('c');
    assert.equal(a.loginState, 'logged_in', 'uncertain 不能把已登录判成掉线');
    assert.equal(a.watchState, 'uncertain');
    assert.equal(store.logs.length, 0);
    console.log('PASS: 接口无结论保留原登录态，只标记待确认');
  }

  /* 4) 用户开着有头窗口 / 账号正在发布：跳过，不抢窗口 */
  {
    const store = makeStore([{ ...acc('d'), loginState: 'logged_in' }, { ...acc('e'), loginState: 'logged_in' }]);
    store.db.jobs = [{ id: 'j1', status: 'running', items: [{ accountId: 'e', status: 'running' }] }];
    const browser = makeBrowser({ d: IN, e: IN });
    browser.sessions.set('d', { headless: false });
    const watch = createAccountWatch({
      store, browser, platforms, configFile: path.join(store.DATA_DIR, 'cfg3.json'), log: () => {},
    });
    const r = await watch.tick({ force: true });
    assert.equal(r.run.skipped, 2);
    assert.equal(browser.calls.length, 0, '跳过时不能发检测请求');
    assert.equal(browser.opens, 0);
    console.log('PASS: 有头窗口与发布中的账号跳过，不抢窗口不抢 Cookie');
  }

  /* 5) 复用虚拟屏幕上的有头后台会话 */
  {
    const store = makeStore([acc('f')]);
    const browser = makeBrowser({ f: IN });
    browser.sessions.set('f', { headless: false, background: true });
    const watch = createAccountWatch({
      store, browser, platforms, configFile: path.join(store.DATA_DIR, 'cfg4.json'), log: () => {},
    });
    await watch.tick({ force: true });
    assert.equal(browser.opens, 0, '已有虚拟屏幕会话应复用');
    assert.equal(browser.closes, 0, '复用的会话不能替用户关掉');
    assert.equal(store.getAccount('f').loginState, 'logged_in');
    console.log('PASS: 复用虚拟屏幕上的有头后台会话');
  }

  /* 6) 浏览器启动失败：不动登录态，只记失败 */
  {
    const store = makeStore([{ ...acc('g'), loginState: 'logged_in' }]);
    const browser = makeBrowser({ g: IN });
    browser.open = async () => { throw new Error('profile 被占用'); };
    const watch = createAccountWatch({
      store, browser, platforms, configFile: path.join(store.DATA_DIR, 'cfg5.json'), log: () => {},
    });
    const r = await watch.tick({ force: true });
    assert.equal(r.run.failed, 1);
    const a = store.getAccount('g');
    assert.equal(a.loginState, 'logged_in', '打不开浏览器 ≠ 平台说没登录');
    assert.equal(a.watchState, 'failed');
    console.log('PASS: 浏览器启动失败不改登录态');
  }

  /* 7) 配置：间隔夹紧、平台校验、开关 */
  {
    const store = makeStore([acc('h')]);
    const watch = createAccountWatch({
      store, browser: makeBrowser({}), platforms,
      configFile: path.join(store.DATA_DIR, 'cfg6.json'), log: () => {},
    });
    assert.equal(watch.readConfig().intervalMs, DEFAULT_CONFIG.intervalMs);
    const c1 = watch.writeConfig({ intervalMs: 5 }); // 太小 → 夹到下限
    assert.equal(c1.intervalMs, 60 * 1000);
    const c2 = watch.writeConfig({ intervalMs: 999999999 });
    assert.equal(c2.intervalMs, 24 * 60 * 60 * 1000);
    assert.throws(() => watch.writeConfig({ platforms: ['not-a-platform'] }), /至少要选一个平台/);
    const c3 = watch.writeConfig({ enabled: false });
    assert.equal(c3.enabled, false);
    assert.equal(watch.start({ immediate: true }), false, '已关闭时不应启动定时器');
    console.log('PASS: 间隔夹紧、非法平台拒绝、关闭后不启动定时器');
  }

  /* 8) status() 输出掉线清单与巡检结论 */
  {
    const { store, watch } = setup(
      [{ ...acc('i'), loginState: 'logged_in' }, { ...acc('j'), loginState: 'logged_in' }],
      { i: IN, j: OUT },
    );
    await watch.tick({ force: true });
    const s = watch.status();
    assert.equal(s.accounts.length, 2);
    assert.equal(s.lostCount, 1);
    assert.deepEqual(s.alerts.map((a) => a.accountId), ['j']);
    assert.ok(s.lastRun && s.lastRun.total === 2);
    assert.ok(s.nextRunAt, '开启状态下应给出下次巡检时间');
    console.log('PASS: status() 正确暴露掉线账号与下次巡检时间');
  }

  /* 9) 已按 24 小时规则判失效的账号：平台接口说在线也不许翻转（粘性） */
  {
    const expiredAt = new Date(Date.now() - 3600000).toISOString();
    const { store, watch } = setup(
      [{
        ...acc('k'),
        loginState: 'logged_out',
        loginRefreshAt: new Date(Date.now() - 25 * 3600000).toISOString(),
        loginExpiredAt: expiredAt,
        loginTtl: 'expired',
      }],
      { k: IN },
    );
    const r = await watch.tick({ force: true });
    assert.equal(r.run.expired, 1);
    const a = store.getAccount('k');
    assert.equal(a.loginState, 'logged_out', '粘性标记未解除前不许被接口翻回在线');
    assert.equal(a.watchState, 'expired');
    assert.ok(a.loginExpiredAt, '粘性标记必须保留');
    assert.equal(store.logs.length, 0, '翻转被拦下时不该写恢复日志');
    console.log('PASS: 已判 24h 失效的账号不会被巡检翻回在线');
  }

  console.log('\n全部通过：登录态巡检（authoritative 复核 / 告警去重 / uncertain 保护 / 跳过策略 / 24h 粘性 / 配置校验）');
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e && e.message);
  process.exit(1);
});
