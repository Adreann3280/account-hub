'use strict';
// Static fixture + intercepted cleanup API only. No live store or platform traffic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const { chromium } = require('playwright-core');

(async () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const panel = html.match(/<section class="material-storage"[\s\S]*?<\/section>/)?.[0];
  assert.ok(panel, 'real storage panel is part of the inbox');
  assert.match(html, /<script src="storage\.js"><\/script>/);
  const app = express();
  app.get('/fixture', (req, res) => res.type('html').send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/inbox.css"><style>body{display:block;overflow:auto}main{max-width:1060px;margin:30px auto;padding:16px}</style><main id="view-inbox"><button data-view="inbox" style="margin-bottom:20px">素材箱</button>' + panel + '</main><script src="/storage.js"></script></html>'));
  app.use(express.static(path.join(root, 'public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [], requests = [];
    page.on('pageerror', e => errors.push(e.message));
    let mode = 'ok', gate = null, patchFailure = false;
    const state = { ok: true, enabled: true, policy: { intervalHours: 1, duplicateGraceMinutes: 10, orphanRetentionHours: 24 },
      running: false, lastRun: null, totals: { deletedFiles: 0, freedBytes: 0 },
      usage: { bytes: 20717958680, files: 397, referencedBytes: 3143488509, referencedFiles: 194 } };
    const fulfill = (route, value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    await page.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      assert.match(url.pathname, /^\/api\/storage\/cleanup(?:\/run)?$/, 'no account API is allowed');
      const method = request.method();
      requests.push(method);
      if (mode === 'missing') return fulfill(route, { ok: false }, 404);
      if (mode === 'error') return fulfill(route, { ok: false, error: '磁盘状态暂不可读取' }, 500);
      if (method === 'PATCH') {
        const payload = request.postDataJSON();
        assert.equal(typeof payload.enabled, 'boolean');
        if (patchFailure) return fulfill(route, { ok: false, error: '配置保存失败' }, 500);
        state.enabled = payload.enabled;
      }
      if (method === 'POST') {
        assert.equal(url.pathname, '/api/storage/cleanup/run');
        assert.deepEqual(request.postDataJSON(), {});
        state.running = true;
        await new Promise(resolve => { gate = resolve; });
        state.running = false;
        state.lastRun = { at: new Date().toISOString(), deletedFiles: 189, freedBytes: 17562270377, errors: [] };
        state.totals = { deletedFiles: 189, freedBytes: 17562270377 };
        state.usage = { bytes: 3155688303, files: 208, referencedBytes: 3143488509, referencedFiles: 194 };
      }
      return fulfill(route, state);
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    await page.goto(base + '/fixture', { waitUntil: 'networkidle' });
    const toggle = page.locator('#storageCleanupEnabled'), run = page.locator('#storageCleanupRun'), status = page.locator('#storageCleanupStatus');
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await toggle.isEnabled(), true);
    assert.match(await page.locator('#storageCleanupUsage').innerText(), /GB.*397/);
    assert.match(await status.innerText(), /尚未执行清理/);
    assert.match(await page.locator('#storageCleanupRules').innerText(), /10 分钟.*24 小时.*草稿、任务和素材箱/);
    await toggle.uncheck();
    await page.waitForFunction(() => !document.querySelector('#storageCleanupEnabled').disabled);
    assert.equal(state.enabled, false, 'the user choice is sent, not the previous rendered state');
    assert.equal(await toggle.isChecked(), false);
    assert.match(await page.locator('#storageCleanupSchedule').innerText(), /暂停/);
    assert.equal(await run.isEnabled(), true, 'manual check remains available while automatic checks are paused');
    patchFailure = true;
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('#storageCleanupStatus').classList.contains('is-error'));
    assert.equal(await toggle.isChecked(), false, 'failed save restores persisted setting');
    assert.match(await status.innerText(), /配置保存失败/);
    patchFailure = false;
    assert.equal(state.enabled, false);
    await run.click();
    await page.waitForFunction(() => document.querySelector('#storageCleanupPanel').getAttribute('aria-busy') === 'true');
    assert.equal(await toggle.isDisabled(), true);
    assert.equal(await run.isDisabled(), true);
    assert.match(await status.innerText(), /核对文件内容/);
    await page.waitForTimeout(3200);
    assert.ok(requests.filter(m => m === 'GET').length >= 2, 'running checks poll read-only status');
    assert.equal(requests.filter(m => m === 'POST').length, 1, 'polling never starts another cleanup');
    gate();
    await page.waitForFunction(() => document.querySelector('#storageCleanupPanel').getAttribute('aria-busy') === 'false');
    assert.match(await page.locator('#storageCleanupFreed').innerText(), /GB.*189/);
    assert.match(await status.innerText(), /清理 189 个文件/);
    assert.equal(state.enabled, false, 'manual check does not turn automatic cleanup back on');
    await toggle.check();
    await page.waitForFunction(() => !document.querySelector('#storageCleanupEnabled').disabled);
    assert.equal(state.enabled, true);
    state.lastRun = { at: new Date().toISOString(), skipped: true, reason: '素材上传中，本次暂缓清理' };
    await page.click('[data-view="inbox"]');
    await page.waitForFunction(() => document.querySelector('#storageCleanupStatus').innerText.includes('素材上传中'));
    assert.equal(await run.isEnabled(), true);
    const output = process.env.AH_TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ah-storage-ui-'));
    fs.mkdirSync(output, { recursive: true });
    await page.screenshot({ path: path.join(output, 'storage-cleanup-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile panel does not overflow');
    await page.screenshot({ path: path.join(output, 'storage-cleanup-mobile.png') });
    mode = 'error';
    await page.click('[data-view="inbox"]');
    await page.waitForFunction(() => document.querySelector('#storageCleanupStatus').innerText.includes('磁盘状态暂不可读取'));
    assert.equal(await page.locator('#storageCleanupStatus').getAttribute('class').then(s => s.includes('is-error')), true);
    mode = 'missing';
    await page.reload({ waitUntil: 'networkidle' });
    assert.match(await status.innerText(), /重启 AccountHub/);
    assert.equal(await toggle.isDisabled(), true);
    assert.equal(await run.innerText(), '重新读取');
    mode = 'ok';
    await run.click();
    await page.waitForFunction(() => !document.querySelector('#storageCleanupEnabled').disabled);
    assert.equal(requests.filter(m => m === 'POST').length, 1, 'reconnect is only a GET');
    assert.deepEqual(errors, []);
    console.log('PASS: cleanup state, opt-out and failed-setting rollback, manual run while paused, busy protection, GET-only polling, totals/results/skipped states, 404 retry, error handling, mobile layout. No live accounts or files touched.');
    console.log('Screenshots: ' + output);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
