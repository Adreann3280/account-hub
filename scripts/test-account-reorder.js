'use strict';

// Real frontend and native browser dragging against a disposable localhost fixture.
// No live AccountHub service, account browser, profile, or publishing API is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');
const { groupAccountsByName } = require('../public/account-groups');

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-account-reorder-'));
process.env.AH_DATA_DIR = isolated;
const output = process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots');
fs.mkdirSync(output, { recursive: true });
const ORDER_KEY = 'ah-account-group-order-v1';
const common = { summary: {}, running: false, createdAt: '2026-11-01T00:00:00Z', loginState: 'logged_in' };
const account = (id, name, platform, group = '排序验收') => ({ ...common, id, nickname: name, platform, group,
  platformName: PLATFORMS.find(p => p.id === platform).name, platformProfile: { name, id: 'fixture-' + id } });
let accounts = [account('alpha-tt', '测试甲', 'toutiao'), account('alpha-xhs', '测试甲', 'xiaohongshu'),
  account('beta-tt', '测试乙', 'toutiao'), account('gamma-xhs', '测试丙', 'xiaohongshu', '其他分组'),
  account('delta-tt', '测试丁', 'toutiao'),
  { ...common, id: 'unknown-dy', nickname: '抖音 · 待同步昵称', platform: 'douyin', platformName: '抖音', group: '其他分组' }];
