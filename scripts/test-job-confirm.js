'use strict';
/**
 * 「人工确认已完成」回归测试（纯本地，不启浏览器、不读真实数据，只用内存假 store）
 *
 * 覆盖的正是那个 bug：填好待确认 / 失败的条目，人在保留窗口里把视频传完、把发布点完之后，
 * 条目状态必须有路可走 —— 否则会永远停在「待确认」，成功计数也永远对不上。
 *
 *   1) 服务端 POST /api/jobs/:id/items/:accountId/confirm 的收口规则
 *   2) 任务级状态跟着收敛（不出现"任务失败、账号全成功"）
 *   3) 前端任务表渲染出「确认已完成」按钮 + 只会打到正确的接口
 *
 * 用法： node scripts/test-job-confirm.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; };

/* ---------------- 1) 服务端路由 ---------------- */

function routeFixture() {
  const raw = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = raw.indexOf("app.post('/api/jobs/:id/items/:accountId/confirm'");
  assert.ok(start > 0, 'server.js 里能找到人工确认路由');
  const source = raw.slice(start, raw.indexOf('\n}));', start) + 5);

  let handler = null;
  const state = { job: null, logs: [], jobWrites: [] };
  // 路由已改为调用 lib/job-finalize 的 confirmItem；这里把同一个实现注入假 store，
  // 既测到了真实收口逻辑，又不会碰磁盘上的真实数据
  const fakeDb = {
    getJob: () => state.job,
    updateJobItem(jobId, accountId, patch) {
      const it = state.job.items.find((x) => x.accountId === accountId);
      Object.assign(it, patch);
      return it;
    },
    updateJob(jobId, patch) { Object.assign(state.job, patch); state.jobWrites.push(patch); },
  };
  const store = Object.assign({}, fakeDb, {
    addLog(accountId, action, detail, level) { state.logs.push({ accountId, action, detail, level }); },
  });
  const jobFinalize = require(path.join(ROOT, 'lib/job-finalize'));
  vm.runInNewContext(source, {
    app: { post: (_, fn) => { handler = fn; } },
    wrap: (fn) => fn,
    store,
    console,
    Date,
    confirmItem: (jobId, accId, opts) => jobFinalize.confirmItem(jobId, accId, opts, { store: fakeDb }),
  });
  assert.ok(typeof handler === 'function', '路由应注册成功');

  return {
    state,
    async call(params = {}, body = {}) {
      const res = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(payload) { this.body = payload; return this; },
      };
      await handler({ params, body }, res);
      return res;
    },
  };
}

function makeJob(items) {
  return { id: 'job_t', status: 'finished', finishedAt: '2026-11-04T07:00:00.000Z', error: null, items };
}

