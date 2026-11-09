'use strict';
// Isolated static server and API fixtures. No Android devices or live data.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');

const app = express();
app.use(express.json());
const platforms = [
  { id: 'douyin', name: '抖音', packageName: 'com.ss.android.ugc.aweme', profileGuide: '进入抖音「我」页面后识别账号。' },
  { id: 'xiaohongshu', name: '小红书', packageName: 'com.xingin.xhs', profileGuide: '进入小红书「我」页面后识别账号。' },
  { id: 'channels', name: '视频号', packageName: 'com.tencent.mm', profileGuide: '进入自己的视频号主页后识别账号。' },
  { id: 'kuaishou', name: '快手', packageName: 'com.smile.gifmaker', profileGuide: '进入快手「我」页面后识别账号。' },
];
const accounts = [
  { id: 'fixture-dy-a', platform: 'douyin', name: '手机测试账号', nickname: '手机测试账号', platformName: '抖音', summary: {}, platformProfile: { name: '手机测试账号' } },
  { id: 'fixture-dy-b', platform: 'douyin', name: '手机测试账号', nickname: '手机测试账号', platformName: '抖音', summary: {}, platformProfile: { name: '手机测试账号' } },
  { id: 'fixture-xhs', platform: 'xiaohongshu', name: '另一个账号', nickname: '另一个账号', platformName: '小红书', summary: {}, platformProfile: { name: '另一个账号' } },
];
const device = { serial: 'USB-Fixture', state: 'unauthorized', model: 'Android 夹具', current: null };
const item = { key: 'inbox:fixture:fixture-dy-a', source: 'inbox', sourceId: 'fixture', accountId: accounts[0].id, accountName: accounts[0].name, platform: 'douyin', contentType: 'video', title: '手机发布 <img src=x onerror=alert(1)>', desc: '这是一条手机发布测试文案', topics: ['测试'], mediaCount: 2, ready: true, issues: [], prepared: false };
const preparations = [];
const calls = [];
let devices = [device];
let statusReads = 0;
let serviceFailure = false;

function matches() { return device.current?.accountId ? [item] : []; }
function ambiguous() {
  return { platform: 'douyin', name: '手机测试账号', platformUid: 'visible-user-id', identityKind: 'platform_uid', confidence: 'high', needsProfile: false, observedAt: new Date().toISOString(), matchStatus: 'ambiguous', candidates: accounts.slice(0, 2).map(({ id, platform, name }) => ({ id, platform, name })) };
}

