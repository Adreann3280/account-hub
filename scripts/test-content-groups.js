'use strict';
// 临时验证：内容与流量 · 账号选择器按「名称分组 / 自选分组」查询与整组勾选
const assert = require('node:assert/strict');
const path = require('node:path');
const OUT = process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots');
const { chromium } = require('playwright-core');
(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const accounts = [
      { id: 'a1', nickname: '阿蓝', platform: 'douyin', platformName: '抖音', group: '餐饮探店号', platformProfile: { name: '阿蓝' } },
      { id: 'a2', nickname: '阿蓝', platform: 'channels', platformName: '视频号', group: '餐饮探店号', platformProfile: { name: '阿蓝' } },
      { id: 'a3', nickname: '阿绿', platform: 'xiaohongshu', platformName: '小红书', group: '服饰种草号', platformProfile: { name: '阿绿' } },
      { id: 'a4', nickname: '阿橙', platform: 'douyin', platformName: '抖音', group: '服饰种草号', platformProfile: { name: '阿橙' } },
      { id: 'a5', nickname: '未命名账号', platform: 'toutiao', platformName: '今日头条', group: '' },
    ].map(a => ({ ...a, summary: {}, running: false, createdAt: new Date().toISOString() }));
    const rows = accounts.map((a, i) => ({ id: 'c' + i, extId: 'c' + i, accountId: a.id, accountName: a.nickname, platform: a.platform, title: '作品 ' + a.id, publishedAt: new Date().toISOString(), stats: { views: 10 }, source: 'live' }));
    await page.route('**/api/accounts', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, accounts }) }));
    await page.route('**/api/contents?**', async r => {
      const p = new URL(r.request().url()).searchParams;
      const found = rows.filter(c => (!p.get('accountId') || c.accountId === p.get('accountId')) && (!p.get('platform') || c.platform === p.get('platform')));
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, total: found.length, contents: found }) });
    });
    await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
    await page.click('[data-view="content"]');
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 5);
    const open = async () => { if (!await page.locator('#filterAccount').evaluate(el => el.open)) await page.locator('#filterAccount summary').click(); };
    const summary = () => page.locator('#filterAccountSummary').innerText();

    await open();
    assert.equal(await page.locator('.content-filter-group-head').count(), 4, '默认按平台：抖音/视频号/小红书/今日头条 4 组');
    // 名称分组
    await page.click('[data-account-group-mode="name"]');
    const nameHeads = await page.locator('.content-filter-group-head b').evaluateAll(l => l.map(x => x.textContent));
    console.log('名称分组:', nameHeads);
    assert.ok(nameHeads.includes('阿蓝'));
    const lanHead = page.locator('.content-filter-group-head', { hasText: '阿蓝' });
    assert.match(await lanHead.innerText(), /2 个账号/);
    // 默认「全部账号」已全选：整组取消后只剩另外 3 个
    await page.uncheck('[data-content-filter-all="account"]');
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 0);
    await lanHead.locator('input').check();
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 2);
    assert.equal(await summary(), '已选 2 个账号');
    assert.deepEqual(await page.locator('[data-content-filter="account"]:checked').evaluateAll(l => l.map(x => x.value).sort()), ['a1', 'a2']);
    await page.screenshot({ path: path.join(OUT, 'content-group-name.png'), clip: { x: 0, y: 0, width: 760, height: 620 } });
    // 再勾一组 → 组内 checkbox 变为全选
    await page.locator('.content-filter-group-head', { hasText: '阿绿' }).locator('input').check();
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 3);
    assert.equal(await summary(), '已选 3 个账号');
    // 取消整组
    await lanHead.locator('input').uncheck();
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 1);
    assert.equal(await summary(), '已选 1 个账号');

    // 自选分组
    await page.click('[data-account-group-mode="custom"]');
    const customHeads = await page.locator('.content-filter-group-head b').evaluateAll(l => l.map(x => x.textContent));
    console.log('自选分组:', customHeads);
    assert.deepEqual(customHeads, ['餐饮探店号', '服饰种草号', '未分组']);
    await page.screenshot({ path: path.join(OUT, 'content-group-custom.png'), clip: { x: 0, y: 0, width: 760, height: 700 } });
    await page.locator('.content-filter-group-head', { hasText: '服饰种草号' }).locator('input').check();
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 2);
    assert.equal(await summary(), '已选 2 个账号');

    // 关键词查询：只留命中组，已勾选不受影响
    await page.fill('#accountGroupSearch', '餐饮');
    assert.deepEqual(await page.locator('.content-filter-group-head b').evaluateAll(l => l.map(x => x.textContent)), ['餐饮探店号']);
    assert.equal(await summary(), '已选 2 个账号');
    assert.match(await page.locator('.content-filter-group-head').innerText(), /2 个账号/);
    await page.screenshot({ path: path.join(OUT, 'content-group-search.png'), clip: { x: 0, y: 0, width: 760, height: 520 } });
    await page.fill('#accountGroupSearch', '不存在');
    assert.match(await page.locator('#filterAccountOptions').innerText(), /没有匹配/);
    await page.fill('#accountGroupSearch', '');

    // 刷新后分组方式保持
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('[data-view="content"]');
    await open();
    assert.equal(await page.locator('[data-account-group-mode="custom"]').evaluate(el => el.classList.contains('active')), true);
    assert.deepEqual(errors, []);
    console.log('PASS: 名称分组 / 自选分组 / 整组勾选 / 关键词查询 / 方式记忆');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
