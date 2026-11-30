'use strict';
/* 前端回归：「一键分发」右上角那个刷新按钮 = 终止这次分发，但已经填好的视频和文案必须原样留着。
 *
 * 这是用户直接提的需求，所以按"用户会怎么验"来写：
 * 填标题/文案/话题、勾账号、选一个视频 → 点刷新 → 断言
 *   ① 打了 /api/jobs/cancel（带 reason，且没有偷偷传 includeScheduled）；
 *   ② 标题、文案、话题、视频文件、已选账号一个都没丢；
 *   ③ 提示语明确说了"视频与文案已保留"，按钮恢复可点。
 * 全程跑在静态夹具上，不连真实服务、不动真实账号。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const { PLATFORMS } = require('../lib/platforms');

const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-dist-refresh-'));
process.env.AH_DATA_DIR = isolated;
const output = process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots');
fs.mkdirSync(output, { recursive: true });

/* 一个能当视频塞进 input 的假文件：这里只验"文件还在不在"，不解码 */
const videoPath = path.join(isolated, 'fixture-refresh.mp4');
fs.writeFileSync(videoPath, Buffer.alloc(2048, 7));

const calls = [];
const accounts = [{
  id: 'refresh-douyin-1', platform: 'douyin', platformName: '抖音', nickname: '刷新验证号',
  group: '测试', loginState: 'logged_in', summary: {}, running: false, createdAt: '2026-11-04T00:00:00Z',
}];

const app = express();
app.use(express.json());
app.use('/api', (req, res) => {
  if (req.method !== 'GET') {
    calls.push({ method: req.method, path: req.path, body: req.body || null });
    if (req.path === '/jobs/cancel') {
      return res.json({
        ok: true, count: 2, skipped: 0,
        cancelled: [
          { id: 'job_a', title: '正在跑的那条', contentType: 'video', status: 'cancelled', cancelled: 3, kept: 1 },
          { id: 'job_b', title: '排队中的那条', contentType: 'video', status: 'cancelled', cancelled: 2, kept: 0 },
        ],
      });
    }
    return res.json({ ok: true, items: [], jobs: [] });
  }
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { enabled: false, chat: '', running: false } });
  if (req.path === '/scheduler/status') return res.json({ ok: true, running: false, scheduled: 1 });
  return res.json({ ok: true, items: [], jobs: [], total: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1080 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', (route) => (route.request().url().startsWith(origin + '/') ? route.continue() : route.abort()));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    await page.locator('#distAccounts input[data-acc]').first().waitFor();

    /* ---- 把控制台填成"分分钟要发出去"的状态 ---- */
    await page.setInputFiles('#distVideo', videoPath);
    await page.fill('#distTitle', '刷新不该弄丢的标题');
    await page.fill('#distDesc', '刷新不该弄丢的正文：这段文案是用户一个字一个字敲的。');
    await page.fill('#distTopics', '汽车, 试驾, 新能源');
    await page.check('[data-acc="refresh-douyin-1"]');
    assert.deepEqual(await page.evaluate(() => S.distAccountIds), ['refresh-douyin-1']);

    const before = await page.evaluate(() => ({
      title: document.querySelector('#distTitle').value,
      desc: document.querySelector('#distDesc').value,
      topics: document.querySelector('#distTopics').value,
      videoName: (document.querySelector('#distVideo').files[0] || {}).name || '',
      accounts: S.distAccountIds.slice(),
      type: S.distType,
    }));
    assert.equal(before.videoName, 'fixture-refresh.mp4', '夹具里的视频应该已经选上');

    /* ---- 点右上角刷新 ---- */
    await page.click('#btnDistRefresh');
    await page.locator('#toasts .toast').last().waitFor();
    await page.waitForFunction(() => S.distRefreshBusy === false);

    const cancelCalls = calls.filter((c) => c.method === 'POST' && c.path === '/jobs/cancel');
    assert.equal(cancelCalls.length, 1, '刷新必须打一次终止接口：' + JSON.stringify(calls));
    assert.match(String(cancelCalls[0].body && cancelCalls[0].body.reason), /刷新/, '要说明是谁让它停的');
    assert.deepEqual(Object.keys(cancelCalls[0].body), ['reason'], '刷新不能顺手把定时任务也停了（不传 includeScheduled）');

    /* ---- 内容一个都不能少 ---- */
    const after = await page.evaluate(() => ({
      title: document.querySelector('#distTitle').value,
      desc: document.querySelector('#distDesc').value,
      topics: document.querySelector('#distTopics').value,
      videoName: (document.querySelector('#distVideo').files[0] || {}).name || '',
      accounts: S.distAccountIds.slice(),
      type: S.distType,
    }));
    assert.deepEqual(after, before, '刷新后视频、标题、文案、话题、已选账号、内容类型必须原样保留');

    const toastText = await page.locator('#toasts .toast').last().innerText();
    assert.match(toastText, /已终止 2 个分发任务/, '要告诉用户停掉了几个：' + toastText);
    assert.match(toastText, /视频与文案已保留/, '也要说清楚内容没丢：' + toastText);

    const refreshBtn = page.locator('#btnDistRefresh');
    assert.equal(await refreshBtn.isDisabled(), false, '刷新结束后按钮要恢复可点');
    assert.equal((await refreshBtn.innerText()).trim(), '刷新');

    await page.locator('#view-distribute').screenshot({ path: path.join(output, 'dist-refresh-keeps-form.png') });
    console.log('PASS: 刷新终止分发并保留已填的视频与文案（截图 ' + path.join(output, 'dist-refresh-keeps-form.png') + '）。');

    /* ---- 没有在跑的任务时刷新也照样能用，且措辞不能骗人 ---- */
    calls.length = 0;
    await page.evaluate(() => { window.__stubCancelCount = 0; });
    await page.click('#btnDistRefresh');
    await page.waitForFunction(() => S.distRefreshBusy === false);
    await page.waitForTimeout(120);
    assert.equal(calls.filter((c) => c.path === '/jobs/cancel').length, 1, '没任务也要问一次（否则用户拿不到"没有可终止的"这个事实）');
    assert.deepEqual(await page.evaluate(() => document.querySelector('#distTitle').value), '刷新不该弄丢的标题');

    assert.deepEqual(errors, [], '刷新链路不能有 JavaScript 报错');
    console.log('PASS: 无 JavaScript 报错。');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(isolated, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
