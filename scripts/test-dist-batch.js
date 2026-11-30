'use strict';
/**
 * 一键发布 · 批量队列（public/dist-batch.js）
 *
 * 真浏览器 + 隔离数据目录起的服务；只 mock 两个写接口：
 *   POST /api/distribute/run  -> 返回 jobId（不真发布）
 *   GET  /api/jobs/:id        -> 立即 finished + success（不真跑发布链）
 * 其余 /api/meta、/api/accounts 等读接口走真服务，保证页面初始化路径是真实的。
 *
 *   node scripts/test-dist-batch.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-dist-batch-'));
process.env.AH_DATA_DIR = dataDir;
const PORT = Number(process.env.AH_TEST_PORT || 5197);
const base = `http://127.0.0.1:${PORT}`;

const store = require('../lib/store');
const { buildFingerprint } = require('../lib/fingerprint');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');

const checks = [];
function ok(name, pass, detail = '') {
  checks.push({ name, pass: !!pass, detail });
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? '  —— ' + detail : ''}`);
}

function httpJson(url, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const req = require('http').get(url, { timeout }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(text)); } catch (error) { reject(new Error('非 JSON：' + text.slice(0, 120))); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function waitServer() {
  for (let i = 0; i < 80; i += 1) {
    try {
      await httpJson(base + '/api/meta', 1500);
      return;
    } catch (_) { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('服务在 20 秒内没有就绪');
}

/* 一个最小 MP4 头即可：批量队列只按扩展名/类型分流，不在这里解码视频 */
function fakeMp4() {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x20]),
    Buffer.from('ftypisom', 'ascii'),
    Buffer.alloc(64, 0),
  ]);
}

