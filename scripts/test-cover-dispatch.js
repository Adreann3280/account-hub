'use strict';
/**
 * 封面双槽 → 服务端分发 回归测试（真实服务端 + 临时库，不发布、不开浏览器）
 *
 * 覆盖：
 *   1. /api/distribute/preview 认 coverPortrait / coverLandscape 两个上传字段
 *   2. 每个账号只拿"它该拿的那张"：抖音竖版、B 站横版
 *   3. coverRoute 可以按平台人为指定，服务端照办
 *   4. 缺一个方向时给出 cover_slot_fallback 提示，而不是硬拦
 *   5. 任务存档后的内容（content.covers + coverRoute）交给最终闸门时结论一致
 *
 * 跑法：node scripts/test-cover-dispatch.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const SAMPLES = path.join(root, 'data', 'samples');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cover-dispatch-'));
process.env.AH_DATA_DIR = dataDir;

const store = require('../lib/store');
const mediaSpec = require('../lib/media-spec');
const coverResolve = require('../public/cover-resolve');
const { getPlatform } = require('../lib/platforms');

function buildFingerprint(seed) {
  return { seed, ua: 'test', viewport: { width: 1440, height: 900 }, platform: 'win32' };
}

const douyin = store.createAccount({ platform: 'douyin', nickname: '抖音竖版号', fingerprint: buildFingerprint('cover-douyin') });
const bili = store.createAccount({ platform: 'bilibili', nickname: 'B站横版号', fingerprint: buildFingerprint('cover-bili') });

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitReady(base, ms) {
  const deadline = Date.now() + (ms || 30000);
  while (Date.now() < deadline) {
    try {
      const r = await fetch(base + '/api/meta');
      if (r.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('服务端 30s 内没起来：' + base);
}

function fileBlob(filePath, type) {
  return new File([fs.readFileSync(filePath)], path.basename(filePath), { type });
}

/** 组和多部分表单：视频用样例 mp4，封面用两张现成样图 */
function buildForm(accountIds, opts) {
  const o = opts || {};
  const fd = new FormData();
  fd.append('video', fileBlob(path.join(SAMPLES, 'test-vertical.mp4'), 'video/mp4'));
  fd.append('videoWidth', '1080');
  fd.append('videoHeight', '1920');
  fd.append('videoDuration', '20');
  if (o.portrait !== false) {
    fd.append('coverPortrait', fileBlob(path.join(SAMPLES, 'cover-3x4.png'), 'image/png'));
    fd.append('coverPortraitWidth', '1080');
    fd.append('coverPortraitHeight', '1440');
  }
  if (o.landscape !== false) {
    fd.append('coverLandscape', fileBlob(path.join(SAMPLES, 'cover-16x9.png'), 'image/png'));
    fd.append('coverLandscapeWidth', '1920');
    fd.append('coverLandscapeHeight', '1080');
  }
  if (o.coverRoute) fd.append('coverRoute', JSON.stringify(o.coverRoute));
  fd.append('contentType', 'video');
  fd.append('title', '封面双槽回归');
  fd.append('desc', '只验证封面分发链路，不发布。');
  fd.append('topics', '封面,回归');
  fd.append('accountIds', JSON.stringify(accountIds));
  return fd;
}

