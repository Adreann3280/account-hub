'use strict';
/**
 * 视频 / 封面规格校验回归测试
 *
 * 覆盖：
 *   - 容器探针：MP4 的 moov→mvhd/tkhd（含手机竖拍旋转矩阵）、PNG/JPG 头解析
 *   - 封面展示位独立于视频方向；逐平台裁剪提示不误拦
 *   - 平台规则：比例白名单、方向、分辨率、体积、时长
 *   - 规约一致性：public/media-spec-core.js 的体积/时长上限必须与 lib/platforms.js 一致
 *   - 报告字段完整：错误类型 / 平台 / 文件 / 原因 / 修正要求
 *
 * 全部使用临时目录里的合成素材，不读任何真实账号、真实视频。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const core = require('../public/media-spec-core');
const mediaSpec = require('../lib/media-spec');
const { PLATFORMS } = require('../lib/platforms');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-media-spec-'));

/* ---------- 合成素材 ---------- */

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
  ihdr[9] = 2; // truecolor，够探针读头
  const scan = Buffer.alloc((width * 3 + 1) * 2);
  fs.writeFileSync(
    file,
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(scan)),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
  );
  return file;
}

function box(type, payload) {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(8 + payload.length, 0);
  b.write(type, 4, 'latin1');
  payload.copy(b, 8);
  return b;
}
function mvhd(timescale, duration) {
  const p = Buffer.alloc(100);
  p.writeUInt32BE(0, 0); // version 0 + flags
  p.writeUInt32BE(timescale, 12);
  p.writeUInt32BE(duration, 16);
  p.writeUInt32BE(0x00010000, 20); // rate 1.0
  p.writeUInt16BE(0x0100, 24); // volume 1.0
  // matrix 单位矩阵，偏移 36（4 之后 4+4+4+4+4+4+2+10 = 36）
  p.writeUInt32BE(0x00010000, 36);
  p.writeUInt32BE(0x00010000, 52);
  p.writeUInt32BE(0x40000000, 68);
  p.writeUInt32BE(2, 96); // nextTrackID
  return box('mvhd', p);
}
function tkhd(width, height, rotation) {
  const p = Buffer.alloc(84);
  p.writeUInt32BE(0, 0); // version 0 + flags
  p.writeUInt32BE(1, 12); // trackID
  p.writeUInt32BE(0, 20); // duration
  // matrix at 40：默认单位矩阵，rotation=90/270 换成旋转矩阵
  if (rotation === 90) {
    p.writeInt32BE(0, 40);
    p.writeInt32BE(0x00010000, 44);
    p.writeInt32BE(-0x00010000, 48);
    p.writeInt32BE(0, 52);
    p.writeInt32BE(0, 56);
  } else if (rotation === 270) {
    p.writeInt32BE(0, 40);
    p.writeInt32BE(-0x00010000, 44);
    p.writeInt32BE(0x00010000, 48);
    p.writeInt32BE(0, 52);
    p.writeInt32BE(0, 56);
  } else {
    p.writeInt32BE(0x00010000, 40);
    p.writeInt32BE(0x00010000, 52);
  }
  p.writeInt32BE(0x40000000, 76 - 40 + 32); // 占位，无实际意义
  p.writeUInt32BE(Math.round(width * 65536), 76);
  p.writeUInt32BE(Math.round(height * 65536), 80);
  return box('tkhd', p);
}
function makeMp4(width, height, seconds, file, opts) {
  const o = opts || {};
  const ftypPayload = Buffer.alloc(16);
  ftypPayload.write('isom', 0, 'latin1');
  ftypPayload.writeUInt32BE(0x200, 4);
  ftypPayload.write('isomiso2avc1mp4', 8, 'latin1');
  const moov = box(
    'moov',
    Buffer.concat([mvhd(1000, Math.round(seconds * 1000)), box('trak', tkhd(width, height, o.rotation || 0))])
  );
  // mdat 放最后，模拟"moov 在尾部"的真实文件也要能读
  const mdat = box('mdat', Buffer.alloc(1024));
  fs.writeFileSync(file, Buffer.concat([box('ftyp', ftypPayload), moov, mdat]));
  return file;
}