async function serverTests() {
  // ① 待确认 → 成功，且不改 platformStatus、补一步「人工确认」
  {
    const f = routeFixture();
    f.state.job = makeJob([
      { accountId: 'a', accountName: '甲', platformName: '抖音', status: 'need_confirm', message: '已上传并填好，待人工确认发布', steps: [{ name: '上传视频', ok: true, detail: '' }] },
    ]);
    const r = await f.call({ id: 'job_t', accountId: 'a' });
    const it = f.state.job.items[0];
    ok(r.code === 200 && r.body.ok === true, '待确认条目可以被人工确认');
    ok(it.status === 'success', '确认后状态变成 success，不再是 need_confirm', it.status);
    ok(it.confirmSource === 'manual' && !!it.confirmedAt, '落盘人工确认来源与时间');
    ok(it.platformStatus === undefined, '没有平台终态证据时不臆造 platformStatus');
    ok(it.steps.length === 2 && it.steps[1].name === '人工确认', '步骤流水里追加「人工确认」', it.steps);
    ok(f.state.logs.some((l) => l.action === 'publish' && l.level === 'success'), '写一条成功日志');
  }

  // ② 显式传入的平台终态才写
  {
    const f = routeFixture();
    f.state.job = makeJob([{ accountId: 'a', status: 'need_confirm', steps: [] }]);
    await f.call({ id: 'job_t', accountId: 'a' }, { platformStatus: 'reviewing' });
    ok(f.state.job.items[0].platformStatus === 'reviewing', '合法 platformStatus 会被记录');
    const g = routeFixture();
    g.state.job = makeJob([{ accountId: 'a', status: 'need_confirm', steps: [] }]);
    await g.call({ id: 'job_t', accountId: 'a' }, { platformStatus: 'whatever' });
    ok(g.state.job.items[0].platformStatus === undefined, '非法 platformStatus 被忽略');
  }

  // ③ 幂等边界：已成功 / 执行中都不许再收口
  for (const status of ['success', 'running', 'pending', 'skipped']) {
    const f = routeFixture();
    f.state.job = makeJob([{ accountId: 'a', status, steps: [] }]);
    const r = await f.call({ id: 'job_t', accountId: 'a' });
    ok(r.code === 409, status + ' 状态应被拒绝（409）', r.code);
    ok(f.state.job.items[0].status === status, status + ' 状态不能被改动');
    ok(f.state.logs.length === 0, status + ' 被拒绝时不写日志');
  }

  // ④ 人工修好的失败条目同样可以收口
  {
    const f = routeFixture();
    f.state.job = makeJob([{ accountId: 'a', status: 'failed', message: '未登录', steps: [] }]);
    const r = await f.call({ id: 'job_t', accountId: 'a' });
    ok(r.code === 200 && f.state.job.items[0].status === 'success', '失败条目人工补完后可收口为成功');
  }

  // ⑤ 任务级收敛：原本失败的任务，全部收口后改回已结束
  {
    const f = routeFixture();
    f.state.job = Object.assign(makeJob([
      { accountId: 'a', status: 'failed', steps: [] },
      { accountId: 'b', status: 'failed', steps: [] },
    ]), { status: 'failed', error: '一个账号异常' });
    await f.call({ id: 'job_t', accountId: 'a' });
    ok(f.state.job.status === 'failed', '还有失败条目时任务状态不动');
    await f.call({ id: 'job_t', accountId: 'b' });
    ok(f.state.job.status === 'finished', '没有悬挂/失败条目后任务收敛为已结束');
    ok(f.state.job.error === null, '收敛时清掉任务级错误');
  }

  // ⑥ 还有待确认条目时，任务不能被判为"已结束"
  {
    const f = routeFixture();
    f.state.job = Object.assign(makeJob([
      { accountId: 'a', status: 'failed', steps: [] },
      { accountId: 'b', status: 'need_confirm', steps: [] },
    ]), { status: 'failed' });
    await f.call({ id: 'job_t', accountId: 'a' });
    ok(f.state.job.status === 'failed', '仍有一条待确认时任务保持原状态');
  }

  // ⑦ 不存在的任务 / 账号
  {
    const f = routeFixture();
    f.state.job = null;
    ok((await f.call({ id: 'nope', accountId: 'a' })).code === 404, '任务不存在 → 404');
    f.state.job = makeJob([{ accountId: 'a', status: 'need_confirm', steps: [] }]);
    ok((await f.call({ id: 'job_t', accountId: 'zzz' })).code === 404, '账号不在任务里 → 404');
  }

  console.log('PASS server: 待确认/失败可收口、成功与执行中被拦、任务级状态收敛');
}

/* ---------------- 2) 前端渲染与请求 ---------------- */

