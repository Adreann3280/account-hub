'use strict';
// Self-contained UI fixture: no live service, account profiles, or publishing APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-platform-window-'));
process.env.AH_DATA_DIR = isolated;
const output = process.env.AH_TEST_DATA_DIR || isolated;
fs.mkdirSync(output, { recursive: true });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
const accounts = [
 { id: 'pop-a', nickname: '头条账号甲', platform: 'toutiao', platformName: '今日头条' },
 { id: 'pop-b', nickname: '头条账号乙', platform: 'toutiao', platformName: '今日头条' },
 { id: 'pop-c', nickname: '小红书账号', platform: 'xiaohongshu', platformName: '小红书' },
].map(a => ({ ...a, summary: {}, createdAt: new Date().toISOString(), loginState: 'logged_in' }));
const unexpectedMutations = [];
const app = express();
app.use(express.json());
app.use('/api', (req, res) => {
 if (req.method === 'POST' && req.path === '/distribute/sync-plan') {
  const requestedAccountIds = req.body.accountIds || [];
  return res.json({ ok: true, plan: { requestedAccountIds, directAccountIds: requestedAccountIds, covered: [], unknown: [], conflicts: [] } });
 }
 if (req.method !== 'GET' && req.path !== '/tencent-sync/close') unexpectedMutations.push(req.method + ' ' + req.path);
 if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
 if (req.path === '/accounts') return res.json({ ok: true, accounts });
 if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
 if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { enabled: false, chat: '', running: false } });
 return res.json({ ok: true, items: [], jobs: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));
