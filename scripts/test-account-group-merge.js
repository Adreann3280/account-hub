'use strict';

// Real drag-and-drop and the production merge route with a disposable store.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');
const { groupAccountsByName } = require('../public/account-groups');

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-account-group-merge-'));
process.env.AH_DATA_DIR = isolated;
const store = require('../lib/store');
const output = process.env.AH_TEST_DATA_DIR || isolated;
fs.mkdirSync(output, { recursive: true });
const makeAccount = (id, name, platform) => ({ id, nickname: name, platform,
  platformName: PLATFORMS.find(item => item.id === platform).name, group: '测试自选分组',
  platformProfile: { name, id: 'fixture-' + id }, summary: {}, running: false,
  createdAt: '2026-11-01T00:00:00Z', loginState: 'logged_in' });
const fixture = [makeAccount('alpha-tt', '测试甲', 'toutiao'), makeAccount('alpha-xhs', '测试甲', 'xiaohongshu'),
  makeAccount('beta-tt', '测试乙', 'toutiao'), makeAccount('beta-dy', '测试乙', 'douyin'),
  makeAccount('gamma-tt', '品牌 "A" <&>', 'toutiao'),
  { ...makeAccount('unknown', '', 'douyin'), nickname: '抖音 · 待同步昵称' }];
const reset = () => { store.load().accounts = structuredClone(fixture); store.flush(); };
const snapshot = name => {
  const group = groupAccountsByName(store.listAccounts()).find(item => item.name === name);
  return { key: group.key, name: group.name, accountIds: group.accounts.map(account => account.id) };
};

function verifyStore() {
  reset();
  const source = snapshot('测试甲'), target = snapshot('测试乙');
  const request = { source, target, name: source.name };
  const merged = store.mergeAccountNameGroups(request);
  assert.equal(merged.count, 4);
  assert.equal(merged.isManual, true);
  assert.equal(store.mergeAccountNameGroups(request).count, 4, 'Repeated submission is idempotent');
  assert.equal(groupAccountsByName(JSON.parse(fs.readFileSync(store.DB_FILE)).accounts).length, 3);
  assert.deepEqual(store.load().accounts.map(({ nameGroup, ...account }) => account), fixture, 'Only group metadata changes');
  store.updateAccount('beta-tt', { platformProfile: { name: '同步后的昵称' } });
  assert.equal(groupAccountsByName(store.listAccounts()).find(group => group.name === source.name).count, 4);
  const third = snapshot('品牌 "A" <&>');
  const chained = store.mergeAccountNameGroups({ source: snapshot('测试甲'), target: third, name: third.name });
  assert.equal(chained.count, 5, 'A merged group can merge again with a new selected name');

  reset();
  const baseline = JSON.stringify(store.listAccounts());
  for (const request of [{}, { source, target, name: '未提供的名字' }, { source, target: source, name: source.name }]) {
    assert.throws(() => store.mergeAccountNameGroups(request), error => error.status === 400);
  }
  store.load().accounts.push(makeAccount('new-alpha', '测试甲', 'channels'));
  const changed = JSON.stringify(store.listAccounts());
  assert.throws(() => store.mergeAccountNameGroups({ source, target, name: target.name }), error => error.status === 409);
  assert.equal(JSON.stringify(store.listAccounts()), changed, 'Stale membership causes no partial merge');
  reset();
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === store.DB_FILE) throw Object.assign(new Error('Expected fixture write failure'), { code: 'EACCES' });
    return rename(from, to);
  };
  try {
    assert.throws(() => store.mergeAccountNameGroups({ source, target, name: target.name }), /Expected fixture write failure/);
  } finally { fs.renameSync = rename; }
  assert.equal(JSON.stringify(store.listAccounts()), baseline, 'Failed persistence rolls back every member');
  assert.deepEqual(JSON.parse(fs.readFileSync(store.DB_FILE)).accounts, fixture);
  store.flush();
  const unknown = snapshot('待同步昵称 · 抖音');
  assert.equal(store.mergeAccountNameGroups({ source: unknown, target, name: target.name }).count, 3);
  reset();
  const duplicate = { ...structuredClone(fixture[0]), id: 'duplicate-alpha', nameGroup: '手动选择的名称', createdAt: '2026-11-02T00:00:00Z' };
  store.load().accounts.push(duplicate);
  assert.equal(store.mergeDuplicateAccounts(duplicate.id).merged, true);
  assert.equal(store.getAccount('alpha-tt').nameGroup, duplicate.nameGroup, 'Duplicate identity reconciliation retains a manually chosen group');
  console.log('PASS store: persistence, retry, selected names, chained merges, identity refresh, invalid/stale input, rollback and unnamed accounts.');
  reset();
}

