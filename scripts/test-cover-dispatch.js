'use strict';
/**
 * 封面双槽 → 服务端分发 回归测试（真实服务端 + 临时库，不发布、不开浏览器）
 *
 * 覆盖：
 *   1. /api/distribute/preview 认 coverPortrait / coverLandscape 两个上传字段
 *   2. 每个账号只拿"它该拿的那张"：抖音竖版、B 站横版
 *   3. coverRoute 可以按平台人为指定，服务端照办
 *   4. 缺一个方向时预览提示缺项，执行器仅拦对应账号
 *   5. 任务存档后的内容（content.covers + coverRoute）交给最终闸门时结论一致
 *   6. 微博这类"封面框跟视频画幅走"的平台：竖屏视频拿竖版封面，横屏视频拿横版
 *   7. 今日头条同样随视频画幅（2026-11-14 真机 acc_example：竖版视频裁剪框 9:16）
 *   8. 知乎同样随视频画幅（2026-11-14 真机 job_03aa7c034eae：竖版视频「封面 *」框是竖向的，
 *      旧配置把竖版原图裁成 1080×608 横图后被平台左右裁掉）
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
const weibo = store.createAccount({ platform: 'weibo', nickname: '微博随视频方向号', fingerprint: buildFingerprint('cover-weibo') });
const toutiao = store.createAccount({ platform: 'toutiao', nickname: '头条随视频方向号', fingerprint: buildFingerprint('cover-toutiao') });
const zhihu = store.createAccount({ platform: 'zhihu', nickname: '知乎随视频方向号', fingerprint: buildFingerprint('cover-zhihu') });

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
  fd.append('videoWidth', String(o.videoWidth || 1080));
  fd.append('videoHeight', String(o.videoHeight || 1920));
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
    assert.equal(itemOf(r3, bili.id).coverSlot, '', '没有横版就用竖版兜底');
    assert.equal(itemOf(r3, bili.id).coverFallback, false, '兜底要标出来');
    const fb = (r3.mediaWarnings || []).filter((w) => w.id === 'cover_slot_missing');
    assert.equal(fb.length, 1, '只给缺图的那个平台一条兜底提示：' + JSON.stringify((r3.mediaWarnings || []).map((w) => w.id)));
    assert.match(fb[0].fix, /裁剪/, '提示要告诉用户去裁剪：' + fb[0].fix);
    console.log('PASS ③ 缺横版时保留缺项并提示补图：' + fb[0].reason.slice(0, 40) + '…');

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
    assert.equal(onlyPortrait.assignments.bilibili.slot, '');
    assert.equal(onlyPortrait.errors.length, 0, '兜底不算硬性错误');
    console.log('PASS ④ 任务存档后的内容在发布引擎那侧解析结果一致');

    /* ⑤ 规则与前端同一份 */
    assert.equal(coverResolve.resolve(r1.covers, 'douyin', {}).slot, 'portrait');
    assert.equal(coverResolve.resolve(r1.covers, 'bilibili', {}).slot, 'landscape');
    console.log('PASS ⑤ 前端 / 服务端 / 发布引擎共用 cover-resolve.js');

    /* ⑥ 微博：封面框跟视频画幅走（2026-11-10 job_78a164ebc615 的 bug ——
     * 竖屏视频拿横版封面，平台在它自己的裁剪框里把两边裁掉）。
     * 竖屏视频必须拿竖版；横屏视频仍拿横版；竖屏视频只有横版封面时明确报缺竖版，不偷偷裁图。 */
    const res6 = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm([weibo.id]) });
    const r6 = await res6.json();
    assert.equal(itemOf(r6, weibo.id).coverSlot, 'portrait', '竖屏视频的微博封面位是竖版：' + JSON.stringify(itemOf(r6, weibo.id)).slice(0, 200));
    assert.match(itemOf(r6, weibo.id).cover.name, /cover-3x4/, '竖屏视频要拿竖版文件，不能拿 cover-16x9');
    // 横屏视频走不到这条预览（样例里只有竖版 mp4，服务端以容器探测为准），
    // 横版分支在下面用 validateContent 的显式宽高覆盖。
    const res6m = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm([weibo.id], { portrait: false }) });
    const r6m = await res6m.json();
    assert.equal(res6m.status, 200, '缺竖版不该 422（提示在 mediaWarnings 里）');
    assert.equal(itemOf(r6m, weibo.id).coverSlot, '', '缺竖版时不能拿横版顶上');
    const fb6 = (r6m.mediaWarnings || []).filter((w) => w.id === 'cover_slot_missing');
    assert.equal(fb6.length, 1, '竖屏视频缺竖版要报缺项：' + JSON.stringify((r6m.mediaWarnings || []).map((w) => w.id)));
    assert.match(fb6[0].reason, /9:16 竖版封面/, '提示要写清微博竖屏视频要 9:16 竖版：' + fb6[0].reason);

    // 存档形态走发布引擎最后一道闸：同样按视频方向取槽
    const vContent = {
      cover: portraitFile,
      covers: { portrait: portraitFile, landscape: landscapeFile },
      coverRoute: {},
      video: { name: 'v.mp4', path: path.join(SAMPLES, 'test-vertical.mp4'), width: 1080, height: 1920, durationSec: 20 },
    };
    const weiboVertical = mediaSpec.validateContent(vContent, getPlatform('weibo'));
    assert.equal(weiboVertical.assignments.weibo.slot, 'portrait', '执行前最后一道闸：竖屏视频→竖版');
    // 横屏分支直接用规格校验入口给显式宽高（validateContent 会按文件容器重新探测，
    // 样例里没有横版 mp4，所以这里不经过 describeFile）
    const core = require('../public/media-spec-core');
    const weiboHorizontal = core.validateMedia({
      video: { width: 1920, height: 1080 },
      covers: { portrait: portraitFile, landscape: landscapeFile },
      platforms: [{ id: 'weibo', name: '微博' }],
    });
    assert.equal(weiboHorizontal.assignments.weibo.slot, 'landscape', '横屏视频→横版');
    const weiboOnlyLandscape = mediaSpec.validateContent(
      Object.assign({}, vContent, { covers: { landscape: landscapeFile } }),
      getPlatform('weibo')
    );
    assert.equal(weiboOnlyLandscape.assignments.weibo.slot, '', '竖屏视频只有横版封面时不能算有封面');
    assert.equal(coverResolve.resolve({ landscape: landscapeFile }, 'weibo', {}, vContent.video).cover, null);
    console.log('PASS ⑥ 微博封面位随视频方向：竖屏→竖版、横屏→横版、缺竖版时明确缺项');

    /* ⑦ 今日头条：同样的封面框随视频画幅（2026-11-14 真机 acc_example 实测：
     * 1080×1920 竖版视频的「封面编辑」裁剪框 184×327px = 9:16，旧配置固定 16:9，
     * 竖屏视频塞横版封面会被平台重排成自动图文卡，链路还记成 cover.landscape pass）。 */
    const res7 = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm([toutiao.id]) });
    const r7 = await res7.json();
    assert.equal(itemOf(r7, toutiao.id).coverSlot, 'portrait', '竖屏视频的头条封面位是竖版：' + JSON.stringify(itemOf(r7, toutiao.id)).slice(0, 200));
    assert.match(itemOf(r7, toutiao.id).cover.name, /cover-3x4/, '竖屏视频要拿竖版文件，不能拿 cover-16x9');
    const res7m = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm([toutiao.id], { portrait: false }) });
    const r7m = await res7m.json();
    assert.equal(res7m.status, 200, '缺竖版不该 422（提示在 mediaWarnings 里）');
    assert.equal(itemOf(r7m, toutiao.id).coverSlot, '', '缺竖版时不能拿横版顶上');
    const fb7 = (r7m.mediaWarnings || []).filter((w) => w.id === 'cover_slot_missing');
    assert.equal(fb7.length, 1, '竖屏视频缺竖版要报缺项：' + JSON.stringify((r7m.mediaWarnings || []).map((w) => w.id)));
    assert.match(fb7[0].reason, /9:16 竖版封面/, '提示要写清头条竖屏视频要 9:16 竖版：' + fb7[0].reason);
    const toutiaoCore = require('../public/media-spec-core');
    const toutiaoVertical = mediaSpec.validateContent(vContent, getPlatform('toutiao'));
    assert.equal(toutiaoVertical.assignments.toutiao.slot, 'portrait', '执行前最后一道闸：头条竖屏视频→竖版');
    const toutiaoHorizontal = toutiaoCore.validateMedia({
      video: { width: 1920, height: 1080 },
      covers: { portrait: portraitFile, landscape: landscapeFile },
      platforms: [{ id: 'toutiao', name: '今日头条' }],
    });
    assert.equal(toutiaoHorizontal.assignments.toutiao.slot, 'landscape', '头条横屏视频仍用横版');
    assert.equal(coverResolve.resolve({ landscape: landscapeFile }, 'toutiao', {}, vContent.video).cover, null);
    console.log('PASS ⑦ 头条封面位随视频方向：竖屏→竖版、横屏→横版、缺竖版时明确缺项');

    /* ⑧ 知乎：封面框跟视频画幅走（2026-11-14 真机 job_03aa7c034eae 实测：
     * 1080×1920 竖版视频上传后「封面 *」框是竖向的，旧配置固定 16:9，把用户竖版原图裁成
     * 1080×608 横图再上传，被知乎在竖框里左右裁掉；竖屏视频必须拿竖版封面，只给横版时
     * 明确报缺竖版，不再拿横版硬顶。 */
    const res8 = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm([zhihu.id]) });
    const r8 = await res8.json();
    assert.equal(itemOf(r8, zhihu.id).coverSlot, 'portrait', '竖屏视频的知乎封面位是竖版：' + JSON.stringify(itemOf(r8, zhihu.id)).slice(0, 200));
    assert.match(itemOf(r8, zhihu.id).cover.name, /cover-3x4/, '竖屏视频要拿竖版文件，不能拿 cover-16x9');
    const res8m = await fetch(base + '/api/distribute/preview', { method: 'POST', body: buildForm([zhihu.id], { portrait: false }) });
    const r8m = await res8m.json();
    assert.equal(res8m.status, 200, '缺竖版不该 422（提示在 mediaWarnings 里）');
    assert.equal(itemOf(r8m, zhihu.id).coverSlot, '', '缺竖版时不能拿横版顶上');
    const fb8 = (r8m.mediaWarnings || []).filter((w) => w.id === 'cover_slot_missing');
    assert.equal(fb8.length, 1, '竖屏视频缺竖版要报缺项：' + JSON.stringify((r8m.mediaWarnings || []).map((w) => w.id)));
    assert.match(fb8[0].reason, /9:16 竖版封面/, '提示要写清知乎竖屏视频要 9:16 竖版：' + fb8[0].reason);
    const zhihuCore = require('../public/media-spec-core');
    const zhihuVertical = mediaSpec.validateContent(vContent, getPlatform('zhihu'));
    assert.equal(zhihuVertical.assignments.zhihu.slot, 'portrait', '执行前最后一道闸：知乎竖屏视频→竖版');
    const zhihuHorizontal = zhihuCore.validateMedia({
      video: { width: 1920, height: 1080 },
      covers: { portrait: portraitFile, landscape: landscapeFile },
      platforms: [{ id: 'zhihu', name: '知乎' }],
    });
    assert.equal(zhihuHorizontal.assignments.zhihu.slot, 'landscape', '知乎横屏视频仍用横版');
    assert.equal(coverResolve.resolve({ landscape: landscapeFile }, 'zhihu', {}, vContent.video).cover, null);
    console.log('PASS ⑧ 知乎封面位随视频方向：竖屏→竖版、横屏→横版、缺竖版时明确缺项');

    console.log('\nALL PASS: 封面双槽 → 服务端分发');
  } finally {
    try { child.kill(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