/* ---------- 断言小工具 ---------- */

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('  ✓ ' + name);
}
function hasError(result, id, platform) {
  return (result.errors || []).some((e) => e.id === id && (!platform || e.platform === platform));
}

/* ---------- 开始 ---------- */

console.log('媒体规格校验（临时目录 ' + dir + '）');

const vLandscape = makeMp4(1920, 1080, 42, path.join(dir, '横版 1920x1080.mp4'));
const vPortrait = makeMp4(1080, 1920, 42, path.join(dir, '竖版 1080x1920.mp4'));
const vRotated = makeMp4(1920, 1080, 15, path.join(dir, '手机竖拍.mp4'), { rotation: 90 });
const cLandscape = makePng(1920, 1080, path.join(dir, '封面 横版.png'));
const cPortrait = makePng(1080, 1920, path.join(dir, '封面 竖版.png'));
const cSmall = makePng(300, 300, path.join(dir, '封面 小图.png'));
const cThreeFour = makePng(1080, 1440, path.join(dir, '封面 3比4.png'));

console.log('\n[1] 容器探针');
ok('MP4 横版读出 1920×1080 / 42 秒', () => {
  const r = mediaSpec.probeVideo(vLandscape);
  assert.equal(r.format, 'mp4');
  assert.equal(r.width, 1920);
  assert.equal(r.height, 1080);
  assert.equal(r.durationSec, 42);
});
ok('MP4 竖版读出 1080×1920', () => {
  const r = mediaSpec.probeVideo(vPortrait);
  assert.equal(r.width, 1080);
  assert.equal(r.height, 1920);
});
ok('手机竖拍（旋转 90°）按显示方向返回 1080×1920', () => {
  const r = mediaSpec.probeVideo(vRotated);
  assert.equal(r.rotation, 90);
  assert.equal(r.width, 1080, '旋转后应交换宽高');
  assert.equal(r.height, 1920);
});
ok('PNG 封面读出真实宽高', () => {
  assert.deepEqual(mediaSpec.probeImage(cLandscape), { format: 'png', width: 1920, height: 1080 });
  assert.deepEqual(mediaSpec.probeImage(cPortrait), { format: 'png', width: 1080, height: 1920 });
});
ok('非媒体文件不抛错：图片返回 null，视频返回"尺寸未知"的占位结果', () => {
  const junk = path.join(dir, 'junk.bin');
  fs.writeFileSync(junk, Buffer.alloc(64, 0x41));
  assert.equal(mediaSpec.probeImage(junk), null);
  assert.equal(mediaSpec.probeVideo(path.join(dir, 'not-exist.mp4')), null);
  const stub = mediaSpec.probeVideo(junk);
  assert.equal(stub.width, null);
  assert.equal(stub.height, null);
});

console.log('\n[2] 视频画幅与平台封面展示位分别判断');
const landMeta = mediaSpec.describeFile({ path: vLandscape, originalname: '横版.mp4' }, 'video');
const portMeta = mediaSpec.describeFile({ path: vPortrait, originalname: '竖版.mp4' }, 'video');
const coverLand = mediaSpec.describeFile({ path: cLandscape, originalname: '封面 横版.png' }, 'cover');
const coverPort = mediaSpec.describeFile({ path: cPortrait, originalname: '封面 竖版.png' }, 'cover');
const coverSmall = mediaSpec.describeFile({ path: cSmall, originalname: '封面 小图.png' }, 'cover');
const cover34 = mediaSpec.describeFile({ path: cThreeFour, originalname: '封面 3比4.png' }, 'cover');

