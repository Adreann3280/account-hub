'use strict';
/**
 * 封面本地预裁（服务端，ffmpeg-static）
 *
 * 为什么需要这一步：
 *   各平台发布页的封面不是一个输入框，而是**多个槽位/页签**（视频号 3:4 主页卡片 + 4:3 横版、
 *   抖音「设置竖封面」/「设置横封面」、小红书 3:4）。平台的裁切发生在它自己的裁剪框里，
 *   不在服务端静默处理 —— 把一张 9:16 竖图塞进默认激活的 4:3 槽，用户看到的就是"乱裁切"。
 *   所以图必须先按**目标槽位的实际比例**在本地裁好再传，配合 cover-upload 的"先选槽再传图"，
 *   平台那一侧就没有可裁的余量了。
 *
 * 铁律（为什么所有失败都是软失败）：
 *   封面只是发布链路的一个附属项 —— 裁不出来时应该退回原图去传，而不是让整个发布任务失败。
 *   所以本模块**永不 throw**，所有异常都折成 { derived:false, reason:'…' } 返回给调用方写进日志。
 *
 * 裁切规则：只裁不放大；取景优先"智能取景"，算不出来才退回居中。原因：
 *   - 放大等于凭空插值，画质只会更差，平台也不会因为尺寸小而拒绝（1080 宽是各平台封面位的常见上限）；
 *   - 竖图裁横图时，居中裁经常把人脸 / 标题字切在边上（9:16 → 16:9 只保留中间 31% 的高度）；
 *     智能取景（见 public/cover-focus.js）沿可滑动的那一维找主体所在的窗口，只平移、不改比例，
 *     切掉的仍然是最没信息量的那条边；
 *   - 但"智能"必须只是可失败的装饰品：没算出主体（纯色 / 对称 / 解码失败）时一律退回居中，
 *     这样构图与平台默认裁剪框一致，用户看到的和我们预览的也一致。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');

const runFile = promisify(execFile);

// 智能取景（纯算法 + 服务端解码），只用来决定"窗口往哪儿挪"，裁切本身仍由下面的 ffmpeg 做
const coverFocus = require('./cover-focus');

const ROOT = path.resolve(__dirname, '..');
// 与 lib/store.js 同一套数据目录口径：测试可以用 AH_DATA_DIR 指到临时目录
const DATA_DIR = process.env.AH_DATA_DIR || path.join(ROOT, 'data');
const DERIVED_DIR = path.join(DATA_DIR, 'derived', 'covers');

/** 封面派生图的最大输出宽度：各平台封面位实际展示宽度很少超过 1080，再大只是白白增大上传体积 */
const MAX_OUT_WIDTH = 1080;
/** 比例一致的判定容差：1% 以内视为"已经是这个比例"，不再裁一次（避免反复重编码掉画质） */
const RATIO_TOL = 0.01;
const FFMPEG_TIMEOUT = 30000;

/**
 * 进程内单飞表：key = 最终输出路径，value = 正在跑的那个 Promise
 *
 * 为什么需要：一条内容同时分发抖音/视频号/小红书时是**并行**跑的（publish.js 用 allSettled，
 * 只有同平台才串行）。三个平台拿同一张封面、同一个目标比例时，三次 deriveCover 会打到同一个
 * 输出文件上：一个进程在写、另一个在 rename，第三个刚 stat 完文件就被同伴删了 ——
 * 结果是 derived:true 但文件已不存在，publish.js 里 existsSync 为假，整张封面被跳过。
 * 所以同 key 必须复用同一个 Promise，只让一个人真正跑 ffmpeg。
 */
const inflight = new Map();

/**
 * 解析 '3:4' / '9:16' 这类比例文案
 * @returns {{w:number, h:number, label:string}|null} 解析不出来返回 null
 */
function parseRatio(label) {
  const t = String(label == null ? '' : label).replace(/\s+/g, '');
  const m = /^(\d+(?:\.\d+)?)[:：/xX×](\d+(?:\.\d+)?)$/.exec(t);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!(w > 0 && h > 0)) return null;
  return { w: w, h: h, label: w + ':' + h };
}

