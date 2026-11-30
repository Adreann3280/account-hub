'use strict';
/**
 * 登录界面探针（lib/login-ui.js）回归
 *
 * 只测纯逻辑和编排：用假 page / 假 session 喂 DOM 快照，不启动浏览器、不打平台接口。
 * 真实界面证据（2026-11-16 视频号实测）：
 *   未登录：/platform 约 0.3s 被弹回 /login.html，渲染 .login-content 二维码面板；
 *   已登录：停在 /platform，约 3s 渲染出 #side-bar / .account-info（昵称在 .account-info .name）。
 * 这个测试守的是「判定规则 + 探针页卫生 + checkLogin 接入」这四类容易回退的地方：
 *   1. 分类优先级：登录面板 > 后台骨架 > URL；同时出现时按未登录处理（宁可重扫码，不能假绿）；
 *   2. 探针页：复用同一张、建完把用户页切回前台、判定完退到 about:blank、被关掉能重建；
 *   3. 并发：同一账号并发探测只导航一次；signal 取消立刻返回且不碰平台；
 *   4. checkLogin：界面明确时直接给 source:'ui' 结论；界面探不出来才回落 Cookie + 接口，
 *      并且回落结论里仍带 ui.kind='unknown'（方便日志/前端解释为什么这次没看界面）。
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const loginUi = require('../lib/login-ui');
const browserMod = require('../lib/browser');
const platforms = require('../lib/platforms');
const { getPlatform } = platforms;

/* ---------------- 夹具：假页面 / 假会话 ---------------- */

const snap = (patch = {}) => Object.assign({
  url: 'https://channels.weixin.qq.com/platform',
  path: '/platform',
  title: '视频号助手',
  readyState: 'complete',
  loginPanel: false,
  consoleShell: false,
  qrTip: '',
  accountName: '',
  vid: '',
  bodyLen: 0,
}, patch);

const LOGIN_SNAP = snap({ url: 'https://channels.weixin.qq.com/login.html', path: '/login.html', loginPanel: true, qrTip: '登录视频号助手', bodyLen: 985 });
const CONSOLE_SNAP = snap({ consoleShell: true, accountName: '三电砖家', vid: 'sphPNZOLLDZaFEL', bodyLen: 241 });
const BLANK_SNAP = snap({ url: 'about:blank', path: 'blank', title: '', bodyLen: 0 });

/** 假 page：按顺序吐出快照；记录 goto / bringToFront / evaluate 次数。 */
function makePage({ snapshots = [], url = 'about:blank', closed = false } = {}) {
  const state = {
    gotos: [], snapshotIndex: 0, evaluates: 0, blanked: false, current: url,
    closed, front: 0, listeners: {},
  };
  return {
    accountHubProbe: false,
    state,
    isClosed: () => state.closed,
    url: () => state.current,
    async goto(target) {
      state.gotos.push(target);
      state.current = target;
      if (target === 'about:blank') state.blanked = true;
    },
    async evaluate() {
      state.evaluates++;
      const i = Math.min(state.snapshotIndex, Math.max(0, snapshots.length - 1));
      state.snapshotIndex++;
      return snapshots.length ? snapshots[i] : BLANK_SNAP;
    },
    async bringToFront() { state.front++; },
    once(event, fn) { (state.listeners[event] = state.listeners[event] || []).push(fn); },
    emit(event) { for (const fn of state.listeners[event] || []) fn(); },
    close() { state.closed = true; this.emit('close'); },
  };
}

function makeSession({ snapshots = [], userPage, newPage } = {}) {
  const pages = userPage ? [userPage] : [makePage({ url: 'https://channels.weixin.qq.com/platform' })];
  const created = [];
  const context = {
    pages: () => [...pages, ...created],
    async newPage() {
      if (newPage) return newPage(created);
      const p = makePage({ snapshots });
      created.push(p);
      return p;
    },
  };
  return { context, probePage: null, created, userPage: pages[0] };
}

