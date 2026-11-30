'use strict';
/**
 * 发布批次台（public/batch-window.js）
 *
 * 一个独立于「一键分发」表单的小窗：左边批次清单，右边当前批次的视频、封面、
 * 基准文案与逐平台文案。设计目标只有一个 —— 同一批视频/封面共用，文案按平台
 * 各存一份，用户在这里核对、复制、标待办、粘链接，校验结果直接落在对应平台行上。
 *
 * 为什么不再做一套"分发"：app.js 的一键分发是"选账号 → 一次提交"的重流程；
 * 这里的真实工作流是"一个视频发十几个平台，逐个复制粘贴、逐个回填链接"，
 * 两者节奏不同，硬塞进 dist 表单只会让两边都变难用。
 *
 * 依赖 app.js 的全局 api/apiForm/toast（都是函数声明，挂在 window 上）。
 */
(() => {
  const W = window;
  if (W.BatchWindow) return;

  const STATE_KEY = 'ah.batchWindowState.v1';
  // 独立窗口模式：/batch.html 用同一份标记（根节点带 .detached）+ 同一份 JS 铺满整页。
  // 两处只有几何行为要分叉：独立窗不拖动、不缩放、也不把位置尺寸写回内嵌小窗的状态。
  let DETACHED = false;
  const STATUS_LABEL = { todo: '待办', ready: '就绪', uploading: '上传中', uploaded: '已上传', skipped: '跳过' };
  const ISSUE_LABEL = {
    'invalid-url': '链接格式不对',
    'duplicate-url': '同一链接出现多次',
    'platform-mismatch': '平台与链接不匹配',
    'platform-unknown': '识别不出平台',
    'platform-not-in-batch': '该平台不在批次里',
    'platform-duplicate': '同一平台出现多个链接',
    'link-unreachable': '链接打不开',
    'link-blocked': '平台要求登录/拦截了抓取',
    'link-redirect': '链接发生跳转',
    'cover-mismatch': '封面与批次封面不一致',
    'cover-uncertain': '封面接近阈值，建议人工确认',
    'cover-missing': '抓不到封面',
    'cover-unverifiable': '封面无法自动核对',
    'cover-from-video-frame': '用的是视频帧封面',
    'title-mismatch': '页面标题与文案标题差异大',
    'link-private-address': '内网地址，已跳过抓取',
  };
  const COPY_FIELDS = ['title', 'desc', 'topics'];

  const S = {
    batches: [],
    platforms: [],
    defaults: [],
    activeId: null,
    selected: new Set(),
    collapsed: new Set(),
    rowFilter: '',
    includeArchived: false,
    tab: 'batches',
    report: null,
    busy: false,
    loaded: false,
    platformDraft: new Set(),
    saveTimers: new Map(),
    baseTimer: null,
    titleTimer: null,
    autoCheckTimers: new Map(),
    detachedWin: null,      // 内嵌窗里指向 window.open 出来的独立窗
    hint: null,             // 拖出提示药丸
    channel: null,          // BroadcastChannel（两窗互相提醒刷新）
    peerWait: null,         // 等待 pong 的回调
    peerReloadTimer: null,
    closing: false,
    el: {},
  };

  /* ---------------- 小工具 ---------------- */

  const q = (sel, root = document) => root.querySelector(sel);
  const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

  function notify(msg, type) {
    if (typeof W.toast === 'function') W.toast(msg, type || '');
    else console.log('[batch] ' + msg);
  }

  function failMessage(error) {
    return (error && error.message) ? error.message : String(error || '请求失败');
  }

  function apiJson(path, opts) {
    const request = (typeof W.api === 'function')
      ? W.api(path, opts)
      : fetch(path, Object.assign({ headers: { 'content-type': 'application/json' } }, opts))
        .then((res) => res.json().then((json) => {
          if (!res.ok || json.ok === false) throw new Error(json.error || ('HTTP ' + res.status));
          return json;
        }));
    // 写成功就广播一声：内嵌小窗收起/独立窗口打开时，对面把清单刷一遍（详情见「独立窗口」一节）
    const method = String((opts && opts.method) || 'GET').toUpperCase();
    if (method === 'GET') return request;
    return Promise.resolve(request).then((json) => { broadcastChange(); return json; });
  }

  function apiUpload(path, form) {
    const request = (typeof W.apiForm === 'function')
      ? W.apiForm(path, form)
      : fetch(path, { method: 'POST', body: form })
        .then((res) => res.json().then((json) => {
          if (!res.ok || json.ok === false) throw new Error(json.error || ('HTTP ' + res.status));
          return json;
        }));
    return Promise.resolve(request).then((json) => { broadcastChange(); return json; });
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const diff = Date.now() - date.getTime();
    if (diff < 60e3) return '刚刚';
    if (diff < 3600e3) return Math.round(diff / 60e3) + ' 分钟前';
    if (diff < 86400e3) return Math.round(diff / 3600e3) + ' 小时前';
    return (date.getMonth() + 1) + '-' + date.getDate() + ' ' + String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (!n) return '—';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
    return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
  }

  function fmtDuration(sec) {
    const n = Number(sec) || 0;
    if (!n) return '—';
    const m = Math.floor(n / 60);
    const s = Math.round(n % 60);
    return m ? m + ':' + String(s).padStart(2, '0') : s + 's';
  }

  function platformInfo(id) {
    return S.platforms.find((p) => p.id === id) || null;
  }

  function activeBatch() {
    return S.batches.find((b) => b.id === S.activeId) || null;
  }

  function currentRow(platform) {
    const batch = activeBatch();
    return batch ? (batch.platforms || []).find((row) => row.platform === platform) || null : null;
  }

  function markSaving(text) {
    const el = S.el.saveState;
    if (!el) return;
    el.textContent = text;
    if (text === '已保存') {
      clearTimeout(markSaving.t);
      markSaving.t = setTimeout(() => { if (el.textContent === '已保存') el.textContent = ''; }, 1800);
    }
  }

  /* ---------------- 状态持久化 ---------------- */

  function readState() {
    try {
      const raw = JSON.parse(localStorage.getItem(STATE_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (_) {
      return {};
    }
  }

  function saveState() {
    try {
      const win = S.el.win;
      const prev = readState();
      const data = {
        // 独立窗口沿用内嵌小窗上次记下的 open：它自己不该替内嵌小窗决定开不开
        open: prev.open === true,
        tab: S.tab,
        activeId: S.activeId,
        includeArchived: S.includeArchived,
      };
      if (!DETACHED) {
        // 几何只由内嵌小窗维护：独立窗口写自己的位置尺寸会把内嵌小窗的摆放带跑
        const rect = win ? win.getBoundingClientRect() : null;
        data.open = !!(win && !win.classList.contains('hidden'));
        data.minimized = !!(win && win.classList.contains('minimized'));
        data.left = rect ? Math.round(rect.left) : undefined;
        data.top = rect ? Math.round(rect.top) : undefined;
        data.width = rect ? Math.round(rect.width) : undefined;
        data.height = rect ? Math.round(rect.height) : undefined;
      }
      localStorage.setItem(STATE_KEY, JSON.stringify(data));
    } catch (_) { /* localStorage 不可用不影响功能 */ }
  }

  function applyStoredGeometry() {
    const saved = readState();
    const win = S.el.win;
    if (!win) return;
    if (DETACHED) return;   // 独立窗口铺满整页，位置尺寸归操作系统管
    const vw = W.innerWidth;
    const vh = W.innerHeight;
    if (Number.isFinite(saved.width)) win.style.width = clamp(saved.width, 660, vw - 24) + 'px';
    if (Number.isFinite(saved.height)) win.style.height = clamp(saved.height, 430, vh - 24) + 'px';
    if (Number.isFinite(saved.left) || Number.isFinite(saved.top)) {
      const rect = win.getBoundingClientRect();
      const width = rect.width || 1020;
      const height = rect.height || 740;
      win.style.left = clamp(Number(saved.left) || 24, -width + 160, vw - 120) + 'px';
      win.style.top = clamp(Number(saved.top) || 72, 0, vh - 80) + 'px';
      win.style.right = 'auto';
      win.style.bottom = 'auto';
    } else {
      win.style.left = Math.max(16, Math.round((vw - 1020) / 2) + 70) + 'px';
      win.style.top = Math.max(64, Math.round((vh - 740) / 2) - 20) + 'px';
      win.style.right = 'auto';
      win.style.bottom = 'auto';
    }
    if (saved.minimized) win.classList.add('minimized');
    S.includeArchived = saved.includeArchived === true;
  }

  /* ---------------- 数据加载 ---------------- */

  async function loadList() {
    const params = S.includeArchived ? '?includeArchived=1' : '';
    const data = await apiJson('/api/batches' + params);
    S.batches = Array.isArray(data.batches) ? data.batches : [];
    S.platforms = Array.isArray(data.platforms) ? data.platforms : [];
    S.defaults = Array.isArray(data.defaults) ? data.defaults : [];
    if (!S.activeId || !S.batches.some((b) => b.id === S.activeId)) {
      S.activeId = S.batches.length ? S.batches[0].id : null;
    }
    S.loaded = true;
    renderList();
    renderActive();
    updateBadge();
  }

  async function reloadActive() {
    if (!S.activeId) return null;
    const data = await apiJson('/api/batches/' + encodeURIComponent(S.activeId));
    if (data.batch) {
      upsertBatch(data.batch);
      renderActive();
    }
    return data.batch || null;
  }

  function upsertBatch(batch) {
    if (!batch || !batch.id) return;
    const index = S.batches.findIndex((b) => b.id === batch.id);
    if (index >= 0) S.batches[index] = batch;
    else S.batches.push(batch);
    if (S.activeId === batch.id) S.activeId = batch.id;
  }

  function updateBadge() {
    const badge = S.el.launchBadge;
    if (!badge) return;
    const count = S.batches.filter((b) => !b.archived).length;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
  }

  /* ---------------- 窗口开合 / 拖动 / 缩放 ---------------- */

  function openWindow(focus) {
    const win = S.el.win;
    if (!win) return;
    win.classList.remove('hidden');
    applyStoredGeometry();
    if (!S.loaded) {
      loadList().catch((error) => notify('批次加载失败：' + failMessage(error), 'err'));
    }
    loadEngineState();
    setTab(S.tab || 'batches');
    saveState();
    if (focus) {
      setTimeout(() => {
        const title = S.el.batchTitle;
        if (title) title.focus();
      }, 60);
    }
  }

  function closeWindow() {
    if (DETACHED) { closeDetachedWindow(); return; }
    flushPendingSaves();
    S.el.win.classList.add('hidden');
    saveState();
  }

  /**
   * 顶部「批次台」按钮：先问清楚「是不是已经在独立窗口里开着」，再决定开不开内嵌小窗。
   * 刷新过页面之后 JS 手里的 popup 引用就没了，所以还靠 localStorage 标记 + 广播 ping 兜底，
   * 否则会开出第二份编辑器，两边同时改同一批次很容易互相覆盖。
   */
  function toggleWindow() {
    if (DETACHED) return;
    if (detachedAlive() || detachedFlag()) {
      pingPeer(500).then((alive) => {
        if (alive) {
          focusDetached();
          notify('批次台已经在独立窗口里打开，已切到那个窗口', '');
          return;
        }
        setDetachedFlag(false);
        S.detachedWin = null;
        openWindow(true);
      });
      return;
    }
    if (S.el.win.classList.contains('hidden')) openWindow(true);
    else closeWindow();
  }

  function toggleMinimize() {
    if (DETACHED) return;
    S.el.win.classList.toggle('minimized');
    saveState();
  }

  function initDrag() {
    const win = S.el.win;
    const head = S.el.head;
    if (DETACHED || !head) return;   // 独立窗口的挪动/缩放归操作系统标题栏
    let drag = null;
    head.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (event.target.closest('button, input, select, textarea, a, label')) return;
      const rect = win.getBoundingClientRect();
      drag = {
        id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top, outside: false,
        // 万一窗口被弹窗拦截没能脱出，还要靠这份快照把面板放回原处
        before: { left: win.style.left, top: win.style.top, width: win.style.width, height: win.style.height },
      };
      win.style.left = rect.left + 'px';
      win.style.top = rect.top + 'px';
      win.style.right = 'auto';
      win.style.bottom = 'auto';
      // 指针捕获能拿到就更好（拖出视口也不丢事件）；拿不到也继续，pointermove 照样在 head 上
      try { head.setPointerCapture(event.pointerId); } catch (_) { /* 合成事件没有真实指针 */ }
      event.preventDefault();
      showDetachHint(false);
    });
    head.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const rect = win.getBoundingClientRect();
      const left = clamp(event.clientX - drag.dx, -rect.width + 160, W.innerWidth - 120);
      const top = clamp(event.clientY - drag.dy, 0, W.innerHeight - 46);
      win.style.left = left + 'px';
      win.style.top = top + 'px';
      // 指针跑出浏览器视口 = 用户想把这块面板甩成独立窗口：先亮提示，松手就真的开一个
      drag.outside = pointerOutside(event);
      showDetachHint(drag.outside);
    });
    const stop = (event) => {
      if (!drag || (event && event.pointerId != null && event.pointerId !== drag.id)) return;
      // 松手那一刻指针在视口外也算数：有的浏览器只在 up 时才更新坐标
      const shouldDetach = drag.outside || (event && event.type === 'pointerup' && pointerOutside(event));
      const restore = drag.before;
      drag = null;
      try { head.releasePointerCapture(event.pointerId); } catch (_) { /* 已释放 */ }
      hideDetachHint();
      if (shouldDetach) { openDetached({ restore }); return; }
      saveState();
    };
    head.addEventListener('pointerup', stop);
    head.addEventListener('pointercancel', (event) => {
      // 取消（Esc/触摸被系统打断）不是「拖出」，只把提示收掉
      if (!drag) return;
      drag = null;
      try { head.releasePointerCapture(event.pointerId); } catch (_) { /* 已释放 */ }
      hideDetachHint();
    });
  }

  function initResize() {
    const win = S.el.win;
    const handle = S.el.resize;
    if (DETACHED || !handle) return;   // 独立窗口的大小归操作系统
    let resize = null;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const rect = win.getBoundingClientRect();
      resize = { x: event.clientX, y: event.clientY, w: rect.width, h: rect.height, left: rect.left, top: rect.top };
      try { handle.setPointerCapture(event.pointerId); } catch (_) { /* 合成事件没有真实指针 */ }
      event.preventDefault();
      event.stopPropagation();
    });
    handle.addEventListener('pointermove', (event) => {
      if (!resize) return;
      const maxW = W.innerWidth - Math.max(8, resize.left) - 8;
      const maxH = W.innerHeight - Math.max(8, resize.top) - 8;
      win.style.width = clamp(resize.w + (event.clientX - resize.x), 660, Math.max(660, maxW)) + 'px';
      win.style.height = clamp(resize.h + (event.clientY - resize.y), 430, Math.max(430, maxH)) + 'px';
    });
    const stop = (event) => {
      if (!resize) return;
      resize = null;
      try { handle.releasePointerCapture(event.pointerId); } catch (_) { /* 已释放 */ }
      saveState();
    };
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  }

  /* ---------------- 独立窗口 ---------------- */
  /**
   * 浏览器不允许网页把 DOM 直接拖出成系统窗口（能拖的只有标签页），所以这里做的是等价物：
   * 拖出 / 点按钮时用 window.open 开 /batch.html，那个页面用同一份标记 + 同一份 JS，
   * 看起来就是这块面板自己变成了独立窗口。
   *
   * 两个窗口读写的是同一套 HTTP 接口，数据不需要同步，只需要互相提醒：
   * BroadcastChannel 广播「我改过了」，对面如果正好没被看见就刷一遍清单。
   */
  const CHANNEL_NAME = 'ah-batch-window';
  const DETACHED_FLAG = 'ah.batchDetached.v1';
  const DETACHED_MAX_AGE = 12 * 3600e3;

  function isVisible() {
    return !!(S.el.win && !S.el.win.classList.contains('hidden'));
  }

  function pointerOutside(event) {
    if (!event) return false;
    const x = event.clientX;
    const y = event.clientY;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    return x < 0 || y < 0 || x > W.innerWidth || y > W.innerHeight;
  }

  function hintElement() {
    if (S.hint && S.hint.isConnected) return S.hint;
    if (!document.body) return null;
    const el = document.createElement('div');
    el.className = 'batch-detach-hint hidden';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
    S.hint = el;
    return el;
  }

  function showDetachHint(armed) {
    const el = hintElement();
    if (!el) return;
    el.textContent = armed ? '松手：变成独立窗口' : '把标题栏拖出浏览器窗口，松手就是独立窗口';
    el.classList.toggle('armed', !!armed);
    el.classList.remove('hidden');
  }

  function hideDetachHint() {
    if (S.hint) S.hint.classList.add('hidden');
  }

  /* ---- 跨窗口通道 ---- */

  function channel() {
    if (S.channel !== null) return S.channel || null;
    try {
      S.channel = typeof W.BroadcastChannel === 'function' ? new W.BroadcastChannel(CHANNEL_NAME) : false;
    } catch (_) {
      S.channel = false;
    }
    if (S.channel) S.channel.addEventListener('message', (event) => onPeerMessage(event.data));
    return S.channel || null;
  }

  function postToPeer(message) {
    const ch = channel();
    if (!ch) return;
    try { ch.postMessage(message); } catch (_) { /* 通道已关闭 */ }
  }

  function broadcastChange() {
    postToPeer({ type: 'changed', at: Date.now() });
  }

  function onPeerMessage(message) {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'ping': postToPeer({ type: 'pong' }); break;
      case 'pong': if (typeof S.peerWait === 'function') S.peerWait(message); break;
      case 'focus': if (DETACHED) { try { W.focus(); } catch (_) { /* 浏览器不给聚焦 */ } } break;
      case 'changed': schedulePeerReload(); break;
      case 'closed':
        if (!DETACHED) { S.detachedWin = null; setDetachedFlag(false); }
        break;
      case 'return':
        // 独立窗点了「收回操作台」：这边重新开内嵌小窗，那边会自己关掉
        if (!DETACHED) { S.detachedWin = null; setDetachedFlag(false); openWindow(true); }
        break;
      default: break;
    }
  }

  function schedulePeerReload() {
    // 用户正看着这个窗口时不抢刷新：输入框里正在打的字会被整块重渲染顶掉
    if (isVisible() || S.busy || S.closing) return;
    clearTimeout(S.peerReloadTimer);
    S.peerReloadTimer = setTimeout(() => {
      S.peerReloadTimer = null;
      if (isVisible() || S.busy) return;
      loadList().catch(() => { /* 对端刷新失败不打扰用户 */ });
    }, 400);
  }

  function pingPeer(timeoutMs) {
    return new Promise((resolve) => {
      const ch = channel();
      if (!ch) { resolve(false); return; }
      let timer = null;
      const done = (alive) => {
        clearTimeout(timer);
        if (S.peerWait === onPong) S.peerWait = null;
        resolve(alive);
      };
      function onPong() { done(true); }
      S.peerWait = onPong;
      timer = setTimeout(() => done(false), timeoutMs || 500);
      try { ch.postMessage({ type: 'ping' }); } catch (_) { done(false); }
    });
  }

  /* ---- 标记：刷新过页面之后靠它认出「独立窗口还开着」 ---- */

  function detachedFlag() {
    try {
      const raw = JSON.parse(localStorage.getItem(DETACHED_FLAG) || 'null');
      if (!raw || typeof raw !== 'object') return null;
      if (Date.now() - Number(raw.at || 0) > DETACHED_MAX_AGE) return null;
      return raw;
    } catch (_) {
      return null;
    }
  }

  function setDetachedFlag(alive) {
    try {
      if (alive) localStorage.setItem(DETACHED_FLAG, JSON.stringify({ at: Date.now() }));
      else localStorage.removeItem(DETACHED_FLAG);
    } catch (_) { /* 隐私模式忽略 */ }
  }

  /* ---- 开 / 收 ---- */

  function detachedAlive() {
    return !!(S.detachedWin && !S.detachedWin.closed);
  }

  function focusDetached() {
    if (detachedAlive()) {
      try { S.detachedWin.focus(); return; } catch (_) { /* 跨文档聚焦可能被拒，退回广播 */ }
    }
    postToPeer({ type: 'focus' });
  }

  function openDetached(opts) {
    if (DETACHED) return;
    if (detachedAlive()) { focusDetached(); return; }
    // 拖动脱出时标题栏已经跟着指针挪到视口边上了：opts.restore 是按下指针那一刻的位置，
    // 万一被弹窗拦截，就用它把面板放回原处，而不是把窗口留在视口外半截。
    const win = S.el.win;
    const restore = (opts && opts.restore) || null;
    flushPendingSaves();
    saveState();   // 让独立窗启动时沿用同一个 tab / activeId
    const screen = (W.screen && Number(W.screen.availWidth)) ? W.screen : { availWidth: 1440, availHeight: 900 };
    const width = clamp(Math.round(screen.availWidth * 0.62), 860, 1512);
    const height = clamp(Math.round(screen.availHeight * 0.84), 620, 1100);
    const left = Math.round(Math.max(0, (screen.availWidth - width) / 2));
    const top = Math.round(Math.max(0, (screen.availHeight - height) / 2));
    const features = 'popup=yes,width=' + width + ',height=' + height
      + ',left=' + left + ',top=' + top + ',resizable=yes,scrollbars=yes';
    // 必须在用户手势（点击 / 松手）里同步调用，否则会被弹窗拦截
    let popup = null;
    try { popup = W.open('/batch.html', 'AccountHub-batch', features); } catch (_) { popup = null; }
    if (!popup) {
      if (restore && win) {
        win.style.left = restore.left;
        win.style.top = restore.top;
        win.style.width = restore.width;
        win.style.height = restore.height;
        saveState();
      }
      notify('独立窗口被浏览器拦截了：请允许本页弹出窗口，或直接在地址栏打开 /batch.html', 'warn');
      return;
    }
    S.detachedWin = popup;
    setDetachedFlag(true);
    closeWindow();   // 内嵌小窗收起：同一批次没必要开两个编辑器
    notify('批次台已移到独立窗口；要收回来点那个窗口头部的 ↩', 'ok');
  }

  function returnToInline() {
    if (!DETACHED) { openDetached(); return; }
    postToPeer({ type: 'return' });
    closeDetachedWindow();
  }

  /**
   * 关独立窗：先把还在防抖里的自动保存落地再关，否则最后几个字会丢
   * （window.close 之后在飞的 fetch 会被直接中止）。
   */
  async function closeDetachedWindow() {
    if (!DETACHED) return;
    if (S.closing) return;
    S.closing = true;
    setBusy('正在保存…');
    try {
      await Promise.all(flushPendingSaves());
      await new Promise((resolve) => setTimeout(resolve, 140));
    } catch (_) { /* 关窗优先 */ }
    setBusy('');
    setDetachedFlag(false);
    postToPeer({ type: 'closed' });
    try { W.close(); } catch (_) { /* 非脚本打开的窗口关不掉，让用户自己关 */ }
    setTimeout(() => { S.closing = false; }, 400);
  }

  function setupDetachedPage() {
    document.title = '发布批次台';
    setDetachedFlag(true);
    channel();
    setTab(S.tab || 'batches');
    if (S.el.close) S.el.close.title = '关闭独立窗口（内容已自动保存）';
    W.addEventListener('pagehide', () => {
      flushPendingSaves();
      setDetachedFlag(false);
      postToPeer({ type: 'closed' });
    });
  }

  /* ---------------- 批次清单 ---------------- */

  function renderList() {
    const box = S.el.list;
    if (!box) return;
    if (!S.batches.length) {
      box.innerHTML = '<div class="batch-empty-mini">还没有批次<br>把视频拖进窗口就会自动建一条</div>';
      return;
    }
    box.innerHTML = S.batches.map((batch) => {
      const rows = batch.platforms || [];
      const done = rows.filter((row) => row.status === 'uploaded').length;
      const total = rows.length || 1;
      const percent = Math.round(done / total * 100);
      const hasVideo = !!batch.video;
      const hasCover = !!batch.cover;
      return '<div class="batch-item' + (batch.id === S.activeId ? ' active' : '') + '" data-id="' + esc(batch.id) + '" title="' + esc(batch.title) + '">'
        + '<button class="batch-item-del" data-act="delete" title="删除批次">×</button>'
        + '<div class="batch-item-title">' + esc(batch.title || '未命名批次') + '</div>'
        + '<div class="batch-item-meta">'
        + '<span>' + (hasVideo ? '▶' : '▢') + '</span>'
        + '<span>' + (hasCover ? '▣' : '▢') + '</span>'
        + '<span>' + done + '/' + rows.length + ' 已上传</span>'
        + (batch.archived ? '<span>已归档</span>' : '')
        + '</div>'
        + '<div class="batch-item-bar"><i style="width:' + percent + '%"></i></div>'
        + '</div>';
    }).join('');
  }

  function updateBrandSub(batch) {
    // 独立窗口的任务栏/标签标题顺手带上批次名，多开时才分得清哪个是哪个
    if (DETACHED) document.title = ((batch && batch.title) ? batch.title + ' · ' : '') + '发布批次台';
    if (S.busy || !S.el.brandSub) return;
    if (!batch) {
      S.el.brandSub.textContent = '拖入视频，逐平台核对文案与封面';
      return;
    }
    const rows = batch.platforms || [];
    const done = rows.filter((row) => row.status === 'uploaded').length;
    S.el.brandSub.textContent = (batch.title || '未命名批次') + ' · 已传 ' + done + '/' + rows.length;
  }

  function renderActive() {
    const batch = activeBatch();
    const detail = S.el.detail;
    const empty = S.el.empty;
    const checkPanel = S.el.checkPanel;
    if (S.tab === 'check') renderEngineState();
    if (S.el.platformModal) S.el.platformModal.classList.add('hidden');
    if (!batch) {
      if (detail) detail.classList.add('hidden');
      if (S.tab === 'check') {
        if (empty) empty.classList.add('hidden');
        if (checkPanel) checkPanel.classList.remove('hidden');
      } else {
        if (empty) empty.classList.remove('hidden');
        if (checkPanel) checkPanel.classList.add('hidden');
      }
      updateBrandSub(null);
      return;
    }
    if (S.tab === 'check') {
      if (detail) detail.classList.add('hidden');
      if (empty) empty.classList.add('hidden');
      if (checkPanel) checkPanel.classList.remove('hidden');
    } else {
      if (checkPanel) checkPanel.classList.add('hidden');
      if (empty) empty.classList.add('hidden');
      if (detail) detail.classList.remove('hidden');
      renderDetail(batch);
    }
    updateBrandSub(batch);
  }

  function renderDetail(batch) {
    if (S.el.title && S.el.title.value !== (batch.title || '')) S.el.title.value = batch.title || '';
    if (S.el.baseTitle && document.activeElement !== S.el.baseTitle) S.el.baseTitle.value = (batch.baseCopy && batch.baseCopy.title) || '';
    if (S.el.baseDesc && document.activeElement !== S.el.baseDesc) S.el.baseDesc.value = (batch.baseCopy && batch.baseCopy.desc) || '';
    if (S.el.baseTopics && document.activeElement !== S.el.baseTopics) S.el.baseTopics.value = (batch.baseCopy && batch.baseCopy.topics) || '';
    updateBaseCounters();

    renderMedia(batch);
    renderCover(batch);
    renderRows(batch);
  }

  function renderMedia(batch) {
    const video = S.el.video;
    const wrap = S.el.videoWrap;
    if (!video || !wrap) return;
    const hasVideo = !!batch.video;
    wrap.classList.toggle('no-video', !hasVideo);
    if (hasVideo) {
      const stamp = encodeURIComponent(batch.updatedAt || batch.video.uploadedAt || '');
      const src = '/api/batches/' + batch.id + '/video?v=' + stamp;
      if (video.dataset.src !== src) {
        video.dataset.src = src;
        video.src = src;
      }
      video.poster = batch.poster ? '/api/batches/' + batch.id + '/poster?v=' + stamp : '';
    } else {
      video.removeAttribute('src');
      video.removeAttribute('poster');
      delete video.dataset.src;
      try { video.load(); } catch (_) { /* 空视频元素 load 可能抛，忽略 */ }
    }

    const parts = [];
    if (batch.video) {
      parts.push('视频 <b>' + (batch.video.width && batch.video.height ? batch.video.width + '×' + batch.video.height : '分辨率未知') + '</b>');
      parts.push('<b>' + fmtDuration(batch.video.durationSec) + '</b>');
      parts.push(fmtSize(batch.video.size));
      if (batch.video.format) parts.push(batch.video.format.toUpperCase());
    } else {
      parts.push('还没有视频');
    }
    if (batch.cover) {
      parts.push('封面 <b>' + (batch.cover.width && batch.cover.height ? batch.cover.width + '×' + batch.cover.height : '未知') + '</b>');
    }
    if (batch.poster) parts.push('海报 <b>' + (batch.poster.width ? batch.poster.width + '×' + batch.poster.height : '已生成') + '</b>');
    S.el.assetLine.innerHTML = parts.join(' · ');
  }

  function renderCover(batch) {
    const img = S.el.coverImg;
    const empty = S.el.coverEmpty;
    const meta = S.el.coverMeta;
    if (!img || !empty) return;
    if (batch.cover) {
      const nextSrc = '/api/batches/' + batch.id + '/cover?v=' + encodeURIComponent(batch.updatedAt || '');
      // 重复 render 时不要重设同一个 src：否则切 tab / 改状态会让封面重新加载，出现一闪的空白
      if (img.getAttribute('src') !== nextSrc) img.src = nextSrc;
      img.classList.remove('hidden');
      empty.classList.add('hidden');
      if (meta) {
        meta.textContent = (batch.cover.width ? batch.cover.width + '×' + batch.cover.height : '封面已上传') + ' · ' + fmtSize(batch.cover.size)
          + ' · 按平台自动裁切';
      }
    } else {
      img.removeAttribute('src');
      img.classList.add('hidden');
      empty.classList.remove('hidden');
      if (meta) meta.textContent = '还没有封面：拖入图片，或点「换封面」';
    }
  }

  /* ---------------- 逐平台行 ---------------- */

  function ratioLabel(row) {
    const slot = row.coverSlots && (row.coverSlots.portrait || row.coverSlots.landscape);
    return (slot && slot.ratio) || row.coverRatio || '';
  }

  function rowCounts(row) {
    const title = row.copy ? row.copy.title || '' : '';
    const desc = row.copy ? row.copy.desc || '' : '';
    return {
      title: title.length,
      desc: desc.length,
      titleMax: row.titleMax || null,
      descMax: row.descMax || null,
    };
  }

  function countHtml(value, max, className) {
    const over = max && value > max;
    return '<span class="batch-charcount ' + (over ? 'over' : '') + (className ? ' ' + className : '') + '">'
      + value + (max ? '/' + max : '') + '</span>';
  }

  function checkBadgeHtml(row) {
    const last = row.lastCheck;
    if (!last) return '<span class="batch-check-badge muted">未校验</span>';
    const level = last.status === 'error' ? 'err' : last.status === 'warn' ? 'warn' : last.status === 'ok' ? 'ok' : 'muted';
    const text = !last.issues || !last.issues.length ? '校验正常'
      : (last.issues.length + ' 个问题');
    const title = (last.issues || []).map((code) => ISSUE_LABEL[code] || code).join('；');
    return '<span class="batch-check-badge ' + level + '" title="' + esc(title) + '">' + esc(text) + ' · ' + esc(fmtTime(last.at)) + '</span>';
  }

  function renderRows(batch) {
    const box = S.el.platforms;
    if (!box) return;
    const filter = S.rowFilter;
    const rows = (batch.platforms || []).filter((row) => !filter || row.status === filter);
    if (!rows.length) {
      box.innerHTML = '<div class="batch-empty-mini">没有符合筛选条件的平台</div>';
      updateSelectedCount();
      return;
    }
    box.innerHTML = rows.map((row) => {
      const info = platformInfo(row.platform);
      const name = row.name || (info && info.name) || row.platform;
      const counts = rowCounts(row);
      const ratio = ratioLabel(row);
      const collapsed = S.collapsed.has(row.platform);
      const selected = S.selected.has(row.platform);
      const titleOver = counts.titleMax && counts.title > counts.titleMax;
      const descOver = counts.descMax && counts.desc > counts.descMax;
      const limitText = [counts.titleMax ? '标题≤' + counts.titleMax : '', counts.descMax ? '正文≤' + counts.descMax : ''].filter(Boolean).join(' · ');
      const status = STATUS_LABEL[row.status] ? row.status : 'todo';
      return '<div class="batch-row status-' + status + (selected ? ' selected' : '') + (collapsed ? ' collapsed' : '') + '" data-platform="' + esc(row.platform) + '">'
        + '<div class="batch-row-head" data-act="toggle-row">'
        + '<input type="checkbox" class="batch-check" data-act="select-row"' + (selected ? ' checked' : '') + ' title="选中这个平台">'
        + '<span class="batch-row-name">' + esc(name) + '</span>'
        + (ratio ? '<span class="batch-row-tag ratio">' + esc(ratio) + '</span>' : '')
        + (limitText ? '<span class="batch-row-tag limit">' + esc(limitText) + '</span>' : '')
        + checkBadgeHtml(row)
        + '<span class="spacer"></span>'
        + '<select class="batch-row-status" data-field="status" title="这一行的上传状态">'
        + Object.keys(STATUS_LABEL).map((key) => '<option value="' + key + '"' + (key === status ? ' selected' : '') + '>' + STATUS_LABEL[key] + '</option>').join('')
        + '</select>'
        + '<button class="icon-btn" data-act="copy-row" title="复制这个平台的文案">⧉</button>'
        + '<span class="batch-row-chevron">▾</span>'
        + '</div>'
        + '<div class="batch-row-body">'
        + '<div class="batch-row-line' + (titleOver ? ' over' : '') + '">'
        + '<label>标题</label>'
        + '<input data-field="title" value="' + esc(row.copy ? row.copy.title : '') + '" placeholder="平台标题">'
        + countHtml(counts.title, counts.titleMax)
        + '</div>'
        + '<div class="batch-desc-line' + (descOver ? ' over' : '') + '">'
        + '<label>正文</label>'
        + '<textarea data-field="desc" rows="2" placeholder="平台正文 / 描述">' + esc(row.copy ? row.copy.desc : '') + '</textarea>'
        + countHtml(counts.desc, counts.descMax)
        + '</div>'
        + '<div class="batch-row-line">'
        + '<label>话题</label>'
        + '<input data-field="topics" value="' + esc(row.copy ? row.copy.topics : '') + '" placeholder="#话题1 #话题2">'
        + '<span></span>'
        + '</div>'
        + '<div class="batch-url-line">'
        + '<input data-field="publishedUrl" value="' + esc(row.publishedUrl || '') + '" placeholder="发布后的作品链接（粘贴后自动校验）">'
        + '<button class="btn btn-ghost btn-sm" data-act="check-row" type="button">校验</button>'
        + '<button class="btn btn-ghost btn-sm" data-act="open-url" type="button">打开</button>'
        + '</div>'
        + '<div class="batch-row-foot">'
        + (titleOver || descOver ? '<span class="batch-row-warn">超出平台字数上限，发布前要删短</span>' : '')
        + '<span class="spacer"></span>'
        + '<button class="btn btn-ghost btn-sm" data-act="mark-uploaded" type="button">这一行已上传</button>'
        + '</div>'
        + '</div>'
        + '</div>';
    }).join('');
    updateSelectedCount();
    updateBrandSub(batch);
  }

  function updateSelectedCount() {
    const el = S.el.selectedCount;
    if (el) el.textContent = S.selected.size ? '已选 ' + S.selected.size + ' 个平台' : '未选平台';
  }

  function updateBaseCounters() {
    const batch = activeBatch();
    if (!batch) return;
    const base = batch.baseCopy || {};
    const titleMax = 200;
    if (S.el.baseTitleCount) {
      S.el.baseTitleCount.textContent = (base.title || '').length + ' 字';
    }
    if (S.el.baseDescCount) {
      S.el.baseDescCount.textContent = (base.desc || '').length + ' 字';
    }
  }

  /* ---------------- 平台选择 ---------------- */

  function openPlatformPicker() {
    const batch = activeBatch();
    if (!batch) { notify('先选一个批次', 'err'); return; }
    S.platformDraft = new Set((batch.platforms || []).map((row) => row.platform));
    renderPlatformPicker();
    S.el.platformModal.classList.remove('hidden');
  }

  function renderPlatformPicker() {
    const box = S.el.platformList;
    if (!box) return;
    box.innerHTML = S.platforms.map((platform) => {
      const checked = S.platformDraft.has(platform.id);
      return '<label class="batch-platform-option' + (checked ? ' checked' : '') + '" data-platform="' + esc(platform.id) + '">'
        + '<input type="checkbox"' + (checked ? ' checked' : '') + '>'
        + '<span class="name">' + esc(platform.name) + '</span>'
        + '<span class="tag">' + esc(platform.coverRatio || '') + (platform.proprietary ? ' · 专有' : '') + '</span>'
        + '</label>';
    }).join('');
  }

  function togglePlatformDraft(platform, checked) {
    if (checked) S.platformDraft.add(platform);
    else S.platformDraft.delete(platform);
    const option = q('.batch-platform-option[data-platform="' + CSS.escape(platform) + '"]', S.el.platformList);
    if (option) option.classList.toggle('checked', checked);
  }

  async function applyPlatformPicker() {
    const batch = activeBatch();
    if (!batch) return;
    if (!S.platformDraft.size) { notify('至少保留一个平台', 'err'); return; }
    const removed = (batch.platforms || []).filter((row) => !S.platformDraft.has(row.platform)
      && ((row.publishedUrl || '').trim() || (row.copy && (row.copy.title || row.copy.desc || row.copy.topics))));
    if (removed.length && !W.confirm('有 ' + removed.length + ' 个平台的文案/链接会被一起删掉，继续？')) return;
    try {
      const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id), {
        method: 'PATCH',
        body: JSON.stringify({ platformIds: Array.from(S.platformDraft) }),
      });
      if (data.batch) {
        upsertBatch(data.batch);
        for (const platform of Array.from(S.selected)) {
          if (!S.platformDraft.has(platform)) S.selected.delete(platform);
        }
        renderList();
        renderActive();
        S.el.platformModal.classList.add('hidden');
        notify('平台清单已更新：' + S.platformDraft.size + ' 个', 'ok');
      }
    } catch (error) {
      notify('更新平台失败：' + failMessage(error), 'err');
    }
  }

  /* ---------------- 保存 ---------------- */

  function queuePlatformSave(platform, delay) {
    clearTimeout(S.saveTimers.get(platform));
    markSaving('保存中…');
    S.saveTimers.set(platform, setTimeout(() => {
      S.saveTimers.delete(platform);
      savePlatform(platform).catch((error) => notify('保存失败：' + failMessage(error), 'err'));
    }, delay == null ? 550 : delay));
  }

  async function savePlatform(platform) {
    const batch = activeBatch();
    const row = currentRow(platform);
    if (!batch || !row) return;
    const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id) + '/platforms/' + encodeURIComponent(platform), {
      method: 'PATCH',
      body: JSON.stringify({
        copy: row.copy,
        status: row.status,
        publishedUrl: row.publishedUrl,
      }),
    });
    if (data.batch) {
      upsertBatch(data.batch);
      renderList();
      markSaving('已保存');
    }
  }

  /**
   * 把还在防抖里的保存立刻发出去。
   * 返回所有在飞的 promise：关独立窗口之前要 await 它们，否则 fetch 会被一起中止。
   */
  function flushPendingSaves() {
    const pending = [];
    for (const [platform, timer] of S.saveTimers.entries()) {
      clearTimeout(timer);
      S.saveTimers.delete(platform);
      pending.push(savePlatform(platform).catch(() => {}));
    }
    if (S.baseTimer) {
      clearTimeout(S.baseTimer);
      S.baseTimer = null;
      pending.push(saveBaseNow().catch(() => {}));
    }
    if (S.titleTimer) {
      clearTimeout(S.titleTimer);
      S.titleTimer = null;
      pending.push(saveTitleNow().catch(() => {}));
    }
    return pending;
  }

  function saveBaseSoon() {
    markSaving('保存中…');
    clearTimeout(S.baseTimer);
    S.baseTimer = setTimeout(() => { S.baseTimer = null; saveBaseNow(); }, 650);
  }

  async function saveBaseNow() {
    const batch = activeBatch();
    if (!batch) return;
    try {
      const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id), {
        method: 'PATCH',
        body: JSON.stringify({ baseCopy: batch.baseCopy || {} }),
      });
      if (data.batch) { upsertBatch(data.batch); markSaving('已保存'); }
    } catch (error) {
      notify('基准文案保存失败：' + failMessage(error), 'err');
    }
  }

  function saveTitleSoon() {
    markSaving('保存中…');
    clearTimeout(S.titleTimer);
    S.titleTimer = setTimeout(() => { S.titleTimer = null; saveTitleNow(); }, 500);
  }

  async function saveTitleNow() {
    const batch = activeBatch();
    if (!batch || !S.el.title) return;
    const title = S.el.title.value.trim();
    if (title === (batch.title || '')) { markSaving('已保存'); return; }
    try {
      const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id), {
        method: 'PATCH',
        body: JSON.stringify({ title }),
      });
      if (data.batch) {
        upsertBatch(data.batch);
        renderList();
        markSaving('已保存');
      }
    } catch (error) {
      notify('批次名保存失败：' + failMessage(error), 'err');
    }
  }

  /* ---------------- 素材上传 ---------------- */

  function setBusy(text) {
    S.busy = !!text;
    if (S.el.brandSub) S.el.brandSub.textContent = text || '';
    S.el.win.classList.toggle('is-busy', !!text);
  }

  async function uploadVideoFile(file, batchId) {
    const form = new FormData();
    form.append('video', file, file.name || 'video.mp4');
    const data = await apiUpload('/api/batches/' + encodeURIComponent(batchId) + '/assets', form);
    if (data.batch) upsertBatch(data.batch);
    return data;
  }

  async function uploadCoverFile(file) {
    const batch = activeBatch();
    if (!batch) { notify('先选一个批次，再拖封面', 'err'); return; }
    const form = new FormData();
    form.append('cover', file, file.name || 'cover.jpg');
    const data = await apiUpload('/api/batches/' + encodeURIComponent(batch.id) + '/assets', form);
    if (data.batch) {
      upsertBatch(data.batch);
      renderActive();
      renderList();
      notify('封面已更新', 'ok');
    }
  }

  async function createBatchFromVideo(file) {
    const fallbackTitle = String(file.name || '未命名视频').replace(/\.[^.]+$/, '');
    const created = await apiJson('/api/batches', {
      method: 'POST',
      body: JSON.stringify({ title: fallbackTitle, baseCopy: { title: '', desc: '', topics: '' } }),
    });
    const batch = created.batch;
    upsertBatch(batch);
    S.activeId = batch.id;
    S.selected.clear();
    S.collapsed.clear();
    renderList();
    renderActive();
    const uploaded = await uploadVideoFile(file, batch.id);
    renderActive();
    renderList();
    if (uploaded.posterGenerated) notify('视频已加入，海报已自动生成', 'ok');
    else notify('视频已加入' + (uploaded.posterReason ? '（海报生成失败：' + uploaded.posterReason + '）' : ''), uploaded.posterReason ? 'err' : 'ok');
    return uploaded.batch;
  }

  async function handleFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const videos = list.filter((file) => /^video\//.test(file.type) || /\.(mp4|m4v|mov|webm|mkv|avi|flv|wmv|ts|mts|m2ts)$/i.test(file.name));
    const images = list.filter((file) => /^image\//.test(file.type) || /\.(jpe?g|png|webp|bmp|gif|avif)$/i.test(file.name));
    if (videos.length) {
      setBusy('正在上传视频 ' + videos.length + ' 个…');
      let last = null;
      for (let i = 0; i < videos.length; i += 1) {
        if (S.el.brandSub) S.el.brandSub.textContent = '正在上传视频 ' + (i + 1) + '/' + videos.length + '：' + videos[i].name;
        try {
          last = await createBatchFromVideo(videos[i]);
        } catch (error) {
          notify('上传失败（' + videos[i].name + '）：' + failMessage(error), 'err');
        }
      }
      setBusy('');
      if (last) {
        S.activeId = last.id;
        renderList();
        renderActive();
        saveState();
      }
    }
    if (images.length) {
      if (!activeBatch()) {
        notify('先选一个批次，再拖封面图片', 'err');
      } else {
        try {
          await uploadCoverFile(images[0]);
        } catch (error) {
          notify('封面上传失败：' + failMessage(error), 'err');
        }
      }
    }
  }

  function chooseFile(accept) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.style.display = 'none';
      document.body.appendChild(input);
      input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        input.remove();
        resolve(file || null);
      }, { once: true });
      input.click();
    });
  }

  /* ---------------- 批次操作 ---------------- */

  async function createEmptyBatch() {
    const title = (S.el.newTitle && S.el.newTitle.value.trim()) || '';
    try {
      const data = await apiJson('/api/batches', {
        method: 'POST',
        body: JSON.stringify({ title, baseCopy: { title: '', desc: '', topics: '' } }),
      });
      upsertBatch(data.batch);
      S.activeId = data.batch.id;
      S.selected.clear();
      S.collapsed.clear();
      if (S.el.newTitle) S.el.newTitle.value = '';
      renderList();
      renderActive();
      saveState();
      notify('已新建批次', 'ok');
    } catch (error) {
      notify('新建失败：' + failMessage(error), 'err');
    }
  }

  async function deleteBatch(id) {
    const batch = S.batches.find((b) => b.id === id);
    if (!batch) return;
    if (!W.confirm('删除批次「' + batch.title + '」？视频和封面文件会一起删除，不能恢复。')) return;
    try {
      await apiJson('/api/batches/' + encodeURIComponent(id), { method: 'DELETE' });
      S.batches = S.batches.filter((b) => b.id !== id);
      if (S.activeId === id) S.activeId = S.batches.length ? S.batches[0].id : null;
      S.selected.clear();
      renderList();
      renderActive();
      updateBadge();
      saveState();
      notify('批次已删除');
    } catch (error) {
      notify('删除失败：' + failMessage(error), 'err');
    }
  }

  function toggleSelect(platform, checked) {
    if (checked) S.selected.add(platform);
    else S.selected.delete(platform);
    const row = q('.batch-row[data-platform="' + CSS.escape(platform) + '"]', S.el.platforms);
    if (row) row.classList.toggle('selected', checked);
    updateSelectedCount();
  }

  async function patchPlatforms(mutator) {
    const batch = activeBatch();
    if (!batch) return;
    const rows = (batch.platforms || []).map((row) => (mutator(row) || row));
    try {
      const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id), {
        method: 'PATCH',
        body: JSON.stringify({ platforms: rows }),
      });
      if (data.batch) {
        upsertBatch(data.batch);
        renderList();
        renderActive();
      }
    } catch (error) {
      notify('保存失败：' + failMessage(error), 'err');
    }
  }

  function selectedRows() {
    const batch = activeBatch();
    if (!batch) return [];
    return (batch.platforms || []).filter((row) => S.selected.has(row.platform));
  }

  function composeCopy(row) {
    const copy = row.copy || {};
    const parts = [];
    if (copy.title) parts.push(copy.title);
    if (copy.desc) parts.push(copy.desc);
    if (copy.topics) parts.push(copy.topics);
    return parts.join('\n').trim();
  }

  async function copyText(text, okMessage) {
    if (!text) { notify('没有可复制的内容', 'err'); return; }
    try {
      await navigator.clipboard.writeText(text);
      notify(okMessage || '已复制', 'ok');
    } catch (_) {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { document.execCommand('copy'); notify(okMessage || '已复制', 'ok'); }
      catch (error) { notify('复制失败：浏览器不允许访问剪贴板', 'err'); }
      area.remove();
    }
  }

  function copyRow(platform) {
    const row = currentRow(platform);
    if (!row) return;
    copyText(composeCopy(row), '已复制「' + (row.name || platform) + '」文案');
  }

  function copySelected() {
    const rows = selectedRows();
    if (!rows.length) { notify('先勾选要复制的平台', 'err'); return; }
    const text = rows.map((row) => {
      const copy = row.copy || {};
      return '【' + (row.name || row.platform) + '】\n标题：' + (copy.title || '') + '\n正文：' + (copy.desc || '') + (copy.topics ? '\n话题：' + copy.topics : '');
    }).join('\n\n');
    copyText(text, '已复制 ' + rows.length + ' 个平台的文案');
  }

  async function applyBaseToSelected() {
    const batch = activeBatch();
    if (!batch) return;
    const selected = selectedRows();
    if (!selected.length) { notify('先勾选要填入的平台', 'err'); return; }
    const base = batch.baseCopy || { title: '', desc: '', topics: '' };
    await patchPlatforms((row) => (S.selected.has(row.platform)
      ? Object.assign({}, row, { copy: { title: base.title || '', desc: base.desc || '', topics: base.topics || '' } })
      : row));
    notify('基准文案已填入 ' + selected.length + ' 个平台', 'ok');
  }

  async function markSelected(status) {
    if (!S.selected.size) { notify('先勾选平台', 'err'); return; }
    await patchPlatforms((row) => (S.selected.has(row.platform) ? Object.assign({}, row, { status }) : row));
    notify('已标记 ' + S.selected.size + ' 个平台为「' + STATUS_LABEL[status] + '」', 'ok');
  }

  function openPublishPages() {
    const rows = selectedRows();
    const targets = (rows.length ? rows : (activeBatch() ? activeBatch().platforms : []))
      .map((row) => platformInfo(row.platform))
      .filter((info) => info && info.publishUrl);
    if (!targets.length) { notify('选中的平台没有配置发布页地址', 'err'); return; }
    targets.forEach((info) => W.open(info.publishUrl, '_blank', 'noopener'));
    notify('已打开 ' + targets.length + ' 个平台的发布页');
  }

  async function regeneratePoster() {
    const batch = activeBatch();
    if (!batch || !batch.video) { notify('这个批次还没有视频', 'err'); return; }
    const video = S.el.video;
    const atSec = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
    try {
      const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id) + '/poster', {
        method: 'POST',
        body: JSON.stringify({ atSec }),
      });
      if (data.batch) {
        upsertBatch(data.batch);
        renderActive();
        renderList();
        notify('已用第 ' + atSec.toFixed(1) + ' 秒的画面生成海报', 'ok');
      }
    } catch (error) {
      notify('海报生成失败：' + failMessage(error), 'err');
    }
  }

  async function clearCover() {
    const batch = activeBatch();
    if (!batch || !batch.cover) { notify('当前批次没有封面', 'err'); return; }
    if (!W.confirm('清除这一批的封面？')) return;
    try {
      const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id) + '/assets/cover', { method: 'DELETE' });
      if (data.batch) {
        upsertBatch(data.batch);
        renderActive();
        renderList();
        notify('封面已清除');
      }
    } catch (error) {
      notify('清除失败：' + failMessage(error), 'err');
    }
  }

  /* ---------------- 采集引擎 / 上传核对 ---------------- */

  function renderEngineState() {
    const el = S.el.checkEngine;
    if (!el) return;
    const info = S.engine;
    if (!info) { el.textContent = '采集/核验引擎：读取中…'; return; }
    const mc = info.mediaCrawler || {};
    const isMc = info.engine === 'mediacrawler';
    const label = isMc ? 'MediaCrawler' : '原生适配器';
    const state = isMc
      ? (mc.available ? '<b>可用</b> · 链接校验与「核对已上传」会走 MediaCrawler' : '<span class="mc-warn">未就绪（' + esc((mc.missing || []).join('、') || '组件缺失') + '）</span>')
      : '链接校验抓取公开页；「核对已上传」仍可手动使用 MediaCrawler';
    el.innerHTML = '采集/核验引擎：<b>' + esc(label) + '</b> · ' + state
      + '<br><span class="muted-sm">可在「内容与流量」工具栏的「采集引擎」里切换；MediaCrawler 只对抖音/小红书/快手/B站/微博生效，其余平台自动回退原生抓取。</span>';
  }

  async function loadEngineState() {
    try {
      S.engine = await apiJson('/api/collect-engine');
    } catch (error) {
      S.engine = null;
    }
    renderEngineState();
  }

  const UPLOAD_STATUS_LABEL = {
    uploaded: '已上传',
    'not-found': '未找到',
    'need-login': '需重新登录',
    failed: '核对失败',
    unsupported: '平台不支持',
    'no-account': '没有账号',
  };

  function renderUploadReport(report) {
    const el = S.el.uploadResults;
    if (!el) return;
    const rows = report && Array.isArray(report.results) ? report.results : [];
    if (!rows.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    const summary = report.summary || {};
    el.classList.remove('hidden');
    el.innerHTML = '<div class="batch-upload-results-head">'
      + '<strong>上传核对（MediaCrawler）</strong>'
      + '<span class="muted-sm">已上传 ' + (summary.uploaded || 0) + ' · 未找到 ' + (summary.notFound || 0)
      + ' · 跳过 ' + (summary.skipped || 0) + ' · 失败 ' + (summary.failed || 0) + '</span></div>'
      + rows.map((row) => {
        const status = row.status || 'failed';
        const item = row.item || {};
        const extra = row.status === 'uploaded'
          ? '相似度 ' + (row.similarity == null ? '-' : row.similarity) + (item.title ? ' · ' + esc(item.title) : '')
          : (row.reason || (item.title ? '最近作品：' + esc(item.title) : ''));
        return '<div class="batch-upload-result">'
          + '<span class="batch-upload-result-status ' + esc(status) + '">' + esc(UPLOAD_STATUS_LABEL[status] || status) + '</span>'
          + '<span class="batch-upload-result-title">' + esc(row.platformName || row.platform) + (row.accountName ? ' · ' + esc(row.accountName) : '') + '</span>'
          + '<span class="batch-upload-result-meta">' + extra + '</span>'
          + '</div>';
      }).join('');
  }

  async function verifyUploads() {
    const batch = activeBatch();
    if (!batch) { notify('先选一个批次', 'err'); return; }
    if (!S.engine || !S.engine.mediaCrawler || !S.engine.mediaCrawler.available) {
      notify('MediaCrawler 未就绪：请先在「内容与流量」里确认组件安装', 'warn');
      return;
    }
    const targets = S.selected.size
      ? (batch.platforms || []).filter((row) => S.selected.has(row.platform))
      : (batch.platforms || []);
    if (!targets.length) { notify('当前批次没有平台行', 'err'); return; }
    if (!W.confirm('用 MediaCrawler 读取账号最近作品，核对这 ' + targets.length + ' 个平台是否已上传？\n（每个账号会打开一次浏览器，可能需要几十秒）')) return;
    if (S.el.verifyUploads) S.el.verifyUploads.disabled = true;
    notify('正在读取账号最近作品，请稍候…');
    try {
      const data = await apiJson('/api/batches/' + encodeURIComponent(batch.id) + '/verify-uploads', {
        method: 'POST',
        body: JSON.stringify({ platforms: targets.map((row) => row.platform), limit: 20 }),
      });
      renderUploadReport(data);
      const s = data.summary || {};
      notify('核对完成：已上传 ' + (s.uploaded || 0) + '，未找到 ' + (s.notFound || 0), s.notFound ? 'warn' : 'ok');
    } catch (error) {
      notify('核对失败：' + failMessage(error), 'err');
    } finally {
      if (S.el.verifyUploads) S.el.verifyUploads.disabled = false;
    }
  }

  /* ---------------- 链接校验 ---------------- */

  function setTab(tab) {
    S.tab = tab === 'check' ? 'check' : 'batches';
    qa('.batch-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.batchTab === S.tab));
    renderActive();
    if (S.tab === 'check') {
      if (S.el.checkText && !S.el.checkText.value.trim()) fillCheckFromBatch(false);
      saveState();
    }
  }

  function fillCheckFromBatch(run) {
    const batch = activeBatch();
    if (!batch) { notify('先选一个批次', 'err'); return; }
    const rows = (batch.platforms || []).filter((row) => row.publishedUrl);
    if (!rows.length) { notify('这个批次还没有填过发布链接', 'err'); return; }
    const text = rows.map((row) => (row.name || row.platform) + ' ' + row.publishedUrl).join('\n');
    if (S.el.checkText) S.el.checkText.value = text;
    if (run) runCheck(text);
    else notify('已填入 ' + rows.length + ' 条链接', 'ok');
  }

  function issueLabel(issue) {
    return issue.message || ISSUE_LABEL[issue.code] || issue.code || '未知问题';
  }

  function renderReport(report) {
    const summary = report && report.summary ? report.summary : { total: 0, ok: 0, warn: 0, error: 0 };
    const results = report && Array.isArray(report.results) ? report.results : [];
    if (S.el.checkSummary) {
      S.el.checkSummary.innerHTML = '<span class="batch-sum-chip total">共 ' + (summary.total || results.length) + ' 条</span>'
        + '<span class="batch-sum-chip ok">正常 ' + (summary.ok || 0) + '</span>'
        + '<span class="batch-sum-chip warn">提醒 ' + (summary.warn || 0) + '</span>'
        + '<span class="batch-sum-chip err">错误 ' + (summary.error || 0) + '</span>';
    }
    if (!S.el.results) return;
    if (!results.length) {
      S.el.results.innerHTML = '<div class="batch-empty-mini">没解析出链接：每行一个链接，可以把平台名写在链接前面</div>';
      return;
    }
    const order = { error: 0, warn: 1, ok: 2 };
    const sorted = results.slice().sort((a, b) => (order[a.status] == null ? 3 : order[a.status]) - (order[b.status] == null ? 3 : order[b.status]));
    S.el.results.innerHTML = sorted.map((result) => {
      const level = result.status === 'error' ? 'error' : result.status === 'warn' ? 'warn' : 'ok';
      const name = result.platformName || result.declaredName || result.platform || result.declaredPlatform || '未识别平台';
      const url = result.normalizedUrl || result.url || result.raw || '';
      const issues = Array.isArray(result.issues) ? result.issues : [];
      const cover = result.cover || null;
      const coverText = !cover ? '' : cover.checked === false
        ? ('封面：' + (cover.reason || '无法核对'))
        : cover.matched === true
          ? ('封面匹配 · 距离 ' + cover.distance + (cover.ratio ? ' · ' + cover.ratio : ''))
          : cover.matched === null
            ? ('封面接近阈值 · 距离 ' + cover.distance + '，建议人工看一眼')
            : ('封面不一致 · 距离 ' + cover.distance + (cover.ratio ? ' · ' + cover.ratio : ''));
      return '<div class="batch-result ' + level + '">'
        + '<div class="batch-result-top">'
        + '<span class="batch-result-platform">' + esc(name) + '</span>'
        + (result.platform && result.declaredPlatform && result.platform !== result.declaredPlatform ? '<span class="batch-tag">识别为 ' + esc(result.platformName || result.platform) + '</span>' : '')
        + (url ? '<a class="batch-result-url" href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(url) + '</a>' : esc(result.raw || ''))
        + '</div>'
        + (issues.length ? '<div class="batch-result-issues">' + issues.map((issue) => '<span class="batch-issue ' + (issue.level === 'error' ? 'err' : issue.level === 'warn' ? 'warn' : '') + '">' + esc(issueLabel(issue)) + '</span>').join('') + '</div>' : '')
        + (coverText ? '<div class="batch-result-detail">' + esc(coverText) + '</div>' : '')
        + (result.page && result.page.title ? '<div class="batch-result-note">页面标题：' + esc(result.page.title) + '</div>' : '')
        + (result.page && result.page.error ? '<div class="batch-result-note">抓取失败：' + esc(result.page.error) + '</div>' : '')
        + (result.page && result.page.ok === false && result.page.blocked ? '<div class="batch-result-note">平台拦截了抓取，只能确认链接格式与平台；封面请手动核对</div>' : '')
        + (!issues.length && !coverText ? '<div class="batch-result-note">没有发现问题</div>' : '')
        + '</div>';
    }).join('');
  }

  async function runCheck(text, options) {
    const opts = options || {};
    const content = String(text || '').trim();
    if (!content) { notify('请先粘贴要校验的链接', 'err'); return; }
    if (S.el.checkState) S.el.checkState.textContent = '校验中…';
    const offline = !!(S.el.checkOffline && S.el.checkOffline.checked);
    const batchId = opts.batchId === undefined ? S.activeId : opts.batchId;
    try {
      const body = { text: content, allowNetwork: !offline };
      const data = batchId
        ? await apiJson('/api/batches/' + encodeURIComponent(batchId) + '/check', { method: 'POST', body: JSON.stringify(body) })
        : await apiJson('/api/batch-link-check', { method: 'POST', body: JSON.stringify(body) });
      S.report = data.report || null;
      renderReport(S.report);
      if (data.batch) {
        mergeCheckResults(data.batch);
        renderList();
        renderRows(activeBatch());
      }
      if (S.el.checkState) {
        const summary = (data.report && data.report.summary) || {};
        S.el.checkState.textContent = '校验完成：' + (summary.total || 0) + ' 条 · 正常 ' + (summary.ok || 0)
          + ' · 提醒 ' + (summary.warn || 0) + ' · 错误 ' + (summary.error || 0);
      }
      if (!opts.quiet) notify('校验完成', (data.report && data.report.summary && data.report.summary.error) ? 'err' : 'ok');
    } catch (error) {
      if (S.el.checkState) S.el.checkState.textContent = '';
      notify('校验失败：' + failMessage(error), 'err');
    }
  }

  /** 只合并服务端写回的 lastCheck，避免覆盖用户正在编辑、尚未落盘的文案 */
  function mergeCheckResults(serverBatch) {
    const batch = activeBatch();
    if (!batch || !serverBatch || serverBatch.id !== batch.id) return;
    const byPlatform = new Map((serverBatch.platforms || []).map((row) => [row.platform, row]));
    batch.platforms = (batch.platforms || []).map((row) => {
      const serverRow = byPlatform.get(row.platform);
      if (!serverRow) return row;
      return Object.assign({}, row, { lastCheck: serverRow.lastCheck, checkedAt: serverRow.checkedAt });
    });
    batch.updatedAt = serverBatch.updatedAt || batch.updatedAt;
  }

  function checkSelectedLinks() {
    const rows = selectedRows().filter((row) => row.publishedUrl);
    if (!rows.length) { notify('选中的平台还没有发布链接', 'err'); return; }
    const text = rows.map((row) => (row.name || row.platform) + ' ' + row.publishedUrl).join('\n');
    setTab('check');
    if (S.el.checkText) S.el.checkText.value = text;
    runCheck(text, { batchId: S.activeId });
  }

  function scheduleAutoCheck(platform) {
    const row = currentRow(platform);
    if (!row || !row.publishedUrl || !/^https?:\/\//i.test(row.publishedUrl.trim())) return;
    clearTimeout(S.autoCheckTimers.get(platform));
    S.autoCheckTimers.set(platform, setTimeout(() => {
      S.autoCheckTimers.delete(platform);
      const latest = currentRow(platform);
      if (!latest || !latest.publishedUrl) return;
      const text = (latest.name || platform) + ' ' + latest.publishedUrl;
      if (S.el.checkText) S.el.checkText.value = text;
      runCheck(text, { batchId: S.activeId, quiet: true });
    }, 1600));
  }

  /* ---------------- 事件绑定 ---------------- */

  function onRowInput(event) {
    const target = event.target;
    const field = target.dataset ? target.dataset.field : '';
    if (!field || !COPY_FIELDS.includes(field)) return;
    const rowEl = target.closest('.batch-row');
    if (!rowEl) return;
    const row = currentRow(rowEl.dataset.platform);
    if (!row) return;
    row.copy = row.copy || {};
    row.copy[field] = target.value;
    if (field === 'title' || field === 'desc') {
      const counts = rowCounts(row);
      const line = target.closest('.batch-row-line, .batch-desc-line');
      if (line) {
        const over = (field === 'title' ? counts.titleMax : counts.descMax) && (field === 'title' ? counts.title : counts.desc) > (field === 'title' ? counts.titleMax : counts.descMax);
        line.classList.toggle('over', !!over);
        const counter = q('.batch-charcount', line);
        if (counter) {
          const value = field === 'title' ? counts.title : counts.desc;
          const max = field === 'title' ? counts.titleMax : counts.descMax;
          counter.textContent = value + (max ? '/' + max : '');
          counter.classList.toggle('over', !!over);
        }
      }
    }
    queuePlatformSave(rowEl.dataset.platform);
  }

  function onRowChange(event) {
    const target = event.target;
    const field = target.dataset ? target.dataset.field : '';
    const rowEl = target.closest('.batch-row');
    if (!rowEl) return;
    const platform = rowEl.dataset.platform;
    const row = currentRow(platform);
    if (!row) return;
    if (field === 'status') {
      row.status = target.value;
      rowEl.className = rowEl.className.replace(/\bstatus-[a-z]+\b/g, '').trim() + ' status-' + row.status;
      clearTimeout(S.saveTimers.get(platform));
      S.saveTimers.delete(platform);
      savePlatform(platform).then(() => {
        renderList();
        updateBrandSub(activeBatch());
      }).catch((error) => notify('状态保存失败：' + failMessage(error), 'err'));
      return;
    }
    if (field === 'publishedUrl') {
      row.publishedUrl = target.value.trim();
      clearTimeout(S.saveTimers.get(platform));
      S.saveTimers.delete(platform);
      savePlatform(platform).then(() => scheduleAutoCheck(platform)).catch((error) => notify('链接保存失败：' + failMessage(error), 'err'));
    }
  }

  function onRowClick(event) {
    const button = event.target.closest('[data-act]');
    const rowEl = event.target.closest('.batch-row');
    if (!rowEl) return;
    const platform = rowEl.dataset.platform;
    const act = button ? button.dataset.act : '';
    if (!act) return;
    if (act === 'toggle-row') {
      if (event.target.closest('input, select, button, a, textarea')) return;
      if (S.collapsed.has(platform)) S.collapsed.delete(platform);
      else S.collapsed.add(platform);
      rowEl.classList.toggle('collapsed', S.collapsed.has(platform));
      return;
    }
    if (act === 'select-row') {
      toggleSelect(platform, event.target.checked);
      return;
    }
    if (act === 'copy-row') {
      event.stopPropagation();
      copyRow(platform);
      return;
    }
    if (act === 'check-row') {
      const row = currentRow(platform);
      if (!row || !row.publishedUrl) { notify('先在右边填这条作品链接', 'err'); return; }
      const text = (row.name || platform) + ' ' + row.publishedUrl;
      setTab('check');
      if (S.el.checkText) S.el.checkText.value = text;
      runCheck(text, { batchId: S.activeId });
      return;
    }
    if (act === 'open-url') {
      const row = currentRow(platform);
      if (!row || !row.publishedUrl) { notify('还没有填发布链接', 'err'); return; }
      W.open(row.publishedUrl, '_blank', 'noopener');
      return;
    }
    if (act === 'mark-uploaded') {
      const row = currentRow(platform);
      if (!row) return;
      row.status = 'uploaded';
      const select = q('.batch-row-status', rowEl);
      if (select) select.value = 'uploaded';
      rowEl.classList.remove('status-todo', 'status-ready', 'status-uploading', 'status-skipped');
      rowEl.classList.add('status-uploaded');
      clearTimeout(S.saveTimers.get(platform));
      S.saveTimers.delete(platform);
      savePlatform(platform).then(() => { renderList(); updateBrandSub(activeBatch()); }).catch((error) => notify('保存失败：' + failMessage(error), 'err'));
    }
  }

  function bindEvents() {
    if (S.el.launch) S.el.launch.addEventListener('click', toggleWindow);
    if (S.el.close) S.el.close.addEventListener('click', closeWindow);
    if (S.el.min) S.el.min.addEventListener('click', toggleMinimize);
    // ⧉ 开独立窗口 / ↩ 收回内嵌小窗（detached 模式下面板只剩 ↩ 和 ✕ 两个按钮）
    if (S.el.detach) S.el.detach.addEventListener('click', openDetached);
    if (S.el.ret) S.el.ret.addEventListener('click', returnToInline);
    qa('.batch-tab').forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.batchTab)));

    if (S.el.drop) {
      S.el.drop.addEventListener('click', (event) => {
        if (event.target.closest('input')) return;
        if (S.el.videoInput) S.el.videoInput.click();
      });
      S.el.videoInput.addEventListener('change', async () => {
        const files = Array.from(S.el.videoInput.files || []);
        S.el.videoInput.value = '';
        await handleFiles(files);
      });
    }

    // 整个窗口都能接拖拽，不用非得瞄准左上角的小方块
    let dragDepth = 0;
    S.el.win.addEventListener('dragenter', (event) => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes('Files')) return;
      event.preventDefault();
      dragDepth += 1;
      S.el.win.classList.add('drag-over');
    });
    S.el.win.addEventListener('dragover', (event) => {
      if (event.dataTransfer) event.preventDefault();
    });
    S.el.win.addEventListener('dragleave', (event) => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) S.el.win.classList.remove('drag-over');
    });
    S.el.win.addEventListener('drop', async (event) => {
      event.preventDefault();
      dragDepth = 0;
      S.el.win.classList.remove('drag-over');
      await handleFiles(event.dataTransfer ? event.dataTransfer.files : null);
    });

    if (S.el.newBtn) S.el.newBtn.addEventListener('click', createEmptyBatch);
    if (S.el.newTitle) S.el.newTitle.addEventListener('keydown', (event) => { if (event.key === 'Enter') createEmptyBatch(); });

    S.el.list.addEventListener('click', (event) => {
      const item = event.target.closest('.batch-item');
      if (!item) return;
      const id = item.dataset.id;
      const del = event.target.closest('[data-act="delete"]');
      if (del) { event.stopPropagation(); deleteBatch(id); return; }
      if (id === S.activeId) return;
      flushPendingSaves();
      S.activeId = id;
      S.selected.clear();
      S.collapsed.clear();
      renderList();
      renderActive();
      saveState();
    });

    if (S.el.archivedToggle) {
      S.el.archivedToggle.addEventListener('click', () => {
        S.includeArchived = !S.includeArchived;
        S.el.archivedToggle.textContent = S.includeArchived ? '隐藏归档' : '显示归档';
        saveState();
        loadList().catch((error) => notify('加载失败：' + failMessage(error), 'err'));
      });
    }

    if (S.el.title) {
      S.el.title.addEventListener('input', saveTitleSoon);
      S.el.title.addEventListener('change', () => {
        clearTimeout(S.titleTimer);
        S.titleTimer = null;
        saveTitleNow();
      });
    }
    const baseFields = [S.el.baseTitle, S.el.baseDesc, S.el.baseTopics];
    baseFields.forEach((field) => {
      if (!field) return;
      field.addEventListener('input', () => {
        const batch = activeBatch();
        if (!batch) return;
        batch.baseCopy = batch.baseCopy || { title: '', desc: '', topics: '' };
        if (field === S.el.baseTitle) batch.baseCopy.title = field.value;
        if (field === S.el.baseDesc) batch.baseCopy.desc = field.value;
        if (field === S.el.baseTopics) batch.baseCopy.topics = field.value;
        updateBaseCounters();
        saveBaseSoon();
      });
      field.addEventListener('change', () => {
        clearTimeout(S.baseTimer);
        S.baseTimer = null;
        saveBaseNow();
      });
    });

    if (S.el.applyBase) S.el.applyBase.addEventListener('click', applyBaseToSelected);
    if (S.el.managePlatforms) S.el.managePlatforms.addEventListener('click', openPlatformPicker);
    if (S.el.platformClose) S.el.platformClose.addEventListener('click', () => S.el.platformModal.classList.add('hidden'));
    if (S.el.platformCancel) S.el.platformCancel.addEventListener('click', () => S.el.platformModal.classList.add('hidden'));
    if (S.el.platformApply) S.el.platformApply.addEventListener('click', applyPlatformPicker);
    if (S.el.platformAll) S.el.platformAll.addEventListener('click', () => {
      S.platforms.forEach((platform) => S.platformDraft.add(platform.id));
      renderPlatformPicker();
    });
    if (S.el.platformNone) S.el.platformNone.addEventListener('click', () => {
      S.platformDraft.clear();
      renderPlatformPicker();
    });
    if (S.el.platformList) {
      S.el.platformList.addEventListener('change', (event) => {
        const input = event.target.closest('input[type="checkbox"]');
        if (!input) return;
        const option = input.closest('.batch-platform-option');
        if (option) togglePlatformDraft(option.dataset.platform, input.checked);
      });
    }
    if (S.el.selectAll) S.el.selectAll.addEventListener('click', () => {
      const batch = activeBatch();
      if (!batch) return;
      (batch.platforms || []).forEach((row) => S.selected.add(row.platform));
      renderRows(batch);
    });
    if (S.el.selectNone) S.el.selectNone.addEventListener('click', () => {
      S.selected.clear();
      renderRows(activeBatch());
    });
    if (S.el.rowFilter) S.el.rowFilter.addEventListener('change', () => {
      S.rowFilter = S.el.rowFilter.value;
      renderRows(activeBatch());
    });
    if (S.el.copySelected) S.el.copySelected.addEventListener('click', copySelected);
    if (S.el.markReady) S.el.markReady.addEventListener('click', () => markSelected('ready'));
    if (S.el.markUploaded) S.el.markUploaded.addEventListener('click', () => markSelected('uploaded'));
    if (S.el.verifyUploads) S.el.verifyUploads.addEventListener('click', verifyUploads);
    if (S.el.checkSelected) S.el.checkSelected.addEventListener('click', checkSelectedLinks);
    if (S.el.openPublish) S.el.openPublish.addEventListener('click', openPublishPages);

    if (S.el.platforms) {
      S.el.platforms.addEventListener('input', onRowInput);
      S.el.platforms.addEventListener('change', onRowChange);
      S.el.platforms.addEventListener('click', onRowClick);
    }

    if (S.el.pickVideo) S.el.pickVideo.addEventListener('click', async () => {
      if (!activeBatch()) { notify('先选一个批次', 'err'); return; }
      const file = await chooseFile('video/*');
      if (!file) return;
      setBusy('正在换视频…');
      try {
        await uploadVideoFile(file, S.activeId);
        renderActive();
        renderList();
        notify('视频已更新', 'ok');
      } catch (error) {
        notify('换视频失败：' + failMessage(error), 'err');
      } finally {
        setBusy('');
      }
    });
    if (S.el.framePoster) S.el.framePoster.addEventListener('click', regeneratePoster);
    if (S.el.deleteBtn) S.el.deleteBtn.addEventListener('click', () => { if (S.activeId) deleteBatch(S.activeId); });
    if (S.el.coverInput) S.el.coverInput.addEventListener('change', async () => {
      const file = S.el.coverInput.files && S.el.coverInput.files[0];
      S.el.coverInput.value = '';
      if (!file) return;
      try { await uploadCoverFile(file); } catch (error) { notify('封面上传失败：' + failMessage(error), 'err'); }
    });
    if (S.el.coverClear) S.el.coverClear.addEventListener('click', clearCover);
    if (S.el.coverView) S.el.coverView.addEventListener('click', () => {
      const batch = activeBatch();
      if (!batch || !batch.cover) { notify('当前批次没有封面', 'err'); return; }
      W.open('/api/batches/' + batch.id + '/cover?v=' + Date.now(), '_blank', 'noopener');
    });

    if (S.el.checkRun) S.el.checkRun.addEventListener('click', () => {
      const batch = activeBatch();
      runCheck(S.el.checkText ? S.el.checkText.value : '', { batchId: batch ? batch.id : null });
    });
    if (S.el.checkText) {
      // 粘贴即自动跑一遍：用户要的就是"贴进来马上告诉我哪条不对"，不要求再点一次
      S.el.checkText.addEventListener('paste', () => {
        setTimeout(() => {
          const text = S.el.checkText.value.trim();
          if (text.length > 8) {
            const batch = activeBatch();
            runCheck(text, { batchId: batch ? batch.id : null });
          }
        }, 200);
      });
    }
    if (S.el.checkFill) S.el.checkFill.addEventListener('click', () => fillCheckFromBatch(false));
    if (S.el.checkClipboard) S.el.checkClipboard.addEventListener('click', async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (!text || !text.trim()) { notify('剪贴板里没有文本', 'err'); return; }
        if (S.el.checkText) S.el.checkText.value = text;
        runCheck(text);
      } catch (_) {
        notify('浏览器不允许读取剪贴板，请手动粘贴', 'err');
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && S.el.platformModal && !S.el.platformModal.classList.contains('hidden')) {
        S.el.platformModal.classList.add('hidden');
        return;
      }
      if (event.key === 'Escape' && !DETACHED && !S.el.win.classList.contains('hidden')) {
        if (document.activeElement && /input|textarea|select/i.test(document.activeElement.tagName)) {
          document.activeElement.blur();
          return;
        }
        closeWindow();
      }
    });
    W.addEventListener('resize', () => {
      const win = S.el.win;
      if (!win || win.classList.contains('hidden')) return;
      if (DETACHED) return;   // 独立窗口铺满视口，没有回夹这回事
      const rect = win.getBoundingClientRect();
      if (rect.left > W.innerWidth - 120) win.style.left = Math.max(8, W.innerWidth - rect.width) + 'px';
      if (rect.top > W.innerHeight - 60) win.style.top = Math.max(0, W.innerHeight - 120) + 'px';
    });
  }

  /* ---------------- 启动 ---------------- */

  function boot() {
    const el = S.el;
    el.win = q('#batchWindow');
    if (!el.win) return;
    // /batch.html 的根节点带 .detached：同一个脚本、两套行为（铺满 + 不自带拖动/缩放/几何记忆）
    DETACHED = el.win.classList.contains('detached');
    el.head = q('#batchHead');
    el.resize = q('#batchResize');
    el.launch = q('#btnBatchLauncher');
    el.launchBadge = q('#batchLaunchBadge');
    el.close = q('#batchClose');
    el.min = q('#batchMin');
    el.detach = q('#batchDetach');
    el.ret = q('#batchReturn');
    el.brandSub = q('#batchBrandSub');
    el.drop = q('#batchDrop');
    el.videoInput = q('#batchVideoInput');
    el.newTitle = q('#batchNewTitle');
    el.newBtn = q('#batchNewBtn');
    el.list = q('#batchList');
    el.archivedToggle = q('#batchArchivedToggle');
    el.empty = q('#batchEmpty');
    el.detail = q('#batchDetail');
    el.title = q('#batchTitle');
    el.saveState = q('#batchSaveState');
    el.baseTitle = q('#batchBaseTitle');
    el.baseDesc = q('#batchBaseDesc');
    el.baseTopics = q('#batchBaseTopics');
    el.baseTitleCount = q('#batchBaseTitleCount');
    el.baseDescCount = q('#batchBaseDescCount');
    el.applyBase = q('#batchApplyBase');
    el.video = q('#batchVideo');
    el.videoWrap = q('#batchVideoWrap');
    el.assetLine = q('#batchAssetLine');
    el.pickVideo = q('#batchPickVideo');
    el.framePoster = q('#batchFramePoster');
    el.deleteBtn = q('#batchDelete');
    el.coverImg = q('#batchCoverImg');
    el.coverEmpty = q('#batchCoverEmpty');
    el.coverMeta = q('#batchCoverMeta');
    el.coverInput = q('#batchCoverInput');
    el.coverClear = q('#batchCoverClear');
    el.coverView = q('#batchCoverView');
    el.selectAll = q('#batchSelectAll');
    el.selectNone = q('#batchSelectNone');
    el.managePlatforms = q('#batchManagePlatforms');
    el.platformModal = q('#batchPlatformModal');
    el.platformList = q('#batchPlatformList');
    el.platformClose = q('#batchPlatformClose');
    el.platformCancel = q('#batchPlatformCancel');
    el.platformApply = q('#batchPlatformApply');
    el.platformAll = q('#batchPlatformAll');
    el.platformNone = q('#batchPlatformNone');
    el.rowFilter = q('#batchRowFilter');
    el.selectedCount = q('#batchSelectedCount');
    el.copySelected = q('#batchCopySelected');
    el.markReady = q('#batchMarkReady');
    el.markUploaded = q('#batchMarkUploaded');
    el.verifyUploads = q('#batchVerifyUploads');
    el.uploadResults = q('#batchUploadResults');
    el.checkSelected = q('#batchCheckSelected');
    el.openPublish = q('#batchOpenPublish');
    el.platforms = q('#batchPlatforms');
    el.checkPanel = q('#batchCheckPanel');
    el.checkText = q('#batchCheckText');
    el.checkRun = q('#batchCheckRun');
    el.checkFill = q('#batchCheckFill');
    el.checkClipboard = q('#batchCheckClipboard');
    el.checkOffline = q('#batchCheckOffline');
    el.checkState = q('#batchCheckState');
    el.checkSummary = q('#batchCheckSummary');
    el.checkEngine = q('#batchCheckEngine');
    el.results = q('#batchResults');

    const saved = readState();
    S.tab = saved.tab === 'check' ? 'check' : 'batches';
    S.activeId = saved.activeId || null;
    S.includeArchived = saved.includeArchived === true;
    if (el.archivedToggle) el.archivedToggle.textContent = S.includeArchived ? '隐藏归档' : '显示归档';

    bindEvents();
    loadEngineState();
    initDrag();
    initResize();
    applyStoredGeometry();
    if (DETACHED) setupDetachedPage();

    // 顶部按钮的角标要在窗口没打开时也准确：先静默拉一次清单
    apiJson('/api/batches').then((data) => {
      S.batches = Array.isArray(data.batches) ? data.batches : [];
      S.platforms = Array.isArray(data.platforms) ? data.platforms : [];
      S.defaults = Array.isArray(data.defaults) ? data.defaults : [];
      if (!S.activeId || !S.batches.some((b) => b.id === S.activeId)) S.activeId = S.batches.length ? S.batches[0].id : null;
      S.loaded = true;
      updateBadge();
      renderList();
      if (!el.win.classList.contains('hidden')) renderActive();
    }).catch(() => { /* 服务未启动时静默，等用户点开再提示 */ });

    if (saved.open && !DETACHED) openWindow(false);
    updateBadge();
  }

  W.BatchWindow = {
    open: () => openWindow(false),
    close: closeWindow,
    refresh: () => loadList(),
    detach: () => openDetached(),
    state: S,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
