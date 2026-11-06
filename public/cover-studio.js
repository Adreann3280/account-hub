/*!
 * 封面裁剪器（纯前端 canvas，无第三方依赖）
 *
 * 用途：操作台只让用户准备"竖版 / 横版"两张封面，缺哪张就用这张图裁出来。
 * 竖版 9:16 裁成横版 16:9 时，默认取中间区域，可以拖动 + 滚轮缩放自己取景。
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
  ];
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 5;
  const JPEG_QUALITY = 0.92;
  const BG = '#12161f';

  const state = {
    img: null,
    fileName: '',
    ratioId: '16:9',
    zoom: 1,
    pan: { x: 0, y: 0 },
    resolve: null,
    dragging: false,
    dragStart: null,
  };

  let dom = null;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const ratioOf = (id) => RATIOS.find((r) => r.id === id) || RATIOS[4];

  function $(id) {
    return document.getElementById(id);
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
    dom.reset.addEventListener('click', () => {
      state.zoom = 1;
      state.pan = { x: 0, y: 0 };
      syncZoomUi();
      draw();
    });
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
    dom.meta.textContent = `原图 ${src} → 输出 ${out.width}×${out.height}${capped} · ${r.id} ${r.hint}`;
  }

  function syncZoomUi() {
    if (!dom.zoom) return;
    dom.zoom.value = String(Math.round(state.zoom * 100));
    if (dom.zoomText) dom.zoomText.textContent = Math.round(state.zoom * 100) + '%';
  }

  function setRatio(id) {
    if (!ratioOf(id)) return;
    state.ratioId = id;
    state.pan = { x: 0, y: 0 };
    state.zoom = Math.min(state.zoom, MAX_ZOOM);
    Array.from(dom.ratios.querySelectorAll('[data-ratio]')).forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.ratio === id ? 'true' : 'false');
    });
    layout();
    syncZoomUi();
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
    state.ratioId = ratioOf(o.ratio) ? o.ratio : '16:9';
    if (dom.title) dom.title.textContent = o.title || '裁剪封面';

    const promise = new Promise((resolve) => {
      state.resolve = resolve;
    });
    dom.dialog.showModal();
    layout();
    setRatio(state.ratioId);
    return promise;
  }

  window.CoverStudio = {
    open,
    isOpen: () => !!(dom && dom.dialog && dom.dialog.open),
    RATIOS,
  };
})();