/** 向下取偶数（yuv420p 要求宽高都是偶数，奇数会让 ffmpeg 直接报错） */
function evenFloor(n) {
  const v = Math.floor(Number(n) || 0);
  return v - (v % 2);
}

/** 取最近偶数 */
function evenRound(n) {
  const v = Math.round(Number(n) || 0);
  return v - (v % 2);
}

/** 夹到 [lo, hi]，非数字按 lo 处理（取景中心点归一化到 0..1 时用） */
function clampNum(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 读 JPEG 的 EXIF Orientation（1~8），读不到返回 0
 *
 * 为什么非读不可：手机竖拍的照片是"横着存 + 打一个 orientation=6 的标记"。
 * media-spec.probeImage 读的是 JPEG SOF 里的**存储**尺寸（1920×1080），
 * 而 ffmpeg 默认会先按 EXIF 旋转再执行 filter —— 两边坐标系不一致时：
 *   - 拿存储尺寸去 crop 已旋转的帧 → ffmpeg 直接报 crop 越界（软失败，退回原图，本次要修的问题没修上）；
 *   - 反过来则会"裁成功了但取景是错的"，日志还写着一切正常 —— 这种静默错误最难查。
 * 所以这里读一次方向，按**显示尺寸**去算裁剪方案，与 ffmpeg 的 autorotate 对齐。
 */
function readJpegOrientation(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < 4) return 0;
    if (!(buf[0] === 0xff && buf[1] === 0xd8)) return 0; // 不是 JPEG（png/webp 没有 EXIF 旋转）
    let p = 2;
    while (p + 4 < n) {
      if (buf[p] !== 0xff) return 0;
      const marker = buf[p + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue; }
      if (marker === 0xda) return 0; // 到图像数据了，EXIF 只会在它之前
      const segLen = buf.readUInt16BE(p + 2);
      if (segLen < 2 || p + 2 + segLen > n) return 0;
      if (marker === 0xe1 && buf.toString('ascii', p + 4, p + 10) === 'Exif\0\0') {
        let t = p + 10; // TIFF header 起点
        const little = buf.toString('ascii', t, t + 2) === 'II';
        const rd16 = (o) => (little ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
        const rd32 = (o) => (little ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
        const ifd0 = t + rd32(t + 4);
        if (ifd0 + 2 > n) return 0;
        const count = rd16(ifd0);
        for (let i = 0; i < count; i += 1) {
          const e = ifd0 + 2 + i * 12;
          if (e + 12 > n) return 0;
          if (rd16(e) === 0x0112) {
            // type 3 = SHORT 才是方向值；别的类型（罕见，个别编码器写成 LONG）一律当读不到，
            // 否则大端文件会把 LONG 的高位当值读成 0
            if (rd16(e + 2) !== 3) return 0;
            const val = rd16(e + 8);
            return val >= 1 && val <= 8 ? val : 0;
          }
        }
        return 0;
      }
      p += 2 + segLen;
    }
    return 0;
  } catch (e) {
    return 0;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* 忽略 */ } }
  }
}

/**
 * 纯计算：给定源图尺寸与目标比例，算出裁剪矩形与输出尺寸
 * @param {number} srcW 源图宽
 * @param {number} srcH 源图高
 * @param {{w:number,h:number}|string} ratioValue 目标比例（'3:4' 或 {w,h}）
 * @param {number} [maxWidth] 输出宽度上限，默认 1080
 * @param {{center?:{x:number,y:number}, improved?:boolean}} [focus] 智能取景结果（归一化中心点，显示方向）；
 *   缺省 / 非法 / 未改善 → 居中
 * @returns {{cropW:number,cropH:number,x:number,y:number,outW:number,outH:number,scale:boolean,focusTag:string}|null}
 */
