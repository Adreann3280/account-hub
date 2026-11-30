'use strict';
/* 上传链路的验证：「一键分发」右上角刷新前后，视频真的被上传过、上传副本不残留、刷新不会让上传失效。
 *
 * 与 test-dist-refresh-cancel.js 的分工：
 *   - 那个用静态夹具，验「刷新只打一次终止接口、表单字段一个不少」；
 *   - 这个起**真服务器**（临时数据目录 + 随机端口），走真的 multipart 上传：
 *       /api/distribute/media （素材上传，拿到 mediaId，响应结束后临时副本必须被清掉）
 *       /api/distribute/preview（用 mediaId 拿描述生成预览）
 *     断言刷新之后：预览还在、表单还在、上传目录仍然干净、再点预览照样能上传。
 * 全程只碰临时数据目录，不连真实账号、不发真实内容。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const output = process.env.AH_TEST_DATA_DIR || path.join(root, 'shots');
fs.mkdirSync(output, { recursive: true });

const ACCOUNT_ID = 'refresh-upload-account';
const ACCOUNT = {
  id: ACCOUNT_ID, platform: 'douyin', nickname: '刷新上传验证号', group: '测试',
  fingerprint: require('../lib/fingerprint').buildFingerprint(ACCOUNT_ID),
};

/* 真 mp4：规格探测（服务端 ffprobe）才走得通，否则预览会停在「待校验」 */
function pickVideo() {
  const candidates = [
    path.join(root, 'data', 'samples', 'ks-test.mp4'),
    path.join(root, '.tmp-acceptance', 'media', 'test-landscape-16x9.mp4'),
    path.join(root, 'data', 'samples', 'test-vertical.mp4'),
  ];
  const found = candidates.find((file) => fs.existsSync(file) && fs.statSync(file).size > 4096);
  if (!found) throw new Error('缺少可用的视频夹具（需要一个真 mp4 来验证上传）');
  return found;
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

(async () => {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-dist-refresh-upload-'));
  const uploadDir = path.join(isolated, 'uploads');
  fs.mkdirSync(uploadDir);
  fs.writeFileSync(path.join(isolated, 'db.json'), JSON.stringify({
    version: 1, accounts: [ACCOUNT], contents: [], metrics: [], logs: [], jobs: [],
  }));

  const videoPath = pickVideo();
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: isolated, AH_PORT: String(port), AH_NO_SEED: '1',
      YICHEN_VAULT_DIR: path.join(isolated, 'vault') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });

  const base = 'http://127.0.0.1:' + port;
  const uploadFiles = () => fs.readdirSync(uploadDir).sort();
  let browser;
  try {
    let ready = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) throw new Error('夹具服务器退出了：' + logs);
      try {
        const response = await fetch(base + '/api/accounts');
        if (response.status === 200) { ready = true; break; }
      } catch (_) { /* 还没监听 */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, '服务器没起来：' + logs);
    assert.deepEqual(uploadFiles(), [], '一开始上传目录应该是空的');

    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1080 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    /* 记录真实发出的上传/预览/终止请求 —— 这一条验证的核心证据 */
    const mediaCalls = [];
    const cancelCalls = [];
    page.on('response', async (response) => {
      const url = response.url();
      const request = response.request();
      let body = null;
      try { body = await response.json(); } catch (_) { /* 非 JSON */ }
      if (url.includes('/api/distribute/media') && request.method() === 'POST') {
        mediaCalls.push({ status: response.status(), mediaId: body && body.mediaId, bytes: request.postDataBuffer()?.length || 0 });
      }
      if (url.includes('/api/jobs/cancel') && request.method() === 'POST') {
        cancelCalls.push({ status: response.status(), body });
      }
    });

    await page.goto(base, { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    await page.locator('#distAccounts input[data-acc]').first().waitFor({ timeout: 20000 });

    /* ---- 填内容 + 选一个真视频 + 勾账号 ---- */
    await page.setInputFiles('#distVideo', videoPath);
    await page.fill('#distTitle', '刷新不该弄丢的上传验证标题');
    await page.fill('#distDesc', '这段正文用来确认刷新没有清空控制台。');
    await page.fill('#distTopics', '上传验证, 刷新');
    await page.check('[data-acc="' + ACCOUNT_ID + '"]');
    await page.waitForFunction(() => (S.distAccountIds || []).includes('refresh-upload-account'));

    /* ---- 触发预览：这一步会真的把视频 multipart 上传到服务端 ---- */
    await page.click('#btnDistPreview');
    await page.waitForFunction(() => S.distPreview !== null && S.distPreview !== undefined, null, { timeout: 60000 });
    assert.ok(mediaCalls.length >= 1, '预览必须真的把素材上传上去（/api/distribute/media）：' + JSON.stringify(mediaCalls));
    assert.equal(mediaCalls[0].status, 200, '素材上传要成功：' + JSON.stringify(mediaCalls[0]));
    assert.ok(mediaCalls[0].mediaId, '上传后应拿到 mediaId：' + JSON.stringify(mediaCalls[0]));
    /* 字节数不信浏览器端的统计（Playwright 对大 multipart 不保留 body），
     * 直接用服务端自己算出来的体积做证据：只有真的收到视频字节才会 > 1MB。 */
    const serverMedia = await page.evaluate(() => {
      const media = S.distPreview && S.distPreview.media;
      const video = media && (media.video || media);
      return video ? { sizeMB: video.sizeMB, width: video.width, height: video.height } : null;
    });
    assert.ok(serverMedia && serverMedia.sizeMB > 1,
      '服务端要收到真视频字节（它自己算出的体积应 > 1MB）：' + JSON.stringify(serverMedia));

    /* 预览素材是「只在这次请求里存在」的：响应结束就该被清掉，不给磁盘留垃圾 */
    await page.waitForTimeout(200);
    assert.deepEqual(uploadFiles(), [], '预览上传的临时副本在响应结束后必须被清理：' + JSON.stringify(uploadFiles()));

    const previewHtml = await page.locator('#distPreview').innerHTML();
    assert.ok(previewHtml.trim().length > 40, '预览面板应该渲染出内容');
    assert.ok(!/正在按平台规则适配/.test(previewHtml), '预览不能一直停在加载态');

    const before = await page.evaluate(() => ({
      title: document.querySelector('#distTitle').value,
      desc: document.querySelector('#distDesc').value,
      topics: document.querySelector('#distTopics').value,
      videoName: (document.querySelector('#distVideo').files[0] || {}).name || '',
      accounts: S.distAccountIds.slice(),
      type: S.distType,
      previewTitle: S.distPreview
        ? ((S.distPreview.items && S.distPreview.items[0] && S.distPreview.items[0].title)
          || (S.distPreview.content && S.distPreview.content.title) || '')
        : '',
    }));
    assert.equal(before.videoName, path.basename(videoPath), '视频应该已经选上');
    assert.ok(before.previewTitle, '预览结果里应该有内容标题：' + JSON.stringify(before.previewTitle));
    const mediaCountBeforeRefresh = mediaCalls.length;

    /* ---- 点右上角刷新：只终止分发，不动已经上传/预览好的内容 ---- */
    await page.click('#btnDistRefresh');
    await page.waitForFunction(() => S.distRefreshBusy === false, null, { timeout: 30000 });

    assert.equal(cancelCalls.length, 1, '刷新要问一次终止接口：' + JSON.stringify(cancelCalls));
    assert.equal(cancelCalls[0].status, 200, '没有在跑的任务时终止接口也应是 200：' + JSON.stringify(cancelCalls[0]));

    const after = await page.evaluate(() => ({
      title: document.querySelector('#distTitle').value,
      desc: document.querySelector('#distDesc').value,
      topics: document.querySelector('#distTopics').value,
      videoName: (document.querySelector('#distVideo').files[0] || {}).name || '',
      accounts: S.distAccountIds.slice(),
      type: S.distType,
      previewTitle: S.distPreview
        ? ((S.distPreview.items && S.distPreview.items[0] && S.distPreview.items[0].title)
          || (S.distPreview.content && S.distPreview.content.title) || '')
        : '',
      previewHtmlLength: document.querySelector('#distPreview').innerHTML.trim().length,
    }));
    assert.equal(after.title, before.title, '刷新不能动标题');
    assert.equal(after.desc, before.desc, '刷新不能动正文');
    assert.equal(after.topics, before.topics, '刷新不能动话题');
    assert.equal(after.videoName, before.videoName, '刷新不能把选中的视频弄丢（丢了就没法重新上传）');
    assert.deepEqual(after.accounts, before.accounts, '刷新不能动已选账号');
    assert.equal(after.type, before.type, '刷新不能改内容类型');
    assert.equal(after.previewTitle, before.previewTitle, '刷新不能作废已有预览（否则用户还得再传一次视频）');
    assert.ok(after.previewHtmlLength > 40, '刷新后预览面板仍然是内容，不是空壳');
    assert.equal(mediaCalls.length, mediaCountBeforeRefresh, '刷新不该重新上传一遍素材：' + JSON.stringify(mediaCalls.map((c) => c.status)));
    assert.deepEqual(uploadFiles(), [], '刷新之后上传目录仍然要干净：' + JSON.stringify(uploadFiles()));

    const toastText = await page.locator('#toasts .toast').last().innerText();
    assert.match(toastText, /视频与文案已保留/, '刷新提示要说清楚内容没丢：' + toastText);

    /* ---- 刷新之后再点预览：上传链路必须还能用（这才是「没被刷新弄坏」） ---- */
    await page.click('#btnDistPreview');
    await page.waitForFunction(() => S.distPreview !== null, null, { timeout: 60000 });
    await page.waitForTimeout(200);
    assert.ok(mediaCalls.every((call) => call.status === 200), '刷新后的上传/预览也要成功：' + JSON.stringify(mediaCalls));
    assert.deepEqual(uploadFiles(), [], '刷新后再预览也不能在上传目录留残留：' + JSON.stringify(uploadFiles()));

    await page.locator('#view-distribute').screenshot({ path: path.join(output, 'dist-refresh-keeps-upload.png') });
    assert.deepEqual(errors, [], '上传/刷新链路不能有 JavaScript 报错');
    console.log('PASS: 真服务器上传链路（multipart 上传 → 预览 → 刷新 → 再预览），上传副本不留残留，刷新后视频/文案/预览全保留（截图 ' +
      path.join(output, 'dist-refresh-keeps-upload.png') + '）。');
  } finally {
    if (browser) await browser.close();
    if (child.exitCode === null) { const closed = once(child, 'exit'); child.kill(); await closed; }
    const absolute = path.resolve(isolated);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase(), '只清理临时目录');
    assert.ok(path.basename(absolute).startsWith('ah-dist-refresh-upload-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
