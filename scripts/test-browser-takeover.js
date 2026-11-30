'use strict';
// Disposable profiles and localhost only. No live accounts or publishing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-takeover-'));
process.env.AH_DATA_DIR = temp;
process.env.AH_NO_SEED = '1';
const store = require('../lib/store');
const browser = require('../lib/browser');
const control = require('../lib/task-control');
const { createService } = require('../lib/browser-takeover');
const { chromium } = require('playwright-core');
const launch = chromium.launchPersistentContext.bind(chromium);
const modes = [];
chromium.launchPersistentContext = (dir, opts) => {
  modes.push(opts.headless);
  return launch(dir, { ...opts, args: opts.args.filter(a => a !== '--start-maximized').concat('--window-position=-16000,-16000') });
};
const html = '<!doctype html><meta charset="utf-8"><input id="title" placeholder="标题"><div id="editor" contenteditable="true"></div><input type="file"><button onclick="window.submits++">发布</button><script>window.submits=0;window.bootSession=sessionStorage.getItem("fixture");</script>';
const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(html); });

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const acc = store.createAccount({ platform: 'toutiao', nickname: 'Isolated fixture', fingerprint: require('../lib/fingerprint').buildFingerprint('takeover-fixture') });
  const job = store.createJob({ contentType: 'article', status: 'running', items: [{ accountId: acc.id, status: 'running' }] });
  let unlock;
  const gate = new Promise(resolve => { unlock = resolve; });
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  let originalContext, originalPage, waitingClick;
  const old = control.run(job.id, acc.id, async () => {
    const { context, page } = await browser.open(acc, { headless: true, url: base + '/editor', newPage: true });
    originalContext = context; originalPage = page;
    await context.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    await context.addCookies([{ name: 'fixture-login', value: 'isolated', url: base }]);
    await page.fill('#title', '正在编辑的标题');
    await page.locator('#editor').evaluate(el => { el.innerHTML = '<p><strong>尚未保存的正文</strong></p><img src="/fixture.png">'; sessionStorage.setItem('fixture', 'kept'); });
    await page.locator('input[type=file]').setInputFiles({ name: 'in-progress.mp4', mimeType: 'video/mp4', buffer: Buffer.from('local fixture') });
    await page.evaluate(() => { window.liveBlob = URL.createObjectURL(new Blob(['runtime upload state'])); });
    waitingClick = page.locator('#late-submit').click({ timeout: 30000 }).catch(error => error);
    ready(); await gate;
    store.updateJobItem(job.id, acc.id, { status: 'failed', message: 'late worker failure' });
    assert.equal(await browser.close(acc.id), false, 'old worker cannot close manual browser');
    await assert.rejects(browser.open(acc, { headless: true }), /人工接管/);
  });
  await started;
  const service = createService({ browser, store, getPlatform: () => ({ publish: { article: { url: base + '/editor' } } }) });
  const taking = service.takeover(job.id, acc.id);
  await assert.rejects(service.takeover(job.id, acc.id), /正在打开/);
  const result = await taking;
  assert.equal(result.actualMode, 'headed'); assert.equal(result.preserved, true);
  assert.equal(result.windowPlacement.kind, 'primary');
  assert.equal(result.restored, 0);
  assert.deepEqual(modes, [false]);
  const session = browser.sessions.get(acc.id), page = session.context.pages().find(p => p.url() === base + '/editor');
  assert.equal(session.context, originalContext);
  assert.equal(page, originalPage);
  assert.match((await waitingClick).message, /人工接管|aborted/i);
  assert.equal(session.headless, false);
  assert.equal(await page.inputValue('#title'), '正在编辑的标题');
  assert.equal(await page.locator('#editor strong').innerText(), '尚未保存的正文');
  assert.equal(await page.locator('#editor img').getAttribute('src'), '/fixture.png');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('fixture')), 'kept');
  assert.equal(await page.locator('input[type=file]').evaluate(el => el.files[0].name), 'in-progress.mp4');
  assert.equal(await page.evaluate(async () => (await fetch(window.liveBlob)).text()), 'runtime upload state');
  await page.evaluate(() => { const button = document.createElement('button'); button.id = 'late-submit'; button.onclick = () => window.submits++; document.body.append(button); });
  await page.waitForTimeout(250);
  assert.equal((await session.context.cookies(base)).find(c => c.name === 'fixture-login').value, 'isolated');
  assert.equal(await page.evaluate(() => window.submits), 0);
  unlock(); await old;
  const item = store.getJob(job.id).items[0];
  assert.equal(item.status, 'need_confirm'); assert.equal(item.manualTakeover.state, 'active');
  assert.notEqual(item.message, 'late worker failure');
  const again = await service.takeover(job.id, acc.id);
  assert.equal(again.reused, true); assert.deepEqual(modes, [false]);
  await control.run(job.id, acc.id, async () => {
    store.updateJobItem(job.id, acc.id, { status: 'failed', message: 'queued worker must stay stopped' });
    await assert.rejects(page.click('button'), /人工接管/);
  });
  assert.equal(store.getJob(job.id).items[0].status, 'need_confirm');
  await assert.rejects(browser.open(acc, { headless: true }), /人工接管/);
  await browser.close(acc.id, { force: true });
  assert.equal(control.isHeld(acc.id), false);
  console.log('PASS: virtual-display takeover keeps the same page/context, file inputs, blob URLs and editor state; pending clicks abort and stale writes/reopens/closes are blocked.');

  const recovered = await service.takeover(job.id, acc.id);
  assert.equal(recovered.actualMode, 'headed'); assert.match(recovered.detail, /原后台页面已回收/);
  await browser.close(acc.id, { force: true });
  await assert.rejects(service.takeover('missing', acc.id), /不存在/);
  const apiService = createService({ browser, store, getPlatform: () => ({ engine: 'xccqc-api' }) });
  await assert.rejects(apiService.takeover(job.id, acc.id), /接口发布/);
  console.log('PASS: repeated clicks focus existing window; expired sessions reopen the publishing page; missing and API-only targets reject safely.');

  const headedJob = store.createJob({ contentType: 'article', status: 'running', items: [{ accountId: acc.id, status: 'running' }] });
  let resumeHeaded, readyHeaded;
  const headedGate = new Promise(resolve => { resumeHeaded = resolve; });
  const headedReady = new Promise(resolve => { readyHeaded = resolve; });
  let automatedPage, automatedPopup;
  const headedWorker = control.run(headedJob.id, acc.id, async () => {
    automatedPage = (await browser.open(acc, { headless: false, url: base + '/editor' })).page;
    await automatedPage.fill('#title', '可见自动任务');
    const popupOpened = automatedPage.waitForEvent('popup');
    await automatedPage.evaluate(() => window.open('/popup', 'task-editor', 'width=800,height=600'));
    automatedPopup = await popupOpened;
    await automatedPopup.fill('#title', '弹出编辑窗口');
    for (let attempt = 0; attempt < 40 && !automatedPopup.accountHubTask; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(automatedPopup.accountHubTask?.jobId, headedJob.id);
    readyHeaded(); await headedGate;
    await assert.rejects(automatedPage.click('button'), /人工接管/);
  });
  await headedReady;
  const headedResult = await service.takeover(headedJob.id, acc.id);
  assert.equal(headedResult.reused, true);
  assert.equal(automatedPage.isClosed(), false);
  assert.equal(automatedPopup.isClosed(), false);
  resumeHeaded(); await headedWorker;
  const manualPage = browser.sessions.get(acc.id).context.pages().find(p => p.url() === base + '/editor');
  assert.equal(await manualPage.inputValue('#title'), '可见自动任务');
  assert.equal(await manualPage.evaluate(() => window.submits), 0);
  assert.equal(await automatedPopup.inputValue('#title'), '弹出编辑窗口');
  await browser.close(acc.id, { force: true });
  console.log('PASS: running foreground tasks also hand over their live page while blocking further automated actions.');

  const openingJob = store.createJob({ contentType: 'article', status: 'running', items: [{ accountId: acc.id, status: 'running' }] });
  const normalLaunch = chromium.launchPersistentContext;
  let releaseLaunch, notifyLaunch;
  const launchGate = new Promise(resolve => { releaseLaunch = resolve; });
  const launchStarted = new Promise(resolve => { notifyLaunch = resolve; });
  chromium.launchPersistentContext = async (...args) => {
    notifyLaunch(); await launchGate;
    return normalLaunch(...args);
  };
  try {
    const openingWorker = control.run(openingJob.id, acc.id, () => browser.open(acc, { background: true, url: base + '/editor' })).catch(error => error);
    await launchStarted;
    const earlyTakeover = service.takeover(openingJob.id, acc.id);
    releaseLaunch();
    const earlyResult = await earlyTakeover;
    assert.match((await openingWorker).message, /人工接管/);
    assert.equal(earlyResult.actualMode, 'headed');
    assert.equal(browser.sessions.get(acc.id).background, false);
    assert.equal(store.getJob(openingJob.id).items[0].manualTakeover.state, 'active');
    await browser.close(acc.id, { force: true });
  } finally { releaseLaunch(); chromium.launchPersistentContext = normalLaunch; }
  console.log('PASS: takeover during browser startup cancels the queued automatic worker and opens its manual foreground window.');

  const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
  const pick = name => { const start = source.indexOf('async function ' + name + '('); return source.slice(start, source.indexOf('\n}\n', start) + 2); };
  const calls = [], messages = [];
  const sandbox = { AbortSignal, encodeURIComponent, S: { distJobId: 'different' },
    api: async (url, opts) => { calls.push({ url, opts }); return { detail: 'opened', job: {} }; },
    toast: message => messages.push(message), renderDistJob: () => { throw Error('Wrong task must not be rendered'); } };
  vm.runInNewContext(pick('takeoverDistItem'), sandbox);
  const button = { dataset: { takeover: 'account/a', takeoverJob: 'job/b' }, disabled: false };
  await sandbox.takeoverDistItem(button);
  assert.equal(calls[0].url, '/api/jobs/job%2Fb/items/account%2Fa/takeover');
  assert.equal(calls[0].opts.method, 'POST'); assert.equal(button.disabled, false);
  assert.match(source, /data-takeover-job="\$\{esc\(job.id\)\}"/);
  assert.match(source, /\['distJobTable', 'historyJobTable'\]/);
  console.log('PASS: current/history takeover button uses its own job/account IDs, disables during request, and never retries or confirms publishing.');

  const summaryStart = source.indexOf('function validationSummaryOf(');
  vm.runInNewContext(source.slice(summaryStart, source.indexOf('\n}\n', summaryStart) + 2), sandbox);
  const partial = sandbox.validationSummaryOf({ status: 'pass', counts: { total: 2, pass: 1, unverified: 1 } });
  assert.equal(partial.cls, 'pill-warn'); assert.match(partial.text, /部分通过/); assert.match(partial.title, /1 项未验证/);
  const all = sandbox.validationSummaryOf({ status: 'pass', counts: { total: 2, pass: 2 } });
  assert.equal(all.cls, 'pill-ok');
  const skipped = sandbox.validationSummaryOf({ status: 'pass', counts: { total: 2, pass: 1, skip: 1 } });
  assert.match(skipped.text, /不适用/);
  console.log('PASS: partial optional checks no longer display as all passed; unverified and inapplicable checks are distinguished.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await browser.closeAll(); store.flush();
  await new Promise(resolve => server.close(resolve));
  const absolute = path.resolve(temp);
  assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(absolute).startsWith('ah-takeover-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
