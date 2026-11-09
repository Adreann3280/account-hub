'use strict';
// Pure controller fixtures + actual static frontend. No live accounts/services.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { chromium } = require('playwright-core');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-platform-sync-ui-'));
process.env.AH_DATA_DIR = isolated;
const { PLATFORMS } = require('../lib/platforms');
const accounts = [
  { id: 'source-dcd', platform: 'dongchedi', platformName: '懂车帝', nickname: '同名测试账号' },
  { id: 'target-toutiao', platform: 'toutiao', platformName: '今日头条', nickname: '同名测试账号' },
  { id: 'other-toutiao', platform: 'toutiao', platformName: '今日头条', nickname: '同名测试账号' },
  { id: 'other-bjh', platform: 'baijiahao', platformName: '百家号', nickname: '另一个账号' },
].map(account => ({ ...account, summary: {}, loginState: 'logged_in' }));
const source = accounts[0].id, target = accounts[1].id, other = accounts[2].id;
function planFor(ids, type) {
  const covered = ids.includes(source) && ids.includes(target) && type === 'video' ? [{ accountId: target, viaAccountId: source, relationId: 'dcd-to-toutiao', reason: '已验证此懂车帝账号的平台同步目标为该头条账号' }] : [];
  return { requestedAccountIds: ids, directAccountIds: ids.filter(id => !covered.some(row => row.accountId === id)), covered,
    unselectedSyncTargets: ids.includes(source) && !ids.includes(target) && type === 'video' ? [{ accountId: target, viaAccountId: source, reason: '已开启视频同步' }] : [],
    unknown: ids.filter(id => id === other).map(accountId => ({ accountId, reason: '尚未验证' })) };
}
async function controllerTests() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/platform-sync.js'), 'utf8'), { window, AbortController });
  let time = Date.now(), refreshes = 0;
  const waiting = [];
  const manager = window.PlatformSync.createManager({ getAccounts: () => accounts, now: () => time, request: async (url, options = {}) => {
    if (url === '/api/platform-sync') return { accounts: [] };
    const body = JSON.parse(options.body);
    if (url === '/api/platform-sync/refresh') { refreshes++; return { accounts: body.accountIds.map(accountId => ({ accountId, status: 'verified', checkedAt: new Date(time).toISOString() })) }; }
    return new Promise(resolve => waiting.push({ body, signal: options.signal, resolve }));
  } });
  const controller = manager.createController();
  let first = controller.update([source, target], 'video');
  await new Promise(resolve => setImmediate(resolve));
  const latest = controller.update([target], 'video');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waiting[0].signal.aborted, true);
  waiting[1].resolve({ plan: planFor([target], 'video') }); await latest;
  waiting[0].resolve({ plan: planFor([source, target], 'video') }); await first;
  assert.deepEqual(Array.from(controller.state.plan.directAccountIds), [target]);
  assert.equal(controller.state.plan.covered.length, 0, 'a late source selection must not suppress a target-only plan');
  assert.equal(refreshes, 0, '前端不再自动 POST 查询同步关系，只读服务端缓存');
  await controller.update([target], 'video'); assert.equal(waiting.length, 2, 'unchanged plans are cached');
  time += 10 * 60 * 1000 + 1;
  // 计划缓存不再按十分钟过期：同一勾选只在首次算一次
  await controller.update([target], 'video'); assert.equal(waiting.length, 2, '计划不再按十分钟自动重算');
  assert.equal(refreshes, 0, '时间过去多久都不会自动查询平台');
  const independent = manager.createController();
  const independentWork = independent.update([source, target], 'video'); await new Promise(resolve => setImmediate(resolve));
  waiting[2].resolve({ plan: planFor([source, target], 'video') }); await independentWork;
  assert.equal(independent.state.plan.covered.length, 1); assert.equal(controller.state.plan.covered.length, 0);
  const calls = [];
  const legacyManager = window.PlatformSync.createManager({ getAccounts: () => accounts, request: async url => { calls.push(url); return { ok: true, items: [] }; } });
  const legacy = legacyManager.createController(); await legacy.update([source], 'video');
  assert.deepEqual(calls, ['/api/platform-sync'], 'older services must not receive unsupported POST requests');
  assert.equal(legacy.state.plan.unknown.length, 1); assert.equal(legacy.state.loading, false);
  let typedRefreshes = 0;
  const typedManager = window.PlatformSync.createManager({ getAccounts: () => accounts, now: () => time, request: async (url, options = {}) => {
    if (url === '/api/platform-sync') return { accounts: [source, target].map(accountId => ({ accountId, contentType: 'article', status: 'unknown', checkedAt: new Date(time).toISOString(),
      byType: { video: { status: 'verified', checkedAt: new Date(time).toISOString() }, article: { status: 'unknown', checkedAt: new Date(time).toISOString(), reason: '文章同步尚未核实' } } })) };
    const body = JSON.parse(options.body);
    if (url === '/api/platform-sync/refresh') { typedRefreshes++; return { accounts: [] }; }
    return { plan: planFor(body.accountIds, body.contentType) };
  } });
  const typed = typedManager.createController();
  await typed.update([source, target], 'video'); assert.equal(typed.state.plan.unknown.length, 0);
  await typed.update([source, target], 'article'); assert.ok(typed.state.plan.unknown.some(row => row.accountId === source));
  await typed.update([source, target], 'video');
  assert.equal(typed.state.plan.unknown.length, 0, 'returning to video must not use the latest unknown article status');
  assert.equal(typed.state.plan.covered.length, 1); assert.equal(typedRefreshes, 0, 'GET byType populates both content types without any query');
  console.log('PASS: stale/aborted plans ignored, permanent plan cache, independent popup plans and older-service unknown fallback.');
}

