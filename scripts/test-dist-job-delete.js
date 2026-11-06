'use strict';
/* 前端回归：任务历史里删除发布记录
 * 覆盖三件事：① 行尾 ✕ 能删掉单条记录；② 状态仍是「执行中」的残留记录会先被服务端拒一次，
 * 人确认后带 force=1 强删成功；③ 「清理已结束」只清已结束的，执行中的保留。
 * 全程跑在静态夹具上，不连真实服务、不动真实账号。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');

process.env.AH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-job-del-'));

const jobItem = (accountId, status) => ({
  accountId, accountName: accountId, platform: 'douyin', platformName: '抖音',
  status, message: '', steps: [], screenshot: null, at: '2026-11-05T01:00:00Z',
});
const base = { finishedAt: '2026-11-05T01:02:00Z' };
let jobs = [
  Object.assign({}, base, {
    id: 'job_done', title: '已结束的预览', status: 'finished', mode: 'preview',
    createdAt: '2026-11-05T01:00:00Z', content: { title: '已结束的预览' },
    counts: { total: 2, success: 2, failed: 0, pending: 0, need_confirm: 0, skipped: 0, auto_confirm: 0 },
    items: [jobItem('acc-a', 'success'), jobItem('acc-b', 'success')],
  }),
  {
    id: 'job_stuck', title: '僵住的残留任务', status: 'running', mode: 'fill',
    createdAt: '2026-11-04T01:00:00Z', finishedAt: null, content: { title: '僵住的残留任务' },
    counts: { total: 1, success: 0, failed: 0, pending: 1, need_confirm: 0, skipped: 0, auto_confirm: 0 },
    items: [jobItem('acc-a', 'running')],
  },
];
const calls = [];

const app = express();
app.get('/api/meta', (req, res) => res.json({ ok: true, platforms: [], engine: null }));
app.get('/api/accounts', (req, res) => res.json({ ok: true, accounts: [] }));
app.get('/api/analytics', (req, res) => res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 }));
app.get('/api/wechat-sync', (req, res) => res.json({ ok: true, sync: { enabled: false, chat: '', running: false } }));
app.get('/api/scheduler/status', (req, res) => res.json({ ok: true, running: false, scheduled: 0 }));
app.get('/api/jobs', (req, res) => {
  res.json({ ok: true, jobs, summary: { total: jobs.length } });
});
app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在' });
  res.json({ ok: true, job });
});
app.delete('/api/jobs', (req, res) => {
  calls.push({ method: 'DELETE', scope: req.query.scope || '' });
  const before = jobs.length;
  jobs = jobs.filter((j) => ['pending', 'queued', 'running', 'scheduled'].includes(j.status));
  res.json({ ok: true, removed: before - jobs.length });
});
app.delete('/api/jobs/:id', (req, res) => {
  const force = String(req.query.force || '') === '1';
  calls.push({ method: 'DELETE', id: req.params.id, force });
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '任务不存在或已被删除' });
  if (['pending', 'queued', 'running'].includes(job.status) && !force) {
    return res.status(409).json({ ok: false, active: true, error: '这条任务的状态仍是「执行中」…' });
  }
  jobs = jobs.filter((j) => j.id !== job.id);
  res.json({ ok: true, id: job.id, status: job.status, forced: force });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors = [];
    const dialogs = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
    await page.route('**/*', (route) => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());

    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="history"]');
    await page.locator('#distHistory .job-row').first().waitFor();

    const rows = () => page.locator('#distHistory .job-row').count();
    assert.equal(await rows(), 2, '两条历史记录都应出现');
    assert.equal(await page.locator('#distHistory [data-job-del]').count(), 2, '每行都有删除按钮');
    const output = process.env.AH_TEST_DATA_DIR || path.join(__dirname, '..', 'shots');
    fs.mkdirSync(output, { recursive: true });
    await page.locator('#distHistory').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'dist-history-delete.png') });
    for (const width of [1200, 900]) {
      await page.setViewportSize({ width, height: 1000 });
      const overflow = await page.locator('#distHistory .job-row').evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.dataset.job));
      assert.deepEqual(overflow, [], '窄屏下历史行不应横向溢出：' + width);
    }
    await page.setViewportSize({ width: 1400, height: 1000 });
    console.log('PASS: 历史列表渲染删除入口（截图 ' + path.join(output, 'dist-history-delete.png') + '）。');

    // 选中第一条会加载详情，删除后详情面板要一起清空，不能停在被删的那条上
    await page.click('#distHistory .job-row[data-job="job_done"]');
    await page.locator('#historyJobTable').getByText('acc-a').first().waitFor();
    await page.click('#distHistory [data-job-del="job_done"]');
    await page.locator('#distHistory .job-row[data-job="job_done"]').waitFor({ state: 'detached' });
    assert.equal(await rows(), 1);
    assert.deepEqual(calls.filter((c) => c.id === 'job_done').map((c) => c.force), [false], '先普通删除，不直接 force');
    assert.match(await page.locator('#historyJobTable').innerText(), /请选择一条历史任务/, '删掉当前查看的任务后详情面板应清空');
    assert.match(await page.locator('#historyRunState').innerText(), /未选择任务/);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /已结束的预览/);
    console.log('PASS: 删单条记录 + 详情面板复位。');

    // 状态还是 running 的残留：服务端先 409，确认后带 force=1 重试
    await page.click('#distHistory [data-job-del="job_stuck"]');
    await page.locator('#distHistory .job-row').waitFor({ state: 'detached' });
    const stuckCalls = calls.filter((c) => c.id === 'job_stuck');
    assert.deepEqual(stuckCalls.map((c) => c.force), [false, true], '先被拒一次，确认后 force 强删');
    assert.equal(await page.locator('#distHistory .job-row').count(), 0);
    assert.match(await page.locator('#distHistory').innerText(), /还没有任务/);
    assert.equal(dialogs.length, 3, '强删前会再问一次');
    assert.match(dialogs[2], /强制删除/);
    console.log('PASS: 执行中残留记录确认后可强删。');

    // 批量清理只清已结束的
    jobs = [
      { id: 'job_old', title: '旧的预览记录', status: 'finished', mode: 'preview', createdAt: '2026-11-03T01:00:00Z', finishedAt: '2026-11-03T01:01:00Z', content: { title: '旧的预览记录' }, counts: { total: 0, success: 0, failed: 0, pending: 0, need_confirm: 0, skipped: 0, auto_confirm: 0 }, items: [] },
      { id: 'job_scheduled', title: '明天的定时任务', status: 'scheduled', scheduledAt: '2026-11-06T01:00:00Z', mode: 'submit', createdAt: '2026-11-05T02:00:00Z', finishedAt: null, content: { title: '明天的定时任务' }, counts: { total: 1, success: 0, failed: 0, pending: 1, need_confirm: 0, skipped: 0, auto_confirm: 0 }, items: [] },
    ];
    await page.click('#btnDistHistory');
    await page.locator('#distHistory .job-row').first().waitFor();
    assert.equal(await rows(), 2);
    await page.click('#btnDistHistoryClear');
    await page.locator('#distHistory .job-row[data-job="job_old"]').waitFor({ state: 'detached' });
    assert.deepEqual(calls.filter((c) => c.scope).map((c) => c.scope), ['finished']);
    assert.deepEqual(await page.locator('#distHistory .job-row').evaluateAll((els) => els.map((el) => el.dataset.job)), ['job_scheduled'], '定时任务保留');
    console.log('PASS: 清理已结束只清已结束，定时任务保留。');

    assert.deepEqual(errors, []);
    console.log('PASS: 无 JavaScript 报错。');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