app.get('/api/phone/status', (_req, res) => {
  statusReads++;
  if (serviceFailure) return res.status(503).json({ ok: false, error: 'USB 服务暂时不可用' });
  res.json({ ok: true, tools: { adb: { available: true, path: 'C:/tools/adb.exe' }, scrcpy: { available: true, path: 'C:/tools/scrcpy.exe' } }, devices, platforms, accounts, bindings: device.current ? [{ serial: device.serial, platform: 'douyin', name: device.current.name, accountId: device.current.accountId, accountName: device.current.accountName }] : [], preparations });
});
app.get('/api/phone/matches', (req, res) => res.json({ ok: true, current: req.query.serial === device.serial ? device.current : null, matches: req.query.serial === device.serial ? matches() : [], reason: '' }));
app.post('/api/phone/:action', (req, res) => {
  calls.push({ action: req.params.action, body: req.body });
  if (req.params.action === 'inspect') {
    device.current = ambiguous();
    return res.json({ ok: true, device, current: device.current, matches: [] });
  }
  if (req.params.action === 'bind') {
    assert.equal(req.body.accountId, accounts[0].id);
    device.current = { ...device.current, accountId: accounts[0].id, accountName: accounts[0].name, matchStatus: 'matched' };
    return res.json({ ok: true, current: device.current, matches: matches() });
  }
  if (req.params.action === 'prepare') {
    assert.equal(req.body.serial, device.serial);
    assert.equal(req.body.contentKey, item.key);
    assert.equal(req.body.force, item.prepared ? true : undefined);
    item.prepared = true;
    const preparation = { id: 'prepared-fixture', serial: device.serial, accountId: accounts[0].id, title: item.title, contentKey: item.key, status: 'prepared', at: new Date().toISOString(), files: [{ name: 'video.mp4', remotePath: '/sdcard/Movies/AccountHub/video.mp4' }] };
    preparations.splice(0, preparations.length, preparation);
    return res.json({ ok: true, preparation, copyText: item.title + '\n\n' + item.desc, matches: matches() });
  }
  if (req.params.action === 'confirm') {
    assert.equal(req.body.preparationId, 'prepared-fixture');
    preparations[0].status = 'confirmed';
    return res.json({ ok: true, preparation: preparations[0], matches: matches() });
  }
  if (req.params.action === 'mirror') device.mirrorRunning = true;
  res.json({ ok: true });
});
app.use('/api', (req, res) => {
  if (req.path === '/meta') return res.json({ ok: true, platforms, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  res.json({ ok: true, items: [], jobs: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
    await context.route('**/*', (route) => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="phone"]');
    await page.waitForFunction(() => document.querySelector('#phoneDevices').textContent.includes('等待手机授权'));
    assert.equal(await page.locator('#pageTitle').innerText(), '手机发布');
    assert.equal(await page.locator('#phoneMirror').isDisabled(), true);
    assert.equal(await page.locator('#phoneInspect').isDisabled(), true);
    assert.equal(calls.length, 0, 'plug-in status must never transfer content or launch a platform');
    console.log('PASS unauthorized device guidance and action guards');

    device.state = 'device';
    await page.click('#phoneRefresh');
    await page.waitForFunction(() => !document.querySelector('#phoneInspect').disabled);
    assert.equal(await page.locator('[data-phone-app]').count(), 4);
    await page.click('[data-phone-app="douyin"]');
    await page.waitForFunction(() => document.querySelector('#phoneNotice').textContent.includes('进入抖音'));
    assert.deepEqual(calls.at(-1), { action: 'open-app', body: { serial: device.serial, platform: 'douyin' } });
    device.mirrorWarning = '投屏控制受限，请在手机设置中允许模拟点击 <img src=x onerror=alert(1)>';
    device.mirrorDiagnostic = 'input_injection_denied';
    await page.click('#phoneRefresh');
    await page.waitForFunction(() => document.querySelector('#phoneSelectedHint').textContent.includes('投屏控制受限'));
    assert.equal(await page.locator('#phoneSelectedHint img').count(), 0, 'mirror diagnostics must render as escaped text');
    assert.match(await page.locator('#phoneNotice').innerText(), /进入抖音/, 'device diagnostics preserve the active setup guidance');
    await page.click('#phoneInspect');
    await page.waitForSelector('#phoneBindAccount');
    assert.match(await page.locator('#phoneBindings').innerText(), /待关联 AccountHub 账号/);
    assert.equal(await page.locator('[data-phone-prepare]').count(), 0, 'ambiguous identity has no transferable content');
    await page.selectOption('#phoneBindAccount', accounts[0].id);
    await page.click('#phoneRefresh');
    await page.waitForFunction(() => !document.querySelector('#phoneRefresh').disabled);
    assert.equal(await page.locator('#phoneBindAccount').inputValue(), accounts[0].id, 'polling preserves an in-progress binding selection');
    await page.click('[data-phone-bind]');
    await page.waitForSelector('[data-phone-prepare]');
    assert.equal(await page.locator('#phoneIdentity').innerText().then((text) => text.includes('已匹配账号')), true);
    assert.equal(await page.locator('#phoneMatches img').count(), 0, 'content titles must be escaped');
    assert.match(await page.locator('#phoneMatches').innerText(), /<img src=x onerror=alert\(1\)>/);
    assert.equal(await page.locator('[data-phone-prepare]').isDisabled(), false);
    assert.equal(calls.filter((call) => call.action === 'prepare').length, 0, 'recognizing and matching never transfers automatically');
    console.log('PASS platform launch, ambiguous identity binding, retained selection and content escaping');

    await page.click('[data-phone-prepare]');
    await page.waitForFunction(() => document.querySelector('[data-phone-confirm]'));
    assert.equal(await page.locator('#phonePreparedPanel').isVisible(), true);
    assert.match(await page.locator('#phonePreparedText').inputValue(), /手机发布测试文案/);
    assert.match(await page.locator('#phonePreparations').innerText(), /\/sdcard\/Movies\/AccountHub\/video.mp4/);
    await page.waitForFunction(() => document.querySelector('[data-phone-prepare]').textContent === '重新传入素材' && !document.querySelector('[data-phone-prepare]').disabled);
    const repeatedTransfer = page.waitForResponse((response) => response.url().endsWith('/api/phone/prepare') && response.request().postDataJSON().force === true);
    await page.click('[data-phone-prepare]');
    await repeatedTransfer;
    await page.waitForFunction(() => !document.querySelector('[data-phone-confirm]').disabled);
    assert.equal(calls.filter((call) => call.action === 'prepare').length, 2, 'prepared content can be transferred again with force true');
    await page.click('[data-phone-confirm]');
    await page.waitForFunction(() => document.querySelector('#phonePreparations').textContent.includes('已记录发布完成'));
    assert.equal(calls.filter((call) => call.action === 'confirm').length, 1);
    console.log('PASS transfer receipt, copy text and explicit completion record');

    serviceFailure = true;
    await page.click('#phoneRefresh');
    await page.waitForFunction(() => document.querySelector('#phoneNotice').textContent.includes('USB 服务暂时不可用'));
    assert.equal(await page.locator('#phoneInspect').isDisabled(), true, 'stale service state disables device operations');
    serviceFailure = false;
    devices = [];
    await page.click('#phoneRefresh');
    await page.waitForFunction(() => document.querySelector('#phoneDevices').textContent.includes('尚未发现手机'));
    assert.equal(await page.locator('[data-phone-prepare]').count(), 0);
    devices = [device];
    await page.click('#phoneRefresh');
    await page.waitForSelector('[data-phone-prepare]');
    assert.match(await page.locator('#phoneBindings').innerText(), /手机测试账号/);
    await page.click('[data-view="accounts"]');
    const readsAtLeave = statusReads;
    await page.waitForTimeout(5300);
    assert.equal(statusReads, readsAtLeave, 'leaving the phone view stops device polling');
    assert.deepEqual(errors, []);
    console.log('PASS failure, disconnect, reconnect and view lifecycle without page errors');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