const CHANNELS_HOME = 'https://channels.weixin.qq.com/platform';
const platformStub = () => ({ homeUrl: CHANNELS_HOME, loginUi: { url: CHANNELS_HOME, loginPath: '/login.html', timeoutMs: 1000 } });

let seq = 0;
const accOf = () => ({ id: 'test-ui-' + (++seq), platform: 'channels' });

/* ---------------- 1) 分类规则 ---------------- */

{
  assert.equal(loginUi.classify({ loginPanel: true, consoleShell: false, path: '/platform' }), 'login', '二维码面板 → login');
  assert.equal(loginUi.classify({ loginPanel: false, consoleShell: true, path: '/platform' }), 'console', '后台骨架 → console');
  assert.equal(loginUi.classify({ loginPanel: false, consoleShell: false, path: '/login.html' }), 'login', 'URL 落到登录页 → login');
  assert.equal(loginUi.classify({ loginPanel: false, consoleShell: false, path: '/platform' }), 'unknown', '两套界面都没出现 → unknown');
  assert.equal(loginUi.classify({ loginPanel: true, consoleShell: true, path: '/platform' }), 'login', '同时出现必须按未登录处理（不许假绿）');
  assert.equal(loginUi.classify({ loginPanel: false, consoleShell: false, path: '/passport/login' }, { loginPath: '/passport/login' }), 'login', '自定义 loginPath 生效');
  assert.equal(loginUi.classify(null), 'unknown');
  console.log('PASS: 分类规则（面板 > 骨架 > URL，登录优先）');
}

/* ---------------- 2) 选择器覆盖 ---------------- */

{
  const def = loginUi.selectorsOf(platformStub());
  assert.ok(def.loginPanel.includes('.login-content'));
  assert.ok(def.consoleShell.includes('#side-bar'));
  assert.ok(def.accountName.includes('.account-info .name'));
  const custom = loginUi.selectorsOf({ loginUi: { selectors: { consoleShell: ['#my-shell'] } } });
  assert.deepEqual(custom.consoleShell, ['#my-shell'], '平台可覆盖选择器');
  assert.ok(custom.loginPanel.includes('.login-content'), '没覆盖的仍然用默认值');
  console.log('PASS: 选择器默认值 / 平台覆盖');
}

/* ---------------- 3) 探针编排：已登录 ---------------- */

