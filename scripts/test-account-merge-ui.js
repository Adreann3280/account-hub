'use strict';
// All account mutations are intercepted; no real account or platform browser is touched.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
if (!process.env.AH_TEST_DATA_DIR) throw new Error('Set AH_TEST_DATA_DIR');
(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const original = { id: 'original', platform: 'toutiao', platformName: '今日头条', nickname: '同一账号', group: '默认分组', fingerprintSummary: 'fixture', createdAt: '2026-01-01T00:00:00.000Z', summary: {}, running: false, platformProfile: { id: '123', name: '同一账号' } };
    const duplicate = { ...original, id: 'duplicate', nickname: '今日头条 · 待同步昵称', createdAt: '2026-01-02T00:00:00.000Z', running: true, platformProfile: null };
    let accounts = [duplicate, original];
    let events = [];
    const mergeEvent = { id: 'merge-ui-1', accountId: 'original', mergedAccountIds: ['duplicate'], platform: 'toutiao', platformAccountId: '123', accountName: '同一账号', at: '2026-01-03T00:00:00.000Z' };
    await page.route('**/api/accounts', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, accounts, mergeEvents: events }) }));
    await page.route('**/api/accounts/duplicate/login', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, login: { state: 'logged_in' } }) }));
    await page.route('**/api/accounts/duplicate/profile', async route => {
      accounts = [original];
      events = [mergeEvent];
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, name: '同一账号', id: '123', avatar: '/avatar.png', duplicate: true, merged: true, accountId: 'original', mergedAccountIds: ['duplicate'], mergeEvent }) });
    });
    await page.goto((process.env.AH_TEST_ORIGIN || 'http://127.0.0.1:5178') + '/', { waitUntil: 'networkidle' });
    await page.click('[data-view="accounts"]');
    await page.evaluate(() => {
      S.distAccountIds = ['duplicate', 'original'];
      S.contentAccountIds = ['duplicate'];
      queueIdentitySync('duplicate');
    });
    await page.evaluate(() => syncPendingIdentities());
    await page.waitForFunction(() => document.querySelector('#toasts').innerText.includes('这个账号已经添加过了，已自动合并'));
    assert.equal(await page.evaluate(() => S.accounts.length), 1);
    assert.equal(await page.evaluate(() => S.accounts[0].id), 'original');
    assert.equal(await page.evaluate(() => Object.keys(S.identitySyncTasks).length), 0, '重复账号的身份同步任务必须停止');
    assert.deepEqual(await page.evaluate(() => S.distAccountIds), ['original'], '分发选择重映射并去重');
    assert.deepEqual(await page.evaluate(() => Array.from(S.contentAccountIds)), ['original'], '内容筛选重映射');
    // 账号页固定为同名跨平台分组视图，合并后只剩 1 个分组、1 行账号
    assert.equal(await page.locator('#ipGroups .ip-group').count(), 1);
    assert.equal(await page.locator('#ipGroups .ip-cell-acc').count(), 1);

    // A reload must not replay old merge notices.
    await page.reload({ waitUntil: 'networkidle' });
    assert.ok(!(await page.locator('#toasts').innerText()).includes('这个账号已经添加过了'));

    // A merge completed by a background identity sync is announced on the next account refresh.
    const backgroundEvent = { ...mergeEvent, id: 'merge-ui-background', mergedAccountIds: ['background-duplicate'], at: '2026-01-04T00:00:00.000Z' };
    events = [backgroundEvent, mergeEvent];
    await page.evaluate(() => refreshSilently());
    await page.waitForFunction(() => document.querySelector('#toasts').innerText.includes('这个账号已经添加过了，已自动合并'));
    await page.evaluate(() => refreshSilently());
    assert.equal((await page.locator('#toasts').innerText()).match(/这个账号已经添加过了/g).length, 1, '同一合并事件只提醒一次');
    assert.deepEqual(errors, []);
    console.log('PASS: duplicate identity stops sync, shows one clear notice, remaps UI selections; background merges notify on refresh; old events do not replay. All APIs mocked.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
