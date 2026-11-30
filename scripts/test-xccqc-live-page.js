'use strict';
/**
 * 星车场「直播管理」页面通道的纯逻辑回归
 *
 * 只测不需要真实后台的事：
 *   1. create-page 的字段校验分支（缺封面 / 空标题 / 标题超 25 字 / 介绍超 500 字 /
 *      时间格式 / 结束早于开始 / im 非法 / cate=2 缺拉流地址 / 观看人数负数或小数）——
 *      这些必须在开浏览器之前就按 400 拦掉，否则会变成一条读不懂的 502「后台页面操作失败」；
 *   2. 幂等锁：同标题 + 同开播时间 10 分钟内**重复提交**立刻拒绝（含 409 翻译）；
 *      不同标题/不同开播时间放行；失败释放 key 让用户能重试；force 可跳过；
 *      dryRun **不占坑**（它什么都没创建）；提交结果未确认（confirmed:false）也释放 key；
 *   3. 并发上限：同时最多 4 个流程在跑，超出的**排队等**（不是拒绝）。
 *      星车场是自建服务器没有风控顾虑，用户要求能连建多条，所以这里不允许再退化成串行/单飞门。
 *
 * 不启动浏览器、不打任何星车场接口：lib/browser、lib/store、lib/xccqc 全部用 require.cache 换掉。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.AH_TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ah-xccqc-live-'));
fs.mkdirSync(DATA_DIR, { recursive: true });

/**
 * 在 require 业务模块之前把这些依赖塞进 require.cache：
 * lib/xccqc-live-page 顶层就要 lib/browser，真加载会把 playwright 内核拖进来。
 */
function stub(relPath, exports) {
  const file = require.resolve(path.join(ROOT, relPath));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
  return exports;
}

stub('lib/xccqc.js', {
  hasCredential: () => true,
  readCred: () => ({ email: 'stub@example.com', password: 'stub' }),
});
stub('lib/store.js', {
  listAccounts: () => [{ id: 'acc-xccqc', platform: 'xccqc', deleted: false }],
});
const browserStub = stub('lib/browser.js', {});
// 开不出页面就立刻抛错：这里测的是幂等锁与槽位，不需要真窗口（下面的用例会按需换掉它）
browserStub.open = async () => ({ page: null });

const livePage = require('../lib/xccqc-live-page');
const { installXccqcLiveRoutes } = require('../lib/xccqc-live-routes');

/* ---------------- 极简 app / req / res ---------------- */

/** 与 server.js 的 wrap 行为对齐：未捕获异常走 500（本用例里出现即失败） */
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
});

const ROUTES = [];
const app = {
  get: (p, ...handlers) => ROUTES.push({ method: 'GET', path: p, handler: handlers[handlers.length - 1] }),
  post: (p, ...handlers) => ROUTES.push({ method: 'POST', path: p, handler: handlers[handlers.length - 1] }),
  patch: (p, ...handlers) => ROUTES.push({ method: 'PATCH', path: p, handler: handlers[handlers.length - 1] }),
  delete: (p, ...handlers) => ROUTES.push({ method: 'DELETE', path: p, handler: handlers[handlers.length - 1] }),
};
installXccqcLiveRoutes(app, wrap);

function route(method, p) {
  const hit = ROUTES.find((r) => r.method === method && r.path === p);
  if (!hit) throw new Error('没装出路由：' + method + ' ' + p);
  return hit.handler;
}

