'use strict';
// Frontend regression on a static fixture server. Never connects to the live service or real accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-dist-picker-'));
process.env.AH_DATA_DIR = isolated;
const output = process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots');
fs.mkdirSync(output, { recursive: true });

const common = { summary: {}, running: false, createdAt: '2026-11-04T00:00:00Z', loginState: 'logged_in' };
let accounts = [
  { id: 'name-douyin-000001', platform: 'douyin', nickname: '旧备注', platformProfile: { name: '星车场' }, group: '汽车一组' },
  { id: 'name-toutiao-000002', platform: 'toutiao', nickname: '旧名称', platformProfile: { name: ' 星车场 ' }, group: '汽车一组', loginState: 'logged_out' },
  { id: 'name-douyin-000003', platform: 'douyin', nickname: '星车场', group: '汽车二组' },
  { id: 'other-red-000004', platform: 'xiaohongshu', nickname: '远行日记', group: '旅行' },
  { id: 'unknown-000005', platform: 'douyin', nickname: '抖音 · 待同步昵称', loginState: 'unknown' },
  { id: 'unknown-000006', platform: 'douyin', nickname: '抖音 · 待同步昵称', loginState: 'unknown' },
  { id: 'escaped-000007', platform: 'toutiao', nickname: '品牌 "A" <&>', group: '特殊分组' },
  { id: 'archived-000008', platform: 'douyin', nickname: '归档账号', archived: true },
  { id: 'deleted-000009', platform: 'douyin', nickname: '删除账号', deleted: true },
].map(a => ({ ...common, ...a, platformName: PLATFORMS.find(p => p.id === a.platform).name }));
const mutations = [];
const previews = [];
const app = express();
app.use('/api', (req, res) => {
  if (req.method !== 'GET') {
    mutations.push(req.path);
    if (req.path === '/distribute/preview') previews.push(req.path);
    return res.json({ ok: true, items: [] });
  }
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { enabled: false, chat: '', running: false } });
  return res.json({ ok: true, items: [], jobs: [], total: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1080 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    await page.locator('#distAccounts input[data-acc]').first().waitFor();
    const ids = () => page.locator('#distAccounts input[data-acc]:checked').evaluateAll(inputs => inputs.map(input => input.dataset.acc).sort());
    const selected = () => page.evaluate(() => S.distAccountIds.slice().sort());
    const group = name => page.locator('#distAccounts .dist-acc-group').filter({ has: page.locator('.dist-acc-group-select b', { hasText: name }) });
    assert.equal(await page.locator('[data-dist-account-mode="name"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 7);
    assert.equal((await ids()).length, 0, 'Nothing is pre-selected: the operator must pick targets explicitly');
    assert.match(await page.locator('#distAccSummary').innerText(), /已选 0 \/ 7/);
    assert.equal(await page.locator('#btnDistNone').isDisabled(), true, 'Clear-all is a no-op until something is selected');
    assert.equal(await page.locator('#distAccounts .dist-acc-group').count(), 5, 'Same-name accounts group; unnamed accounts remain separate');
    assert.equal(await group('星车场').locator('input[data-acc]').count(), 3);
    assert.match(await group('星车场').innerText(), /抖音 · 000001/);
    assert.match(await group('星车场').innerText(), /抖音 · 000003/);
    assert.match(await group('星车场').innerText(), /未登录/);
    assert.match(await page.locator('#distAccounts').innerText(), /登录待检查/);
    assert.equal(await page.locator('#distAccounts script').count(), 0);
    assert.match(await page.locator('#distAccounts').innerText(), /品牌 "A" <&>/);
    console.log('PASS: name grouping, synced nickname priority, stable duplicate identifiers, independent unnamed accounts, login labels, escaped text, archived/deleted exclusion.');

    assert.deepEqual(await selected(), [], 'Initial state is empty, clear-all stays disabled');
    await group('星车场').locator('[data-dist-group-select]').check();
    assert.equal((await selected()).length, 3);
    await page.uncheck('[data-acc="name-douyin-000001"]');
    assert.equal(await group('星车场').locator('[data-dist-group-select]').evaluate(input => input.indeterminate), true);
    assert.match(await group('星车场').locator('[data-dist-group-count]').innerText(), /已选 2\/3/);
    await page.click('[data-dist-account-mode="platform"]');
    assert.equal(await page.locator('#distAccounts .dist-acc-group').count(), 3);
    assert.equal(await group('抖音').locator('[data-dist-group-select]').evaluate(input => input.indeterminate), true);
    assert.equal((await selected()).length, 2);
    await page.click('[data-dist-account-mode="name"]');

    await page.fill('#distAccountSearch', '汽车二组');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 1);
    assert.match(await page.locator('#distAccountFilterSummary').innerText(), /筛选外仍选中 1 个/);
    await group('星车场').locator('[data-dist-group-select]').uncheck();
    assert.deepEqual(await selected(), ['name-toutiao-000002'], 'Group deselection affects visible results only');
    await page.click('#btnDistAll');
    assert.deepEqual(await selected(), ['name-douyin-000003', 'name-toutiao-000002']);
    await page.fill('#distAccountSearch', 'nothing matches');
    assert.match(await page.locator('#distAccounts').innerText(), /没有符合条件/);
    assert.equal(await page.locator('#btnDistAll').isDisabled(), true);
    assert.equal((await selected()).length, 2);
    await page.click('#btnDistResetFilters');
    await page.click('#distPlatformChips [data-dist-platform="xiaohongshu"]');
    await page.click('#btnDistAll');
    assert.equal((await selected()).length, 3);
    await page.click('#btnDistNone');
    assert.deepEqual(await selected(), [], 'Clear all also clears hidden selections');
    await page.click('#btnDistResetFilters');
    await page.fill('#distAccountSearch', '000007');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 1);
    await page.click('#btnDistResetFilters');
    await page.check('[data-acc="name-douyin-000001"]');
    await page.check('[data-acc="other-red-000004"]');
    await page.check('#distAccountsPicked');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 2);
    // Click deliberately: selected-only removes the unchecked input from the DOM.
    await page.click('[data-acc="name-douyin-000001"]');
    assert.deepEqual(await ids(), ['other-red-000004']);
    await page.click('[data-acc="other-red-000004"]');
    assert.match(await page.locator('#distAccounts').innerText(), /没有符合条件/);
    assert.match(await page.locator('#distAccSummary').innerText(), /已选 0 \/ 7/);
    console.log('PASS: group tri-state, grouping switches, search, platform filter, scoped select-all, global clear, hidden selection counts, selected-only live updates.');

    await page.click('#btnDistResetFilters');
    await page.check('[data-acc="name-toutiao-000002"]');
    await page.check('[data-acc="other-red-000004"]');
    accounts.find(a => a.id === 'name-toutiao-000002').platformProfile.name = '新昵称';
    accounts = accounts.filter(a => a.id !== 'other-red-000004');
    accounts.push({ ...common, id: 'new-000010', nickname: '新账号', platform: 'douyin' });
    await page.evaluate(() => refreshSilently());
    assert.deepEqual(await selected(), ['name-toutiao-000002'], 'Refresh prunes deleted targets without selecting new accounts');
    assert.equal(await group('新昵称').locator('input[data-acc]:checked').count(), 1);
    assert.equal(await page.locator('[data-acc="new-000010"]').isChecked(), false);
    const previewTarget = await page.evaluate(() => {
      window.openPlatformWindow = (platform, id) => { window.pickerPreviewTarget = { platform, id }; };
      document.querySelector('[data-preview-account="name-toutiao-000002"]').click();
      return window.pickerPreviewTarget;
    });
    assert.deepEqual(previewTarget, { platform: 'toutiao', id: 'name-toutiao-000002' });

    // 双维筛选：组别 ∩ 平台，搜索与「仅看已选」继续叠加
    await page.fill('#distAccountSearch', 'nothing here');
    await page.check('#distAccountsPicked');
    await page.click('#btnDistResetFilters');
    assert.equal(await page.inputValue('#distAccountSearch'), '');
    assert.equal(await page.locator('#distAccountsPicked').isChecked(), false);
    assert.deepEqual(await selected(), ['name-toutiao-000002'], 'Resetting filters leaves the selection untouched');
    await page.click('#distGroupChips [data-dist-group="汽车一组"]');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 2);
    assert.match(await page.locator('#distGroupChips [data-dist-group="汽车一组"]').innerText(), /汽车一组/);
    await page.click('#distPlatformChips [data-dist-platform="douyin"]');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 1, 'Group and platform filters intersect');
    assert.equal(await page.locator('#distAccounts input[data-acc]').getAttribute('data-acc'), 'name-douyin-000001');
    assert.match(await page.locator('#distAccountFilterSummary').innerText(), /显示 1 \/ 7 个账号 · 结果内已选 0 个 · 筛选外仍选中 1 个/);
    await page.click('#distGroupChips [data-dist-group=""]');
    assert.equal(await page.locator('#distGroupChips [data-dist-group=""]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 5, 'Clearing the group dimension keeps the platform filter');
    await page.click('#distPlatformChips [data-dist-platform=""]');
    assert.equal(await page.locator('#distAccounts input[data-acc]').count(), 7);
    assert.equal(await page.locator('#btnDistResetFilters').isHidden(), true);
    console.log('PASS: group × platform chips intersect, clear-one-dimension keeps the other, reset restores everything.');

    // 按组别：同组账号归组，组头可整组勾选，行内显示平台
    await page.click('[data-dist-account-mode="group"]');
    assert.equal(await page.locator('#distAccounts .dist-acc-group').count(), 4);
    assert.equal(await group('汽车一组').locator('input[data-acc]').count(), 2);
    assert.match(await group('汽车一组').innerText(), /抖音/);
    assert.match(await group('汽车一组').innerText(), /今日头条/);
    await group('汽车一组').locator('[data-dist-group-select]').check();
    assert.deepEqual(await selected(), ['name-douyin-000001', 'name-toutiao-000002']);
    assert.deepEqual(await page.evaluate(() => JSON.parse(buildDistForm(true).get('accountIds')).sort()), ['name-douyin-000001', 'name-toutiao-000002']);
    await page.click('[data-dist-account-mode="name"]');
    console.log('PASS: group mode groups by account group, shows platforms in rows, and selects a whole group.');

    await page.locator('#distAccounts').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'dist-accounts-desktop.png') });
    for (const width of [900, 720]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.locator('#distAccountSearch').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(output, 'dist-accounts-' + width + '.png') });
      const overflow = await page.locator('.dist-acc-toolbar, .dist-accounts, .dist-acc-head').evaluateAll(elements => elements.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => ({ className: el.className, width: el.clientWidth, scrollWidth: el.scrollWidth })));
      assert.deepEqual(overflow, [], 'Account picker should fit width ' + width + ': ' + JSON.stringify(overflow));
    }
    await page.click('#btnDistNone');
    await page.click('#btnDistAll');
    await page.evaluate(() => { S.accounts = []; renderDistAccounts(); });
    assert.deepEqual(await selected(), []);
    assert.match(await page.locator('#distAccounts').innerText(), /还没有可选账号/);
    assert.equal(await page.locator('#btnDistAll').isDisabled(), true);
    assert.deepEqual(errors, []);
    // /distribute/sync-plan 也是 POST 但只做计算查询，不改账号与发布状态
    const readOnlyPosts = new Set(['/distribute/preview', '/distribute/sync-plan', '/tencent-sync/close']);
    assert.equal(mutations.some(p => !readOnlyPosts.has(p)), false, 'No account or publishing mutations: ' + JSON.stringify(mutations));
    console.log('PASS: desktop/narrow layout, empty account state, no JavaScript errors or account/publishing actions. Screenshots: ' + output);
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
