'use strict';
// 三段验收：
//   1) vm 里跑 public/platform-sync.js 控制器（request 桩只认 /api/distribute/sync-plan）；
//   2) 源码静态检查（旧探测接口/硬拦逻辑确实没了）；
//   3) 真浏览器（playwright-core + Edge headless）跑账号管理页的手工关联面板。
// 不连真服务、不碰真实 data 目录；浏览器起不来直接判失败，绝不静默跳过。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const accounts = [
  { id: 'source-dcd', platform: 'dongchedi', platformName: '懂车帝', nickname: '同名测试账号' },
  { id: 'target-tt', platform: 'toutiao', platformName: '今日头条', nickname: '同名测试账号' },
  { id: 'other-tt', platform: 'toutiao', platformName: '今日头条', nickname: '同名测试账号' },
];
const source = accounts[0].id, target = accounts[1].id, other = accounts[2].id;

function planFor(ids, type) {
  const covered = ids.includes(source) && ids.includes(target) && type === 'video'
    ? [{ accountId: target, viaAccountId: source, relationId: 'rel_dcd_tt', reason: '关联表配置为由源账号平台同步，本次不直接发送；尚未确认同步成功' }]
    : [];
  return { requestedAccountIds: ids, directAccountIds: ids.filter((id) => !covered.some((row) => row.accountId === id)), covered,
    unselectedSyncTargets: ids.includes(source) && !ids.includes(target) && type === 'video'
      ? [{ accountId: target, viaAccountId: source, reason: '关联表里这个源账号还会同步到未勾选的账号' }] : [],
    unknown: [], conflicts: [] };
}

function loadFrontend() {
  const context = { window: {}, AbortController, console, setImmediate };
  vm.runInNewContext(read('public/platform-sync.js'), context);
  return context.window.PlatformSync;
}

