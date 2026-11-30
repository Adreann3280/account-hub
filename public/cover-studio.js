/*!
 * 封面裁剪器（纯前端 canvas，无第三方依赖）+ 智能取景
 *
 * 用途：操作台只让用户准备"竖版 / 横版"两张封面，缺哪张就用这张图裁出来。
 * 竖版 9:16 裁成横版 16:9 时，默认窗口不再机械居中 —— 先跑一次识图取景
 * （public/cover-focus.js：肤色 / 细节 / 饱和度 + 三分法重要性），把主体所在位置
 * 摆到裁框中心，用户可以再拖动 + 滚轮缩放微调。识图全在本地做，不联网、不调 API。
 *
 * 输出策略：
 *   - 目标像素按比例给（16:9 → 1920×1080），但**绝不放大**：
 *     原图裁出的区域不够就按原图实际尺寸输出（1080×1920 的竖图裁 16:9 得到 1080×608），
 *     宁可小一点也别糊，平台对模糊封面的判罚比尺寸不足更常见。
 *   - 统一输出 JPG（质量 0.92）+ 白底：平台对 PNG 透明通道的处理各不相同，透明区域会变黑。
 *
 * 交互：拖动平移、滚轮缩放、比例快捷切换、复位。
 */
(function () {
  'use strict';

  const RATIOS = [
    { id: '9:16', label: '9:16', hint: '竖版', w: 9, h: 16, out: [1080, 1920] },
    { id: '3:4', label: '3:4', hint: '竖版', w: 3, h: 4, out: [1080, 1440] },
    { id: '1:1', label: '1:1', hint: '方图', w: 1, h: 1, out: [1080, 1080] },
    { id: '4:3', label: '4:3', hint: '横版', w: 4, h: 3, out: [1440, 1080] },
    { id: '16:9', label: '16:9', hint: '横版', w: 16, h: 9, out: [1920, 1080] },
    { id: '3:2', label: '3:2', hint: '文章横版', w: 3, h: 2, out: [1890, 1260] },
    { id: '2:1', label: '2:1', hint: '宽幅', w: 2, h: 1, out: [1920, 960] },
    { id: '113:88', label: '113:88', hint: '头条文章', w: 113, h: 88, out: [678, 528] },
  ];
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 5;
  const JPEG_QUALITY = 0.92;
  const BG = '#12161f';
  /* 识图只在这张缩略图上跑：算法是 O(像素) 的，1080×1920 全尺寸跑一遍要几十毫秒，
   * 缩到 256 长边后连手机都能瞬间出结果，而"主体在哪一侧"这个判断不需要高分辨率。 */
  const FOCUS_MAX_SIDE = 256;

  const state = {
    img: null,
    fileName: '',
    ratioId: '16:9',
    zoom: 1,
    pan: { x: 0, y: 0 },
    resolve: null,
    dragging: false,
    dragStart: null,
    // 识图缓存：{ src, pixels, results: Map<ratioId, focus|null> }
    analysis: null,
    focus: null,
  };

  let dom = null;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const ratioOf = (id) => RATIOS.find((r) => r.id === id) || RATIOS[4];

  function $(id) {
    return document.getElementById(id);
  }

  /* ---------------- 智能取景（public/cover-focus.js） ----------------
   * 全部在本地做：canvas 取像素 + 纯 JS 打分，不联网、不调任何 API。 */

  function focusEngine() {
    return (typeof window !== 'undefined' && window.CoverFocus) || null;
  }

  function imageSize(img) {
    return { width: img.naturalWidth || img.width || 0, height: img.naturalHeight || img.height || 0 };
  }

  /** 缩到 ≤FOCUS_MAX_SIDE 的离屏画布取 RGBA（铺白底：透明区按白算，与输出口径一致） */
  function analysisPixels(img) {
    const size = imageSize(img);
    if (!(size.width > 1 && size.height > 1)) return null;
    const k = Math.min(1, FOCUS_MAX_SIDE / Math.max(size.width, size.height));
    const w = Math.max(2, Math.round(size.width * k));
    const h = Math.max(2, Math.round(size.height * k));
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    return { width: w, height: h, data: ctx.getImageData(0, 0, w, h).data };
  }

  /** 某个比例的取景结果（缓存：切比例、复位都不用重算） */
  function focusFor(img, ratioId) {
    const engine = focusEngine();
    const r = ratioOf(ratioId);
    if (!engine || !img) return null;
    if (!state.analysis || state.analysis.src !== img) {
      state.analysis = { src: img, pixels: analysisPixels(img), results: new Map() };
    }
    const cache = state.analysis.results;
    if (cache.has(ratioId)) return cache.get(ratioId);
    let result = null;
    try {
      result = state.analysis.pixels ? engine.pickFrame(state.analysis.pixels, { aspect: r.w / r.h }) : null;
    } catch (e) {
      result = null; // 取景失败不是错误：退化为居中，裁切本身照旧可用
    }
    cache.set(ratioId, result);
    return result;
  }

  /**
   * 只裁不放大时的裁切矩形（源图坐标，取偶）与输出像素
   * 与 lib/cover-derive.js 的 planCrop 同一口径：前端预览和后台预裁必须裁到同一块，
   * 否则"预览里主体在中间、传上去偏了"，用户会以为裁剪器骗人。
   */
  function cropPlan(img, ratio, focus) {
    const size = imageSize(img);
    const iw = size.width;
    const ih = size.height;
    if (!(iw > 1 && ih > 1)) return null;
    const aspect = ratio.w / ratio.h;
    let sw;
    let sh;
    if (iw / ih > aspect) { sh = ih; sw = Math.round(ih * aspect); } else { sw = iw; sh = Math.round(iw / aspect); }
    sw = Math.max(2, Math.min(sw, iw));
    sh = Math.max(2, Math.min(sh, ih));
    const maxX = Math.max(0, iw - sw);
    const maxY = Math.max(0, ih - sh);
    let sx = Math.round(maxX / 2);
    let sy = Math.round(maxY / 2);
    let improved = false;
    if (focus && focus.ok && focus.improved && focus.center) {
      sx = clamp(Math.round(focus.center.x * iw - sw / 2), 0, maxX);
      sy = clamp(Math.round(focus.center.y * ih - sh / 2), 0, maxY);
      improved = true;
    }
    sx -= sx % 2;
    sy -= sy % 2;
    let outW = Math.min(ratio.out[0], sw);
    outW -= outW % 2;
    let outH = Math.round((outW * ratio.h) / ratio.w);
    outH -= outH % 2;
    return { sx, sy, sw, sh, outW: Math.max(2, outW), outH: Math.max(2, outH), improved };
  }

  /** 把裁切窗口摆到画布中心所需的平移量（画布 CSS 像素） */
  function panForPlan(plan) {
    if (!plan || !state.img) return { x: 0, y: 0 };
    const m = canvasMetrics();
    const scale = baseScale(m) * state.zoom;
    const size = imageSize(state.img);
    return {
      x: (size.width / 2 - (plan.sx + plan.sw / 2)) * scale,
      y: (size.height / 2 - (plan.sy + plan.sh / 2)) * scale,
    };
  }

  /** 复位：回到智能取景推荐的窗口（不是死居中） */
  function resetFraming() {
    state.zoom = 1;
    const plan = state.img ? cropPlan(state.img, ratioOf(state.ratioId), focusFor(state.img, state.ratioId)) : null;
    state.pan = panForPlan(plan);
    syncZoomUi();
    draw();
  }

  /** 一句人话，给状态行用：智能取景：向下偏移 41%，人像优先 / 按居中取景 */
  function focusText(focus) {
    const engine = focusEngine();
    if (!focus || !engine || typeof engine.describe !== 'function') return '';
    try { return engine.describe(focus) || ''; } catch (e) { return ''; }
  }

  function buildDom() {
    dom = {
      dialog: $('coverStudioDialog'),
      title: $('coverStudioTitle'),
      ratios: $('coverStudioRatios'),
      stage: $('coverStudioStage'),
      canvas: $('coverStudioCanvas'),
      zoom: $('coverStudioZoom'),
      zoomText: $('coverStudioZoomText'),
      meta: $('coverStudioMeta'),
      reset: $('coverStudioReset'),
      apply: $('coverStudioApply'),
      cancel: $('coverStudioCancel'),
      close: $('coverStudioClose'),
      hint: $('coverStudioHint'),
    };
    if (!dom.dialog || dom.dialog.dataset.ready) return !!dom.dialog;
    dom.dialog.dataset.ready = '1';

    dom.ratios.innerHTML = RATIOS.map((r) =>
      `<button type="button" class="cover-ratio-chip" data-ratio="${r.id}" aria-pressed="false">
        <b>${r.label}</b><small>${r.hint}</small>
      </button>`).join('');
    dom.ratios.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ratio]');
      if (!btn) return;
      setRatio(btn.dataset.ratio);
    });

    dom.zoom.addEventListener('input', () => {
      state.zoom = clamp(Number(dom.zoom.value) / 100, MIN_ZOOM, MAX_ZOOM);
      draw();
    });
    dom.reset.addEventListener('click', resetFraming);
    dom.cancel.addEventListener('click', () => finish(null));
    dom.close.addEventListener('click', () => finish(null));
    dom.apply.addEventListener('click', apply);
    dom.dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      finish(null);
    });

    const canvas = dom.canvas;
    canvas.addEventListener('pointerdown', (e) => {
      if (!state.img) return;
      state.dragging = true;
      state.dragStart = { x: e.clientX, y: e.clientY, pan: { ...state.pan } };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('dragging');
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!state.dragging || !state.dragStart) return;
      state.pan = {
        x: state.dragStart.pan.x + (e.clientX - state.dragStart.x),
        y: state.dragStart.pan.y + (e.clientY - state.dragStart.y),
      };
      draw();
    });
    const endDrag = (e) => {
      if (!state.dragging) return;
      state.dragging = false;
      state.dragStart = null;
      canvas.classList.remove('dragging');
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) {}
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (!state.img) return;
        e.preventDefault();
        const before = sourcePointAt(e.offsetX, e.offsetY);
        const next = clamp(state.zoom * (e.deltaY > 0 ? 0.92 : 1.08), MIN_ZOOM, MAX_ZOOM);
        if (next === state.zoom) return;
        state.zoom = next;
        // 缩放后把同一个源像素钉回鼠标下方，取景不会"跳"：
        // left = (w - dw)/2 + pan，且要求 left = cursorX - srcX*scale
        const metrics = canvasMetrics();
        const scale = baseScale(metrics) * state.zoom;
        state.pan = {
          x: e.offsetX - before.x * scale - (metrics.w - state.img.width * scale) / 2,
          y: e.offsetY - before.y * scale - (metrics.h - state.img.height * scale) / 2,
        };
        syncZoomUi();
        draw();
      },
      { passive: false }
    );

    window.addEventListener('resize', () => {
      if (!dom.dialog.open) return;
      layout();
      draw();
    });
    return true;
  }

  function canvasMetrics() {
    const rect = dom.canvas.getBoundingClientRect();
    return { w: Math.max(1, rect.width), h: Math.max(1, rect.height) };
  }

  function baseScale(metrics) {
    if (!state.img) return 1;
    return Math.max(metrics.w / state.img.width, metrics.h / state.img.height);
  }

  /** 光标处的源图像素坐标（滚轮缩放要围绕它） */
  function sourcePointAt(cssX, cssY) {
    const m = canvasMetrics();
    const scale = baseScale(m) * state.zoom;
    const left = (m.w - state.img.width * scale) / 2 + state.pan.x;
    const top = (m.h - state.img.height * scale) / 2 + state.pan.y;
    return { x: (cssX - left) / scale, y: (cssY - top) / scale };
  }

  /** 按当前比例算画布显示尺寸：高度不超过半屏，宽度不超过容器 */
  function layout() {
    const r = ratioOf(state.ratioId);
    const host = dom.stage.parentElement;
    const availW = Math.max(240, Math.min(host.clientWidth || 640, 720));
    const availH = Math.max(240, Math.min(window.innerHeight * 0.5, 520));
    let w = availW;
    let h = (w * r.h) / r.w;
    if (h > availH) {
      h = availH;
      w = (h * r.w) / r.h;
    }
    dom.stage.style.width = Math.round(w) + 'px';
    dom.stage.style.height = Math.round(h) + 'px';
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    dom.canvas.style.width = '100%';
    dom.canvas.style.height = '100%';
    dom.canvas.width = Math.max(1, Math.round(w * dpr));
    dom.canvas.height = Math.max(1, Math.round(h * dpr));
    const ctx = dom.canvas.getContext('2d');
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function draw() {
    const ctx = dom.canvas.getContext('2d');
    if (!ctx) return;
    const m = canvasMetrics();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, dom.canvas.width, dom.canvas.height);
    ctx.restore();
    ctx.clearRect(0, 0, m.w, m.h);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, m.w, m.h);
    if (!state.img) return;

    const scale = baseScale(m) * state.zoom;
    const dw = state.img.width * scale;
    const dh = state.img.height * scale;
    // 平移量夹在"图片始终盖满画布"的范围内，裁框里不会出现空白
    state.pan.x = clamp(state.pan.x, -(dw - m.w) / 2, (dw - m.w) / 2);
    state.pan.y = clamp(state.pan.y, -(dh - m.h) / 2, (dh - m.h) / 2);
    const left = (m.w - dw) / 2 + state.pan.x;
    const top = (m.h - dh) / 2 + state.pan.y;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(state.img, left, top, dw, dh);

    // 三分线 + 边框：取景时看清安全区
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,.28)';
    ctx.lineWidth = 1;
    for (let i = 1; i <= 2; i++) {
      const x = (m.w * i) / 3;
      const y = (m.h * i) / 3;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, m.h);
      ctx.moveTo(0, y);
      ctx.lineTo(m.w, y);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,255,255,.7)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, m.w - 2, m.h - 2);
    ctx.restore();

    updateMeta();
  }

  function outputSize() {
    const r = ratioOf(state.ratioId);
    if (!state.img) return { width: 0, height: 0 };
    const m = canvasMetrics();
    const scale = baseScale(m) * state.zoom;
    const cropW = m.w / scale;
    // 不放大：输出宽度取"目标宽度"和"原图实际能给的宽度"的较小值
    let w = Math.min(r.out[0], Math.floor(cropW));
    w -= w % 2;
    let h = Math.round((w * r.h) / r.w);
    h -= h % 2;
    return { width: Math.max(2, w), height: Math.max(2, h) };
  }

  function updateMeta() {
    if (!dom.meta) return;
    const r = ratioOf(state.ratioId);
    const out = outputSize();
    const src = state.img ? `${state.img.width}×${state.img.height}` : '—';
    const capped = state.img && out.width < r.out[0] ? '（原图裁切区上限，未放大）' : '';
    const focus = focusText(state.focus);
    dom.meta.textContent = `原图 ${src} → 输出 ${out.width}×${out.height}${capped} · ${r.id} ${r.hint}` +
      (focus ? ` · ${focus}` : '');
  }

  function syncZoomUi() {
    if (!dom.zoom) return;
    dom.zoom.value = String(Math.round(state.zoom * 100));
    if (dom.zoomText) dom.zoomText.textContent = Math.round(state.zoom * 100) + '%';
  }

  function setRatio(id) {
    if (!RATIOS.some(ratio => ratio.id === id)) return;
    state.ratioId = id;
    state.zoom = Math.min(state.zoom, MAX_ZOOM);
    Array.from(dom.ratios.querySelectorAll('[data-ratio]')).forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.ratio === id ? 'true' : 'false');
    });
    layout();
    syncZoomUi();
    /* 换比例时重新取景：竖版裁横版和横版裁竖版的主体方向完全不同，
     * 沿用上一个比例的平移量等于把窗口随便挪到某个角落。 */
    state.focus = state.img ? focusFor(state.img, id) : null;
    const plan = state.img ? cropPlan(state.img, ratioOf(id), state.focus) : null;
    state.pan = panForPlan(plan);
    draw();
  }

  function apply() {
    if (!state.img) return finish(null);
    if (dom.apply) {
      dom.apply.disabled = true;
      dom.apply.textContent = '生成中…';
    }
    const ratio = ratioOf(state.ratioId);
    const out = outputSize();
    const m = canvasMetrics();
    const scale = baseScale(m) * state.zoom;
    const left = (m.w - state.img.width * scale) / 2 + state.pan.x;
    const top = (m.h - state.img.height * scale) / 2 + state.pan.y;
    const sx = clamp(-left / scale, 0, Math.max(0, state.img.width - 1));
    const sy = clamp(-top / scale, 0, Math.max(0, state.img.height - 1));
    const sw = Math.min(state.img.width - sx, m.w / scale);
    const sh = Math.min(state.img.height - sy, m.h / scale);

    const off = document.createElement('canvas');
    off.width = out.width;
    off.height = out.height;
    const ctx = off.getContext('2d');
    ctx.fillStyle = '#ffffff'; // 透明 PNG 直接转 JPG 会变黑，先铺白底
    ctx.fillRect(0, 0, off.width, off.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(state.img, sx, sy, sw, sh, 0, 0, out.width, out.height);

    const done = (blob) => {
      if (dom.apply) {
        dom.apply.disabled = false;
        dom.apply.textContent = '应用裁剪';
      }
      if (!blob) return finish(null);
      const name = `cover-${ratio.id.replace(':', 'x')}-${out.width}x${out.height}.jpg`;
      finish(new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() }));
    };
    try {
      off.toBlob((blob) => done(blob), 'image/jpeg', JPEG_QUALITY);
    } catch (e) {
      done(null);
    }
  }

  function finish(file) {
    const resolve = state.resolve;
    state.resolve = null;
    if (dom && dom.dialog && dom.dialog.open) dom.dialog.close();
    state.img = null;
    state.dragging = false;
    if (resolve) resolve(file);
  }

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const ok = img.naturalWidth > 0 && img.naturalHeight > 0;
        if (!ok) {
          URL.revokeObjectURL(url);
          reject(new Error('图片尺寸读不出来'));
          return;
        }
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('图片解码失败，请换成 JPG / PNG'));
      };
      img.src = url;
    });
  }

  /**
   * 打开裁剪器
   * @param {object} opts
   * @param {File}   opts.file   源图
   * @param {string} [opts.ratio] 初始输出比例（'16:9' 等）
   * @param {string} [opts.title] 对话框标题
   * @returns {Promise<File|null>} 应用裁剪返回 File，取消返回 null
   */
  async function open(opts) {
    const o = opts || {};
    if (!o.file) return null;
    if (!buildDom()) return null;
    if (dom.dialog.open) finish(null);

    let img;
    try {
      img = await loadImage(o.file);
    } catch (e) {
      if (window.toast) window.toast('裁剪器打不开这张图：' + e.message, 'err');
      return null;
    }
    state.img = img;
    state.fileName = o.file.name || 'cover';
    state.zoom = 1;
    state.pan = { x: 0, y: 0 };
    state.analysis = null;
    state.focus = null;
    state.ratioId = RATIOS.some(ratio => ratio.id === o.ratio) ? o.ratio : '16:9';
    if (dom.title) dom.title.textContent = o.title || '裁剪封面';

    const promise = new Promise((resolve) => {
      state.resolve = resolve;
    });
    dom.dialog.showModal();
    layout();
    setRatio(state.ratioId);
    return promise;
  }

  /**
   * 不开对话框直接裁一张（给"只有竖版封面、但平台要横版"自动补图用）
   *
   * 为什么要有这个入口：绝大多数人只有一张竖图，希望"放进去就完事"，
   * 而不是每次都手动打开裁剪器点一下。这里复用同一套 cropPlan + 智能取景，
   * 产出的图与对话框里点"应用裁剪"完全一致；用户不满意可以再点槽位进裁剪器微调。
   *
   * @param {File} file 源图
   * @param {string} ratioId 目标比例（'16:9' 等）
   * @returns {Promise<{file:File, plan:object, focus:object|null}|null>}
   */
  async function autoCrop(file, ratioId) {
    if (!file || !RATIOS.some((r) => r.id === ratioId)) return null;
    let img = null;
    try {
      img = await loadImage(file);
    } catch (e) {
      return null;
    }
    const ratio = ratioOf(ratioId);
    /* 这里刻意不走 state.analysis：对话框可能开着另一个文件，别把它的缓存挤掉。
     * 一次识图就是几十毫秒，不值得为省这点开销引入共享状态。 */
    const engine = focusEngine();
    let focus = null;
    try {
      const px = engine ? analysisPixels(img) : null;
      focus = px ? engine.pickFrame(px, { aspect: ratio.w / ratio.h }) : null;
    } catch (e) {
      focus = null; // 取景失败 → 居中裁，不影响出图
    }
    const plan = cropPlan(img, ratio, focus);
    if (!plan) return null;

    const off = document.createElement('canvas');
    off.width = plan.outW;
    off.height = plan.outH;
    const ctx = off.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff'; // 透明 PNG 直接转 JPG 会变黑，先铺白底
    ctx.fillRect(0, 0, off.width, off.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, plan.sx, plan.sy, plan.sw, plan.sh, 0, 0, plan.outW, plan.outH);

    const blob = await new Promise((resolve) => {
      try {
        off.toBlob((b) => resolve(b), 'image/jpeg', JPEG_QUALITY);
      } catch (e) {
        resolve(null);
      }
    });
    if (!blob) return null;
    const base = String(file.name || 'cover').replace(/\.[^.]+$/, '');
    const name = `${base}-${ratioId.replace(':', 'x')}-${plan.outW}x${plan.outH}.jpg`;
    return {
      file: new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() }),
      plan,
      focus,
    };
  }

  window.CoverStudio = {
    open,
    autoCrop,
    isOpen: () => !!(dom && dom.dialog && dom.dialog.open),
    RATIOS,
  };
})();
