'use strict';
// Local HTTP fixtures only. No live accounts or publishing endpoints are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');
const { buildFingerprint } = require('../lib/fingerprint');
const output = process.env.AH_TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ah-qctt-ui-'));
fs.mkdirSync(output, { recursive: true });
const accounts = [{ id: 'autohome-1', platform: 'autohome', platformName: '汽车之家',
  nickname: '汽车之家账号', summary: {}, createdAt: new Date().toISOString() }];
const opens = [], saves = [], unexpected = [];
const app = express();
app.use(express.json());
app.use('/api', (req, res) => {
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [] });
  if (req.path === '/accounts' && req.method === 'POST') {
    assert.equal(req.body.platform, 'qctt');
    const account = { id: 'qctt-' + (accounts.filter(a => a.platform === 'qctt').length + 1), platform: 'qctt', platformName: '汽车头条',
      nickname: '汽车头条 · 待同步昵称', group: req.body.group, note: req.body.note, summary: {},
      fingerprint: buildFingerprint('qctt-ui-' + accounts.length), createdAt: new Date().toISOString() };
    accounts.push(account); return res.json({ ok: true, account });
  }
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  const match = req.path.match(/^\/accounts\/(qctt-\d+)(?:\/(open|close))?$/);
  if (match) {
    const account = accounts.find(a => a.id === match[1]);
    if (match[2] === 'open') {
      opens.push({ id: account.id, body: req.body }); account.running = true;
      return res.json({ ok: true, login: { state: 'unknown' }, navigation: req.body.entry ? { requiresLogin: true } : undefined });
    }
    if (match[2] === 'close') { account.running = false; return res.json({ ok: true }); }
    if (req.method === 'PATCH') { saves.push({ id: account.id, body: req.body }); Object.assign(account, req.body); }
    return res.json({ ok: true, account, contents: [], metrics: [] });
  }
  if (req.path === '/accounts/home-links') return res.json({ ok: true, rows: [] });
  if (req.method !== 'GET' && req.path !== '/tencent-sync/close') unexpected.push(req.method + ' ' + req.path);
  return res.json({ ok: true, items: [], jobs: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin);
    await page.click('[data-view="accounts"]');
    assert.equal(await page.locator('.nav [data-view="qctt"], .nav [data-view="autohome"]').count(), 0);
    await page.locator('#platformChips [data-platform="autohome"]').waitFor();
    await page.click('#nameGroupDisplay [data-group-display="detail"]');
    await page.click('#btnNewAccount');
    await page.click('#platformPick [data-pp="qctt"]');
    assert.ok((await page.locator('#platformPick .active').getAttribute('data-pp')) === 'qctt');
    await page.fill('#fGroup', '汽车媒体');
    await page.fill('#fNote', '车评账号甲');
    await page.click('#modalSubmit');
    const creator = page.locator('[data-act="creator"][data-acc="qctt-1"]');
    await creator.waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-act="creator"]:disabled'));
    assert.equal(await page.locator('#pageTitle').innerText(), '账号管理');
    await page.click('#platformChips [data-platform="qctt"]');
    await creator.click();
    await page.waitForFunction(() => !document.querySelector('[data-act="creator"]:disabled'));
    assert.deepEqual(opens.at(-1), { id: 'qctt-1', body: { entry: 'creator' } });
    await page.click('[data-act="detail"][data-acc="qctt-1"]:visible');
    await page.locator('[data-account-settings="qctt-1"]').waitFor();
    await page.click('[data-drawer="login-page"]');
    await page.waitForFunction(() => !document.querySelector('[data-act="creator"]:disabled'));
    assert.deepEqual(opens.at(-1).body, { entry: 'login' });
    const form = page.locator('[data-account-settings="qctt-1"]');
    await form.locator('[name="note"]').fill('车评账号乙 <测试>');
    await form.locator('[name="group"]').fill('试驾组');
    await form.getByRole('button', { name: '保存设置', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#drawerTitle .card-sub')?.textContent.includes('试驾组'));
    assert.deepEqual(saves.at(-1), { id: 'qctt-1', body: { group: '试驾组', note: '车评账号乙 <测试>' } });
    await page.locator('[data-drawer="creator"]').waitFor();
    await page.click('#drawerClose');
    await page.fill('#accountSearch', '车评账号乙');
    assert.equal(await creator.count(), 1);
    await page.fill('#accountSearch', '无匹配');
    assert.equal(await creator.count(), 0);
    await page.fill('#accountSearch', '');
    await page.click('[data-act="close"][data-acc="qctt-1"]');
    await page.locator('[data-act="open"][data-acc="qctt-1"]').waitFor();
    await page.click('#platformChips [data-platform=""]');
    await page.locator('#toasts').evaluate(el => el.replaceChildren());
    await page.screenshot({ path: path.join(output, 'qctt-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 960, height: 800 });
    assert.equal(await page.locator('#view-accounts').isVisible(), true);
    await page.screenshot({ path: path.join(output, 'qctt-compact.png'), fullPage: true });
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    console.log('PASS qctt UI: existing account-management view, platform picker, create/login/creator entry, drawer settings, search, close and no extra sidebar menu. Screenshots ' + output);
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
