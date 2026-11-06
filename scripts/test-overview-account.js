'use strict';
// Runs against a dedicated fixture directory; never touches the live accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright-core');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR to a scratch directory');
process.env.AH_DATA_DIR = fs.mkdtempSync(path.join(process.env.AH_TEST_DATA_DIR, 'account-hub-test-'));
const store = require('../lib/store');
const { buildFingerprint } = require('../lib/fingerprint');
const account = store.createAccount({ platform: 'xiaohongshu', nickname: 'Old alias', fingerprint: buildFingerprint('regression') });
store.updateAccount(account.id, { platformProfile: { name: 'Platform nickname', avatar: '', id: '123' } });
assert.equal(account.nickname, 'Platform nickname');
store.updateAccount(account.id, { platformProfile: { name: '', id: '123' } });
assert.equal(account.platformProfile.name, 'Platform nickname');
store.upsertContents(account.id, account.platform, [{ extId: 'fixture-post', title: 'Overview detail fixture', publishedAt: new Date().toISOString(), url: 'https://www.xiaohongshu.com/explore/fixture', shareUrl: 'https://www.xiaohongshu.com/explore/saved-share', stats: { views: 1000, likes: 20, comments: 5, shares: 3, favs: 8 } }], 'live');
const job = store.createJob({ title: 'History fixture', mode: 'submit', status: 'finished', content: { title: 'History fixture' }, items: [{ accountId: account.id, accountName: 'Old alias', platform: 'xiaohongshu', status: 'success', shareUrl: 'https://www.xiaohongshu.com/explore/saved-share', shareLink: { status: 'saved' }, steps: [{ name: 'Fixture step', ok: true, detail: 'Completed' }] }] });
store.flush();
const port = 15178;
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..'), env: { ...process.env, AH_PORT: String(port), AH_NO_SEED: '1' }, stdio: 'pipe', windowsHide: true });
let log = '';
server.stdout.on('data', d => { log += d; });
server.stderr.on('data', d => { log += d; });
let browser;
async function request(url, body, method = 'POST') {
 const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
 assert.equal(r.status, 200); return r.json();
}
(async () => {
 try {
  for (let i = 0; i < 80; i++) {
   try { if ((await fetch(base + '/api/meta')).ok) break; } catch {}
   if (i === 79) throw new Error('Server startup failed: ' + log);
   await new Promise(r => setTimeout(r, 100));
  }
  const accounts = await (await fetch(base + '/api/accounts')).json();
  assert.equal(accounts.accounts[0].nickname, 'Platform nickname');
  const grouping = await (await fetch(base + '/api/ip-groups')).json();
  assert.equal(grouping.groupBy, 'account-name');
  assert.equal(grouping.groups[0].name, 'Platform nickname');
  const jobDetail = await (await fetch(base + '/api/jobs/' + job.id)).json();
  assert.equal(jobDetail.job.items[0].accountName, 'Platform nickname');
  const content = await (await fetch(base + '/api/contents')).json();
  assert.equal(content.contents[0].accountName, 'Platform nickname');
  const analytics = await (await fetch(base + '/api/analytics')).json();
  assert.equal(analytics.top[0].accountName, 'Platform nickname');
  const detail = await (await fetch(base + '/api/contents/' + content.contents[0].id)).json();
  assert.equal(detail.content.accountName, 'Platform nickname');
  assert.equal((await fetch(base + '/api/contents/missing')).status, 404);
  const created = await request('/api/accounts', { platform: 'douyin', nickname: 'Ignored alias' });
  assert.match(created.account.nickname, /待同步昵称/);
  const patched = await request('/api/accounts/' + account.id, { nickname: 'Another alias' }, 'PATCH');
  assert.equal(patched.account.nickname, 'Platform nickname');
  console.log('PASS: platform names consistent across APIs; aliases ignored; partial sync preserved');
  browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(base, { waitUntil: 'networkidle' });
  const row = page.locator('#topTable tr[data-content]').first();
  await row.locator('.content-detail-link').click();
  await page.locator('#detailBody .detail-title').waitFor();
  assert.equal(await page.locator('.detail-title').innerText(), 'Overview detail fixture');
  assert.match(await page.locator('#detailBody').innerText(), /Platform nickname/);
  assert.equal(await page.locator('.detail-stat').count(), 5);
  assert.equal(await page.locator('#detailBody a[target="_blank"]').getAttribute('href'), detail.content.shareUrl);
  assert.equal(await page.locator('#detailBody [data-share]').count(), 0);
  assert.match(await page.locator('#detailBody').innerText(), /分享链接已保存到本地/);
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'detail.png') });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#detailMask').isVisible(), false);
  await row.locator('td.num').first().click();
  await page.locator('#detailBody .detail-title').waitFor();
  await page.click('#detailClose');
  await row.focus(); await page.keyboard.press('Enter');
  await page.locator('#detailBody .detail-title').waitFor();
  await page.locator('#detailBody [data-open-account]').click();
  await page.locator('#drawerTitle h2').waitFor();
  assert.equal(await page.locator('#detailMask').isVisible(), false);
  assert.equal(await page.locator('#drawerTitle h2').innerText(), 'Platform nickname');
  await page.keyboard.press('Escape');
  await page.click('[data-view="history"]');
  await page.locator('#distHistory .job-row').first().waitFor();
  assert.equal(await page.locator('#pageTitle').innerText(), '任务历史');
  assert.equal(await page.locator('#view-distribute #distHistory').count(), 0);
  await page.locator('#distHistory .job-row').first().click();
  await page.locator('#historyJobTable .job-table').waitFor();
  assert.equal(await page.locator('#view-history').isVisible(), true);
  assert.match(await page.locator('#historyJobSub').innerText(), /History fixture/);
  assert.equal(await page.locator('#historyJobTable a.link-cell').getAttribute('href'), 'https://www.xiaohongshu.com/explore/saved-share');
  await page.locator('#historyJobTable [data-steps]').click();
  assert.equal(await page.locator('#history-steps-0').isVisible(), true);
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'history.png') });
  await page.click('[data-view="distribute"]');
  assert.equal(await page.locator('#view-history').isVisible(), false);
  await page.click('[data-view="history"]');
  assert.equal(await page.locator('#view-history').isVisible(), true);
  // Simulate the validation in the still-running legacy server before forwarding.
  let legacyChecked = false;
  await page.route('**/api/accounts', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      assert.equal(body.nickname, '今日头条');
      legacyChecked = true;
      if (!body.nickname) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '请填写账号名' }) });
    }
    await route.continue();
  });
  // Creation now auto-opens login; intercept it to keep this regression isolated.
  await page.route('**/api/accounts/*/open', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, reused: false, login: { state: 'logged_out' } }) }));
  await page.click('#btnNewAccount');
  assert.equal(await page.locator('#fNickname').count(), 0);
  await page.click('.pp[data-pp="toutiao"]');
  const response = page.waitForResponse(r => r.url().endsWith('/api/accounts') && r.request().method() === 'POST');
  await page.click('#modalSubmit');
  const result = await (await response).json();
  assert.equal(result.ok, true);
  assert.equal(legacyChecked, true);
  assert.match(result.account.nickname, /今日头条.*待同步昵称/);
  await page.locator('#modalMask.hidden').waitFor({ state: 'attached' });
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'accounts.png') });
  assert.deepEqual(errors, []);
  console.log('PASS: history sidebar/details/steps/share link; creation by platform only compatible with legacy validation; existing detail flow; no JS errors');
 } finally {
  if (browser) await browser.close();
  server.kill();
  await once(server, 'exit');
 }
})().catch(e => { console.error(e); process.exitCode = 1; });