function controllerTests() {
  const PlatformSync = loadFrontend();
  assert.deepEqual(Object.keys(PlatformSync).sort(), ['accountLabel', 'createManager', 'createPanel', 'decorateAccounts', 'describe'],
    '前端 manager 只暴露控制器/面板/文案，不再有记录缓存');
  const urls = [], waiting = [];
  const manager = PlatformSync.createManager({ getAccounts: () => accounts,
    request: async (url, options = {}) => {
      urls.push(url);
      if (url !== '/api/distribute/sync-plan') throw new Error('前端不许请求 ' + url);
      const body = JSON.parse(options.body);
      return new Promise((resolve) => waiting.push({ body, signal: options.signal, resolve }));
    } });
  assert.equal(manager.records, undefined, '不再缓存平台探测结果');
  assert.equal(manager.typedRecords, undefined);
  assert.equal(manager.load, undefined);

  const controller = manager.createController();
  const first = controller.update([source, target], 'video');
  return (async () => {
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(urls, ['/api/distribute/sync-plan'], '只向后端要本地计算出来的计划');
    // 旧请求被新勾选取代时必须中止
    const latest = controller.update([target], 'video');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(waiting[0].signal.aborted, true, '被取代的计划请求要 abort');
    waiting[1].resolve({ plan: planFor([target], 'video') });
    await latest;
    waiting[0].resolve({ plan: planFor([source, target], 'video') });
    await first;
    assert.deepEqual(Array.from(controller.state.plan.directAccountIds), [target], '迟到的旧结果不能覆盖新计划');
    assert.equal(controller.state.plan.covered.length, 0);

    // 同一勾选只算一次
    await controller.update([target], 'video');
    assert.equal(waiting.length, 2, '同样的勾选不重复请求');
    // 空白选择：不发请求，直接空计划
    const empty = controller.update([], 'video');
    await empty;
    assert.equal(waiting.length, 2);
    assert.deepEqual(Array.from(controller.state.plan.requestedAccountIds), []);
    assert.equal(controller.state.loading, false);

    // 计划与勾选不一致时退回 unknown（全部直发），并给错误提示
    const mismatch = controller.update([source, target], 'video');
    await new Promise((resolve) => setImmediate(resolve));
    waiting[2].resolve({ plan: planFor([source], 'video') });
    await mismatch;
    assert.deepEqual(Array.from(controller.state.plan.directAccountIds), [source, target], '不一致的计划不能静默采用');
    assert.match(controller.state.error, /不一致/);

    // 服务端返回的计划被 accept 直接接管（建任务后的 syncPlan）
    const accept = manager.createController();
    const work = accept.update([source, target], 'video');
    await new Promise((resolve) => setImmediate(resolve));
    waiting[3].resolve({ plan: planFor([source, target], 'video') });
    await work;
    const before = JSON.stringify(accept.state.plan);
    accept.accept(planFor([source], 'video'), [source, target], 'video');
    assert.equal(JSON.stringify(accept.state.plan), before, '与当前勾选不一致的预览计划不能替换现有计划');
    accept.accept(planFor([source, target], 'video'), [source, target], 'video');
    assert.equal(accept.state.plan.covered.length, 1);

    // 文案：手工关联语义
    const lines = PlatformSync.describe(accept.state, accounts);
    assert.match(lines[0], /已选 2 个 · 直接发送 1 个 · 按关联表跳过 1 个/);
    assert.ok(lines.some((line) => /已配置由 .* 平台同步，本次不直接发送（尚未确认同步成功）/.test(line)), lines.join('\n'));
    assert.ok(!lines.some((line) => /预计平台同步|核对/.test(line)), '旧「核对/预计同步」措辞必须消失');
    const sideEffect = PlatformSync.describe({ loading: false, plan: planFor([source], 'video') }, accounts);
    assert.ok(sideEffect.some((line) => line.startsWith('涉及未勾选账号')));
    const conflictText = PlatformSync.describe({ loading: false, plan: { ...planFor([source], 'video'),
      conflicts: [{ code: 'SYNC_CONFLICT', reason: '多个源账号都会同步到同一目标账号，可能重复投递；不会阻断本次发送' }] } }, accounts);
    assert.ok(conflictText.some((line) => line.startsWith('关联配置提醒：')));
    assert.deepEqual(Array.from(PlatformSync.describe(null, accounts)), ['同步计划尚未计算']);
    assert.deepEqual(Array.from(PlatformSync.describe({ loading: true }, accounts)), ['正在计算同步计划…']);
    assert.equal(PlatformSync.accountLabel(accounts, source), '同名测试账号 · 懂车帝');
    assert.equal(PlatformSync.accountLabel(accounts, 'gone'), 'gone');
  })();
}

function staticTests() {
  const html = read('public/index.html');
  assert.match(html, /id="assocPanel"/, '账号管理页要有手工关联表面板');
  for (const id of ['assocSummary', 'assocSource', 'assocTarget', 'assocList', 'btnAssocAdd']) {
    assert.match(html, new RegExp('id="' + id + '"'), '缺少 #' + id);
  }
  assert.equal((html.match(/class="assoc-type"/g) || []).length, 3, '视频/图文/文章三个勾选框');
  for (const gone of ['syncPanel', 'syncSummary', 'btnSyncRefresh', 'syncTypeVideo', 'syncTypeArticle', 'syncRunState']) {
    assert.equal(html.includes(gone), false, '#' + gone + ' 必须已经从账号管理页删除');
  }

  const app = read('public/app.js');
  for (const gone of ['/api/platform-sync', 'loadSyncStatus', 'renderSyncStatus', 'runSyncRefreshNow', 'SYNC_POLL_MS', 'SYNC_POLL_MAX']) {
    assert.equal(app.includes(gone), false, 'app.js 里不能再有 ' + gone);
  }
  assert.ok(app.includes('/api/associations'), 'app.js 要读写关联表接口');
  assert.ok(app.includes('loadAssociations'), 'app.js 进入账号管理时要加载关联表');
  assert.ok(app.includes('renderAssociations'));
  assert.equal(app.includes("distSyncController?.state.plan?.conflicts?.length"), false, 'conflicts 不再硬拦发送');
  assert.ok(app.includes('等待同步计划计算完成'));

  const frontend = read('public/platform-sync.js');
  assert.equal(frontend.includes('/api/platform-sync'), false, '前端不再读写自动探测接口');
  assert.ok(frontend.includes('/api/distribute/sync-plan'));
  assert.ok(frontend.includes('系统不再自动探测平台同步开关'));

  const popup = read('public/platform-window.js');
  assert.equal(popup.includes('plan?.conflicts'), false, '独立窗口也不再用 conflicts 硬拦发送');
  assert.ok(popup.includes('正在计算同步计划'));

  const server = read('server.js');
  assert.equal(server.includes('/api/platform-sync'), false, '服务端不再暴露自动探测接口');
  assert.ok(server.includes("app.get('/api/associations'"));
  assert.ok(server.includes("app.post('/api/associations'"));
  assert.ok(server.includes("app.delete('/api/associations/:id'"));
  assert.equal(server.includes('platformSync.checking'), false);
  assert.equal(server.includes('platformSync.assertPlan'), false);

  const service = read('lib/platform-sync.js');
  assert.equal(service.includes('inspectPage'), false, 'guard 不再读取发布页');
  assert.equal(service.includes('nativeSyncByType'), false, '不再读账号上的旧探测数据');
  assert.equal(fs.existsSync(path.join(root, 'lib/platform-sync-probe.js')), false);
  assert.equal(fs.existsSync(path.join(root, 'scripts/test-platform-sync-probe.js')), false);
}