function fields(request) {
 if ((request.headers()['content-type'] || '').includes('application/json')) {
  const body = request.postDataJSON();
  return { ...body, accountIds: Array.isArray(body.accountIds) ? body.accountIds : JSON.parse(body.accountIds || '[]'), transport: 'json' };
 }
 const raw = request.postDataBuffer().toString('utf8');
 const get = name => { const match = raw.match(new RegExp('name="' + name + '"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--')); return match ? match[1] : ''; };
 return { accountIds: JSON.parse(get('accountIds') || '[]'), title: get('title'), desc: get('desc'), mode: get('mode'), goal: get('goal'), executionMode: get('executionMode'), contentType: get('contentType'), scheduledAt: get('scheduledAt'), transport: 'multipart' };
}
(async () => {
 const server = app.listen(0, '127.0.0.1');
 await new Promise(resolve => server.once('listening', resolve));
 const origin = 'http://127.0.0.1:' + server.address().port;
 let browser;
 try {
  browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, acceptDownloads: true });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  const page = await context.newPage();
  page.on('dialog', dialog => dialog.accept());
  const errors = []; context.on('page', p => p.on('pageerror', e => errors.push(e.message))); page.on('pageerror', e => errors.push(e.message));
  const previews = [], sends = [], mediaUploads = []; let blocked = false, failSend = false;
  await context.route('**/api/distribute/media', route => {
   const f = fields(route.request());
   assert.equal(f.transport, 'multipart', 'the media probe uploads files once');
   mediaUploads.push(f);
   return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, mediaId: 'platform-fixture-media-' + mediaUploads.length }) });
  });
  await context.route('**/api/distribute/preview', route => {
   const f = fields(route.request()); previews.push(f);
   if (f.transport === 'json' && f.contentType !== 'article') assert.ok(f.mediaId, 'JSON previews must reference a probed media ID');
   return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, contentType: f.contentType, items: f.accountIds.map(id => {
    const a = accounts.find(a => a.id === id);
    return { accountId: id, accountName: a.nickname, platform: a.platform, platformName: a.platformName, title: '适配标题：' + f.title, desc: a.platform === 'xiaohongshu' ? f.desc + '\n\n#测试' : f.desc, topics: ['测试'], blocked, warnings: blocked ? [{ level: 'error', message: 'Fixture blocked' }] : [], limits: { titleMax: 60, descMax: 2000 }, charCount: {} };
   }) }) });
  });
  await context.route('**/api/distribute/run', async route => {
   const f = fields(route.request()); sends.push(f);
   await new Promise(r => setTimeout(r, 120));
   return route.fulfill({ status: failSend ? 500 : 200, contentType: 'application/json', body: JSON.stringify(failSend ? { ok: false, error: 'Fixture lost response' } : { ok: true, jobId: 'popup-job', scheduledAt: f.scheduledAt || null }) });
  });
  await context.route('**/api/jobs/popup-job', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, job: { id: 'popup-job', status: 'finished', mode: 'submit', content: { title: 'Snapshot title' }, items: [{ accountId: 'pop-a', platform: 'toutiao', accountName: '头条账号甲', status: 'success', message: 'Fixture sent', steps: [] }] } }) }));
  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.click('[data-view="distribute"]');
  await page.locator('#distAccounts [data-platform-window]').first().waitFor();
  await page.click('[data-dist-account-mode="platform"]');
  await page.check('[data-acc="pop-a"]'); await page.check('[data-acc="pop-b"]');
  await page.fill('#distTitle', 'Snapshot title'); await page.fill('#distDesc', 'Snapshot description');
  await page.setInputFiles('#distVideo', { name: 'preview.mp4', mimeType: 'video/mp4', buffer: Buffer.from('fixture video; not a real upload') });
  assert.equal(await page.locator('#distModes input').count(), 2);
  assert.equal(await page.locator('#distBreakAt').count(), 0);
  assert.equal(await page.locator('#distModes').evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length), 2);
  assert.deepEqual(await page.evaluate(() => {
   const form = buildDistForm(true);
   return ['mode', 'goal', 'executionMode'].map(key => form.get(key));
  }), ['fill', 'upload', 'headed']);
  await page.check('input[name="distGoal"][value="submit"]');
  assert.deepEqual(await page.evaluate(() => {
   const form = buildDistForm(true);
   return ['mode', 'goal', 'executionMode'].map(key => form.get(key));
  }), ['submit', 'submit', 'virtual-display']);
  assert.equal(await page.evaluate(() => {
   const first = buildDistForm(false).get('video'), second = buildDistForm(false).get('video');
   return first === second && first === document.querySelector('#distVideo').files[0];
  }), true, 'Chromium FormData preserves the input File identity across preview forms');
  await page.evaluate(() => previewDistribute(true));
  await page.fill('#distDesc', 'Description while editing');
  await page.evaluate(() => previewDistribute(true));
  await page.fill('#distDesc', 'Snapshot description');
  await page.evaluate(() => previewDistribute(true));
  assert.equal(mediaUploads.length, 1, 'text-only edits must reuse the media probe');
  assert.ok(previews.filter(p => p.transport === 'json').length >= 3, 'main window previews use JSON');
  const popupEvent = page.waitForEvent('popup');
  await page.locator('#distAccounts [data-platform-window="toutiao"]').first().click();
  const popup = await popupEvent; await popup.waitForLoadState();
  await popup.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  assert.equal(await popup.locator('#platformName').innerText(), '今日头条');
  assert.equal(await popup.locator('#accounts input').count(), 2);
  assert.equal(await popup.locator('#accounts input:checked').count(), 2);
  assert.equal(await popup.locator('#media video').count(), 1);
  assert.match(await popup.locator('#media video').getAttribute('src'), /^blob:/);
  assert.match(await popup.locator('#previewTitle').innerText(), /适配标题：Snapshot title/);
  assert.equal(sends.length, 0);
  assert.ok(previews.some(p => p.accountIds.length === 2 && p.accountIds.every(id => id !== 'pop-c')));
  assert.ok(previews.some(p => p.transport === 'multipart'), 'platform popup still supports multipart snapshot previews');
  await popup.uncheck('#accounts input[value="pop-b"]');
  await popup.uncheck('#accounts input[value="pop-a"]');
  assert.equal(await popup.locator('#sendPreview').isDisabled(), true);
  await popup.check('#accounts input[value="pop-a"]');
  // 同步计划是异步核对的：等它落地再看按钮，别和 500ms 渲染赛跑
  await popup.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  assert.equal(await popup.locator('#sendPreview').isDisabled(), false);
  await page.fill('#distTitle', 'Changed title after preview');
  await page.check('input[name="distGoal"][value="upload"]');
  assert.match(await popup.locator('#sendScope').innerText(), /后台全自动上传/);
  await popup.screenshot({ path: path.join(output, 'platform-popup.png') });
  await popup.evaluate(() => { document.querySelector('#sendPreview').click(); document.querySelector('#sendPreview').click(); });
  await popup.waitForFunction(() => document.querySelector('#sendPreview').textContent === '任务已提交');
  assert.equal(sends.length, 1); assert.deepEqual(sends[0].accountIds, ['pop-a']);
  assert.equal(sends[0].title, 'Snapshot title'); assert.equal(sends[0].mode, 'submit');
  assert.equal(sends[0].goal, 'submit'); assert.equal(sends[0].executionMode, 'virtual-display');
  assert.equal(sends[0].contentType, 'video');
  assert.equal(await popup.locator('#sendPreview').isDisabled(), true);
  await popup.click('#viewTask'); await page.locator('#view-history').waitFor({ state: 'visible' });
  await popup.close();
  console.log('PASS: other-platform popup account scope, immutable snapshot, duplicate-send guard and history linkage.');

  // XHS runs the normal auto-publish chain again: main entry previews and submits, popup sends.
  await page.click('[data-view="distribute"]');
  await page.check('input[name="distGoal"][value="submit"]');
  await page.click('#btnDistNone'); await page.check('[data-acc="pop-c"]');
  await page.check('input[name="distType"][value="imageText"]');
  await page.setInputFiles('#distImages', { name: 'xhs-image.png', mimeType: 'image/png', buffer: png });
  assert.equal(await page.locator('#btnDistRun').isDisabled(), false, 'XHS must be dispatchable from the main entry again');
  assert.equal(await page.locator('#distManualPublishing').isVisible(), false, 'the manual-publishing notice block must be gone');
  assert.equal(await page.locator('#distModes input:enabled').count(), 2, 'both execution modes must stay selectable for XHS');
  await page.click('#btnDistPreview');
  await page.waitForFunction(() => document.querySelector('#distPreview').textContent.includes('Changed title after preview'));
  assert.equal(/人工发布/.test(await page.locator('#distPreview').innerText()), false, 'the preview card may not claim manual publishing any more');
  await page.screenshot({ path: path.join(output, 'platform-main-xhs-auto.png') });
  const xhsMainSend = sends.length;
  await page.evaluate(() => runDistribute());
  assert.equal(sends.length, xhsMainSend + 1, 'Main entry must actually submit the XHS task now');
  assert.deepEqual(sends[sends.length - 1].accountIds, ['pop-c']);
  assert.equal(sends[sends.length - 1].contentType, 'imageText');
  assert.equal(sends[sends.length - 1].executionMode, 'virtual-display');
  const imageEvent = page.waitForEvent('popup'); await page.click('#distAccounts [data-platform-window="xiaohongshu"]');
  const image = await imageEvent; await image.waitForLoadState();
  await image.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  assert.equal(await image.locator('#sendPreview').isDisabled(), false, 'XHS popup must be able to send');
  assert.equal(await image.locator('#sendPreview').innerText(), '发送');
  assert.equal(/请手动发布|不执行上传、填写、发布/.test(await image.locator('#sendHint').innerText()), false, 'the hint must describe a normal automated send');
  assert.equal(await image.locator('#manualPublishingNotice').isVisible(), false);
  assert.match(await image.locator('#previewTitle').innerText(), /适配标题：Changed title after preview/);
  // A future schedule is a normal scheduled send now, not a dead end.
  await page.evaluate(() => SchedulePicker.setValue('2099-01-01T12:00')); await image.click('#refreshPreview');
  await image.waitForFunction(() => document.querySelector('#sendPreview').textContent === '定时发送' && !document.querySelector('#sendPreview').disabled);
  assert.equal(await image.locator('#sendPreview').isDisabled(), false, 'a future schedule must not disable XHS sends');
  await page.evaluate(() => SchedulePicker.setValue('')); await image.click('#refreshPreview');
  await image.waitForFunction(() => document.querySelector('#sendPreview').textContent === '发送' && !document.querySelector('#sendPreview').disabled);
  await image.screenshot({ path: path.join(output, 'platform-popup-xhs-auto.png') });
  const imageSend = sends.length;
  await image.click('#sendPreview');
  await image.waitForFunction(() => document.querySelector('#sendPreview').textContent === '任务已提交');
  assert.equal(sends.length, imageSend + 1, 'the XHS popup must submit through the normal path');
  assert.deepEqual(sends[sends.length - 1].accountIds, ['pop-c']);
  assert.equal(sends[sends.length - 1].mode, 'submit');
  await image.evaluate(() => window.opener.sendDistributionPreview(window));
  assert.equal(sends.length, imageSend + 1, 'a sent preview may never resend through the direct bridge');
  // Reopening after a send shows the video cover the shared routing rule actually hands over.
  await image.close();
  await page.check('input[name="distType"][value="video"]');
  await page.setInputFiles('#distCoverPortrait', { name: 'portrait-cover.png', mimeType: 'image/png', buffer: png });
  await page.setInputFiles('#distCoverLandscape', { name: 'landscape-cover.png', mimeType: 'image/png', buffer: png });
  const videoEvent = page.waitForEvent('popup'); await page.click('#distAccounts [data-platform-window="xiaohongshu"]');
  const xhsVideo = await videoEvent; await xhsVideo.waitForLoadState();
  await xhsVideo.waitForFunction(() => document.querySelector('#media video') && document.querySelector('#media').textContent.includes('portrait-cover.png'));
  assert.match(await xhsVideo.locator('#media').innerText(), /portrait-cover\.png/, 'the portrait cover must be the one XHS receives');
  assert.equal(/请手动发布|不执行上传、填写、发布/.test(await xhsVideo.locator('#sendHint').innerText()), false);
  assert.equal(await xhsVideo.locator('#manualPublishingNotice').isVisible(), false);
  await xhsVideo.close();
  // 回到图文形态再验混合勾选：视频封面是 1×1 夹具，媒体规格本来就会拦住它
  await page.check('input[name="distType"][value="imageText"]');
  await page.check('[data-acc="pop-a"]');
  await page.waitForFunction(() => !document.querySelector('#btnDistRun').disabled, null, { timeout: 5000 });
  assert.equal(await page.locator('#btnDistRun').isDisabled(), false, 'XHS can now be dispatched together with other platforms');
  await page.uncheck('[data-acc="pop-c"]');
  assert.equal(await page.locator('#distManualPublishing').isVisible(), false);
  assert.equal(await page.locator('#distModes input:enabled').count(), 2);
  // Legacy rows keep their terminal shareLink state instead of being re-queued for auto fetch.
  await page.evaluate(() => renderDistJob({ id: 'legacy-share', mode: 'submit', status: 'finished', content: {}, items: [{ accountId: 'pop-c', platform: 'xiaohongshu', status: 'need_confirm', shareLink: { status: 'manual' }, steps: [] }] }, 'history'));
  assert.equal((await page.locator('#historyJobTable').innerText()).includes('正在后台自动获取分享链接'), false, 'legacy manual share rows must not be resurrected as auto fetch');
  console.log('PASS: XHS dispatches from the main entry and from its popup, keeps future schedules sendable, and leaves legacy manual share rows terminal.');

  // Foreground uploads use the same mapping from both normal entry points.
  await page.check('input[name="distGoal"][value="upload"]');
  const frontMainSend = sends.length;
  await page.evaluate(() => runDistribute());
  assert.equal(sends.length, frontMainSend + 1);
  assert.equal(sends.at(-1).mode, 'fill');
  assert.equal(sends.at(-1).goal, 'upload');
  assert.equal(sends.at(-1).executionMode, 'headed');
  const frontEvent = page.waitForEvent('popup');
  await page.locator('#distAccounts [data-platform-window="toutiao"]').first().click();
  const front = await frontEvent; await front.waitForLoadState();
  await front.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  assert.match(await front.locator('#sendScope').innerText(), /前台上传（自己确认）/);
  await page.check('input[name="distGoal"][value="submit"]');
  await front.click('#sendPreview');
  await front.waitForFunction(() => document.querySelector('#sendPreview').textContent === '任务已提交');
  assert.equal(sends.at(-1).mode, 'fill');
  assert.equal(sends.at(-1).goal, 'upload');
  assert.equal(sends.at(-1).executionMode, 'headed');
  await front.close();
  await page.evaluate(() => setDistGoal('preview'));
  assert.equal(await page.locator('input[name="distGoal"]:checked').inputValue(), 'upload', 'old preview drafts migrate to foreground upload');
  await page.check('input[name="distGoal"][value="submit"]');
  console.log('PASS: exactly two execution choices map to headed fill and virtual-display submit, including immutable popup snapshots and legacy draft mapping.');

  const takeoverJob = { id: 'takeover-fixture', status: 'running', mode: 'submit', goal: 'submit', executionMode: 'virtual-display',
   content: {}, items: [{ accountId: 'pop-a', accountName: '头条账号甲', platform: 'toutiao', status: 'running', currentStep: '上传', steps: [] }] };
  const takeoverRequests = [];
  const takenJob = { ...takeoverJob, status: 'finished', items: [{ ...takeoverJob.items[0], status: 'need_confirm', manualTakeover: { state: 'active' } }] };
  await context.route('**/api/jobs/takeover-fixture', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, job: takenJob }) }));
  await context.route('**/api/jobs/takeover-fixture/items/pop-a/takeover', route => {
   takeoverRequests.push(route.request().method());
   return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, preserved: true,
    detail: '当前窗口已调到前台，上传和编辑状态已保留' }) });
  });
  await page.evaluate(job => { stopDistPoll(); S.distJobId = job.id; S.distJob = job; renderDistJob(job); }, takeoverJob);
  const takeoverButton = page.locator('#distJobTable [data-takeover="pop-a"]');
  assert.equal(await takeoverButton.innerText(), '接管到前台');
  assert.equal(await takeoverButton.isEnabled(), true);
  await takeoverButton.click();
  await page.waitForFunction(() => document.querySelector('#distJobTable [data-takeover="pop-a"]')?.textContent === '打开接管窗口');
  assert.deepEqual(takeoverRequests, ['POST']);
  await page.locator('#distModes').screenshot({ path: path.join(output, 'distribution-execution-modes.png') });
  console.log('PASS: running-task takeover stays available and calls the selected job/account endpoint.');

  // Other-platform articles still refresh, block invalid content and protect uncertain sends.
  await page.check('input[name="distType"][value="article"]');
  await page.fill('#distTitle', 'Article title'); await page.fill('#distArticlePreview', 'Article body');
  const articleEvent = page.waitForEvent('popup'); await page.locator('#distAccounts [data-platform-window="toutiao"]').first().click();
  const article = await articleEvent; await article.waitForLoadState();
  await article.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  assert.equal(await article.locator('#media video').count(), 0);
  await page.fill('#distArticlePreview', 'New article body'); await article.click('#refreshPreview');
  await article.waitForFunction(() => document.querySelector('#previewDesc').textContent.trim() === 'New article body');
  blocked = true; await article.click('#refreshPreview');
  await article.locator('#warnings .error').waitFor();
  assert.equal(await article.locator('#sendPreview').isDisabled(), true);
  blocked = false; await article.click('#refreshPreview');
  await article.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  const articleSend = sends.length;
  failSend = true; await article.click('#sendPreview');
  await article.waitForFunction(() => document.querySelector('#sendPreview').textContent === '结果未确认');
  assert.equal(sends.length, articleSend + 1);
  assert.deepEqual(sends[sends.length - 1].accountIds, ['pop-a']);
  assert.equal(sends[sends.length - 1].contentType, 'article');
  assert.equal(sends[sends.length - 1].accountIds.includes('pop-c'), false, 'the article send may never drag the unselected XHS account in');
  assert.match(await article.locator('#status').innerText(), /避免重复发布/);
  assert.equal(await article.locator('#refreshPreview').isDisabled(), true);
  await page.evaluate(() => sendDistributionPreview(window)); assert.equal(sends.length, articleSend + 1);
  assert.deepEqual(unexpectedMutations, []);
  assert.deepEqual(errors, []);
  console.log('PASS: article refresh, blocked adaptations, uncertain-send guard, unregistered-window rejection; all APIs are local fixtures.');
 } finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
  const target = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
  assert.ok(target.startsWith(temporaryRoot) && path.basename(target).startsWith('ah-platform-window-'));
  fs.rmSync(target, { recursive: true, force: true });
 }
})().catch(error => { console.error(error); process.exitCode = 1; });

