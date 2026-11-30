/*!
 * 智能取景（cover focus / saliency crop）—— 浏览器与 Node 共用，纯计算，无 I/O、无依赖。
 *
 * 解决什么问题：平台封面展示位是横版 16:9，手上却只有竖版原图（或反过来）。
 * 无脑居中裁会把主体（人脸、商品、标题字）切掉一半；这个文件负责判断
 * "竖图里哪一条横带上才是主体"，输出一个取景中心点，交给 ffmpeg / canvas 去裁。
 *
 * 算法出处：思路移植自 smartcrop.js（MIT, Jonas Wagner）的视觉显著性评分 ——
 *   细节（detail）  边缘/纹理能量，主体和标题字有强边缘，纯色背景没有；
 *   肤色（skin）    CIE 亮度 + 归一化 RGB 到 [0.78,0.57,0.44] 的距离，人像优先保住头脸；
 *   饱和度（sat）  鲜艳主体比灰背景更可能是主体；
 *   重要性（importance）越靠窗口边缘越扣分（-20/px²），三分法线上加分，
 *   三者按权重相加后作为该窗口的分数。
 *
 * 与上游实现的两处关键差别（都是踩过的坑，别改回去）：
 *   1) 不缩放、不 resample：本项目预裁铁律是"只裁不放大"，调用方传进来的
 *      已经是指定尺寸的分析图，目标窗口的大小由比例直接算出来；
 *   2) 并列偏居中：纯色 / 对称图的所有候选窗口分数几乎相同，纯 argmax 会选到
 *      第一个候选（最上方窗口），结果比居中还差。所以只有最优窗口明显好于
 *      居中窗口（增益超过阈值，且真的要移动几像素）时才采用，否则一律居中。
 *
 * 公开 API：
 *   CoverFocus.pickFrame({width,height,data}, {aspect})  → 结果对象（见下）
 *   CoverFocus.describe(result)                          → 一句中文，给日志/界面用
 *   CoverFocus.VERSION / DEFAULTS / thirds / importance   → 测试与调参用
 *
 * 返回（ok=true）：
 *   { ok, version, axis:'x'|'y'|'', noCrop, aspect,
 *     crop:{width,height},              // 目标窗口大小（分析图像素）
 *     offset:{x,y},                    // 窗口左上角（分析图像素）
 *     center:{x,y},                    // 窗口中心归一化 0..1（喂给裁切器/ffmpeg）
 *     movedFromCenter:0..1,           // 相对居中位置滑动了多少（占可滑动距离）
 *     score, centeredScore, gain, improved,
 *     subject:'person'|'scene', skinShare,
 *     candidates, elapsedMs }
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CoverFocus = api;
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1';

  const DEFAULTS = {
    // 候选窗口沿可滑动轴每次移动多少分析图像素（分析图 ≤256，4px ≈ 原图 30px）
    step: 4,
    // 评分网格：每个 cell 汇总多少像素的特征
    scoreStep: 8,
    detailWeight: 0.22,
    skinWeight: 1.6,
    satWeight: 0.12,
    // 贴边扣分（importance）
    edgeRadius: 0.4,
    edgeWeight: -20,
    ruleOfThirds: true,
    // 肤色判定（归一化 RGB 距离，>0.8 且亮度在区间内才算皮肤）
    skinThreshold: 0.8,
    skinBrightnessMin: 0.2,
    skinBrightnessMax: 1.0,
    // 饱和判定
    satThreshold: 0.4,
    satBrightnessMin: 0.05,
    satBrightnessMax: 0.9,
    // 采用智能取景的门槛：最优窗口要比居中窗口高出 max(minGain, |centered|*centerPreference)
    centerPreference: 0.02,
    minGain: 1e-4,
    // 至少要真的挪动这么多（占可滑动距离的比例），否则当作"并列"仍取居中
    minMove: 0.02,
    // 判定"画面里有人物"的肤色像素占比下限（窗口内）
    subjectSkinShare: 0.004,
    // 且这些肤色像素要占全图肤色像素的这个比例以上，才算"主体是人"
    subjectSkinDominance: 0.5,
  };

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  /** CIE 亮度（0..1）：对绿色最敏感，和 smartcrop 用同一条公式 */
  function cieLightness(r, g, b) {
    return (0.5126 * b + 0.7152 * g + 0.0722 * r) / 255;
  }

  /**
   * 肤色相似度（0..1）：归一化 RGB 到 [0.78,0.57,0.44] 的距离。
   *
   * 用的是 L1（曼哈顿）距离，与 smartcrop.js 一致 —— 这点很关键，别改成 L2：
   * 灰色背景 (154,160,166) 在 L2 下离肤色只有 0.28（÷√3 后相似度 0.84），
   * 会被判成"满屏都是皮肤"，肤色权重 1.6 直接把灰背景抬成主体；
   * L1 下同一个灰是 0.44 → 相似度 0.56，正确地不进皮肤区间。
   * 代价是只有接近参考肤色的像素才算皮肤（上游也是这样，宁可漏检不可误检）。
   */
  function skinScore(r, g, b) {
    const dr = Math.abs(r / 255 - 0.78);
    const dg = Math.abs(g / 255 - 0.57);
    const db = Math.abs(b / 255 - 0.44);
    return 1 - (dr + dg + db);
  }

  /** HSL 饱和度（0..1） */
  function saturation(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;
    if (!(d > 0)) return 0;
    const l = (max + min) / 2;
    return l > 0.5 ? d / (2 - max - min) : d / (max + min);
  }

  /**
   * 三分法加分：坐标落在 1/3、2/3 线上时为 1，正中与边缘为 0。
   * 公式与 smartcrop 一致（把 [0,1] 折叠成三角波再平方衰减）。
   */
  function thirds(x) {
    x = (x - 1 / 3 + 1) % 2;
    x = x * 0.5 - 0.5;
    x = x * 16;
    return Math.max(1 - x * x, 0);
  }

  /**
   * 窗口内某个点的重要性：越靠边越差（主体贴边裁掉就毁了），
   * 越靠中心越好，三分法线上额外加分。
   * @param {number} u 窗口内归一化横坐标 0..1
   * @param {number} v 窗口内归一化纵坐标 0..1
   */
  function importance(u, v, o) {
    const px = Math.abs(0.5 - u) * 2;
    const py = Math.abs(0.5 - v) * 2;
    const dx = Math.max(px - 1 + o.edgeRadius, 0);
    const dy = Math.max(py - 1 + o.edgeRadius, 0);
    const d = (dx * dx + dy * dy) * o.edgeWeight;
    let s = 1.41 - Math.sqrt(px * px + py * py);
    if (o.ruleOfThirds) s += Math.max(0, s + d + 0.5) * 1.2 * (thirds(px) + thirds(py));
    return s + d;
  }

  /**
   * 把 RGBA 像素压成评分网格。
   * 透明像素按白底合成（与 cover-derive 的"透明铺白"一致，否则 png 会被当成纯黑背景）。
   */
  function buildGrid(image, o) {
    const W = image.width | 0;
    const H = image.height | 0;
    const data = image.data;
    const n = W * H;
    const luma = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const a = data[p + 3] / 255;
      const r = data[p] * a + 255 * (1 - a);
      const g = data[p + 1] * a + 255 * (1 - a);
      const b = data[p + 2] * a + 255 * (1 - a);
      luma[i] = cieLightness(r, g, b);
    }

    const step = Math.max(2, o.scoreStep | 0);
    const cols = Math.max(1, Math.ceil(W / step));
    const rows = Math.max(1, Math.ceil(H / step));
    const cells = cols * rows;
    const detail = new Float32Array(cells);
    const skin = new Float32Array(cells);
    const sat = new Float32Array(cells);
    const skinPixels = new Float32Array(cells);
    const count = new Float32Array(cells);

    for (let y = 0; y < H; y++) {
      const row = y * W;
      const up = (y > 0 ? y - 1 : 0) * W;
      const down = (y < H - 1 ? y + 1 : H - 1) * W;
      for (let x = 0; x < W; x++) {
        const p = (row + x) * 4;
        const a = data[p + 3] / 255;
        const r = data[p] * a + 255 * (1 - a);
        const g = data[p + 1] * a + 255 * (1 - a);
        const b = data[p + 2] * a + 255 * (1 - a);
        const l = luma[row + x];

        const lx0 = luma[row + (x > 0 ? x - 1 : 0)];
        const lx1 = luma[row + (x < W - 1 ? x + 1 : W - 1)];
        const ly0 = luma[up + x];
        const ly1 = luma[down + x];
        // 中心差分梯度：0..2 → 归一到 0..1，比 Laplacian 更抗噪，且不会因强边溢出
        const grad = Math.min(1, (Math.abs(lx1 - lx0) + Math.abs(ly1 - ly0)) * 0.5);

        let skinTerm = 0;
        const sk = skinScore(r, g, b);
        if (sk > o.skinThreshold && l >= o.skinBrightnessMin && l <= o.skinBrightnessMax) {
          skinTerm = Math.min(1, (sk - o.skinThreshold) / (1 - o.skinThreshold));
        }

        let satTerm = 0;
        const sa = saturation(r, g, b);
        if (sa > o.satThreshold && l >= o.satBrightnessMin && l <= o.satBrightnessMax) {
          satTerm = Math.min(1, (sa - o.satThreshold) / (1 - o.satThreshold));
        }

        const c = ((y / step) | 0) * cols + ((x / step) | 0);
        detail[c] += grad;
        skin[c] += skinTerm;
        sat[c] += satTerm;
        count[c] += 1;
        if (skinTerm > 0) skinPixels[c] += 1;
      }
    }

    let skinTotal = 0;
    for (let i = 0; i < cells; i++) {
      const k = count[i] || 1;
      detail[i] /= k;
      skin[i] /= k;
      sat[i] /= k;
      skinTotal += skinPixels[i];
    }
    return { width: W, height: H, step, cols, rows, detail, skin, sat, skinPixels, skinTotal };
  }

  /**
   * 给一个候选窗口打分（按 cell 与窗口的重叠面积加权，避免窗口边界没对齐网格时
   * 候选之间"格子数不同"带来的偏差）。
   */
  function scoreWindow(grid, x0, y0, w, h, o) {
    const step = grid.step;
    const cx0 = Math.max(0, Math.floor(x0 / step));
    const cy0 = Math.max(0, Math.floor(y0 / step));
    const cx1 = Math.min(grid.cols, Math.ceil((x0 + w) / step));
    const cy1 = Math.min(grid.rows, Math.ceil((y0 + h) / step));
    let total = 0;
    let weight = 0;
    let skinMass = 0;
    for (let cy = cy0; cy < cy1; cy++) {
      const cellY0 = cy * step;
      const overlapY = Math.max(0, Math.min(cellY0 + step, y0 + h) - Math.max(cellY0, y0));
      if (!(overlapY > 0)) continue;
      const v = clamp((cellY0 + step / 2 - y0) / h, 0, 1);
      for (let cx = cx0; cx < cx1; cx++) {
        const cellX0 = cx * step;
        const overlapX = Math.max(0, Math.min(cellX0 + step, x0 + w) - Math.max(cellX0, x0));
        if (!(overlapX > 0)) continue;
        const u = clamp((cellX0 + step / 2 - x0) / w, 0, 1);
        const cell = cy * grid.cols + cx;
        const overlap = (overlapX / step) * (overlapY / step);
        const value =
          grid.detail[cell] * o.detailWeight +
          grid.skin[cell] * o.skinWeight +
          grid.sat[cell] * o.satWeight;
        total += value * importance(u, v, o) * overlap;
        skinMass += grid.skinPixels[cell] * overlap;
        weight += overlap;
      }
    }
    const cells = Math.max(weight, 1e-6);
    return {
      score: total,
      norm: total / cells,
      cells,
      skinPixels: skinMass,
      skinShare: skinMass / (cells * step * step),
    };
  }

  function fail(reason) {
    return { ok: false, version: VERSION, reason: String(reason || '取景失败') };
  }

  /**
   * 计算取景窗口。
   * @param {{width:number,height:number,data:Uint8ClampedArray|Uint8Array}} image 分析图（RGBA）
   * @param {{aspect:number|string, step?:number, ...}} options aspect = 目标窗口的 宽/高
   */
  function pickFrame(image, options) {
    const started = Date.now();
    const o = Object.assign({}, DEFAULTS, options || {});
    if (!image || !image.data) return fail('没有像素数据');
    const W = image.width | 0;
    const H = image.height | 0;
    if (!(W > 1 && H > 1)) return fail('像素尺寸无效：' + W + 'x' + H);
    if (image.data.length < W * H * 4) return fail('像素字节数不足：' + image.data.length + ' < ' + W * H * 4);

    let aspect = Number(o.aspect);
    if (!(aspect > 0)) {
      if (typeof o.aspect === 'string' && /^\s*\d+(?:\.\d+)?\s*[:：/]\s*\d+(?:\.\d+)?\s*$/.test(o.aspect)) {
        const parts = o.aspect.split(/[:：/]/);
        aspect = Number(parts[0]) / Number(parts[1]);
      }
    }
    if (!(aspect > 0) || !Number.isFinite(aspect)) return fail('目标比例无效：' + o.aspect);

    // 1) 目标窗口大小：把手上的图塞进目标比例里，只裁不放大
    let cropW;
    let cropH;
    if (W / H > aspect) {
      cropH = H;
      cropW = Math.round(H * aspect);
    } else {
      cropW = W;
      cropH = Math.round(W / aspect);
    }
    cropW = clamp(cropW, 2, W);
    cropH = clamp(cropH, 2, H);

    const slackX = W - cropW;
    const slackY = H - cropH;
    const axis = slackX >= slackY ? 'x' : 'y';
    const slack = axis === 'x' ? slackX : slackY;
    const centeredOffset = axis === 'x' ? Math.round(slackX / 2) : Math.round(slackY / 2);
    const center = {
      x: (axis === 'x' ? centeredOffset + cropW / 2 : cropW / 2) / W,
      y: (axis === 'y' ? centeredOffset + cropH / 2 : cropH / 2) / H,
    };

    // 比例本来就对（或差不到 1px）：没有可滑动空间，直接居中
    if (slack < 2) {
      return {
        ok: true,
        version: VERSION,
        aspect,
        axis: '',
        noCrop: true,
        slack: Math.max(slack, 0),
        crop: { width: cropW, height: cropH },
        offset: { x: axis === 'x' ? 0 : 0, y: 0 },
        center: { x: 0.5, y: 0.5 },
        movedFromCenter: 0,
        score: 0,
        centeredScore: 0,
        gain: 0,
        improved: false,
        subject: 'scene',
        skinShare: 0,
        candidates: 0,
        elapsedMs: Date.now() - started,
      };
    }

    // 2) 特征网格
    const grid = buildGrid({ width: W, height: H, data: image.data }, o);

    // 3) 沿可滑动轴找分数最高的窗口
    const step = Math.max(1, o.step | 0);
    const offsets = [];
    const push = (v) => {
      const off = clamp(Math.round(v), 0, slack);
      if (!offsets.includes(off)) offsets.push(off);
    };
    for (let v = 0; v <= slack; v += step) push(v);
    push(slack);
    push(centeredOffset);

    let best = null;
    let centered = null;
    for (const off of offsets) {
      const x0 = axis === 'x' ? off : 0;
      const y0 = axis === 'y' ? off : 0;
      const s = scoreWindow(grid, x0, y0, cropW, cropH, o);
      if (!best || s.score > best.stats.score) best = { off, stats: s };
      if (off === centeredOffset) centered = { off, stats: s };
    }
    if (!centered) {
      const x0 = axis === 'x' ? centeredOffset : 0;
      const y0 = axis === 'y' ? centeredOffset : 0;
      centered = { off: centeredOffset, stats: scoreWindow(grid, x0, y0, cropW, cropH, o) };
    }

    const gain = best.stats.score - centered.stats.score;
    const threshold = Math.max(o.minGain, Math.abs(centered.stats.score) * o.centerPreference);
    const moved = Math.abs(best.off - centeredOffset);
    const movedFromCenter = slack > 0 ? moved / slack : 0;
    const improved = best.off !== centeredOffset && gain > threshold && movedFromCenter >= o.minMove;

    const chosen = improved ? best : centered;
    const x = axis === 'x' ? chosen.off : 0;
    const y = axis === 'y' ? chosen.off : 0;
    const windowCenter = {
      x: (x + cropW / 2) / W,
      y: (y + cropH / 2) / H,
    };
    const skinShare = chosen.stats.skinShare;
    const dominance = grid.skinTotal > 0 ? chosen.stats.skinPixels / grid.skinTotal : 0;
    const subject = skinShare >= o.subjectSkinShare && dominance >= o.subjectSkinDominance ? 'person' : 'scene';

    return {
      ok: true,
      version: VERSION,
      aspect,
      axis,
      noCrop: false,
      slack,
      crop: { width: cropW, height: cropH },
      offset: { x, y },
      center: windowCenter,
      movedFromCenter,
      score: chosen.stats.score,
      scoreNorm: chosen.stats.norm,
      centeredScore: centered.stats.score,
      gain,
      gainRatio: Math.abs(centered.stats.score) > 0 ? gain / Math.abs(centered.stats.score) : 0,
      improved,
      subject,
      skinShare,
      candidates: offsets.length,
      elapsedMs: Date.now() - started,
    };
  }

  /** 一句中文说明，给日志、发布步骤、裁剪器状态行用 */
  function describe(result) {
    if (!result || !result.ok) return '智能取景不可用' + (result && result.reason ? '：' + result.reason : '');
    if (result.noCrop) return '比例已一致，无需取景';
    if (!result.improved) return '画面主体居中，按居中取景';
    const dir = result.axis === 'x'
      ? (result.center.x >= 0.5 ? '右' : '左')
      : (result.center.y >= 0.5 ? '下' : '上');
    const pct = Math.round(clamp(result.movedFromCenter, 0, 1) * 100);
    return '智能取景：向' + dir + '偏移 ' + pct + '%' + (result.subject === 'person' ? '，人像优先' : '');
  }

  return {
    VERSION,
    DEFAULTS,
    pickFrame,
    describe,
    cieLightness,
    skinScore,
    saturation,
    thirds,
    importance,
    clamp,
    // 仅给测试用：便于直接断言"特征网格真的抓到了主体"，生产代码不要依赖
    _internals: { buildGrid: buildGrid, scoreWindow: scoreWindow },
  };
});
