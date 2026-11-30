'use strict';
// Uses an isolated store, a fake model and disposable headless browser context.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { createMonitor } = require('../lib/ai-monitor');

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-ai-monitor-'));
  process.env.AH_DATA_DIR = dataDir;
  const item = { accountId: 'fixture-account', status: 'failed', message: '正文图片加载失败', steps: [{ name: '上传图片', ok: false }] };
  const job = { id: 'fixture-job', title: '测试文章', mode: 'fill', contentType: 'article', items: [item] };
  const account = { id: 'fixture-account', nickname: '夹具账号', platform: 'douyin', platformName: '抖音', group: '默认分组' };
  const store = { load: () => ({ jobs: [job], accounts: [account] }), getJob: id => id === job.id ? job : null };
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ choices: [{ message: { content: '建议检查正文图片加载状态。<img src=x onerror=alert(1)>' } }] }) };
  };
  const monitor = createMonitor({ dataDir, store, request });
  const app = express();
  app.use(express.json());
  monitor.registerRoutes(app, fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next));
  app.get('/api/meta', (req, res) => res.json({ ok: true, platforms: [], engine: null }));
  app.get('/api/accounts', (req, res) => res.json({ ok: true, accounts: [] }));
  app.use('/api', (req, res) => res.json({ ok: true, platforms: [], accounts: [], items: [], contents: [], jobs: [], totals: {}, series: [], settings: {}, relations: [] }));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use((error, req, res, next) => res.status(error.status || 500).json({ ok: false, error: error.message }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  let browser;
  // 等某个元素出现/消失：元素不存在也算未出现，超时直接报错并提示前端可能未实现
  async function waitShown(page, selector, want, timeout = 6000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await page.locator(selector).count()) {
        if ((await page.isVisible(selector)) === want) return;
      }
      await page.waitForTimeout(100);
    }
    throw Error('等待 ' + selector + (want ? ' 出现并可见' : ' 隐藏') + ' 超时（前端可能尚未实现该 DOM 契约）');
  }
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    monitor.save({ baseUrl: 'https://model.example/v1', model: 'fixture-model', apiKey: 'fixture-secret', enabled: true });
    assert.equal(monitor.settings().apiKey, undefined);
    monitor.save({ baseUrl: 'https://model.example/v1', model: 'fixture-model', apiKey: '', enabled: true });
    assert.equal(monitor.settings().hasApiKey, true);
    assert.throws(() => monitor.save({ baseUrl: 'http://remote.example/v1', model: 'x' }));
    await monitor.tick();
    await monitor.tick();
    assert.equal(calls.length, 1, 'unchanged issue is analyzed once');
    const restored = createMonitor({ dataDir, store, request });
    await restored.tick();
    assert.equal(calls.length, 1, 'dedup survives restart');
    item.message = '新异常 token=fixture-sensitive';
    await monitor.tick();
    assert.equal(calls.length, 2);
    assert.ok(!calls.at(-1).options.body.includes('fixture-sensitive'));
    assert.equal(calls.at(-1).options.headers.authorization, 'Bearer fixture-secret');
    const status = await (await fetch(base + '/api/ai-monitor/status')).json();
    assert.ok(!JSON.stringify(status).includes('fixture-secret'));
    assert.equal(status.reports.length, 2);
    assert.equal((await fetch(base + '/api/ai-monitor/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: 'missing', accountId: item.accountId }) })).status, 404);

    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.waitForFunction(() => typeof S !== 'undefined' && S.meta);
    await page.click('[data-view="ai-monitor"]');
    await page.waitForSelector('#view-ai-monitor:not(.hidden)');
    await page.waitForFunction(() => document.querySelector('#aiMonitorUrl').value.includes('model.example'));
    assert.equal(await page.inputValue('#aiMonitorKey'), '');
    await page.fill('#aiMonitorModel', 'edited-model');
    await page.evaluate(() => window.AIMonitor.setActive(true));
    await page.waitForTimeout(200);
    assert.equal(await page.inputValue('#aiMonitorModel'), 'edited-model', 'polling preserves edits');
    await page.click('#aiMonitorForm button[type=submit]');
    await page.waitForFunction(() => document.querySelector('#aiMonitorStatus').textContent.includes('配置已保存'));
    await page.click('#aiMonitorTest');
    await page.waitForFunction(() => document.querySelector('#aiMonitorStatus').textContent.includes('连接成功'));
    await page.click('#aiMonitorTasks [data-job]');
    await page.waitForFunction(() => document.querySelector('#aiMonitorStatus').textContent.includes('诊断已完成'));
    assert.equal(await page.locator('#aiMonitorReports img').count(), 0, 'model HTML renders as text');
    assert.ok((await page.textContent('#aiMonitorReports')).includes('检查正文图片'));
    await page.click('#aiMonitorDistribute');
    await page.waitForSelector('#view-distribute:not(.hidden)');
    assert.deepEqual(errors, []);
    console.log('PASS backend config, redaction, dedup/restart, HTTP errors, sidebar entry, save/test/analyze and safe rendering');

    /* ---------------- agent 模式：工单入队 / 领单 / 上下文 / 回写 ---------------- */
    const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body) }).then(async response => ({ status: response.status, body: await response.json() }));
    const get = url => fetch(base + url).then(async response => ({ status: response.status, body: await response.json() }));
    const beforeSwitch = monitor.settings();
    assert.ok(beforeSwitch.baseUrl && beforeSwitch.model, '切换前已有 api 配置');
    const agentSettings = monitor.save({ provider: 'agent', enabled: true });   // 前端整字段不传
    assert.equal(agentSettings.provider, 'agent');
    assert.equal(agentSettings.configured, true, 'agent 模式不填接口地址也算已配置');
    assert.equal(agentSettings.baseUrl, beforeSwitch.baseUrl, 'agent 模式未传 baseUrl 时保留已存地址');
    assert.equal(agentSettings.model, beforeSwitch.model, 'agent 模式未传 model 时保留已存模型');
    assert.equal(agentSettings.hasApiKey, true, 'agent 模式保留已存 apiKey');
    const blankAgent = monitor.save({ provider: 'agent', baseUrl: '', model: '', enabled: true });   // 前端传空串
    assert.equal(blankAgent.baseUrl, beforeSwitch.baseUrl, '空串同样不抹掉已存地址');
    assert.equal(blankAgent.model, beforeSwitch.model, '空串同样不抹掉已存模型');
    const backToApi = monitor.save({ provider: 'api', baseUrl: agentSettings.baseUrl, model: agentSettings.model, enabled: true });
    assert.equal(backToApi.provider, 'api');
    assert.equal(backToApi.configured, true, '切回 api 模式后配置仍然完整');
    monitor.save({ provider: 'agent', enabled: true });   // 回到 agent 模式继续工单断言
    const networkBefore = calls.length;
    const queued = await post('/api/ai-monitor/analyze', { jobId: job.id, accountId: item.accountId });
    assert.equal(queued.status, 200);
    assert.equal(queued.body.queued, true);
    assert.match(String(queued.body.requestId), /^req_/);
    const duplicated = await post('/api/ai-monitor/analyze', { jobId: job.id, accountId: item.accountId });
    assert.equal(duplicated.body.requestId, queued.body.requestId, '同一 job/account 已有未完成工单时不重复入队');
    const inbox = await get('/api/ai-monitor/inbox?cursor=0');
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.items.length, 1);
    assert.equal(inbox.body.items[0].id, queued.body.requestId);
    assert.equal(inbox.body.items[0].status, 'pending');
    const claimed = await post('/api/ai-monitor/claim', { ids: [queued.body.requestId], by: 'workbuddy' });
    assert.deepEqual(claimed.body.claimed.map(row => row.id), [queued.body.requestId]);
    const claimAgain = await post('/api/ai-monitor/claim', { ids: [queued.body.requestId], by: 'workbuddy' });
    assert.deepEqual(claimAgain.body.claimed.map(row => row.id), [queued.body.requestId], '同一 by 重复 claim 幂等成功');
    assert.deepEqual(claimAgain.body.skipped, []);
    const stolen = await post('/api/ai-monitor/claim', { ids: [queued.body.requestId], by: 'another-agent' });
    assert.deepEqual(stolen.body.claimed, []);
    assert.deepEqual(stolen.body.skipped, [{ id: queued.body.requestId, reason: 'claimed_by_other' }]);
    const detail = await get('/api/ai-monitor/context?id=' + encodeURIComponent(queued.body.requestId));
    assert.equal(detail.status, 200);
    assert.equal(detail.body.request.id, queued.body.requestId);
    assert.equal(detail.body.context.account.nickname, '夹具账号');
    assert.equal(detail.body.context.item.steps.length, 1);
    assert.equal(detail.body.context.item.steps[0].name, '上传图片');
    assert.ok(detail.body.context.item.message.includes('[已隐藏]'), 'context 必须脱敏');
    assert.ok(!JSON.stringify(detail.body).includes('fixture-sensitive'), 'context 不含 token 明文');
    assert.equal((await get('/api/ai-monitor/context?id=req_missing')).status, 404);
    const written = await post('/api/ai-monitor/report', { id: queued.body.requestId,
      text: '正文图片加载失败，已提交待审，建议 10 分钟后回查', verdict: '已提交待审', next: '10 分钟后回查', source: 'agent' });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.equal(written.body.report.source, 'agent');
    const afterReport = await get('/api/ai-monitor/status');
    assert.equal(afterReport.body.reports[0].source, 'agent', '最新报告来自本机 Agent');
    assert.equal(afterReport.body.reports[0].requestId, queued.body.requestId);
    assert.equal(afterReport.body.pending.length, 0, '回写报告后待处理工单清空');
    assert.equal(afterReport.body.tasks[0].requestId, null, '工单完成后的任务不再指向 requestId');
    assert.equal((await post('/api/ai-monitor/report', { id: queued.body.requestId, text: 'again' })).status, 409);
    assert.equal((await post('/api/ai-monitor/report', { id: queued.body.requestId, text: '   ' })).status, 400);
    await monitor.tick();
    assert.equal((await get('/api/ai-monitor/status')).body.pending.length, 0, '回写报告后 tick 不会立刻重复入队');
    assert.equal((await post('/api/ai-monitor/heartbeat', { by: 'workbuddy' })).status, 200);
    assert.ok((await get('/api/ai-monitor/status')).body.settings.agentLastSeen, 'heartbeat 后 agentLastSeen 有值');
    const agentTest = await post('/api/ai-monitor/test', {});
    assert.equal(agentTest.body.text, '本机 Agent 模式无需连接测试');
    assert.equal(agentTest.body.provider, 'agent');
    const cursorNow = (await get('/api/ai-monitor/status')).body.cursor;
    const startedAt = Date.now();
    const waited = await get('/api/ai-monitor/inbox?cursor=' + cursorNow + '&wait=1');
    const elapsed = Date.now() - startedAt;
    assert.deepEqual(waited.body.items, [], '长轮询超时返回空 items');
    assert.equal(waited.body.cursor, cursorNow);
    assert.ok(elapsed > 800 && elapsed < 3000, '长轮询应挂起约 1 秒，实际 ' + elapsed + 'ms');
    assert.equal(calls.length, networkBefore, 'agent 模式绝不发起网络请求');
    assert.ok(!JSON.stringify((await get('/api/ai-monitor/status')).body).includes('fixture-secret'), 'status 不泄漏密钥');
    console.log('PASS agent queue: enqueue/dedup, claim idempotent, context redaction, report write-back, no network, long-poll ' + elapsed + 'ms');

    /* ---------------- agent 模式 UI（DOM 契约见 docs/ai-monitor-agent.md） ---------------- */
    monitor.save({ provider: 'api', baseUrl: 'https://model.example/v1', model: 'fixture-model', enabled: true });
    await page.reload();
    await page.waitForFunction(() => typeof S !== 'undefined' && S.meta);
    await page.click('[data-view="ai-monitor"]');
    await page.waitForSelector('#view-ai-monitor:not(.hidden)');
    await page.check('#aiMonitorProviderAgent');
    await waitShown(page, '#aiMonitorApiFields', false);
    await waitShown(page, '#aiMonitorAgentBox', true);
    await page.click('#aiMonitorForm button[type=submit]');
    await page.waitForFunction(() => document.querySelector('#aiMonitorStatus').textContent.includes('配置已保存'));
    await page.click('#aiMonitorTasks [data-job]');
    await page.waitForFunction(() => document.querySelector('#aiMonitorStatus').textContent.includes('已交给本机 Agent'));
    await page.waitForFunction(() => /req_/.test(document.querySelector('#aiMonitorPending').textContent), null, { timeout: 8000 });
    assert.equal(await page.getAttribute('#aiMonitorReports article.ai-monitor-report', 'data-source'), 'agent');
    assert.ok((await page.textContent('#aiMonitorReports .ai-monitor-source')).includes('本机 Agent'));
    assert.deepEqual(errors, []);
    console.log('PASS agent UI: provider switch, queue hint and 本机 Agent source label');

    /* ---------------- 回归：needsCheck 渲染 / 过期 claimed 当 pending / 非法地址中文提示 ---------------- */
    // 1) needsCheck 是布尔字段：true 必须渲染成「需核对 · 需人工核对」，false 不该出现这一行
    const checkedTicket = (await post('/api/ai-monitor/analyze', { jobId: job.id, accountId: item.accountId })).body.requestId;
    assert.match(String(checkedTicket), /^req_/);
    const checkedWritten = await post('/api/ai-monitor/report', { id: checkedTicket, text: '核对A单：已提交待审',
      verdict: '已提交待审', cause: '审核中', next: '10 分钟后回查', needsCheck: true, source: 'agent' });
    assert.equal(checkedWritten.status, 200, JSON.stringify(checkedWritten.body));
    const uncheckedTicket = (await post('/api/ai-monitor/analyze', { jobId: job.id, accountId: item.accountId })).body.requestId;
    const uncheckedWritten = await post('/api/ai-monitor/report', { id: uncheckedTicket, text: '核对B单：已发布',
      verdict: '已发布', needsCheck: false, source: 'agent' });
    assert.equal(uncheckedWritten.status, 200, JSON.stringify(uncheckedWritten.body));
    await page.evaluate(() => window.AIMonitor.setActive(false));
    await page.evaluate(() => window.AIMonitor.setActive(true));
    const checkedArticle = page.locator('#aiMonitorReports article.ai-monitor-report', { hasText: '核对A单' }).first();
    await checkedArticle.waitFor({ timeout: 8000 });
    const checkedText = await checkedArticle.textContent();
    assert.ok(checkedText.includes('需核对'), 'needsCheck:true 必须渲染「需核对」这一行，实际：' + checkedText);
    assert.ok(checkedText.includes('需人工核对'), 'needsCheck:true 的行文字应为「需人工核对」，实际：' + checkedText);
    const uncheckedArticle = page.locator('#aiMonitorReports article.ai-monitor-report', { hasText: '核对B单' }).first();
    await uncheckedArticle.waitFor({ timeout: 8000 });
    const uncheckedText = await uncheckedArticle.textContent();
    assert.ok(!uncheckedText.includes('需核对'), 'needsCheck:false 不应渲染「需核对」，实际：' + uncheckedText);

    // 2) 领走 30 分钟没回写的工单（watcher 被 Ctrl-C）：读接口要当 pending 返回，重启的 watcher 能自动接回
    const stuckTicket = (await post('/api/ai-monitor/analyze', { jobId: job.id, accountId: item.accountId })).body.requestId;
    const stuckClaim = await post('/api/ai-monitor/claim', { ids: [stuckTicket], by: 'crashed-watcher' });
    assert.deepEqual(stuckClaim.body.claimed.map(row => row.id), [stuckTicket]);
    const inboxPath = path.join(dataDir, 'ai-monitor', 'inbox.json');
    const inboxOnDisk = JSON.parse(fs.readFileSync(inboxPath, 'utf8'));
    const stuckRow = inboxOnDisk.items.find(row => row.id === stuckTicket);
    assert.equal(stuckRow.status, 'claimed');
    stuckRow.claimedAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    fs.writeFileSync(inboxPath, JSON.stringify(inboxOnDisk, null, 2));
    // 从磁盘重建一个实例（等价于服务重启）：进程内旧实例内存里还是新鲜的 claimedAt
    const restarted = createMonitor({ dataDir, store, request });
    const restartedApp = express();
    restartedApp.use(express.json());
    restarted.registerRoutes(restartedApp, fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next));
    restartedApp.use((error, req, res, next) => res.status(error.status || 500).json({ ok: false, error: error.message }));
    const restartedServer = await new Promise(resolve => { const instance = restartedApp.listen(0, '127.0.0.1', () => resolve(instance)); });
    const restartedBase = 'http://127.0.0.1:' + restartedServer.address().port;
    try {
      const stuckInbox = await (await fetch(restartedBase + '/api/ai-monitor/inbox?status=pending')).json();
      const stuckItem = stuckInbox.items.find(row => row.id === stuckTicket);
      assert.ok(stuckItem, '过期 claimed 必须能被 GET /inbox?status=pending 查到：' + JSON.stringify(stuckInbox.items));
      assert.equal(stuckItem.status, 'pending', '对外 status 应为有效状态 pending');
      const stuckStatus = await (await fetch(restartedBase + '/api/ai-monitor/status')).json();
      const stuckPending = stuckStatus.pending.find(row => row.id === stuckTicket);
      assert.ok(stuckPending, 'status.pending 也要列出过期 claimed');
      assert.equal(stuckPending.status, 'pending', 'status.pending 里的 status 也应是 pending');
      const diskAfterRead = JSON.parse(fs.readFileSync(inboxPath, 'utf8')).items.find(row => row.id === stuckTicket);
      assert.equal(diskAfterRead.status, 'claimed', '读取视图不能改落盘的 status（避免每次读都写盘）');
    } finally {
      restarted.stop();
      await new Promise(resolve => restartedServer.close(resolve));
    }

    // 3) 非法接口地址给中文提示，不能把原生 Invalid URL 贴到状态行
    assert.throws(() => monitor.save({ provider: 'api', baseUrl: 'abc', model: 'x' }), error => {
      assert.ok(error.message.includes('接口地址格式不正确'), '应为中文提示，实际：' + error.message);
      assert.ok(!error.message.includes('Invalid URL'), '不能泄漏原生 Invalid URL，实际：' + error.message);
      return true;
    });
    const badUrlHttp = await post('/api/ai-monitor/settings', { provider: 'api', baseUrl: 'abc', model: 'x' });
    assert.equal(badUrlHttp.status, 400);
    assert.ok(String(badUrlHttp.body.error).includes('接口地址格式不正确'), 'HTTP 400 也要是中文：' + badUrlHttp.body.error);
    assert.deepEqual(errors, []);
    console.log('PASS needsCheck rendered as 需人工核对, stale claimed read back as pending, invalid URL yields Chinese error');
  } finally {
    monitor.stop();
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    // Leave the disposable fixture directory for inspection.
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
