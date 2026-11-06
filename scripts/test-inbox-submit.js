'use strict';
// Isolated UI regression. All requests are intercepted; no live accounts or server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const candidates = [
  ...fs.readdirSync(path.join(process.env.LOCALAPPDATA, 'ms-playwright'), { withFileTypes: true })
    .filter(d => /^chromium-\d+$/.test(d.name)).map(d => path.join(process.env.LOCALAPPDATA, 'ms-playwright', d.name, 'chrome-win64/chrome.exe')),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
(async () => {
  const browser = await chromium.launch({ executablePath: candidates.find(p => fs.existsSync(p)), headless: true });
  try {
    const page = await browser.newPage();
    const errors = [], unexpected = [];
    page.on('pageerror', e => errors.push(e.message));
    let calls = 0, reject = true;
    const items = ['pending', 'editing', 'submitted', 'discarded'].map((status, i) => ({
      id: `fixture-${i}`, status, contentType: 'article', title: `Article ${i}`, desc: 'Fixture body',
      accountIds: [], topics: [], updatedAt: '2026-11-03', sourceChat: 'fixture',
      jobId: status === 'submitted' ? 'existing-job' : null,
    }));
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(root, 'public/index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '') });
      if (url.pathname === '/api/accounts') return reply({ ok: true, accounts: [{ id: 'account-fixture', nickname: 'Fixture', platform: 'toutiao' }] });
      if (url.pathname === '/api/wechat-sync') return reply({ ok: true, sync: { enabled: false, rangeSupported: true } });
      if (url.pathname === '/api/inbox') {
        const statuses = url.searchParams.get('status')?.split(',');
        const rows = items.filter(i => !statuses || statuses.includes(i.status));
        return reply({ ok: true, items: rows, total: rows.length, pending: rows.filter(i => i.status === 'pending').length });
      }
      if (url.pathname === '/api/inbox/fixture-0' && req.method() === 'PATCH') {
        Object.assign(items[0], req.postDataJSON(), { updatedAt: new Date().toISOString() });
        return reply({ ok: true, item: items[0] });
      }
      if (url.pathname === '/api/distribute/run' && req.method() === 'POST') {
        calls++;
        assert.match(req.postData(), /name="mode"\r\n\r\nfill/);
        return reject ? reply({ ok: false, error: 'Fixture submission failed' }, 500) : reply({ ok: true, jobId: 'new-job' });
      }
      if (/\.(css|ico)$/.test(url.pathname)) return route.fulfill({ status: 200, body: '' });
      unexpected.push(req.method() + ' ' + url.pathname);
      return route.abort();
    });
    await page.goto('http://inbox.test/');
    await page.addScriptTag({ content: fs.readFileSync(path.join(root, 'public/account-groups.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(root, 'public/inbox.js'), 'utf8') });
    await page.evaluate(async () => {
      document.querySelector('#view-inbox').classList.remove('hidden');
      await window.InboxView.load();
    });
    const card = page.locator('[data-id="fixture-0"]');
    assert.equal(await page.locator('.inbox-card').count(), 3, 'default includes pending, editing and submitted');
    assert.equal(await page.locator('#inboxBadge').textContent(), '2');
    await card.locator('[data-act="publish"]').click();
    await page.waitForFunction(() => document.querySelector('[data-id="fixture-0"] [data-role="msg"]').textContent.includes('请先勾选'));
    assert.equal(calls, 0);
    await card.locator('[data-acc]').check();
    await card.locator('[data-act="publish"]').click();
    await page.waitForFunction(() => document.querySelector('[data-id="fixture-0"] [data-role="msg"]').textContent.includes('Fixture submission failed'));
    assert.equal(items[0].status, 'pending', 'failed submission stays pending');
    assert.equal(await card.locator('[data-acc]').isChecked(), true);
    await page.selectOption('#inboxStatus', 'pending,editing');
    await page.waitForFunction(() => document.querySelectorAll('.inbox-card').length === 2);
    reject = false;
    await card.locator('[data-act="publish"]').click();
    await page.waitForFunction(() => document.querySelector('[data-id="fixture-0"] .inbox-job')?.textContent.includes('new-job'));
    assert.equal(await page.locator('#inboxStatus').inputValue(), 'pending,editing,submitted');
    assert.equal(await card.count(), 1, 'submitted card stays visible');
    assert.equal(await card.locator('[data-act="publish"]').count(), 0, 'submitted card cannot submit again');
    assert.equal(await page.locator('#inboxBadge').textContent(), '1');
    await page.click('#btnInboxRefresh');
    await page.waitForFunction(() => document.querySelector('#inboxHint').textContent.includes('待处理 1 条'));
    assert.equal(await card.count(), 1, 'refresh keeps submitted card');
    await page.selectOption('#inboxStatus', 'submitted');
    await page.waitForFunction(() => document.querySelectorAll('.inbox-card').length === 2);
    assert.equal(await card.count(), 1);
    await page.selectOption('#inboxStatus', 'pending,editing,submitted');
    await page.waitForFunction(() => document.querySelectorAll('.inbox-card').length === 3);
    await page.clock.install();
    await page.locator('#inboxSearch').focus();
    items[0].updatedAt = '2026-11-03T12:00:00Z';
    await page.clock.runFor(11000);
    assert.equal(await card.count(), 1, 'polling keeps submitted card');
    assert.equal(calls, 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    console.log('PASS: retained submissions, legacy submitted records, pending filter transition, validation, failed submission, refresh, polling, status filters, badge counts, duplicate prevention; no live API calls.');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
