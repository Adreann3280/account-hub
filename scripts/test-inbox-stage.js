'use strict';
/**
 * 收件箱 → 一键分发（待确认再发布）回归测试
 *
 * 覆盖：
 *   1. 收件箱勾选多条 → 点「同步到一键分发」→ 只预填表单，不创建任务
 *   2. 预填内容正确：标题 / 文案 / 话题 / 目标账号 / 视频与封面文件
 *   3. 执行模式落在「填好待确认」，账号只勾选收件箱里选中的那几个
 *   4. 点「开始分发」才 POST /api/distribute/run，并在任务建好后回写收件箱状态与 jobId
 *   5. 提交完自动载入下一条，素材换成下一条自己的
 *   6. B 站竖版（720×1280）在真实服务端探针 + 校验下不再被拦（规格修复的端到端验证）
 *
 * 全部使用临时目录里的合成素材与空数据库，不碰真实账号、不上传真实平台。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-inbox-stage-'));
const uploadDir = path.join(dataDir, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
process.env.AH_DATA_DIR = dataDir;
process.env.YICHEN_VAULT_DIR = path.join(dataDir, 'isolated-vault');

/* ---------- 合成素材（只用文件头，不依赖 ffmpeg） ---------- */

function crc32(buf) {
  let n = 0xffffffff;
  for (const v of buf) {
    n ^= v;
    for (let j = 0; j < 8; j++) n = (n >>> 1) ^ (0xedb88320 & -(n & 1));
  }
  return (n ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const t = Buffer.from(type, 'latin1');
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  t.copy(b, 4);
  data.copy(b, 8);
  b.writeUInt32BE(crc32(Buffer.concat([t, data])), b.length - 4);
  return b;
}
function makePng(width, height, file) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.alloc((width * 3 + 1) * 2))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]));
  return file;
}
function box(type, payload) {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(8 + payload.length, 0);
  b.write(type, 4, 'latin1');
  payload.copy(b, 8);
  return b;
}
function makeMp4(width, height, seconds, file) {
  const ftyp = Buffer.alloc(16);
  ftyp.write('isom', 0, 'latin1');
  ftyp.writeUInt32BE(0x200, 4);
  ftyp.write('isomiso2avc1mp4', 8, 'latin1');
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  mvhd.writeUInt32BE(0x00010000, 20);
  mvhd.writeUInt16BE(0x0100, 24);
  mvhd.writeUInt32BE(0x00010000, 36);
  mvhd.writeUInt32BE(0x00010000, 52);
  mvhd.writeUInt32BE(0x40000000, 68);
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(1, 12);
  tkhd.writeInt32BE(0x00010000, 40);
  tkhd.writeInt32BE(0x00010000, 52);
  tkhd.writeUInt32BE(Math.round(width * 65536), 76);
  tkhd.writeUInt32BE(Math.round(height * 65536), 80);
  fs.writeFileSync(file, Buffer.concat([
    box('ftyp', ftyp),
    box('moov', Buffer.concat([box('mvhd', mvhd), box('trak', box('tkhd', tkhd))])),
    box('mdat', Buffer.alloc(2048)),
  ]));
  return file;
}

const v1 = makeMp4(720, 1280, 42, path.join(uploadDir, '竖版 A.mp4'));
const v2 = makeMp4(1080, 1920, 30, path.join(uploadDir, '竖版 B.mp4'));
const c1 = makePng(1080, 1920, path.join(uploadDir, '封面 A.png'));
const c2 = makePng(1080, 1920, path.join(uploadDir, '封面 B.png'));

/* ---------- 夹具数据 ---------- */

const { buildFingerprint } = require('../lib/fingerprint');
const store = require('../lib/store');

const bili = store.createAccount({ platform: 'bilibili', nickname: 'B站竖版号', fingerprint: buildFingerprint('stage-bili') });
const douyin = store.createAccount({ platform: 'douyin', nickname: '抖音号', fingerprint: buildFingerprint('stage-douyin') });
const other = store.createAccount({ platform: 'toutiao', nickname: '不该被勾选', fingerprint: buildFingerprint('stage-other') });

const fileInfo = (file, name, sizeMB) => ({ name, sizeMB, path: file, url: '/uploads/' + path.basename(file) });

const itemA = store.createInboxItem({
  sourceMsgId: 'stage-a',
  sourceChat: '测试会话',
  contentType: 'video',
  title: '竖版稿件 A',
  desc: 'A 的发布文案',
  topics: ['#竖版', '#测试'],
  video: fileInfo(v1, '竖版 A.mp4', 12.5),
  cover: fileInfo(c1, '封面 A.png', 1.2),
  accountIds: [bili.id, douyin.id],
});
const itemB = store.createInboxItem({
  sourceMsgId: 'stage-b',
  sourceChat: '测试会话',
  contentType: 'video',
  title: '竖版稿件 B',
  desc: 'B 的发布文案',
  topics: ['#第二条'],
  video: fileInfo(v2, '竖版 B.mp4', 8),
  cover: fileInfo(c2, '封面 B.png', 0.9),
  accountIds: [bili.id, douyin.id],
});
store.flush();