/* ---------------- 3) 真浏览器：账号管理页的手工关联面板 ---------------- */

function associationServer() {
  // 服务端桩：关联表存在内存里，POST/DELETE 会真的改它，前端刷新就能看到新状态。
  const state = {
    relations: [{ id: 'rel_seed', sourceAccountId: source, targetAccountId: target, contentTypes: ['video'],
      enabled: true, note: '种子关联', createdAt: '2026-11-07T00:00:00.000Z', updatedAt: '2026-11-07T00:00:00.000Z' }],
    posts: [], deletes: [], planCalls: [],
  };
  const listAccounts = () => accounts.map((account) => ({ id: account.id, platform: account.platform,
    platformName: account.platformName, nickname: account.nickname }));
  const app = express();
  app.use(express.json());
  app.get('/api/associations', (req, res) => res.json({ ok: true, relations: state.relations, accounts: listAccounts() }));
  app.post('/api/associations', (req, res) => {
    const body = req.body || {};
    state.posts.push(body);
    if (body.id) state.relations = state.relations.map((row) => (row.id === body.id ? { ...row, enabled: body.enabled !== false } : row));
    else state.relations = [...state.relations, { id: 'rel_added_' + state.posts.length, sourceAccountId: body.sourceAccountId,
      targetAccountId: body.targetAccountId, contentTypes: body.contentTypes || [], enabled: body.enabled !== false, note: body.note || '' }];
    res.json({ ok: true, relations: state.relations });
  });
  app.delete('/api/associations/:id', (req, res) => {
    state.deletes.push(req.params.id);
    state.relations = state.relations.filter((row) => row.id !== req.params.id);
    res.json({ ok: true, relations: state.relations });
  });
  app.post('/api/distribute/sync-plan', (req, res) => {
    state.planCalls.push(req.body || {});
    res.json({ ok: true, plan: planFor((req.body || {}).accountIds || [], (req.body || {}).contentType) });
  });
  app.use('/api', (req, res) => {
    if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
    if (req.path === '/accounts') return res.json({ ok: true, accounts });
    if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
    if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { running: false, enabled: false } });
    res.json({ ok: true, items: [], jobs: [], total: 0, scheduled: 0, accounts: [], groups: [], logs: [], contents: [] });
  });
  app.use(express.static(path.join(root, 'public')));
  return { app, state };
}