(async () => {
  {
    const session = makeSession({ snapshots: [snap(), CONSOLE_SNAP] });
    const acc = accOf();
    const r = await loginUi.probeLoginUi(acc, session, platformStub());
    assert.equal(r.kind, 'console');
    assert.equal(r.accountName, '三电砖家', '昵称要能从 .account-info .name 读出来');
    assert.equal(r.vid, 'sphPNZOLLDZaFEL');
    assert.equal(r.changed, false, '第一次探测没有"上一次"可比');
    assert.equal(r.previousKind, null);
    assert.match(r.reason, /已进入创作者后台/);
    const page = session.created[0];
    assert.equal(session.probePage, page, '探针页要挂在会话上复用');
    assert.equal(page.accountHubProbe, true, '必须打标，选页逻辑才知道要跳过');
    assert.deepEqual(page.state.gotos[0], CHANNELS_HOME, '必须探 homeUrl（/platform），不能探 loginUrl');
    assert.equal(page.state.blanked, true, '判定完要退到 about:blank，别留第二张视频号页面');
    assert.equal(session.userPage.state.front, 1, '新开后必须把用户原页切回前台（别盖住二维码）');
    console.log('PASS: 探针命中后台骨架 → console，探针页复用/打标/退到空白页/前台还原');
  }

  /* ---------------- 4) 探针编排：未登录 ---------------- */

  {
    const session = makeSession({ snapshots: [LOGIN_SNAP] });
    const r = await loginUi.probeLoginUi(accOf(), session, platformStub());
    assert.equal(r.kind, 'login');
    assert.match(r.reason, /二维码登录页/);
    assert.match(r.reason, /重新扫码登录/);
    assert.equal(session.created[0].state.blanked, true, '未登录判定完也要退到空白页（别并排两个二维码）');
    console.log('PASS: 探针命中二维码面板 → login，reason 给出可执行提示');
  }

  /* ---------------- 5) 探针页复用 / 被用户关掉后重建 ---------------- */

  {
    const session = makeSession({ snapshots: [CONSOLE_SNAP] });
    const acc = accOf();
    await loginUi.probeLoginUi(acc, session, platformStub());
    const first = session.probePage;
    await loginUi.probeLoginUi(acc, session, platformStub());
    assert.equal(session.created.length, 1, '第二次探测必须复用同一张探针页');
    assert.equal(session.probePage, first);
    first.close();
    assert.equal(session.probePage, null, '探针页被关掉后要清掉引用');
    await loginUi.probeLoginUi(acc, session, platformStub());
    assert.equal(session.created.length, 2, '被关掉后要能重建');
    console.log('PASS: 探针页复用 / 关闭后重建');
  }

  /* ---------------- 6) 并发去重 + 变化标记 ---------------- */

  {
    const session = makeSession({ snapshots: [snap(), CONSOLE_SNAP] });
    const acc = accOf();
    const [a, b] = await Promise.all([
      loginUi.probeLoginUi(acc, session, platformStub()),
      loginUi.probeLoginUi(acc, session, platformStub()),
    ]);
    assert.equal(a.kind, b.kind);
    assert.equal(session.created.length, 1, '并发探测只能开一张页');
    assert.equal(session.created[0].state.gotos.filter((u) => u !== 'about:blank').length, 1, '并发探测只导航一次');
    const again = await loginUi.probeLoginUi(acc, session, platformStub());
    assert.equal(again.changed, false, '界面没变就不算变化');
    assert.equal(again.previousKind, 'console');
    console.log('PASS: 并发探测共享一次导航；previousKind/changed 记忆正确');
  }

  /* ---------------- 7) 超时 → unknown（不是未登录） ---------------- */

  {
    const session = makeSession({ snapshots: [snap()] });
    const r = await loginUi.probeLoginUi(accOf(), session, platformStub());
    assert.equal(r.kind, 'unknown');
    assert.equal(r.timedOut, true);
    assert.match(r.reason, /未取得明确结果/);
    console.log('PASS: 界面没给信号 → unknown（交给 checkLogin 回落，绝不直接判未登录）');
  }

  /* ---------------- 8) 没有会话 / 被取消 ---------------- */

  {
    const r = await loginUi.probeLoginUi(accOf(), null, platformStub());
    assert.equal(r.kind, 'unknown');
    assert.match(r.reason, /浏览器没有运行/);

    const session = makeSession({ snapshots: [CONSOLE_SNAP] });
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(loginUi.probeLoginUi(accOf(), session, platformStub(), { signal: ctl.signal }), /AbortError|中止/);
    assert.equal(session.created.length, 0, '已取消的调用连探针页都不该开');
    console.log('PASS: 无浏览器 → unknown；signal 已取消 → 立刻中止且不碰平台');
  }

  /* ---------------- 9) checkLogin 接入：界面明确 ---------------- */

  const STRONG = [
    { name: 'sessionid', value: '0123456789abcdef' },
    { name: 'wxuin', value: '1234567890' },
  ];

  function makeAccountSession({ snapshots, newPage, cookies = STRONG }) {
    const session = makeSession({ snapshots, newPage });
    session.context.cookies = async () => cookies;
    session.context.request = {
      post: async () => ({ status: () => 200, headers: () => ({}), text: async () => JSON.stringify({ errCode: 0, data: { userName: '接口昵称' } }) }),
      get: async () => ({ status: () => 200, headers: () => ({}), text: async () => '{}' }),
    };
    return session;
  }

  {
    const id = 'acc-ui-console';
    const session = makeAccountSession({ snapshots: [CONSOLE_SNAP] });
    browserMod.sessions.set(id, session);
    try {
      const r = await browserMod.checkLogin({ id, platform: 'channels' });
      assert.equal(r.state, 'logged_in');
      assert.equal(r.source, 'ui', '界面明确时必须由 UI 给结论，不去打接口');
      assert.equal(r.verify, null, 'UI 结论不需要接口复核');
      assert.equal(r.uncertain, false);
      assert.equal(r.profile && r.profile.name, '三电砖家');
      assert.equal(r.ui.kind, 'console');
      assert.equal(r.authoritative, false);
      assert.ok(r.cookies.includes('sessionid'), 'UI 结论也把 Cookie 证据带上，前端要展示');
      console.log('PASS: checkLogin 命中后台骨架 → logged_in / source:ui / 带昵称');
    } finally {
      browserMod.sessions.delete(id);
    }
  }

  {
    const id = 'acc-ui-login';
    const session = makeAccountSession({ snapshots: [LOGIN_SNAP] });
    browserMod.sessions.set(id, session);
    try {
      const r = await browserMod.checkLogin({ id, platform: 'channels' });
      assert.equal(r.state, 'logged_out', 'Cookie 还在也必须是未登录');
      assert.equal(r.source, 'ui');
      assert.match(r.reason, /二维码登录页/);
      assert.equal(r.uncertain, false);
      console.log('PASS: checkLogin 命中二维码面板 → logged_out（Cookie 残留不再造成假绿）');
    } finally {
      browserMod.sessions.delete(id);
    }
  }

  /* ---------------- 10) checkLogin 接入：界面探不出来 → 回落原逻辑 ---------------- */

  {
    const id = 'acc-ui-fallback';
    // 探针页一创建就"已关闭"：runProbe 立刻结束为 unknown，不等待超时。
    const session = makeAccountSession({ newPage: () => makePage({ closed: true }) });
    browserMod.sessions.set(id, session);
    try {
      const r = await browserMod.checkLogin({ id, platform: 'channels' });
      assert.equal(r.source, 'cookie', '界面 unknown 时保持原来的 Cookie 判定');
      assert.equal(r.state, 'logged_in');
      assert.equal(r.ui.kind, 'unknown', '回落结论里仍要带 ui，方便解释这次为什么没看界面');
      console.log('PASS: 界面 unknown → 回落到 Cookie + 接口，结论里保留 ui.kind');
    } finally {
      browserMod.sessions.delete(id);
    }
  }

  {
    const id = 'acc-ui-error';
    const session = makeAccountSession({ newPage: async () => { throw new Error('boom'); } });
    browserMod.sessions.set(id, session);
    try {
      const r = await browserMod.checkLogin({ id, platform: 'channels' });
      assert.equal(r.state, 'logged_in');
      assert.equal(r.ui.kind, 'unknown');
      assert.match(r.ui.reason, /探测失败/, '探针自身出错要标记出来，不能静默当成"未登录"');
      console.log('PASS: 探针自身抛错 → 记为 unknown 并回落，绝不影响账号结论');
    } finally {
      browserMod.sessions.delete(id);
    }
  }

  /* ---------------- 11) 平台配置：视频号必须声明 loginUi，且指向 /platform ---------------- */

  {
    const channels = getPlatform('channels');
    assert.ok(channels.loginUi, '视频号必须配 loginUi');
    assert.equal(channels.loginUi.url, 'https://channels.weixin.qq.com/platform', '必须探 /platform：已登录账号访问 /login.html 也照样是二维码页');
    assert.equal(channels.loginUi.loginPath, '/login.html');
    assert.ok(channels.loginUi.timeoutMs >= 5000, '骨架约 3s 才出现，超时不能太短');
    assert.equal(channels.verify.required, undefined, 'verify 仍然不能设 required（发布流程会被接口超时误杀）');
    const other = getPlatform('douyin');
    assert.equal(other.loginUi, undefined, '其它平台不该被这次改动影响');
    console.log('PASS: 视频号 loginUi 配置正确，其它平台零影响');
  }

  loginUi.forget('acc-ui-console');
  loginUi.forget('acc-ui-login');
  loginUi.forget('acc-ui-fallback');
  loginUi.forget('acc-ui-error');

  console.log('\n全部通过：登录界面探针（分类 / 探针页卫生 / 并发与取消 / checkLogin 接入 / 回落 / 平台配置）');
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