ok('B 站横版视频配竖封面：不因同向规则拦截，两个横封面位均给出裁剪提醒', () => {
  const r = core.validateMedia({ video: landMeta, cover: coverPort, platforms: [{ id: 'bilibili', name: 'B 站' }] });
  assert.equal(r.blocked, false);
  assert.ok(r.warnings.some(w => w.id === 'cover_crop_4_3' && w.reason.includes('上下')));
  assert.ok(r.warnings.some(w => w.id === 'cover_crop_16_9'));
  assert.ok(r.warnings.every(w => w.reason && w.fix));
});
ok('横版视频配小红书 3:4 竖封面：允许且不报裁剪', () => {
  const r = core.validateMedia({ video: landMeta, cover: cover34, platforms: [{ id: 'xiaohongshu', name: '小红书' }] });
  assert.equal(r.blocked, false);
  assert.equal(r.warnings.some(w => w.id.startsWith('cover_crop_')), false);
});
ok('B 站竖视频配横封面：无同向误拦，16:9 适配 4:3 提示裁左右', () => {
  const r = core.validateMedia({ video: portMeta, cover: coverLand, platforms: [{ id: 'bilibili', name: 'B 站' }] });
  assert.equal(r.blocked, false);
  assert.ok(r.warnings.some(w => w.id === 'cover_crop_4_3' && w.reason.includes('左右') && w.reason.includes('25%')));
  assert.equal(r.warnings.some(w => w.id === 'cover_crop_16_9'), false);
});
ok('未选平台：不臆测封面方向要求', () => {
  const r = core.validateMedia({ video: landMeta, cover: coverPort, platforms: [] });
  assert.equal(r.blocked, false);
  assert.equal(r.warnings.some(w => w.id.startsWith('cover_crop_')), false);
});

console.log('\n[3] 平台规格：比例 / 方向 / 分辨率 / 体积 / 时长');
ok('B 站收竖版：720×1280（9:16）通过，不再报视频方向/比例不符', () => {
  const v720 = Object.assign({}, portMeta, { width: 720, height: 1280 });
  const r = core.validateMedia({ video: v720, cover: coverPort, platforms: [{ id: 'bilibili', name: 'B 站' }] });
  assert.equal(r.blocked, false, JSON.stringify(r.errors));
  assert.equal(hasError(r, 'video_orientation'), false, 'B 站横竖都收，不该判方向不符');
  assert.equal(hasError(r, 'video_ratio'), false, '9:16 在 B 站比例白名单内');
  assert.equal(hasError(r, 'video_resolution'), false, '短边 720 ≥ 540');
  assert.equal(
    (r.warnings || []).some((w) => w.id === 'video_ratio_hint'),
    false,
    '竖版是 B 站首选方向之一，不该再提示「非首选」'
  );
});
ok('B 站横版仍然正常：1920×1080 通过且不提示方向问题', () => {
  const r = core.validateMedia({ video: landMeta, cover: coverLand, platforms: [{ id: 'bilibili', name: 'B 站' }] });
  assert.equal(r.blocked, false, JSON.stringify(r.errors));
  assert.equal((r.warnings || []).some((w) => w.id === 'video_ratio_hint'), false);
});
ok('B 站竖版视频配横版封面 → 不因方向拦下', () => {
  const v720 = Object.assign({}, portMeta, { width: 720, height: 1280 });
  const r = core.validateMedia({ video: v720, cover: coverLand, platforms: [{ id: 'bilibili', name: 'B 站' }] });
  assert.equal(r.blocked, false);
  assert.ok(r.warnings.some(w => w.id === 'cover_crop_4_3'));
});
ok('视频首选比例按方向取，封面主比例保持独立', () => {
  assert.equal(core.preferredRatio(core.SPECS.bilibili, 'landscape'), '16:9');
  assert.equal(core.preferredRatio(core.SPECS.bilibili, 'portrait'), '9:16');
  assert.equal(core.preferredRatio(core.SPECS.douyin, 'portrait'), '9:16', '没声明 prefer 的平台仍回落到 ratios[0]');
  assert.equal(core.coverPrimaryFor(core.SPECS.bilibili, 'portrait'), '16:9');
  assert.equal(core.coverPrimaryFor(core.SPECS.bilibili, 'landscape'), '16:9');
});
ok('21:9 视频不在任何白名单内 → video_ratio', () => {
  const ultra = Object.assign({}, landMeta, { width: 2520, height: 1080 });
  const r = core.validateMedia({ video: ultra, cover: null, platforms: [{ id: 'douyin', name: '抖音' }] });
  assert.ok(hasError(r, 'video_ratio'));
  assert.ok(r.errors[0].fix.includes('9:16'));
});
ok('B 站 16:9 视频配 3:4 封面 → 双展示位裁剪提示', () => {
  const r = core.validateMedia({ video: landMeta, cover: cover34, platforms: [{ id: 'bilibili', name: 'B 站' }] });
  assert.equal(r.blocked, false);
  assert.ok(r.warnings.some(w => w.id === 'cover_crop_4_3'));
  assert.ok(r.warnings.some(w => w.id === 'cover_crop_16_9'));
});
ok('竖版视频配 3:4 封面在小红书通过（封面白名单内）', () => {
  const r = core.validateMedia({ video: portMeta, cover: cover34, platforms: [{ id: 'xiaohongshu', name: '小红书' }] });
  assert.equal(r.blocked, false, JSON.stringify(r.errors));
});
ok('体积超限 → video_size（小红书上限 2048MB）', () => {
  const big = Object.assign({}, landMeta, { sizeMB: 3000 });
  const r = core.validateMedia({ video: big, cover: null, platforms: [{ id: 'xiaohongshu', name: '小红书' }] });
  const e = r.errors.find((x) => x.id === 'video_size');
  assert.ok(e);
  assert.equal(e.expected, '≤ 2048 MB');
  assert.ok(e.reason.includes('超出'));
});
ok('时长超限 → video_duration（小红书上限 15 分钟）', () => {
  const long = Object.assign({}, landMeta, { durationSec: 1200 });
  const r = core.validateMedia({ video: long, cover: null, platforms: [{ id: 'xiaohongshu', name: '小红书' }] });
  assert.ok(hasError(r, 'video_duration'));
});
ok('分辨率过低 → video_resolution', () => {
  const low = Object.assign({}, landMeta, { width: 640, height: 360 });
  const r = core.validateMedia({ video: low, cover: null, platforms: [{ id: 'douyin', name: '抖音' }] });
  assert.ok(hasError(r, 'video_resolution'));
});
ok('封面分辨率过低 → cover_resolution', () => {
  const r = core.validateMedia({
    video: Object.assign({}, landMeta, { width: 1080, height: 1080 }),
    cover: coverSmall,
    platforms: [{ id: 'douyin', name: '抖音' }],
  });
  assert.ok(hasError(r, 'cover_resolution'));
});
ok('封面体积超限 → cover_size', () => {
  const heavy = Object.assign({}, coverLand, { sizeMB: 25 });
  const r = core.validateMedia({ video: landMeta, cover: heavy, platforms: [{ id: 'bilibili', name: 'B 站' }] });
  assert.ok(hasError(r, 'cover_size'));
});
ok('多平台时同一素材分别判定，平台名各自落到报告里', () => {
  const r = core.validateMedia({
    video: Object.assign({}, landMeta, { durationSec: 1200 }),
    cover: coverLand,
    platforms: [
      { id: 'bilibili', name: 'B 站' },
      { id: 'xiaohongshu', name: '小红书' },
    ],
  });
  assert.equal(hasError(r, 'video_duration', 'xiaohongshu'), true);
  assert.equal(hasError(r, 'video_duration', 'bilibili'), false, 'B 站可发 10 小时，不该被拦');
  assert.ok(r.errors.every((e) => e.platformName && e.reason && e.fix));
});

