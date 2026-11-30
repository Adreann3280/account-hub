'use strict';
/**
 * 封面本地预裁 回归测试（纯本地，不联网、不碰账号、不开浏览器）
 *
 * 背景：竖版封面发到平台后被"乱裁切" —— 平台按它自己槽位的比例（视频号默认 4:3）
 * 去框我们那张 9:16 的图。修法是**先按目标比例在本地裁好**再传，
 * 所以这里必须验证裁剪的**取景**而不只是尺寸：
 *   1) planCrop 纯函数：只裁不放大、居中、宽高取偶
 *   2) 1080×1920 + 3:4 → 1080×1440，且上下各裁掉 240（用色带证明取景是居中的）
 *   3) 1080×1440 + 9:16 → 810×1440
 *   4) 比例已一致 → 不裁（derived:false），避免白重编码一次
 *   5) 540×960 + 3:4 → 540×720（只裁不放大）
 *   6) 幂等：第二次调用复用派生图，mtime 不变
 *   7) 带 alpha 的 PNG → 透明区是白色，不是黑色
 *   8) EXIF orientation=6 / 8（手机竖拍的典型形态）→ 按显示方向裁，且 6 与 8 方向相反
 *   9) 同名不同源素材的路径必须不同（源内容指纹），且不能用错的图
 *  10) 并发单飞：同一源并发 5 次只产出一份、内容一致、不留 .tmp；同名不同源并发各自正确
 *  11) 文件不存在 / 比例解析不出来 / 派生目录不可用 → 软失败，绝不 throw
 *  12) 智能取景：竖图裁横图时把主体（肤色块=人像）带进画面；autoFocus:false 退回居中；
 *      主体完整保留、窗口夹在源图内、sidecar 记住算法版本与取景标签
 *
 * 跑法：node scripts/test-cover-derive.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

/* 数据目录指到临时目录：派生图落到 <tmp>/derived/covers/ 下，不污染真实 data/
 * （cover-derive 在 require 时就按 AH_DATA_DIR 定目录，所以必须在 require 之前设好） */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cover-derive-'));
process.env.AH_DATA_DIR = TMP;

const coverDerive = require('../lib/cover-derive');
const mediaSpec = require('../lib/media-spec');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

let FFMPEG = '';
try { FFMPEG = require('ffmpeg-static'); } catch (e) { FFMPEG = ''; }

const DERIVED = path.join(TMP, 'derived', 'covers');
const SRC = path.join(TMP, 'src');
fs.mkdirSync(SRC, { recursive: true });

/** 造一张源图（纯色 / 色带 / 带 alpha 都用同一个入口） */
function makeImage(file, args) {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y'].concat(args, ['-frames:v', '1', '-update', '1', file]),
    { timeout: 30000, windowsHide: true });
  return file;
}

/**
 * 读像素（rgb24 原始帧）
 * 为什么不装图片库：项目零新增依赖，ffmpeg 本来就在依赖表里，解一张图够用了。
 */
function pixels(file) {
  const info = mediaSpec.probeImage(file);
  const w = info.width;
  const h = info.height;
  const buf = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', file,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
  { maxBuffer: 64 * 1024 * 1024, timeout: 30000, windowsHide: true });
  return {
    width: w, height: h,
    at(x, y) {
      const i = (y * w + x) * 3;
      return [buf[i], buf[i + 1], buf[i + 2]];
    },
    /** 满足 pred 的像素占比 */
    ratio(pred) {
      let n = 0;
      for (let i = 0; i < buf.length; i += 3) {
        if (pred(buf[i], buf[i + 1], buf[i + 2])) n += 1;
      }
      return n / (w * h);
    },
  };
}

const near = (px, rgb, tol) => Math.abs(px[0] - rgb[0]) <= tol && Math.abs(px[1] - rgb[1]) <= tol && Math.abs(px[2] - rgb[2]) <= tol;

/**
 * 给现成 JPEG 塞一段只有 Orientation 的 EXIF（APP1）
 *
 * 为什么需要：手机竖拍的照片是"横着存 + orientation=6"。这是本次要修的"竖版封面"最典型的来源，
 * 而 media-spec 读的是存储尺寸、ffmpeg 默认会按 EXIF 先转再裁 —— 两边坐标系一旦不一致，
 * 要么裁不出来（软失败，问题没修上），要么"裁成功了但取景是错的"（更糟）。必须专门验一次。
 */