async function main() {
  const accountA = store.createAccount({ platform: 'bilibili', nickname: '批量测试A', fingerprint: buildFingerprint('dist-batch-a') });
  const accountB = store.createAccount({ platform: 'douyin', nickname: '批量测试B', fingerprint: buildFingerprint('dist-batch-b') });

  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: Object.assign({}, process.env, { AH_PORT: String(PORT), AH_NO_SEED: '1', AH_DATA_DIR: dataDir }),
    stdio: 'ignore',
  });

  let browser = null;
  try {
    await waitServer();

    const runs = [];
    const runTimes = [];
    const jobReqs = [];
    let jobSeq = 0;
    const jobBody = (id) => ({
      id,
      status: 'finished',
      createdAt: new Date().toISOString(),
      contentType: 'video',
      goal: 'upload',
      items: [
        { accountId: accountA.id, platform: 'bilibili', status: 'success', executionStatus: 'completed' },
        { accountId: accountB.id, platform: 'douyin', status: 'success', executionStatus: 'completed' },
      ],
    });

    browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(String((error && error.stack) || (error && error.message) || error)));
    page.on('dialog', (dialog) => dialog.accept());
    page.on('request', (request) => {
      if (request.url().includes('/api/jobs')) jobReqs.push(request.method() + ' ' + request.url());
    });

    await page.route('**/api/distribute/run', async (route) => {
      runs.push(route.request().postDataBuffer().toString('utf8'));
      runTimes.push(Date.now());
      jobSeq += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ jobId: 'job-' + jobSeq, scheduledAt: null, skippedAccounts: [], capabilityWarnings: [] }),
      });
    });
    await page.route('**/api/jobs/job-*', async (route) => {
      const id = route.request().url().split('/').pop();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(jobBody(id)) });
    });

    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof setView === 'function' && window.DistBatch, null, { timeout: 15000 });
    // app.js 的 init 会强制回到 overview（只认 #accounts），所以等它跑完再点导航切到一键分发
    await page.waitForFunction(() => /端口/.test((document.querySelector('#engineInfo') || {}).textContent || ''), null, { timeout: 20000 });
    await page.click('.nav-item[data-view="distribute"]');
    await page.waitForSelector('#distBatch', { state: 'visible', timeout: 20000 });
    await page.waitForFunction(() => typeof window.DistBatch.items === 'function', null, { timeout: 15000 });

    ok('批量卡出现', await page.isVisible('#distBatch'));
    ok('队列初始为空', (await page.evaluate(() => window.DistBatch.items().length)) === 0);

    // 一次选两个视频 -> 两条队列项
    await page.setInputFiles('#distBatchFiles', [
      { name: '第一条.mp4', mimeType: 'video/mp4', buffer: fakeMp4() },
      { name: '第二条.mp4', mimeType: 'video/mp4', buffer: fakeMp4() },
    ]);
    await page.waitForFunction(() => window.DistBatch.items().length === 2, null, { timeout: 10000 });
    let items = await page.evaluate(() => window.DistBatch.items());
    ok('多选两个视频生成两条', items.length === 2, items.map((i) => i.title).join(' / '));
    ok('标题取文件名', items[0].title === '第一条' && items[1].title === '第二条');
    ok('两条都是待分发', items.every((i) => i.status === 'ready'));

    // 目标账号：两个账号都勾上，再“应用到全部”
    await page.evaluate(({ a, b }) => {
      S.distAccountIds = [a, b];
      renderDistAccounts();
      if (typeof syncDistAccountChecks === 'function') syncDistAccountChecks();
      syncDistGuard();
    }, { a: accountA.id, b: accountB.id });
    await page.click('#btnDistBatchApplyAccounts');
    items = await page.evaluate(() => window.DistBatch.items());
    ok('当前账号应用到全部', items.every((i) => i.accountIds.length === 2), JSON.stringify(items.map((i) => i.accountIds.length)));

    // 微调第一条：载入 -> 改标题 -> 自动保存
    await page.click('[data-batch-id] [data-batch-edit]');
    await page.waitForFunction(() => !document.querySelector('#distBatchEditBar').classList.contains('hidden'), null, { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#distTitle').value === '第一条', null, { timeout: 8000 });
    await page.fill('#distTitle', '微调后的标题');
    await page.waitForTimeout(500);
    items = await page.evaluate(() => window.DistBatch.items());
    ok('微调标题自动写回队列', items[0].title === '微调后的标题', items[0].title);

    // 完成微调后批量跑
    await page.click('#btnDistBatchSave');
    await page.click('#btnDistBatchRun');
    try {
      await page.waitForFunction(() => window.DistBatch.items().every((i) => ['done', 'partial', 'failed', 'invalid'].includes(i.status)), null, { timeout: 40000 });
    } catch (error) {
      const dump = await page.evaluate(() => ({
        items: window.DistBatch.items(),
        hint: (document.querySelector('#distBatchHint') || {}).textContent,
        runDisabled: (document.querySelector('#btnDistBatchRun') || {}).disabled,
        progress: (document.querySelector('#distBatchProgressText') || {}).textContent,
        distJob: S.distJob,
      })).catch((evalError) => ({ evalError: String(evalError) }));
      console.error('TIMEOUT DUMP ' + JSON.stringify({ dump, runs: runs.length, jobReqs, errors }, null, 2));
      throw error;
    }
    items = await page.evaluate(() => window.DistBatch.items());
    ok('两条都跑完', items.every((i) => i.status === 'done'), JSON.stringify(items.map((i) => i.status)));
    ok('两次依次调用 run 接口', runs.length === 2, String(runs.length));
    ok('第一条发送的是微调后的标题', /name="title"\r\n\r\n微调后的标题/.test(runs[0] || ''));
    ok('第二条仍是原标题', /name="title"\r\n\r\n第二条/.test(runs[1] || ''));
    ok('两条分属不同任务号', items[0].jobId === 'job-1' && items[1].jobId === 'job-2', JSON.stringify(items.map((i) => i.jobId)));
    ok('串行执行（第二条晚于第一条 2 秒以上）', runTimes.length === 2 && runTimes[1] - runTimes[0] >= 2000, runTimes.length === 2 ? String(runTimes[1] - runTimes[0]) + 'ms' : 'n/a');

    // 纯文本按单独一行 --- 切成两篇文章
    await page.setInputFiles('#distBatchFiles', [
      { name: '两篇合集.txt', mimeType: 'text/plain', buffer: Buffer.from('标题甲\n正文甲\n---\n标题乙\n正文乙', 'utf8') },
    ]);
    await page.waitForFunction(() => window.DistBatch.items().length === 4, null, { timeout: 10000 });
    items = await page.evaluate(() => window.DistBatch.items());
    ok('纯文本按 --- 切成两篇文章',
      items[2].contentType === 'article' && items[2].title === '标题甲' && items[3].title === '标题乙',
      items.slice(2).map((i) => i.title + '/' + i.contentType).join(' / '));

    ok('页面没有未捕获异常', errors.length === 0, errors.join(' | '));
  } finally {
    if (browser) await browser.close().catch(() => {});
    child.kill();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  }

  const failed = checks.filter((check) => !check.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} 通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
