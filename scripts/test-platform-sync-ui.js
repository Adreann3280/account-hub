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
  assert.equal(refreshes, 1, 'overlapping selections reuse already queried accounts');
  await controller.update([target], 'video'); assert.equal(waiting.length, 2, 'unchanged plans are cached');
  time += 10 * 60 * 1000 + 1;
  const expired = controller.update([target], 'video'); await new Promise(resolve => setImmediate(resolve));
  waiting[2].resolve({ plan: planFor([target], 'video') }); await expired;
  assert.equal(refreshes, 2, 'expired account queries refresh once after ten minutes');
  const independent = manager.createController();
  const independentWork = independent.update([source, target], 'video'); await new Promise(resolve => setImmediate(resolve));
  waiting[3].resolve({ plan: planFor([source, target], 'video') }); await independentWork;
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
  assert.equal(typed.state.plan.covered.length, 1); assert.equal(typedRefreshes, 0, 'GET byType populates both independent ten-minute caches');
  console.log('PASS: stale/aborted plans ignored, ten-minute query cache, independent popup plans and older-service unknown fallback.');
}

const refreshCalls = [], planCalls = [], retryCalls = [];
let releaseInitialRefresh, refreshStarted;
const initialRefresh = new Promise(resolve => { refreshStarted = resolve; });
const app = express(); app.use(express.json());
app.get('/api/platform-sync', (req, res) => res.json({ ok: true, accounts: [] }));
app.post('/api/platform-sync/refresh', (req, res) => {
  refreshCalls.push(req.body);
  const reply = () => res.json({ ok: true, accounts: req.body.accountIds.map(accountId => ({ accountId, contentType: req.body.contentType, platform: accounts.find(row => row.id === accountId).platform, status: accountId === other ? 'unknown' : accountId === source && req.body.contentType === 'article' ? 'unsupported' : 'verified', checkedAt: new Date().toISOString(), relations: accountId === source && req.body.contentType === 'video' ? [{ sourceAccountId: source, targetAccountId: target, targetPlatform: 'toutiao', enabled: true, contentTypes: ['video'], verifiedAt: new Date().toISOString() }] : [] })) });
  if (refreshCalls.length === 1) { releaseInitialRefresh = reply; refreshStarted(); }
  else reply();
});
app.post('/api/distribute/sync-plan', (req, res) => { planCalls.push(req.body); res.json({ ok: true, plan: planFor(req.body.accountIds, req.body.contentType) }); });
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
    await initialRefresh;
    assert.equal(await page.locator('#btnDistRun').isDisabled(), true);
    assert.ok((await page.evaluate(() => distGuardReasons(true))).some(reason => reason.includes('同步关系')));
    await page.evaluate(() => runDistribute());
    assert.equal(runPosts, 0, 'a direct run call also refuses to submit while automatic source checking is unfinished');
    releaseInitialRefresh();
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('涉及未勾选账号'));
    assert.equal(await page.locator('[data-acc="' + target + '"]').isChecked(), false);
    assert.match(await page.locator('#distSyncPlan').innerText(), /懂车帝.*今日头条/s);
    assert.deepEqual(refreshCalls[0].accountIds, [source], 'selecting the source queries only selected source accounts');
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
    const beforeManual = refreshCalls.length;
    await page.click('#distSyncPlan [data-sync-selected]');
    await page.waitForFunction(() => !document.querySelector('#distSyncPlan [data-sync-selected]').disabled);
    assert.equal(refreshCalls.length, beforeManual + 1);
    assert.deepEqual(refreshCalls.at(-1).accountIds, [source, target, other]);
    await page.click('#distSyncPlan [data-sync-all]');
    await page.waitForFunction(() => !document.querySelector('#distSyncPlan [data-sync-all]').disabled);
    assert.equal(refreshCalls.at(-1).accountIds.length, accounts.length);
    await page.locator('#distSyncPlan .platform-sync-platforms').evaluate(element => { element.open = true; });
    await page.click('#distSyncPlan [data-sync-platform="toutiao"]');
    await page.waitForFunction(() => !document.querySelector('#distSyncPlan [data-sync-all]').disabled);
    assert.deepEqual(refreshCalls.at(-1).accountIds, [target, other]);
    const beforeType = refreshCalls.length;
    await page.check('input[name="distType"][value="article"]');
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('预计平台同步 0 个') && !document.querySelector('#distSyncPlan [data-sync-selected]').disabled);
    assert.equal(refreshCalls.length, beforeType + 1, 'a different content type queries its own publishing-page settings once');
    assert.equal(refreshCalls.at(-1).contentType, 'article');
    assert.equal(await page.locator('[data-acc="' + source + '"]').count(), 0, 'DCD video sync must not be applied to unsupported article publishing');
    await page.click('#distSyncPlan [data-sync-all]');
    await page.waitForFunction(() => !document.querySelector('#distSyncPlan [data-sync-all]').disabled);
    const beforeVideo = refreshCalls.length;
    await page.check('input[name="distType"][value="video"]'); await page.check('[data-acc="' + source + '"]');
    await page.waitForFunction(() => document.querySelector('#distSyncPlan').textContent.includes('预计平台同步 1 个') && !document.querySelector('#distSyncPlan [data-sync-selected]').disabled);
    assert.equal(refreshCalls.length, beforeVideo, 'returning to video reuses its own still-fresh status instead of the latest article query');
    assert.equal(await page.locator('[data-acc="' + source + '"]').locator('xpath=ancestor::label[1]').innerText().then(text => text.includes('尚未验证')), false);
    console.log('PASS: independent popup scope, selected/all/per-platform read-only refresh and type-specific plans.');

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
    await page.evaluate(() => renderDistJob({ id: 'checking-fixture', status: 'pending', syncChecking: true, mode: 'submit', content: {}, items: [{ accountId: 'source-dcd', platform: 'dongchedi', status: 'pending', message: '正在查询同步关系', steps: [] }] }, 'history'));
    assert.match(await page.locator('#historyRunState').innerText(), /正在查询同步关系/);
    assert.match(await page.locator('#historyProgressText').innerText(), /正在查询同步关系.*开始上传/);
    await page.evaluate(() => renderDistJob({ id: 'checking-fixture', status: 'pending', syncChecking: false, mode: 'submit', content: {}, items: [] }, 'history'));
    assert.equal((await page.locator('#historyRunState').innerText()).includes('正在查询同步关系'), false);
    console.log('PASS: covered job rows await sync verification without retry or premature manual-success actions.');
  } finally {
    if (browser) await browser.close(); await new Promise(resolve => server.close(resolve));
    const targetPath = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(targetPath.startsWith(temporaryRoot) && path.basename(targetPath).startsWith('ah-platform-sync-ui-'));
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