(async () => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: Object.assign({}, process.env, { AH_PORT: String(port), AH_DATA_DIR: dataDir }),
    stdio: 'ignore',
  });
  try {
    await waitReady(base);
    const ids = [douyin.id, bili.id];

    /* ① 两张封面齐备：按平台分发 */
    const res1 = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm(ids) });
    const r1 = await res1.json();
    assert.equal(res1.status, 200, '预览应成功：' + JSON.stringify(r1).slice(0, 300));
    assert.ok(r1.covers && r1.covers.portrait && r1.covers.landscape, '响应要带回两个封面槽');
    assert.equal(r1.covers.portrait.width, 1080);
    assert.equal(r1.covers.landscape.width, 1920);
    const itemOf = (r, id) => (r.items || []).find((i) => i.accountId === id) || {};
    assert.equal(itemOf(r1, douyin.id).coverSlot, 'portrait', '抖音拿竖版');
    assert.equal(itemOf(r1, bili.id).coverSlot, 'landscape', 'B 站拿横版');
    assert.match(itemOf(r1, douyin.id).cover.name, /cover-3x4/, '抖音那张就是竖版文件');
    assert.match(itemOf(r1, bili.id).cover.name, /cover-16x9/, 'B 站那张就是横版文件');
    assert.equal((r1.mediaErrors || []).length, 0, '两张都在时不该有硬性错误');
    console.log('PASS ① 预览按平台分封面：抖音=' + itemOf(r1, douyin.id).cover.name + '，B 站=' + itemOf(r1, bili.id).cover.name);

    /* ② 人为指定：抖音改用横版 */
    const res2 = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm(ids, { coverRoute: { douyin: 'landscape' } }) });
    const r2 = await res2.json();
    assert.equal(itemOf(r2, douyin.id).coverSlot, 'landscape', 'coverRoute 要覆盖平台默认');
    assert.match(itemOf(r2, douyin.id).cover.name, /cover-16x9/);
    console.log('PASS ② coverRoute 人为指定生效：抖音 → 横版');

    /* ③ 只给竖版：B 站用竖版兜底并给出提示，不拦发送 */
    const res3 = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm(ids, { landscape: false }) });
    const r3 = await res3.json();
    assert.equal(res3.status, 200, '缺横版不该 422');
    assert.equal(itemOf(r3, bili.id).coverSlot, 'portrait', '没有横版就用竖版兜底');
    assert.equal(itemOf(r3, bili.id).coverFallback, true, '兜底要标出来');
    const fb = (r3.mediaWarnings || []).filter((w) => w.id === 'cover_slot_fallback');
    assert.equal(fb.length, 1, '只给缺图的那个平台一条兜底提示：' + JSON.stringify((r3.mediaWarnings || []).map((w) => w.id)));
    assert.match(fb[0].fix, /裁剪/, '提示要告诉用户去裁剪：' + fb[0].fix);
    console.log('PASS ③ 缺横版时降级为竖版兜底并提示裁剪：' + fb[0].reason.slice(0, 40) + '…');

    /* ④ 存档内容（/run 写进 job.content 的形态）过最终闸门时结论一致 */
    // 存档形态里 covers 的每一项都必须带 path —— 发布引擎要按 path 读文件。
    // 不要复用 /preview 的响应：那是给人看的摘要，不含 path，拿它构造 content 会被
    // validateContent 当成"没有封面"而跳过槽位分配。
    const portraitFile = { name: 'cover-3x4.png', path: path.join(SAMPLES, 'cover-3x4.png'), width: 1080, height: 1440 };
    const landscapeFile = { name: 'cover-16x9.png', path: path.join(SAMPLES, 'cover-16x9.png'), width: 1920, height: 1080 };
    const content = {
      cover: portraitFile,
      covers: { portrait: portraitFile, landscape: landscapeFile },
      coverRoute: { douyin: 'landscape' },
      video: { name: 'v.mp4', path: path.join(SAMPLES, 'test-vertical.mp4'), width: 1080, height: 1920, durationSec: 20 },
    };
    const finalDouyin = mediaSpec.validateContent(content, getPlatform('douyin'));
    assert.equal(finalDouyin.assignments.douyin.slot, 'landscape', '执行前最后一道闸也要认人为指定');
    const finalBili = mediaSpec.validateContent(Object.assign({}, content, { coverRoute: {} }), getPlatform('bilibili'));
    assert.equal(finalBili.assignments.bilibili.slot, 'landscape', '没指定时按平台默认拿横版');
    assert.equal(finalBili.errors.length, 0, '双封面齐备时不该有硬性错误');
    // 只有竖版的存档：B 站兜底用竖版，且不因此拦发送
    const onlyPortrait = mediaSpec.validateContent(
      Object.assign({}, content, { covers: { portrait: portraitFile }, coverRoute: {} }),
      getPlatform('bilibili')
    );
    assert.equal(onlyPortrait.assignments.bilibili.slot, 'portrait');
    assert.equal(onlyPortrait.errors.length, 0, '兜底不算硬性错误');
    console.log('PASS ④ 任务存档后的内容在发布引擎那侧解析结果一致');

    /* ⑤ 规则与前端同一份 */
    assert.equal(coverResolve.resolve(r1.covers, 'douyin', {}).slot, 'portrait');
    assert.equal(coverResolve.resolve(r1.covers, 'bilibili', {}).slot, 'landscape');
    console.log('PASS ⑤ 前端 / 服务端 / 发布引擎共用 cover-resolve.js');

    console.log('\nALL PASS: 封面双槽 → 服务端分发');
  } finally {
    try { child.kill(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
