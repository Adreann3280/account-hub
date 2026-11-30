'use strict';
// Isolated static server and API fixtures. No Android devices or live data.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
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
  { id: 'fixture-dy-c', platform: 'douyin', name: '名称和主页 ID 都不符的账号', nickname: '名称和主页 ID 都不符的账号', platformName: '抖音', summary: {}, platformProfile: { name: '名称和主页 ID 都不符的账号', displayId: 'another-id' } },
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
  return { platform: 'douyin', name: '手机测试账号', platformUid: 'visible-user-id', identityKind: 'platform_uid', confidence: 'high', needsProfile: false, observedAt: new Date().toISOString(), matchStatus: 'ambiguous', candidates: accounts.slice(0, 2).map(({ id, platform, name }) => ({ id, platform, name, matchBasis: 'name', matchBasisLabel: '名称相符' })) };
}

app.get('/api/phone/status', (_req, res) => {
  statusReads++;
  if (serviceFailure) return res.status(503).json({ ok: false, error: 'USB 服务暂时不可用' });
  res.json({ ok: true, tools: { adb: { available: true, path: 'C:/tools/adb.exe' }, scrcpy: { available: true, path: 'C:/tools/scrcpy.exe' } }, devices, platforms, accounts, bindings: device.current ? [{ serial: device.serial, platform: 'douyin', name: device.current.name, accountId: device.current.accountId, accountName: device.current.accountName }] : [], preparations });
});
app.get('/api/phone/matches', (req, res) => res.json({ ok: true, current: req.query.serial === device.serial ? device.current : null, matches: req.query.serial === device.serial ? matches() : [], reason: '' }));
const copyUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })
  .fields([{ name: 'video', maxCount: 1 }, { name: 'images', maxCount: 20 }]);
app.post('/api/phone/copy', copyUpload, (req, res) => {
  const files = Object.fromEntries(Object.entries(req.files || {}).map(([field, rows]) =>
    [field, rows.map((file) => ({ name: file.originalname, size: file.size }))]));
  calls.push({ action: 'copy', body: req.body, files });
  assert.equal(req.body.serial, device.serial);
  assert.equal(req.body.platform, 'douyin');
  assert.equal(req.body.contentType, 'video');
  assert.equal(req.body.title, '操作台手机标题');
  assert.equal(req.body.desc, '操作台手机正文');
  assert.equal(files.video.length, 1, 'copy must upload the workbench video');
  const preparation = { id: 'workbench-fixture', serial: device.serial, platform: 'douyin', source: 'workbench',
    title: req.body.title, status: 'prepared', at: new Date().toISOString(),
    files: [{ name: 'console.mp4', remotePath: '/sdcard/Movies/AccountHub/console.mp4' }] };
  preparations.splice(0, preparations.length, preparation);
  res.json({ ok: true, preparation, copyText: req.body.title + '\n\n' + req.body.desc });
});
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
    assert.ok(['prepared-fixture', 'workbench-fixture'].includes(req.body.preparationId));
    const receipt = preparations.find((row) => row.id === req.body.preparationId);
    receipt.status = 'confirmed';
    return res.json({ ok: true, preparation: receipt, matches: matches() });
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
    // 先在「一键分发」操作台填好标题/文案（不选素材），验证手机发布页会读取同一份内容。
    await page.evaluate(() => {
      const set = (selector, value) => { const el = document.querySelector(selector); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set('#distTitle', '操作台手机标题');
      set('#distDesc', '操作台手机正文');
      set('#distTopics', '手机话题 回归');
    });
    await page.click('[data-view="phone"]');
    await page.waitForFunction(() => document.querySelector('#phoneDevices').textContent.includes('等待手机授权'));
    assert.equal(await page.locator('#pageTitle').innerText(), '手机发布');
    assert.equal(await page.locator('#phoneMirror').isDisabled(), true);
    assert.equal(await page.locator('#phoneInspect').isDisabled(), true);
    assert.equal(calls.length, 0, 'plug-in status must never transfer content or launch a platform');
    await page.waitForFunction(() => document.querySelector('#phoneConsoleSummary').textContent.includes('选择视频'));
    assert.equal(await page.locator('#phoneConsoleCopy').isDisabled(), true, '缺素材时不允许复制到手机');
    // 只放文件、不触发 change：这条用例只验证手机发布页读快照和上传接线，不重复测一键分发的视频探测。
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array([0, 0, 0, 0, 102, 116, 121, 112, 105, 115, 111, 109])], 'console.mp4', { type: 'video/mp4' }));
      document.querySelector('#distVideo').files = transfer.files;
    });
    console.log('PASS workbench snapshot, missing-media guard and file hand-off setup');
    console.log('PASS unauthorized device guidance and action guards');

    device.state = 'device';
    const recoverRequest = page.waitForRequest((request) => request.url().includes('/api/phone/status?recover=1'));
    await page.click('#phoneRefresh');
    await recoverRequest;
    await page.waitForFunction(() => !document.querySelector('#phoneInspect').disabled);
    await page.waitForFunction(() => document.querySelector('#phoneConsoleSummary').textContent.includes('操作台手机标题'));
    assert.match(await page.locator('#phoneConsoleSummary').innerText(), /1 个视频/, '操作台摘要显示已选素材');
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
    assert.equal(await page.locator('#phoneBindAccount option').count(), 3, 'only a placeholder plus name/ID matching candidates are offered');
    assert.doesNotMatch(await page.locator('#phoneBindAccount').innerText(), /名称和主页 ID 都不符的账号/, 'non-matching account is not offered');
    assert.match(await page.locator('#phoneBindAccount').innerText(), /名称相符/);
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

    await page.waitForFunction(() => !document.querySelector('#phoneConsoleCopy').disabled);
    assert.match(await page.locator('#phoneConsoleSummary').innerText(), /1 个视频/, '选好素材后操作台摘要同步显示素材');
    await page.click('#phoneConsoleCopy');
    await page.waitForFunction(() => document.querySelector('#phonePreparedText').value.includes('操作台手机正文'));
    const copyCall = calls.find((call) => call.action === 'copy');
    assert.equal(copyCall.body.platform, 'douyin', '复制时带上用户选择的手机 App');
    assert.deepEqual(JSON.parse(copyCall.body.topics), ['手机话题', '回归'], '话题按手机发布格式随内容一起传入');
    await page.waitForFunction(() => document.querySelector('#phonePreparations').textContent.includes('来自一键分发操作台'));
    assert.equal(copyCall.files.video[0].name, 'console.mp4', '操作台视频经 multipart 上传后传入手机');
    await page.click('[data-phone-confirm="workbench-fixture"]');
    await page.waitForFunction(() => [...document.querySelectorAll('#phonePreparations .phone-preparation')]
      .some((row) => row.textContent.includes('操作台手机标题') && row.textContent.includes('已记录发布完成')));
    assert.equal(calls.filter((call) => call.action === 'confirm').length, 2, '操作台内容发布完成后单独记录');
    console.log('PASS workbench content copied to phone without account binding and recorded');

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