function planCrop(srcW, srcH, ratioValue, maxWidth, focus) {
  const w = Number(srcW);
  const h = Number(srcH);
  if (!(w > 0 && h > 0)) return null;
  const ratio = typeof ratioValue === 'string' ? parseRatio(ratioValue)
    : (ratioValue && Number(ratioValue.w) > 0 && Number(ratioValue.h) > 0 ? ratioValue : null);
  if (!ratio) return null;
  const rw = Number(ratio.w);
  const rh = Number(ratio.h);
  const cap = Number(maxWidth) > 0 ? Number(maxWidth) : MAX_OUT_WIDTH;

  // 只裁不放大：cropW 不能超过源宽，也不能超过"按目标比例撑满源高所需的宽度"
  let cropW = evenFloor(Math.min(w, h * (rw / rh)));
  if (cropW < 2) return null;
  let cropH = evenFloor(cropW * rh / rw);
  if (cropH < 2) return null;
  // 取偶会带来 1px 级别的越界，这里夹回源图内（宁可差 2px 也不让 ffmpeg 报 crop 越界）
  if (cropH > h) {
    cropH = evenFloor(h);
    cropW = evenFloor(cropH * rw / rh);
  }
  if (cropW < 2 || cropH < 2) return null;

  /* 取景：默认居中（与平台默认裁剪框一致），有智能取景结果时把窗口平移到主体上。
   * 两条约束：
   *   - 只平移不缩放：窗口尺寸已由比例决定，挪动不会改变"裁掉多少"，只是决定"裁掉哪一侧"；
   *   - 必须夹在源图内：x/y 也要取偶，否则 yuv420p 的色度平面会错位。 */
  const maxX = Math.max(0, evenFloor(w - cropW));
  const maxY = Math.max(0, evenFloor(h - cropH));
  let x = evenFloor((w - cropW) / 2);
  let y = evenFloor((h - cropH) / 2);
  let focusTag = 'center';
  /* 只在取景**判定为改善**时才平移到主体上。
   * 没改善时严格用数学居中（(w-cropW)/2），不能拿 focus.center 去算 ——
   * 那个中心点来自"取整后的居中窗口"（可能差几像素），照它算会得到一个"几乎居中但不居中"
   * 的结果，日志写着"居中"、实际偏移几像素，属于解释不清的偏差。 */
  if (focus && focus.improved && focus.center && Number.isFinite(focus.center.x) && Number.isFinite(focus.center.y)) {
    const fx = clampNum(focus.center.x, 0, 1);
    const fy = clampNum(focus.center.y, 0, 1);
    const nx = evenFloor(clampNum(fx * w - cropW / 2, 0, maxX));
    const ny = evenFloor(clampNum(fy * h - cropH / 2, 0, maxY));
    if (nx !== x || ny !== y) {
      x = nx;
      y = ny;
      focusTag = 'x' + x + 'y' + y;
    }
  }

  let outW = evenFloor(Math.min(cropW, cap));
  if (outW < 2) outW = cropW;
  let outH = evenRound(outW * rh / rw);
  if (outH < 2) return null;
  return {
    cropW: cropW, cropH: cropH, x: x, y: y, outW: outW, outH: outH, scale: outW !== cropW,
    // 进 sidecar：同一张源图换算法 / 换取景必须重算，否则会复用"老居中版本"
    focusTag: focusTag,
  };
}

/**
 * 造 ffmpeg 的 filter_complex 字符串
 *
 * 为什么非要铺白底：源图常见 png/webp 带 alpha，直接 crop→jpeg 会把透明区编码成黑色，
 * 用户看到的是"封面四周一圈黑边"。用 color=c=white 当底层再 overlay 前景，
 * 透明区就落在白底上，与操作台预览的观感一致。
 */
function buildFilter(plan) {
  const crop = 'crop=' + plan.cropW + ':' + plan.cropH + ':' + plan.x + ':' + plan.y;
  const fg = plan.scale
    ? '[0:v]format=rgba,' + crop + ',scale=' + plan.outW + ':' + plan.outH + '[fg]'
    : '[0:v]format=rgba,' + crop + '[fg]';
  const bg = 'color=c=white:s=' + plan.outW + 'x' + plan.outH + '[bg]';
  return fg + ';' + bg + ';[bg][fg]overlay=format=auto:shortest=1[out]';
}

function softFail(srcPath, reason) {
  return { path: srcPath, derived: false, reused: false, same: false, width: 0, height: 0, reason: reason };
}