const originalAccounts = JSON.stringify(accounts);
const mutations = [];
const app = express();
app.use('/api', (req, res) => {
  if (req.method !== 'GET') {
    mutations.push(req.path);
    if (req.path === '/tencent-sync/close') return res.json({ ok: true });
    return res.status(400).json({ ok: false, error: 'Fixture refuses account and publishing mutations' });
  }
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { enabled: false, manualOnly: true, running: false } });
  return res.json({ ok: true, items: [], jobs: [], accounts: [], total: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

const moved = (keys, source, target, after = false) => {
  const next = keys.filter(key => key !== source);
  next.splice(next.indexOf(target) + Number(after), 0, source);
  return next;
};

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1400 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const keys = () => page.locator('#ipGroups .ip-group').evaluateAll(cards => cards.map(card => card.dataset.ipgroup));
    const card = key => page.locator('#ipGroups .ip-group[data-ipgroup=' + JSON.stringify(key) + ']');
    const handle = key => card(key).locator('[data-account-drag]');
    const saved = () => page.evaluate(key => localStorage.getItem(key), ORDER_KEY);
    async function openAccounts() {
      await page.click('[data-view="accounts"]');
      await page.locator('#ipGroups .account-drag-handle').first().waitFor();
    }
    async function beginDrag(key) {
      await handle(key).scrollIntoViewIfNeeded();
      const source = await handle(key).boundingBox();
      assert.ok(source, 'Drag handle must be visible');
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
      await page.mouse.down();
      await page.mouse.move(source.x + source.width / 2 + 14, source.y + source.height / 2 + 14, { steps: 5 });
      await page.locator('.account-is-dragging').waitFor();
    }
    async function drag(source, target, after = false, refreshDuringDrag = false) {
      await beginDrag(source);
      if (refreshDuringDrag) await page.evaluate(() => refreshSilently());
      await card(target).scrollIntoViewIfNeeded();
      const destination = await card(target).boundingBox();
      const x = destination.x + destination.width * .45;
      const y = destination.y + destination.height * (after ? .85 : .15);
      await page.mouse.move(x, y, { steps: 18 });
      await page.mouse.move(x + 1, y, { steps: 2 });
      await card(target).locator(after ? 'xpath=self::*[contains(@class,"account-drop-after")]' : 'xpath=self::*[contains(@class,"account-drop-before")]').waitFor();
      await page.mouse.up();
      await page.waitForFunction(() => !document.querySelector('.account-is-dragging, .account-drop-before, .account-drop-after'));
    }

    await page.goto(origin, { waitUntil: 'networkidle' });
    await openAccounts();
    const defaults = groupAccountsByName(accounts).map(group => group.key);
    assert.deepEqual(await keys(), defaults);
    assert.equal(await handle('name:测试甲').getAttribute('draggable'), 'true');
    assert.equal(await page.locator('#btnResetAccountOrder').isDisabled(), true);
    assert.equal(await card('name:测试甲').locator('.name-group-account').count(), 2, 'Same-name platform accounts stay in one card');

    let expected = moved(defaults, defaults.at(-1), defaults[0]);
    await drag(defaults.at(-1), defaults[0], false, true);
    assert.deepEqual(await keys(), expected, 'Native mouse drop before target changes complete card order, even during refresh');
    assert.ok(await saved());
    assert.equal(await page.locator('#btnResetAccountOrder').isDisabled(), false);
    await page.reload({ waitUntil: 'networkidle' }); await openAccounts();
    assert.deepEqual(await keys(), expected, 'Card order survives reload');
    console.log('PASS: actual mouse drag, cross-platform card membership, background refresh during drag, and persisted order after reload.');

    await page.click('#platformChips [data-platform="toutiao"]');
    const visible = await keys();
    assert.equal(visible.length, 3);
    const hidden = expected.filter(key => !visible.includes(key));
    await drag(visible[0], visible.at(-1), true);
    expected = moved(expected, visible[0], visible.at(-1), true);
    await page.click('#platformChips [data-platform=""]');
    assert.deepEqual(await keys(), expected, 'Filtered dragging retains hidden cards and reorders the complete group');
    assert.deepEqual((await keys()).filter(key => hidden.includes(key)), hidden, 'Hidden cards retain their relative order');
    assert.equal(await card('name:测试甲').locator('.name-group-account').count(), 2);
    assert.equal(JSON.stringify(accounts), originalAccounts, 'Sorting must not change account names or group membership');
    console.log('PASS: filtered drag after target preserves hidden cards, their relative order and full same-name group membership.');

    await page.click('[data-group-display="detail"]');
    const selectedId = 'alpha-tt';
    await page.check('input[data-pick="' + selectedId + '"]');
    const pair = expected.slice(0, 2);
    await drag(pair[1], pair[0]); expected = moved(expected, pair[1], pair[0]);
    assert.deepEqual(await keys(), expected);
    assert.equal(await page.locator('input[data-pick="' + selectedId + '"]').isChecked(), true);
    await handle(expected[0]).press('Alt+ArrowDown');
    expected = moved(expected, expected[0], expected[1], true);
    assert.deepEqual(await keys(), expected);
    assert.equal(await handle(expected[1]).evaluate(el => document.activeElement === el), true, 'Keyboard reorder keeps focus on the moved handle');
    await page.click('[data-group-display="compact"]');
    assert.deepEqual(await keys(), expected);

    const beforeCancel = await saved();
    await beginDrag(expected[0]);
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.deepEqual(await keys(), expected); assert.equal(await saved(), beforeCancel);
    assert.equal(await page.locator('.account-is-dragging').count(), 0);
    await beginDrag(expected[0]);
    const outside = await page.locator('#pageTitle').boundingBox();
    await page.mouse.move(outside.x + 10, outside.y + 10, { steps: 15 }); await page.mouse.up();
    assert.deepEqual(await keys(), expected); assert.equal(await saved(), beforeCancel);
    await card(expected[1]).dispatchEvent('drop', { bubbles: true });
    assert.deepEqual(await keys(), expected, 'A foreign drop cannot reorder cards');
    console.log('PASS: detailed and compact views share ordering; checkbox selection/focus persist; keyboard, cancelled, outside and foreign drops are safe.');

    const renamedKey = 'name:测试甲改名';
    const oldIndex = expected.indexOf('name:测试甲');
    accounts = accounts.map(a => a.platformProfile?.name === '测试甲' ? { ...a, nickname: '测试甲改名', platformProfile: { ...a.platformProfile, name: '测试甲改名' } } : a);
    accounts.push(account('new-tt', '新增测试账号', 'toutiao'));
    await page.evaluate(() => refreshSilently());
    expected[oldIndex] = renamedKey; expected.push('name:新增测试账号');
    assert.deepEqual(await keys(), expected, 'Stored account IDs preserve card position after nickname sync and append new cards');
    accounts = accounts.filter(a => a.id !== 'unknown-dy'); expected = expected.filter(key => key !== 'account:unknown-dy');
    await page.evaluate(() => refreshSilently());
    assert.deepEqual(await keys(), expected, 'Deleted accounts disappear without shifting saved card order');
    await page.click('#btnResetAccountOrder');
    const refreshedDefaults = groupAccountsByName(accounts).map(group => group.key);
    assert.deepEqual(await keys(), refreshedDefaults); assert.equal(await saved(), null);
    await page.reload({ waitUntil: 'networkidle' }); await openAccounts();
    assert.deepEqual(await keys(), refreshedDefaults);
    assert.equal(await page.locator('#btnResetAccountOrder').isDisabled(), true);
    console.log('PASS: rename/new/delete reconciliation, reset-to-default and reset persistence.');

    await handle(refreshedDefaults.at(-1)).press('Alt+ArrowUp');
    await page.locator('#view-accounts .toolbar').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'account-reorder.png'), fullPage: true });
    await page.setViewportSize({ width: 720, height: 1100 });
    await page.screenshot({ path: path.join(output, 'account-reorder-narrow.png'), fullPage: true });
    assert.deepEqual(errors, []);
    assert.deepEqual(mutations.filter(route => route !== '/tencent-sync/close'), [], 'Dragging must never call account or publishing mutation APIs');
    console.log('PASS: no JavaScript errors or account/publishing mutations. Screenshots: ' + output);
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    const target = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(target.startsWith(temporaryRoot) && path.basename(target).startsWith('ah-account-reorder-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