console.log('\n[4] 报告与摘要');
ok('summarize 生成一句可读摘要', () => {
  const r = core.validateMedia({ video: { ...landMeta, sizeMB: 9999 }, cover: coverPort, platforms: [{ id: 'douyin', name: '抖音' }] });
  const s = core.summarize(r, 120);
  assert.ok(s.includes('抖音') && s.includes('视频体积'), s);
  assert.ok(s.length <= 120);
});
ok('无法解析尺寸时只提示不拦（webm/损坏文件）', () => {
  const r = core.validateMedia({
    video: { fileName: 'x.webm', sizeMB: 30, width: null, height: null },
    cover: null,
    platforms: [{ id: 'kuaishou', name: '快手' }],
  });
  assert.equal(r.blocked, false);
  assert.ok(r.warnings.some((w) => w.id === 'video_unreadable'));
});

console.log('\n[5] 与 lib/platforms.js 的规约一致性');
const publishable = PLATFORMS.filter((p) => p.publish && p.publish.video);
ok('可分发平台的体积/时长/封面主比例与 publish 配置完全一致', () => {
  const diffs = [];
  for (const p of publishable) {
    const spec = core.SPECS[p.id];
    if (!spec) {
      diffs.push(p.id + '：缺少规格配置');
      continue;
    }
    if (spec.video.maxMB !== p.publish.video.maxMB) diffs.push(`${p.id} maxMB ${spec.video.maxMB} ≠ ${p.publish.video.maxMB}`);
    if (spec.video.maxSec !== p.publish.video.maxSec) diffs.push(`${p.id} maxSec ${spec.video.maxSec} ≠ ${p.publish.video.maxSec}`);
    if (spec.cover.primary !== p.publish.coverRatio) diffs.push(`${p.id} coverRatio ${spec.cover.primary} ≠ ${p.publish.coverRatio}`);
    // 封面主比例可以不是视频比例（如懂车帝封面 3:4、视频 9:16/16:9），但必须在封面可选比例内。
    if (!spec.cover.ratios.includes(spec.cover.primary)) {
      diffs.push(`${p.id} 封面主比例 ${spec.cover.primary} 不在封面比例白名单内`);
    }
  }
  assert.deepEqual(diffs, [], diffs.join('; '));
});
ok('规格表不多不少：未接入分发的平台不参与校验', () => {
  assert.deepEqual(
    Object.keys(core.SPECS).sort(),
    publishable.map((p) => p.id).sort()
  );
});
ok('封面槽位与实测方向一致：懂车帝只有竖版 3:4，百家号/汽车之家是 16:9 + 3:4 双槽', () => {
  const dcd = core.SPECS.dongchedi.cover;
  assert.equal(dcd.primary, '3:4');
  assert.deepEqual(dcd.slots.map((s) => s.direction), ['portrait'], '懂车帝不得要求横版封面');
  assert.equal(core.coverSlotFor('dongchedi'), 'portrait');
  for (const id of ['baijiahao', 'autohome']) {
    const cover = core.SPECS[id].cover;
    assert.deepEqual(cover.slots.map((s) => `${s.direction}:${s.ratio}`), ['landscape:16:9', 'portrait:3:4'], id + ' 应为横竖双槽');
    assert.equal(core.coverSlotFor(id), 'landscape', id + ' 主槽仍是横版');
  }
});
ok('封面框随视频画幅的平台按视频方向取槽：头条/知乎/微博竖版视频用 9:16 竖封面', () => {
  for (const id of ['toutiao', 'zhihu', 'weibo']) {
    assert.equal(core.coverFollowsVideo(id), true, id + ' 应标记 frameFollowsVideo');
    assert.equal(core.coverSlotFor(id, { width: 1080, height: 1920 }), 'portrait', id + ' 竖版视频用竖封面');
    assert.equal(core.coverSlotId(id, { width: 1080, height: 1920 }), 'portrait', id + ' 竖版视频的槽位是 portrait');
    assert.equal(core.coverSlotRatio(id, { width: 1080, height: 1920 }), '9:16', id + ' 竖版视频应取 9:16 封面');
    assert.equal(core.coverSlotFor(id, { width: 1920, height: 1080 }), 'landscape', id + ' 横版视频仍用横封面');
    assert.equal(core.coverSlotRatio(id, { width: 1920, height: 1080 }), '16:9', id + ' 横版视频应取 16:9 封面');
    assert.equal(core.coverSlotId(id), 'landscape', id + ' 读不出视频方向时回落平台主比例，不猜');
  }
});
ok('知乎封面框跟视频画幅走：竖版视频取 9:16 竖槽（2026-11-14 真机 job_03aa7c034eae）', () => {
  const cover = core.SPECS.zhihu.cover;
  assert.equal(cover.frameFollowsVideo, true, '知乎和微博同理，封面框随视频画幅');
  assert.ok(cover.ratios.includes('9:16'), '竖版视频的封面比例必须有 9:16 可选');
  assert.equal(core.coverSlotFor('zhihu', { width: 1080, height: 1920 }), 'portrait');
  assert.equal(core.coverSlotRatio('zhihu', { width: 1080, height: 1920 }), '9:16');
  assert.equal(core.coverSlotFor('zhihu', { width: 1920, height: 1080 }), 'landscape');
  assert.equal(core.coverSlotRatio('zhihu', { width: 1920, height: 1080 }), '16:9');
  assert.equal(core.coverSlotFor('zhihu'), 'landscape', '拿不到视频尺寸时回落平台主槽');
  // 竖版视频 + 只有横版封面 → 校验应提示缺竖版，而不是把横图喂给知乎
  const r = core.validateMedia({
    video: { name: '竖版.mp4', width: 1080, height: 1920, sizeMB: 30, durationSec: 30 },
    covers: { landscape: { width: 1920, height: 1080, sizeMB: 1 } },
    platforms: [{ id: 'zhihu', name: '知乎' }],
  });
  assert.ok(r.warnings.some((w) => w.id === 'cover_slot_missing' && w.platform === 'zhihu'), '只有横版封面时应提示知乎缺竖版');
  const ok2 = core.validateMedia({
    video: { name: '竖版.mp4', width: 1080, height: 1920, sizeMB: 30, durationSec: 30 },
    covers: { portrait: { width: 1080, height: 1920, sizeMB: 1 } },
    platforms: [{ id: 'zhihu', name: '知乎' }],
  });
  assert.ok(!ok2.warnings.some((w) => w.id === 'cover_slot_missing'), '竖版封面就够用，不该再要横版');
  assert.ok(!ok2.warnings.some((w) => w.id.startsWith('cover_crop_') && w.platform === 'zhihu'), '9:16 竖版封面不该报裁剪提醒');
});

