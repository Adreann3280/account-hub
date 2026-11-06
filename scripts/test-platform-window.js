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
app.use('/api', (req, res) => {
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
 return { accountIds: JSON.parse(get('accountIds') || '[]'), title: get('title'), desc: get('desc'), mode: get('mode'), contentType: get('contentType'), scheduledAt: get('scheduledAt'), transport: 'multipart' };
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
    return { accountId: id, accountName: a.nickname, platform: a.platform, platformName: a.platformName, manualPublishing: a.platform === 'xiaohongshu', title: '适配标题：' + f.title, desc: a.platform === 'xiaohongshu' ? f.desc + '\n\n#测试' : f.desc, topics: ['测试'], blocked, warnings: blocked ? [{ level: 'error', message: 'Fixture blocked' }] : [], limits: { titleMax: 60, descMax: 2000 }, charCount: {} };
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
  assert.equal(await popup.locator('#sendPreview').isDisabled(), false);
  await page.fill('#distTitle', 'Changed title after preview');
  await popup.screenshot({ path: path.join(output, 'platform-popup.png') });
  await popup.evaluate(() => { document.querySelector('#sendPreview').click(); document.querySelector('#sendPreview').click(); });
  await popup.waitForFunction(() => document.querySelector('#sendPreview').textContent === '任务已提交');
  assert.equal(sends.length, 1); assert.deepEqual(sends[0].accountIds, ['pop-a']);
  assert.equal(sends[0].title, 'Snapshot title'); assert.equal(sends[0].mode, 'submit');
  assert.equal(sends[0].contentType, 'video');
  assert.equal(await popup.locator('#sendPreview').isDisabled(), true);
  await popup.click('#viewTask'); await page.locator('#view-history').waitFor({ state: 'visible' });
  await popup.close();
  console.log('PASS: other-platform popup account scope, immutable snapshot, duplicate-send guard and history linkage.');

  // Manual XHS keeps local previews/copy/download, never sends through any mode.
  await page.click('[data-view="distribute"]');
  await page.click('#btnDistNone'); await page.check('[data-acc="pop-c"]');
  await page.check('input[name="distType"][value="imageText"]');
  await page.setInputFiles('#distImages', { name: 'manual-image.png', mimeType: 'image/png', buffer: png });
  assert.equal(await page.locator('#btnDistRun').isDisabled(), true);
  assert.equal(await page.locator('#distManualPublishing').isVisible(), true);
  assert.match(await page.locator('#distManualPublishing').innerText(), /人工发布/);
  assert.equal(await page.locator('#distModes input:enabled').count(), 0);
  await page.click('#btnDistPreview');
  await page.waitForFunction(() => document.querySelector('#distPreview').textContent.includes('人工发布预览'));
  assert.match(await page.locator('#distPreview').innerText(), /人工发布预览/);
  await page.locator('#distManualPublishing').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, 'platform-main-manual.png') });
  await page.evaluate(() => runDistribute());
  assert.equal(sends.length, 1, 'Main entry must refuse manual XHS even when called directly');
  const imageEvent = page.waitForEvent('popup'); await page.click('#distAccounts [data-platform-window="xiaohongshu"]');
  const image = await imageEvent; await image.waitForLoadState();
  await image.waitForFunction(() => !document.querySelector('#manualPublishingNotice').hidden && document.querySelector('#media img')?.naturalWidth > 0);
  assert.equal(await image.locator('#sendPreview').isDisabled(), true);
  assert.equal(await image.locator('#sendPreview').innerText(), '请手动发布');
  assert.match(await image.locator('#sendHint').innerText(), /不执行上传、填写、发布或定时发送/);
  await image.bringToFront();
  await image.click('#copyTitle');
  await image.waitForFunction(() => document.querySelector('#status').textContent.includes('标题已复制'));
  assert.equal(await image.evaluate(() => navigator.clipboard.readText()), '适配标题：Changed title after preview');
  await image.click('#copyBody');
  await image.waitForFunction(() => document.querySelector('#status').textContent.includes('正文与话题已复制'));
  assert.equal((await image.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), 'Snapshot description\n\n#测试');
  const downloadEvent = image.waitForEvent('download'); await image.locator('#media a[download]').click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), 'manual-image.png');
  assert.deepEqual(fs.readFileSync(await download.path()), png, 'Manual handoff downloads the selected source image');
  await page.evaluate(() => SchedulePicker.setValue('2099-01-01T12:00')); await image.click('#refreshPreview');
  await image.waitForFunction(() => document.querySelector('#previewTitle').textContent.includes('Changed title') && !document.querySelector('#copyTitle').disabled);
  assert.equal(await image.locator('#sendPreview').isDisabled(), true, 'Future schedules cannot enable XHS sends');
  await image.evaluate(() => window.opener.sendDistributionPreview(window));
  assert.equal(sends.length, 1, 'Direct popup bridge calls cannot send manual XHS');
  await image.screenshot({ path: path.join(output, 'platform-popup-manual.png') });
  // A local preview may validate a compressed copy, while manual handoff keeps the source.
  await page.setInputFiles('#distImages', { name: 'large-original.png', mimeType: 'image/png', buffer: Buffer.concat([png, Buffer.alloc(33 * 1048576 - png.length)]) });
  await image.click('#refreshPreview');
  await image.waitForFunction(() => document.querySelector('#manualPublishingNotice').textContent.includes('33.0 MB'));
  assert.match(await image.locator('#manualPublishingNotice').innerText(), /超过当前单张 32 MB 限制，请自行压缩后再手动上传/);
  assert.match(await image.locator('#media').innerText(), /33.0 MB.*下载原图/s);
  assert.equal(await image.locator('#sendPreview').isDisabled(), true);
  // Video handoff includes the actual platform cover selected by the shared routing rule.
  await page.check('input[name="distType"][value="video"]');
  await page.setInputFiles('#distCoverPortrait', { name: 'portrait-cover.png', mimeType: 'image/png', buffer: png });
  await page.setInputFiles('#distCoverLandscape', { name: 'landscape-cover.png', mimeType: 'image/png', buffer: png });
  await image.click('#refreshPreview');
  await image.waitForFunction(() => document.querySelector('#media video') && document.querySelector('#media').textContent.includes('portrait-cover.png'));
  assert.equal(await image.locator('#media a[download]').count(), 2);
  assert.equal(await image.locator('#media a[download="portrait-cover.png"]').count(), 1);
  assert.match(await image.locator('#media').innerText(), /下载原视频/);
  await image.evaluate(() => window.opener.sendDistributionPreview(window));
  assert.equal(sends.length, 1);
  await page.evaluate(() => SchedulePicker.setValue('')); await image.close();
  await page.check('[data-acc="pop-a"]');
  assert.equal(await page.locator('#btnDistRun').isDisabled(), true, 'Mixed selection must clearly require excluding XHS');
  await page.uncheck('[data-acc="pop-c"]');
  assert.equal(await page.locator('#distManualPublishing').isVisible(), false);
  assert.equal(await page.locator('#distModes input:enabled').count(), 3);
  await page.evaluate(() => renderDistJob({ id: 'manual-share', mode: 'submit', status: 'finished', content: {}, items: [{ accountId: 'pop-c', platform: 'xiaohongshu', status: 'need_confirm', shareLink: { status: 'manual' }, steps: [] }] }, 'history'));
  assert.match(await page.locator('#historyJobTable').innerText(), /已停止自动获取分享链接，请在平台手动复制并保存/);
  assert.equal((await page.locator('#historyJobTable').innerText()).includes('正在后台自动获取分享链接'), false);
  console.log('PASS: XHS main/mixed/scheduled/direct sends blocked; local preview, real clipboard copy and source-image download available.');

  // Other-platform articles still refresh, block invalid content and protect uncertain sends.
  await page.check('input[name="distType"][value="article"]');
  await page.fill('#distTitle', 'Article title'); await page.fill('#distDesc', 'Article body');
  const articleEvent = page.waitForEvent('popup'); await page.locator('#distAccounts [data-platform-window="toutiao"]').first().click();
  const article = await articleEvent; await article.waitForLoadState();
  await article.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  assert.equal(await article.locator('#media video').count(), 0);
  await page.fill('#distDesc', 'New article body'); await article.click('#refreshPreview');
  await article.waitForFunction(() => document.querySelector('#previewDesc').textContent === 'New article body');
  blocked = true; await article.click('#refreshPreview');
  await article.locator('#warnings .error').waitFor();
  assert.equal(await article.locator('#sendPreview').isDisabled(), true);
  blocked = false; await article.click('#refreshPreview');
  await article.waitForFunction(() => !document.querySelector('#sendPreview').disabled);
  failSend = true; await article.click('#sendPreview');
  await article.waitForFunction(() => document.querySelector('#sendPreview').textContent === '结果未确认');
  assert.equal(sends.length, 2); assert.deepEqual(sends[1].accountIds, ['pop-a']);
  assert.equal(sends[1].contentType, 'article');
  assert.match(await article.locator('#status').innerText(), /避免重复发布/);
  assert.equal(await article.locator('#refreshPreview').isDisabled(), true);
  await page.evaluate(() => sendDistributionPreview(window)); assert.equal(sends.length, 2);
  assert.equal(sends.some(send => send.accountIds.includes('pop-c')), false);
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