(async () => {
  let browser, server;
  try {
    verifyStore();
    const app = express();
    app.use(express.json());
    const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const start = serverSource.indexOf("app.post('/api/account-groups/merge'");
    const end = serverSource.indexOf("app.get('/api/accounts/:id'", start);
    assert.ok(start >= 0 && end > start);
    vm.runInNewContext(serverSource.slice(start, end), { app, store, decorate: account => account });
    const writes = [];
    app.use('/api', (req, res) => {
      if (req.method !== 'GET') {
        if (req.path === '/tencent-sync/close') return res.json({ ok: true });
        writes.push(req.path);
        return res.status(400).json({ ok: false, error: 'Unexpected fixture mutation' });
      }
      if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
      if (req.path === '/accounts') return res.json({ ok: true, accounts: store.listAccounts() });
      if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [] });
      if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { enabled: false, manualOnly: true, running: false } });
      return res.json({ ok: true, items: [], accounts: [], jobs: [], total: 0 });
    });
    app.use(express.static(path.join(__dirname, '../public')));
    app.use((error, req, res, next) => res.status(error.status || 500).json({ ok: false, error: error.message }));
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 } });
    const errors = [], merges = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (request.url() === origin + '/api/account-groups/merge') merges.push(request.postDataJSON());
    });
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    const card = name => page.locator('#ipGroups .ip-group').filter({ has: page.locator('.ip-group-id b', { hasText: name }) });
    const dialog = page.locator('#accountGroupMergeDialog');
    async function openAccounts() {
      await page.click('[data-view="accounts"]');
      await page.locator('[data-account-drag]').first().waitFor();
    }
    async function drag(source, target, position = .5, refresh = false) {
      const handle = card(source).locator('[data-account-drag]');
      await handle.scrollIntoViewIfNeeded();
      const from = await handle.boundingBox();
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + from.width / 2 + 14, from.y + from.height / 2 + 14, { steps: 5 });
      await page.locator('.account-is-dragging').waitFor();
      if (refresh) await page.evaluate(() => refreshSilently());
      await card(target).scrollIntoViewIfNeeded();
      const to = await card(target).boundingBox();
      const x = to.x + to.width * .45, y = to.y + to.height * position;
      await page.mouse.move(x, y, { steps: 18 });
      await page.mouse.move(x + 1, y, { steps: 2 });
      await page.locator('.account-drop-' + (position < .25 ? 'before' : position > .75 ? 'after' : 'merge')).waitFor();
      await page.mouse.up();
    }
    await page.goto(origin, { waitUntil: 'networkidle' });
    await openAccounts();
    const original = JSON.stringify(store.listAccounts());
    await drag('测试甲', '测试乙', .5, true);
    await dialog.waitFor();
    assert.equal(await page.locator('#accountGroupMergeConfirm').isDisabled(), true);
    assert.equal(await page.locator('#accountGroupMergeOptions input:checked').count(), 0);
    assert.match(await dialog.innerText(), /全部 4 个账号/);
    await page.click('#accountGroupMergeCancel');
    assert.equal(merges.length, 0);
    assert.equal(JSON.stringify(store.listAccounts()), original);
    await drag('测试甲', '测试乙');
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#accountGroupMergeDialog').open);
    assert.equal(merges.length, 0);

    // Hidden members of both groups must participate in the confirmation and save.
    await page.click('#platformChips [data-platform="toutiao"]');
    await page.evaluate(() => { S.pickedAccounts.add('alpha-tt'); S.pickedAccounts.add('beta-dy'); savePickedAccounts(); });
    await drag('测试甲', '测试乙');
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /全部 4 个账号/);
    await page.check('#accountGroupMergeOptions input[value="target"]');
    await page.screenshot({ path: path.join(output, 'account-group-merge-dialog.png') });
    await page.click('#accountGroupMergeConfirm');
    await page.waitForFunction(() => !document.querySelector('#accountGroupMergeDialog').open);
    assert.equal(merges.length, 1);
    assert.equal(merges[0].name, '测试乙');
    assert.equal(merges[0].source.accountIds.length, 2);
    assert.equal(merges[0].target.accountIds.length, 2);
    await page.click('#platformChips [data-platform=""]');
    assert.equal(await card('测试乙').locator('.name-group-account').count(), 4);
    assert.equal(await card('测试甲').count(), 0);
    assert.deepEqual(await page.evaluate(() => [...S.pickedAccounts].sort()), ['alpha-tt', 'beta-dy']);
    assert.equal(store.listAccounts().length, fixture.length);
    await page.reload({ waitUntil: 'networkidle' }); await openAccounts();
    assert.equal(await card('测试乙').locator('.name-group-account').count(), 4);

    // Choosing the dragged group's name, safe text rendering, and narrow layout.
    await drag('品牌 "A" <&>', '测试乙');
    await dialog.waitFor();
    await page.check('#accountGroupMergeOptions input[value="source"]');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(output, 'account-group-merge-narrow.png') });
    const bounds = await dialog.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
    await page.click('#accountGroupMergeConfirm');
    await page.waitForFunction(() => !document.querySelector('#accountGroupMergeDialog').open);
    assert.equal(await card('品牌 "A" <&>').locator('.name-group-account').count(), 5);
    await page.screenshot({ path: path.join(output, 'account-group-merge-result.png') });

    // A concurrent change invalidates the snapshot without applying a partial merge.
    reset();
    await page.setViewportSize({ width: 1500, height: 1100 });
    await page.evaluate(() => refreshSilently());
    await drag('测试甲', '测试乙');
    await dialog.waitFor();
    await page.check('#accountGroupMergeOptions input[value="source"]');
    store.load().accounts.push(makeAccount('concurrent', '测试甲', 'channels'));
    await page.click('#accountGroupMergeConfirm');
    await page.waitForFunction(() => document.querySelector('#accountGroupMergeStatus').textContent.includes('已变化'));
    assert.equal(await page.locator('#accountGroupMergeConfirm').isDisabled(), true);
    assert.ok(store.listAccounts().every(account => !account.nameGroup));
    await page.click('#accountGroupMergeCancel');
    await drag('测试甲', '测试乙');
    await page.route('**/api/account-groups/merge', route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '测试保存失败，请重试' }) }));
    await page.check('#accountGroupMergeOptions input[value="target"]');
    await page.click('#accountGroupMergeConfirm');
    await page.waitForFunction(() => document.querySelector('#accountGroupMergeStatus').textContent.includes('保存失败'));
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await page.locator('#accountGroupMergeConfirm').isEnabled(), true);
    await page.unroute('**/api/account-groups/merge');
    await page.click('#accountGroupMergeConfirm');
    await page.waitForFunction(() => !document.querySelector('#accountGroupMergeDialog').open);
    assert.equal(await card('测试乙').locator('.name-group-account').count(), 5);
    reset();
    await page.evaluate(() => refreshSilently());
    await page.click('[data-group-display="detail"]');
    await drag('测试甲', '测试乙');
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /全部 4 个账号/);
    await page.click('#accountGroupMergeCancel');
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
    console.log('PASS UI: native center drop, refresh during drag, explicit name choice, cancel/Escape, filtered full membership, both names, reload, chained merge, narrow layout, conflict, failed save and retry.');
    console.log('Screenshots: ' + output);
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
    store.flush();
    const target = path.resolve(isolated);
    assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('ah-account-group-merge-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