/**
 * 源文件内容指纹（sha1 前 8 位）
 *
 * 为什么要算哈希：派生文件名原本只有「基名 + 目标宽高」，不同目录下的同名素材会撞到同一个文件，
 * 并行/串行都可能把别人的封面当自己的用。加上源内容指纹后，不同内容必然不同路径，撞车从"靠 sidecar 兜"
 * 变成"结构上不可能"。
 * 读整个文件：封面一般 < 10MB（各平台单张上限 20~32MB，实际素材远小于此），
 * 一次同步读换掉一类隐性错图，值得。读失败就当读不到，走软失败。
 *
 * 为什么带缓存：这个函数在**单飞查表之前**同步跑，8 个并发调用者会各读一遍同一个文件，
 * 同步读会把事件循环按秒级卡住（正好卡在发布任务是并发的时候）。用 path+mtime+size 做 key
 * 缓存结果：源文件一变（mtime/size 变）缓存自然失效，不需要额外失效逻辑。
 */
const fingerprintCache = new Map();
const FINGERPRINT_CACHE_MAX = 200;

function fileFingerprint(filePath) {
  try {
    const st = fs.statSync(filePath);
    const key = path.resolve(filePath) + '|' + st.mtimeMs + '|' + st.size;
    const hit = fingerprintCache.get(key);
    if (hit) return hit;
    const h = crypto.createHash('sha1');
    h.update(fs.readFileSync(filePath));
    const digest = h.digest('hex').slice(0, 8);
    // 简单封顶：条目多了就丢最早的，避免长跑进程里 Map 无限长大
    if (fingerprintCache.size >= FINGERPRINT_CACHE_MAX) {
      const first = fingerprintCache.keys().next();
      if (!first.done) fingerprintCache.delete(first.value);
    }
    fingerprintCache.set(key, digest);
    return digest;
  } catch (e) {
    return '';
  }
}

/**
 * 真正干活的那一半：查缓存 → 用 ffmpeg 写到临时文件 → 自检 → 原子 rename 成正式文件 → 写 sidecar
 *
 * 原子写的理由：以前是直接 `-y` 写最终路径，任何一个失败分支再 `unlinkSync(outPath)`，
 * 而 outPath 可能已经是同伴写好的成品 —— 删掉别人的成品就是"派生图凭空消失"的直接来源。
 * 现在 ffmpeg 只碰 tmp，失败只删 tmp，最终文件只会通过 rename 一次出现（rename 在同一目录内是原子的）。
 */
