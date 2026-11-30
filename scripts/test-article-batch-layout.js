'use strict';
/**
 * 一键分发 · 批量队列文章排版回归（public/dist-batch.js + public/article-import.js）
 *
 * 复现路径：贴入/拖入 .docx → 队列里「微调」（载入、什么都不改、保存）→ 分发。
 * 期望：发给服务端的 articleBlocks 仍然带 html（加粗/斜体/下划线）且图片块还在原来的段落之间；
 * 载入微调时 #distDesc 必须保留【图片 N】标记，编辑区不能被压成 esc()+<br>。
 *
 * 只 mock 两个写接口：POST /api/distribute/run、GET /api/jobs/:id；docx 走真实导入接口。
 *   node scripts/test-article-batch-layout.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-batch-'));
process.env.AH_DATA_DIR = dataDir;
const PORT = Number(process.env.AH_TEST_PORT || 5199);
const base = `http://127.0.0.1:${PORT}`;

const store = require('../lib/store');
const { buildFingerprint } = require('../lib/fingerprint');
const { buildArticleDocx } = require('../lib/article-docx');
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

/* 1×1 PNG：批量队列只校验后缀/类型，docx 生成器需要真实 PNG 头与尺寸 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function multipartField(buffer, contentType, name) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) return null;
  const boundary = Buffer.from('--' + (match[1] || match[2]).trim());
  const at = buffer.indexOf(Buffer.from('name="' + name + '"'));
  if (at < 0) return null;
  let start = buffer.indexOf('\r\n\r\n', at);
  if (start < 0) return null;
  start += 4;
  const end = buffer.indexOf(boundary, start);
  let part = end < 0 ? buffer.subarray(start) : buffer.subarray(start, end);
  if (part.length >= 2 && part[part.length - 2] === 13 && part[part.length - 1] === 10) part = part.subarray(0, part.length - 2);
  return part.toString('utf8');
}

function articleBlocksOf(run) {
  const raw = multipartField(run.body, run.contentType, 'articleBlocks');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function flattenProblem(blocks) {
  const texts = blocks.filter((block) => block.type === 'text');
  const rich = texts.some((block) => /<(?:strong|b|u|em|i)\b/i.test(block.html || ''));
  const imageAt = blocks.findIndex((block) => block.type === 'image');
  const textAfterImage = imageAt >= 0 && blocks.slice(imageAt + 1).some((block) => block.type === 'text');
  return { rich, imageAt, textAfterImage };
}

async function main() {
  const account = store.createAccount({
    platform: 'toutiao',
    nickname: '排版回归',
    fingerprint: buildFingerprint('article-batch-layout'),
  });

  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: Object.assign({}, process.env, { AH_PORT: String(PORT), AH_NO_SEED: '1', AH_DATA_DIR: dataDir }),
    stdio: 'ignore',
  });

  let browser = null;
  try {
    await waitServer();

    const runs = [];
    let jobSeq = 0;
    browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(String((error && error.stack) || (error && error.message) || error)));
    page.on('dialog', (dialog) => dialog.accept());

    await page.route('**/api/distribute/run', async (route) => {
      const request = route.request();
      runs.push({ body: request.postDataBuffer(), contentType: request.headers()['content-type'] || '' });
      jobSeq += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ jobId: 'job-' + jobSeq, scheduledAt: null, skippedAccounts: [], capabilityWarnings: [] }),
      });
    });
    await page.route('**/api/jobs/job-*', async (route) => {
      const id = route.request().url().split('/').pop();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id,
          status: 'finished',
          contentType: 'article',
          goal: 'upload',
          items: [{ accountId: account.id, platform: 'toutiao', status: 'success', executionStatus: 'completed' }],
        }),
      });
    });

    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof setView === 'function' && window.DistBatch, null, { timeout: 15000 });
    await page.waitForFunction(() => /端口/.test((document.querySelector('#engineInfo') || {}).textContent || ''), null, { timeout: 20000 });
    await page.click('.nav-item[data-view="distribute"]');
    await page.waitForSelector('#distBatch', { state: 'visible', timeout: 20000 });

    // 真实走 Word 导入：带标题、加粗/斜体/下划线、居中段，以及夹在两段之间的配图
    const imagePath = path.join(dataDir, 'layout.png');
    fs.writeFileSync(imagePath, PNG_1X1);
    const desc = '第一部分\n加粗与斜体与下划线\n结尾段落\n';
    const articleBlocks = [
      { type: 'text', text: '第一部分\n', html: '<h2>第一部分</h2>' },
      { type: 'text', text: '加粗与斜体与下划线\n', html: '<p><strong>加粗</strong>与<em>斜体</em>与<u>下划线</u></p>' },
      { type: 'image', imageIndex: 0 },
      { type: 'text', text: '结尾段落\n', html: '<p style="text-align:center">结尾段落</p>' },
    ];
    const docx = buildArticleDocx({
      title: '排版回归',
      desc,
      articleBlocks,
      images: [{ path: imagePath, name: 'layout.png' }],
    });

    await page.setInputFiles('#distBatchFiles', [{
      name: '排版回归.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: docx.buffer,
    }]);
    await page.waitForFunction(() => window.DistBatch.items().length === 1, null, { timeout: 20000 });
    let item = (await page.evaluate(() => window.DistBatch.items()))[0];
    ok('docx 导入为文章队列项', item.contentType === 'article', item.contentType + ' / ' + item.title);

    await page.evaluate((id) => {
      S.distAccountIds = [id];
      renderDistAccounts();
      if (typeof syncDistAccountChecks === 'function') syncDistAccountChecks();
      syncDistGuard();
    }, account.id);
    await page.click('#btnDistBatchApplyAccounts');
    item = (await page.evaluate(() => window.DistBatch.items()))[0];
    ok('账号已应用到队列项', (item.accountIds || []).length === 1, JSON.stringify(item.accountIds));

    // 1) 不微调直接分发：排版应当完整
    await page.click('[data-batch-id] [data-batch-send]');
    await page.waitForFunction(() => window.DistBatch.items()[0].status === 'done', null, { timeout: 30000 });
    const first = articleBlocksOf(runs[0] || { body: Buffer.alloc(0) });
    ok('直接分发带 articleBlocks', Array.isArray(first), first ? first.length + ' 块' : '缺失');
    ok('直接分发保留加粗/斜体/下划线', !!first && flattenProblem(first).rich, JSON.stringify(first && first.filter((b) => b.type === 'text').map((b) => b.html)));
    // Word 导入会把连续段落合并成一个文本块：结构是 [文本, 图片, 文本]
    ok('直接分发图片在段落之间', !!first && flattenProblem(first).imageAt === 1 && flattenProblem(first).textAfterImage, first ? 'imageAt=' + flattenProblem(first).imageAt : 'n/a');

    // 2) 点开「微调」：不改任何字，载入本身不得把编辑区压平
    await page.click('[data-batch-id] [data-batch-edit]');
    await page.waitForFunction(() => !document.querySelector('#distBatchEditBar').classList.contains('hidden'), null, { timeout: 8000 });
    await page.waitForFunction(() => {
      const preview = document.querySelector('#distArticlePreview');
      return preview && preview.textContent.includes('结尾段落');
    }, null, { timeout: 8000 });
    // scheduleAutoPreview 在载入后触发一次 snapshot，这里也等它跑完
    await page.waitForTimeout(1200);
    const loaded = await page.evaluate(() => {
      const preview = document.querySelector('#distArticlePreview');
      return {
        desc: document.querySelector('#distDesc').value,
        html: preview.innerHTML,
        figures: preview.querySelectorAll('[data-article-image]').length,
      };
    });
    ok('载入微调保留图片标记', /【图片\s+\d+】/.test(loaded.desc), JSON.stringify(loaded.desc));
    ok('载入微调保留加粗/斜体/下划线', /<(?:strong|b)\b/i.test(loaded.html) && /<u\b/i.test(loaded.html), loaded.html.slice(0, 200));
    ok('载入微调图片仍在原位置',
      loaded.html.indexOf('data-article-image') > 0 && loaded.html.indexOf('结尾段落') > loaded.html.indexOf('data-article-image'),
      'figureIndex=' + loaded.html.indexOf('data-article-image') + ' tail=' + loaded.html.indexOf('结尾段落'));

    // 3) 保存微调后再次分发：与第一次分发的结构一致
    await page.click('#btnDistBatchSave');
    await page.waitForFunction(() => document.querySelector('#distBatchEditBar').classList.contains('hidden'), null, { timeout: 8000 });
    await page.click('[data-batch-id] [data-batch-send]');
    await page.waitForFunction(() => window.DistBatch.items()[0].status === 'done' && window.DistBatch.items()[0].jobId === 'job-2', null, { timeout: 30000 });
    const second = articleBlocksOf(runs[1] || { body: Buffer.alloc(0) });
    ok('微调后再分发仍带 articleBlocks', Array.isArray(second), second ? second.length + ' 块' : '缺失');
    ok('微调后排版未被压平', !!second && flattenProblem(second).rich && flattenProblem(second).imageAt === 1 && flattenProblem(second).textAfterImage,
      second ? JSON.stringify(flattenProblem(second)) : 'n/a');
    ok('两次分发的 articleBlocks 完全一致',
      !!first && !!second && JSON.stringify(first) === JSON.stringify(second),
      first && second ? JSON.stringify({ first, second }).slice(0, 600) : 'n/a');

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
