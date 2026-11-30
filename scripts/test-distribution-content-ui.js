'use strict';

// Disposable static server and intercepted APIs only. No account windows or platform calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');

(async () => {
  const app = express();
  app.use(express.static(path.join(__dirname, '../public')));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
    const errors = [], shareRequests = [], collectRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    const accounts = [
      { id: 'fixture-channels', platform: 'channels', nickname: '视频号测试账号', summary: {}, loginState: 'logged_in' },
      { id: 'fixture-toutiao', platform: 'toutiao', nickname: '头条测试账号', summary: {}, loginState: 'logged_in' },
    ];
    const uploadedAt = new Date().toISOString();
    const pending = {
      id: 'uploaded-only', extId: '', accountId: accounts[0].id, accountName: accounts[0].nickname,
      platform: 'channels', title: '已上传尚待发布的视频', source: 'distribution', publicationStatus: 'uploaded',
      distributionJobId: 'fixture-job', uploadedAt, publishedAt: null, collectedAt: null, stats: {},
    };
    let rows = [
      pending,
      { ...pending, id: 'reviewing', platform: 'toutiao', accountId: accounts[1].id, accountName: accounts[1].nickname,
        title: '已提交正在审核的视频', publicationStatus: 'reviewing', publishedAt: uploadedAt },
      { ...pending, id: 'published', platform: 'toutiao', accountId: accounts[1].id, accountName: accounts[1].nickname,
        title: '已发布等待采集的视频', publicationStatus: 'published', extId: 'fixture-published',
        publishedAt: uploadedAt, url: 'https://www.toutiao.com/article/fixture-published' },
      { id: 'collected', extId: 'fixture-collected', accountId: accounts[0].id, accountName: accounts[0].nickname,
        platform: 'channels', title: '已采集的平台作品', source: 'live', publishedAt: uploadedAt,
        collectedAt: uploadedAt, stats: { views: 123, likes: 4, comments: 0, shares: 2, favs: 1 } },
    ];
    const fulfill = (route, value) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/meta') return fulfill(route, { ok: true, platforms: PLATFORMS });
      if (url.pathname === '/api/accounts') return fulfill(route, { ok: true, accounts });
      if (url.pathname === '/api/analytics') return fulfill(route, { ok: true, totals: {}, series: [], platforms: [], top: [] });
      if (url.pathname === '/api/contents') return fulfill(route, { ok: true, total: rows.length, contents: rows });
      if (url.pathname.endsWith('/share-link')) {
        const id = url.pathname.split('/').at(-2);
        shareRequests.push(id);
        assert.equal(id, 'collected', 'unpublished distribution records must not trigger platform link lookup');
        const shortUrl = 'https://weixin.qq.com/s/fixture-collected';
        rows.find(row => row.id === id).shareUrl = shortUrl;
        return fulfill(route, { ok: true, shortUrl });
      }
      if (url.pathname.endsWith('/collect')) {
        collectRequests.push(url.pathname);
        throw new Error('opening or exporting the local content table must not collect platform data');
      }
      return fulfill(route, { ok: true, jobs: [], logs: [], items: [], accounts: [], contents: [] });
    });

    await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'networkidle' });
    await page.click('[data-view="content"]');
    await page.waitForFunction(() => !S.contentsLoading && S.contents.length === 4 && !S.contentsLinksPending);
    const rowFor = id => page.locator('#contentTable tbody tr').filter({ has: page.locator('[data-content-select="' + id + '"]') });
    const uploadedRow = rowFor('uploaded-only');
    assert.match(await uploadedRow.innerText(), /已上传.*待发布/);
    assert.match(await uploadedRow.innerText(), /分发自动记录/);
    assert.deepEqual(await uploadedRow.locator('td.num').allTextContents(), ['—', '—', '—', '—', '—']);
    assert.match(await rowFor('reviewing').innerText(), /审核/);
    assert.match(await rowFor('published').innerText(), /已发布/);
    assert.equal(await rowFor('collected').locator('td.num').first().innerText(), '123');
    assert.deepEqual(shareRequests, ['collected']);
    assert.ok(!(await page.locator('[data-content-links="uploaded-only"]').innerText()).includes('正在自动获取'));

    await page.check('[data-content-select="uploaded-only"]');
    await page.click('#btnContentExportSelected');
    assert.equal(await page.locator('#csvRefreshFirst').isChecked(), false);
    const downloading = page.waitForEvent('download');
    await page.click('#csvExportConfirm');
    const csv = fs.readFileSync(await (await downloading).path(), 'utf8');
    assert.match(csv, /已上传尚待发布的视频/);
    assert.match(csv, /分发自动记录/);
    assert.ok(!csv.includes('真实采集'), 'automatic upload records cannot be exported as platform-collected data');
    assert.ok(!csv.includes('"0","0"'), 'unknown traffic must remain blank in CSV');
    const parseLine = line => [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(match => match[1].replace(/""/g, '"'));
    const [header, values] = csv.replace(/^\ufeff/, '').split('\r\n').map(parseLine);
    for (const label of ['发布时间', '采集时间', '作品ID', '播放量']) {
      assert.equal(values[header.indexOf(label)], '', 'unverified field must remain blank in exported ' + label);
    }
    assert.deepEqual(collectRequests, []);

    // Local reload picks up the record's later publication state without adding a second row.
    rows = rows.map(row => row.id === pending.id ? {
      ...row, publicationStatus: 'published', publishedAt: uploadedAt, extId: 'fixture-newly-published',
      shareUrl: 'https://weixin.qq.com/s/fixture-newly-published',
    } : row);
    await page.evaluate(() => loadContents());
    await page.waitForFunction(() => !S.contentsLoading && !S.contentsLinksPending);
    assert.equal(await page.locator('#contentTable tbody tr').count(), 4);
    assert.match(await rowFor('uploaded-only').innerText(), /已发布/);
    assert.match(await page.locator('[data-content-links="uploaded-only"]').innerText(), /fixture-newly-published/);
    assert.deepEqual(collectRequests, []);

    // The regular local poll discovers another uploaded record without a manual refresh.
    rows.push({ ...pending, id: 'polled-upload', title: '后台刚刚完成上传的视频', distributionJobId: 'fixture-next-job' });
    // app.js 的本地记录轮询间隔是 20s，等待窗口要覆盖一个完整周期
    await page.waitForFunction(() => !S.contentsLoading && S.contents.some(row => row.id === 'polled-upload'), null, { timeout: 30000 });
    assert.equal(await page.locator('#contentTable tbody tr').count(), 5);
    assert.match(await rowFor('polled-upload').innerText(), /已上传待发布/);
    assert.equal(await page.locator('[data-content-select="uploaded-only"]').isChecked(), true);
    assert.deepEqual(shareRequests, ['collected']);
    assert.deepEqual(collectRequests, []);
    assert.deepEqual(errors, []);
    console.log('PASS distribution content UI: publication states, truthful source/unknown fields, no premature share lookup, CSV export, stable local reload and automatic local polling with selection preserved. All APIs mocked.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