async function produceCover(ctx) {
  const { srcPath, ratio, plan, outDir, outPath, stampPath, o, srcW, srcH, rotated, focus } = ctx;
  try {
    /* 幂等：派生图比源图新就复用。定时任务 / 重试会反复走同一条路，
     * 每次都重编码既慢又掉画质，还会在上传前多一次磁盘写入。 */
    try {
      const outStat = fs.statSync(outPath);
      const srcStat = fs.statSync(srcPath);
      let stamp = null;
      try { stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')); } catch (e) { stamp = null; }
      const cacheHit = !!stamp &&
        stamp.src === path.resolve(srcPath) &&
        stamp.size === srcStat.size &&
        stamp.mtimeMs === srcStat.mtimeMs &&
        stamp.outSize === outStat.size &&
        stamp.width === plan.outW && stamp.height === plan.outH &&
        /* 算法版本 + 取景位置必须一致：把"居中版"当"智能取景版"复用，等于白改一次代码，
         * 而且从日志上看不出来（名字、尺寸都一样）。 */
        stamp.algo === coverFocus.ALGO &&
        (stamp.focus || 'center') === plan.focusTag;
      if (cacheHit && outStat.size > 0 && outStat.mtimeMs >= srcStat.mtimeMs) {
        return { path: outPath, derived: true, reused: true, same: false, width: plan.outW, height: plan.outH,
          focus: plan.focusTag, reason: '复用已有派生图' };
      }
    } catch (e) { /* 不存在 / sidecar 坏掉 → 正常去生成 */ }

    try {
      fs.mkdirSync(outDir, { recursive: true });
    } catch (e) {
      return softFail(srcPath, '派生目录无法创建：' + String(e.message || e).slice(0, 120));
    }

    let ffmpeg = '';
    try { ffmpeg = require('ffmpeg-static'); } catch (e) { ffmpeg = ''; }
    if (!ffmpeg) return softFail(srcPath, '本机没有 ffmpeg（ffmpeg-static 未安装），未预裁');

    // 临时文件放在同一目录（保证 rename 是原子替换），扩展名仍以 .jpg 结尾，ffmpeg 才能按扩展名选编码器
    const tmpPath = outPath + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp.jpg';

    /* 参数数组直传，不拼 shell 字符串：Windows 路径带反斜杠，
     * 一旦经过 shell 解析就会被吃掉转义，变成"文件不存在"。 */
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', srcPath,
      '-filter_complex', buildFilter(plan),
      '-map', '[out]',
      '-frames:v', '1', '-update', '1',
      '-q:v', '2', '-pix_fmt', 'yuvj420p',
      tmpPath,
    ];
    try {
      await runFile(ffmpeg, args, { timeout: o.timeoutMs || FFMPEG_TIMEOUT, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    } catch (e) {
      const raw = String((e && (e.stderr || e.message)) || e).replace(/\s+/g, ' ').trim();
      // 只删自己的半成品。**绝不能碰 outPath** —— 那可能是同伴已经写好的成品
      try { fs.unlinkSync(tmpPath); } catch (e2) { /* 忽略 */ }
      return softFail(srcPath, 'ffmpeg 裁剪失败：' + raw.slice(0, 200));
    }

    let size = 0;
    try { size = fs.statSync(tmpPath).size; } catch (e) { size = 0; }
    if (!(size > 0)) {
      try { fs.unlinkSync(tmpPath); } catch (e) { /* 忽略 */ }
      return softFail(srcPath, 'ffmpeg 没有写出文件，未预裁');
    }

    /* 自检：输出宽高必须等于计划值。
     * 这是"坐标系没对上"的最后一道闸 —— EXIF 方向、filter 写错、ffmpeg 版本行为差异，
     * 任何一种都会让结果尺寸偏离。偏离时宁可软失败退回原图，也不能把裁坏的图当成品传上去。
     * 自检在 tmp 上做：不合规的图永远不该出现在最终路径上，否则会被下一次调用当缓存复用。 */
    const outInfo = require('./media-spec').probeImage(tmpPath);
    if (!outInfo || outInfo.width !== plan.outW || outInfo.height !== plan.outH) {
      try { fs.unlinkSync(tmpPath); } catch (e) { /* 忽略 */ }
      return softFail(srcPath, '裁剪结果尺寸不符（期望 ' + plan.outW + '×' + plan.outH +
        '，实际 ' + (outInfo ? outInfo.width + '×' + outInfo.height : '读不出') + '），已放弃使用');
    }

    /* 落地用 rename（同目录内是原子替换）。但 Windows 上目标文件正被别的进程读/杀软扫描时
     * rename 会 EPERM —— 4 进程并发实测约 8% 命中。这不该让整次预裁白做：
     * 先短退避重试，仍然失败就核对"目标已经是同一张图"（字节数一致），一致就当成功。 */
    let landed = false;
    const backoff = [10, 30, 60];
    for (let attempt = 0; attempt <= backoff.length; attempt += 1) {
      try {
        fs.renameSync(tmpPath, outPath);
        landed = true;
        break;
      } catch (e) {
        if (attempt === backoff.length) {
          let sameTarget = false;
          try { sameTarget = fs.statSync(outPath).size === size; } catch (e2) { sameTarget = false; }
          if (sameTarget) {
            // 目标已是同一张图（另一个进程刚好落地了同样的字节）：删掉自己的 tmp 即可
            try { fs.unlinkSync(tmpPath); } catch (e2) { /* 忽略 */ }
            landed = true;
            break;
          }
          try { fs.unlinkSync(tmpPath); } catch (e2) { /* 忽略 */ }
          return softFail(srcPath, '派生图落地失败：' + String((e && e.message) || e).slice(0, 140));
        }
        await new Promise((r) => setTimeout(r, backoff[attempt]));
      }
    }
    if (!landed) return softFail(srcPath, '派生图落地失败（重试后仍未成功）');

    try {
      fs.writeFileSync(stampPath, JSON.stringify({
        src: path.resolve(srcPath), size: fs.statSync(srcPath).size,
        mtimeMs: fs.statSync(srcPath).mtimeMs,
        // 记下成品字节数：派生图被外部替换过时，复用就失效（否则会拿着一张来路不明的图去传）
        outSize: size, width: plan.outW, height: plan.outH,
        // 生成这张图时的算法与取景：任何一项变了都必须重算（不然会静默复用旧构图）
        algo: coverFocus.ALGO, focus: plan.focusTag,
      }), 'utf8');
    } catch (e) { /* sidecar 写不了不影响这张图可用，只是下次不能复用 */ }

    const from = '已从 ' + srcW + '×' + srcH + (rotated ? '（按 EXIF 旋转后的显示方向）' : '');
    const focusNote = focus && focus.ok && focus.improved
      ? '（' + String(focus.summary || '向主体偏移') + '）' : '';
    return { path: outPath, derived: true, reused: false, same: false, width: plan.outW, height: plan.outH,
      focus: plan.focusTag, focusNote: focusNote,
      reason: from + (focusNote ? ' 智能取景裁到 ' : ' 居中裁到 ') + ratio.label + focusNote };
  } catch (e) {
    // 兜底：任何上面没预料到的异常都不许冒泡成发布失败
    return softFail(srcPath, '预裁异常：' + String((e && e.message) || e).slice(0, 160));
  }
}

/**
 * 智能取景（软失败）：返回主体中心点，交给 planCrop 决定窗口位置
 *
 * 为什么单独一层：detect 走 ffmpeg 解码（有子进程、有超时），任何一步出问题都不该影响
 * "把封面裁出来"这件正事。所以这里把异常、超时、尺寸读不出全部收敛成 null，
 * 调用方拿到 null 就按居中裁 —— 与改动前的行为完全一致，属于可接受的降级。
 *
 * @param {string} srcPath 源图
 * @param {number} srcW 源图显示宽（EXIF 已换算）
 * @param {number} srcH 源图显示高
 * @param {{w:number,h:number,label:string}} ratio 目标比例
 * @param {object} [o] deriveCover 的 opts（可用 focusMaxSide / focusTimeoutMs 覆盖默认值）
 * @returns {Promise<null|{ok:boolean,center:{x:number,y:number},improved:boolean,summary:string}>}
 */
async function detectFocus(srcPath, srcW, srcH, ratio, o) {
  const opts = o || {};
  try {
    const r = await coverFocus.detect(srcPath, {
      aspect: Number(ratio.w) / Number(ratio.h),
      width: srcW,
      height: srcH,
      maxSide: opts.focusMaxSide,
      timeoutMs: opts.focusTimeoutMs,
    });
    if (!r || !r.ok) return null;
    return r;
  } catch (e) {
    return null;
  }
}

/**
 * 把 srcPath 按 ratioLabel 预裁成一张 JPEG
 * @param {string} srcPath 源封面文件
 * @param {string} ratioLabel 目标比例，如 '3:4'
 * @param {{outDir?:string, maxWidth?:number, timeoutMs?:number, autoFocus?:boolean,
 *          focusMaxSide?:number, focusTimeoutMs?:number}} [opts]
 *   autoFocus=false 强制居中（测试、排障用）；focusMaxSide/focusTimeoutMs 透传给取景解码
 * @returns {Promise<{path:string, derived:boolean, reused:boolean, width:number, height:number, reason:string}>}
 */
async function deriveCover(srcPath, ratioLabel, opts) {
  const o = opts || {};
  try {
    if (!srcPath) return softFail(srcPath, '没有源封面文件');
    const ratio = parseRatio(ratioLabel);
    if (!ratio) return softFail(srcPath, '比例「' + String(ratioLabel == null ? '' : ratioLabel) + '」解析不出来，未预裁');
    if (!fs.existsSync(srcPath)) return softFail(srcPath, '源封面文件不存在，未预裁');

    /* 尺寸用 media-spec 的纯 JS 头解析（不起子进程、不依赖外部工具）：
     * 读不出来就不裁 —— 猜一个尺寸去 crop 只会裁错构图。
     * 注意它给的是**存储**尺寸；手机竖拍的照片要按 EXIF 方向换成显示尺寸再规划裁剪，
     * 否则会和 ffmpeg 的 autorotate 打架（详见 readJpegOrientation 的注释）。 */
    const probe = require('./media-spec').probeImage(srcPath);
    const rawW = probe && probe.width;
    const rawH = probe && probe.height;
    if (!(rawW > 0 && rawH > 0)) return softFail(srcPath, '读不到源图尺寸，未预裁');
    const orient = readJpegOrientation(srcPath);
    const rotated = orient >= 5 && orient <= 8; // 5/6/7/8 = 90°/270° 系列，宽高互换
    const srcW = rotated ? rawH : rawW;
    const srcH = rotated ? rawW : rawH;

    /* 比例已经一致：再裁一次只会重新编码掉画质，没有任何收益。
     * 这里用 same:true 与"裁失败"区分开 —— 调用方要能说出"它本来就对"，
     * 而不是把最好的情况也写成"未预裁：…"，那样日志里会同时出现两个比例，看不出到底裁成了什么。 */
    const srcRatio = srcW / srcH;
    const wantRatio = ratio.w / ratio.h;
    if (Math.abs(srcRatio - wantRatio) / wantRatio <= RATIO_TOL) {
      const r = softFail(srcPath, '比例已一致（' + srcW + '×' + srcH + ' 已是 ' + ratio.label + '），未预裁');
      r.same = true;
      r.width = srcW;
      r.height = srcH;
      return r;
    }

    /* 智能取景：先判断主体在哪，再决定窗口往哪儿挪（见 public/cover-focus.js）。
     * 这里刻意不 await 失败 —— detectFocus 内部吃掉所有异常，最差返回 null，planCrop 退回居中。
     * 取景只影响"裁掉哪一侧"，不影响"裁掉多少"，所以即使结果不理想也不会比居中更糟。 */
    const focus = o.autoFocus === false ? null : await detectFocus(srcPath, srcW, srcH, ratio, o);
    const plan = planCrop(srcW, srcH, ratio, o.maxWidth || MAX_OUT_WIDTH, focus);
    if (!plan) return softFail(srcPath, '源图尺寸 ' + srcW + '×' + srcH + ' 无法按 ' + ratio.label + ' 裁剪');

    const hash = fileFingerprint(srcPath);
    if (!hash) return softFail(srcPath, '读不到源封面内容（无法生成唯一派生名），未预裁');

    const outDir = o.outDir || DERIVED_DIR;
    const base = path.parse(path.basename(srcPath)).name;
    /* <基名>-<源内容指纹>-<宽>x<高>.jpg：同名不同内容的素材不会再撞到同一个文件。
     * 强制居中（autoFocus:false，只有测试/排障会传）单独加 -center 后缀：
     * 否则它和默认的智能取景版本共用同一个输出路径，两次调用会互相覆盖对方的成品。 */
    const modeTag = o.autoFocus === false ? '-center' : '';
    const outPath = path.join(outDir, base + '-' + hash + '-' + plan.outW + 'x' + plan.outH + modeTag + '.jpg');
    // sidecar 继续保留：内容指纹管"不同内容不同路径"，sidecar 管"同一路径的成品是不是这一版源图生成的"
    const stampPath = outPath + '.src';

    /* 进程内单飞：同一个输出路径只让一个人跑 ffmpeg，其余调用者等同一个 Promise。
     * 结束后（无论成败）都要从表里摘掉，否则后续调用会一直拿到已经完成的旧 Promise。 */
    let job = inflight.get(outPath);
    if (!job) {
      job = produceCover({ srcPath, ratio, plan, outDir, outPath, stampPath, o, srcW, srcH, rotated, focus });
      inflight.set(outPath, job);
      const clear = () => { if (inflight.get(outPath) === job) inflight.delete(outPath); };
      job.then(clear, clear);
    }
    return await job;
  } catch (e) {
    // 兜底：任何上面没预料到的异常都不许冒泡成发布失败
    return softFail(srcPath, '预裁异常：' + String((e && e.message) || e).slice(0, 160));
  }
}

module.exports = { deriveCover, planCrop, parseRatio, DERIVED_DIR, MAX_OUT_WIDTH };
