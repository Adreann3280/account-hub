'use strict';
// Isolated HTTP fixtures exercise the embedded and standalone management views.
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');
const { buildFingerprint } = require('../lib/fingerprint');
const accounts = [{ id: 'autohome-fixture', platform: 'autohome', nickname: '汽车之家账号', summary: {} }];
const output = process.env.AH_TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ah-proprietary-ui-'));
fs.mkdirSync(output, { recursive: true });
const mutations = [];
let enabled = true, platformEnabled = false, connected = false;
function payload() {
  return { ok: true, enabled, platforms: [{ id: 'xccqc', name: '星车场', engine: 'xccqc-api',
    proprietaryEnabled: platformEnabled, connected, contentTypes: ['video', 'imageText'],
    credential: { hasEmail: true, hasPassword: true, hasToken: connected },
    account: connected ? { id: 'xccqc-fixture', name: '星车场账号' } : null,
    links: [{ label: '后台首页', url: 'https://admin.xccqc.net/' },
      { label: '视频列表', url: 'https://admin.xccqc.net/#/video/videoList' },
      { label: '资讯列表', url: 'https://admin.xccqc.net/#/Information/informationList' },
      { label: '直播管理', url: '/xccqc-live.html' }] }] };
}
const app = express();
app.use(express.json());
app.use('/api', (req, res) => {
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [] });
  if (req.method === 'POST' && req.path.startsWith('/proprietary/')) {
    mutations.push({ path: req.path, body: req.body });
    if (req.path === '/proprietary/settings') enabled = req.body.enabled;
    if (req.path === '/proprietary/xccqc/enable') platformEnabled = req.body.enabled;
    if (req.path === '/proprietary/xccqc/connect') {
      connected = true;
      accounts.push({ id: 'xccqc-fixture', platform: 'xccqc', nickname: '星车场账号', summary: {},
        fingerprint: buildFingerprint('xccqc-ui-fixture'), createdAt: new Date().toISOString() });
    }
    return res.json(payload());
  }
  if (req.path === '/proprietary') return res.json(payload());
  if (req.method !== 'GET' && req.path !== '/tencent-sync/close') throw Error('Unexpected mutation ' + req.path);
  return res.json({ ok: true, items: [], jobs: [], rows: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin + '/#accounts', { waitUntil: 'domcontentloaded' });
    await page.locator('[data-pp-connect="xccqc"]').waitFor();
    assert.equal(await page.locator('#pageTitle').innerText(), '账号管理');
    assert.equal(await page.locator('.nav a[href="/proprietary.html"]').count(), 0);
    assert.equal(await page.locator('#accountPlatformSettings').getAttribute('open'), '');
    const card = page.locator('#ppPlatforms [data-platform="xccqc"]');
    assert.match(await card.locator('h3').innerText(), /星车场/);
    assert.equal(await card.locator('a[href="/xccqc-live.html"]').count(), 1);
    await page.click('[data-pp-connect="xccqc"]');
    await page.waitForFunction(() => document.querySelector('#platformChips [data-platform="xccqc"]')?.textContent.includes('1'));
    assert.match(await card.innerText(), /星车场账号/);
    assert.equal(mutations.at(-1).path, '/proprietary/xccqc/connect');
    await card.locator('[data-pp-enable="xccqc"]').check();
    await page.waitForFunction(() => document.querySelector('#ppPlatforms .pp-alert.ok'));
    assert.equal(mutations.at(-1).body.enabled, true);
    await page.locator('#accountPlatformSettings .pp-switch').click();
    await page.waitForFunction(() => document.querySelector('#ppSwitchState')?.textContent === '关闭');
    assert.equal(await card.locator('.pp-alert.ok').count(), 0);
    assert.equal(mutations.at(-1).path, '/proprietary/settings');
    assert.equal(mutations.at(-1).body.enabled, false);
    await page.click('#nameGroupDisplay [data-group-display="detail"]');
    await page.locator('[data-act="platform-settings"][data-acc="xccqc-fixture"]').waitFor();
    assert.equal(await page.locator('[data-act="open"][data-acc="xccqc-fixture"]').count(), 0);
    await page.locator('#accountPlatformSettings > summary').click();
    await page.click('[data-act="platform-settings"][data-acc="xccqc-fixture"]');
    assert.equal(await page.locator('#accountPlatformSettings').getAttribute('open'), '');
    assert.match(await page.locator('#platformChips [data-platform="autohome"]').innerText(), /汽车之家/);
    await page.locator('#toasts').evaluate(el => el.replaceChildren());
    await page.screenshot({ path: path.join(output, 'starcar-in-accounts.png'), fullPage: true });
    const legacy = await context.newPage();
    legacy.on('pageerror', e => errors.push(e.message));
    await legacy.goto(origin + '/proprietary.html');
    await legacy.locator('[data-pp-enable="xccqc"]').waitFor();
    assert.equal(await legacy.locator('h1').innerText(), '星车场管理');
    assert.deepEqual(errors, []);
    console.log('PASS starcar management in accounts: correct platform, connect, shared switches, backend links, account refresh, sidebar removal and standalone compatibility. Screenshots ' + output);
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