async function browserTests() {
  const { app, state } = associationServer();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    // 浏览器起不来就抛：静默跳过等于假绿
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1500, height: 1050 } });
    await context.route('**/*', (route) => (route.request().url().startsWith(origin + '/') ? route.continue() : route.abort()));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="accounts"]');

    // 进入账号管理：摘要显示「N 条关联 · M 条启用」，列表渲染出「源 → 目标」
    await page.waitForFunction(() => document.querySelector('#assocSummary')?.textContent.includes('1 条关联 · 1 条启用'));
    assert.equal(await page.locator('#assocList [data-assoc-row]').count(), 1);
    const seedRow = page.locator('#assocList [data-assoc-row="rel_seed"]');
    assert.match(await seedRow.innerText(), /同名测试账号 · 懂车帝\s*→\s*同名测试账号 · 今日头条/s);
    assert.match(await seedRow.innerText(), /视频/);
    assert.equal(await seedRow.locator('[data-assoc-toggle]').isChecked(), true);

    // 添加关联：只发一次 POST，body 带账号与三个内容形态
    await page.selectOption('#assocSource', other);
    await page.selectOption('#assocTarget', source);
    await page.click('#btnAssocAdd');
    await page.waitForFunction(() => document.querySelector('#assocSummary')?.textContent.includes('2 条关联 · 2 条启用'));
    assert.equal(state.posts.length, 1, '点一次「添加关联」只允许发一次 POST（重复绑定会变成 2 次）');
    assert.equal(state.posts[0].sourceAccountId, other);
    assert.equal(state.posts[0].targetAccountId, source);
    assert.deepEqual(state.posts[0].contentTypes, ['video', 'imageText', 'article']);
    assert.equal(state.posts[0].enabled, true);

    // 勾掉「启用」：只发一次 POST，body 只有 {id, enabled:false}
    await seedRow.locator('[data-assoc-toggle]').uncheck();
    await page.waitForFunction(() => document.querySelector('#assocSummary')?.textContent.includes('2 条关联 · 1 条启用'));
    assert.equal(state.posts.length, 2, '勾选「启用」只允许发一次 POST');
    assert.deepEqual(state.posts[1], { id: 'rel_seed', enabled: false });
    assert.match(await page.locator('#assocSummary').innerText(), /2 条关联 · 1 条启用/);

    // 删除：走 DELETE /api/associations/:id
    await page.locator('#assocList [data-assoc-row="rel_added_1"] [data-assoc-delete]').click();
    await page.waitForFunction(() => document.querySelector('#assocSummary')?.textContent.includes('1 条关联 · 0 条启用'));
    assert.deepEqual(state.deletes, ['rel_added_1'], '删除必须打到 DELETE /api/associations/:id');
    assert.equal(await page.locator('#assocList [data-assoc-row="rel_added_1"]').count(), 0);

    // 失败态不能被伪装成空表：GET 全挂时摘要要报错，已有行要保留
    await context.route('**/api/associations', (route) => (route.request().method() === 'GET'
      ? route.fulfill({ status: 500, json: { ok: false, error: 'fixture down' } })
      : route.continue()));
    await page.click('#btnAssocAdd');
    await page.waitForFunction(() => /读取失败/.test(document.querySelector('#assocSummary')?.textContent || ''), null, { timeout: 10000 });
    assert.match(await page.locator('#assocSummary').innerText(), /关联关系读取失败/);
    assert.equal(await page.locator('#assocList [data-assoc-row]').count(), 1, '读失败时必须保留上一次的关联行，不能伪装成空态');

    assert.deepEqual(errors, [], '页面全程不允许出现 pageerror');
    console.log('PASS: 真浏览器 · 账号管理页手工关联面板（摘要/行渲染/添加/启停/删除各一次请求/失败态保留旧数据，无 pageerror）');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

(async () => {
  await controllerTests();
  console.log('PASS: 前端只请求 /api/distribute/sync-plan，计划缓存/中止/接管与手工关联文案正确');
  staticTests();
  console.log('PASS: 前端/服务端不再保留自动探测接口与硬拦逻辑，账号管理页换成手工关联面板');
  await browserTests();
})().catch((error) => { console.error(error); process.exitCode = 1; });