const refreshCalls = [], planCalls = [], retryCalls = [];
let releaseInitialPlan, planStarted;
const initialPlan = new Promise(resolve => { planStarted = resolve; });
const app = express(); app.use(express.json());
// 服务端缓存：前端只能读这份，绝不能自己发起查询（POST /api/platform-sync/refresh 已不再被调用）。
const cachedStatus = accountId => accountId === other ? 'unknown' : 'verified';
const cachedRow = accountId => ({ accountId, platform: accounts.find(row => row.id === accountId).platform, status: cachedStatus(accountId),
  checkedAt: new Date().toISOString(), relations: [], reason: cachedStatus(accountId) === 'verified' ? '' : '尚未查询关联同步',
  byType: Object.fromEntries(['video', 'imageText', 'article'].map(type => [type, {
    status: accountId === source && type === 'article' ? 'unsupported' : cachedStatus(accountId),
    checkedAt: new Date().toISOString(), relations: [],
    reason: accountId === source && type === 'article' ? '该内容形态不支持自动查询发布同步' : cachedStatus(accountId) === 'verified' ? '' : '尚未查询关联同步' }])) });
const refreshAllCalls = [];
let syncProgress = null, syncPolls = 0;
app.get('/api/platform-sync', (req, res) => {
  if (syncProgress?.active) {
    // 前两次轮询还在跑，第三次收工：驱动前端轮询与完成提示
    if (++syncPolls >= 3) syncProgress = { ...syncProgress, done: syncProgress.total, active: false, finishedAt: new Date().toISOString() };
    else syncProgress = { ...syncProgress, done: syncPolls };
  }
  res.json({ ok: true,
    progress: syncProgress || { total: 0, done: 0, current: '', startedAt: null, finishedAt: null, error: '', active: false },
    accounts: accounts.map(account => cachedRow(account.id)) });
});
app.post('/api/platform-sync/refresh', (req, res) => {
  refreshCalls.push(req.body);
  res.json({ ok: true, accounts: req.body.accountIds.map(accountId => ({ accountId, contentType: req.body.contentType, platform: accounts.find(row => row.id === accountId).platform, status: 'unknown', checkedAt: new Date().toISOString(), relations: [] })) });
});
// 账号管理界面的「刷新同步关系」：异步点火 + 轮询进度
app.post('/api/platform-sync/refresh-all', (req, res) => {
  refreshAllCalls.push(req.body);
  const types = req.body.contentTypes || [];
  syncProgress = { total: types.length * accounts.length, done: 0, current: source + ' · video',
    startedAt: new Date().toISOString(), finishedAt: null, error: '', active: true };
  syncPolls = 0;
  res.json({ ok: true, started: true, progress: syncProgress });
});
app.post('/api/distribute/sync-plan', (req, res) => {
  planCalls.push(req.body);
  const reply = () => res.json({ ok: true, plan: planFor(req.body.accountIds, req.body.contentType) });
  // 第一次计划请求挂起：等价于「首次核对还没完成」，此时必须禁发
  if (planCalls.length === 1) { releaseInitialPlan = reply; planStarted(); }
  else reply();
});
app.post('/api/jobs/:id/retry', (req, res) => { retryCalls.push(req.body); res.json({ ok: true }); });
app.use('/api', (req, res) => {
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { running: false, enabled: false } });
  res.json({ ok: true, items: [], jobs: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  await controllerTests();
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    for (const asset of ['platform-sync.js', 'app.js', 'styles.css', 'platform-window.js', 'platform-preview.js']) {
      const response = await fetch(origin + '/' + asset + '?v=sync-fixture');
      assert.equal(response.status, 200, asset + ' must remain available through a cache-version URL');
      assert.match(response.headers.get('cache-control'), /max-age=0/, 'frontend code revalidates rather than retaining an immutable cached copy');
    }
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1500, height: 1050 } });
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await context.route('**/api/distribute/media', route => route.fulfill({ json: { ok: true, mediaId: 'sync-ui-media' } }));
    await context.route('**/api/distribute/preview', async route => {
      const json = (route.request().headers()['content-type'] || '').includes('application/json');
      const body = json ? route.request().postDataJSON() : Object.fromEntries(await new Response(route.request().postDataBuffer(), { headers: { 'content-type': route.request().headers()['content-type'] } }).formData());
      const ids = JSON.parse(body.accountIds || '[]');
      await route.fulfill({ json: { ok: true, syncPlan: planFor(ids, body.contentType), contentType: body.contentType, images: [], mediaErrors: [], items: ids.map(id => {
        const account = accounts.find(row => row.id === id);
        return { accountId: id, accountName: account.nickname, platform: account.platform, platformName: account.platformName, title: body.title, desc: body.desc, topics: [], blocked: false, warnings: [], limits: {}, charCount: {} };
      }) } });
    });
    let runPosts = 0;
    await context.route('**/api/distribute/run', route => { runPosts++; return route.fulfill({ json: { ok: false, error: 'Fixture never executes publishing' } }); });
    const page = await context.newPage(), errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' }); await page.click('[data-view="distribute"]');
    await page.fill('#distTitle', '同步视频夹具'); await page.fill('#distDesc', '测试文案');
    await page.setInputFiles('#distVideo', { name: 'fixture.mp4', mimeType: 'video/mp4', buffer: Buffer.from('video fixture, not a real upload') });
    await page.check('[data-acc="' + source + '"]');
    await initialPlan;
    assert.equal(await page.locator('#btnDistRun').isDisabled(), true);
    assert.ok((await page.evaluate(() => distGuardReasons(true))).some(reason => reason.includes('同步关系')));
    await page.evaluate(() => runDistribute());
    assert.equal(runPosts, 0, 'a direct run call also refuses to submit while the first plan is unfinished');
    releaseInitialPlan();
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('涉及未勾选账号'));
    assert.equal(await page.locator('[data-acc="' + target + '"]').isChecked(), false);
    assert.match(await page.locator('#distSyncPlan').innerText(), /懂车帝.*今日头条/s);
    assert.equal(refreshCalls.length, 0, '选择账号只向后端要计划，前端不发起任何平台查询');
    await page.check('[data-acc="' + target + '"]');
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('预计平台同步 1 个'));
    assert.equal(await page.locator('[data-acc="' + target + '"]').isChecked(), true, 'coverage must preserve the requested target checkbox');
    assert.match(await page.locator('[data-acc="' + target + '"]').locator('xpath=ancestor::label[1]').innerText(), /由.*懂车帝.*不直接发送/s);
    await page.check('[data-acc="' + other + '"]');
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('直接发送 2 个'));
    assert.match(await page.locator('[data-acc="' + other + '"]').locator('xpath=ancestor::label[1]').innerText(), /尚未验证/);
    assert.equal(await page.locator('[data-acc="' + other + '"]').locator('xpath=ancestor::label[1]').innerText().then(text => text.includes('不直接发送')), false, 'a matching nickname is not a verified relation');
    await page.fill('#distTitle', '同步视频夹具'); await page.fill('#distDesc', '测试文案');
    await page.setInputFiles('#distVideo', { name: 'fixture.mp4', mimeType: 'video/mp4', buffer: Buffer.from('video fixture, not a real upload') });
    await page.evaluate(() => previewDistribute(true));
    const requested = await page.evaluate(() => JSON.parse(buildDistForm(true).get('accountIds')));
    assert.deepEqual(requested, [source, target, other], 'the frontend preserves every requested account for the server final guard');
    assert.match(await page.locator('.platform-sync-card').innerText(), /懂车帝.*不直接发送/s);
    if (process.env.AH_TEST_OUTPUT_DIR) {
      fs.mkdirSync(process.env.AH_TEST_OUTPUT_DIR, { recursive: true });
      await page.locator('#distSyncPlan').screenshot({ path: path.join(process.env.AH_TEST_OUTPUT_DIR, 'platform-sync-plan.png') });
    }
    console.log('PASS: DCD→Toutiao coverage, unselected-target side effect, unchanged checkboxes and no same-name inference.');

    const popupEvent = page.waitForEvent('popup');
    await page.locator('#distAccounts [data-preview-account="' + target + '"]').click();
    const popup = await popupEvent; await popup.waitForLoadState();
    await popup.waitForFunction(() => document.querySelector('#platformSyncPlan').textContent.includes('直接发送 1 个') && !document.querySelector('#sendPreview').disabled);
    assert.match(await popup.locator('#platformSyncPlan').innerText(), /预计平台同步 0 个/);
    assert.ok(planCalls.some(call => call.accountIds.length === 1 && call.accountIds[0] === target), 'the target-only popup fetches its own plan');
    assert.match(await page.locator('#distSyncPlan').innerText(), /预计平台同步 1 个/);
    await popup.close();
    // 分发页不再有任何查询按钮：唯一入口是跳到账号管理界面手动刷新
    assert.equal(await page.locator('#distSyncPlan [data-sync-selected], #distSyncPlan [data-sync-all], #distSyncPlan [data-sync-platforms]').count(), 0, '分发页不允许发起任何平台查询');
    assert.equal(await page.locator('#distSyncPlan [data-sync-goto]').count(), 1);
    await page.click('#distSyncPlan [data-sync-goto]');
    await page.waitForFunction(() => !document.querySelector('#view-accounts').classList.contains('hidden'));
    assert.equal(await page.locator('#syncPanel').count(), 1, '账号管理界面有手动刷新同步关系的面板');
    assert.equal(refreshCalls.length, 0, '跳到账号管理也不会自动发起查询，必须用户点按钮');
    // 点「刷新同步关系」：三个内容形态一起查，进度靠轮询 GET /api/platform-sync
    await page.click('#btnSyncRefresh');
    await page.waitForFunction(() => !document.querySelector('#syncRunState').classList.contains('hidden'), null, { timeout: 10000 });
    assert.equal(await page.locator('#btnSyncRefresh').isDisabled(), true, '刷新进行中按钮禁用');
    await page.waitForFunction(() => /上次刷新/.test(document.querySelector('#syncSummary').textContent), null, { timeout: 30000 });
    assert.deepEqual(refreshAllCalls.at(-1).contentTypes, ['video', 'imageText', 'article'], '账号管理刷新会查平台支持的全部内容形态');
    assert.equal(refreshCalls.length, 0, '账号管理刷新走 refresh-all，不再用老的按内容形态接口');
    assert.equal(await page.locator('#btnSyncRefresh').isDisabled(), false, '刷新结束后按钮恢复可点');
    await page.click('[data-view="distribute"]');
    await page.waitForFunction(() => !document.querySelector('#view-distribute').classList.contains('hidden'));
    const beforeType = planCalls.length;
    await page.check('input[name="distType"][value="article"]');
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('预计平台同步 0 个'));
    assert.equal(refreshCalls.length, 0, '切换内容形态也不查平台，只重新向后端要计划');
    assert.ok(planCalls.length > beforeType, 'a different content type asks the server for its own plan');
    assert.equal(await page.locator('#distAccounts [data-acc="' + source + '"]').count(), 0, 'DCD video sync must not be applied to unsupported article publishing');
    await page.check('input[name="distType"][value="video"]'); await page.check('#distAccounts [data-acc="' + source + '"]');
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('预计平台同步 1 个'));
    assert.equal(refreshCalls.length, 0, '切回视频同样只用缓存，不查平台');
    assert.equal(await page.locator('#distAccounts [data-acc="' + source + '"]').locator('xpath=ancestor::label[1]').innerText().then(text => text.includes('尚未验证')), false);
    console.log('PASS: independent popup scope, no query buttons on the distribute page and type-specific plans.');

    await page.evaluate(({ source, target, other }) => {
      const job = { id: 'sync-job', status: 'finished', mode: 'submit', content: {}, items: [
        { accountId: source, platform: 'dongchedi', status: 'success', steps: [] },
        { accountId: target, platform: 'toutiao', status: 'need_confirm', syncFromAccountId: source, steps: [] },
        { accountId: other, platform: 'toutiao', status: 'failed', steps: [] },
      ] };
      S.distJobId = job.id; S.distJob = job; renderDistJob(job, 'history');
      return retryDistItem(target);
    }, { source, target, other });
    const row = page.locator('#historyJobTable tbody tr').filter({ hasText: '等待平台同步核验' });
    assert.equal(await row.count(), 1); assert.equal(await row.locator('[data-retry], [data-confirm]').count(), 0);
    assert.equal(await page.locator('#historyJobTable [data-retry="' + other + '"]').count(), 1);
    assert.equal(retryCalls.length, 0); assert.deepEqual(errors, []);
    // 旧版本预写进待处理条目的「正在核对已缓存的平台同步关系」必须被归一成真实的排队状态：
    // 发布链路已经不查询平台，这句文案在任何情况下都不该再出现。
    await page.evaluate(() => renderDistJob({ id: 'legacy-message-fixture', status: 'running', mode: 'fill', content: {}, items: [
      { accountId: 'source-dcd', platform: 'dongchedi', status: 'running', message: '开始处理', steps: [] },
      { accountId: 'target-tt', platform: 'toutiao', status: 'pending', message: '正在核对已缓存的平台同步关系，尚未直接发送', steps: [] }] }, 'history'));
    const legacyText = await page.locator('#historyJobTable').innerText();
    assert.equal(legacyText.includes('正在核对已缓存'), false, '旧的预写文案不能再出现在排队条目上');
    assert.match(legacyText, /排队中，等待前一个账号完成/);
    // 服务端已经不再写 syncChecking（发布链路不查询平台），这里只验证前端兼容旧数据：
    // 只有任务确实在跑时才会认这个字段，已结束的任务不会被残留值卡在「正在核对」。
    await page.evaluate(() => renderDistJob({ id: 'checking-fixture', status: 'running', syncChecking: true, mode: 'submit', content: {}, items: [{ accountId: 'source-dcd', platform: 'dongchedi', status: 'pending', message: '正在核对同步关系', steps: [] }] }, 'history'));
    assert.match(await page.locator('#historyRunState').innerText(), /正在核对同步关系/);
    assert.match(await page.locator('#historyProgressText').innerText(), /正在核对同步关系.*开始上传/);
    await page.evaluate(() => renderDistJob({ id: 'checking-fixture', status: 'pending', syncChecking: false, mode: 'submit', content: {}, items: [] }, 'history'));
    assert.equal((await page.locator('#historyRunState').innerText()).includes('正在核对同步关系'), false);
    await page.evaluate(() => renderDistJob({ id: 'checking-fixture', status: 'finished', syncChecking: true, mode: 'submit', content: {}, items: [] }, 'history'));
    assert.equal((await page.locator('#historyRunState').innerText()).includes('正在核对同步关系'), false, '残留 syncChecking 不能让已结束的任务显示正在核对');
    console.log('PASS: covered job rows await sync verification without retry or premature manual-success actions.');
  } finally {
    if (browser) await browser.close(); await new Promise(resolve => server.close(resolve));
    const targetPath = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(targetPath.startsWith(temporaryRoot) && path.basename(targetPath).startsWith('ah-platform-sync-ui-'));
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
