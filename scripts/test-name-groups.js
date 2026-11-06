'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { groupAccountsByName } = require('../public/account-groups');
const ip = require('../lib/ip');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR');
const base = { group: '默认分组', createdAt: new Date().toISOString(), summary: {}, running: false, fingerprintSummary: 'fixture' };
const accounts = [
 { ...base, id: 'group-a', platform: 'toutiao', platformName: '今日头条', nickname: 'Old alias', platformProfile: { name: '星车场' }, egressIp: '1.1.1.1' },
 { ...base, id: 'group-b', platform: 'channels', platformName: '微信视频号', nickname: 'Other alias', platformProfile: { name: '星车场' }, egressIp: '2.2.2.2' },
 { ...base, id: 'group-c', platform: 'douyin', platformName: '抖音', nickname: '另一个账号', egressIp: '1.1.1.1' },
 { ...base, id: 'group-d', platform: 'toutiao', platformName: '今日头条', nickname: '今日头条 · 待同步昵称', egressIp: '1.1.1.1' },
 { ...base, id: 'group-e', platform: 'toutiao', platformName: '今日头条', nickname: '今日头条 · 待同步昵称', egressIp: '1.1.1.1' },
 { ...base, id: 'group-f', platform: 'xiaohongshu', platformName: '小红书', nickname: ' 手填 ', platformProfile: { name: ' 星车场 ' }, egressIp: null },
];
// 分组字段只用于账号页的「分组筛选」，不参与同名归组
accounts[2].group = '品牌一组';
accounts[4].group = '品牌二组';
const before = JSON.stringify(accounts);
const groups = groupAccountsByName(accounts);
assert.equal(groups.length, 4);
assert.equal(groups.find(g => g.name === '星车场').count, 3);
assert.equal(Object.keys(groups.find(g => g.name === '星车场').platforms).length, 3);
assert.equal(groups.filter(g => g.isUnknown).length, 2);
assert.notEqual(groups.find(g => g.name === '星车场').key, groups.find(g => g.name === '另一个账号').key);
assert.equal(JSON.stringify(accounts), before);
assert.deepEqual(ip.groupByAccountName(accounts), groups);
assert.deepEqual(ip.groupByIp(accounts), groups);
const tricky = groupAccountsByName([{ id: 'x', nickname: '__proto__' }, { id: 'y', nickname: '品牌 "A" &' }, { id: 'z', nickname: '品牌 "A" &' }]);
assert.equal(tricky.length, 2); assert.equal(tricky[0].count, 2);
console.log('PASS: same name/different IP merge; different name/same IP split; no IP still groups; synced names win; unnamed separate; no data mutation; API and UI share grouping rule.');
(async () => {
 const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
 try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 1100 } });
  const errors = [], actions = []; let oldApi = 0;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/api/accounts', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, accounts }) }));
  await page.route('**/api/ip-groups', async route => { oldApi++; await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, groups: [] }) }); });
  await page.route('**/api/accounts/*/collect', async route => { actions.push(route.request().url().split('/').slice(-2)[0]); await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true }) }); });
  await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
  await page.click('[data-view="accounts"]');
  // 「按平台」视图已移除：账号页固定展示同名跨平台分组
  assert.equal(await page.locator('#accViewToggle').count(), 0);
  assert.equal(await page.locator('#nameGroupDisplay').isVisible(), true);
  assert.equal(await page.locator('.ip-group').count(), 4);

  // 分组筛选：默认全部分组，多选取并集，与平台筛选/关键词取交集
  const groupChips = page.locator('#groupChips .chip');
  assert.equal(await groupChips.count(), 4);
  assert.match(await page.locator('#groupChips .chip.active').innerText(), /全部分组/);
  await page.click('#groupChips .chip[data-group="品牌一组"]');
  assert.equal(await page.locator('.ip-group').count(), 1);
  assert.match(await page.locator('#ipSummary').innerText(), /已筛选：分组 品牌一组/);
  assert.match(await page.locator('#ipSummary').innerText(), /共 1 个账号/);
  await page.click('#groupChips .chip[data-group="品牌二组"]');
  assert.equal(await page.locator('.ip-group').count(), 2);
  assert.match(await page.locator('#ipSummary').innerText(), /共 2 个账号/);
  await page.click('#groupChips .chip[data-group=""]');
  assert.equal(await page.locator('.ip-group').count(), 4);
  assert.equal(await page.locator('#groupChips .chip.active').count(), 1);
  const star = page.locator('.ip-group').filter({ has: page.locator('.ip-group-id b', { hasText: '星车场' }) });
  assert.equal(await star.locator('.ip-group-body').isVisible(), false);
  assert.equal(await star.locator('.name-group-account').count(), 3);
  assert.equal(await star.locator('[data-ipact="toggle"]').getAttribute('aria-expanded'), 'false');
  const compactHeight = (await star.boundingBox()).height;
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'name-groups-compact.png') });
  await star.locator('[data-ipact="toggle"]').click();
  assert.equal(await star.locator('.ip-group-body').isVisible(), true);
  assert.ok((await star.boundingBox()).height > compactHeight);
  await page.evaluate(() => refreshSilently());
  assert.equal(await star.locator('.ip-group-body').isVisible(), true);
  await page.click('[data-group-display="detail"]');
  assert.equal(await star.locator('tbody tr').count(), 3);
  assert.match(await star.innerText(), /1\.1\.1\.1/); assert.match(await star.innerText(), /2\.2\.2\.2/);
  assert.equal(await page.locator('[data-ipact="label"]').count(), 0);
  assert.equal(oldApi, 0);
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'name-groups.png') });
  await page.fill('#accountSearch', '星车场');
  assert.equal(await page.locator('.ip-group').count(), 1);
  await page.click('.chip[data-platform="channels"]');
  assert.equal(await star.locator('tbody tr').count(), 1);
  assert.match(await star.locator('.ip-group-meta').innerText(), /1 个账号/);
  assert.equal(await star.locator('.ip-group-meta .plat-badge').count(), 1);
  await star.locator('[data-ipact="collect"]').click();
  await page.waitForFunction(() => document.querySelector('#toasts').innerText.includes('完成：成功'));
  assert.deepEqual(actions, ['group-b']);
  await star.locator('[data-ipact="toggle"]').click();
  assert.equal(await star.locator('.ip-group-body').isVisible(), false);
  await page.click('.chip[data-platform=""]');
  assert.equal(await star.locator('.ip-group-body').isVisible(), false);
  await star.locator('[data-ipact="toggle"]').click();
  assert.equal(await star.locator('tbody tr').count(), 3);
  await page.fill('#accountSearch', '');
  accounts[1].platformProfile.name = '新昵称';
  await page.evaluate(() => refreshSilently());
  assert.equal(await page.locator('.ip-group').count(), 5);
  const renamed = page.locator('.ip-group').filter({ has: page.locator('.ip-group-id b', { hasText: '新昵称' }) });
  assert.equal(await renamed.locator('tbody tr').count(), 1);
  assert.equal(await star.locator('tbody tr').count(), 2);
  await page.reload({ waitUntil: 'networkidle' });
  await page.click('[data-view="accounts"]');
  assert.equal(await page.locator('#nameGroupDisplay').isVisible(), true);
  assert.equal(await page.locator('[data-group-display="detail"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await star.locator('.ip-group-body').isVisible(), true);
  await page.click('[data-group-display="compact"]');
  await page.fill('#accountSearch', '星车场');
  await page.click('.chip[data-platform="xiaohongshu"]');
  assert.equal(await star.locator('.name-group-account').count(), 1);
  assert.equal(await star.locator('.name-group-account').getAttribute('data-acc'), 'group-f');
  await page.locator('.name-group-account').focus();
  assert.match(await page.locator('.name-group-account').getAttribute('aria-label'), /星车场.*小红书/);
  await page.reload({ waitUntil: 'networkidle' });
  await page.click('[data-view="accounts"]');
  assert.equal(await page.locator('[data-group-display="compact"]').getAttribute('aria-pressed'), 'true');
  // 分组筛选不写入本地存储：刷新后回到「全部分组」
  assert.match(await page.locator('#groupChips .chip.active').innerText(), /全部分组/);
  assert.equal(await star.locator('.ip-group-body').isVisible(), false);
  await page.setViewportSize({ width: 900, height: 1000 });
  await page.screenshot({ path: path.join(process.env.AH_TEST_DATA_DIR, 'name-groups-compact-narrow.png') });
  const bounds = await star.boundingBox();
  const toggleBounds = await star.locator('[data-ipact="toggle"]').boundingBox();
  assert.ok(toggleBounds.x + toggleBounds.width <= bounds.x + bounds.width);
  assert.deepEqual(errors, []);
  assert.equal(oldApi, 0);
  console.log('PASS: compact default and platform summaries; per-group expansion survives refresh; global display preference survives reload; filtered counts/badges/actions correct; profile refresh regroups; narrow layout; no real platform operations.');
 } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