const PORT = 5194;
const base = 'http://127.0.0.1:' + PORT;
const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  windowsHide: true,
  env: { ...process.env, AH_PORT: String(PORT), AH_NO_SEED: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (b) => { logs += b; });
child.stderr.on('data', (b) => { logs += b; });

const checks = [];
function ok(name, cond, detail) {
  assert.ok(cond, name + (detail ? ' → ' + detail : ''));
  checks.push(name);
  console.log('  ✓ ' + name);
}

(async () => {
  let browser;
  try {
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(base + '/api/meta');
        if (r.ok) break;
      } catch (e) {}
      if (child.exitCode !== null) throw new Error(logs);
      await new Promise((r) => setTimeout(r, 150));
    }

    const { chromium } = require('playwright-core');
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    const runPosts = [];
    const patches = [];
    const previews = [];
    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/api/distribute/run')) {
        const body = req.postDataBuffer() ? req.postDataBuffer().toString('latin1') : '';
        runPosts.push(body);
      }
      if (req.method() === 'PATCH' && /\/api\/inbox\//.test(url)) {
        try { patches.push({ url, body: JSON.parse(req.postData() || '{}') }); } catch (e) { patches.push({ url, body: null }); }
      }
    });
    page.on('response', async (res) => {
      if (!res.url().includes('/api/distribute/preview')) return;
      try { previews.push(await res.json()); } catch (e) {}
    });
    await page.route('**/api/distribute/run', (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, jobId: 'job_stage_fixture' }) })
    );
    await page.route('**/api/jobs/**', (route) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          job: { id: 'job_stage_fixture', status: 'running', mode: 'fill', title: '竖版稿件 A', items: [], content: { title: '竖版稿件 A' } },
        }),
      })
    );

    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.click('.nav-item[data-view="inbox"]');
    await page.waitForSelector('#inboxList .inbox-card');

    console.log('\n[1] 收件箱多选');
    ok('两条视频草稿都在队列里可勾选', (await page.locator('[data-pick]').count()) >= 2);
    ok('未选择时「同步到一键分发」不可用', await page.locator('#btnInboxStage').isDisabled());
    await page.check('[data-pick="' + itemA.id + '"]');
    await page.check('[data-pick="' + itemB.id + '"]');
    ok('勾选计数为 2 条', (await page.locator('#inboxPicked').textContent()).includes('已选 2 条'));
    ok('勾选后按钮可用', !(await page.locator('#btnInboxStage').isDisabled()));

    console.log('\n[2] 同步 → 只预填，不建任务');
    await page.click('#btnInboxStage');
    await page.waitForSelector('#view-distribute:not(.hidden)', { timeout: 15000 });
    await page.waitForSelector('#distBasket:not(.hidden)', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('#distTitle').value.trim().length > 0, null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector('#distVideo').files.length === 1, null, { timeout: 20000 });

    const title1 = (await page.inputValue('#distTitle')).trim();
    const desc1 = await page.inputValue('#distDesc');
    const topics1 = await page.inputValue('#distTopics');
    const videoName1 = await page.locator('#distVideo').evaluate((el) => el.files[0].name);
    // 封面现在是竖版 / 横版两个槽，收件箱只有一张封面，落哪个槽由图片方向决定
    const coverName1 = await page.evaluate(() => {
      for (const sel of ['#distCoverPortrait', '#distCoverLandscape']) {
        const el = document.querySelector(sel);
        if (el && el.files.length) return el.files[0].name;
      }
      return '';
    });
    ok('同步后切到一键分发且没有创建任务', runPosts.length === 0, '已发出 ' + runPosts.length + ' 次 /api/distribute/run');
    ok('篮子显示 2 条待确认', (await page.locator('.dist-basket-chip').count()) === 2);
    ok('进度停在第 1 条', (await page.locator('#distBasketProgress').textContent()).startsWith('1 / 2'));
    ok('标题按收件箱内容预填', ['竖版稿件 A', '竖版稿件 B'].includes(title1), title1);
    ok('正文按收件箱内容预填', desc1 === (title1.endsWith('A') ? 'A 的发布文案' : 'B 的发布文案'), desc1);
    ok('话题按收件箱内容预填', topics1.includes('#竖版') || topics1.includes('#第二条'), topics1);
    const expectVideo = title1.endsWith('A') ? '竖版 A.mp4' : '竖版 B.mp4';
    ok('视频文件已带进表单', videoName1 === expectVideo, videoName1);
    ok('封面文件已带进表单', coverName1 === (title1.endsWith('A') ? '封面 A.png' : '封面 B.png'), coverName1);
    ok('执行模式默认「填好待确认」', await page.locator('#distModes .mode-card[data-mode="fill"]').evaluate((el) => el.classList.contains('active')));

    const checked = await page.locator('#distAccounts input[data-acc]:checked').evaluateAll((list) => list.map((x) => x.dataset.acc).sort());
    ok('只勾选收件箱里选中的账号', JSON.stringify(checked) === JSON.stringify([bili.id, douyin.id].sort()), checked.join(','));
    ok('未选中的账号保持未勾选', !checked.includes(other.id));

    // 合成 MP4 浏览器解不出元数据，这里以服务端探针的预览结果为准（真实素材两者一致）
    const previewDeadline = Date.now() + 25000;
    while (!previews.some((p) => p && p.media && p.media.video && p.media.video.width) && Date.now() < previewDeadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const expectedWidth = title1.endsWith('A') ? 720 : 1080;
    const preview = previews.find((p) => p && p.media && p.media.video && p.media.video.width === expectedWidth);
    ok('服务端探针读到当前草稿的竖版尺寸（顺序允许 A/B）', !!preview, JSON.stringify(previews.map((p) => p && p.media && p.media.video)));
    ok('B 站不再因竖版报错（mediaErrors 为空）', !!preview && (preview.mediaErrors || []).length === 0,
      preview ? JSON.stringify(preview.mediaErrors) : '无预览响应');
    ok('前端规格面板未拦',
      !(await page.locator('#distMedia').evaluate((el) => el.classList.contains('has-error'))),
      await page.locator('#distMediaErrors').textContent());
    await page.waitForFunction(() => /通过/.test(document.querySelector('#distMediaBadge').textContent), null, { timeout: 15000 });
    ok('规格面板用服务端真实参数给出「通过」',
      /通过/.test(await page.locator('#distMediaBadge').textContent()),
      await page.locator('#distMediaSummary').textContent());

    console.log('\n[3] 确认后才真正发布，并回写收件箱');
    await page.waitForFunction(() => !document.querySelector('#btnDistRun').disabled, null, { timeout: 20000 });
    await page.click('#btnDistRun');
    await page.waitForFunction((expect) => {
      const p = document.querySelector('#distBasketProgress');
      return p && /已提交 1/.test(p.textContent) && document.querySelector('#distTitle').value.trim() === expect;
    }, title1.endsWith('A') ? '竖版稿件 B' : '竖版稿件 A', { timeout: 25000 });

    ok('点「开始分发」才创建任务', runPosts.length === 1, String(runPosts.length));
    const posted = runPosts[0] || '';
    ok('任务模式为填好待确认（mode=fill）', /name="mode"[\s\S]{0,8}fill/.test(posted));
    ok('任务带上视频文件与账号', posted.includes('name="video"') && posted.includes(bili.id));

    const submittedId = title1.endsWith('A') ? itemA.id : itemB.id;
    const patch = patches.filter((p) => p.url.includes(submittedId)).find((p) => p.body && p.body.status === 'submitted');
    ok('已提交的这条回写收件箱状态', !!patch, JSON.stringify(patches.map((p) => p.body && p.body.status)));
    ok('回写带上 jobId', !!patch && patch.body.jobId === 'job_stage_fixture', patch && patch.body.jobId);

    const saved = await (await fetch(base + '/api/inbox/' + submittedId)).json();
    ok('收件箱记录变成「已提交」', saved.item.status === 'submitted' && saved.item.jobId === 'job_stage_fixture',
      saved.item.status + '/' + saved.item.jobId);

    console.log('\n[4] 自动载入下一条');
    const title2 = (await page.inputValue('#distTitle')).trim();
    const videoName2 = await page.locator('#distVideo').evaluate((el) => (el.files.length ? el.files[0].name : ''));
    ok('自动载入另一条内容', title2 !== title1 && ['竖版稿件 A', '竖版稿件 B'].includes(title2), title2);
    ok('素材换成下一条自己的视频', videoName2 === (title2.endsWith('A') ? '竖版 A.mp4' : '竖版 B.mp4'), videoName2);
    ok('已提交的条目标记为完成', (await page.locator('.dist-basket-chip.done').count()) === 1);

    ok('页面无 JS 报错', pageErrors.length === 0, pageErrors.join(' | '));

    console.log('\n' + JSON.stringify({ pass: true, checks: checks.length, fixtures: dataDir }, null, 2));
  } catch (e) {
    console.error('✗ 失败：' + (e && e.message));
    if (logs) console.error('--- 服务端日志 ---\n' + logs.slice(-2000));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    child.kill();
  }
})();
