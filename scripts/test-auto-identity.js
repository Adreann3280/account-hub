'use strict';
// Intercept all account operations: no real account is added and no platform browser opens.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR');
(async () => {
 const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
 try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  let accounts = [], creates = 0, opens = 0, logins = 0, profiles = 0, loggedIn = false, failOpen = false;
  await page.route('**/api/accounts', async route => {
   if (route.request().method() === 'POST') {
    creates++;
    const body = route.request().postDataJSON();
    assert.equal(body.platform, 'toutiao'); assert.equal(body.nickname, '今日头条');
    const account = { id: 'identity-fixture-' + creates, platform: body.platform, platformName: '今日头条', nickname: body.nickname, group: '默认分组', fingerprintSummary: 'fixture', createdAt: new Date().toISOString(), summary: {}, running: false };
    accounts.unshift(account);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, account }) });
   }
   return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, accounts }) });
  });
  await page.route('**/api/accounts/identity-fixture-*/*', async route => {
   const url = new URL(route.request().url()); const [, , , id, action] = url.pathname.split('/');
   const a = accounts.find(a => a.id === id);
   if (action === 'open') {
    opens++;
    if (failOpen) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Browser unavailable' }) });
    a.running = true;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, reused: false, login: { state: 'logged_out' } }) });
   }
   if (action === 'login') {
    logins++;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, login: { state: loggedIn ? 'logged_in' : 'logged_out' } }) });
   }
   if (action === 'profile') {
    profiles++;
    assert.equal(loggedIn, true);
    const profile = { name: '平台真实昵称', avatar: profiles === 1 ? '' : '/avatars/identity-test.png', id: '123', at: new Date().toISOString() };
    a.platformProfile = profile; a.loginState = 'logged_in';
    // Deliberately keep the old server alias: the UI must prefer platformProfile.name.
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, ...profile }) });
   }
   throw new Error('Unexpected account route: ' + url.pathname);
  });
  await page.route('**/avatars/identity-test.png', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" rx="20" fill="#20a779"/><circle cx="40" cy="30" r="13" fill="white"/><path d="M15 70a25 25 0 0150 0" fill="white"/></svg>' }));
  await page.goto((process.env.AH_TEST_ORIGIN || 'http://127.0.0.1:5178') + '/', { waitUntil: 'networkidle' });
  await page.click('#btnNewAccount'); await page.click('.pp[data-pp="toutiao"]');
  await page.evaluate(() => { submitNewAccount(); submitNewAccount(); });
  await page.waitForFunction(() => document.querySelector('#ipGroups').innerText.includes('等待扫码登录'));
  assert.equal(creates, 1); assert.equal(opens, 1); assert.equal(profiles, 0);
  assert.ok(logins > 0);
  loggedIn = true;
  await page.evaluate(async () => { for (const t of Object.values(S.identitySyncTasks)) t.nextAttemptAt = 0; await syncPendingIdentities(); });
  assert.equal(profiles, 1);
  assert.match(await page.locator('#ipGroups').innerText(), /昵称已同步，头像暂未取得/);
  assert.match(await page.locator('.ip-cell-acc b').first().innerText(), /平台真实昵称/);
  assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem(IDENTITY_SYNC_KEY))).length), 1);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => Object.keys(S.identitySyncTasks).length === 0);
  await page.click('[data-view="accounts"]');
  assert.equal(profiles, 2);
  assert.match(await page.locator('.ip-cell-acc b').first().innerText(), /平台真实昵称/);
  assert.equal(await page.locator('.av-real img').getAttribute('src'), '/avatars/identity-test.png');
  await page.waitForFunction(() => { const image = document.querySelector('.av-real img'); return image && image.complete && image.naturalWidth > 0; });
  assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem(IDENTITY_SYNC_KEY))).length), 0);
  await page.evaluate(() => syncPendingIdentities()); assert.equal(profiles, 2);
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'auto-identity-synced.png') });
  // Opening failure must not be reported as account creation failure.
  failOpen = true; loggedIn = false;
  await page.click('#btnNewAccount'); await page.click('.pp[data-pp="toutiao"]'); await page.click('#modalSubmit');
  await page.waitForFunction(() => document.querySelector('#toasts').innerText.includes('启动失败'));
  assert.equal(creates, 2);
  assert.ok(!(await page.locator('#toasts').innerText()).includes('创建失败'));
  const loginCount = logins;
  await page.evaluate(async () => { for (const t of Object.values(S.identitySyncTasks)) t.nextAttemptAt = 0; await syncPendingIdentities(); });
  assert.equal(logins, loginCount); // Closed windows are not reopened headlessly by polling.
  assert.equal(await page.locator('#modalSubmit').isDisabled(), false);
  accounts = accounts.filter(a => a.id !== 'identity-fixture-2');
  await page.evaluate(async () => { await refreshSilently(); await syncPendingIdentities(); });
  assert.equal(await page.evaluate(() => Object.keys(S.identitySyncTasks).length), 0);
  assert.deepEqual(errors, []);
  console.log('PASS: create once -> open login automatically -> wait for login -> partial identity retries -> reload resumes -> name/avatar displayed -> queue stops; open failure distinct; closed/deleted accounts handled; no real account/browser operations.');
 } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
