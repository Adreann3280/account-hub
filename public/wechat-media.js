/* ================= 微信素材（微信原图 / 原视频） =================
   数据来自后端 /api/wechat-media：
     · 只读扫描本机 xwechat_files\msg 下的图片（.dat V2 加密）与视频（明文 mp4）
     · 图片在后端本地解密（AES-128-ECB + 尾部 XOR），wxgf/HEVC 静帧用 ffmpeg 转 jpg
     · 能导出到 data\wechat-inbox，也能直接建成发布批次（复用批次台 store）

   这个文件只做界面：列表、筛选、多选、导出、导入批次台、自动下载开关。 */

(() => {
  'use strict';

  const W = window;
  if (W.WechatMedia) return;

  const PAGE_SIZE = 48;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function toast(msg, type) {
    if (typeof W.toast === 'function') return W.toast(msg, type);
    console.log('[wechat-media]', msg);
    return null;
  }

  // app.js 的 api() 只负责 fetch + 解包，body 得自己序列化；这里统一兜住
  const api = (rawPath, rawOpts) => {
    const opts = Object.assign({}, rawOpts || {});
    if (opts.body != null && typeof opts.body !== 'string' && !(typeof FormData !== 'undefined' && opts.body instanceof FormData)) {
      opts.body = JSON.stringify(opts.body);
    }
    if (typeof W.api === 'function') return W.api(rawPath, opts);
    const init = Object.assign({}, opts || {});
    if (init.body && typeof init.body !== 'string') {
      init.headers = Object.assign({ 'Content-Type': 'application/json' }, init.headers || {});
      init.body = JSON.stringify(init.body);
    }
    return fetch(rawPath, init).then(async (res) => {
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
      if (!res.ok) throw new Error((json && json.error) || ('HTTP ' + res.status));
      return json;
    });
  };

  const S = {
    items: [],
    picked: new Set(),
    kind: 'all',
    month: '',
    q: '',
    offset: 0,
    total: 0,
    loaded: false,
    busy: false,
    status: null,
    loadSeq: 0,
  };

  const el = {};

  function fmtMB(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function fmtTime(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function setText(node, value) {
    if (node) node.textContent = value == null ? '' : String(value);
  }

  /* ---------------- 状态 / KPI ---------------- */

  function renderStatus(status) {
    S.status = status || null;
    const ok = !!(status && status.ok);
    setText(el.account, ok ? (status.account || '—') : '—');
    setText(el.root, ok ? (status.root || '') + (status.wxid ? ' · ' + status.wxid : '') : ((status && status.reason) || '没有找到微信数据目录'));
    setText(el.imageCount, ok ? String((status.counts && status.counts.images) || 0) : '—');
    setText(el.videoCount, ok ? String((status.counts && status.counts.videos) || 0) : '—');
    setText(el.keyState, ok ? (status.keyReady ? '已就绪' : '不可用') : '—');
    setText(el.keyFoot, ok
      ? (status.keyReady ? 'UIN ' + status.uin + ' · 账号级 AES/XOR 密钥' : '密钥不可用：' + (status.keyReason || '未知原因'))
      : '先确认本机装了微信并登录过');
    const sync = (status && status.sync) || {};
    setText(el.syncState, sync.enabled ? '运行中' : '未开启');
    setText(el.syncFoot, '收件箱 ' + ((sync.inboxCount || 0)) + ' 个文件' + (sync.lastSyncAt ? ' · 上次 ' + fmtTime(new Date(sync.lastSyncAt).toISOString()) : ''));
    if (el.syncEnabled) el.syncEnabled.checked = !!sync.enabled;
    if (el.syncInterval && sync.intervalSec) {
      const value = String(sync.intervalSec);
      if ($$('option', el.syncInterval).some((opt) => opt.value === value)) el.syncInterval.value = value;
    }
    if (el.syncNote) {
      el.syncNote.textContent = !ok
        ? ''
        : (sync.enabled
          ? '每 ' + (sync.intervalSec || 60) + ' 秒检查一次；已导出 ' + (sync.exportedCount || 0) + ' 个' + (sync.lastError ? ' · 上次出错：' + sync.lastError : '')
          : '开启后只导出之后新收到的素材（首次开启记基线，不补历史），文件落在 data\\wechat-inbox');
    }
  }

  function renderMonths(months) {
    if (!el.month) return;
    const current = S.month;
    const rows = Object.keys(months || {}).sort((a, b) => (a < b ? 1 : -1));
    el.month.innerHTML = '<option value="">全部月份</option>' + rows.map((month) =>
      '<option value="' + esc(month) + '">' + esc(month) + ' · ' + months[month] + '</option>').join('');
    el.month.value = rows.includes(current) ? current : '';
    S.month = el.month.value;
  }

  /* ---------------- 列表 ---------------- */

  function itemHtml(item) {
    const picked = S.picked.has(item.id);
    const isVideo = item.kind === 'video';
    const thumb = item.thumbUrl
      ? '<img loading="lazy" src="' + esc(item.thumbUrl) + '" alt="" onerror="this.replaceWith(Object.assign(document.createElement(\'div\'),{className:\'wm-fallback\',textContent:\'缩略图不可用\'}))">'
      : '<div class="wm-fallback">无缩略图</div>';
    return '<div class="wm-item' + (picked ? ' picked' : '') + '" data-id="' + esc(item.id) + '">' +
      '<div class="wm-thumb">' + thumb +
        (isVideo ? '<span class="wm-play">▶</span>' : '') +
      '</div>' +
      '<input class="wm-check" type="checkbox"' + (picked ? ' checked' : '') + ' title="选中">' +
      '<span class="wm-badge' + (isVideo ? ' video' : '') + '">' + esc(item.label || (isVideo ? '视频' : '图片')) + '</span>' +
      '<div class="wm-meta">' +
        '<div class="wm-chat" title="' + esc(item.chat || item.chatHash || '') + '">' + esc(item.chat || (isVideo ? '聊天视频' : '未知会话')) + '</div>' +
        '<div class="wm-sub"><span>' + esc(fmtMB(item.size)) + '</span><span>' + esc(fmtTime(item.iso)) + '</span></div>' +
      '</div>' +
    '</div>';
  }

  function renderGrid() {
    if (!el.grid) return;
    if (!S.items.length) {
      el.grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><b>没有素材</b>' +
        (S.loaded ? '换个筛选条件，或者先把图片/视频发到微信里' : '点右上角「刷新」拉取本机微信素材') + '</div>';
    } else {
      el.grid.innerHTML = S.items.map(itemHtml).join('');
    }
    setText(el.count, S.items.length ? ('共 ' + S.total + ' 个 · 已显示 ' + S.items.length + ' 个' + (S.picked.size ? ' · 已选 ' + S.picked.size : '')) : '');
    if (el.moreWrap) el.moreWrap.classList.toggle('visible', S.items.length < S.total);
    if (el.selectAll) {
      const allPicked = S.items.length > 0 && S.items.every((item) => S.picked.has(item.id));
      el.selectAll.checked = allPicked;
      el.selectAll.indeterminate = !allPicked && S.items.some((item) => S.picked.has(item.id));
    }
    if (el.exportBtn) el.exportBtn.disabled = S.picked.size === 0;
    if (el.batchBtn) el.batchBtn.disabled = S.picked.size === 1 && S.busy ? true : S.picked.size === 0;
  }

  function setBusy(text) {
    S.busy = !!text;
    [el.exportBtn, el.batchBtn, el.more, el.refreshBtn].forEach((btn) => {
      if (!btn) return;
      btn.classList.toggle('disabled', !!text);
      btn.disabled = !!text || (btn === el.exportBtn && S.picked.size === 0) || (btn === el.batchBtn && S.picked.size === 0);
    });
    if (el.syncNote && text) el.syncNote.textContent = text;
  }

  async function loadStatus() {
    try {
      const status = await api('/api/wechat-media/status');
      renderStatus(status);
    } catch (e) {
      renderStatus({ ok: false, reason: e.message || '读取状态失败' });
    }
  }

  async function loadItems(append) {
    const seq = ++S.loadSeq;
    if (!append) {
      S.offset = 0;
      S.items = [];
    }
    const query = new URLSearchParams();
    if (S.kind && S.kind !== 'all') query.set('kind', S.kind);
    if (S.month) query.set('month', S.month);
    if (S.q) query.set('q', S.q);
    query.set('limit', String(PAGE_SIZE));
    query.set('offset', String(S.offset));
    query.set('fresh', append ? '' : '1');
    try {
      const data = await api('/api/wechat-media/items?' + query.toString());
      if (seq !== S.loadSeq) return;
      S.items = append ? S.items.concat(data.items || []) : (data.items || []);
      S.total = Number(data.total) || S.items.length;
      S.offset = S.items.length;
      S.loaded = true;
      if (data.months) renderMonths(data.months);
      if (!data.ok && data.reason) toast(data.reason, 'warn');
    } catch (e) {
      if (seq !== S.loadSeq) return;
      S.items = [];
      S.loaded = true;
      toast('素材列表加载失败：' + e.message, 'err');
    }
    S.picked = new Set(Array.from(S.picked).filter((id) => S.items.some((item) => item.id === id)));
    renderGrid();
  }

  async function refresh(options) {
    const append = !!(options && options.append);
    setBusy(append ? '加载更多…' : '正在扫描微信目录…');
    await loadItems(append);
    setBusy('');
    if (!append) renderGrid();
  }

  /* ---------------- 操作 ---------------- */

  function pickedIds() {
    return Array.from(S.picked);
  }

  async function doExport() {
    const ids = pickedIds();
    if (!ids.length) return toast('先勾选要导出的素材', 'warn');
    setBusy('正在导出 ' + ids.length + ' 个素材…');
    try {
      const result = await api('/api/wechat-media/export', { method: 'POST', body: { ids } });
      if (result.failed) {
        toast('导出完成：成功 ' + result.exported + ' 个，失败 ' + result.failed + ' 个', 'warn');
        console.warn('[wechat-media] 导出失败明细', result.results.filter((item) => !item.ok));
      } else {
        toast('已导出 ' + result.exported + ' 个素材到收件箱', 'ok');
      }
      S.picked.clear();
      await loadStatus();
    } catch (e) {
      toast('导出失败：' + e.message, 'err');
    }
    setBusy('');
    renderGrid();
  }

  async function doToBatch() {
    const ids = pickedIds();
    if (!ids.length) return toast('先勾选要导入的素材', 'warn');
    setBusy('正在建批次…');
    try {
      const result = await api('/api/wechat-media/batch', { method: 'POST', body: { ids } });
      if (result.failed) {
        toast('导入完成：成功 ' + result.created + ' 个，失败 ' + result.failed + ' 个', 'warn');
        console.warn('[wechat-media] 导入失败明细', result.results.filter((item) => !item.ok));
      } else {
        toast('已建成 ' + result.created + ' 个批次，点顶部「批次台」查看', 'ok');
      }
      if (typeof W.BatchWindow === 'object' && W.BatchWindow && typeof W.BatchWindow.refresh === 'function') {
        W.BatchWindow.refresh();
      }
      S.picked.clear();
    } catch (e) {
      toast('导入批次台失败：' + e.message, 'err');
    }
    setBusy('');
    renderGrid();
  }

  async function saveSync(patch) {
    try {
      const result = await api('/api/wechat-media/sync', { method: 'POST', body: patch });
      if (result.sync) {
        const status = S.status || { ok: true, counts: {} };
        status.sync = result.sync;
        renderStatus(status);
      }
      toast(patch.enabled === false ? '已关闭自动下载' : '自动下载设置已保存', 'ok');
    } catch (e) {
      toast('保存自动下载设置失败：' + e.message, 'err');
      await loadStatus();
    }
  }

  async function syncNow() {
    setBusy('正在检查新素材…');
    try {
      const result = await api('/api/wechat-media/sync/now', { method: 'POST', body: {} });
      toast('同步完成：新导出 ' + (result.exported || 0) + ' 个素材', (result.exported ? 'ok' : ''));
      await Promise.all([loadStatus(), loadItems(false)]);
    } catch (e) {
      toast('同步失败：' + e.message, 'err');
    }
    setBusy('');
    renderGrid();
  }

  function togglePick(id, checked) {
    if (!id) return;
    if (checked) S.picked.add(id);
    else S.picked.delete(id);
    const card = el.grid && el.grid.querySelector('[data-id="' + CSS.escape(id) + '"]');
    if (card) {
      card.classList.toggle('picked', checked);
      const box = card.querySelector('.wm-check');
      if (box && box.checked !== checked) box.checked = checked;
    }
    renderGrid();
  }

  function openPreview(item) {
    if (!item) return;
    const url = item.previewUrl || item.fileUrl;
    if (!url) return;
    W.open(url, 'wechat-media-preview-' + Math.random().toString(36).slice(2, 8));
  }

  /* ---------------- 绑定 ---------------- */

  function bind() {
    el.grid = $('#wmGrid');
    el.count = $('#wmCount');
    el.more = $('#wmMore');
    el.moreWrap = $('#wmMoreWrap');
    el.selectAll = $('#wmSelectAll');
    el.exportBtn = $('#wmExport');
    el.batchBtn = $('#wmToBatch');
    el.refreshBtn = $('#wmRefresh');
    el.month = $('#wmMonth');
    el.search = $('#wmSearch');
    el.syncEnabled = $('#wmSyncEnabled');
    el.syncInterval = $('#wmSyncInterval');
    el.syncNow = $('#wmSyncNow');
    el.syncNote = $('#wmSyncNote');
    el.account = $('#wmAccount');
    el.root = $('#wmRoot');
    el.imageCount = $('#wmImageCount');
    el.videoCount = $('#wmVideoCount');
    el.keyState = $('#wmKeyState');
    el.keyFoot = $('#wmKeyFoot');
    el.syncState = $('#wmSyncState');
    el.syncFoot = $('#wmSyncFoot');

    if (el.grid) {
      // 缩略图区域点开大图/视频；复选框与角标不触发
      el.grid.addEventListener('click', (event) => {
        const card = event.target.closest('.wm-item');
        if (!card) return;
        const id = card.getAttribute('data-id');
        if (event.target.classList.contains('wm-check')) {
          togglePick(id, event.target.checked);
          return;
        }
        const item = S.items.find((row) => row.id === id);
        if (item) openPreview(item);
      });
      el.grid.addEventListener('change', (event) => {
        if (!event.target.classList.contains('wm-check')) return;
        const card = event.target.closest('.wm-item');
        togglePick(card && card.getAttribute('data-id'), event.target.checked);
      });
    }

    if (el.selectAll) {
      el.selectAll.addEventListener('change', () => {
        const checked = el.selectAll.checked;
        S.items.forEach((item) => { if (checked) S.picked.add(item.id); else S.picked.delete(item.id); });
        renderGrid();
      });
    }

    if (el.more) el.more.addEventListener('click', () => refresh({ append: true }));
    if (el.refreshBtn) el.refreshBtn.addEventListener('click', () => Promise.all([loadStatus(), refresh({})]));
    if (el.exportBtn) el.exportBtn.addEventListener('click', doExport);
    if (el.batchBtn) el.batchBtn.addEventListener('click', doToBatch);

    $$('.seg-btn[data-kind]', $('#wmKindSeg') || document).forEach((btn) => {
      btn.addEventListener('click', () => {
        S.kind = btn.getAttribute('data-kind') || 'all';
        $$('.seg-btn[data-kind]').forEach((other) => other.classList.toggle('active', other === btn));
        refresh({});
      });
    });

    if (el.month) el.month.addEventListener('change', () => { S.month = el.month.value; refresh({}); });

    if (el.search) {
      let timer = null;
      el.search.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => { S.q = el.search.value.trim(); refresh({}); }, 260);
      });
    }

    if (el.syncEnabled) {
      el.syncEnabled.addEventListener('change', () => saveSync({
        enabled: el.syncEnabled.checked,
        intervalSec: Number(el.syncInterval && el.syncInterval.value) || 60,
      }));
    }
    if (el.syncInterval) {
      el.syncInterval.addEventListener('change', () => {
        if (!el.syncEnabled || !el.syncEnabled.checked) return;
        saveSync({ enabled: true, intervalSec: Number(el.syncInterval.value) || 60 });
      });
    }
    if (el.syncNow) el.syncNow.addEventListener('click', syncNow);
  }

  function load() {
    if (!el.grid) bind();
    if (!el.grid) return;
    if (S.loaded) {
      loadStatus();
      return;
    }
    loadStatus();
    refresh({});
  }

  W.WechatMedia = { load, refresh, state: S, _render: renderGrid };
})();
