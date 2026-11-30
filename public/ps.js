'use strict';

/*
 * Photoshop 图层替换页（public/ps.html）的全部交互逻辑。
 *
 * 三条硬约束（来自 docs/photoshop-bridge.md 和项目约定）：
 * 1. 服务端可能还没写完：每个 fetch 都必须能容忍 404 / 非 JSON / ok:false / 网络断，
 *    报中文错误，绝不能让页面白屏或抛未捕获异常。
 * 2. 打开系统文件选择框必须走 openFilePicker()（项目硬规则），这里把 app.js:6545 的实现复制了一份。
 * 3. 拖动只改 CSS（本地即时反馈），松手才提交；提交失败要回滚并报错。
 */
(function () {
  const API = '/api/ps';

  // PS 的中文混合模式名 → CSS mix-blend-mode。契约里 blendMode 直接给中文名（'正常'/'正片叠底'…），
  // 映射不上就退回 normal：宁可少一个混合效果，也不要把图层颜色染错。
  const BLEND_MODE = {
    '正常': 'normal',
    '正片叠底': 'multiply',
    '滤色': 'screen',
    '叠加': 'overlay',
    '柔光': 'soft-light',
    '强光': 'hard-light',
    '颜色减淡': 'color-dodge',
    '颜色加深': 'color-burn',
    '差值': 'difference',
    '排除': 'exclusion',
    '色相': 'hue',
    '饱和度': 'saturation',
    '颜色': 'color',
    '明度': 'luminosity',
  };

  /*
   * 真实后端（lib/photoshop.js 的 shapeLayer）在 real 模式给中文名，在 mock 模式给的是
   * PS 的英文常量（'NORMAL' / 'MULTIPLY' / 'SOFT LIGHT'…），两张表都要收。
   * 键统一成「大写、去掉空格/下划线/连字符」再查，映射不上就 normal：
   * 宁可少一个混合效果，也不要把图层颜色染错。
   */
  const BLEND_MODE_EN = {
    NORMAL: 'normal',
    MULTIPLY: 'multiply',
    SCREEN: 'screen',
    OVERLAY: 'overlay',
    SOFTLIGHT: 'soft-light',
    HARDLIGHT: 'hard-light',
    COLORDODGE: 'color-dodge',
    COLORBURN: 'color-burn',
    LINEARBURN: 'color-burn',
    DIFFERENCE: 'difference',
    EXCLUSION: 'exclusion',
    HUE: 'hue',
    SATURATION: 'saturation',
    COLOR: 'color',
    LUMINOSITY: 'luminosity',
  };

  function blendModeCss(name) {
    const key = String(name || '').trim();
    if (BLEND_MODE[key]) return BLEND_MODE[key];
    const upper = key.toUpperCase().replace(/[\s_-]+/g, '');
    return BLEND_MODE_EN[upper] || 'normal';
  }

  // 反查：属性面板里统一显示中文名（mock 后端给的是 'NORMAL'，直接显示会很突兀）
  function blendLabel(name) {
    const key = String(name || '').trim();
    if (BLEND_MODE[key]) return key;
    const upper = key.toUpperCase().replace(/[\s_-]+/g, '');
    const css = BLEND_MODE_EN[upper];
    const names = Object.keys(BLEND_MODE);
    if (css) {
      for (let i = 0; i < names.length; i += 1) {
        if (BLEND_MODE[names[i]] === css) return names[i];
      }
    }
    return key || '正常';
  }

  // 图层类型：图标、中文名。这几类在「能不能换图 / 能不能拖」上差别最大，所以要一眼看出来。
  // adjustment（调整图层）是真实后端会返回的类型：它没有自己的像素，不能替换也不能拖。
  const TYPE_ICON = { normal: '▤', smartObject: '◈', text: 'T', group: '▣', adjustment: '◐', other: '◇' };
  const TYPE_NAME = {
    normal: '普通图层',
    smartObject: '智能对象',
    text: '文字图层',
    group: '图层组',
    adjustment: '调整图层',
    other: '其他图层',
  };

  // 契约里允许的图片格式；拖文件进来先按扩展名挡一道，省得白跑一趟 PS 脚本。
  const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;

  // 契约 §2 的错误码 → 「接下来该怎么办」。服务端给的 error 已经是中文，这里只补动作建议。
  const CODE_HINT = {
    PS_UNAVAILABLE: '先在 Photoshop 里把要改的 PSD 打开；或者用 AH_PS=mock 起一个演示后端，然后点「重试连接」。',
    PS_NO_DOCUMENT: '在 Photoshop 里打开一份 PSD（或用上面的「打开 PSD」），再点顶栏「刷新」。',
    PS_LAYER_NOT_FOUND: '图层可能已经变了，点「刷新」重读一遍图层树。',
    PS_LAYER_AMBIGUOUS: '同名图层不止一个，换一个再试，或先在 PS 里把重名的图层改名。',
    PS_LAYER_READONLY: '请检查所选图层的类型和锁定状态。',
    PS_IMAGE_MISSING: '这个路径在服务端不存在（或者已经被上传预览的清理逻辑删掉了），换一个服务端能读到的绝对路径。',
    PS_IMAGE_UNSUPPORTED: '换成 png / jpg / webp / gif / bmp 格式的图片。',
    PS_TIMEOUT: 'PS 侧脚本超时了，稍等再试；真要跑大图可以把 AH_PS_TIMEOUT_MS 调大。',
    PS_JSX_ERROR: 'PS 侧脚本报错了，展开状态栏里的 detail 能看到 ExtendScript 的原始报错。',
    // 下面这些是真实服务端（server.js 的 PS_STATUS_BY_CODE）实际会回的码，契约里没写全
    PS_DISABLED: '桥接被环境变量关掉了（AH_PS=off），去掉它再启动服务。',
    PS_BAD_REQUEST: '请求参数不对：确认文档/图层还在，路径不是空的。',
    PS_HOST_FAILED: 'PS 宿主脚本没跑起来（powershell / host.ps1），看一下服务端日志里的 stage。',
    PS_LAYER_REQUIRED: '没有指定图层：先在左边点一层，再操作。',
    PS_LAYER_IMAGE_MISSING: '图层图缓存过期了（多半是刚改过位置或内容），点顶栏「刷新」重新读一遍。',
    PS_FILE_MISSING: '这个文件在 data/ps 下已经不存在了，刷新一次页面再看。',
    PS_EXPORT_MISSING: '导出文件已经不在了，重新点一次「导出 PNG」。',
    PS_EXPORT_FAILED: '导出没成功：PS 里可能弹了对话框，或者文档被别的操作占着，稍等再试。',
    PS_MOCK_NO_SAVE: '演示后端不会写 PSD 文件，要保存请连真实 Photoshop。',
    UI_NETWORK: '确认服务还在跑：这个页面的 /api/ps/status 都取不到了。',
    UI_TIMEOUT: '服务端没在超时时间内返回；PS 里如果弹了对话框，先把它处理掉再试。',
    UI_BAD_JSON: '这个路由可能还没实现（服务端还没落 ps 路由），代码更新后重启服务再试。',
  };

  // ---------------- 页面状态 ----------------
  // 只保留「界面需要的东西」；每次写操作后都用服务端返回值覆盖，不做本地乐观持久化。
  const state = {
    status: null,        // /api/ps/status 的原始返回
    documents: [],       // status.documents
    backend: '',         // 'photoshop' | 'mock' | ''
    available: false,
    note: '',
    version: '',
    document: null,      // 当前操作的文档（normalizeDoc 后的）
    layers: [],          // inspect 返回的图层（PS 堆栈顺序，顶层在前）
    selectedId: '',
    selected: null,
    zoom: 1,
    busy: false,
    meta: null,          // inspect 的 meta（图层图导出统计等）
    hint: '',            // status.hint（服务端给的处理建议，直接展示给用户）
    mode: null,          // status.mode（backend / env / override / dirs…）
  };

  // 拖动 / 缩放的临时上下文；指针事件里用，松手就清空
  let drag = null;
  let resize = null;
  // 图层预览图加载失败计数：一次渲染里只报一次，免得刷屏
  let imageFailures = 0;

  // ---------------- DOM / 文案小工具 ----------------
  function $(selector) {
    return document.querySelector(selector);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setDisabled(selector, flag) {
    const node = $(selector);
    if (node) node.disabled = !!flag;
  }

  function pct(value) {
    const n = Number(value);
    if (!isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
  }

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function basename(p) {
    const s = String(p || '');
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i >= 0 ? s.slice(i + 1) : s;
  }

  function typeLabel(type) {
    return TYPE_NAME[type] || TYPE_NAME.other;
  }

  /*
   * 这里判断图层能否换图、拖动和缩放。文案在文字图层的表单里编辑。
   */
  function layerEditable(layer) {
    if (!layer || layer.editable === false) return false;
    return layer.type !== 'group' && layer.type !== 'adjustment' && layer.type !== 'text';
  }

  // 状态栏：每次写操作都用它显示「已提交」或错误原文，不另开弹窗
  function setStatus(message, kind) {
    const node = $('#psStatus');
    if (!node) return;
    node.className = 'ps-status' + (kind ? ' ' + kind : '');
    node.textContent = message || '';
  }

  // 轻提示，复用 styles.css 的 .toasts / .toast（.ok/.err/.warn 三色自带，不需要额外类）
  function toast(message, type) {
    const host = $('#psToasts');
    if (!host) return;
    const node = el('div', 'toast ' + (type || 'ok'), message);
    host.appendChild(node);
    setTimeout(function () {
      node.remove();
    }, 4800);
  }

  // error 字段可能是字符串，也可能是 {code,message} 对象：统一取出那句中文
  function errorText(raw) {
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'object') return String(raw.message || raw.error || raw.note || '');
    return String(raw);
  }

  // 错误 → 一句能直接展示的中文。服务端的 error 已经可读，这里只补「下一步怎么办」。
  function describeError(err) {
    if (!err) return '未知错误。';
    const message = err.message || String(err);
    // err.hint 来自响应体的 hint/message（例如 connect 失败时服务端会直接说该怎么做）
    const hint = (err.code && CODE_HINT[err.code]) || err.hint || '';
    return hint && message.indexOf(hint) < 0 ? message + ' 建议：' + hint : message;
  }

  // 统一的写操作失败处理：状态栏 + 轻提示，两个地方都能看到
  function reportError(what, err) {
    const text = what + '失败：' + describeError(err);
    setStatus(text, 'bad');
    toast(what + '失败：' + (err && err.message ? err.message : String(err)), 'err');
    console.warn('[ps] ' + what + '失败：', err);
  }

  function apiError(message, code, status, detail) {
    const err = new Error(message);
    err.code = code || '';
    err.status = status || 0;
    err.detail = detail;
    return err;
  }

  // ---------------- 接口层：所有请求都从这里走 ----------------
  /*
   * 为什么不用 fetch 直接写：服务端没落地时会有 404（HTML 错误页）、代理超时、连接被拒，
   * 这些情况 res.json() 都会抛，必须统一转成「能展示的中文 + code」。
   */
  async function apiFetch(path, options) {
    const opts = options || {};
    const url = API + path;
    const timeout = opts.timeout || 90000;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    if (controller) timer = setTimeout(function () { controller.abort(); }, timeout);

    const init = { method: opts.method || 'GET', headers: {} };
    if (controller) init.signal = controller.signal;
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }

    let res = null;
    try {
      res = await fetch(url, init);
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === 'AbortError') {
        throw apiError('接口 ' + url + ' 超过 ' + Math.round(timeout / 1000) + ' 秒没有响应。', 'UI_TIMEOUT', 0);
      }
      throw apiError('连不上后端接口 ' + url + '（' + (err && err.message ? err.message : '网络错误') + '）。', 'UI_NETWORK', 0);
    }
    if (timer) clearTimeout(timer);

    let data = null;
    try {
      data = await res.json();
    } catch (err) {
      data = null;
    }
    if (!data || typeof data !== 'object') {
      throw apiError('接口 ' + url + ' 返回的不是 JSON（HTTP ' + res.status + '）。', 'UI_BAD_JSON', res.status);
    }
    if (!res.ok || data.ok === false) {
      // 真实服务端的错误体有两种形状：
      //   { ok:false, code:'PS_XXX', error:'中文' }        ← 大部分路由（全局兜底）
      //   { ok:false, code:'PS_XXX', error:{code,message} } ← /api/ps/status、/api/ps/connect
      // 两种都要能取出中文，不能把对象直接 String() 成 [object Object]
      const raw = data.error;
      // connect 的失败回包没有 error 字段，只有 message（顺带可能带 hint）：也要能取到那句话
      const message = typeof raw === 'string' ? raw : (errorText(raw) || String(data.message || ''));
      const code = data.code || (raw && typeof raw === 'object' ? raw.code : '') || ('HTTP_' + res.status);
      const err = apiError(message || ('请求 ' + url + ' 失败（HTTP ' + res.status + '）。'), code, res.status, data.detail);
      // 服务端有时把「下一步怎么办」放在 hint / message 里（connect 的失败返回就是），一并带上
      err.hint = String(data.hint || data.message || (raw && typeof raw === 'object' ? raw.hint : '') || '');
      throw err;
    }
    return data;
  }

  // /api/meta 里带 dataDir：上传接口拿不到路径时，用它给用户拼一个能照抄的例子
  let dataDirPromise = null;
  function getDataDir() {
    if (!dataDirPromise) {
      dataDirPromise = fetch('/api/meta')
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (json) {
          if (!json) return '';
          return String(json.dataDir || (json.meta && json.meta.dataDir) || '');
        })
        .catch(function () { return ''; });
    }
    return dataDirPromise;
  }

  // ---------------- 文件选择框 ----------------
  /*
   * 复制自 public/app.js:6545 的 openFilePicker()。
   * 为什么复制：ps.html 是独立页，没有加载 app.js（app.js 依赖 index.html 的整页 DOM），
   * 不能 window.openFilePicker。项目规则要求「打开系统文件选择框必须走 openFilePicker()」，
   * 所以把同一份实现搬过来，语义保持一致（同时只允许开一个框、控件不可用时给中文提示）。
   * 改 app.js 那份时这里要一起看。
   */
  const PICKER_REENTRY_MS = 1500;
  let pickerBusyAt = 0;
  const pickerReleases = new WeakMap();

  function pickerBusy() {
    return Date.now() - pickerBusyAt < PICKER_REENTRY_MS;
  }

  function openFilePicker(target, opts) {
    const input = target;
    const options = opts || {};
    const label = options.label || '文件';
    if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return false;
    if (!input.isConnected) {
      toast('「' + label + '」控件刚被刷新，请再点一次', 'warn');
      return false;
    }
    if (input.disabled) {
      toast('「' + label + '」当前不可用，请稍后再试', 'warn');
      return false;
    }
    // 同一个选择框在极短时间内被点两次（双击 / 键盘连按）会互相打断，挡一下
    if (pickerBusy()) {
      toast('文件选择框已经打开了，请先在里面选好文件', 'warn');
      return false;
    }
    pickerBusyAt = Date.now();
    const release = function () {
      input.removeEventListener('change', release);
      input.removeEventListener('cancel', release);
      const timer = pickerReleases.get(input);
      if (timer) clearTimeout(timer);
      pickerReleases.delete(input);
      pickerBusyAt = 0;
    };
    input.addEventListener('change', release, { once: true });
    input.addEventListener('cancel', release, { once: true });
    pickerReleases.set(input, setTimeout(release, 60000));
    try { window.focus(); } catch (err) { /* 拿不到焦点不影响选文件 */ }
    if (typeof input.showPicker === 'function') {
      try {
        input.showPicker();
        return true;
      } catch (err) {
        console.warn('[ps][picker] showPicker 被拒绝，改用 click():', err);
      }
    }
    try {
      input.click();
    } catch (err) {
      console.warn('[ps][picker] click() 失败：', err);
      return false;
    }
    return true;
  }

  // ---------------- 状态 / 文档 ----------------
  function normalizeDoc(raw) {
    if (!raw) return null;
    return {
      id: raw.id || '',
      index: typeof raw.index === 'number' ? raw.index : 0,
      name: raw.name || raw.title || '未命名文档',
      title: raw.title || raw.name || '',
      width: Number(raw.width) || 0,
      height: Number(raw.height) || 0,
      resolution: Number(raw.resolution) || 0,
      mode: raw.mode || '',
      profile: raw.profile || '',
      path: raw.path || '',
    };
  }

  /*
   * bounds 有两种形状：契约文档写的是数组 [left,top,right,bottom]，
   * 真实后端（lib/photoshop.js 的 boxFrom）返回的是对象 {left,top,right,bottom,width,height}。
   * 内部统一成数组，后面全是下标运算；对象里缺 right/bottom 时用 width/height 补。
   */
  function boundsOf(raw) {
    if (Array.isArray(raw) && raw.length === 4) {
      return raw.map(function (n) { return Number(n) || 0; });
    }
    if (raw && typeof raw === 'object') {
      const left = Number(raw.left) || 0;
      const top = Number(raw.top) || 0;
      const right = Number(raw.right);
      const bottom = Number(raw.bottom);
      return [
        left,
        top,
        Number.isFinite(right) ? right : left + (Number(raw.width) || 0),
        Number.isFinite(bottom) ? bottom : top + (Number(raw.height) || 0),
      ];
    }
    return [0, 0, 0, 0];
  }

  function normalizeLayer(raw) {
    const layer = Object.assign({}, raw);
    layer.id = raw.id === undefined || raw.id === null ? '' : String(raw.id);
    layer.name = raw.name || ('图层 ' + layer.id);
    layer.type = TYPE_ICON[raw.type] ? raw.type : 'other';
    layer.visible = raw.visible !== false;
    layer.opacity = typeof raw.opacity === 'number' ? raw.opacity : 100;
    layer.blendMode = raw.blendMode || '正常';
    layer.depth = Number(raw.depth) || 0;
    layer.bounds = boundsOf(raw.bounds);
    layer.imageUrl = raw.imageUrl || '';
    // 能不能画，只看服务端给没给 imageUrl：move/transform/replace 的回包里 layer 是不带图的
    // （mock 实测 hasImage:false、imageUrl:''），照 hasImage 判断会把画布上的图层弄丢
    layer.hasImage = !!layer.imageUrl;
    layer.editable = raw.editable !== false;
    return layer;
  }

  function docIndex() {
    return state.document && typeof state.document.index === 'number' ? state.document.index : 0;
  }

  function findLayer(id) {
    const key = String(id);
    for (let i = 0; i < state.layers.length; i += 1) {
      if (state.layers[i].id === key) return state.layers[i];
    }
    return null;
  }

  // 后端的可用状态：ok:false 也算不可用（错误码 PS_UNAVAILABLE 时 HTTP 也是 503）
  function applyStatus(st) {
    state.status = st || null;
    state.backend = st && st.backend ? String(st.backend) : '';
    // 契约里 available 是布尔；真实 status 的 mock 分支一定可用，缺字段时按后端类型兜底
    state.available = !!st && st.ok !== false && (st.available !== undefined
      ? st.available !== false
      : (st.backend === 'mock' || st.backend === 'photoshop'));
    state.note = st && st.note ? String(st.note) : '';
    state.hint = st && st.hint ? String(st.hint) : '';
    state.version = st && st.version ? String(st.version) : '';
    state.mode = st && st.mode ? st.mode : null;
    const docs = st && Array.isArray(st.documents) ? st.documents : [];
    state.documents = docs;
    // 文档选择：当前选的那份还在就用它；否则用 activeDocument；再不行用第一份。
    // activeDocument 在真实后端是索引，mock 后端给的是文档名（字符串），两种都认。
    const active = st ? st.activeDocument : null;
    let target = null;
    if (state.document) {
      for (let i = 0; i < docs.length; i += 1) {
        if (docs[i].index === state.document.index) target = docs[i];
      }
    }
    if (!target && active !== null && active !== undefined) {
      for (let i = 0; i < docs.length; i += 1) {
        const name = docs[i].name || docs[i].title || '';
        if (docs[i].index === active || name === active) target = docs[i];
      }
    }
    if (!target && docs.length) target = docs[0];
    state.document = normalizeDoc(target);
    if (state.document) state.document.name = state.document.name || basename(state.document.path) || '未命名文档';
    // 换了后端（真实 ↔ 模拟）之后旧图层 id 全都作废，选中项要清掉，不然拖动会对着空气提交
    if (state.selectedId && !findLayer(state.selectedId)) {
      state.selectedId = '';
      state.selected = null;
    }
  }

  /*
   * 为什么单独写一个：真实 /api/ps/status 的 error 是对象 {code, message}（不是字符串），
   * 直接把对象塞进字符串会显示成 [object Object]，所以统一走 errorText()。
   * 顺序也讲究：error 是「为什么不可用」的主因，note 只是补充（例如「探测只做连接，不会自动启动」）。
   */
  function statusReason(st) {
    if (!st) return '接口没有返回状态。';
    const bits = [];
    if (st.backend === 'mock') bits.push('演示后端（mock）');
    else if (st.backend === 'photoshop') bits.push('Photoshop 后端');
    else if (st.backend === 'off') bits.push('桥接已关闭（AH_PS=off）');
    const error = errorText(st.error);
    if (error) bits.push(error);
    if (st.running === false) bits.push('没检测到 Photoshop 进程在跑');
    if (st.attached === false) bits.push('没能挂上 PS 的 ExtendScript');
    if (st.note) bits.push(String(st.note));
    if (!bits.length) bits.push('接口里 available 是 false');
    return bits.join('；');
  }

  function applyInspect(data) {
    if (data && data.document) {
      state.document = normalizeDoc(Object.assign({}, state.document || {}, data.document));
    }
    state.meta = data && data.meta ? data.meta : null;
    const list = data && Array.isArray(data.layers) ? data.layers : [];
    state.layers = list.map(normalizeLayer);
    // 刷新后图层 id 可能变，选中项要跟着校验，不然拖动会对着空气提交
    if (state.selectedId) {
      const alive = findLayer(state.selectedId);
      if (!alive) {
        state.selectedId = '';
        state.selected = null;
      } else {
        state.selected = alive;
      }
    }
  }

  // ---------------- 渲染：顶栏 / KPI ----------------
  function renderStatusBar() {
    const badge = $('#psBackendBadge');
    const st = state.status;
    let label = '未连接';
    let cls = 'pill-gray';
    if (!state.available) {
      label = state.status ? 'PS 不可用' : '未连接';
      cls = 'pill-bad';
    } else if (state.backend === 'mock') {
      label = 'mock 演示后端';
      cls = 'pill-warn';
    } else if (state.backend === 'photoshop') {
      label = 'Photoshop';
      cls = 'pill-ok';
    } else if (state.backend) {
      label = state.backend;
      cls = 'pill-gray';
    }
    if (badge) {
      badge.className = 'pill ' + cls;
      badge.textContent = label;
      // 徽标 title 里把服务端的 note/hint 都放上去：鼠标一悬停就知道「为什么不可用」
      badge.title = [state.version ? 'PS ' + state.version : '', state.note || '', state.hint || '']
        .filter(Boolean).join(' · ') || label;
    }
    // 模拟模式是运行期的开关：给一个显眼的退出入口，免得用户以为这就是真实 Photoshop
    const mockOff = $('#psMockOff');
    if (mockOff) mockOff.classList.toggle('hidden', state.backend !== 'mock');

    const doc = state.document;
    const nameNode = $('#psDocName');
    if (nameNode) nameNode.textContent = doc ? (doc.title || doc.name || '未命名文档') : '未打开文档';
    const sizeNode = $('#psDocSize');
    if (sizeNode) sizeNode.textContent = doc && doc.width && doc.height ? doc.width + ' × ' + doc.height : '';

    // 文档下拉只在 PS 里开着多份文档时出现
    const select = $('#psDocSelect');
    if (select) {
      select.textContent = '';
      state.documents.forEach(function (d) {
        const option = document.createElement('option');
        option.value = String(d.index);
        option.textContent = (d.active ? '● ' : '') + (d.name || d.title || ('文档 ' + d.index));
        select.appendChild(option);
      });
      if (doc) select.value = String(doc.index);
      select.classList.toggle('hidden', state.documents.length < 2);
    }
    if (!st && badge) badge.title = '还没读到 /api/ps/status';
  }

  /*
   * inspect 的 meta 形状是 { backend, exported, cached, failed:[], elapsedMs, layerWidth }：
   * exported 是这次现导的张数、cached 是命中缓存的张数，failed 是失败明细数组（不是数字）。
   */
  function layerImageFoot() {
    const meta = state.meta;
    if (!meta) return '按 PS 堆栈顺序';
    const failed = Array.isArray(meta.failed) ? meta.failed.length : 0;
    const okCount = (Number(meta.exported) || 0) + (Number(meta.cached) || 0);
    const bits = ['图层图 ' + okCount + ' 张'];
    if (failed) bits.push(failed + ' 张失败');
    if (meta.layerWidth) bits.push('最长边 ' + meta.layerWidth + 'px');
    return bits.join(' · ');
  }

  function renderKpis() {
    const backendValue = $('#psKpiBackend');
    if (backendValue) {
      backendValue.textContent = !state.available ? '—' : (state.backend === 'mock' ? 'MOCK' : 'PS');
    }
    const backendFoot = $('#psKpiBackendFoot');
    if (backendFoot) {
      if (!state.available) backendFoot.textContent = '未连接';
      else backendFoot.textContent = '已连接' + (state.version ? ' · ' + state.version : '');
    }
    const doc = state.document;
    const sizeValue = $('#psKpiSize');
    if (sizeValue) sizeValue.textContent = doc && doc.width && doc.height ? doc.width + '×' + doc.height : '—';
    const sizeFoot = $('#psKpiSizeFoot');
    if (sizeFoot) sizeFoot.textContent = doc && doc.resolution ? doc.resolution + ' dpi' : '像素';

    const layerValue = $('#psKpiLayers');
    if (layerValue) layerValue.textContent = state.document ? String(state.layers.length) : '—';
    const layerFoot = $('#psKpiLayersFoot');
    if (layerFoot) layerFoot.textContent = layerImageFoot();
    renderSelectedKpi();
  }

  function renderSelectedKpi() {
    const layer = state.selected;
    const value = $('#psKpiSelected');
    if (value) value.textContent = layer ? layer.name : '—';
    const foot = $('#psKpiSelectedFoot');
    if (foot) foot.textContent = layer ? typeLabel(layer.type) + (layerEditable(layer) ? ' · 可编辑' : ' · 只读') : '在左边点一层';
  }

  // ---------------- 渲染：图层树 ----------------
  function renderTree() {
    const tree = $('#psLayerTree');
    const count = $('#psLayerCount');
    if (!tree) return;
    tree.textContent = '';
    if (!state.document) {
      tree.appendChild(el('p', 'ps-hint', '还没有读到文档。'));
      if (count) count.textContent = '还没读到文档';
      return;
    }
    if (!state.layers.length) {
      tree.appendChild(el('p', 'ps-hint', '这份文档里没有读到图层。'));
      if (count) count.textContent = '0 个图层';
      return;
    }
    const fragment = document.createDocumentFragment();
    state.layers.forEach(function (layer) {
      const row = el('div', 'ps-layer-row');
      if (layer.id === state.selectedId) row.classList.add('is-selected');
      if (layer.type === 'group') row.classList.add('is-group');
      if (layer.visible === false) row.classList.add('is-dim');
      // depth 是缩进层级（0 = 顶层）：组里的图层要缩进去才看得懂层级
      row.style.paddingLeft = (8 + Math.max(0, layer.depth) * 14) + 'px';
      row.setAttribute('data-layer-id', layer.id);
      const notes = [];
      notes.push(typeLabel(layer.type));
      notes.push('不透明度 ' + Math.round(layer.opacity) + '%');
      notes.push(layer.blendMode || '正常');
      if (!layerEditable(layer)) notes.push('只读：不能替换 / 拖动');
      if (layer.type === 'group') notes.push('组要在 PS 里展开，选中组里的图层');
      row.title = layer.name + ' · ' + notes.join(' · ');

      // 可见性小圆点：只做展示（真要改可见性得写 PS，不在这一版的按钮范围内）
      const vis = el('span', 'ps-layer-vis' + (layer.visible === false ? ' off' : ''), layer.visible === false ? '○' : '●');
      vis.title = layer.visible === false ? '这一层在 PS 里是隐藏的' : '可见';
      const icon = el('span', 'ps-layer-type', TYPE_ICON[layer.type] || TYPE_ICON.other);
      const name = el('span', 'ps-layer-name', layer.name);
      const opacity = el('span', 'ps-layer-op', Math.round(layer.opacity) + '%');
      row.appendChild(vis);
      row.appendChild(icon);
      row.appendChild(name);
      row.appendChild(opacity);
      row.addEventListener('click', function () {
        selectLayer(layer.id);
      });
      fragment.appendChild(row);
    });
    tree.appendChild(fragment);
    if (count) {
      count.textContent = state.layers.length + ' 个图层' + (state.selected ? ' · 已选 ' + state.selected.name : '');
    }
  }

  // ---------------- 渲染：画布 ----------------
  function computeZoom(doc) {
    const wrap = $('#psStageWrap');
    const width = Math.max(240, (wrap ? wrap.clientWidth : 900) - 44);
    const height = Math.max(240, (wrap ? wrap.clientHeight : 520) - 44);
    // 长边适配：只缩小不放大（放大看没有意义，还容易糊）
    const raw = Math.min(width / doc.width, height / doc.height, 1);
    return Math.max(0.02, Math.round(raw * 1000) / 1000);
  }

  /*
   * 图层图只认服务端给的 imageUrl：真实后端是 /api/ps/layer-image?k=<32 位缓存键>，
   * 缓存键里含 bounds 和代次，改完位置必须重新 inspect 才能拿到新键（见 reloadAfterWrite）。
   * 没有 imageUrl 的层（组 / 调整层 / 写操作的回包）就是没有图，
   * 不要再自己拼 /layer-image?document=&layer= —— 真实路由只认 ?k=，拼出来只会 404。
   */
  function layerSrc(layer) {
    return layer && layer.imageUrl ? layer.imageUrl : '';
  }

  function buildLayerImg(layer, src) {
    const img = document.createElement('img');
    const zoom = state.zoom;
    const box = layer.bounds;
    img.className = 'ps-layer-img';
    img.alt = layer.name || '图层';
    img.draggable = false;
    img.setAttribute('data-layer-id', layer.id);
    img.style.opacity = String(clamp(layer.opacity / 100, 0, 1));
    // PS 混合模式（中文名，或 mock 后端给的英文常量）→ CSS；映射不上就 normal
    img.style.mixBlendMode = blendModeCss(layer.blendMode);
    // 演示后端给的是原始素材（1920×1080 的照片塞进 600×460 的 bounds），
    // 直接拉伸会变形；cover 对「图正好等于 bounds」的真实后端图层没有任何影响
    img.style.objectFit = 'cover';
    // 契约有两种说法：整张文档大小的透明 PNG，或按图层裁剪的小图。先按 bounds 摆，
    // load 之后看图的实际像素再决定要不要改成整张文档大小（见 fitLayerImg）。
    img.style.left = Math.round(box[0] * zoom) + 'px';
    img.style.top = Math.round(box[1] * zoom) + 'px';
    img.style.width = Math.max(1, Math.round((box[2] - box[0]) * zoom)) + 'px';
    img.style.height = Math.max(1, Math.round((box[3] - box[1]) * zoom)) + 'px';
    img.addEventListener('pointerdown', onLayerPointerDown);
    img.addEventListener('pointermove', onLayerPointerMove);
    img.addEventListener('pointerup', onLayerPointerUp);
    img.addEventListener('pointercancel', onLayerPointerCancel);
    img.addEventListener('load', function () {
      fitLayerImg(img, layer);
    }, { once: true });
    img.addEventListener('error', function () {
      imageFailures += 1;
      console.warn('[ps] 图层预览图加载失败：', layer.name, src);
      if (imageFailures === 1) {
        setStatus('有图层的预览图没取到（第一张是「' + layer.name + '」）。/api/ps/layer-image 可能还没实现，或 v 过期了；点顶栏「刷新」重试。', 'warn');
      }
    }, { once: true });
    img.src = src;
    return img;
  }

  /*
   * 契约说 layer-image 返回「透明底、画布=文档尺寸」的 PNG：那样图层位置已经画在图里了，
   * 元素就该铺满整张文档，否则会被 bounds 挤变形。但如果服务端给的是按 bounds 裁剪的小图，
   * 按文档大小铺就会错位。两种都能吃：像素数≈文档尺寸就铺满，否则按 bounds 摆。
   */
  function fitLayerImg(img, layer) {
    const doc = state.document;
    if (!doc || !doc.width || !doc.height || !img || !img.naturalWidth) return;
    const zoom = state.zoom;
    const box = layer.bounds;
    const docSized = Math.abs(img.naturalWidth - doc.width) <= 2 && Math.abs(img.naturalHeight - doc.height) <= 2;
    if (!docSized) {
      img.removeAttribute('data-doc-sized');
      img.style.clipPath = '';
      img.style.left = Math.round(box[0] * zoom) + 'px';
      img.style.top = Math.round(box[1] * zoom) + 'px';
      img.style.width = Math.max(1, Math.round((box[2] - box[0]) * zoom)) + 'px';
      img.style.height = Math.max(1, Math.round((box[3] - box[1]) * zoom)) + 'px';
      return;
    }
    img.setAttribute('data-doc-sized', '1');
    img.style.left = '0px';
    img.style.top = '0px';
    img.style.width = Math.round(doc.width * zoom) + 'px';
    img.style.height = Math.round(doc.height * zoom) + 'px';
    // 命中区域裁到图层 bounds：整张透明图如果全接指针，会把下面所有层都挡住
    const top = pct((box[1] / doc.height) * 100);
    const right = pct(((doc.width - box[2]) / doc.width) * 100);
    const bottom = pct(((doc.height - box[3]) / doc.height) * 100);
    const left = pct((box[0] / doc.width) * 100);
    img.style.clipPath = 'inset(' + top + '% ' + right + '% ' + bottom + '% ' + left + '%)';
  }

  function buildSelectionBox() {
    const box = el('div', 'ps-sel-box hidden');
    box.id = 'psSelBox';
    return box;
  }

  function buildHandle() {
    const handle = el('div', 'ps-handle hidden');
    handle.id = 'psHandle';
    handle.title = '按住拖动缩放图层，松手才提交';
    handle.style.transform = 'translate(-50%, -50%)';
    handle.addEventListener('pointerdown', onHandlePointerDown);
    handle.addEventListener('pointermove', onHandlePointerMove);
    handle.addEventListener('pointerup', onHandlePointerUp);
    handle.addEventListener('pointercancel', onHandlePointerCancel);
    return handle;
  }

  function renderCanvas() {
    const stage = $('#psStage');
    const empty = $('#psCanvasEmpty');
    const badge = $('#psZoomBadge');
    if (!stage) return;
    const doc = state.document;
    imageFailures = 0;
    if (!doc || !(doc.width > 0) || !(doc.height > 0)) {
      stage.textContent = '';
      stage.classList.add('hidden');
      if (empty) {
        empty.classList.remove('hidden');
        empty.innerHTML = state.available
          ? 'Photoshop 里还没有打开的文档。<br />用顶栏「打开 PSD」填一份 .psd 的绝对路径，或直接在 PS 里打开再点「刷新」。'
          : 'Photoshop 还没连上。<br />按上面的引导把 PS 打开，或改用 <b>AH_PS=mock</b> 起服务。';
      }
      if (badge) badge.textContent = '—';
      return;
    }
    if (empty) empty.classList.add('hidden');
    stage.classList.remove('hidden');
    const zoom = computeZoom(doc);
    state.zoom = zoom;
    stage.style.width = Math.round(doc.width * zoom) + 'px';
    stage.style.height = Math.round(doc.height * zoom) + 'px';
    if (badge) badge.textContent = Math.round(zoom * 100) + '%';
    stage.textContent = '';

    // layers 是 PS 堆栈顺序（顶层在前），DOM 里后插的盖住前面的，所以倒着插
    const ordered = state.layers.slice().reverse();
    ordered.forEach(function (layer) {
      if (!layer || layer.type === 'group') return;   // 组没有自己的像素
      if (layer.visible === false) return;            // 隐藏层不画
      if (layer.hasImage === false) return;           // 文字层/空层可能没有导出图
      const src = layerSrc(layer);
      if (!src) return;
      stage.appendChild(buildLayerImg(layer, src));
    });
    stage.appendChild(buildSelectionBox());
    stage.appendChild(buildHandle());
    renderSelection();
  }

  // 选中态只改 class + 选中框，不重建画布：重建会让所有图层图重新请求一遍
  function renderSelection() {
    const stage = $('#psStage');
    if (stage) {
      Array.prototype.forEach.call(stage.querySelectorAll('.ps-layer-img'), function (img) {
        img.classList.toggle('is-selected', img.getAttribute('data-layer-id') === state.selectedId);
      });
    }
    const tree = $('#psLayerTree');
    if (tree) {
      Array.prototype.forEach.call(tree.querySelectorAll('.ps-layer-row'), function (row) {
        row.classList.toggle('is-selected', row.getAttribute('data-layer-id') === state.selectedId);
      });
    }
    placeSelection(null);
    renderSelectedKpi();
    const count = $('#psLayerCount');
    if (count && state.document) {
      count.textContent = state.layers.length + ' 个图层' + (state.selected ? ' · 已选 ' + state.selected.name : '');
    }
  }

  /*
   * 选中框和缩放手柄的位置全靠文档坐标算（bounds × zoom），不读 <img> 的 offset：
   * 整张文档大小的图层图元素铺满画布，它的盒子跟图层实际范围不是一回事。
   * extra.drag = 正在拖的像素偏移；extra.k = 正在缩放的倍率（锚点固定在左上角）。
   */
  function placeSelection(extra) {
    const box = $('#psSelBox');
    const handle = $('#psHandle');
    if (!box || !handle) return;
    const layer = state.selected;
    const doc = state.document;
    const show = !!(layer && doc && layer.visible !== false);
    box.classList.toggle('hidden', !show);
    handle.classList.toggle('hidden', !show || !layerEditable(layer));
    if (!show) return;
    const zoom = state.zoom || 1;
    const bounds = layer.bounds;
    let left = bounds[0] * zoom;
    let top = bounds[1] * zoom;
    let width = Math.max(1, (bounds[2] - bounds[0]) * zoom);
    let height = Math.max(1, (bounds[3] - bounds[1]) * zoom);
    if (extra && extra.drag) {
      left += extra.drag.dx;
      top += extra.drag.dy;
    }
    if (extra && extra.k) {
      width *= extra.k;
      height *= extra.k;
    }
    box.style.left = Math.round(left) + 'px';
    box.style.top = Math.round(top) + 'px';
    box.style.width = Math.round(width) + 'px';
    box.style.height = Math.round(height) + 'px';
    // 手柄中心压在右下角（transform: translate(-50%,-50%) 在 buildHandle 里设了）
    handle.style.left = Math.round(left + width) + 'px';
    handle.style.top = Math.round(top + height) + 'px';
  }

  // ---------------- 渲染：右侧属性面板 ----------------
  function addKv(host, label, value) {
    host.appendChild(el('b', '', label));
    host.appendChild(el('span', '', value));
  }

  function buildSizeForm(layer) {
    const bounds = layer.bounds;
    const wrap = el('div');
    const form = el('div', 'ps-form');
    form.appendChild(el('span', 'ps-form-label', '精确尺寸（像素，左上角不动）'));
    const widthInput = document.createElement('input');
    widthInput.id = 'psW';
    widthInput.type = 'number';
    widthInput.min = '1';
    widthInput.step = '1';
    widthInput.value = String(Math.max(1, bounds[2] - bounds[0]));
    widthInput.setAttribute('aria-label', '目标宽度');
    const times = el('span', 'ps-times', '×');
    const heightInput = document.createElement('input');
    heightInput.id = 'psH';
    heightInput.type = 'number';
    heightInput.min = '1';
    heightInput.step = '1';
    heightInput.value = String(Math.max(1, bounds[3] - bounds[1]));
    heightInput.setAttribute('aria-label', '目标高度');
    const applyBtn = el('button', 'btn btn-ghost btn-sm', '应用');
    applyBtn.type = 'button';
    applyBtn.id = 'psApplySize';
    applyBtn.title = '按目标像素改这个图层的大小';
    applyBtn.addEventListener('click', function () {
      applyExactSize();
    });
    form.appendChild(widthInput);
    form.appendChild(times);
    form.appendChild(heightInput);
    form.appendChild(applyBtn);
    const note = el('p', 'ps-hint', '提交到 /api/ps/transform-layer 的 width / height（目标像素，锚在左上角）。等比缩小也可以直接拖画布右下角的手柄。');
    wrap.appendChild(form);
    wrap.appendChild(note);
    return wrap;
  }

  function buildTextForm(layer) {
    const form = el('form', 'ps-replace ps-text-form');
    const label = el('label', 'ps-sub-title', '替换文字');
    label.htmlFor = 'psLayerText';
    const input = el('textarea');
    input.id = 'psLayerText';
    input.rows = 4;
    input.value = layer.text;
    input.addEventListener('input', updateActions);
    const submit = el('button', 'btn btn-primary btn-sm btn-block', '应用文字');
    submit.id = 'psApplyText';
    submit.type = 'submit';
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      applyLayerText(layer, input.value);
    });
    form.append(label, input, submit);
    return form;
  }

  function renderInspector() {
    const host = $('#psProps');
    const hint = $('#psSelHint');
    if (!host) return;
    host.textContent = '';
    const layer = state.selected;
    $('#psReplaceImage').classList.toggle('hidden', layer && layer.type === 'text');
    if (!layer) {
      if (hint) hint.textContent = '在左边点一层';
      host.appendChild(el('p', 'ps-hint', '选中一层后，这里会显示它的位置、尺寸、不透明度和混合模式。'));
      updateActions();
      return;
    }
    if (hint) hint.textContent = layer.name + ' · ' + typeLabel(layer.type);
    const bounds = layer.bounds;
    const kv = el('div', 'ps-kv');
    addKv(kv, '类型', typeLabel(layer.type));
    addKv(kv, '位置', bounds[0] + ', ' + bounds[1]);
    addKv(kv, '尺寸', (bounds[2] - bounds[0]) + ' × ' + (bounds[3] - bounds[1]));
    addKv(kv, '不透明度', Math.round(layer.opacity) + '%');
    // mock 后端回的是英文常量（NORMAL），真实后端回中文名（正常）：统一显示中文
    addKv(kv, '混合模式', blendLabel(layer.blendMode) || layer.blendMode || '正常');
    addKv(kv, '图层 ID', layer.id);
    host.appendChild(kv);
    if (layer.type === 'text') {
      if (layer.textLocked) {
        host.appendChild(el('p', 'ps-hint', '文字图层已锁定。请在 Photoshop 解锁后刷新。'));
      } else if (state.backend !== 'photoshop' || typeof layer.text !== 'string') {
        host.appendChild(el('p', 'ps-hint', '无法读取该图层的文字。'));
      } else {
        host.appendChild(buildTextForm(layer));
      }
    } else if (layerEditable(layer)) {
      addKv(kv, '可编辑', '能替换、能拖动');
      host.appendChild(buildSizeForm(layer));
    } else {
      addKv(kv, '可编辑', '只读');
    }
    updateActions();
  }

  // 右侧「替换选中层图片」区域可用性 + 原因说明
  function replaceHint() {
    if (!state.available) return 'Photoshop 还没连上，先按上面的引导处理。';
    if (!state.document) return '先打开一份文档。';
    const layer = state.selected;
    if (!layer) return '先选一个图层。';
    if (!layerEditable(layer)) {
      if (layer.type === 'group') return '「' + layer.name + '」是图层组，不能直接换图：在 PS 里展开它，选中组里的图层。';
      if (layer.type === 'adjustment') return '「' + layer.name + '」是调整图层（曲线/色阶之类），本身没有像素，换不了图：在 PS 里把它转成普通层或删掉。';
      return '「' + layer.name + '」是只读层（多半是背景层），要先在 PS 里双击转成普通层。';
    }
    if (layer.visible === false) return '目标：「' + layer.name + '」（这一层在 PS 里是隐藏的，换完要自己点开眼睛）。';
    return '目标：「' + layer.name + '」。选好图片后会提交到 /api/ps/replace-layer。';
  }

  function updateActions() {
    const busy = !!state.busy;
    const hasDoc = !!(state.available && state.document);
    const editable = !!(hasDoc && state.selected && layerEditable(state.selected));
    setDisabled('#psRefresh', busy);
    setDisabled('#psDocSelect', busy);
    setDisabled('#psReload', busy || !hasDoc);
    setDisabled('#psExport', busy || !hasDoc);
    setDisabled('#psOpenRun', busy);
    setDisabled('#psRetry', busy);
    // 引导卡上的「切到模拟模式 / 自动启动 PS」和顶栏的「退出模拟」都是写操作，忙时一起禁掉
    setDisabled('#psMockToggle', busy);
    setDisabled('#psMockOff', busy);
    setDisabled('#psLaunch', busy);
    setDisabled('#psReplacePick', busy || !editable);
    setDisabled('#psReplacePath', busy || !editable);
    setDisabled('#psImagePath', busy || !editable);
    setDisabled('#psFit', busy || !editable);
    setDisabled('#psAlign', busy || !editable);
    setDisabled('#psW', busy || !editable);
    setDisabled('#psH', busy || !editable);
    setDisabled('#psApplySize', busy || !editable);
    const textInput = $('#psLayerText');
    if (textInput) {
      textInput.disabled = busy;
      setDisabled('#psApplyText', busy || textInput.value === state.selected.text);
    }
    const why = $('#psReplaceWhy');
    if (why) why.textContent = replaceHint();
    const pick = $('#psReplacePick');
    if (pick) pick.textContent = editable ? '选择图片替换「' + state.selected.name + '」' : '选择图片…';
  }

  function renderAll() {
    renderStatusBar();
    renderKpis();
    renderTree();
    renderCanvas();
    renderInspector();
  }

  // ---------------- 选中 ----------------
  function selectLayer(id) {
    const layer = findLayer(id);
    if (!layer) return;
    state.selectedId = layer.id;
    state.selected = layer;
    renderTree();
    renderSelection();
    renderInspector();
  }

  function clearSelection() {
    state.selectedId = '';
    state.selected = null;
    renderTree();
    renderSelection();
    renderInspector();
  }

  // ---------------- 拖动：pointerdown / move / up ----------------
  /*
   * 关键取舍：pointermove 期间只改 CSS（left/top），绝不发请求。
   * 一次 move-layer 在 PS 里要几百毫秒，边拖边发会排一长队请求，手感直接废掉。
   * 松手才换算成文档坐标提交，失败再回滚（重渲染 = 回到服务端的 bounds）。
   */
  function onLayerPointerDown(ev) {
    if (ev.isPrimary === false) return;
    if (state.busy) return;
    const img = ev.currentTarget;
    const layer = findLayer(img.getAttribute('data-layer-id'));
    if (!layer) return;
    selectLayer(layer.id);
    if (!layerEditable(layer)) {
      setStatus('「' + layer.name + '」不可拖动（组或只读层）。', 'warn');
      return;
    }
    const bounds = layer.bounds;
    drag = {
      img: img,
      layer: layer,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      dx: 0,
      dy: 0,
      moved: false,
      bounds: bounds.slice(),
      originLeft: img.offsetLeft,
      originTop: img.offsetTop,
    };
    img.classList.add('is-dragging');
    try {
      img.setPointerCapture(ev.pointerId);
    } catch (err) {
      console.warn('[ps] setPointerCapture 失败，改用冒泡事件：', err);
    }
    ev.preventDefault();
    ev.stopPropagation();
  }

  function onLayerPointerMove(ev) {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const dx = ev.clientX - drag.startX;
    const dy = ev.clientY - drag.startY;
    // 3px 以内当作点击，避免手抖变成一次「移动 0px」的废请求
    if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    drag.moved = true;
    drag.dx = dx;
    drag.dy = dy;
    drag.img.style.left = (drag.originLeft + dx) + 'px';
    drag.img.style.top = (drag.originTop + dy) + 'px';
    placeSelection({ drag: drag });
    setStatus('拖动中：' + Math.round(dx) + ', ' + Math.round(dy) + ' 像素（松手才提交）。', '');
  }

  function onLayerPointerUp(ev) {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const ctx = drag;
    drag = null;
    ctx.img.classList.remove('is-dragging');
    try {
      ctx.img.releasePointerCapture(ev.pointerId);
    } catch (err) { /* 指针已经释放了，忽略 */ }
    if (!ctx.moved) {
      placeSelection(null);
      setStatus('已选中「' + ctx.layer.name + '」。', '');
      return;
    }
    const zoom = state.zoom || 1;
    // 屏幕像素 → 文档像素，取整：PS 的 bounds 是整数，带小数会被它自己抹掉，不如先取整
    const x = Math.round(ctx.bounds[0] + ctx.dx / zoom);
    const y = Math.round(ctx.bounds[1] + ctx.dy / zoom);
    commitMove(ctx.layer, x, y);
  }

  function onLayerPointerCancel() {
    if (!drag) return;
    drag = null;
    renderCanvas();
    setStatus('拖动被打断（指针离开了窗口），位置没有提交。', 'warn');
  }

  async function commitMove(layer, x, y) {
    if (state.busy) {
      renderCanvas();
      setStatus('上一个操作还没结束，这次拖动没有提交。', 'warn');
      return;
    }
    state.busy = true;
    updateActions();
    setStatus('正在提交「' + layer.name + '」的新位置（' + x + ', ' + y + '）…', '');
    try {
      await apiFetch('/move-layer', {
        method: 'POST',
        body: { document: docIndex(), layer: layer.id, x: x, y: y },
      });
      // 回包带 stale:true：图层图的缓存键变了，必须重新 inspect 才拿得到新 ?k=
      await reloadAfterWrite('已提交：「' + layer.name + '」移到 (' + x + ', ' + y + ')。');
      toast('位置已提交', 'ok');
    } catch (err) {
      reportError('移动', err);
    } finally {
      state.busy = false;
      // 不管成功失败都重渲染：成功拿服务端的 bounds，失败就是回滚（用没被改过的 state.layers）
      renderAll();
    }
  }

  // ---------------- 缩放：右下角手柄 ----------------
  function selectedImg() {
    const stage = $('#psStage');
    if (!stage || !state.selectedId) return null;
    const nodes = stage.querySelectorAll('.ps-layer-img');
    for (let i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getAttribute('data-layer-id') === state.selectedId) return nodes[i];
    }
    return null;
  }

  function onHandlePointerDown(ev) {
    if (ev.isPrimary === false) return;
    if (state.busy) return;
    const layer = state.selected;
    if (!layer || !layerEditable(layer)) return;
    const img = selectedImg();
    if (!img) {
      setStatus('这一层没有可缩放的预览图。', 'warn');
      return;
    }
    const bounds = layer.bounds;
    const zoom = state.zoom || 1;
    const widthPx = Math.max(4, (bounds[2] - bounds[0]) * zoom);
    resize = {
      layer: layer,
      img: img,
      pointerId: ev.pointerId,
      startX: ev.clientX,
      widthPx: widthPx,
      heightPx: Math.max(4, (bounds[3] - bounds[1]) * zoom),
      bounds: bounds.slice(),
      k: 1,
      docSized: img.getAttribute('data-doc-sized') === '1',
    };
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch (err) {
      console.warn('[ps] 缩放手柄 setPointerCapture 失败：', err);
    }
    ev.preventDefault();
    ev.stopPropagation();
  }

  function onHandlePointerMove(ev) {
    if (!resize || ev.pointerId !== resize.pointerId) return;
    // 只按水平位移算倍率：右下角手柄的对角线方向不好判，横向拖动最直观
    const k = clamp(1 + (ev.clientX - resize.startX) / resize.widthPx, 0.05, 20);
    resize.k = k;
    const img = resize.img;
    const doc = state.document;
    const bounds = resize.bounds;
    if (resize.docSized && doc && doc.width && doc.height) {
      // 整张文档大小的图：绕「图层左上角在图里的位置」缩放，视觉上才是绕图层左上角
      img.style.transformOrigin = (bounds[0] / doc.width * 100) + '% ' + (bounds[1] / doc.height * 100) + '%';
    } else {
      img.style.transformOrigin = '0% 0%';
    }
    img.style.transform = 'scale(' + k + ')';
    placeSelection({ k: k });
    const wInput = $('#psW');
    const hInput = $('#psH');
    if (wInput) wInput.value = String(Math.max(1, Math.round((bounds[2] - bounds[0]) * k)));
    if (hInput) hInput.value = String(Math.max(1, Math.round((bounds[3] - bounds[1]) * k)));
    setStatus('缩放中：' + Math.round(k * 100) + '%（松手才提交）。', '');
  }

  function onHandlePointerUp(ev) {
    if (!resize || ev.pointerId !== resize.pointerId) return;
    const ctx = resize;
    resize = null;
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch (err) { /* 忽略 */ }
    const percent = Math.round(ctx.k * 10000) / 100;
    if (Math.abs(percent - 100) < 0.5) {
      renderCanvas();
      setStatus('缩放幅度太小（' + percent + '%），没有提交。', 'warn');
      return;
    }
    commitScale(ctx.layer, percent);
  }

  function onHandlePointerCancel() {
    if (!resize) return;
    resize = null;
    renderCanvas();
    setStatus('缩放被打断，没有提交。', 'warn');
  }

  /*
   * 写操作（移动 / 缩放 / 换图）都会让服务端回 stale:true：图层图的缓存键里含 bounds 和代次，
   * 旧键照样能取到旧内容，只给 <img> 的 URL 加个 v= 是没用的。
   * 所以这里不自己改本地 state，而是重新 inspect 一遍：位置、尺寸、新的 ?k= 一次拿全，
   * 也顺便验证服务端到底认没认这次修改。
   */
  async function reloadAfterWrite(message) {
    const loaded = await loadLayers({ quiet: true });
    if (!loaded) {
      setStatus(message + '（但图层图没能刷新，点顶栏「刷新」再看一次）', 'warn');
      return;
    }
    setStatus(message, 'good');
  }

  async function applyLayerText(layer, text) {
    if (state.busy || state.selected !== layer || !state.document || text === layer.text) return;
    state.busy = true;
    updateActions();
    setStatus('正在更新「' + layer.name + '」的文字…', '');
    try {
      await apiFetch('/replace-text', {
        method: 'POST',
        body: { document: docIndex(), documentId: state.document.id, layer: layer.id, text, expectedText: layer.text },
      });
      await reloadAfterWrite('已提交：「' + layer.name + '」的文字已更新。');
    } catch (err) {
      reportError('替换文字', err);
    } finally {
      state.busy = false;
      updateActions();
    }
  }

  async function commitScale(layer, percent) {
    if (state.busy) {
      renderCanvas();
      setStatus('上一个操作还没结束，这次缩放没有提交。', 'warn');
      return;
    }
    state.busy = true;
    updateActions();
    setStatus('正在把「' + layer.name + '」缩放到 ' + percent + '%…', '');
    try {
      await apiFetch('/transform-layer', {
        method: 'POST',
        body: { document: docIndex(), layer: layer.id, scale: percent },
      });
      await reloadAfterWrite('已提交：「' + layer.name + '」缩放 ' + percent + '%（相对缩放前）。');
      toast('缩放已提交', 'ok');
    } catch (err) {
      reportError('缩放', err);
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  // 顶栏/属性面板里的精确宽高：走契约里 transform-layer 的 width/height 分支
  async function applyExactSize() {
    const layer = state.selected;
    const doc = state.document;
    if (!layer || !doc) {
      setStatus('先选一个图层。', 'warn');
      return;
    }
    if (!layerEditable(layer)) {
      setStatus('「' + layer.name + '」不可编辑。', 'warn');
      return;
    }
    if (state.busy) return;
    const widthNode = $('#psW');
    const heightNode = $('#psH');
    const width = Math.round(Number(widthNode ? widthNode.value : 0));
    const height = Math.round(Number(heightNode ? heightNode.value : 0));
    if (!(width > 0) || !(height > 0)) {
      setStatus('宽高要填大于 0 的整数像素。', 'warn');
      return;
    }
    const bounds = layer.bounds;
    if (width === bounds[2] - bounds[0] && height === bounds[3] - bounds[1]) {
      setStatus('宽高没变，不用提交。', 'warn');
      return;
    }
    state.busy = true;
    updateActions();
    setStatus('正在把「' + layer.name + '」改成 ' + width + ' × ' + height + ' 像素…', '');
    try {
      await apiFetch('/transform-layer', {
        method: 'POST',
        body: { document: docIndex(), layer: layer.id, width: width, height: height },
      });
      await reloadAfterWrite('已提交：「' + layer.name + '」现在是 ' + width + ' × ' + height + ' 像素。');
      toast('尺寸已提交', 'ok');
    } catch (err) {
      reportError('改尺寸', err);
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  // ---------------- 替换图片 ----------------
  /*
   * 图片要先送到服务端、拿回一条「关掉页面也还在」的绝对路径，Photoshop 才置入得进来。
   * POST /api/ps/upload 就是干这个的：落 data/ps/inputs/，响应里直接回 path。
   * 注意别用 /api/distribute/preview 那种分发口：uploadLifecycle 会在响应结束后 unlink
   * （实测 800ms 内就没了），拿到的路径是死的——所以这里只有「上传成功」和「让用户手填」两条路。
   */
  async function resolveImagePath(file) {
    // 1) 个别壳（Electron/CEF）里 File 对象自带磁盘路径，能直接用
    if (file && typeof file.path === 'string' && file.path) return file.path;
    // 2) PS 专用上传口：文件留在 data/ps/inputs/，响应里直接给持久绝对路径
    const uploaded = await uploadToPs(file);
    if (uploaded) return uploaded;
    const dataDir = await getDataDir();
    const example = dataDir
      ? dataDir + '\\ps\\inputs\\' + file.name
      : 'C:\\素材\\' + file.name;
    throw apiError(
      '图片没能留在服务端（/api/ps/upload 没有返回路径）。'
        + '请把图片放到服务端能读到的地方（例如 ' + example + '），然后在右边「图片绝对路径」里粘贴它的完整路径，再点「用上面的路径替换」。',
      'UI_NO_UPLOAD_PATH',
      0
    );
  }

  // 专用上传口：字段名 file，回 { ok, path, name, size, url }
  async function uploadToPs(file) {
    const form = new FormData();
    form.append('file', file, file.name);
    try {
      const res = await fetch(API + '/upload', { method: 'POST', body: form });
      if (!res.ok) {
        if (res.status !== 404) {
          const text = await res.text().catch(() => '');
          console.warn('[ps] 上传失败：', res.status, text.slice(0, 200));
        }
        return '';
      }
      const json = await res.json();
      if (json && json.ok && typeof json.path === 'string' && json.path) return json.path;
      return '';
    } catch (err) {
      console.warn('[ps] 上传接口调用失败：', err);
      return '';
    }
  }

  // 拖文件到画布 / 点按钮 都走这里
  async function replaceWithFile(file) {
    if (!file) return;
    const layer = state.selected;
    if (!state.document) {
      setStatus('先打开一份文档，再拖图片进来。', 'warn');
      return;
    }
    if (!layer) {
      setStatus('先在左边选一个图层，再拖图片进来（拖进来的图会替换选中层）。', 'warn');
      return;
    }
    if (!layerEditable(layer)) {
      setStatus('「' + layer.name + '」不可编辑：组要展开选子图层，背景层要先转普通层。', 'warn');
      return;
    }
    if (!IMAGE_EXT.test(file.name)) {
      setStatus('只支持 png / jpg / webp / gif / bmp 图片，这个文件是「' + file.name + '」。', 'warn');
      toast('图片格式不支持', 'warn');
      return;
    }
    if (state.busy) {
      setStatus('上一个操作还没结束，稍等一下再替换。', 'warn');
      return;
    }
    setStatus('正在把「' + file.name + '」交给服务端…', '');
    let imagePath = '';
    try {
      imagePath = await resolveImagePath(file);
    } catch (err) {
      setStatus('替换失败：' + err.message, 'bad');
      toast('替换失败：' + err.message, 'err');
      const input = $('#psImagePath');
      if (input) {
        if (!input.value) input.value = '';
        input.focus();
      }
      return;
    }
    const input = $('#psImagePath');
    if (input) input.value = imagePath;
    await runReplace(imagePath, file.name);
  }

  async function runReplace(imagePath, sourceName) {
    const layer = state.selected;
    const doc = state.document;
    if (!layer || !doc) {
      setStatus('先选一个图层。', 'warn');
      return;
    }
    const path = String(imagePath || '').trim();
    if (!path) {
      setStatus('请先填图片在服务端的绝对路径。', 'warn');
      return;
    }
    if (state.busy) return;
    state.busy = true;
    updateActions();
    const label = sourceName || basename(path);
    setStatus('正在替换「' + layer.name + '」的图片（' + label + '）… PS 侧可能要一两秒。', '');
    try {
      const data = await apiFetch('/replace-layer', {
        method: 'POST',
        body: {
          document: docIndex(),
          layer: layer.id,
          imagePath: path,
          fit: ($('#psFit') || {}).value || 'cover',
          align: ($('#psAlign') || {}).value || 'center',
        },
        timeout: 120000,
      });
      const method = data.method ? '（' + data.method + '）' : '';
      if (data.image && data.image.path) {
        const input = $('#psImagePath');
        if (input) input.value = data.image.path;
      }
      await reloadAfterWrite('已提交：替换了「' + layer.name + '」的图片' + method + '。');
      toast('替换已提交', 'ok');
      if (data.note) console.info('[ps] replace-layer note:', data.note);
    } catch (err) {
      reportError('替换', err);
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  // ---------------- 打开 PSD / 导出 ----------------
  // templateId 是给内置演示模板用的：它没有磁盘路径，path 交给服务端会报「暂时没有可用的 PSD」
  async function openPsd(path, templateId) {
    const target = String(path || '').trim();
    const template = String(templateId || '').trim();
    if (!target && !template) {
      setStatus('先填 PSD 在服务端上的绝对路径。', 'warn');
      return;
    }
    if (state.busy) return;
    state.busy = true;
    updateActions();
    setStatus('正在让 Photoshop 打开 ' + (template ? '内置模板「' + template + '」' : target) + ' …', '');
    let openedName = '';
    try {
      const payload = template ? { templateId: template, images: false } : { path: target, images: false };
      const data = await apiFetch('/open', { method: 'POST', body: payload, timeout: 180000 });
      openedName = (data.document && (data.document.name || data.document.title))
        || basename(target) || '演示文档';
      toast('已提交打开请求', 'ok');
      const bar = $('#psOpenBar');
      if (bar) bar.classList.add('hidden');
      state.selectedId = '';
      state.selected = null;
      state.document = normalizeDoc(data.document) || state.document;
    } catch (err) {
      reportError('打开', err);
    } finally {
      state.busy = false;
      updateActions();
    }
    // 打不开就到此为止：别让 refresh 的「正在读取…」把错误提示冲掉
    if (!openedName) return;
    if (await refresh()) setStatus('已提交：已让 Photoshop 打开 ' + openedName + '。', 'good');
  }

  async function exportPng() {
    const doc = state.document;
    if (!doc) {
      setStatus('先打开一份文档再导出。', 'warn');
      return;
    }
    if (state.busy) return;
    state.busy = true;
    updateActions();
    setStatus('正在导出合成 PNG…（PS 侧要花几秒）', '');
    try {
      const data = await apiFetch('/export', {
        method: 'POST',
        body: { document: doc.index, format: 'png' },
        timeout: 180000,
      });
      const bits = [];
      if (data.width && data.height) bits.push(data.width + ' × ' + data.height);
      if (data.size || data.bytes) bits.push(Math.round((data.size || data.bytes) / 1024) + ' KB');
      setStatus('已提交：导出完成' + (bits.length ? '（' + bits.join('，') + '）' : '')
        + (data.path ? '，文件在 ' + data.path : '') + '。', 'good');
      toast('导出完成', 'ok');
      // 顶栏「导出结果」是给用户直接点开/下载的链接（服务端 /api/ps/export-file?name=…）
      const link = $('#psExportLink');
      if (link && data.url) {
        link.href = data.url;
        link.download = data.name || '';
        link.textContent = data.name || '导出结果';
        link.title = data.path || data.url;
        link.classList.remove('hidden');
      }
      const host = $('#psStatus');
      if (host && data.url) {
        const link = document.createElement('a');
        link.href = data.url;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = '打开导出的 PNG';
        host.appendChild(document.createTextNode(' '));
        host.appendChild(link);
      }
      if (host && data.path) {
        host.appendChild(document.createTextNode(' '));
        host.appendChild(el('span', 'muted-sm', data.path));
      }
    } catch (err) {
      reportError('导出', err);
    } finally {
      state.busy = false;
      updateActions();
    }
  }

  /*
   * 模板列表。真实接口回的是 { ok, backend, dir, items:[…] }（不是裸数组）；
   * 内置项 id='builtin-demo' 的 path 是空串——它由服务端现场生成，必须走 templateId 分支。
   */
  async function loadTemplates() {
    const host = $('#psTemplates');
    if (!host) return;
    host.textContent = '';
    let list = [];
    try {
      const data = await apiFetch('/templates', { timeout: 15000 });
      if (Array.isArray(data)) list = data;
      else if (Array.isArray(data.items)) list = data.items;
      else if (Array.isArray(data.templates)) list = data.templates;
    } catch (err) {
      host.appendChild(el('p', 'ps-hint', '读模板列表失败：' + err.message + '（不影响手填路径打开）'));
      return;
    }
    // 模板目录为空时也别让人没得点：内置演示模板永远可用（服务端现场生成一份）
    const items = list.length
      ? list
      : [{ id: 'builtin-demo', name: 'AccountHub 示例模板', builtin: true, width: 1200, height: 800, path: '' }];
    items.forEach(function (item) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'ps-tpl';
      card.title = item.builtin ? '点击让服务端现场生成并打开一份演示文档' : ('点击打开：' + (item.path || ''));
      const bits = [];
      if (item.width && item.height) bits.push(item.width + '×' + item.height);
      if (item.size) bits.push(Math.round(item.size / 1024) + ' KB');
      if (item.builtin) bits.push('内置');
      card.appendChild(el('b', '', item.name || basename(item.path)));
      card.appendChild(el('span', '', bits.join(' · ') || '点击打开'));
      card.appendChild(el('span', '', item.path || (item.note || '')));
      card.addEventListener('click', function () {
        openTemplate(item);
      });
      host.appendChild(card);
    });
  }

  // 内置模板没有磁盘路径：把 id 交给服务端（POST /api/ps/open {templateId}），其它模板走 path
  function openTemplate(item) {
    if (!item) return;
    if (item.builtin || item.id === 'builtin-demo') {
      openPsd('', item.id);
      return;
    }
    const input = $('#psOpenPath');
    if (input) input.value = item.path || '';
    openPsd(item.path);
  }

  // ---------------- 主流程 ----------------
  function renderUnavailable(reason) {
    state.available = false;
    state.document = null;
    state.documents = [];
    state.layers = [];
    state.selectedId = '';
    state.selected = null;
    const main = $('#psMain');
    if (main) main.classList.add('hidden');
    const guide = $('#psGuide');
    if (guide) guide.classList.remove('hidden');
    const reasonNode = $('#psGuideReason');
    if (reasonNode) reasonNode.textContent = reason || '接口说 Photoshop 现在不可用。';
    // status.hint 是服务端给的整句「下一步怎么办」建议，有就直接摆在引导卡里
    const hintNode = $('#psGuideHint');
    if (hintNode) {
      const hint = state.hint || '';
      hintNode.textContent = hint;
      hintNode.classList.toggle('hidden', !hint);
    }
    const stage = $('#psStage');
    if (stage) {
      stage.textContent = '';
      stage.classList.add('hidden');
    }
    renderStatusBar();
    renderKpis();
    updateActions();
  }

  /*
   * 读一遍图层。options.quiet = 写操作后的静默重读：
   * 那种场景下状态栏要留给「已提交：…」，不能被「已载入 N 个图层」冲掉。
   * 返回 true/false 让调用方知道这次读成功没有（写操作后刷新失败要给用户一句提示）。
   */
  async function loadLayers(options) {
    const opts = options || {};
    const doc = state.document;
    if (!doc) {
      state.layers = [];
      state.selectedId = '';
      state.selected = null;
      renderAll();
      if (!opts.quiet) {
        setStatus('Photoshop 里还没有打开的文档：用顶栏「打开 PSD」给它一个路径，或先在 PS 里打开再点「刷新」。', 'warn');
      }
      return false;
    }
    const query = '/inspect?document=' + encodeURIComponent(doc.index);
    try {
      const data = await apiFetch('/inspect?document=' + encodeURIComponent(doc.index) + '&images=false', { timeout: 90000 });
      applyInspect(data);
    } catch (err) {
      state.layers = [];
      state.selectedId = '';
      state.selected = null;
      reportError('读图层', err);
      renderAll();
      return false;
    }
    renderAll();
    const pending = Number(state.meta && state.meta.pending) || 0;
    if (pending > 0) {
      setStatus('已读取 ' + state.layers.length + ' 个图层，正在生成 ' + pending + ' 张图层预览…', '');
      try {
        const data = await apiFetch(query, { timeout: 90000 + pending * 6000 });
        applyInspect(data);
        renderAll();
      } catch (err) {
        setStatus('已读取图层，预览生成失败：' + err.message + '。可点「刷新」重试。', 'warn');
        return false;
      }
    }
    const failed = Array.isArray(state.meta && state.meta.failed) ? state.meta.failed.length : 0;
    if (!opts.quiet || failed) {
      setStatus('已载入「' + state.document.name + '」：' + state.layers.length + ' 个图层'
        + (failed ? '（' + failed + ' 张预览生成失败，可点「刷新」重试）' : '') + '。', failed ? 'warn' : 'good');
    }
    return failed === 0;
  }

  async function refresh() {
    if (state.busy) {
      setStatus('上一个操作还没结束，稍等一下再刷新。', 'warn');
      return;
    }
    state.busy = true;
    updateActions();
    setStatus('正在读取 Photoshop 连接状态…', '');
    try {
      let status = null;
      try {
        status = await apiFetch('/status', { timeout: 20000 });
      } catch (err) {
        renderUnavailable('读 /api/ps/status 失败：' + err.message);
        setStatus('连不上 PS 桥接：' + describeError(err), 'bad');
        return;
      }
      applyStatus(status);
      const main = $('#psMain');
      if (!state.available) {
        renderUnavailable(statusReason(status));
        setStatus('PS 不可用：' + statusReason(status), 'bad');
        return;
      }
      if (main) main.classList.remove('hidden');
      const guide = $('#psGuide');
      if (guide) guide.classList.add('hidden');
      renderStatusBar();
      return await loadLayers();
    } finally {
      state.busy = false;
      updateActions();
    }
  }

  // ---------------- 连接 / 模拟模式 ----------------
  /*
   * 重试连接。launch:false 是故意的：/api/ps/connect 的 launch 默认是 true（会去拉起 Photoshop），
   * 但本机 PS 常因正版校验一闪就退，反复拉只会更乱——先只挂已经开着的那个进程，
   * 真要自动启动是引导卡上单独的「自动启动 Photoshop」按钮。
   */
  async function retryConnect() {
    if (state.busy) return;
    state.busy = true;
    updateActions();
    setStatus('正在重试连接 Photoshop…', '');
    try {
      const data = await apiFetch('/connect', { method: 'POST', body: { launch: false }, timeout: 180000 });
      if (data.backend === 'mock') toast('当前是模拟模式，不需要连真实 Photoshop', 'warn');
      else toast('已连上 Photoshop', 'ok');
    } catch (err) {
      reportError('重试连接', err);
    } finally {
      state.busy = false;
      updateActions();
    }
    await refresh();
  }

  /*
   * 自动启动 Photoshop。走 /connect 的 launch:true；服务端会拉起 PS 再等 ExtendScript 挂上来，
   * 可能要几十秒（还会弹正版校验），所以超时给足 180s。
   */
  async function launchPhotoshop() {
    if (state.busy) return;
    state.busy = true;
    updateActions();
    setStatus('正在尝试启动 Photoshop…起完还要等它把 ExtendScript 脚本通道挂上。', '');
    try {
      const data = await apiFetch('/connect', { method: 'POST', body: { launch: true }, timeout: 180000 });
      toast(data.message || '已让服务端尝试启动 Photoshop', 'ok');
    } catch (err) {
      reportError('启动 Photoshop', err);
    } finally {
      state.busy = false;
      updateActions();
    }
    await refresh();
  }

  /*
   * 运行期切模拟后端：POST /api/ps/mock {enabled}（不用改环境变量、不用重启服务）。
   * 切完必须 refresh：真实后端和 mock 的图层 id 完全不是一套，不重读画布会全是错的。
   */
  async function switchMock(enabled) {
    if (state.busy) return;
    const want = enabled === true;
    state.busy = true;
    updateActions();
    setStatus(want ? '正在切到模拟后端…' : '正在退出模拟后端，回到真实 Photoshop…', '');
    try {
      await apiFetch('/mock', { method: 'POST', body: { enabled: want }, timeout: 30000 });
      toast(want ? '已切到模拟后端（虚拟文档，不写 PSD）' : '已退出模拟后端', 'ok');
    } catch (err) {
      reportError(want ? '切到模拟模式' : '退出模拟模式', err);
    } finally {
      state.busy = false;
      updateActions();
    }
    await refresh();
  }

  // ---------------- 事件绑定 ----------------
  function bindEvents() {
    const on = function (selector, type, handler) {
      const node = $(selector);
      if (node) node.addEventListener(type, handler);
    };

    on('#psRefresh', 'click', function () { refresh(); });
    on('#psReload', 'click', function () { refresh(); });
    // 「重试连接」只挂已开着的 PS；「自动启动」才让服务端去拉起 PS
    on('#psRetry', 'click', function () { retryConnect(); });
    on('#psLaunch', 'click', function () { launchPhotoshop(); });
    on('#psMockToggle', 'click', function () { switchMock(true); });
    on('#psMockOff', 'click', function () { switchMock(false); });
    on('#psExport', 'click', function () { exportPng(); });
    on('#psOpenToggle', 'click', function () {
      const bar = $('#psOpenBar');
      if (!bar) return;
      const opening = bar.classList.contains('hidden');
      bar.classList.toggle('hidden', !opening);
      if (opening) {
        loadTemplates();
        const input = $('#psOpenPath');
        if (input) input.focus();
      }
    });
    on('#psOpenCancel', 'click', function () {
      const bar = $('#psOpenBar');
      if (bar) bar.classList.add('hidden');
    });
    on('#psOpenRun', 'click', function () {
      openPsd($('#psOpenPath') ? $('#psOpenPath').value : '');
    });
    on('#psOpenPath', 'keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        openPsd($('#psOpenPath') ? $('#psOpenPath').value : '');
      }
    });

    // 文件选择：唯一入口是 openFilePicker()，change 只负责收结果
    on('#psReplacePick', 'click', function () {
      const input = $('#psFileInput');
      if (!input) return;
      if (!state.selected) {
        setStatus('先在左边选一个图层，再选图片。', 'warn');
        return;
      }
      if (!layerEditable(state.selected)) {
        setStatus('「' + state.selected.name + '」不可编辑：组要展开选子图层，背景层要先转普通层。', 'warn');
        return;
      }
      openFilePicker(input, { label: '替换图片' });
    });
    on('#psFileInput', 'change', function (ev) {
      const input = ev.currentTarget;
      const file = input.files && input.files[0];
      // 清空 value：不然连续两次选同一个文件不会触发 change
      input.value = '';
      if (file) replaceWithFile(file);
    });
    on('#psReplacePath', 'click', function () {
      const input = $('#psImagePath');
      runReplace(input ? input.value : '');
    });
    on('#psImagePath', 'keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const input = $('#psImagePath');
        runReplace(input ? input.value : '');
      }
    });

    // 文档切换
    on('#psDocSelect', 'change', function (ev) {
      const index = Number(ev.target.value);
      let picked = null;
      state.documents.forEach(function (d) {
        if (d.index === index) picked = d;
      });
      if (!picked) return;
      state.document = normalizeDoc(picked);
      state.selectedId = '';
      state.selected = null;
      state.busy = true;
      updateActions();
      loadLayers().finally(function () {
        state.busy = false;
        updateActions();
      });
    });

    // 点画布空白处取消选中（点在图层图上时被 img 的 pointerdown 拦住，不会冒到这里）
    on('#psStage', 'pointerdown', function (ev) {
      if (ev.target === ev.currentTarget) clearSelection();
    });

    // 拖文件到画布 = 替换当前选中层
    bindDropZone();
  }

  function bindDropZone() {
    const wrap = $('#psStageWrap');
    const drop = $('#psDrop');
    if (!wrap || !drop) return;
    let depth = 0;
    const hasFiles = function (ev) {
      const dt = ev.dataTransfer;
      if (!dt) return false;
      if (dt.types) {
        for (let i = 0; i < dt.types.length; i += 1) {
          if (dt.types[i] === 'Files') return true;
        }
        return false;
      }
      return !!(dt.files && dt.files.length);
    };
    const showHint = function () {
      if (!state.document) {
        drop.textContent = '先打开一份文档';
      } else if (!state.selected) {
        drop.textContent = '先在左边选一个图层，再松手';
      } else if (!layerEditable(state.selected)) {
        drop.textContent = '「' + state.selected.name + '」不可编辑';
      } else {
        drop.textContent = '松手，替换「' + state.selected.name + '」';
      }
      drop.classList.add('on');
    };
    wrap.addEventListener('dragenter', function (ev) {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      depth += 1;
      showHint();
    });
    wrap.addEventListener('dragover', function (ev) {
      if (!hasFiles(ev)) return;
      // 不 preventDefault 的话浏览器会直接打开这个文件，页面就跳走了
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    });
    wrap.addEventListener('dragleave', function () {
      depth = Math.max(0, depth - 1);
      if (!depth) drop.classList.remove('on');
    });
    wrap.addEventListener('drop', function (ev) {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      depth = 0;
      drop.classList.remove('on');
      const files = ev.dataTransfer ? ev.dataTransfer.files : null;
      if (files && files.length) replaceWithFile(files[0]);
    });
  }

  function boot() {
    bindEvents();
    renderAll();
    refresh();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