function frontendFixture() {
  const raw = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8').replace(/\r\n/g, '\n');
  const pick = (name) => {
    const asyncAt = raw.indexOf('async function ' + name + '(');
    const plainAt = raw.indexOf('function ' + name + '(');
    // async 函数的 "function" 前面还有 "async "，切下去会丢掉 async → await 变成顶层语句
    const start = asyncAt >= 0 ? asyncAt : plainAt;
    const end = raw.indexOf('\n}\n', start) + 2;
    assert.ok(start >= 0 && end > start, 'app.js 里能找到 ' + name);
    return raw.slice(start, end);
  };
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, { style: {}, classList: { add() {}, remove() {}, toggle() {} }, textContent: '', innerHTML: '' });
    return elements.get(id);
  };
  const calls = [];
  const sandbox = {
    $,
    S: { distJobId: 'job_t', distJob: null },
    esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtNum: String, fmtDate: String,
    DIST_MODES: { fill: '填好待确认' },
    DIST_STATUS: {
      pending: ['待处理', 'pill-gray'], running: ['执行中', 'pill-run'],
      success: ['成功', 'pill-ok'], need_confirm: ['待确认', 'pill-warn'],
      failed: ['失败', 'pill-bad'], skipped: ['已跳过', 'pill-gray'],
    },
    PLATFORM_STATUS: { success: ['已发布', 'pill-ok'] },
    JOB_STATUS: { finished: ['已完成', 'pill-ok'], running: ['进行中', 'pill-run'] },
    distStatusOf: (s) => sandbox.DIST_STATUS[s] || [s || '未知', 'pill-gray'],
    jobStatusOf: (s) => sandbox.JOB_STATUS[s] || [s || '未知', 'pill-gray'],
    platformOf: () => ({ name: '抖音' }), platIcon: () => '', shotUrl: () => '', syncDistGuard() {},
    api: async (url, opts) => { calls.push({ url, opts }); return { ok: true }; },
    toast() {}, confirm: () => true,
    loadDistJob: async (id) => { calls.push({ url: 'loadDistJob:' + id }); },
    loadDistHistory() { calls.push({ url: 'loadDistHistory' }); },
    /* 「目标 / 运行」与「自校验」两列是新增的，各自查一张映射表。
     * 本用例验的是"旧条目（没有 executionStatus）仍保留「确认已完成」按钮"这条兼容路径，
     * 两列桩成固定值即可，不参与断言。 */
    goalStatusOf: () => ['后台上传', 'pill-gray'],
    validationSummaryOf: () => ['—', 'pill-gray'],
    modeToGoal: (m) => ({ preview: 'preview', fill: 'upload', submit: 'submit' }[m] || 'upload'),
    stageLabelOf: () => '',
    encodeURIComponent, JSON, Date, console,
  };
  // autoPendingItems / displayItemMessage 是 renderDistJob 的新依赖（后台核验行、说明列）
  vm.runInNewContext(pick('autoPendingItems') + '\n' + pick('displayItemMessage') + '\n' + pick('renderDistJob') + '\n' + pick('confirmDistItem'), sandbox);
  return { sandbox, calls, elements };
}

async function frontendTests() {
  const { sandbox, calls, elements } = frontendFixture();
  const job = {
    id: 'job_t', status: 'finished', title: '视频任务', mode: 'fill',
    items: [
      { accountId: 'a', accountName: '甲', platform: 'douyin', platformName: '抖音', status: 'need_confirm', message: '已上传并填好，待人工确认发布', steps: [] },
      { accountId: 'b', accountName: '乙', platform: 'douyin', platformName: '抖音', status: 'success', message: '已发布', steps: [] },
    ],
  };
  sandbox.S.distJob = job;
  sandbox.renderDistJob(job, 'history');
  const html = elements.get('#historyJobTable').innerHTML;
  ok(/data-confirm="a"/.test(html), '待确认行渲染出「确认已完成」按钮');
  ok(/确认已完成/.test(html), '按钮文案是「确认已完成」');
  ok(!/data-confirm="b"/.test(html), '已成功的行不出现确认按钮');
  ok(/成功 1/.test(elements.get('#historyJobCounts').innerHTML), '计数按条目状态统计', elements.get('#historyJobCounts').innerHTML);

  await sandbox.confirmDistItem('a');
  const post = calls.find((c) => c.url.indexOf('/confirm') >= 0);
  ok(!!post, '点确认会请求 /confirm 接口');
  ok(post.url === '/api/jobs/job_t/items/a/confirm', '请求打到当前任务的具体账号', post.url);
  ok(post.opts && post.opts.method === 'POST', '用 POST');
  ok(calls.some((c) => c.url === 'loadDistJob:job_t'), '确认后重新拉任务，表格立即刷新');
  ok(calls.some((c) => c.url === 'loadDistHistory'), '确认后刷新任务历史计数');

  // 用户取消确认时不该发请求
  const before = calls.length;
  sandbox.confirm = () => false;
  await sandbox.confirmDistItem('a');
  ok(calls.length === before, '取消确认不产生任何请求');

  console.log('PASS frontend: 待确认行可点、请求地址正确、确认后刷新表格与历史');
}

(async () => {
  await serverTests();
  await frontendTests();
  console.log('\n结果：' + pass + ' 项通过');
})().catch((e) => { console.error(e); process.exitCode = 1; });