console.log('\n[6] 整链路：文件 → 校验 → 内容存档');
ok('validateFiles 一次读完视频与封面并给出结论', () => {
  const r = mediaSpec.validateFiles({
    video: { path: vLandscape, originalname: '横版 1920x1080.mp4' },
    cover: { path: cPortrait, originalname: '封面 竖版.png' },
    platforms: [{ id: 'douyin', name: '抖音' }],
  });
  assert.equal(r.blocked, false);
  assert.equal(r.video.width, 1920);
  assert.equal(r.video.durationSec, 42);
  assert.equal(r.cover.width, 1080);
  assert.ok(r.warnings.some((e) => e.id === 'cover_crop_4_3'));
});
ok('前端上报的元数据在探针失效时兜底（webm 场景）', () => {
  const webm = path.join(dir, 'fake.webm');
  fs.writeFileSync(webm, Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]));
  const r = mediaSpec.describeFile({ path: webm, originalname: 'x.webm' }, 'video', { width: 1080, height: 1920, durationSec: 30 });
  assert.equal(r.width, 1080);
  assert.equal(r.height, 1920);
  assert.equal(r.source, 'client');
});
ok('validateContent 对已存档任务再判一次（定时任务/重试用）', () => {
  const content = {
    contentType: 'video',
    video: { name: '横版.mp4', path: vLandscape, width: 1920, height: 1080, durationSec: 42 },
    cover: { name: '封面 竖版.png', path: cPortrait },
  };
  const platform = PLATFORMS.find((p) => p.id === 'kuaishou');
  const r = mediaSpec.validateContent(content, platform);
  assert.equal(r.blocked, false);
  assert.ok(r.warnings.some((e) => e.id === 'cover_crop_4_3' && e.platform === 'kuaishou'));
});
ok('parseClientMeta 只接受正数，脏值不误判', () => {
  const m = mediaSpec.parseClientMeta({ videoWidth: '1920', videoHeight: '1080', videoDuration: '42', coverWidth: '0', coverHeight: '-3' });
  assert.equal(m.video.width, 1920);
  assert.equal(m.video.height, 1080);
  assert.equal(m.video.durationSec, 42);
  assert.equal(m.cover.width, null);
  assert.equal(m.cover.height, null);
});
ok('publicSpecs 覆盖全部可分发平台且字段齐备', () => {
  const specs = mediaSpec.publicSpecs();
  assert.equal(Object.keys(specs).length, publishable.length);
  const bili = specs.bilibili;
  assert.equal(bili.coverRatio, '16:9');
  assert.equal(bili.videoOrientation, 'any', 'B 站横竖都收，方向应为 any');
  assert.ok(bili.videoRatios.includes('9:16'), 'B 站视频比例白名单必须含 9:16');
  assert.ok(Array.isArray(bili.videoRatios) && bili.videoRatios.length);
});

console.log('\n' + JSON.stringify({ pass: true, checks: pass, fixtures: dir }, null, 2));