function makeRes() {
  const res = { statusCode: 200, body: null, headersSent: false };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

/** 调用 create-page；file 传 undefined 就是"没带封面"；query 用来测 ?dryRun=1 那条路径 */
async function callCreate(body, file, query) {
  const res = makeRes();
  await route('POST', '/api/xccqc/live/create-page')({ body, file, query: query || {} }, res);
  return res;
}

/* ---------------- 夹具 ---------------- */

const COVER_DIR = DATA_DIR;
let coverSeq = 0;
/**
 * 每次调用都给一个**新的**临时文件：路由的 finally 会 unlink(req.file.path)，
 * 复用同一个路径会让第二次调用拿到"文件不存在"的假结论。
 */
function makeCover() {
  coverSeq += 1;
  const p = path.join(COVER_DIR, 'cover-' + coverSeq + '.png');
  // PNG magic bytes + 凑数内容：格式校验只需要文件头，本用例的其余校验在它之前/之后都不依赖内容
  fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  return { path: p, originalname: 'cover.png', size: 20 };
}

const BASE_TIME = { start_time: '2026-12-01 10:00', end_time: '2026-12-01 12:00' };
const goodBody = (patch) => Object.assign({
  title: '测试直播',
  description: '介绍',
  start_time: BASE_TIME.start_time,
  end_time: BASE_TIME.end_time,
  screen_type: '1',
  cate: '1',
  is_need_record: '1',
  view_num_sys: '0',
  recom_num: '0',
  live_platform: '1',
  im: '2',
}, patch || {});

/** 校验分支：断言 400 + 文案命中，且**没有**真的开浏览器（createLiveByPage 未被调用） */
async function expect400(body, fileObj, re, label) {
  let called = false;
  const real = livePage.createLiveByPage;
  livePage.createLiveByPage = () => { called = true; return Promise.resolve({ ok: true, message: 'x' }); };
  try {
    const res = await callCreate(body, fileObj);
    assert.equal(res.statusCode, 400, label + ' 应该是 400，实际 ' + res.statusCode + ' ' + JSON.stringify(res.body));
    assert.match(String(res.body && res.body.error), re, label + ' 的文案不对：' + (res.body && res.body.error));
    assert.equal(called, false, label + ' 不该走到页面流程');
  } finally {
    livePage.createLiveByPage = real;
  }
}

/**
 * 造一张"能走完页面流程"的假页：locator 全是可链式桩，
 * 单选组用 filter({hasText: /^\s*文案\s*$/}) 记住"已选中"，弹窗永远 reported 为已关闭。
 *
 * failOn：选择器里含这个子串的那条链模拟"Vue 受控输入不认写入"（fill 不生效、回读为空），
 * 用来验证回读失败时的报错文案（例如拉流地址必须脱敏）。传空串则处处正常。
 */
function makeFlowPage(failOn) {
  const radioState = { last: '' };
  const makeLocator = (chain) => {
    // 选择器串一路拼下来：formItem 的 CSS 里带 label 文案，据此判断是哪一栏
    const self = {
      _val: '',
      _radio: false,   // 只有走过 filter({hasText}) 的那条链才算"单选组"
      _fail: Boolean(failOn) && String(chain || '').includes(failOn),
      first() { return self; },
      last() { return self; },
      async count() { return 1; },
      async click() {},
      async fill(v) { if (!self._fail) self._val = String(v); },
      async type(v) { if (!self._fail) self._val = String(v); },
      async press() {},
      async inputValue() { return self._val; },
      // 只有单选组那条链（label.el-radio…）才回"当前选中项"，其它 locator 回空串
      async innerText() {
        const isRadio = self._radio || /label\.el-radio/.test(String(chain || ''));
        return isRadio ? radioState.last : '';
      },
      async allInnerTexts() { return []; },
      // 弹窗已关闭 = 提交后既没成功提示也没报错 → submitAndWait 必须回 confirmed:false
      async isVisible() { return false; },
      async waitFor() {},
      async setInputFiles() {},
      async evaluate() { return 1; },   // coverThumbCount：上传区已出现封面
      filter(opts) {
        self._radio = true;
        const re = (opts || {}).hasText;
        const m = /^\^\\s\*(.+?)\\s\*\$$/.exec(String((re && re.source) || ''));
        if (m) radioState.last = m[1];
        return self;
      },
      locator(sel) { return makeLocator(String(chain || '') + ' ' + String(sel || '')); },
      page() { return fakePage; },   // 与 Playwright 一致：page() 是同步的
    };
    return self;
  };
  const fakePage = {
    on() {}, off() {},
    url: () => 'https://admin.xccqc.net/#/liveManage/liveList',
    waitForLoadState: async () => {},
    waitForTimeout: async () => { await new Promise((r) => setTimeout(r, 0)); },
    goto: async () => {},
    reload: async () => {},
    screenshot: async () => {},
    closed: 0,
    async close() { fakePage.closed += 1; },
    locator: (sel) => makeLocator(String(sel || '')),
  };
  return fakePage;
}

(async () => {
  /* 1) 缺封面 */
  await expect400(goodBody(), undefined, /请选择封面图/, '缺封面');

  /* 2) 空标题 / 纯空格标题 */
  await expect400(goodBody({ title: '' }), makeCover(), /请填写直播标题/, '空标题');
  await expect400(goodBody({ title: '   ' }), makeCover(), /请填写直播标题/, '纯空格标题');

  /* 3) 标题超 25 字（后台是 25 个汉字上限）；25 字必须放行 */
  await expect400(goodBody({ title: '标'.repeat(26) }), makeCover(), /不能超过 25 个字/, '标题 26 字');
  {
    const real = livePage.createLiveByPage;
    livePage.createLiveByPage = async () => ({ ok: true, message: 'ok' });
    try {
      const res = await callCreate(goodBody({ title: '标'.repeat(25) }), makeCover());
      assert.equal(res.statusCode, 200, '25 字标题必须放行，实际 ' + res.statusCode + ' ' + JSON.stringify(res.body));
    } finally {
      livePage.createLiveByPage = real;
    }
  }

  /* 4) 直播介绍超 500 字（后台 textarea maxlength=500） */
  await expect400(goodBody({ description: '字'.repeat(501) }), makeCover(), /直播介绍不能超过 500 个字/, '介绍 501 字');

  /* 5) 时间格式 */
  await expect400(goodBody({ start_time: '2026-12-01T10:00' }), makeCover(), /开播时间格式应为 YYYY-MM-DD HH:mm/, '开播时间带 T');
  await expect400(goodBody({ end_time: '2026/12/01 12:00' }), makeCover(), /结束时间格式应为/, '结束时间用斜杠');
  await expect400(goodBody({ end_time: '' }), makeCover(), /缺少必填项：结束时间/, '结束时间为空');

  /* 6) 结束早于 / 等于开播 */
  await expect400(goodBody({ end_time: '2026-12-01 09:00' }), makeCover(), /结束时间必须晚于开播时间/, '结束早于开播');
  await expect400(goodBody({ end_time: BASE_TIME.start_time }), makeCover(), /结束时间必须晚于开播时间/, '结束等于开播');

  /* 7) im 非法（只认 1 启用 / 2 禁用） */
  await expect400(goodBody({ im: '3' }), makeCover(), /「启用IM」取值只能是 1 \/ 2/, 'im=3');
  await expect400(goodBody({ im: '0' }), makeCover(), /「启用IM」取值只能是/, 'im=0');

  /* 8) cate=2 缺拉流地址 */
  await expect400(goodBody({ cate: '2' }), makeCover(), /请填写拉流地址/, '拉流缺地址');
  await expect400(goodBody({ cate: '2', push_url: '   ' }), makeCover(), /请填写拉流地址/, '拉流地址纯空格');

  /* 9) 观看人数：负数 / 小数（前端 min="0" 只是 UI，-5 会原样提交） */
  await expect400(goodBody({ view_num_sys: '-5' }), makeCover(), /观看人数只能是不小于 0 的整数/, '观看人数 -5');
  await expect400(goodBody({ view_num_sys: '1.5' }), makeCover(), /观看人数只能是不小于 0 的整数/, '观看人数 1.5');
  await expect400(goodBody({ view_num_sys: 'abc' }), makeCover(), /观看人数只能是不小于 0 的整数/, '观看人数非数字');

  console.log('PASS: create-page 的字段校验分支全部按 400 拦掉，且不触发页面流程');

  /* 10) 幂等锁：同标题 + 同开播时间只能建一次，失败释放，force 可跳过 */
  {
    // 用"永不自行 resolve 的 open"把流程卡在开窗这一步，这样 key 会一直处于已占用状态
    const gate = [];
    browserStub.open = () => new Promise((res) => gate.push(res));
    const flush = async (n) => {
      for (let i = 0; i < 20 && gate.length < n; i++) await new Promise((r) => setTimeout(r, 5));
    };

    const key = { title: '幂等直播A', start_time: '2026-12-02 10:00' };
    const p1 = livePage.createLiveByPage(key, makeCover().path);
    await flush(1);

    assert.throws(
      () => livePage.createLiveByPage({ title: '幂等直播A', start_time: '2026-12-02 10:00' }, makeCover().path),
      /这场直播刚创建过/,
      '同标题同开播时间的第二次提交必须立刻拒绝',
    );
    const busy = (() => {
      try { livePage.createLiveByPage({ title: '幂等直播A', start_time: '2026-12-02 10:00' }, makeCover().path); } catch (e) { return e; }
      return null;
    })();
    assert.equal(busy && busy.code, 'XCCQC_BUSY', '幂等拒绝必须带 code=XCCQC_BUSY 供路由翻 409');
    assert.match(busy.message, /10 分钟内不重复提交/, '文案必须说清是"这一场重复了"，不能让用户以为是排队限制');

    // 换开播时间 = 另一场直播，必须放行（这正是"连建多条"的核心）
    const p2 = livePage.createLiveByPage({ title: '幂等直播A', start_time: '2026-12-02 11:00' }, makeCover().path);
    // 换标题同理
    const p3 = livePage.createLiveByPage({ title: '幂等直播B', start_time: '2026-12-02 10:00' }, makeCover().path);
    // force 跳过幂等检查（用户明确要同标题同时间再建一场）
    const p4 = livePage.createLiveByPage({ title: '幂等直播A', start_time: '2026-12-02 10:00' }, makeCover().path, { force: true });

    await flush(4);
    assert.equal(gate.length, 4, '不同标题/不同开播时间 + force 都应该真的各起一条流程，实际只有 ' + gate.length + ' 条');

    // 全部放行成"开不出页面"：4 条流程都以失败结束
    gate.splice(0).forEach((res) => res({ page: null }));
    for (const p of [p1, p2, p3, p4]) {
      await assert.rejects(p, /浏览器没有返回可用页面/);
    }

    // 失败必须释放 key：否则用户改完封面想用同样的标题重试会被自己刚才的失败卡住
    const retryGate = [];
    browserStub.open = () => new Promise((res) => retryGate.push(res));
    const retry = livePage.createLiveByPage({ title: '幂等直播A', start_time: '2026-12-02 10:00' }, makeCover().path);
    for (let i = 0; i < 20 && retryGate.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(retryGate.length, 1, '失败后同样的标题/开播时间必须能重试，不能被幂等锁永久卡死');
    retryGate.splice(0).forEach((res) => res({ page: null }));
    await assert.rejects(retry, /浏览器没有返回可用页面/);

    console.log('PASS: 幂等锁按「标题+开播时间」拦重复提交，换标题/换时间/force 放行，失败释放');
  }

  /* 11) 并发上限：最多 4 条同时跑，超出的排队等（不是拒绝） */
  {
    const counters = { now: 0, max: 0 };
    const fakePage = () => ({
      on() {}, off() {},
      url: () => 'https://admin.xccqc.net/#/liveManage/liveList',
      waitForLoadState: async () => {},
      // 每个流程在这里真的等一会儿，否则流程快到根本不重叠，测不出并发
      waitForTimeout: async () => { await new Promise((r) => setTimeout(r, 20)); },
      goto: async () => {},
      reload: async () => {},
      bringToFront: async () => {},
      screenshot: async () => {},
      // 「添加」按钮永远等不到 → ensureLiveList 抛错，流程迅速结束，正好用来观察并发窗口
      locator: () => ({ first() { return this; }, waitFor: async () => { await new Promise((r) => setTimeout(r, 20)); throw new Error('no entry'); } }),
      close: async () => { counters.now -= 1; },
    });
    browserStub.open = async () => {
      counters.now += 1;
      counters.max = Math.max(counters.max, counters.now);
      return { page: fakePage() };
    };

    // 8 条互不相同的直播：如果还有串行队列/单飞门，max 会停在 1；没有上限则是 8
    const tasks = [];
    for (let i = 0; i < 8; i++) {
      tasks.push(livePage.createLiveByPage({ title: '并发直播' + i, start_time: '2026-12-03 10:00' }, makeCover().path));
    }
    for (const t of tasks) await assert.rejects(t, /没有渲染出「添加」按钮/);
    assert.equal(counters.max, 4, '同时最多 4 条创建流程，实际峰值 ' + counters.max);
    assert.equal(counters.now, 0, '所有流程结束后并发槽必须全部归还，实际还占着 ' + counters.now);
    console.log('PASS: 并发上限 4 条（峰值 ' + counters.max + '），8 条不同直播都能跑完且槽全部归还');
  }

  /* 12) BUSY → 409（路由翻译），不是 502 */
  {
    const real = livePage.createLiveByPage;
    livePage.createLiveByPage = () => {
      const e = new Error('这场直播刚创建过（同标题同开播时间），10 分钟内不重复提交；确实要再建一场请点「仍要再建一场」，或者改标题/开播时间');
      e.code = 'XCCQC_BUSY';
      throw e;
    };
    try {
      const res = await callCreate(goodBody(), makeCover());
      assert.equal(res.statusCode, 409, '撞幂等锁必须是 409，实际 ' + res.statusCode);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'XCCQC_BUSY');
      assert.match(res.body.error, /这场直播刚创建过/);
    } finally {
      livePage.createLiveByPage = real;
    }
    console.log('PASS: 撞幂等锁回 409 XCCQC_BUSY（同步抛也能被路由捕获），而不是笼统的 502');
  }

  /* 13) 合法请求：字段透传到页面流程（description 已 trim），成功才 200，且回传 hid */
  {
    const real = livePage.createLiveByPage;
    let got = null;
    livePage.createLiveByPage = async (fields) => { got = fields; return { ok: true, message: '已在页面创建', hid: 'abc123' }; };
    try {
      const res = await callCreate(goodBody({ description: '  带空格的介绍  ', view_num_sys: '0' }), makeCover());
      assert.equal(res.statusCode, 200, '合法请求应 200，实际 ' + res.statusCode + ' ' + JSON.stringify(res.body));
      // hid 必须原样透传：前端靠它把列表定到刚建的那一条（列表按 start_time 升序，新建的在最后一页）
      assert.deepEqual(res.body, { ok: true, message: '已在页面创建', hid: 'abc123' });
      assert.equal(got.description, '带空格的介绍', '介绍要 trim 后再交给页面流程');
      assert.equal(got.im, '2');
      assert.equal(got.start_time, BASE_TIME.start_time);

      // 抓不到 hid 时回空串，不能因此报错
      livePage.createLiveByPage = async () => ({ ok: true, message: '已在页面创建' });
      const res2 = await callCreate(goodBody(), makeCover());
      assert.equal(res2.statusCode, 200);
      assert.deepEqual(res2.body, { ok: true, message: '已在页面创建', hid: '' });
    } finally {
      livePage.createLiveByPage = real;
    }
    console.log('PASS: 合法请求透传字段、成功回 200 并带上 hid（抓不到时为空串）');
  }

  /* 14) dryRun 走 HTTP：body 字段 / query 都认，且不产生数据 */
  {
    const real = livePage.createLiveByPage;
    const seen = [];
    livePage.createLiveByPage = async (fields, file, options) => {
      seen.push(options || {});
      return { ok: true, message: 'dryRun：表单已填好但未提交', dryRun: true };
    };
    try {
      // multipart 字段
      let res = await callCreate(goodBody({ dryRun: '1' }), makeCover());
      assert.equal(res.statusCode, 200, 'dryRun 应 200，实际 ' + res.statusCode + ' ' + JSON.stringify(res.body));
      assert.equal(res.body.dryRun, true, 'dryRun 必须在返回体里明确标出来');
      assert.equal(seen[0].dryRun, true, 'body 里的 dryRun 要传给 createLiveByPage');

      // query 形式（带文件时用 query 更省事）
      res = await callCreate(goodBody(), makeCover(), { dryRun: '1' });
      assert.equal(res.body.dryRun, true);
      assert.equal(seen[1].dryRun, true, 'query 里的 dryRun 也要认');

      // 不带 dryRun 时不能被误判成 dryRun（否则"创建"永远不会真提交）
      res = await callCreate(goodBody(), makeCover());
      assert.equal(res.body.dryRun, undefined);
      assert.equal(seen[2].dryRun, false, '没有 dryRun 时必须是 false');
    } finally {
      livePage.createLiveByPage = real;
    }
    console.log('PASS: dryRun 支持 body/query 两种传法，且默认关闭');
  }

  /* 15) im 枚举文案映射（1=启用 2=禁用，页面上必须点中对应那个单选） */
  {
    assert.deepEqual(Object.keys(livePage.IM_TEXT).sort(), ['1', '2']);
    assert.equal(livePage.IM_TEXT[1], '启用');
    assert.equal(livePage.IM_TEXT[2], '禁用');
    assert.equal(livePage.BUSY_CODE, 'XCCQC_BUSY');
    assert.equal(livePage.LIVE_URL, 'https://admin.xccqc.net/#/liveManage/liveList');
    console.log('PASS: im 枚举映射 1=启用 / 2=禁用');
  }

  /* 16) open-page 必须如实回报登录态（停在登录页时不能报"已打开列表"） */
  {
    const real = livePage.openLivePage;
    try {
      livePage.openLivePage = async () => ({ ok: true, url: 'https://admin.xccqc.net/#/login', loggedIn: false });
      let res = makeRes();
      await route('POST', '/api/xccqc/live/open-page')({}, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.loggedIn, false, '停在登录页必须回 loggedIn=false');

      livePage.openLivePage = async () => ({ ok: true, url: 'https://admin.xccqc.net/#/liveManage/liveList', loggedIn: true });
      res = makeRes();
      await route('POST', '/api/xccqc/live/open-page')({}, res);
      assert.equal(res.body.loggedIn, true);
    } finally {
      livePage.openLivePage = real;
    }
    console.log('PASS: open-page 如实回报 loggedIn');
  }

  /* 17) dryRun 不占幂等锁：它什么都没创建，不能把用户真建的那一场挡 10 分钟 */
  {
    const gate = [];
    browserStub.open = () => new Promise((res) => gate.push(res));
    const flush = async (n) => {
      for (let i = 0; i < 40 && gate.length < n; i++) await new Promise((r) => setTimeout(r, 5));
    };
    const same = { title: 'dryRun直播', start_time: '2026-12-04 10:00' };

    // 第一次 dryRun 卡在开窗这一步（key 若被占，下面那次同步调用会立刻 409）
    const dry1 = livePage.createLiveByPage(same, makeCover().path, { dryRun: true });
    await flush(1);
    // 同一场再 dryRun、以及**真建**都不许被拒 —— 这是本次修复的核心：dryRun 成功不占坑
    const dry2 = livePage.createLiveByPage(same, makeCover().path, { dryRun: true });
    const real1 = livePage.createLiveByPage(same, makeCover().path);
    await flush(3);
    assert.equal(gate.length, 3, 'dryRun 之后的 dryRun / 真建都必须真的跑起来，实际只有 ' + gate.length + ' 条');

    // 真建那次自己占的锁必须还在：同一场再来一次仍然 409
    assert.throws(
      () => livePage.createLiveByPage(same, makeCover().path),
      /这场直播刚创建过/,
      '真建仍然必须占坑（幂等保护不能被 dryRun 的改动削掉）',
    );

    gate.splice(0).forEach((res) => res({ page: null }));
    for (const p of [dry1, dry2, real1]) await assert.rejects(p, /浏览器没有返回可用页面/);
    console.log('PASS: dryRun 不占幂等锁（同场 dryRun 后真建照样放行），真建自己仍然占坑');
  }

  /* 18) 提交结果未确认（confirmed:false）：释放 key + 路由把"未确认"原样透给前端 */
  {
    // 一张"能走完全流程、但提交后弹窗关闭且**没有成功提示**"的假页
    const fakePage = makeFlowPage('');
    browserStub.open = async () => ({ page: fakePage });

    const key = { title: '未确认直播', start_time: '2026-12-05 10:00' };
    const r = await livePage.createLiveByPage(key, makeCover().path);
    assert.equal(r.confirmed, false, '没等到成功提示就必须如实回 confirmed:false');
    assert.match(r.message, /提交结果未确认/, '文案要说明"结果未确认"：' + r.message);
    assert.match(r.message, /请到列表核对；确实没建成可以再试/, '文案要给出可执行的下一步：' + r.message);

    // 未确认 = 没占坑：同一场必须能马上重试
    const r2 = await livePage.createLiveByPage(key, makeCover().path);
    assert.equal(r2.confirmed, false, '第二次同样未确认（说明第一次没有把 key 留成既成事实）');

    // 路由层：confirmed:false 要原样透传（200 + confirmed:false），不能被当成"建成了"
    const real = livePage.createLiveByPage;
    livePage.createLiveByPage = async () => ({
      ok: true, confirmed: false, hid: '',
      message: '提交结果未确认：弹窗已关闭但没等到成功提示，请到列表核对；确实没建成可以再试',
    });
    try {
      const res = await callCreate(goodBody({ title: '未确认直通' }), makeCover());
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.confirmed, false, '路由必须把 confirmed:false 透给前端');
      assert.match(res.body.message, /提交结果未确认/);
    } finally {
      livePage.createLiveByPage = real;
    }

    // 已确认成功时不能多带 confirmed 字段（前端按 "没有 false" 判成功）
    livePage.createLiveByPage = async () => ({ ok: true, confirmed: true, message: '创建成功' });
    try {
      const res = await callCreate(goodBody(), makeCover());
      assert.deepEqual(res.body, { ok: true, message: '创建成功', hid: '' }, '成功路径的返回体保持原样');
    } finally {
      livePage.createLiveByPage = real;
    }

    console.log('PASS: 提交结果未确认 → 释放幂等锁、文案带"去列表核对/可以再试"，路由原样透传 confirmed:false');
  }

  /* 19) force 接进路由：body 与 query 都认，默认关闭（否则前端「仍要再建一场」点了没用） */
  {
    const real = livePage.createLiveByPage;
    const seen = [];
    livePage.createLiveByPage = async (fields, file, options) => {
      seen.push(options || {});
      return { ok: true, message: '已在页面创建', hid: 'h1' };
    };
    try {
      let res = await callCreate(goodBody({ force: '1' }), makeCover());
      assert.equal(res.statusCode, 200);
      assert.equal(seen[0].force, true, 'body 里的 force=1 要传给 createLiveByPage');

      res = await callCreate(goodBody(), makeCover(), { force: '1' });
      assert.equal(seen[1].force, true, 'query 里的 force=1 也要认');

      res = await callCreate(goodBody(), makeCover());
      assert.equal(seen[2].force, false, '没有 force 时必须是 false（不能默认跳过幂等锁）');
    } finally {
      livePage.createLiveByPage = real;
    }
    console.log('PASS: force 支持 body/query 两种传法，且默认关闭');
  }

  /* 20) 拉流地址回读失败时的错误文案必须脱敏（推流地址是第三方密钥，会进 502 响应和日志） */
  {
    browserStub.open = async () => ({ page: makeFlowPage('拉流地址') });
    const secret = 'rtmp://live-push.example.com/app/SECRETKEY0123456789?sign=abcdef';
    const key = { title: '脱敏直播', start_time: '2026-12-06 10:00' };
    const err = await livePage.createLiveByPage(
      Object.assign({}, key, { cate: 2, push_url: secret }), makeCover().path,
    ).then(() => null, (e) => e);
    assert.ok(err, '拉流地址回读不上必须报错，不能静默通过');
    assert.match(err.message, /拉流地址/, '文案要指明是哪一栏：' + err.message);
    assert.equal(err.message.includes(secret), false, '完整密钥绝不能出现在错误文案里：' + err.message);
    assert.equal(err.message.includes('SECRETKEY0123456789'), false, '密钥中段不能出现：' + err.message);
    // 前后各留 6 字符：够判断"是不是写串了"，不够反推出密钥
    assert.match(err.message, /rtmp:\/\*\*\*/, '文案要保留前 6 字符便于比对：' + err.message);
    assert.match(err.message, /abcdef/, '文案要保留后 6 字符便于比对：' + err.message);
    console.log('PASS: 拉流地址回读失败的错误文案已脱敏（只留前后各 6 字符，不回显完整密钥）');
  }

  /* 21) pinHost 失败要保住页面（表单 + 封面都已就绪，只差压一次主播），其它失败照旧关页 */
  {
    // 主播栏"写不进去" → pinHost 抛错并打 keepPage
    const page = makeFlowPage('主播');
    browserStub.open = async () => ({ page });
    const err = await livePage.createLiveByPage(
      { title: '主播失败直播', start_time: '2026-12-07 10:00' }, makeCover().path,
    ).then(() => null, (e) => e);
    assert.ok(err, '主播压不上必须报错，不能把错主播提交上去');
    assert.match(err.message, /窗口已保留/, '文案要告诉用户窗口还在，可以进去改：' + err.message);
    assert.match(err.message, /d3568c3a/, '文案要直接给出该填的 hid 前缀：' + err.message);
    assert.equal(page.closed, 0, 'pinHost 失败不能关页面，实际被关了 ' + page.closed + ' 次');

    // 对照组：标题栏（input[placeholder*="25个汉字"]）写不进去 —— 与主播无关的早期失败仍然关页
    const page2 = makeFlowPage('25个汉字');
    browserStub.open = async () => ({ page: page2 });
    const err2 = await livePage.createLiveByPage(
      { title: '标题失败直播', start_time: '2026-12-07 11:00' }, makeCover().path,
    ).then(() => null, (e) => e);
    assert.ok(err2);
    assert.equal(/窗口已保留/.test(err2.message), false, '普通失败不该说"窗口已保留"：' + err2.message);
    assert.equal(page2.closed, 1, '普通失败仍然要关页（否则每失败一次就漏一张窗口）');
    console.log('PASS: pinHost 失败保留窗口（文案带 hid 前缀），其它失败照旧关页');
  }

  /* 22) dryRun 的 hostNow 用统一的 formItem('主播') 取（不是子串匹配的 .el-form-item:has-text） */
  {
    const page = makeFlowPage('');
    browserStub.open = async () => ({ page });
    const r = await livePage.createLiveByPage(
      { title: 'dryRun主播取值', start_time: '2026-12-08 10:00' }, makeCover().path, { dryRun: true },
    );
    assert.equal(r.ok, true);
    assert.equal(r.dryRun, true);
    assert.equal(typeof r.hostNow, 'string', 'hostNow 必须回吐成字符串（截图会截断输入框，靠它判断实际值）');
    assert.equal(page.closed, 1, 'dryRun 截图后照旧关页（不留窗口）');
    console.log('PASS: dryRun 用 formItem("主播") 取 hostNow，截图后关页');
  }

  console.log('\n全部通过：create-page 校验分支 / 幂等锁 409（含 dryRun 不占坑、未确认释放）/ 并发上限 4 / force 透传 / dryRun / hid 透传 / open-page 登录态 / im 枚举映射 / 拉流地址脱敏 / pinHost 保留窗口（均未启动浏览器）');
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', (e && e.message) || e);
  process.exit(1);
});