function injectOrientation(file, orient) {
  const buf = fs.readFileSync(file);
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(0x2a, 2);
  tiff.writeUInt32LE(8, 4);        // IFD0 偏移
  tiff.writeUInt16LE(1, 8);        // 1 个 entry
  tiff.writeUInt16LE(0x0112, 10);  // tag: Orientation
  tiff.writeUInt16LE(3, 12);       // type: SHORT
  tiff.writeUInt32LE(1, 14);       // count
  tiff.writeUInt16LE(orient, 18);  // value
  tiff.writeUInt16LE(0, 20);       // padding
  tiff.writeUInt32LE(0, 22);       // 下一个 IFD = 无
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = 0xe1;
  head.writeUInt16BE(payload.length + 2, 2);
  fs.writeFileSync(file, Buffer.concat([buf.subarray(0, 2), head, payload, buf.subarray(2)]));
  return file;
}

(async () => {
  if (!FFMPEG) {
    console.error('未找到 ffmpeg-static，无法造图/读像素，跳过（这属于环境问题，不算通过）');
    process.exitCode = 1;
    return;
  }

  try {
    // ---------------------------------------------------------------- [1]
    section('[1] planCrop 纯函数：只裁不放大、居中、偶数');
    {
      const a = coverDerive.planCrop(1080, 1920, '3:4', 1080);
      ok(!!a, '1080×1920 + 3:4 能算出裁剪方案');
      ok(a && a.cropW === 1080 && a.cropH === 1440, '裁剪矩形 1080×1440（' + (a && a.cropW) + '×' + (a && a.cropH) + '）');
      ok(a && a.x === 0 && a.y === 240, '居中：x=0 y=240（上下各裁 240）');
      ok(a && a.outW === 1080 && a.outH === 1440 && a.scale === false, '输出 1080×1440 且不缩放');

      const b = coverDerive.planCrop(1080, 1440, '9:16', 1080);
      ok(b && b.outW === 810 && b.outH === 1440, '1080×1440 + 9:16 → 810×1440（' + (b && b.outW) + '×' + (b && b.outH) + '）');
      ok(b && b.cropW === 810 && b.x % 2 === 0 && b.y % 2 === 0, '左右各裁一半且 x/y 为偶数（x=' + (b && b.x) + ' y=' + (b && b.y) + '）');

      const c = coverDerive.planCrop(540, 960, '3:4', 1080);
      ok(c && c.outW === 540 && c.outH === 720 && c.scale === false, '540×960 + 3:4 → 540×720（不放大）');

      const d = coverDerive.planCrop(2400, 1600, '16:9', 1080);
      ok(d && d.outW === 1080 && d.scale === true, '2400 宽的源图缩到 1080 宽（' + (d && d.outW) + '×' + (d && d.outH) + '）');
      ok(d && d.outH % 2 === 0 && d.cropH % 2 === 0, '缩放后高度与裁剪高都是偶数');

      ok(coverDerive.planCrop(0, 0, '3:4') === null, '非法源尺寸返回 null');
      ok(coverDerive.planCrop(100, 100, 'abc') === null, '非法比例返回 null');
    }

    // ---------------------------------------------------------------- [2]
    section('[2] 1080×1920 + 3:4 → 1080×1440，上下各裁 240（验取景）');
    {
      /* 源图：上下各 240 是红/蓝，中间 1440 是灰。
       * 裁对了 → 输出里应当**一个红/蓝像素都没有**（全部落在被裁掉的那两条里），
       * 而且首末行都是灰。这样即使裁剪代码把 y 写成 0，也一定会被红带抓出来。 */
      const src = makeImage(path.join(SRC, 'band.png'), [
        '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920',
        '-vf', 'drawbox=x=0:y=0:w=1080:h=240:color=red:t=fill,drawbox=x=0:y=1680:w=1080:h=240:color=blue:t=fill',
      ]);
      const r = await coverDerive.deriveCover(src, '3:4');
      ok(r.derived === true, '派生出新文件：' + r.reason);
      ok(r.width === 1080 && r.height === 1440, '返回尺寸 1080×1440（' + r.width + '×' + r.height + '）');
      ok(/^band-[0-9a-f]{8}-1080x1440\.jpg$/.test(path.basename(r.path)), '文件名符合 <源名>-<源指纹>-<W>x<H>.jpg：' + path.basename(r.path));
      ok(path.dirname(r.path) === DERIVED, '落在 data/derived/covers/ 下：' + r.path);
      const info = mediaSpec.probeImage(r.path);
      ok(info && info.width === 1080 && info.height === 1440, '派生图真实尺寸 1080×1440（' + (info && info.width) + '×' + (info && info.height) + '）');

      const px = pixels(r.path);
      const red = px.ratio((R, G, B) => R > 180 && G < 90 && B < 90);
      const blue = px.ratio((R, G, B) => B > 180 && R < 90 && G < 90);
      ok(red < 0.005, '红色的上带已被裁掉（残留 ' + (red * 100).toFixed(2) + '%）');
      ok(blue < 0.005, '蓝色的下带已被裁掉（残留 ' + (blue * 100).toFixed(2) + '%）');
      ok(near(px.at(540, 2), [128, 128, 128], 24), '首行是中间的灰色（' + px.at(540, 2).join(',') + '）');
      ok(near(px.at(540, 1437), [128, 128, 128], 24), '末行是中间的灰色（' + px.at(540, 1437).join(',') + '）');
    }

    // ---------------------------------------------------------------- [3]
    section('[3] 1080×1440 + 9:16 → 810×1440');
    {
      const src = makeImage(path.join(SRC, 'wide.png'), ['-f', 'lavfi', '-i', 'color=c=orange:s=1080x1440']);
      const r = await coverDerive.deriveCover(src, '9:16');
      ok(r.derived === true, '派生成功：' + r.reason);
      const info = mediaSpec.probeImage(r.path);
      ok(info.width === 810 && info.height === 1440, '真实尺寸 810×1440（' + info.width + '×' + info.height + '）');
    }

    // ---------------------------------------------------------------- [4]
    section('[4] 比例已一致 → 不裁，直接用原图');
    {
      const src = makeImage(path.join(SRC, 'already34.png'), ['-f', 'lavfi', '-i', 'color=c=teal:s=1080x1440']);
      const r = await coverDerive.deriveCover(src, '3:4');
      ok(r.derived === false, '没有派生（derived=' + r.derived + '）');
      ok(r.same === true, '标记为"本来就是这个比例"（same=true），调用方才能把日志写成"已经对了"而不是"未预裁"');
      ok(r.path === src, '返回原图路径');
      ok(/比例已一致/.test(r.reason), '原因写清楚：' + r.reason);
    }

    // ---------------------------------------------------------------- [5]
    section('[5] 540×960 + 3:4 → 540×720（小图不放大）');
    {
      const src = makeImage(path.join(SRC, 'small.png'), ['-f', 'lavfi', '-i', 'color=c=purple:s=540x960']);
      const r = await coverDerive.deriveCover(src, '3:4');
      ok(r.derived === true, '派生成功');
      const info = mediaSpec.probeImage(r.path);
      ok(info.width === 540 && info.height === 720, '真实尺寸 540×720（' + info.width + '×' + info.height + '）');
      ok(/^small-[0-9a-f]{8}-540x720\.jpg$/.test(path.basename(r.path)), '文件名 ' + path.basename(r.path));
    }

    // ---------------------------------------------------------------- [6]
    section('[6] 幂等：第二次调用复用派生图，不重新编码');
    {
      const src = makeImage(path.join(SRC, 'idem.png'), ['-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920']);
      const first = await coverDerive.deriveCover(src, '3:4');
      ok(first.derived === true && first.reused === false, '第一次是新生成的');
      const mtimeBefore = fs.statSync(first.path).mtimeMs;
      const again = await coverDerive.deriveCover(src, '3:4');
      ok(again.derived === true && again.reused === true, '第二次命中复用（reused=' + again.reused + '）');
      ok(again.path === first.path, '复用同一个路径');
      ok(fs.statSync(again.path).mtimeMs === mtimeBefore, 'mtime 未变（没有重新编码）');
    }

    // ---------------------------------------------------------------- [7]
    section('[7] 带 alpha 的 PNG → 透明区铺白，不是黑的');
    {
      const src = makeImage(path.join(SRC, 'alpha.png'), [
        '-f', 'lavfi', '-i', 'color=c=red:s=1080x1920,format=rgba',
        '-vf', "geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,540),255,0)'",
      ]);
      const r = await coverDerive.deriveCover(src, '3:4');
      ok(r.derived === true, '派生成功：' + r.reason);
      ok(path.extname(r.path) === '.jpg', '输出是 JPEG（' + path.basename(r.path) + '）');
      const px = pixels(r.path);
      // 右半是透明区 → 应当是白色；左半是不透明红 → 应当还是红
      const corner = px.at(1060, 20);
      ok(near(corner, [255, 255, 255], 18), '透明区角落是白色（' + corner.join(',') + '）');
      ok(!(corner[0] < 40 && corner[1] < 40 && corner[2] < 40), '透明区没有被编码成黑色');
      const left = px.at(120, 700);
      ok(left[0] > 180 && left[1] < 90, '不透明区仍然是红色（' + left.join(',') + '）');
    }

    // ---------------------------------------------------------------- [8]
    section('[8] EXIF 方向：横着存 + orientation=6/8 的竖拍照片要按显示方向裁');
    {
      /* 存储 1920×1080（左红右蓝），orientation=6 → 显示为 1080×1920 的竖图（上红下蓝）。
       * 3:4 的正确结果是 1080×1440：说明裁剪方案是按**显示尺寸**算的。 */
      const src = makeImage(path.join(SRC, 'phone.jpg'), [
        '-f', 'lavfi', '-i', 'color=c=red:s=960x1080',
        '-f', 'lavfi', '-i', 'color=c=blue:s=960x1080',
        '-filter_complex', '[0:v][1:v]hstack=inputs=2',
      ]);
      injectOrientation(src, 6);
      ok(mediaSpec.probeImage(src).width === 1920, '存储尺寸确实是 1920×1080（横着存）');
      const r = await coverDerive.deriveCover(src, '3:4');
      ok(r.derived === true, '按显示方向裁成功：' + r.reason);
      ok(r.width === 1080 && r.height === 1440, '输出 1080×1440（' + r.width + '×' + r.height + '），说明用的是显示方向而非存储方向');
      const px = pixels(r.path);
      const top = px.at(540, 20);
      const bottom = px.at(540, 1420);
      const isRed = (c) => c[0] > 180 && c[1] < 90 && c[2] < 90;
      const isBlue = (c) => c[2] > 180 && c[0] < 90 && c[1] < 90;
      /* 方向必须写死：orientation=6 是顺时针 90°，存储的"左半"落到显示的"上半" →
       * 成品上红下蓝。允许反向等于把 6 和 8 写反也测不出来。 */
      ok(isRed(top), '上面是红色（' + top.join(',') + '）：说明按 6 的顺时针方向转了');
      ok(isBlue(bottom), '下面是蓝色（' + bottom.join(',') + '）');

      // orientation=8 是逆时针 90°：同一张源图应当得到"上蓝下红"，与 6 严格相反
      const src8 = makeImage(path.join(SRC, 'phone8.jpg'), [
        '-f', 'lavfi', '-i', 'color=c=red:s=960x1080',
        '-f', 'lavfi', '-i', 'color=c=blue:s=960x1080',
        '-filter_complex', '[0:v][1:v]hstack=inputs=2',
      ]);
      injectOrientation(src8, 8);
      const r8 = await coverDerive.deriveCover(src8, '3:4');
      ok(r8.derived === true && r8.width === 1080 && r8.height === 1440, 'orientation=8 同样按显示方向裁成 1080×1440');
      const px8 = pixels(r8.path);
      ok(isBlue(px8.at(540, 20)) && isRed(px8.at(540, 1420)),
        'orientation=8 是上蓝下红（' + px8.at(540, 20).join(',') + ' / ' + px8.at(540, 1420).join(',') + '），与 6 严格相反');
    }

    // ---------------------------------------------------------------- [9]
    section('[9] 同名不同源素材：路径必须不同（源指纹），且不能用错的图');
    {
      /* 派生名以前只有"基名 + 尺寸"，两个不同目录下的同名素材会撞到同一个输出文件。
       * 现在名字里带源内容指纹 —— 撞车从"靠 sidecar 兜"变成"结构上不可能"。 */
      const dirA = path.join(SRC, 'a');
      const dirB = path.join(SRC, 'b');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      const srcA = makeImage(path.join(dirA, 'cover.png'), ['-f', 'lavfi', '-i', 'color=c=red:s=1080x1920']);
      const srcB = makeImage(path.join(dirB, 'cover.png'), ['-f', 'lavfi', '-i', 'color=c=blue:s=1080x1920']);
      const past = new Date(Date.now() - 3600 * 1000);
      fs.utimesSync(srcB, past, past); // B 比 A 的派生图更旧：旧实现会在这里复用 A 的成品

      const ra = await coverDerive.deriveCover(srcA, '3:4');
      ok(ra.derived === true, 'A 生成派生图');
      const rb = await coverDerive.deriveCover(srcB, '3:4');
      ok(rb.derived === true, 'B 也生成自己的派生图');
      ok(rb.path !== ra.path, '两者的输出路径不同（源指纹不同）：' + path.basename(ra.path) + ' ≠ ' + path.basename(rb.path));
      const ca = pixels(ra.path).at(540, 700);
      const cb = pixels(rb.path).at(540, 700);
      ok(ca[0] > 180 && ca[2] < 90, 'A 的成品是红色（' + ca.join(',') + '）');
      ok(cb[2] > 180 && cb[0] < 90, 'B 的成品是蓝色（' + cb.join(',') + '）');

      /* sidecar 仍然有用武之地：同一个源、同一个路径，但成品被别人替换过 ——
       * 靠 outSize 对不上来拒绝复用，重新生成。 */
      fs.writeFileSync(ra.path, Buffer.from('definitely not the same jpeg bytes'));
      const again = await coverDerive.deriveCover(srcA, '3:4');
      ok(again.reused !== true, '成品被外部替换后不允复用（reused=' + again.reused + '）');
      const ca2 = pixels(again.path).at(540, 700);
      ok(ca2[0] > 180 && ca2[2] < 90, '重新生成后内容回到 A 的红色（' + ca2.join(',') + '）');
    }

    // ---------------------------------------------------------------- [10]
    section('[10] 并发单飞：同一源并发 5 次只产出一份，且不留临时文件');
    {
      /* 一条内容同时分发抖音/视频号/小红书时是并行跑的，三次 deriveCover 会打同一个输出文件。
       * 不单飞的话：一个进程在写、另一个刚 stat 完文件就被同伴删了 →
       * derived:true 但文件已不存在，publish.js 里 existsSync 为假，整张封面被跳过。 */
      const src = makeImage(path.join(SRC, 'concurrent.png'), ['-f', 'lavfi', '-i', 'color=c=green:s=1080x1920']);
      const results = await Promise.all([
        coverDerive.deriveCover(src, '3:4'),
        coverDerive.deriveCover(src, '3:4'),
        coverDerive.deriveCover(src, '3:4'),
        coverDerive.deriveCover(src, '3:4'),
        coverDerive.deriveCover(src, '3:4'),
      ]);
      ok(results.every((r) => r.derived === true), '5 次全部 derived:true（' + results.map((r) => r.derived).join(',') + '）');
      ok(results.every((r) => fs.existsSync(r.path)), '5 次返回的路径全部真实存在');
      ok(new Set(results.map((r) => r.path)).size === 1, '5 次落到同一个输出路径：' + path.basename(results[0].path));
      /* 直接钉住"单飞"：同 key 复用同一个 Promise，所以 5 次拿到的是**同一个结果对象**。
       * 只做原子写不做单飞时这里会红（5 个各自 new 出来的对象），能区分"有没有真的复用"。 */
      ok(results.every((r) => r === results[0]), '5 次拿到同一个结果对象（证明复用同一个 Promise，没有各跑一遍 ffmpeg）');
      const hashes = results.map((r) => crypto.createHash('sha1').update(fs.readFileSync(r.path)).digest('hex'));
      ok(new Set(hashes).size === 1, '5 次拿到的内容哈希一致（' + hashes[0].slice(0, 12) + '…）');
      const info = mediaSpec.probeImage(results[0].path);
      ok(info.width === 1080 && info.height === 1440, '成品尺寸仍是 1080×1440（' + info.width + '×' + info.height + '）');
      const leftovers = fs.readdirSync(DERIVED).filter((f) => /\.tmp\.jpg$/.test(f));
      ok(leftovers.length === 0, '没有留下任何 .tmp 残留（' + (leftovers.join(',') || '无') + '）');

      // 两个不同源、同名、并发：路径必须不同，内容各自正确
      const dirC = path.join(SRC, 'c');
      const dirD = path.join(SRC, 'd');
      fs.mkdirSync(dirC, { recursive: true });
      fs.mkdirSync(dirD, { recursive: true });
      const srcC = makeImage(path.join(dirC, 'same.png'), ['-f', 'lavfi', '-i', 'color=c=red:s=1080x1920']);
      const srcD = makeImage(path.join(dirD, 'same.png'), ['-f', 'lavfi', '-i', 'color=c=blue:s=1080x1920']);
      const [rc, rd] = await Promise.all([
        coverDerive.deriveCover(srcC, '3:4'),
        coverDerive.deriveCover(srcD, '3:4'),
      ]);
      ok(rc.path !== rd.path, '同名不同源并发时输出路径不同：' + path.basename(rc.path) + ' ≠ ' + path.basename(rd.path));
      const cc = pixels(rc.path).at(540, 700);
      const cd = pixels(rd.path).at(540, 700);
      ok(cc[0] > 180 && cc[2] < 90, 'C 的成品是红色（' + cc.join(',') + '）');
      ok(cd[2] > 180 && cd[0] < 90, 'D 的成品是蓝色（' + cd.join(',') + '）');
    }

    // ---------------------------------------------------------------- [11]
    section('[11] 软失败：不存在 / 比例坏掉 / 空路径 / 目录不可用，一律不 throw');
    {
      let threw = null;
      let r = null;
      try {
        r = await coverDerive.deriveCover(path.join(SRC, 'nope.png'), '3:4');
      } catch (e) { threw = e; }
      ok(!threw, '文件不存在时没有抛异常' + (threw ? '（' + threw.message + '）' : ''));
      ok(r && r.derived === false, 'derived=false');
      ok(r && /不存在/.test(r.reason), '原因：' + (r && r.reason));

      r = await coverDerive.deriveCover(path.join(SRC, 'small.png'), '不是比例');
      ok(r.derived === false && /解析不出来/.test(r.reason), '比例解析不出来：' + r.reason);

      r = await coverDerive.deriveCover('', '3:4');
      ok(r.derived === false, '空路径也软失败：' + r.reason);

      // 非图片文件（读不到尺寸）同样软失败
      const junk = path.join(SRC, 'junk.png');
      fs.writeFileSync(junk, Buffer.from('not an image at all, just bytes'));
      r = await coverDerive.deriveCover(junk, '3:4');
      ok(r.derived === false && r.path === junk, '读不到尺寸时退回原图：' + r.reason);

      /* 派生目录不可用（这里让 outDir 指向一个已存在的文件，mkdirSync recursive 会抛 EEXIST）：
       * 必须软失败，不能把异常抛到发布任务里。 */
      const notADir = path.join(SRC, 'iam-a-file');
      fs.writeFileSync(notADir, 'x');
      let threw2 = null;
      try {
        r = await coverDerive.deriveCover(path.join(SRC, 'small.png'), '3:4', { outDir: notADir });
      } catch (e) { threw2 = e; }
      ok(!threw2, '派生目录不可用时没有抛异常' + (threw2 ? '（' + threw2.message + '）' : ''));
      ok(r && r.derived === false, 'derived=false（' + (r && r.reason) + '）');
      ok(r && /目录无法创建|落地失败/.test(r.reason || ''), '原因说明派生目录不可用：' + (r && r.reason));
    }

    // ---------------------------------------------------------------- [12]
    section('[12] 智能取景：竖图裁横图时把主体带进画面，而不是机械居中');
    {
      /* 场景就是用户提的那个：平台要横版，手上只有一张 9:16 竖版（手机拍的），主体在画面下方。
       * 居中裁会把主体裁掉 —— 这里用肤色块当主体（算法里肤色权重最高，等价于"人像"）。
       * 取景是"只平移不缩放"，所以要验的是**取景位置**，不是尺寸。 */
      const SKIN = [199, 145, 112];
      const subject = makeImage(path.join(SRC, 'subject.png'), [
        '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920',
        '-vf', 'drawbox=x=300:y=1300:w=480:h=350:color=0xc79170:t=fill',
      ]);

      // ---- 12.1 算法层（纯函数，不解码、不起子进程）
      const CoverFocus = require('../public/cover-focus');
      const W = 90;
      const H = 160;
      const buf = new Uint8ClampedArray(W * H * 4);
      for (let y = 0; y < H; y += 1) {
        for (let x = 0; x < W; x += 1) {
          const i = (y * W + x) * 4;
          const onSubject = y >= 100 && y < 135 && x >= 20 && x < 70;
          buf[i] = onSubject ? SKIN[0] : 128;
          buf[i + 1] = onSubject ? SKIN[1] : 128;
          buf[i + 2] = onSubject ? SKIN[2] : 128;
          buf[i + 3] = 255;
        }
      }
      const pure = CoverFocus.pickFrame({ width: W, height: H, data: buf }, { aspect: 16 / 9 });
      ok(pure.ok === true, '算法返回 ok' + (pure.ok ? '' : '（' + pure.reason + '）'));
      ok(pure.axis === 'y', '竖图裁横图只在 y 方向滑动（axis=' + pure.axis + '）');
      ok(pure.improved === true, '判定"挪一下更好"，采用偏移（gain=' + (pure.gain || 0).toFixed(2) + '，' +
        'moved=' + (pure.movedFromCenter || 0).toFixed(3) + '）');
      ok(Math.abs(pure.center.y - 0.73) < 0.08, '主体中心落在画面下方（cy=' + pure.center.y.toFixed(3) + '）');
      ok(pure.candidates > 3, '评估了多个候选窗口（' + pure.candidates + ' 个）');

      const flatBuf = new Uint8ClampedArray(W * H * 4);
      for (let i = 0; i < flatBuf.length; i += 4) { flatBuf[i] = 128; flatBuf[i + 1] = 128; flatBuf[i + 2] = 128; flatBuf[i + 3] = 255; }
      const flatFrame = CoverFocus.pickFrame({ width: W, height: H, data: flatBuf }, { aspect: 16 / 9 });
      ok(flatFrame.improved === false, '纯灰图没有主体 → 不偏移（improved=' + flatFrame.improved + '）');
      ok(Math.abs(flatFrame.center.y - 0.5) < 0.01, '纯灰图落在正中（cy=' + flatFrame.center.y.toFixed(4) + '）');
      const noSlack = CoverFocus.pickFrame({ width: W, height: H, data: buf }, { aspect: W / H });
      ok(noSlack.noCrop === true, '比例本来就一致 → 不裁（slack=' + noSlack.slack + '）');
      ok(CoverFocus.pickFrame({ width: 2, height: 2, data: new Uint8ClampedArray(16) }, { aspect: 0 }) .ok === false, '目标比例非法 → 软失败不 throw');

      // ---- 12.2 planCrop：取景只平移窗口、夹在源图内、坐标取偶
      const centered = coverDerive.planCrop(1080, 1920, '16:9', 1080);
      const focused = coverDerive.planCrop(1080, 1920, '16:9', 1080, { center: { x: 0.5, y: 1475 / 1920 }, improved: true });
      ok(focused && focused.y > centered.y, '智能取景把窗口往下挪（y ' + centered.y + ' → ' + focused.y + '）');
      ok(focused.x % 2 === 0 && focused.y % 2 === 0, '窗口坐标取偶（x=' + focused.x + ', y=' + focused.y + '）');
      ok(focused.y + focused.cropH <= 1920 && focused.x + focused.cropW <= 1080,
        '窗口不越出源图（' + focused.x + '+' + focused.cropW + ' / ' + focused.y + '+' + focused.cropH + '）');
      ok(focused.cropW === centered.cropW && focused.cropH === centered.cropH,
        '只平移不缩放：窗口尺寸不变（' + focused.cropW + '×' + focused.cropH + '）');
      ok(focused.focusTag === 'x' + focused.x + 'y' + focused.y, '取景标签进 plan（' + focused.focusTag + '）');
      const clamped = coverDerive.planCrop(1080, 1920, '16:9', 1080, { center: { x: 0.5, y: 1 }, improved: true });
      ok(clamped.y + clamped.cropH <= 1920, '主体贴底时窗口被夹在源图内（' + clamped.y + '+' + clamped.cropH + '）');
      ok(coverDerive.planCrop(1080, 1920, '16:9', 1080, { center: { x: 0.5, y: 0.2 }, improved: false }).focusTag === 'center',
        '未改善时退回居中（focusTag=center）');
      ok(coverDerive.planCrop(1080, 1920, '16:9', 1080, { center: { x: NaN, y: 0.5 }, improved: true }).focusTag === 'center',
        '取景数据坏了也退回居中，不会算出 NaN 坐标');

      // ---- 12.3 端到端：真的裁一张，主体要在成品里
      const isSkin = (c) => near(c, SKIN, 26);
      const smart = await coverDerive.deriveCover(subject, '16:9');
      ok(smart.derived === true, '竖图自动裁出横版：' + smart.reason);
      ok(smart.width === 1080 && smart.height === 608, '输出 1080×608（' + smart.width + '×' + smart.height + '）');
      ok(/智能取景/.test(smart.reason), 'reason 里说明了智能取景');
      ok(smart.focus && smart.focus !== 'center', '结果带取景标签（' + smart.focus + '）');

      const px = pixels(smart.path);
      let top = -1;
      let bottom = -1;
      for (let y = 0; y < px.height; y += 1) {
        if (isSkin(px.at(540, y))) { if (top < 0) top = y; bottom = y; }
      }
      ok(top >= 0, '成品里能找到主体（' + top + '..' + bottom + '）');
      ok(bottom - top >= 340, '主体带完整保留（高 ' + (bottom - top + 1) + 'px，源里是 350px）');
      ok(top >= 8 && bottom <= px.height - 8, '主体四周留了余量（上 ' + top + '，下 ' + (px.height - 1 - bottom) + '）');
      ok(!isSkin(px.at(540, 4)) && !isSkin(px.at(540, px.height - 5)), '成品两端是背景，没有裁到半个主体');

      const { ALGO } = require('../lib/cover-focus');
      const stamp = JSON.parse(fs.readFileSync(smart.path + '.src', 'utf8'));
      ok(stamp.algo === ALGO, 'sidecar 记了算法版本（' + stamp.algo + '）');
      ok(stamp.focus === smart.focus, 'sidecar 记了取景标签（' + stamp.focus + '）');

      const again = await coverDerive.deriveCover(subject, '16:9');
      ok(again.reused === true && again.path === smart.path, '同一取景再次调用命中复用（reused=' + again.reused + '）');

      // ---- 12.4 强制居中（autoFocus:false）：既是排障开关，也是"改动前行为"的对照组
      const forced = await coverDerive.deriveCover(subject, '16:9', { autoFocus: false });
      ok(forced.derived === true && forced.height === 608, '强制居中也能裁出 1080×608');
      ok(/-center\.jpg$/.test(forced.path), '强制居中用独立文件名（' + path.basename(forced.path) + '）');
      ok(forced.path !== smart.path, '两种取景不会互相覆盖成品');
      ok(fs.existsSync(smart.path), '生成居中版后智能取景版仍在（没有被覆盖）');
      const pxForced = pixels(forced.path);
      const forcedSkin = pxForced.ratio((r, g, b) => near([r, g, b], SKIN, 26));
      ok(forcedSkin < 0.02, '居中版把主体裁掉了（肤色占比 ' + (forcedSkin * 100).toFixed(1) + '%）—— 这就是改动前的行为');

      // ---- 12.5 没有主体：退回居中，日志要说明白
      const flatSrc = makeImage(path.join(SRC, 'flat.png'), ['-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920']);
      const plain = await coverDerive.deriveCover(flatSrc, '16:9');
      ok(plain.derived === true && /居中裁到/.test(plain.reason), '没有主体时退回居中裁：' + plain.reason);
      ok(plain.focus === 'center', 'focus 标签是 center（' + plain.focus + '）');
    }
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail) process.exitCode = 1;
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
