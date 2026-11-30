'use strict';

const NAME_GROUP_DISPLAY_KEY = 'ah-name-group-display-v1';
// 未填写分组的老账号统一归入「未分组」，与卡片/筛选里的文案保持一致
const UNGROUPED_NAME = '未分组';

/* 账号管理里勾选的账号：导出主页链接、批量复制都依赖这份勾选，刷新页面后保留 */
const ACCOUNT_PICK_KEY = 'ah-account-pick-v1';
const ACCOUNT_GROUP_ORDER_KEY = 'ah-account-group-order-v1';
function readAccountGroupOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(ACCOUNT_GROUP_ORDER_KEY));
    return Array.isArray(saved) ? [...new Set(saved.filter(id => typeof id === 'string' && id))] : [];
  } catch (e) { return []; }
}
let accountGroupDrag = null;
let accountGroupRenderPending = false;
let accountGroupMerge = null;
function readPickedAccounts() {
  try {
    const saved = JSON.parse(localStorage.getItem(ACCOUNT_PICK_KEY));
    return new Set(Array.isArray(saved) ? saved.map(String) : []);
  } catch (e) { return new Set(); }
}
function readNameGroupDisplay() {
  try {
    const saved = JSON.parse(localStorage.getItem(NAME_GROUP_DISPLAY_KEY));
    return saved === 'detail' ? 'detail' : 'compact';
  } catch (e) { return 'compact'; }
}

/* 内容与流量 · 账号选择器的分组方式：
   platform = 按平台（老行为）；name = 同名跨平台的「名称分组」；custom = 创建账号时填的「自选分组」 */
const CONTENT_ACCOUNT_MODE_KEY = 'ah-content-account-mode-v1';
const CONTENT_ACCOUNT_MODES = ['platform', 'name', 'custom'];
function readContentAccountMode() {
  try {
    const saved = JSON.parse(localStorage.getItem(CONTENT_ACCOUNT_MODE_KEY));
    return CONTENT_ACCOUNT_MODES.includes(saved) ? saved : 'platform';
  } catch (e) { return 'platform'; }
}

/* 内容与流量 · 前端分页：条目动辄几千条，一次全渲染会把主线程按死。
   后端接口与数据模型都不动，全量数据仍留在 S.contents，表格只切当前页。 */
const CONTENT_PAGE_SIZE_KEY = 'ah.contentPageSize';
const CONTENT_PAGE_SIZES = [50, 100, 200];
const CONTENT_PAGE_SIZE_DEFAULT = 100;
const CONTENT_LINK_FILL_LIMIT = 20; // 每页最多自动补 20 条分享链接，避免翻页时刷爆平台接口
let contentSearchTimer = null; // 内容搜索的 debounce 定时器（#contentSearch 与 #globalSearch 共用）
function readContentsPageSize() {
  try {
    const saved = Number(localStorage.getItem(CONTENT_PAGE_SIZE_KEY));
    return CONTENT_PAGE_SIZES.includes(saved) ? saved : CONTENT_PAGE_SIZE_DEFAULT;
  } catch (e) { return CONTENT_PAGE_SIZE_DEFAULT; }
}

/* 内容与流量 · 表格维度显示：勾选=显示，只控制表格渲染。
   列宽写在这里而不是 CSS:nth-child —— 隐藏一列后序号会整体前移，按序号写的宽度会串到别的列；
   styles.css 的 th[data-col] 宽度必须与本表一致（scripts/test-content-columns.js 会逐项比对）。
   导出字段（CONTENT_CSV_FIELDS）与表格列完全独立，隐藏不影响导出。 */
const CONTENT_COLUMNS = [
  { key: 'title', label: '标题', group: 'content', width: 220 },
  { key: 'screenshot', label: '后台数据截图', group: 'content', width: 200 },
  { key: 'links', label: '作品 / 分享链接', group: 'content', width: 320 },
  { key: 'account', label: '账号', group: 'owner', width: 120 },
  { key: 'platform', label: '平台', group: 'owner', width: 92 },
  { key: 'views', label: '播放', group: 'metrics', width: 64 },
  { key: 'likes', label: '点赞', group: 'metrics', width: 64 },
  { key: 'comments', label: '评论', group: 'metrics', width: 64 },
  { key: 'shares', label: '分享', group: 'metrics', width: 64 },
  { key: 'favs', label: '收藏', group: 'metrics', width: 64 },
  { key: 'dates', label: '发布时间 / 上传时间', group: 'time', width: 132 },
  { key: 'status', label: '发布状态', group: 'time', width: 96 },
  { key: 'source', label: '来源', group: 'time', width: 84 },
];
const CONTENT_COLUMN_GROUPS = [
  { key: 'content', label: '内容' },
  { key: 'owner', label: '归属' },
  { key: 'metrics', label: '互动数据' },
  { key: 'time', label: '时间与状态' },
];
const CONTENT_COLUMN_PICK_WIDTH = 36; // 勾选列常驻（批量操作入口），不参与隐藏
const CONTENT_COLUMN_KEYS = new Set(CONTENT_COLUMNS.map(c => c.key));
const CONTENT_HIDDEN_COLUMNS_KEY = 'ah-content-hidden-columns-v1';
/* localStorage 是用户可改的：未知 key 丢掉（含常驻的 pick）；13 项全隐等于「只剩勾选框的空表」，
   按脏数据恢复全部 —— 总得给用户留一条从 UI 里点回来的路 */
function readContentHiddenColumns() {
  try {
    const saved = JSON.parse(localStorage.getItem(CONTENT_HIDDEN_COLUMNS_KEY));
    if (!Array.isArray(saved)) return new Set();
    const keys = new Set(saved.filter(k => CONTENT_COLUMN_KEYS.has(k)));
    return keys.size >= CONTENT_COLUMNS.length ? new Set() : keys;
  } catch (e) { return new Set(); }
}

/* ================= 状态 ================= */
const S = {
  meta: null,
  accounts: [],
  // 平台同步关联关系（手工维护）：{ relations, accounts }
  assoc: { relations: [], accounts: [] },
  view: 'overview',
  platformFilter: '',
  groupFilter: [], // 按创建账号时填写的「分组」筛选，可多选；空数组 = 全部分组
  accountQuery: '',
  ipGroups: [],
  ipLabels: {},
  ipCollapsed: {},
  pickedAccounts: readPickedAccounts(),
  accountGroupOrder: readAccountGroupOrder(),
  nameGroupDisplay: readNameGroupDisplay(),
  days: 30,
  contents: [],
  contentsPage: 1, // 当前页码（前端切片，筛选变化时重置为 1）
  contentsPageSize: readContentsPageSize(), // 每页条数 50/100/200，记在 localStorage
  contentsSeq: 0,
  contentsQuery: '',
  contentAccountIds: null,
  contentPlatformIds: null,
  contentAccountMode: readContentAccountMode(), // platform | name | custom
  contentAccountQuery: '', // 账号选择器里的关键词（按名称/分组查）
  contentAccountGroupIds: {}, // 当前渲染出的分组 → 组内账号 id，供整组勾选用
  contentSelected: new Set(),
  contentHiddenColumns: readContentHiddenColumns(), // 表格里隐藏的维度 key（空 Set = 全部显示）
  contentsLoading: false,
  contentsLinksPending: null, // 后台补分享链接的 Promise（不参与加载状态，测试用它等链接补完）
  contentRefreshing: false,
  contentRefreshSummary: '',
  analytics: null,
  logs: [],
  drawerId: null,
  drawerSeq: 0, // 抽屉请求序号：快速切换账号时作废迟到响应
  contentDetailSeq: 0, // 内容详情弹层请求序号，同上
  validationSeq: 0, // 自校验报告弹层请求序号，同上
  validationAccountId: null, // 当前报告对应的账号（重新自检时复用）
  newPlatform: 'douyin',
  busy: new Set(),
  identitySyncTasks: {},
  identitySyncBusy: false,
  identityPollBusy: false,
  mergeEventsSeen: new Set(),
  mergeEventsReady: false,

  // 一键分发
  /* 本次目标（upload | submit）：前台上传待确认，或虚拟屏幕全自动提交。
   * distMode（preview | fill | submit）是旧字段，仍同步写入 —— 服务端还按 mode 分支执行，
   * 草稿里也存着它，任何残留引用读到的不应是过期值。两者用 goalToMode / modeToGoal 互转。 */
  distGoal: 'upload',
  distMode: 'fill',
  distType: 'video', // video | imageText | article
  distStages: null, // 服务端 /api/distribute/preview 返回的阶段定义（唯一数据源，前端不复制顺序）
  distOverrides: {}, // { [platform]: {title, desc, topics} } 分平台微调
  distOverridesOpen: {}, // { [platform]: true } 微调面板展开状态，重渲染后保持
  distAccountIds: [],
  distAccountsReady: false,
  // 专有平台（星车场这类 HTTP 接口后台）：全局开关 + 每个平台是否勾选。
  // 服务端 /api/proprietary 是唯一数据源，前端只读；关掉后这些平台的账号从目标列表消失。
  proprietary: { enabled: true, platforms: {} },
  distAccountMode: 'name',
  distAccountQuery: '',
  // 组别 / 平台两个筛选维度都支持多选（取并集），跨维度取交集；空数组表示该维度不限。
  distAccountGroups: [],
  distAccountPlatforms: [],
  distAccountsPicked: false,
  distPreview: null,
  distShots: {}, // accountId → 最近一次执行的现场截图
  distAutoTimer: null,
  distJob: null,
  distJobId: null,
  distPollTimer: null,
  distPollSeq: 0,
  distBusy: false,
  // 刷新（= 终止本次分发）正在进行中：按钮要能连点两下不重复发请求
  distRefreshBusy: false,
  distHistory: [],

  // 素材规格校验（视频/封面）
  videoMeta: null, // { fileName,width,height,durationSec,sizeMB,source }
  coverMeta: null, // 兼容旧调用：主封面（有竖版取竖版，否则横版）
  coversMeta: { portrait: null, landscape: null }, // 两个封面槽的探测结果
  coverRoute: {}, // { [platformId]: 'portrait'|'landscape' } 人为指定封面槽位
  mediaCheck: null, // MediaSpec.validateMedia 的结果
  mediaRejected: null, // 服务端 422 返回的原始报告（被拦下的证据）
  mediaSeq: 0,
  coverReminderKey: '',
  // 新建账号：自动识别
  manualPlatformPicked: false,
  detectTimer: null,
  detectSeq: 0,
};

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

/* ================= 工具 ================= */
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return (v / 1e8).toFixed(2).replace(/\.?0+$/, '') + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(v >= 1e6 ? 0 : 1).replace(/\.0$/, '') + '万';
  return v.toLocaleString('zh-CN');
}

function fmtDate(iso, withTime) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  const p = (x) => String(x).padStart(2, '0');
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${base} ${p(d.getHours())}:${p(d.getMinutes())}` : base;
}

function ago(iso) {
  if (!iso) return '从未';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  return Math.floor(diff / 86400000) + ' 天前';
}

let lastStorageWarning = '';
function notifyStorageWarning(response) {
  const encoded = response.headers?.get('X-AccountHub-Storage-Error') || '';
  if (encoded && encoded !== lastStorageWarning) {
    let message = encoded;
    try { message = decodeURIComponent(encoded); } catch (_) {}
    toast('数据尚未保存到磁盘，请检查磁盘空间或目录权限：' + message, 'err', 12000);
  }
  lastStorageWarning = encoded;
}
// 独立脚本（如平台窗口页）走各自的 fetch 封装：从这里取同一个告警函数，
// 否则那几处写操作会把「数据没落盘」静默吞掉（用户以为存了其实没存）
window.notifyStorageWarning = notifyStorageWarning;

/* 读 JSON：服务端还在跑旧代码时，未知接口会返回 Express 的 HTML 404，
 * 直接 res.json() 只会得到一句「响应解析失败」—— 用户完全不知道该去重启服务。
 * 这里把状态码和处置建议翻译出来。 */
async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (_) {
    const hint = res.status === 404
      ? '接口不存在：服务端可能还在跑旧代码，改过 server.js / lib 后，点左下角「⟳ 重启服务」'
      : res.status === 413
        ? '请求体超过服务端大小限制'
        : '服务端返回的不是 JSON（可能是启动失败或代理错误页）';
    return { ok: false, error: 'HTTP ' + res.status + ' · ' + hint };
  }
}

async function api(path, opts = {}) {
  const res = await fetch(path, Object.assign({ headers: { 'content-type': 'application/json' } }, opts));
  notifyStorageWarning(res);
  const json = await readJson(res);
  if (!res.ok || json.ok === false) throw failWith(json, res.status);
  return json;
}

/* multipart 上传：不设置 content-type，交给浏览器带 boundary */
async function apiForm(path, formData) {
  const res = await fetch(path, { method: 'POST', body: formData });
  notifyStorageWarning(res);
  const json = await readJson(res);
  if (!res.ok || json.ok === false) throw failWith(json, res.status);
  return json;
}

/** 让调用方能拿到结构化错误（素材规格校验的 422 需要逐条展示，不能只剩一句 error） */
function failWith(json, status) {
  const err = new Error((json && (json.error || json.reason)) || '请求失败');
  err.status = status;
  err.payload = json || null;
  return err;
}

function toast(msg, type = '', durationMs) {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .3s';
    setTimeout(() => el.remove(), 320);
  }, durationMs || (type === 'err' ? 4600 : 2600));
  return el;
}

/** 平台图标：有真实图标用图片，没有则回退成色点 */
function platIcon(p, size) {
  const n = size || 14;
  if (p && p.icon) {
    return `<img class="plat-ico" src="${esc(p.icon)}" alt="" width="${n}" height="${n}" loading="lazy"/>`;
  }
  return `<span class="plat-dot" style="background:${esc((p && p.color) || '#888')};width:${n}px;height:${n}px"></span>`;
}

function platformOf(id) {
  return (S.meta && S.meta.platforms.find((p) => p.id === id)) || { name: id, color: '#888', metricLabels: {} };
}
// 跨文件取平台中文名的唯一出口：独立脚本不用再各存一份平台名表。
// 还没拿到 /api/meta（或该平台不在 meta 里）时返回 undefined，由调用方回落到本文件的兜底表。
window.platformNameOf = (id) => {
  const p = S.meta && S.meta.platforms.find((x) => x.id === id);
  return p && p.name ? p.name : undefined;
};

/* ---- 内容形态能力：某个平台能不能发视频 / 图文 / 文章 ----
   服务端 /api/meta 已把 platform.contentTypes 带出来，这里直接用；
   旧进程还没有这个字段时按 publish 配置现场判断，保证重启前页面也不会留下不能发的平台。 */
const CONTENT_TYPE_LABELS = { video: '视频', imageText: '图文', article: '文章' };
function distTypeLabel(type) {
  return CONTENT_TYPE_LABELS[type] || '视频';
}
function platformContentTypes(platformId) {
  const platform = platformOf(platformId) || {};
  if (Array.isArray(platform.contentTypes)) return platform.contentTypes;
  const pub = platform.publish || {};
  const types = [];
  if (pub.url && pub.video) types.push('video');
  if (pub.imageText && (pub.imageText.url || pub.url)) types.push('imageText');
  if (pub.article && (pub.article.url || pub.url)) types.push('article');
  return types;
}
function platformSupportsType(platformId, type) {
  return platformContentTypes(platformId).includes(type);
}

/* ================= 工具箱（星车场） ================= */
/**
 * 星车场不是主力分发平台（内部 CMS，走 HTTP API），所以不占主流程导航，
 * 入口统一收在「工具箱」里：一个本系统的直播管理页 + 三个后台页面直跳。
 */
const XC_LINKS = [
  {
    title: '星车场账号管理',
    badge: { text: '分发开关', cls: 'warn' },
    desc: '在账号管理中接入星车场、设置分发开关，并打开视频、资讯和直播管理入口。',
    href: '/#accounts',
    btn: '打开账号管理',
    primary: true,
  },
  {
    title: '直播管理',
    badge: { text: '页面操作', cls: 'ok' },
    desc: '封面与创建直播走浏览器后台页面（可在页面启用 IM），列表 / 详情 / 互动 / 上下播仍走后端接口。',
    href: '/xccqc-live.html',
    btn: '打开直播管理',
  },
  {
    title: '视频列表',
    badge: { text: '跳后台', cls: '' },
    desc: '已发布与草稿视频、播放量、评论。需要浏览器里已登录星车场后台。',
    href: 'https://admin.xccqc.net/#/video/videoList',
    btn: '打开视频列表',
  },
  {
    title: '资讯列表',
    badge: { text: '跳后台', cls: '' },
    desc: '图文资讯列表、上下架、阅读量调整。需要浏览器里已登录星车场后台。',
    href: 'https://admin.xccqc.net/#/Information/informationList',
    btn: '打开资讯列表',
  },
  {
    title: '后台管理中心',
    badge: { text: '跳后台', cls: '' },
    desc: '直接进入 admin.xccqc.net，等同日常操作入口。',
    href: 'https://admin.xccqc.net/',
    btn: '打开后台',
  },
];

function renderToolCards() {
  const grid = document.getElementById('xcToolGrid');
  if (!grid) return;
  grid.innerHTML = XC_LINKS.map((it) => `
    <div class="tool-card">
      <h3>${it.title}<span class="tool-badge ${it.badge.cls}">${it.badge.text}</span></h3>
      <p>${it.desc}</p>
      <div class="tool-actions">
        <a class="btn ${it.primary ? 'btn-primary' : 'btn-ghost'}" href="${it.href}" target="_blank" rel="noopener">${it.btn}</a>
      </div>
    </div>`).join('');
}

/* 工具箱第二组卡片：Photoshop 图层模板 + 随账号浏览器侧载的扩展。
   状态要现查（PS 是否已连接、壹伴是否就位），所以不放进静态的 XC_LINKS。
   两边的文案都来自后端，插 HTML 前一律过 esc()（上面的通用转义函数）。 */
async function loadToolsExtra() {
  const [ps, ext] = await Promise.all([
    api('/api/ps/status').catch(() => null),
    api('/api/extensions').catch(() => null),
  ]);
  return { ps, extensions: ext };
}

function renderExtraToolCards(state) {
  const ps = state.ps;
  const psGrid = document.getElementById('psToolGrid');
  if (psGrid) {
    const mock = ps && ps.backend === 'mock';
    const live = ps && ps.available && !mock;
    const badge = mock ? { text: '模拟模式', cls: 'warn' }
      : live ? { text: '已连接', cls: 'ok' }
        : { text: '未连接', cls: 'warn' };
    const desc = live
      ? `已连上 ${ps.name || 'Photoshop'} ${ps.version || ''}，当前打开 ${(ps.documents || []).length} 份文档。`
      : mock
        ? '模拟模式：用虚拟文档演示替换 / 拖动 / 导出，不写回真实 Photoshop。'
        : (ps && ps.hint) || '还没有连上本机 Photoshop，打开编辑器后会告诉你怎么办。';
    psGrid.innerHTML = `
      <div class="tool-card">
        <h3>图层模板编辑器<span class="tool-badge ${badge.cls}">${badge.text}</span></h3>
        <p>${esc(desc)}</p>
        <div class="tool-actions">
          <a class="btn btn-primary" href="/ps.html" target="_blank" rel="noopener">打开编辑器</a>
        </div>
      </div>`;
  }

  const extGrid = document.getElementById('extToolGrid');
  if (!extGrid) return;
  const items = (state.extensions && state.extensions.items) || [];
  const sessions = (state.extensions && state.extensions.sessions) || [];
  if (!items.length) {
    extGrid.innerHTML = '<div class="tool-card"><h3>没有登记扩展</h3><p>当前没有任何随账号浏览器侧载的扩展。</p></div>';
    return;
  }
  extGrid.innerHTML = items.map((it) => {
    const ready = !!(it.present && it.enabled);
    const mounted = sessions.filter((s) => (s.extensions || []).some((x) => x.id === it.id)).length;
    const desc = ready
      ? `版本 ${esc(it.version || '')}（manifest v${esc(it.manifestVersion)}），打开 ${esc((it.platforms || []).join(' / '))} 账号时随窗口加载${mounted ? `；当前有 ${mounted} 个窗口挂着它` : ''}。`
      : esc(it.error || '扩展文件缺失或版本不受支持');
    return `
      <div class="tool-card">
        <h3>${esc(it.name || it.id)}<span class="tool-badge ${ready ? 'ok' : 'warn'}">${ready ? '已就绪' : '未就绪'}</span></h3>
        <p>${desc}</p>
        <div class="tool-actions"><span class="card-sub">${esc(it.dir || '')}</span></div>
      </div>`;
  }).join('');
}

async function loadTools() {
  const setText = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };

  renderToolCards();
  setText('xcState', '检测中');
  setText('xcIdentity', '正在检测后台连接…');

  // 这两张卡片各自独立取数：任何一个接口挂了只影响它自己
  loadToolsExtra().then((state) => renderExtraToolCards(state)).catch(() => {});
  const psRefresh = document.getElementById('psRefreshBtn');
  if (psRefresh) psRefresh.onclick = () => loadTools();
  const extRefresh = document.getElementById('extRefreshBtn');
  if (extRefresh) extRefresh.onclick = () => loadTools();

  try {
    const s = await api('/api/xccqc/status');
    if (s.configured && s.identity) {
      setText('xcState', '已连接');
      setText('xcIdentity', `${String(s.identity.username || '').trim()} · ${(s.identity.roles || []).join(' / ')}`);
    } else {
      setText('xcState', '未配置');
      setText('xcIdentity', '缺少后台邮箱与密码（data/xccqc.json）');
    }
  } catch (e) {
    setText('xcState', '异常');
    setText('xcIdentity', e.message || '无法连接后台');
  }

  // 三块计数各自独立，任何一个失败只显示 —，不影响其它
  const count = async (path) => {
    try {
      const r = await api(path);
      return fmtNum(Number(r.total) || 0);
    } catch (_) {
      return '—';
    }
  };
  Promise.all([
    count('/api/xccqc/live?state=0&limit=1'),
    count('/api/xccqc/video?page=1'),
    count('/api/xccqc/news?page=1'),
  ]).then(([live, video, news]) => {
    setText('xcLiveCount', live);
    setText('xcVideoCount', video);
    setText('xcNewsCount', news);
  });
}

/* ================= 视图切换 ================= */
const VIEW_META = {
  overview: ['数据总览', '跨平台账号的流量与内容表现，一屏看完'],
  accounts: ['账号管理', '集中管理平台账号、浏览器环境与发布入口'],
  content: ['内容与流量', '按账号检索上传与发布记录，查看播放与互动数据'],
  'wechat-media': ['微信素材', '本机微信里的原图与原视频：本地解密、导出，或直接建成发布批次'],
  distribute: ['一键分发', '一份内容，按各平台规则自动适配后分发到多个账号'],
  phone: ['手机发布', 'USB 连接安卓手机，识别账号并匹配待发布内容'],
  history: ['任务历史', '查看历史发布任务、执行步骤和分享链接'],
  'ai-monitor': ['AI 发布监控', '连接模型，跟踪视频与文章任务并分析发布异常'],
  tools: ['工具箱', '非主力平台的专用工具：星车场后台直连、Photoshop 图层模板与账号浏览器扩展'],
  settings: ['环境与设置', '隔离机制、内核信息与操作日志'],
};

function setView(name) {
  // 导航里还混着指向独立页的 <a>（如「专有平台」）：没有 data-view 的直接忽略，
  // 否则会带着 undefined 走完下面所有分支，把页面切成空白再靠浏览器跳转救回来
  if (!VIEW_META[name]) return;
  if (name !== 'phone' && window.PhoneHub) window.PhoneHub.leave();
  if (!['distribute', 'history'].includes(name)) stopDistPoll();
  if (name !== 'distribute') pauseDistVideoPreview();
  S.view = name;
  if (window.AIMonitor) window.AIMonitor.setActive(name === 'ai-monitor');
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== 'view-' + name));
  $('#pageTitle').textContent = VIEW_META[name][0];
  $('#pageDesc').textContent = VIEW_META[name][1];
  if (name === 'overview') loadOverview();
  if (name === 'accounts') { renderAccounts(); loadAssociations(); window.ProprietaryAccounts?.load(); }
  if (name === 'content') {
    // 失效账号要在搜索结果里点名到「平台 · 昵称」，所以先同步一次账号登录态，
    // 别用页面打开时那份可能隔了几十分钟的缓存；拉取失败就退回缓存继续加载内容。
    loadAccounts().catch(() => {}).then(() => { if (S.view === 'content') loadContents(); });
  }
  if (name === 'wechat-media' && window.WechatMedia) window.WechatMedia.load();
  if (name === 'distribute') loadDistributeView();
  if (name === 'phone' && window.PhoneHub) window.PhoneHub.load();
  if (name === 'tools') loadTools();
  if (name === 'history') {
    loadDistHistory();
    if (S.distJobId) loadDistJob(S.distJobId, true);
  }
  if (name === 'settings') loadSettings();
}

/* ================= 总览 ================= */
async function loadOverview() {
  try {
    const a = await api('/api/analytics?days=' + S.days);
    S.analytics = a;
    renderKpis(a);
    renderTrend(a.series, a.derived);
    renderPlatforms(a.platforms);
    renderTop(a.top);
  } catch (e) {
    toast('总览数据加载失败：' + e.message, 'err');
  }
}

function renderKpis(a) {
  const t = a.totals;
  const totalPosts = S.accounts.reduce((s, x) => s + ((x.summary && x.summary.postCount) || 0), 0);
  const platCount = (a.platforms || []).length;
  const cards = [
    { label: '账号总数', value: a.accountCount, foot: `${platCount} 个平台 · ${a.running} 个浏览器运行中` },
    { label: `近 ${a.days} 天播放量`, value: fmtNum(t.views), foot: `${a.derived ? '按发布日聚合' : '按日粒度'} · 点赞 ${fmtNum(t.likes)} · 评论 ${fmtNum(t.comments)}` },
    { label: `近 ${a.days} 天新增粉丝`, value: fmtNum(t.fans), foot: '按日粒度汇总，含全部账号' },
    { label: '作品总数', value: fmtNum(totalPosts), foot: '已入库的已发布内容' },
    { label: '互动率', value: t.views ? ((t.likes + t.comments + t.shares) / t.views * 100).toFixed(2) + '%' : '—', foot: '（点赞+评论+分享）/ 播放' },
  ];

  $('#kpiRow').innerHTML = cards
    .map(
      (c) => `<div class="kpi">
        <div class="kpi-label">${esc(c.label)}</div>
        <div class="kpi-value">${esc(c.value)}</div>
        <div class="kpi-foot">${esc(c.foot)}</div>
      </div>`
    )
    .join('');
}

function renderTrend(series, derived) {
  const box = $('#trendChart');
  $('#trendSub').textContent = `近 ${S.days} 天 · 全平台播放量` + (derived ? '（按作品发布日聚合）' : '');
  if (!series || !series.length) {
    box.innerHTML = '<div class="empty"><b>暂无趋势数据</b>给账号采集数据或载入示例数据后即可看到曲线</div>';
    return;
  }
  const W = Math.max(box.clientWidth || 640, 320);
  const H = 244;
  const padL = 44, padR = 12, padT = 14, padB = 26;
  const max = Math.max(...series.map((d) => d.views), 1);
  const stepX = (W - padL - padR) / Math.max(series.length - 1, 1);
  const y = (v) => padT + (H - padT - padB) * (1 - v / max);

  const pts = series.map((d, i) => [padL + i * stepX, y(d.views)]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const area = line + ` L ${pts[pts.length - 1][0].toFixed(1)} ${H - padB} L ${pts[0][0].toFixed(1)} ${H - padB} Z`;

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((r) => {
    const v = max * r;
    const yy = y(v);
    return `<line x1="${padL}" x2="${W - padR}" y1="${yy}" y2="${yy}" stroke="#f0f2f6" stroke-width="1"/>
      <text x="${padL - 8}" y="${yy + 4}" text-anchor="end" font-size="10" fill="#9aa2b1">${fmtNum(v)}</text>`;
  });

  const xStep = Math.ceil(series.length / 6);
  const xLabels = series
    .map((d, i) =>
      i % xStep === 0 || i === series.length - 1
        ? `<text x="${padL + i * stepX}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#9aa2b1">${d.date.slice(5)}</text>`
        : ''
    )
    .join('');

  const dots = pts
    .map(
      (p, i) =>
        `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.6" fill="#fff" stroke="#2c62f6" stroke-width="1.6"><title>${series[i].date}：${fmtNum(series[i].views)}</title></circle>`
    )
    .slice(-10)
    .join('');

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <defs>
      <linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#2c62f6" stop-opacity="0.20"/>
        <stop offset="100%" stop-color="#2c62f6" stop-opacity="0.01"/>
      </linearGradient>
    </defs>
    ${ticks.join('')}
    <path d="${area}" fill="url(#gArea)"/>
    <path d="${line}" fill="none" stroke="#2c62f6" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    ${dots}
    ${xLabels}
  </svg>`;
}

function renderPlatforms(list) {
  const box = $('#platformList');
  if (!list || !list.length) {
    box.innerHTML = '<div class="empty"><b>暂无平台数据</b>新建账号后开始采集</div>';
    return;
  }
  const max = Math.max(...list.map((p) => p.views), 1);
  box.innerHTML = list
    .sort((a, b) => b.views - a.views)
    .map((row) => {
      // 统计行只含平台 ID 和指标，图标复用元信息中的本地资源。
      const p = { ...platformOf(row.platform), ...row };
      return `<div class="plat-item">
        <div class="plat-top">
          ${platIcon(p, 20)}
          <span class="plat-name">${esc(p.name)}</span>
          <span class="plat-bar"><i style="width:${Math.max(3, (p.views / max) * 100)}%;background:${esc(p.color)}"></i></span>
          <span class="plat-val">${fmtNum(p.views)}</span>
        </div>
        <div class="plat-sub">${p.accounts} 个账号 · 新增粉丝 ${fmtNum(p.fans)}</div>
      </div>`;
    })
    .join('');
}

function renderTop(rows) {
  const box = $('#topTable');
  if (!rows || !rows.length) {
    box.innerHTML = '<div class="empty"><b>暂无内容数据</b>在账号卡片上点击「采集数据」，或载入示例数据</div>';
    return;
  }
  box.innerHTML = `<table>
    <thead><tr>
      <th style="width:34%">标题</th><th>账号</th><th>平台</th><th class="num">播放</th>
      <th class="num">点赞</th><th class="num">评论</th><th class="num">互动率</th><th>发布</th>
    </tr></thead>
    <tbody>${rows
      .map((r) => {
        const p = platformOf(r.platform);
        const st = r.stats || {};
        const rate = st.views ? (((st.likes || 0) + (st.comments || 0)) / st.views * 100).toFixed(1) + '%' : '—';
        return `<tr data-content="${esc(r.id)}" class="clickable-row" tabindex="0" aria-label="查看内容详情" title="点击展开详情">
          <td class="cell-title" title="${esc(r.title)}"><button class="content-detail-link">${esc(r.title)}</button></td>
          <td><span class="link-cell" data-open-account="${esc(r.accountId)}">${esc(r.accountName)}</span></td>
          <td><span class="plat-badge">${platIcon(p, 14)}${esc(p.name)}</span></td>
          <td class="num"><b>${fmtNum(st.views)}</b></td>
          <td class="num">${fmtNum(st.likes)}</td>
          <td class="num">${fmtNum(st.comments)}</td>
          <td class="num">${rate}</td>
          <td style="color:var(--muted);font-size:12px">${fmtDate(r.publishedAt)}</td>
        </tr>`;
      })
      .join('')}</tbody></table>`;
}

/* ================= 爆款内容详情 ================= */

async function openContentDetail(id) {
  // 弹层同样有竞态：连点两条作品时，先发出的请求可能后回来，把后点的那条顶掉
  const seq = ++S.contentDetailSeq;
  const current = () => seq === S.contentDetailSeq;
  const mask = $('#detailMask');
  $('#detailBody').innerHTML = '<div class="empty">正在加载详情…</div>';
  mask.classList.remove('hidden');
  try {
    const r = await api('/api/contents/' + id);
    if (!current()) return;
    const c = r.content;
    const p = platformOf(c.platform);
    const st = c.stats || {};
    const rate = st.views ? (((st.likes || 0) + (st.comments || 0)) / st.views * 100).toFixed(1) + '%' : '—';
    const cells = [
      ['播放量', contentMetricValue(c, 'views')],
      ['点赞', contentMetricValue(c, 'likes')],
      ['评论', contentMetricValue(c, 'comments')],
      ['分享', contentMetricValue(c, 'shares')],
      ['收藏', contentMetricValue(c, 'favs')],
    ];
    $('#detailBody').innerHTML = `
      <div class="detail-top">
        <span class="plat-badge">${platIcon(p, 16)}${esc(p.name)}</span>
        <span class="link-cell" data-open-account="${esc(c.accountId)}">${esc(c.accountName)}</span>
        <span class="muted-sm">${c.publishedAt ? '发布于 ' + fmtDate(c.publishedAt, true) : c.uploadedAt ? '上传于 ' + fmtDate(c.uploadedAt, true) : ''}</span>
      </div>
      <h3 class="detail-title">${esc(c.title || '（无标题）')}</h3>
      <div class="detail-stats">${cells
        .map(([k, v]) => `<div class="detail-stat"><b>${v === '' ? '—' : fmtNum(v)}</b><span>${k}</span></div>`)
        .join('')}</div>
      <div class="detail-line">互动率（赞+评 / 播放） <b>${rate}</b></div>
      <div class="detail-line">发布状态 ${contentPublicationLabel(c)}</div>
      <div class="detail-line">数据来源 ${contentSourceLabel(c)}</div>
      <div class="detail-line">采集时间 ${c.collectedAt ? fmtDate(c.collectedAt, true) : '尚未采集'}</div>
      <div class="detail-line muted-sm">作品 ID <code>${esc(c.extId || '-')}</code></div>
      <div class="detail-actions">
        ${(c.shareUrl || c.url) ? `<a class="btn btn-sm btn-primary" href="${esc(c.shareUrl || c.url)}" target="_blank" rel="noopener">在平台打开</a>` : ''}
        ${c.shareUrl ? '<span class="muted-sm">分享链接已保存到本地</span>' : c.platform === 'channels' && (c.source !== 'distribution' || c.extId) ? `<button class="btn btn-sm btn-soft" data-share="${esc(c.id)}">取分享链接</button>` : ''}
        <button class="btn btn-sm btn-ghost" data-copy-title="${esc(c.title || '')}">复制标题</button>
      </div>`;
  } catch (e) {
    if (!current()) return;
    $('#detailBody').innerHTML = `<div class="empty"><b>加载失败</b>${esc(e.message)}</div>`;
  }
}

function closeDetail() {
  // 关闭即作废进行中的请求：否则关掉之后的迟到响应还会往已隐藏的 #detailBody 里写
  S.contentDetailSeq++;
  $('#detailMask').classList.add('hidden');
}

/**
 * 取视频号分享链接：内容表行尾按钮与内容详情弹层共用这一份逻辑
 * （原来两处各写一遍，并且都用 if (r.ok) {...} else {...} —— 而 api() 在 ok:false 时直接抛异常，
 *  else 永远进不去，用户看不到「需重新登录」之类的真实原因）。
 * 失败原因只能从 err.payload 读：failWith() 已把响应体挂在上面。
 */
async function refreshShareLink(contentId, btn, opts = {}) {
  if (!contentId) return;
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '获取中…'; }
  try {
    const r = await api('/api/contents/' + encodeURIComponent(contentId) + '/share-link', { method: 'POST', body: '{}' });
    const copied = await copyText(r.shortUrl);
    toast(copied ? '已复制分享链接：' + r.shortUrl : '已获取：' + r.shortUrl, 'ok');
    // 单行取链接后重载列表：用户可能正停在第 4 页，别把人弹回第 1 页
    if (opts.reload !== false) await loadContents({ keepPage: true });
  } catch (err) {
    const p = err.payload || {};
    const reason = p.reason || p.error || err.message || '获取失败';
    if (p.needLogin) {
      toast(reason, 'warn'); // 登录态失效：服务端的 reason 已经写明要重新扫码，别再说成「获取失败」
    } else {
      toast('获取失败：' + reason, 'err');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

/* ================= 重复账号合并提醒 ================= */
const ACCOUNT_MERGE_SEEN_KEY = 'account-hub.seen-account-merges.v1';

function rememberAccountMerge(eventId) {
  if (!eventId) return;
  S.mergeEventsSeen.add(eventId);
  try { localStorage.setItem(ACCOUNT_MERGE_SEEN_KEY, JSON.stringify(Array.from(S.mergeEventsSeen).slice(-100))); } catch (e) {}
}

function applyAccountMerge(event) {
  if (!event || !event.accountId) return;
  const mergedIds = Array.isArray(event.mergedAccountIds) ? event.mergedAccountIds : [];
  let remappedDrawer = false;
  for (const oldId of mergedIds) {
    delete S.identitySyncTasks[oldId];
    S.busy.delete(oldId);
    if (S.drawerId === oldId) { S.drawerId = event.accountId; remappedDrawer = true; }
  }
  /* 抽屉指向的账号被合并掉了：序号必须自增作废旧请求，再按新 id 重开一次，
   * 否则在 openDrawer 的第二个 await 期间合并，序号校验失败会直接 return，抽屉永远停在「加载中…」。 */
  if (remappedDrawer) {
    S.drawerSeq++;
    openDrawer(event.accountId);
  }
  if (mergedIds.length) {
    const remap = id => mergedIds.includes(id) ? event.accountId : id;
    S.distAccountIds = [...new Set(S.distAccountIds.map(remap))];
    if (S.contentAccountIds instanceof Set) S.contentAccountIds = new Set([...S.contentAccountIds].map(remap));
    else if (Array.isArray(S.contentAccountIds)) S.contentAccountIds = [...new Set(S.contentAccountIds.map(remap))];
    persistIdentitySync();
  }
}

function notifyAccountMerge(event) {
  if (!event) return false;
  applyAccountMerge(event);
  if (event.id && S.mergeEventsSeen.has(event.id)) return false;
  rememberAccountMerge(event.id);
  const platform = platformOf(event.platform).name;
  const identity = event.accountName || event.platformAccountId || '';
  toast(`这个账号已经添加过了，已自动合并${identity ? `：${platform} · ${identity}` : ''}`, 'warn');
  return true;
}

function processAccountMergeEvents(events) {
  const rows = Array.isArray(events) ? events : [];
  if (!S.mergeEventsReady) {
    try {
      const saved = JSON.parse(localStorage.getItem(ACCOUNT_MERGE_SEEN_KEY) || '[]');
      if (Array.isArray(saved)) S.mergeEventsSeen = new Set(saved.map(String));
    } catch (e) {}
    S.mergeEventsReady = true;
  }
  for (const event of rows.slice().reverse()) notifyAccountMerge(event);
}

function handleAccountMergeResponse(result) {
  if (!result || !result.duplicate) return false;
  if (result.mergeEvent) {
    notifyAccountMerge(result.mergeEvent);
    return true;
  }
  applyAccountMerge(result);
  toast(result.message || '这个账号已经添加过了，已自动合并', 'warn');
  return true;
}

/* ================= 登录态巡检 ================= */
/*
 * 视频号约 24h 掉一次线，掉线后 Cookie 还在、只有服务端 session 失效。
 * 服务端 lib/account-watch.js 定时用 authoritative 模式复核，这里只负责展示与手动触发。
 * 轮询很轻（读内存 + 本地库），但也没必要每次静默刷新都拉一遍，做 20s 节流。
 */
const WATCH_POLL_MS = 20000;

async function loadWatch(opts = {}) {
  try {
    const r = await api('/api/account-watch', { signal: AbortSignal.timeout(8000) });
    S.watch = r;
    S.watchAt = Date.now();
    renderWatch();
    return r;
  } catch (e) {
    // 老版本服务没有这个接口：静默隐藏，不要弹错误打扰
    if (!opts.silent) S.watch = null;
    return null;
  }
}

function watchIntervalText(ms) {
  const min = Math.round(Number(ms) / 60000);
  if (!min) return '—';
  if (min < 60) return `每 ${min} 分钟`;
  const h = min / 60;
  return `每 ${Number.isInteger(h) ? h : h.toFixed(1)} 小时`;
}

function renderWatch() {
  const w = S.watch;
  const bar = $('#watchBar');
  const panel = $('#watchPanel');
  const runState = $('#watchRunState');
  const runBtn = $('#btnWatchRun');
  const toggleBtn = $('#btnWatchToggle');

  if (!w || !w.ok) {
    if (bar) bar.classList.add('hidden');
    if (panel) panel.classList.add('hidden');
    return;
  }
  if (panel) panel.classList.remove('hidden');

  /* 顶部告警条：只在真有账号掉线时出现 */
  const lost = w.alerts || [];
  if (bar) {
    if (!lost.length) bar.classList.add('hidden');
    else {
      const names = lost.slice(0, 3).map((a) => `${a.platformName}·${a.nickname}`).join('、');
      bar.classList.remove('hidden');
      bar.innerHTML = `<span class="watch-bar-mark">!</span>
        <div class="watch-bar-text">
          <b>${lost.length} 个账号登录已失效</b>
          <span>${esc(names)}${lost.length > 3 ? ` 等 ${lost.length} 个` : ''} · 打开对应账号窗口重新扫码即可恢复${w.loginTtl && w.loginTtl.expiredCount ? ` · 其中 ${w.loginTtl.expiredCount} 个为满 24h 自动判失效` : ''}</span>
        </div>
        <button class="btn btn-sm btn-soft" data-watch-go="accounts">去处理</button>`;
    }
  }

  /* 账号页巡检面板 */
  const total = w.accounts.length;
  const checked = w.accounts.filter((a) => a.lastWatchAt).length;
  const last = w.lastRun;
  const summary = [
    `${watchIntervalText(w.intervalMs)}检查 ${total} 个账号`,
    w.running ? '正在巡检…' : last ? `上次 ${ago(last.at)}完成（${last.total} 个，耗时 ${Math.max(1, Math.round((last.durationMs || 0) / 1000))}s）` : `已检查 ${checked}/${total}，还没跑完一轮`,
    w.lostCount ? `${w.lostCount} 个掉线` : '暂无掉线',
    w.loginTtl && w.loginTtl.expiringCount ? `${w.loginTtl.expiringCount} 个登录即将到期` : '',
    // 已按 24h 判失效的账号已经算在 lostCount 里，这里只能写成「其中」，
    // 并列成两个独立数字会让用户以为掉线数量要加起来
    w.loginTtl && w.loginTtl.expiredCount ? `其中 ${w.loginTtl.expiredCount} 个为满 24h 自动判失效` : '',
    w.uncertainCount ? `${w.uncertainCount} 个待确认` : '',
    last && last.skipped ? `${last.skipped} 个跳过（窗口开着或发布中）` : '',
  ].filter(Boolean);
  if ($('#watchSummary')) $('#watchSummary').textContent = summary.join(' · ');
  if (runState) runState.classList.toggle('hidden', !w.running);
  if (runBtn) runBtn.disabled = !!w.running;
  if (toggleBtn) toggleBtn.textContent = w.enabled ? '暂停巡检' : '开启巡检';
}

async function runWatchNow() {
  const btn = $('#btnWatchRun');
  if (btn) btn.disabled = true;
  try {
    await api('/api/account-watch/run', { method: 'POST', body: '{}' });
    toast('巡检已开始：账号串行检查，不会抢你正开着的窗口', 'ok');
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const w = await loadWatch({ silent: true });
      if (!w) break;
      if (!w.running) {
        const n = (w.alerts || []).length;
        toast(n ? `巡检完成：${n} 个账号已掉线，需要重新扫码` : '巡检完成：全部账号在线', n ? 'warn' : 'ok');
        return;
      }
    }
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ================= 平台同步关联关系（手工维护） ================= */
/*
 * 平台侧「发布后再同步到另一个账号」的开关没有稳定的自动读取方式（每次要为一个账号
 * 开一次无头浏览器，几十个账号就是几十分钟，页面一改就失效），所以改成在这里手工登记：
 *   源账号 → 目标账号（可限定视频/图文/文章）
 * 分发时目标账号就不直接发送，等源账号发完再核验同步结果。系统不再探测平台开关。
 */
const ASSOC_TYPE_LABELS = { video: '视频', imageText: '图文', article: '文章' };

async function loadAssociations() {
  try {
    const r = await api('/api/associations', { signal: AbortSignal.timeout(8000) });
    S.assoc = { relations: Array.isArray(r.relations) ? r.relations : [], accounts: Array.isArray(r.accounts) ? r.accounts : [], error: '' };
    renderAssociations();
    return S.assoc;
  } catch (e) {
    // 读失败不能伪装成「没有关联关系」：保留上一次的数据，只在摘要里说清楚。
    // 清空会让用户以为关联全丢了，进而重新配一遍，反而制造重复同步。
    S.assoc = { relations: (S.assoc && S.assoc.relations) || [], accounts: (S.assoc && S.assoc.accounts) || [],
      error: '关联关系读取失败，请刷新页面重试' };
    renderAssociations();
    return null;
  }
}

function assocAccountLabel(id) {
  const account = ((S.assoc && S.assoc.accounts) || []).find((row) => row.id === id);
  if (!account) return '已删除账号';
  return account.nickname + ' · ' + account.platformName;
}

function renderAssociations() {
  const state = S.assoc || { relations: [], accounts: [] };
  const enabledCount = state.relations.filter((row) => row.enabled).length;
  const summary = $('#assocSummary');
  if (summary) {
    // 读失败时优先显示错误：这时候「还没有关联关系」是假象，会让人以为配置全丢了
    summary.textContent = state.error
      ? state.error + (state.relations.length ? `（下面是上次读到的 ${state.relations.length} 条）` : '')
      : state.relations.length
        ? `${state.relations.length} 条关联 · ${enabledCount} 条启用`
        : '还没有关联关系';
  }
  // 两个下拉框：重渲染时保留已选值，选中的账号被删掉才回落到第一项
  const options = state.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.nickname + ' · ' + a.platformName)}</option>`).join('');
  for (const select of [$('#assocSource'), $('#assocTarget')]) {
    if (!select) continue;
    const keep = select.value;
    select.innerHTML = options || '<option value="">没有可用账号</option>';
    if (keep && state.accounts.some((a) => a.id === keep)) select.value = keep;
  }
  const list = $('#assocList');
  if (!list) return;
  if (!state.relations.length) {
    list.innerHTML = '<div class="muted-sm">还没有关联关系。平台侧开启同步后，在这里把「源账号 → 目标账号」勾上，分发时目标账号就不会重复发送。</div>';
    return;
  }
  list.innerHTML = state.relations.map((row) => {
    const types = (row.contentTypes || []).map((type) => ASSOC_TYPE_LABELS[type] || type).join(' / ');
    return `<div data-assoc-row="${esc(row.id)}" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:6px 0;border-top:1px solid var(--line)">
      <span style="flex:1 1 260px;min-width:0">${esc(assocAccountLabel(row.sourceAccountId))} → ${esc(assocAccountLabel(row.targetAccountId))}</span>
      <span class="muted-sm">${esc(types)}</span>
      <label class="muted-sm"><input type="checkbox" data-assoc-toggle ${row.enabled ? 'checked' : ''}> 启用</label>
      <button class="btn btn-sm btn-ghost" data-assoc-delete>删除</button>
    </div>`;
  }).join('');
}

async function addAssociation() {
  const sourceAccountId = $('#assocSource')?.value || '';
  const targetAccountId = $('#assocTarget')?.value || '';
  const contentTypes = $$('.assoc-type').filter((box) => box.checked).map((box) => box.value);
  if (!sourceAccountId || !targetAccountId) return toast('请选择源账号和目标账号', 'warn');
  if (sourceAccountId === targetAccountId) return toast('源账号和目标账号不能是同一个', 'warn');
  if (!contentTypes.length) return toast('至少选择一种内容形态', 'warn');
  const btn = $('#btnAssocAdd');
  if (btn) btn.disabled = true;
  try {
    await api('/api/associations', { method: 'POST',
      body: JSON.stringify({ sourceAccountId, targetAccountId, contentTypes, enabled: true }) });
    toast('已保存关联关系', 'ok');
    await loadAssociations();
    updateDistSyncPlan();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleAssociation(id, enabled) {
  try {
    await api('/api/associations', { method: 'POST', body: JSON.stringify({ id, enabled }) });
    toast(enabled ? '已启用关联关系' : '已停用关联关系', 'ok');
    await loadAssociations();
    updateDistSyncPlan();
  } catch (e) {
    toast(e.message, 'err');
    await loadAssociations();
  }
}

async function deleteAssociation(id) {
  try {
    await api('/api/associations/' + encodeURIComponent(id), { method: 'DELETE' });
    toast('已删除关联关系', 'ok');
    await loadAssociations();
    updateDistSyncPlan();
  } catch (e) {
    toast(e.message, 'err');
    await loadAssociations();
  }
}

async function toggleWatch() {
  const w = S.watch;
  if (!w) return;
  try {
    const r = await api('/api/account-watch/config', {
      method: 'POST',
      body: JSON.stringify({ enabled: !w.enabled }),
    });
    S.watch = r.status;
    renderWatch();
    toast(r.config.enabled ? '登录巡检已开启' : '登录巡检已暂停', 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function saveAccountSettings(form) {
  const id = form.dataset.accountSettings;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/accounts/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({
      group: form.elements.group.value.trim(), note: form.elements.note.value.trim(),
    }) });
    await refreshSilently();
    if (S.drawerId === id) await openDrawer(id);
    toast('账号设置已保存', 'ok');
  } catch (e) {
    toast('保存失败，' + e.message, 'err');
  } finally { button.disabled = false; }
}

/* ================= 账号列表 ================= */
function showAccountPlatformSettings() {
  setView('accounts');
  const panel = $('#accountPlatformSettings');
  panel.open = true;
  panel.scrollIntoView({ block: 'start' });
}

async function loadAccounts() {
  const r = await api('/api/accounts', { signal: AbortSignal.timeout(15000) });
  S.accounts = (r.accounts || []).map(normalizeAccountIdentity);
  processAccountMergeEvents(r.mergeEvents);
  prunePickedAccounts();
  fillAccountSelect();
}

function statePills(acc) {
  const parts = [];
  if (acc.browserBinding?.provider === 'bitbrowser') {
    const isolation = acc.networkIsolation || {};
    const verified = isolation.status === 'verified';
    const failed = isolation.status === 'failed';
    parts.push(`<span class="pill ${verified ? 'pill-ok' : failed ? 'pill-warn' : 'pill-gray'}" title="${esc(verified ? '最近验证出口 ' + isolation.ip + ' · ' + fmtDate(isolation.verifiedAt, true) : isolation.error || '打开账号时校验实际公网出口')}">比特环境 · ${verified ? '出口已验证' : failed ? '出口校验失败' : '待出口验证'}</span>`);
  }
  if (acc.running) {
    parts.push('<span class="pill pill-run"><span class="state-dot" style="background:#2c62f6"></span>运行中</span>');
  }
  // 登录态按 24 小时判失效：这是粘性的到期标记，重新扫码登录后才会清空
  // 到期与「已掉线」互斥：24h 判失效本身就会把 loginState 写成 logged_out，
  // 两个独立 push 会让同一个账号并排挂两条 warn 胶囊
  const expired = !!acc.loginExpiredAt && acc.loginState === 'logged_out';
  if (expired) {
    const tip = `巡检到期于 ${fmtDate(acc.loginExpiredAt, true)}：登录态已满 24 小时未刷新，需重新扫码登录`;
    parts.push(`<span class="pill pill-warn" title="${esc(tip)}">已到期，待重新扫码</span>`);
  } else if (acc.loginState === 'logged_in') parts.push('<span class="pill pill-ok">已登录</span>');
  else if (acc.loginState === 'logged_out') {
    // watchAlert 有值 = 巡检亲眼看到「从在线变掉线」；
    // 从没登录过的新账号同样是 logged_out，但那不叫掉线，别混成一句话。
    // 已到期的不算掉线（上面那一支已经说清楚了），避免同一账号两条告警。
    const lost = !!acc.watchAlert && !acc.loginExpiredAt;
    const tip = lost
      ? `巡检于 ${fmtDate(acc.watchAlert.at, true)} 发现登录失效：${acc.watchAlert.reason || ''}`
      : '还没有完成登录，或登录凭据已不存在';
    parts.push(`<span class="pill pill-warn" title="${esc(tip)}">${lost ? '已掉线' : '未登录'}</span>`);
  } else parts.push('<span class="pill pill-gray">登录态未知</span>');
  return parts.join('');
}

/** 登录态有效期剩余时间文案：有效期由后端巡检下发（缺省 24 小时） */
function ttlRemainText(iso) {
  if (!iso) return '—';
  const remain = new Date(iso).getTime() + (S.watch?.loginTtl?.ttlMs || 86400000) - Date.now();
  if (remain <= 0) return '已超时';
  if (remain >= 3600000) return `${Math.floor(remain / 3600000)}h`;
  return `${Math.max(1, Math.round(remain / 60000))}m`;
}

/** 巡检结论的一句话说明，列表里跟在状态胶囊下面 */
function watchText(a) {
  if (a.loginExpiredAt) return `已失效 · 超 24h 未刷新（刷新于 ${ago(a.loginRefreshAt)}）`;
  if (a.watchState === 'uncertain') return `巡检待确认 · ${ago(a.lastWatchAt)}`;
  if (!a.lastWatchAt) return a.lastLoginCheckAt ? `上次检测 ${ago(a.lastLoginCheckAt)}` : '尚未巡检';
  if (a.loginState === 'logged_out') return `掉线已确认 · ${ago(a.lastWatchAt)}`;
  const base = `巡检 ${ago(a.lastWatchAt)}`;
  if (a.loginRefreshAt && a.loginState === 'logged_in') return `${base} · 登录 ${ago(a.loginRefreshAt)}（剩 ${ttlRemainText(a.loginRefreshAt)}）`;
  return base;
}

/** 账号头像：优先用识别到的平台头像，失败/没有则回退到首字母色块 */
function identityAvatar(a, size) {
  const pf = a.platformProfile || {};
  const p = platformOf(a.platform);
  const letter = (a.nickname || '?').slice(0, 1);
  const box = size ? `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px` : '';
  if (pf.avatar) {
    return `<div class="avatar av-real" style="${box}" title="${esc(pf.name || a.nickname)}">
      <span class="av-letter">${esc(letter)}</span>
      <img src="${esc(pf.avatar)}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>
    </div>`;
  }
  return `<div class="avatar" style="${box};background:linear-gradient(135deg,${esc(p.color)},${esc(p.color)}bb)">${esc(letter)}</div>`;
}

function collectText(a) {  if (!a.lastCollectAt) return '尚未采集';
  const r = a.lastCollectResult || {};
  // partial：翻页到上限或中途失败，只拿到一部分，必须让用户看见「不完整」，不能当成功糊过去
  if (r.ok) return `${ago(a.lastCollectAt)} 成功 ${r.count || ''} 条${r.partial ? ' · 不完整' : ''}`;
  const reason = String(r.reason || '');
  if (/登录/.test(reason)) return `${ago(a.lastCollectAt)} 失败 · 需重新登录`;
  return `${ago(a.lastCollectAt)} 失败 · 接口未取到数据`;
}

/* ---- 分组筛选：以创建账号时填写的「分组」字段为依据 ---- */
function accountGroupName(a) {
  return String((a && a.group) || '').trim() || UNGROUPED_NAME;
}

function groupFilterActive() {
  return S.groupFilter.length > 0;
}

function groupFilterLabel() {
  return S.groupFilter.join('、');
}

function toggleGroupFilter(name) {
  // 「全部分组」用空选择表示，避免出现「一个都没选所以什么都看不到」的死路
  if (!name) { S.groupFilter = []; return; }
  const next = new Set(S.groupFilter);
  if (next.has(name)) next.delete(name); else next.add(name);
  S.groupFilter = [...next];
}

/** 分组选项：默认分组置顶、未分组置底，其余按账号数降序 */
function accountGroupOptions() {
  const counts = new Map();
  S.accounts.forEach((a) => {
    const name = accountGroupName(a);
    counts.set(name, (counts.get(name) || 0) + 1);
  });
  const weight = (n) => (n === '默认分组' ? 0 : n === UNGROUPED_NAME ? 2 : 1);
  return [...counts.entries()]
    .map(([name, total]) => ({ name, total }))
    .sort((a, b) => weight(a.name) - weight(b.name) || b.total - a.total || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/** 分组条件：多选取并集；未选任何分组等同全部分组 */
function accountMatchesGroup(a) {
  return !groupFilterActive() || S.groupFilter.includes(accountGroupName(a));
}

function accountKeyword(a) {
  return [a.nickname, (a.platformProfile || {}).name, a.nameGroup, a.group, a.note, a.platformName, a.egressIp]
    .join(' ').toLowerCase();
}

/** 平台、分组、关键词三个条件取交集 */
function accountMatchesFilters(a, q) {
  if (S.platformFilter && a.platform !== S.platformFilter) return false;
  if (!accountMatchesGroup(a)) return false;
  if (q && !accountKeyword(a).includes(q)) return false;
  return true;
}

function renderAccountFilters(q) {
  // 账号被删除或改了分组后，丢掉已不存在的分组选择，避免筛出空列表又找不到可取消的 chip
  const existingGroups = new Set(S.accounts.map(accountGroupName));
  if (S.groupFilter.some((name) => !existingGroups.has(name))) {
    S.groupFilter = S.groupFilter.filter((name) => existingGroups.has(name));
  }
  const bySearch = q ? S.accounts.filter((a) => accountKeyword(a).includes(q)) : S.accounts;
  const inGroups = bySearch.filter(accountMatchesGroup);

  // 平台筛选：计数跟随分组筛选，便于看出当前分组里各平台有多少账号
  const platformCounts = {};
  inGroups.forEach((a) => (platformCounts[a.platform] = (platformCounts[a.platform] || 0) + 1));
  const allPlatformsOn = !S.platformFilter;
  $('#platformChips').innerHTML = [
    `<button type="button" class="chip ${allPlatformsOn ? 'active' : ''}" data-platform="" aria-pressed="${allPlatformsOn}">全部平台 <span class="chip-count">${inGroups.length}</span></button>`,
    ...(S.meta ? S.meta.platforms : []).map((p) => {
      const on = S.platformFilter === p.id;
      return `<button type="button" class="chip ${on ? 'active' : ''}" data-platform="${esc(p.id)}" aria-pressed="${on}">${platIcon(p, 14)} ${esc(p.name)} <span class="chip-count">${platformCounts[p.id] || 0}</span></button>`;
    }),
  ].join('');

  // 分组筛选：多选；计数跟随平台筛选与关键词
  const inPlatform = S.platformFilter ? bySearch.filter((a) => a.platform === S.platformFilter) : bySearch;
  const groupCounts = {};
  inPlatform.forEach((a) => {
    const name = accountGroupName(a);
    groupCounts[name] = (groupCounts[name] || 0) + 1;
  });
  const allGroupsOn = !groupFilterActive();
  $('#groupChips').innerHTML = [
    `<button type="button" class="chip ${allGroupsOn ? 'active' : ''}" data-group="" aria-pressed="${allGroupsOn}" title="清空分组筛选，显示所有分组的账号">全部分组 <span class="chip-count">${inPlatform.length}</span></button>`,
    ...accountGroupOptions().map(({ name }) => {
      const on = S.groupFilter.includes(name);
      return `<button type="button" class="chip chip-group ${on ? 'active' : ''}" data-group="${esc(name)}" aria-pressed="${on}">${esc(name)} <span class="chip-count">${groupCounts[name] || 0}</span></button>`;
    }),
  ].join('');
}

function renderAccounts() {
  // 后台刷新不能替换正在拖动的 DOM；拖放结束后统一更新。
  if (accountGroupDrag) { accountGroupRenderPending = true; return; }
  accountGroupRenderPending = false;
  const q = S.accountQuery.trim().toLowerCase();
  renderAccountFilters(q);
  $$('#nameGroupDisplay [data-group-display]').forEach((b) => {
    const active = b.dataset.groupDisplay === S.nameGroupDisplay;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  renderIpGroups(q);
  $('#btnResetAccountOrder').disabled = !S.accountGroupOrder.length;
  updateAccountPickUI();
}

/* ================= 账号框排序（只保存在当前浏览器） ================= */
function orderedAccountGroups() {
  const groups = AccountGroups.groupAccountsByName(S.accounts);
  const ranks = new Map(S.accountGroupOrder.map((id, index) => [id, index]));
  const rank = group => Math.min(...group.accounts.map(a => ranks.get(a.id) ?? Infinity));
  // 用账号 ID 记住位置，平台同步昵称或新增组内账号时仍能找到原来的框。
  return groups.sort((a, b) => rank(a) - rank(b));
}

function saveAccountGroupOrder(groups, focusKey) {
  const next = groups.flatMap(group => group.accounts.map(a => a.id));
  let saved = true;
  try { localStorage.setItem(ACCOUNT_GROUP_ORDER_KEY, JSON.stringify(next)); }
  catch (e) { saved = false; }
  S.accountGroupOrder = next;
  renderAccounts();
  const handle = $$('#ipGroups [data-account-drag]').find(el => el.dataset.accountDrag === focusKey);
  if (handle) handle.focus({ preventScroll: true });
  toast(saved ? '账号框位置已保存' : '位置已调整，但浏览器无法保存，刷新后可能恢复原位', saved ? 'ok' : 'warn');
}

function moveAccountGroup(sourceKey, targetKey, after) {
  if (!sourceKey || sourceKey === targetKey) return false;
  // 排序始终基于完整列表，筛选隐藏的账号框不会丢失。
  const groups = orderedAccountGroups();
  const originalKeys = groups.map(group => group.key);
  const source = groups.findIndex(group => group.key === sourceKey);
  if (source < 0 || !groups.some(group => group.key === targetKey)) return false;
  const [moved] = groups.splice(source, 1);
  const target = groups.findIndex(group => group.key === targetKey);
  groups.splice(target + (after ? 1 : 0), 0, moved);
  if (groups.every((group, index) => group.key === originalKeys[index])) return false;
  saveAccountGroupOrder(groups, sourceKey);
  return true;
}

function clearAccountDropHint() {
  $$('#ipGroups .account-drop-before, #ipGroups .account-drop-after, #ipGroups .account-drop-merge').forEach(el => {
    el.classList.remove('account-drop-before', 'account-drop-after', 'account-drop-merge');
  });
}

function accountGroupDropAction(card, clientY) {
  const rect = card.getBoundingClientRect();
  const position = (clientY - rect.top) / rect.height;
  if (position < .25) return 'before';
  if (position > .75) return 'after';
  return 'merge';
}

function openAccountGroupMerge(sourceKey, targetKey) {
  if (sourceKey === targetKey) return;
  const groups = orderedAccountGroups();
  const source = groups.find(group => group.key === sourceKey);
  const target = groups.find(group => group.key === targetKey);
  if (!source || !target) return toast('分组已变化，请重新拖拽', 'warn');
  const snapshot = group => ({ key: group.key, name: group.name, accountIds: group.accounts.map(a => a.id) });
  accountGroupMerge = { source: snapshot(source), target: snapshot(target), busy: false };
  $('#accountGroupMergeSummary').textContent = `将「${source.name}」与「${target.name}」的全部 ${source.count + target.count} 个账号合并为一个分组。`;
  $('#accountGroupMergeOptions').innerHTML = [source, target].map((group, index) =>
    `<label class="account-merge-option"><input type="radio" name="accountGroupMergeName" value="${index === 0 ? 'source' : 'target'}" required><span><b>${esc(group.name)}</b><small>原分组 ${group.count} 个账号 · ${Object.keys(group.platforms).length} 个平台</small></span></label>`
  ).join('');
  $('#accountGroupMergeStatus').textContent = '';
  $('#accountGroupMergeConfirm').disabled = true;
  $('#accountGroupMergeConfirm').textContent = '确认合并';
  $('#accountGroupMergeDialog').showModal();
}

function bindAccountGroupMerge() {
  const dialog = $('#accountGroupMergeDialog');
  const confirm = $('#accountGroupMergeConfirm');
  const cancel = $('#accountGroupMergeCancel');
  $('#accountGroupMergeOptions').addEventListener('change', () => {
    confirm.disabled = !accountGroupMerge || accountGroupMerge.busy || accountGroupMerge.conflict;
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    if (accountGroupMerge?.busy) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    accountGroupMerge = null;
  });
  $('#accountGroupMergeForm').addEventListener('submit', async event => {
    event.preventDefault();
    const pending = accountGroupMerge;
    const choice = $('#accountGroupMergeOptions input:checked')?.value;
    if (!pending || pending.busy || pending.conflict || !['source', 'target'].includes(choice)) return;
    pending.busy = true;
    confirm.disabled = true;
    cancel.disabled = true;
    confirm.textContent = '正在合并…';
    $('#accountGroupMergeOptions').disabled = true;
    $('#accountGroupMergeStatus').textContent = '';
    try {
      const result = await api('/api/account-groups/merge', { method: 'POST', body: JSON.stringify({
        source: pending.source, target: pending.target, name: pending[choice].name,
      }) });
      S.accounts = result.accounts.map(normalizeAccountIdentity);
      fillAccountSelect();
      renderAccounts();
      dialog.close();
      toast(`已合并为「${result.group.name}」，共 ${result.group.count} 个账号`, 'ok');
    } catch (error) {
      $('#accountGroupMergeStatus').textContent = error.message;
      if (error.status === 409) {
        pending.conflict = true;
        await refreshSilently();
      }
    } finally {
      pending.busy = false;
      confirm.disabled = !!pending.conflict;
      cancel.disabled = false;
      confirm.textContent = '确认合并';
      $('#accountGroupMergeOptions').disabled = false;
    }
  });
}

function finishAccountGroupDrag() {
  accountGroupDrag = null;
  clearAccountDropHint();
  $$('#ipGroups .account-is-dragging').forEach(el => el.classList.remove('account-is-dragging'));
  if (accountGroupRenderPending) renderAccounts();
}

function bindAccountGroupDrag() {
  bindAccountGroupMerge();
  const box = $('#ipGroups');
  box.addEventListener('dragstart', e => {
    const handle = e.target.closest('[data-account-drag]');
    if (!handle || !e.dataTransfer) return;
    const card = handle.closest('.ip-group');
    accountGroupDrag = { key: handle.dataset.accountDrag };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-accounthub-account-group', accountGroupDrag.key);
    e.dataTransfer.setData('text/plain', accountGroupDrag.key);
    e.dataTransfer.setDragImage(card, 24, 20);
    card.classList.add('account-is-dragging');
  });
  box.addEventListener('dragover', e => {
    if (!accountGroupDrag || !e.dataTransfer) return;
    const card = e.target.closest('.ip-group');
    clearAccountDropHint();
    if (!card || card.dataset.ipgroup === accountGroupDrag.key) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    card.classList.add('account-drop-' + accountGroupDropAction(card, e.clientY));
  });
  box.addEventListener('dragleave', e => {
    if (!box.contains(e.relatedTarget)) clearAccountDropHint();
  });
  box.addEventListener('drop', e => {
    if (!accountGroupDrag) return;
    e.preventDefault();
    const source = accountGroupDrag.key;
    const card = e.target.closest('.ip-group');
    const target = card?.dataset.ipgroup;
    const action = card ? accountGroupDropAction(card, e.clientY) : '';
    finishAccountGroupDrag();
    if (action === 'merge') openAccountGroupMerge(source, target);
    else if (target) moveAccountGroup(source, target, action === 'after');
  });
  box.addEventListener('dragend', finishAccountGroupDrag);
  // 拖出列表或按 Esc 取消时，也清掉拖动状态。
  document.addEventListener('drop', finishAccountGroupDrag);
  document.addEventListener('dragend', finishAccountGroupDrag);
  box.addEventListener('keydown', e => {
    const handle = e.target.closest('[data-account-drag]');
    if (!handle || !e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const keys = $$('#ipGroups .ip-group').map(el => el.dataset.ipgroup);
    const index = keys.indexOf(handle.dataset.accountDrag);
    const target = keys[index + (e.key === 'ArrowUp' ? -1 : 1)];
    if (target) moveAccountGroup(handle.dataset.accountDrag, target, e.key === 'ArrowDown');
  });
  $('#btnResetAccountOrder').addEventListener('click', () => {
    try { localStorage.removeItem(ACCOUNT_GROUP_ORDER_KEY); }
    catch (e) { toast('浏览器无法清除已保存的排序，请稍后重试', 'warn'); return; }
    S.accountGroupOrder = [];
    renderAccounts();
    toast('已恢复默认排序', 'ok');
  });
}

/* ================= 账号勾选（导出主页链接的数据来源） ================= */
function savePickedAccounts() {
  try {
    localStorage.setItem(ACCOUNT_PICK_KEY, JSON.stringify([...S.pickedAccounts]));
  } catch (e) {}
}

/** 账号被删除/合并后清掉失效勾选，避免导出时出现"选中的账号不存在" */
function prunePickedAccounts() {
  const alive = new Set(S.accounts.map((a) => a.id));
  let changed = false;
  for (const id of [...S.pickedAccounts]) {
    if (!alive.has(id)) { S.pickedAccounts.delete(id); changed = true; }
  }
  if (changed) savePickedAccounts();
}

function toggleAccountPick(id, checked) {
  if (!id) return;
  if (checked) S.pickedAccounts.add(id);
  else S.pickedAccounts.delete(id);
  S.homeProbeSkipped = false; // 勾选变了，允许再次尝试导出前自动补全
  savePickedAccounts();
  // 只更新行高亮与本组计数，不整表重绘（长列表重绘会丢滚动位置）
  const box = $(`#ipGroups input[data-pick="${id}"]`);
  const groupEl = box && box.closest('.ip-group');
  if (box) box.closest('tr').classList.toggle('is-picked', checked);
  if (groupEl) updateGroupPickBadge(groupEl.dataset.ipgroup);
  updateAccountPickUI();
}

/** 组头「已选 N」与全选按钮文案跟随勾选变化 */
function updateGroupPickBadge(groupKey) {
  const groupEl = $$('#ipGroups .ip-group').find((el) => el.dataset.ipgroup === groupKey);
  if (!groupEl) return;
  const group = AccountGroups.groupAccountsByName(S.accounts).find((g) => g.key === groupKey);
  if (!group) return;
  const accs = filterNameGroup(group, S.accountQuery.trim().toLowerCase()).accounts;
  const picked = accs.filter((a) => S.pickedAccounts.has(a.id)).length;
  const pill = groupEl.querySelector('[data-pick-count]');
  if (pill) {
    pill.textContent = `已选 ${picked}`;
    pill.classList.toggle('hidden', !picked);
  }
  const btn = groupEl.querySelector('[data-ipact="pickgroup"]');
  if (btn) btn.textContent = accs.length && picked === accs.length ? '取消选择' : '选择本组';
}

/** 组内全选 / 取消：范围就是当前筛选后看到的那些账号 */
function toggleGroupPick(key) {
  const group = AccountGroups.groupAccountsByName(S.accounts).find((g) => g.key === key);
  if (!group) return;
  const accs = filterNameGroup(group, S.accountQuery.trim().toLowerCase()).accounts;
  if (!accs.length) return;
  const allPicked = accs.every((a) => S.pickedAccounts.has(a.id));
  accs.forEach((a) => (allPicked ? S.pickedAccounts.delete(a.id) : S.pickedAccounts.add(a.id)));
  savePickedAccounts();
  renderAccounts();
}

function clearAccountPick() {
  if (!S.pickedAccounts.size) return;
  S.pickedAccounts.clear();
  savePickedAccounts();
  S.homeProbeSkipped = false;
  renderAccounts();
}

function updateAccountPickUI() {
  const n = S.pickedAccounts.size;
  const exp = $('#btnExportHome');
  const copy = $('#btnCopyHome');
  const probe = $('#btnProbeHome');
  const clear = $('#btnClearPick');
  // 补全进行中时导出/复制也要禁用，否则弹窗一出现按钮就被 updateAccountPickUI 重新点亮
  if (exp) {
    exp.disabled = !n || !!S.probingHome;
    exp.textContent = n ? `导出主页链接（${n}）` : '导出主页链接';
  }
  if (copy) {
    copy.disabled = !n || !!S.probingHome;
    copy.textContent = n ? `复制链接（${n}）` : '复制链接';
  }
  if (probe) {
    probe.disabled = !n || !!S.probingHome;
    probe.textContent = S.probingHome ? '读取中…' : '补全主页链接';
  }
  if (clear) clear.classList.toggle('hidden', !n);
}

/** 主页链接来源的中文说明，导出与详情抽屉共用一份 */
const HOME_SOURCE_LABEL = { manual: '手工填写', derived: '规则推导', probe: '浏览器读取', work: '作品代替' };
/** 能进浏览器读主页链接的平台，与 lib/home-link-probe.js 的 PROBE_PLATFORMS 保持一致 */
const PROBE_PLATFORMS = ['toutiao', 'douyin', 'zhihu', 'xiaohongshu', 'dongchedi', 'kuaishou'];
function homeSourceLabel(source) {
  return HOME_SOURCE_LABEL[source] || '未获取';
}

/**
 * 一键导出所选账号的主页链接
 * mode = 'csv' 下载表格（Excel 直接打开）；'copy' 只把链接逐行复制到剪贴板
 */
async function exportHomeLinks(mode) {
  const ids = [...S.pickedAccounts];
  if (!ids.length) return toast('请先勾选要导出的账号', 'warn');
  const btn = mode === 'copy' ? $('#btnCopyHome') : $('#btnExportHome');
  const oldText = btn && btn.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
  try {
    let r = await api('/api/accounts/home-links', { method: 'POST', body: JSON.stringify({ ids }) });
    let rows = r.rows || [];
    if (!rows.length) throw new Error('所选账号没有可导出的记录');

    // 导出前把能探的平台先补全：抖音/头条/知乎/小红书/懂车帝/快手的链接接口拼不出来，
    // 不补的话导出的就是"作品代替/空链接"，看起来像 CSV 没更新（历史 bug）。
    const needProbe = rows.filter((row) => row.probeable).length;
    if (needProbe && !S.homeProbeSkipped) {
      const go = confirm(`有 ${needProbe} 个账号的主页链接需要进浏览器读取（抖音/头条/知乎/小红书/懂车帝/快手），每个约 5~15 秒。\n\n先补全再导出？点「取消」= 直接导出当前结果（仍然是作品代替或空链接）。`);
      if (go) {
        S.probingHome = true;
        updateAccountPickUI();
        try {
          const pr = await api('/api/accounts/home-links/probe', { method: 'POST', body: JSON.stringify({ ids }) });
          toast(`已补全 ${pr.succeeded || 0}/${pr.total || 0}，正在导出…`, 'ok');
          r = await api('/api/accounts/home-links', { method: 'POST', body: JSON.stringify({ ids }) });
          rows = r.rows || [];
        } catch (e) {
          toast('补全失败，导出当前结果：' + e.message, 'warn');
        } finally {
          S.probingHome = false;
          updateAccountPickUI();
          await loadAccounts();
          renderAccounts();
        }
      } else {
        S.homeProbeSkipped = true;
      }
    }
    const missing = rows.filter((row) => !row.url).length;

    if (mode === 'copy') {
      const urls = rows.map((row) => row.url).filter(Boolean);
      if (!urls.length) throw new Error(`所选 ${rows.length} 个账号都没有主页链接；${rows[0].note || '可在账号详情里手工填写'}`);
      const ok = await copyText(urls.join('\n'));
      if (!ok) throw new Error('复制失败，请改用「导出主页链接」下载表格');
      toast(`已复制 ${urls.length} 条主页链接${missing ? `，另有 ${missing} 个账号没有链接` : ''}`, missing ? 'warn' : 'ok');
      return;
    }

    const header = ['账号名', '平台', '分组', '平台昵称', '平台ID', '主页链接', '来源', '说明'];
    const escapeCsv = (value) => {
      let text = String(value == null ? '' : value);
      if (/^[\s\u0000-\u001f]*[=+@-]/.test(text)) text = "'" + text;
      return '"' + text.replace(/"/g, '""') + '"';
    };
    const body = rows.map((row) => [
      row.nickname, row.platformName, row.group || UNGROUPED_NAME, row.profileName, row.platformAccountId,
      row.url, homeSourceLabel(row.source), row.note,
    ].map(escapeCsv).join(','));
    const csv = '\ufeff' + [header.map(escapeCsv).join(','), ...body].join('\r\n') + '\r\n';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    // 精确到秒：只到分钟时同一分钟内导两次，浏览器会存成「…(1).csv」，
    // 用户点开的是上一次的文件 → 看起来"导出没更新"（真实踩过）。
    const stampDate = new Date();
    const p2 = (x) => String(x).padStart(2, '0');
    const fileName = `账号主页链接_${stampDate.getFullYear()}-${p2(stampDate.getMonth() + 1)}-${p2(stampDate.getDate())}_` +
      `${p2(stampDate.getHours())}-${p2(stampDate.getMinutes())}-${p2(stampDate.getSeconds())}.csv`;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // 太早释放会让下载还没开始就被掐断，延迟 30 秒
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    const fromWork = rows.filter((row) => row.source === 'work').length;
    toast(`已导出 ${rows.length} 个账号到「${fileName}」${missing ? `，其中 ${missing} 个未获取到链接（见「说明」列）` : ''}${fromWork ? `，另有 ${fromWork} 条是作品代替` : ''}`, missing || fromWork ? 'warn' : 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    if (btn) { btn.disabled = !S.pickedAccounts.size; btn.textContent = oldText; updateAccountPickUI(); }
  }
}

/**
 * 补全主页链接：抖音 / 头条靠接口拼不出主页（只有数字 uid / 纯数字 media_id），
 * 只能进账号自己的浏览器把主页点出来。服务端串行执行，一次最多 20 个。
 */
async function probeHomeLinks() {
  const ids = [...S.pickedAccounts];
  if (!ids.length) return toast('请先勾选要补全的账号', 'warn');
  if (S.probingHome) return;
  if (!confirm(`将对已勾选的 ${ids.length} 个账号逐个打开浏览器读取主页链接。\n\n` +
    '只有抖音 / 头条 / 知乎 / 小红书 / 懂车帝 / 快手 需要（其余平台按规则直接拼）；\n' +
    '每个账号约 5~15 秒，期间请不要关闭对应账号的浏览器窗口。继续？')) return;
  S.probingHome = true;
  updateAccountPickUI();
  toast('正在读取主页链接，请稍候…', 'warn');
  try {
    const r = await api('/api/accounts/home-links/probe', { method: 'POST', body: JSON.stringify({ ids }) });
    await loadAccounts();
    renderAccounts();
    const failed = (r.results || []).filter((x) => !x.ok);
    const skipped = r.skipped ? `，跳过 ${r.skipped} 个（手工填写/无需读取）` : '';
    const detail = failed.length ? `；失败：${failed.slice(0, 3).map((x) => `${x.nickname || x.accountId}（${x.reason || '未取到'}）`).join('、')}${failed.length > 3 ? ' 等' : ''}` : '';
    toast(`主页链接补全 ${r.succeeded || 0}/${r.total || 0}${skipped}${detail}`, failed.length ? 'warn' : 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    S.probingHome = false;
    updateAccountPickUI();
  }
}

/** 抽屉里给单个账号读主页链接（抖音 / 头条）；批量走 probeHomeLinks */
async function probeAccountHomeLink(accId) {
  try {
    toast('正在进浏览器读取主页链接，约 10 秒…', 'warn');
    const r = await api('/api/accounts/' + accId + '/home-link/probe', { method: 'POST', body: '{}' });
    // api() 在 ok:false 时抛错，所以这里只需要处理「拿到响应但没读到链接」
    if (r.row && r.row.url) {
      toast('已读取主页链接：' + r.row.url, 'ok');
    } else {
      toast('没读到主页链接' + (r.reason ? '：' + r.reason : ''), 'warn');
    }
    await loadAccounts();
    renderAccounts();
    openDrawer(accId);
  } catch (e) {
    // 登录态失效的原因在 err.payload 里，不能只看 e.message
    const p = e.payload || {};
    if (p.needLogin) toast(p.reason || '登录态可能已失效，先点「打开浏览器」重新登录', 'warn');
    else toast(p.reason || e.message, 'err');
  }
}

/** 详情抽屉里手工保存主页链接（自动推导不准时的兜底） */
async function saveHomePage(accId, value) {
  try {
    await api('/api/accounts/' + accId, { method: 'PATCH', body: JSON.stringify({ homePage: value }) });
    toast(String(value || '').trim() ? '主页链接已保存' : '主页链接已清空', 'ok');
    await loadAccounts();
    renderAccounts();
    openDrawer(accId);
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ================= 同名跨平台分组 ================= */
// The legacy IP-view identifier is retained for automatic and manually merged name groups.
function ipGroupTitle(g) { return g.name; }

function ipGroupSub(g) {
  if (g.isUnknown) return '尚未同步账号名称，暂独立展示';
  return (g.isManual ? '手动合并分组 · ' : '同名账号自动归组 · ') + Object.keys(g.platforms || {}).length + ' 个平台' +
    (g.ips.length ? ' · 真实出口 IP ' + g.ips.length + ' 个' : ' · 尚未探测真实出口 IP');
}

function filterNameGroup(g, q) {
  // 平台 + 分组筛选生效后，组内只保留命中的账号；整组没有命中账号时由调用方隐藏该组
  let accounts = g.accounts.filter(a => accountMatchesFilters(a, ''));
  if (q) accounts = accounts.filter(a => (accountKeyword(a) + ' ' + g.name).toLowerCase().includes(q));
  const platforms = {};
  accounts.forEach(a => { platforms[a.platform] = (platforms[a.platform] || 0) + 1; });
  return { ...g, accounts, count: accounts.length, platforms, ips: [...new Set(accounts.map(a => a.egressIp).filter(Boolean))] };
}

function ipPlatformBadges(g) {
  return Object.entries(g.platforms || {})
    .map(([pid, n]) => {
      const p = platformOf(pid);
      return `<span class="plat-badge">${platIcon(p, 14)}${esc(p.name)} ${n}</span>`;
    })
    .join(' ');
}

function isNameGroupCollapsed(key) {
  return Object.prototype.hasOwnProperty.call(S.ipCollapsed, key)
    ? S.ipCollapsed[key] : S.nameGroupDisplay === 'compact';
}

function nameGroupPreview(g) {
  return g.accounts.map(a => {
    const p = platformOf(a.platform);
    const title = [g.name, p.name, a.platformProfile?.id || a.id, a.egressIp].filter(Boolean).join(' · ');
    // 缩略显示会隐藏组内表格，身份同步进度必须在这里也能看到
    const syncTask = S.identitySyncTasks[a.id];
    return `<button class="name-group-account" data-act="detail" data-acc="${esc(a.id)}" title="${esc(title)}" aria-label="${esc(title + '，查看详情')}">
      ${platIcon(p, 18)}<span>${esc(p.name)}</span>${statePills(a)}
      ${a.platform === 'qctt' && a.note ? `<span class="muted-sm">${esc(a.note)}</span>` : ''}
      ${syncTask ? `<span class="name-group-sync" role="status">${esc(syncTask.message)}</span>` : ''}
    </button>`;
  }).join('');
}

function renderIpGroups(q) {
  const box = $('#ipGroups');
  box.classList.toggle('compact-layout', S.nameGroupDisplay === 'compact');
  S.ipGroups = orderedAccountGroups();
  const groups = S.ipGroups.map(g => filterNameGroup(g, q)).filter(g => g.count > 0);
  const total = groups.reduce((n, g) => n + g.count, 0);
  const pending = groups.filter(g => g.isUnknown).reduce((n, g) => n + g.count, 0);
  const crossPlatform = groups.filter(g => Object.keys(g.platforms).length > 1).length;
  const activeFilters = [];
  if (S.platformFilter) activeFilters.push(platformOf(S.platformFilter).name);
  if (groupFilterActive()) activeFilters.push('分组 ' + groupFilterLabel());
  $('#ipSummary').innerHTML = [
    `<span class="pill pill-gray">共 ${fmtNum(total)} 个账号</span>`,
    `<span class="pill pill-ok">${groups.filter(g => !g.isUnknown).length} 个名称分组</span>`,
    `<span class="pill pill-gray">${crossPlatform} 个跨平台组</span>`,
    pending ? `<span class="pill pill-warn">${pending} 个待同步名称账号独立展示</span>` : '',
    activeFilters.length ? `<span class="pill pill-gray">已筛选：${esc(activeFilters.join(' · '))}</span>` : '',
    '<span class="muted-sm">名称相同自动归组，支持拖拽合并分组</span>',
  ].filter(Boolean).join(' ');

  if (!groups.length) {
    box.innerHTML = S.accounts.length
      ? '<div class="empty"><b>没有匹配的账号</b>换个关键词，或清空平台 / 分组筛选</div>'
      : '<div class="empty"><b>还没有账号</b>点击右上角「新建账号」创建第一个隔离环境</div>';
    return;
  }

  box.innerHTML = groups
    .map((g) => {
      const collapsed = isNameGroupCollapsed(g.key);
      const pickedHere = g.accounts.filter(a => S.pickedAccounts.has(a.id)).length;
      const allPicked = g.accounts.length > 0 && pickedHere === g.accounts.length;
      return `<div class="ip-group ${g.isUnknown ? 'unknown' : ''} ${collapsed ? 'is-compact' : 'is-expanded'}" data-ipgroup="${esc(g.key)}">
        <div class="ip-group-head">
          <button type="button" class="account-drag-handle" draggable="true" data-account-drag="${esc(g.key)}" aria-label="${esc('拖动「' + g.name + '」排序或合并分组')}" aria-describedby="accountOrderHint" title="拖到另一组中央合并，上下边缘排序；Alt + ↑ / ↓ 调整位置"><span aria-hidden="true">⠿</span></button>
          <div class="ip-group-id">
            <span class="ip-dot" style="background:${g.isUnknown ? '#b4b2a9' : '#1d9e75'}"></span>
            <b title="${esc(ipGroupTitle(g))}">${esc(ipGroupTitle(g))}</b>
            <span class="muted-sm">${esc(ipGroupSub(g))}</span>
          </div>
          <div class="ip-group-meta">
            <span class="pill pill-gray">${g.count} 个账号</span>
            <span class="pill pill-pick ${pickedHere ? '' : 'hidden'}" data-pick-count="${esc(g.key)}">已选 ${pickedHere}</span>
            ${ipPlatformBadges(g)}
          </div>
          <div class="ip-group-actions">
            <button class="btn btn-sm btn-ghost" data-ipact="pickgroup" data-groupkey="${esc(g.key)}" title="勾选本组全部账号，用于导出主页链接">${allPicked ? '取消选择' : '选择本组'}</button>
            <button class="btn btn-sm btn-ghost" data-ipact="probe" data-groupkey="${esc(g.key)}">探测出口 IP</button>
            <button class="btn btn-sm btn-ghost" data-ipact="collect" data-groupkey="${esc(g.key)}">全部采集</button>
            <button class="btn btn-sm btn-ghost" data-ipact="open" data-groupkey="${esc(g.key)}">全部打开</button>
            <button class="btn btn-sm btn-ghost" data-ipact="toggle" data-groupkey="${esc(g.key)}" aria-expanded="${!collapsed}" aria-label="${esc(g.name)}${collapsed ? '，展开详情' : '，缩略显示'}">${collapsed ? '展开详情 ▾' : '缩略显示 ▴'}</button>
          </div>
        </div>
        <div class="name-group-preview ${collapsed ? '' : 'hidden'}">${nameGroupPreview(g)}</div>
        <div class="ip-group-body ${collapsed ? 'hidden' : ''}">
          <table class="ip-table">
            <thead><tr><th class="pick-cell"><span class="sr-only">选择</span></th><th>账号</th><th>平台</th><th>状态</th><th>作品 / 播放</th><th>最近采集</th><th>出口 IP</th><th style="width:190px">操作</th></tr></thead>
            <tbody>${g.accounts
              .map((a) => {
                const p = platformOf(a.platform);
                const s = a.summary || {};
                const busy = S.busy.has(a.id);
                const picked = S.pickedAccounts.has(a.id);
                const srcTag = a.dataSource === 'demo' ? '<span class="pill pill-gray">示例数据</span>' : a.dataSource === 'live' ? '<span class="pill pill-ok">真实采集</span>' : '';
                const syncTask = S.identitySyncTasks[a.id];
                return `<tr class="${picked ? 'is-picked' : ''}">
                  <td class="pick-cell"><input type="checkbox" data-pick="${esc(a.id)}" ${picked ? 'checked' : ''} aria-label="选择账号 ${esc(a.nickname)}"></td>
                  <td><div class="ip-cell-acc">${identityAvatar(a, 28)}<div>
                    <b>${esc(a.nickname)}</b>${a.platformProfile && a.platformProfile.name ? `<span class="muted-sm"> · ${esc(a.platformProfile.name)}</span>` : ''}
                    <div class="muted-sm">${esc(accountGroupName(a))} · 创建于 ${fmtDate(a.createdAt)}</div>
                    ${a.platform === 'qctt' && a.note ? `<div class="muted-sm">${esc(a.note)}</div>` : ''}
                    ${syncTask ? `<div class="identity-sync-status" role="status">身份同步 <span>${esc(syncTask.message)}</span></div>` : ''}
                    ${needsDouyinCollectorRestart([a]) ? '<div class="collector-update-hint">抖音采集器已更新，重启 AccountHub 服务后生效</div>' : ''}
                  </div></div></td>
                  <td><span class="plat-badge">${platIcon(p, 14)}${esc(p.name)}</span>${srcTag ? ' ' + srcTag : ''}</td>
                  <td>${statePills(a)}<div class="muted-sm watch-cell-note">${esc(watchText(a))}</div></td>
                  <td class="muted-sm"><b>${fmtNum(s.postCount)}</b> 作品<div>播放 ${fmtNum(s.views)}</div><div>近 7 日 ${fmtNum(s.views7d)}</div></td>
                  <td class="muted-sm">${esc(collectText(a))}</td>
                  <td><code>${esc(a.egressIp || '—')}</code>${a.egressIpSource === 'manual' ? ' <span class="pill pill-warn">手工</span>' : ''}</td>
                  <td class="ip-row-actions">
                    ${p.proprietary
                      ? `<button class="btn btn-sm btn-primary" data-act="platform-settings" data-acc="${esc(a.id)}">管理</button>`
                      : a.running
                      ? `<button class="btn btn-sm btn-ghost" data-act="close" data-acc="${esc(a.id)}">关闭</button>`
                      : `<button class="btn btn-sm btn-primary" data-act="open" data-acc="${esc(a.id)}" ${busy ? 'disabled' : ''}>打开</button>`}
                    ${p.proprietary ? '' : a.platform === 'qctt'
                      ? `<button class="btn btn-sm btn-ghost" data-act="creator" data-acc="${esc(a.id)}" ${busy ? 'disabled' : ''}>发布 / 内容管理</button>`
                      : `<button class="btn btn-sm btn-ghost" data-act="collect" data-acc="${esc(a.id)}">采集</button>`}
                    <button class="btn btn-sm btn-ghost" data-act="detail" data-acc="${esc(a.id)}">详情</button>
                  </td>
                </tr>`;
              })
              .join('')}</tbody>
          </table>
        </div>
      </div>`;
    })
    .join('');
}

async function loadIpGroups() {
  // Build locally from the latest account data, including with an older running service.
  S.ipGroups = AccountGroups.groupAccountsByName(S.accounts);
  return { ok: true, groups: S.ipGroups };
}

/* 对一组账号串行执行某个动作（避免并发打开多个浏览器） */
async function runGroupAction(key, action) {
  const group = AccountGroups.groupAccountsByName(S.accounts).find(g => g.key === key);
  if (!group) return;
  const accs = filterNameGroup(group, S.accountQuery.trim().toLowerCase()).accounts;
  if (!accs.length || !['probe', 'collect', 'open'].includes(action)) return;
  if (action === 'collect' && !requireCurrentCollector(accs)) return;
  toast(`正在对 ${accs.length} 个账号执行「${{ probe: '探测 IP', collect: '采集', open: '打开浏览器' }[action]}」…`, 'ok');
  let ok = 0;
  let fail = 0;
  for (const a of accs) {
    try {
      if (action === 'probe') {
        const path = a.id ? '/api/accounts/' + a.id + '/probe-ip' : '/api/accounts/probe-ip';
        await api(path, { method: 'POST', body: '{}' });
      } else if (action === 'collect') {
        // 用户点「采集」就是要求回源平台，别被 60 秒采集缓存糊弄成「成功但 0 更新」
        await api('/api/accounts/' + a.id + '/collect', { method: 'POST', body: JSON.stringify({ cache: false }) });
      } else if (action === 'open') {
        queueIdentitySync(a.id);
        await api('/api/accounts/' + a.id + '/open', { method: 'POST', body: '{}' });
      }
      ok++;
    } catch (e) {
      fail++;
    }
  }
  await loadAccounts();
  await loadIpGroups();
  renderAccounts();
  if (S.view === 'overview') loadOverview();
  syncPendingIdentities();
  toast(`完成：成功 ${ok}${fail ? ' · 失败 ' + fail : ''}`, fail ? 'warn' : 'ok');
}

async function probeAllIps() {
  const btn = $('#btnProbeAllIp');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '探测中…';
  try {
    const r = await api('/api/accounts/probe-ip-all', { method: 'POST', body: '{}' });
    toast(`出口 IP 探测完成：${r.probed}/${r.total} 成功` + (r.results.some((x) => !x.ok) ? '，部分失败见日志' : ''), r.probed === r.total ? 'ok' : 'warn');
    await loadAccounts();
    await loadIpGroups();
    renderAccounts();
  } catch (e) {
    toast('探测失败：' + e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ================= 内容与流量 ================= */
function contentAvailablePlatforms() {
  const counts = new Map();
  S.accounts.forEach(a => counts.set(a.platform, (counts.get(a.platform) || 0) + 1));
  return (S.meta ? S.meta.platforms : []).filter(p => counts.has(p.id)).map(p => ({ ...p, count: counts.get(p.id) }));
}

function contentPlatformAccounts() {
  return S.accounts.filter(a => S.contentPlatformIds === null || S.contentPlatformIds.has(a.platform));
}

function reconcileContentFilters(platformChanged = false) {
  const available = new Set(contentAvailablePlatforms().map(p => p.id));
  if (S.contentPlatformIds !== null) S.contentPlatformIds = new Set([...S.contentPlatformIds].filter(id => available.has(id)));
  if (S.contentAccountIds !== null) {
    const hadSelection = S.contentAccountIds.size > 0;
    const eligible = new Set(contentPlatformAccounts().map(a => a.id));
    const next = new Set([...S.contentAccountIds].filter(id => eligible.has(id)));
    // Switching platforms with no overlapping account starts with that platform's accounts.
    // An explicitly cleared account selection stays empty.
    S.contentAccountIds = platformChanged && hadSelection && !next.size ? null : next;
  }
}

function fillAccountSelect() {
  reconcileContentFilters();
  renderContentFilters();
}

/* ---- 账号选择器：按平台 / 名称分组 / 自选分组 三种切法 ---- */
function contentAccountModeLabel(mode) {
  return mode === 'name' ? '名称分组' : mode === 'custom' ? '自选分组' : '平台';
}

/** 关键词命中的字段：昵称、同步名称、自选分组、平台名 */
function contentAccountSearchText(a) {
  return [a.nickname, (a.platformProfile || {}).name, a.nameGroup, a.group, accountGroupName(a), a.platformName, platformOf(a.platform).name]
    .join(' ').toLowerCase();
}

/** 按当前分组方式切组：key 稳定（组内勾选靠它找成员） */
function contentAccountGroups(accounts, mode) {
  if (mode === 'name') {
    // 同名跨平台：沿用账号页那套规则，未同步昵称的账号各自成组
    return AccountGroups.groupAccountsByName(accounts).map(g => ({
      key: 'name:' + g.key,
      label: g.name,
      isUnknown: g.isUnknown,
      accounts: g.accounts,
      platforms: [...new Set(g.accounts.map(a => a.platform))],
    }));
  }
  if (mode === 'custom') {
    const rows = new Map();
    accounts.forEach(a => {
      const label = accountGroupName(a);
      if (!rows.has(label)) rows.set(label, []);
      rows.get(label).push(a);
    });
    const weight = n => (n === '默认分组' ? 0 : n === UNGROUPED_NAME ? 2 : 1);
    return [...rows.entries()]
      .map(([label, list]) => ({ key: 'custom:' + label, label, accounts: list, platforms: [...new Set(list.map(a => a.platform))] }))
      .sort((a, b) => weight(a.label) - weight(b.label) || b.accounts.length - a.accounts.length || a.label.localeCompare(b.label, 'zh-Hans-CN'));
  }
  // 按平台：顺序跟 S.meta.platforms 一致
  const order = S.meta ? S.meta.platforms.map(p => p.id) : [];
  const rows = new Map();
  accounts.forEach(a => {
    if (!rows.has(a.platform)) rows.set(a.platform, []);
    rows.get(a.platform).push(a);
  });
  const rank = id => order.indexOf(id) + 1 || 99;
  return [...rows.entries()]
    .map(([pid, list]) => ({ key: 'platform:' + pid, label: platformOf(pid).name, platformId: pid, accounts: list, platforms: [pid] }))
    .sort((a, b) => rank(a.platformId) - rank(b.platformId) || b.accounts.length - a.accounts.length);
}

function renderContentAccountOptions(platformAccounts) {
  const ids = S.contentAccountIds;
  const mode = S.contentAccountMode;
  const q = S.contentAccountQuery.trim().toLowerCase();
  const visible = q ? platformAccounts.filter(a => contentAccountSearchText(a).includes(q)) : platformAccounts;
  const groups = contentAccountGroups(visible, mode);
  // 整组勾选要用的成员表（只覆盖当前过滤出来的账号，符合"所见即所选"）
  const members = {};
  groups.forEach(g => { members[g.key] = g.accounts.map(a => a.id); });
  S.contentAccountGroupIds = members;

  $$('#filterAccount [data-account-group-mode]').forEach(b => {
    const on = b.dataset.accountGroupMode === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });

  const allAccounts = platformAccounts.length > 0 && platformAccounts.every(a => ids === null || ids.has(a.id));
  const checkedCount = ids === null ? platformAccounts.length : platformAccounts.filter(a => ids.has(a.id)).length;
  const accountAll = `<label class="content-filter-option content-filter-all"><input type="checkbox" data-content-filter-all="account" ${allAccounts ? 'checked' : ''} ${platformAccounts.length ? '' : 'disabled'}/>全选 / 取消全选（当前筛选）</label>`;

  const pendingIndeterminate = [];
  const blocks = groups.map(g => {
    const picked = ids === null ? g.accounts.length : g.accounts.filter(a => ids.has(a.id)).length;
    const groupOn = g.accounts.length > 0 && picked === g.accounts.length;
    if (picked > 0 && !groupOn) pendingIndeterminate.push(g.key);
    const icons = mode === 'platform'
      ? platIcon(platformOf(g.platformId), 14)
      : g.platforms.slice(0, 5).map(pid => platIcon(platformOf(pid), 13)).join('');
    const hint = picked > 0 && !groupOn ? `已选 ${picked}/${g.accounts.length}` : `${g.accounts.length} 个账号`;
    const head = `<label class="content-filter-platform-head content-filter-group-head"><input type="checkbox" data-content-group-select="${esc(g.key)}" ${groupOn ? 'checked' : ''} aria-label="勾选整组：${esc(g.label)}"/>${icons}<b>${esc(g.label)}</b><span>${esc(hint)}</span></label>`;
    // 名称分组里组内昵称必然相同，行内改显示平台；同平台多个账号再补 id 尾号区分
    const perPlatform = {};
    if (mode === 'name') g.accounts.forEach(a => { perPlatform[a.platform] = (perPlatform[a.platform] || 0) + 1; });
    const rows = g.accounts.map(a => {
      const p = platformOf(a.platform);
      const main = mode === 'name' ? p.name : (a.nickname || p.name);
      const tail = mode === 'name' ? (perPlatform[a.platform] > 1 ? String(a.id).slice(-4) : '') : (mode === 'custom' ? p.name : '');
      return `<label class="content-filter-option content-filter-account"><input type="checkbox" data-content-filter="account" data-account-platform="${esc(a.platform)}" value="${esc(a.id)}" ${ids === null || ids.has(a.id) ? 'checked' : ''}/><span>${esc(main)}</span><small>${esc(tail)}</small></label>`;
    }).join('');
    return head + rows;
  }).join('');

  const empty = !platformAccounts.length
    ? '请先选择已有账号的平台'
    : `没有匹配「${esc(S.contentAccountQuery.trim())}」的账号`;
  $('#filterAccountOptions').innerHTML = accountAll + (blocks || `<div class="content-filter-empty">${empty}</div>`);
  $('[data-content-filter-all="account"]').indeterminate = checkedCount > 0 && !allAccounts;
  pendingIndeterminate.forEach(key => {
    const box = $$('#filterAccountOptions [data-content-group-select]').find(el => el.dataset.contentGroupSelect === key);
    if (box) box.indeterminate = true;
  });
}

function renderContentFilters() {
  const platforms = contentAvailablePlatforms();
  const platformAccounts = contentPlatformAccounts();
  const accountIds = S.contentAccountIds;
  const checkedCount = accountIds === null ? platformAccounts.length : platformAccounts.filter(a => accountIds.has(a.id)).length;
  const allAccounts = platformAccounts.length > 0 && checkedCount === platformAccounts.length;
  $('#filterAccountSummary').textContent = !platformAccounts.length ? '无匹配账号' : allAccounts ? `全部账号（${platformAccounts.length}）` : checkedCount ? `已选 ${checkedCount} 个账号` : '未选择账号';
  $('#filterAccountSummary').title = `账号按「${contentAccountModeLabel(S.contentAccountMode)}」分组，点开可切换分组方式或按名称搜索`;
  renderContentAccountOptions(platformAccounts);

  const ids = S.contentPlatformIds;
  const selected = ids === null ? platforms.length : platforms.filter(p => ids.has(p.id)).length;
  const allPlatforms = platforms.length > 0 && selected === platforms.length;
  $('#filterPlatformSummary').textContent = !platforms.length ? '暂无可选平台' : allPlatforms ? '全部平台' : selected ? `已选 ${selected} 个平台` : '未选择平台';
  $('#filterPlatformOptions').innerHTML = `<label class="content-filter-option content-filter-all"><input type="checkbox" data-content-filter-all="platform" ${allPlatforms ? 'checked' : ''} ${platforms.length ? '' : 'disabled'}/>全选 / 取消全选</label>` +
    platforms.map(p => `<label class="content-filter-option"><input type="checkbox" data-content-filter="platform" value="${esc(p.id)}" ${ids === null || ids.has(p.id) ? 'checked' : ''}/><span>${esc(p.name)}</span><small>${p.count} 个账号</small></label>`).join('') +
    (platforms.length ? '' : '<div class="content-filter-empty">请先添加账号</div>');
  $('[data-content-filter-all="platform"]').indeterminate = selected > 0 && !allPlatforms;
}

function contentTargetAccounts() {
  return S.accounts.filter(a => (S.contentAccountIds === null || S.contentAccountIds.has(a.id)) && (S.contentPlatformIds === null || S.contentPlatformIds.has(a.platform)));
}

/* ---- 失效账号的准确标识 ----
 * 只报「失败 3 个」用户根本不知道该去哪个平台重新扫码，所以统一成「平台 · 昵称」。
 * 昵称可能为空（采集未回填），退到平台主页名 / 平台账号 ID，绝不出现空名字。 */
function accountFailLabel(a) {
  if (!a) return '未知账号';
  let plat = String(a.platformName || '').trim();
  if (!plat && S.meta && Array.isArray(S.meta.platforms)) {
    const p = S.meta.platforms.find((x) => x.id === a.platform);
    if (p && p.name) plat = p.name;
  }
  plat = plat || a.platform || '未知平台';
  const name = String(a.nickname || '').trim()
    || String((a.platformProfile || {}).name || '').trim()
    || String(a.platformAccountId || '').trim()
    || a.id;
  return `${plat} · ${name}`;
}

/* 平台展示名：账号上没带 platformName 时退回 meta.platforms 的配置名 */
function platformLabel(a) {
  const direct = String((a && a.platformName) || '').trim();
  if (direct) return direct;
  const id = a && a.platform;
  if (S.meta && Array.isArray(S.meta.platforms)) {
    const p = S.meta.platforms.find((x) => x.id === id);
    if (p && p.name) return p.name;
  }
  return id || '未知平台';
}

/** 当前内容筛选范围内、登录态已被巡检判定失效的账号 */
function contentLostAccounts() {
  return contentTargetAccounts().filter(a => a.loginState === 'logged_out');
}

/** 失效账号清单文案：超过 max 个截断，避免一行几百字 */
function lostAccountsText(list, max = 4) {
  const shown = list.slice(0, max).map(accountFailLabel).join('、');
  return list.length > max ? `${shown} 等 ${list.length} 个` : shown;
}

/** 查询失败分片的清单文案：只点名前几个，避免 hint 一行几百字 */
function failedScopeText(failed, max = 3) {
  const names = failed.map(f => contentScopeLabel(f.scope));
  const shown = names.slice(0, max).join('、');
  return names.length > max ? `${shown} 等 ${names.length} 个` : shown;
}

function invalidateContentQuery() {
  // 只作废旧查询并先按住两个导出按钮；不碰 S.contentsLoading ——
  // 这里不拥有任何一次请求的收尾，置 true 会让按钮永远灰着（加载状态只由 loadContents() 的 settle() 负责）
  S.contentsSeq++;
  $('#btnContentExport').disabled = true;
  $('#btnContentExportSelected').disabled = true;
}

/* 内容搜索统一 debounce：一次查询要拉几千条，每敲一个字符就查会把接口和主线程都打满。
   #contentSearch 与「全局搜索」在内容页时共用这个定时器，不重复起两份查询。 */
function scheduleContentSearch() {
  invalidateContentQuery();
  clearTimeout(contentSearchTimer);
  contentSearchTimer = setTimeout(loadContents, 260);
}

function updateContentSelection() {
  const ids = S.contents.map(c => c.id);
  // 先建 Set 再过滤：原来 ids.includes(id) 是 O(勾选数 × 全量)，几千条时会明显卡顿。
  // 结果为空时跳过裁剪：空结果可能只是筛选/轮询的瞬时状态（loadContents 一开始就把 S.contents 置空），
  // 按空集合过滤会把用户跨页勾好的一批作品全清掉；导出侧有 rows.length !== ids.size 兜底，不会错导
  if (ids.length) {
    const idSet = new Set(ids);
    S.contentSelected = new Set([...S.contentSelected].filter(id => idSet.has(id)));
  }
  const count = S.contentSelected.size;
  // 空结果 + 有勾选：`已勾选 400 / 0 条` 读不通，而且此刻分页条（连带「取消全选」）不渲染，
  // 用户没有任何取消入口，只能等结果回来 —— 文案说清楚，同时下面的「清空勾选」必须一直在
  $('#contentSelectionHint').textContent = !ids.length && count
    ? `已勾选 ${count} 条（当前结果为空，导出勾选不可用）`
    : `已勾选 ${count} / ${ids.length} 条`;
  const clearBtn = $('#btnContentClearSelection');
  if (clearBtn) clearBtn.classList.toggle('hidden', !count);
  syncContentPageSelection();
  const exporting = !!(csvExportState && csvExportState.busy);
  $('#btnContentExport').disabled = S.contentsLoading || S.contentRefreshing || exporting || !ids.length;
  // 空结果时勾选会保留（见上面的跳过裁剪），但当前没有任何行可导，按钮必须跟着灰掉
  $('#btnContentExportSelected').disabled = S.contentsLoading || S.contentRefreshing || exporting || !ids.length || !count;
  // 「删除无链接」只处理勾选里确实没有链接的记录：有链接的勾选不会让按钮亮起
  const deleteBtn = $('#btnContentDeleteLinkless');
  if (deleteBtn) {
    const removable = S.contents.filter(c => S.contentSelected.has(c.id) && !contentHasLink(c)).length;
    deleteBtn.disabled = S.contentsLoading || S.contentRefreshing || exporting || !removable;
    deleteBtn.title = removable
      ? `删除已勾选的 ${removable} 条无链接记录（只删本地内容库记录，不影响平台作品）`
      : '先勾选没有作品链接与分享链接的记录';
  }
}

/* 把勾选状态刷回当前页的 DOM：复选框 + 行高亮 class + 表头「本页全选」三态。
   行高亮走 .is-checked 而不是 tr:has(...)，几千行的表里 :has() 的重算成本太高。 */
function syncContentPageSelection() {
  const inputs = $$('[data-content-select]', $('#contentTable'));
  inputs.forEach(input => {
    const on = S.contentSelected.has(input.dataset.contentSelect);
    input.checked = on;
    const tr = input.closest('tr');
    if (tr) tr.classList.toggle('is-checked', on);
  });
  // 「全选当前结果」按钮文案跟着勾选状态走：全选满了就变成取消入口
  const bulk = $('[data-content-select-all]', $('#contentTable'));
  if (bulk) {
    const total = S.contents.length;
    bulk.disabled = !total;
    bulk.textContent = total > 0 && S.contentSelected.size >= total ? '取消全选' : `全选当前结果（${fmtNum(total)} 条）`;
  }
  const all = $('#selectAllContents');
  if (!all) return;
  const total = inputs.length;
  const picked = inputs.filter(input => input.checked).length;
  all.checked = total > 0 && picked === total;
  all.indeterminate = picked > 0 && picked < total;
}

/* 不同平台有限并行；同平台串行，服务端统一错峰、去重和冷却。 */
async function refreshAllContents() {
  const btn = $('#btnContentRefreshAll');
  if (!btn || S.contentRefreshing) return false;
  if (csvExportState && csvExportState.capturing) { toast('正在截图，请完成后刷新数据', 'warn'); return false; }
  const targets = contentTargetAccounts();
  if (!targets.length) { toast('当前筛选范围内没有账号', 'warn'); return false; }
  if (!requireCurrentCollector(targets)) return false;
  if (!S.meta.collectPolicy) { toast('并行采集服务尚未加载，请重启 AccountHub 后刷新页面', 'warn'); return false; }
  // 平台没接采集适配器（例如星车场这类只读平台）时请求必然失败，先挑出来，别让它拖垮整轮
  const adapterPlatforms = new Set(((S.meta && S.meta.adapters) || []).map(x => x.platform));
  const unsupported = adapterPlatforms.size ? targets.filter(a => !adapterPlatforms.has(a.platform)) : [];
  const runnable = adapterPlatforms.size ? targets.filter(a => adapterPlatforms.has(a.platform)) : targets;
  if (!runnable.length) {
    const msg = `所选账号所属平台均未接入采集（${[...new Set(unsupported.map(platformLabel))].join('、')}）`;
    S.contentRefreshSummary = msg;
    toast(msg, 'warn');
    return false;
  }

  const old = btn.textContent;
  const scopeSelect = $('#contentRefreshScope');
  const refreshScope = scopeSelect?.value === 'all' ? 'all' : 'recent';
  const scopeLabel = refreshScope === 'all' ? '所有项目' : '最近 7 天';
  S.contentRefreshing = true;
  S.contentRefreshSummary = '';
  btn.disabled = true;
  if (scopeSelect) scopeSelect.disabled = true;
  updateContentSelection();
  const pending = [...runnable], active = new Map(), paused = new Map(), failures = [], lostAccounts = [], retries = new Map();
  const limit = Math.min(3, S.meta.collectPolicy.concurrency || 3);
  let ok = 0, needLogin = 0, fail = 0, changed = 0, removed = 0, unchecked = 0, done = 0, cached = 0;
  let settled = false, finishRound = null;
  const roundDone = new Promise(resolve => { finishRound = resolve; });
  const finish = () => { if (settled) return; settled = true; finishRound(); };
  const showProgress = () => {
    if (settled) return; // 整轮已收尾：迟到的调度不能再覆盖摘要和按钮文案
    try {
      const detail = [...active.values()].map(x => `${accountFailLabel(x.account)}（${Math.floor((Date.now() - x.started) / 1000)}秒）`).join('、');
      btn.textContent = `已刷新 ${done}/${runnable.length} · 处理中 ${active.size}`;
      const text = `${scopeLabel} · ${btn.textContent}${detail ? '：' + detail : ''}${pending.length ? ` · 等待 ${pending.length}` : ''}`;
      $('#contentRefreshStatus').textContent = text;
      if (csvExportState && csvExportState.busy) $('#csvExportStatus').textContent = text;
    } catch (e) { /* DOM 节点丢失时不能让整轮刷新停摆 */ }
  };
  // viaPause=true 表示这个账号是被同平台风控连带暂停的，原因属于那个平台而不是它自己
  const record = (a, r, viaPause) => {
    if (settled) return; // 整轮已收尾（例如硬超时），迟到的结果不再计入
    // kind==='busy' = 队列排队超时，一次平台请求都没发出：属于可自愈的拥塞，先自动重排，别判成失败
    const busyTries = r && r.kind === 'busy' ? (retries.get(a.id) || 0) : 0;
    if (r && r.kind === 'busy' && busyTries < 2) {
      retries.set(a.id, busyTries + 1);
      pending.push(a);
      return;
    }
    done++;
    try {
      if (r.ok) {
        ok++; cached += r.cached ? 1 : 0; changed += (r.added || 0) + (r.updated || 0); removed += r.removed || 0;
        if (r.reconciliationComplete === false) unchecked++;
      }
      else {
        if (r.needLogin) { needLogin++; lostAccounts.push(accountFailLabel(a)); } else fail++;
        const base = viaPause ? '同平台触发风控 / 限流，本轮已暂停本平台采集' : (r.reason || r.error || '采集失败');
        const reason = busyTries ? `${base}（排队超时，已重试 ${busyTries} 次）` : base;
        failures.push(`${accountFailLabel(a)}${r.needLogin ? '（登录失效）' : ''}：${reason}`);
        if (r.riskLimited) paused.set(a.platform, r);
      }
    } catch (e) {
      failures.push(`${accountFailLabel(a)}：内部错误：${e.message}`);
    }
  };
  const collect = async a => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 135000);
    try {
      // cache:false —— 用户点「刷新」就要真正回源平台，不能吃服务端 60 秒采集缓存
      return await api('/api/accounts/' + encodeURIComponent(a.id) + '/collect', { method: 'POST', body: JSON.stringify({ cache: false, refreshScope }), signal: controller.signal });
    } catch (e) {
      return e.payload || { ok: false, reason: e.name === 'AbortError' ? '请求超时，请稍后重试' : e.message };
    } finally { clearTimeout(timeout); }
  };
  const ticker = setInterval(showProgress, 1000);
  // 兜底硬超时：单个账号最坏 135 秒，整轮再留余量；到点必须 resolve，否则 contentRefreshing 永久为 true
  const hardTimer = setTimeout(() => {
    const stuck = [...active.values()];
    const queued = [...pending];
    active.clear();
    pending.length = 0;
    stuck.forEach(x => record(x.account, { ok: false, reason: '本轮刷新超时未完成' }));
    // 还没轮到发的也要记账：否则摘要里的成功/失败数对不上用户选中的账号数
    queued.forEach(a => record(a, { ok: false, reason: '本轮刷新超时，尚未开始' }));
    finish();
  }, runnable.length * 150000);
  toast(`开始刷新${scopeLabel}，${runnable.length} 个账号，不同平台最多 ${limit} 个并行，同平台错峰采集…`, 'ok');
  try {
    const pump = () => {
      try {
        for (let i = 0; i < pending.length;) {
          if (paused.has(pending[i].platform)) {
            const a = pending.splice(i, 1)[0];
            record(a, paused.get(a.platform), true);
          }
          else i++;
        }
        while (active.size < limit) {
          const i = pending.findIndex(a => !active.has(a.platform));
          if (i < 0) break;
          const a = pending.splice(i, 1)[0];
          active.set(a.platform, { account: a, started: Date.now() });
          collect(a)
            .then(r => record(a, r))
            .catch(e => { try { record(a, { ok: false, reason: '内部错误：' + ((e && e.message) || e) }); } catch (_) {} })
            .finally(() => { active.delete(a.platform); try { pump(); } catch (e) { console.warn('刷新调度异常', e); } });
        }
        showProgress();
        if (!pending.length && !active.size) finish();
      } catch (e) {
        console.warn('刷新调度异常', e);
        finish(); // 调度自身炸了也要收尾，外层 Promise 不能永远挂着
      }
    };
    pump();
    await roundDone;
    await loadAccounts();
    // 一键刷新收尾：只更新数据，页码保留在用户当前看的那一页
    const loaded = await loadContents({ keepPage: true });
    const bits = [`成功 ${ok} 个`];
    if (cached) bits.push(`其中 ${cached} 个使用最近 60 秒的采集结果`);
    if (needLogin) bits.push(`需登录 ${needLogin} 个`);
    if (fail) bits.push(`失败 / 暂停 ${fail} 个`);
    if (changed) bits.push(`更新 ${changed} 条作品`);
    if (removed) bits.push(`清理 ${removed} 条同日无匹配且未绑定链接的记录`);
    // 状态行常驻展示明细：toast 只活 2.6 秒，掉的账号多了根本看不清
    const lines = [`${scopeLabel}刷新完成，${bits.join(' · ')}`];
    if (unchecked) lines.push(`${unchecked} 个账号未完成存在性校验，保留未确认记录`);
    if (unsupported.length) lines.push(`未接入采集（${unsupported.length} 个）：${lostAccountsText(unsupported)}`);
    if (lostAccounts.length) lines.push(`登录失效（${lostAccounts.length} 个，需打开对应平台窗口重新扫码）：${lostAccounts.join('、')}`);
    if (failures.length) lines.push(`未完成明细：${failures.join('；')}`);
    S.contentRefreshSummary = lines.join('\n');
    $('#contentRefreshStatus').textContent = S.contentRefreshSummary;
    // 导出前的自动刷新要把明细留在弹窗里：否则「未接入采集 / 失败账号」只有关掉弹窗才看得到
    if (csvExportState && csvExportState.busy && $('#csvExportStatus')) $('#csvExportStatus').textContent = S.contentRefreshSummary;
    toast(
      '刷新完成：' + bits.join(' · ') + (lostAccounts.length
        ? `｜登录失效：${lostAccounts.slice(0, 2).join('、')}${lostAccounts.length > 2 ? ` 等 ${lostAccounts.length} 个` : ''}`
        : ''),
      fail || needLogin ? 'warn' : 'ok',
      lostAccounts.length || failures.length ? 8000 : undefined
    );
    return !fail && !needLogin && loaded === true;
  } catch (e) {
    S.contentRefreshSummary = '刷新失败：' + e.message;
    const host = $('#contentRefreshStatus');
    if (host) host.textContent = S.contentRefreshSummary;
    toast(S.contentRefreshSummary, 'err');
    return false;
  } finally {
    clearInterval(ticker);
    clearTimeout(hardTimer);
    S.contentRefreshing = false;
    btn.disabled = false;
    if (scopeSelect) scopeSelect.disabled = false;
    btn.textContent = old;
    updateContentSelection();
  }
}

/* ---- 发布时间的筛选范围 ----
 * 预设精确到「自然日」：今天 / 昨天 / 近 N 天 / 本月 / 上月 / 今年，外加自定义起止日期。
 * 一律用本地时区拼 YYYY-MM-DD —— 早先用 toISOString() 取的是 UTC 日期，
 * 在东八区 08:00 之前会整体少算一天（"近 7 天"漏掉今天、昨天搜不到）。 */
const CONTENT_DATE_PRESETS = {
  0: '全部时间',
  today: '今天',
  yesterday: '昨天',
  7: '近 7 天',
  30: '近 30 天',
  90: '近 90 天',
  month: '本月',
  lastMonth: '上月',
  year: '今年',
  custom: '自定义日期',
};

function dateKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function isDateKey(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !isNaN(new Date(v + 'T00:00:00').getTime());
}

/**
 * 纯函数：预设/自定义 → 闭区间 { from, to }（YYYY-MM-DD，空串表示该侧不限）。
 * - 近 N 天 = 含今天在内的 N 个自然日（N=1 就是今天）；
 * - 起止写反自动对调；非法/空日期按"该侧不限"处理，绝不把脏值传给接口。
 */
function resolveContentDateRange(preset, from, to, today) {
  const base = today instanceof Date && !isNaN(today.getTime()) ? today : new Date();
  const day = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  const shift = (n) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + n);
  const key = String(preset == null ? '0' : preset);
  let a = '';
  let b = '';

  if (!key || key === '0' || key === 'all') return { from: '', to: '' };
  if (key === 'today') {
    a = dateKey(day); b = a;
  } else if (key === 'yesterday') {
    a = dateKey(shift(-1)); b = a;
  } else if (key === 'month') {
    a = dateKey(new Date(day.getFullYear(), day.getMonth(), 1)); b = dateKey(day);
  } else if (key === 'lastMonth') {
    a = dateKey(new Date(day.getFullYear(), day.getMonth() - 1, 1));
    b = dateKey(new Date(day.getFullYear(), day.getMonth(), 0)); // 上个月最后一天（自动处理大小月/闰年）
  } else if (key === 'year') {
    a = dateKey(new Date(day.getFullYear(), 0, 1)); b = dateKey(day);
  } else if (key === 'custom') {
    a = isDateKey(from) ? String(from) : '';
    b = isDateKey(to) ? String(to) : '';
  } else {
    const n = Number(key);
    if (!Number.isFinite(n) || n < 1) return { from: '', to: '' };
    a = dateKey(shift(-(Math.floor(n) - 1))); b = dateKey(day);
  }

  if (a && b && a > b) { const t = a; a = b; b = t; }
  return { from: a, to: b };
}

function contentDateRange() {
  const preset = $('#filterRange') ? $('#filterRange').value : '0';
  const from = $('#contentDateFrom') ? $('#contentDateFrom').value : '';
  const to = $('#contentDateTo') ? $('#contentDateTo').value : '';
  return resolveContentDateRange(preset, from, to, new Date());
}

/** 让工具条上的日期控件与当前预设保持一致：自定义才展开两个日期框，并把实际生效的区间写在旁边 */
function syncContentDateUI() {
  const select = $('#filterRange');
  const box = $('#contentDateCustom');
  const hint = $('#contentDateHint');
  const preset = select ? select.value : '0';
  if (box) box.classList.toggle('hidden', preset !== 'custom');
  if (preset === 'custom') {
    const fromEl = $('#contentDateFrom');
    const toEl = $('#contentDateTo');
    // 刚切到自定义时先用「近 7 天」兜个底，否则两个空框没有任何提示，用户不知道能搜什么
    if (fromEl && toEl && !fromEl.value && !toEl.value) {
      const seed = resolveContentDateRange('7', '', '', new Date());
      fromEl.value = seed.from;
      toEl.value = seed.to;
    }
  }
  if (hint) {
    const range = contentDateRange();
    // 输入框里的值绝不回写：用户先改起始日期时，若顺手把结束日期也改掉，
    // 自动对调会让两次输入互相打架（改一次跳一次），所以只在提示里说明查询用的是先后顺序。
    const reversed = preset === 'custom' && $('#contentDateFrom') && $('#contentDateTo')
      && $('#contentDateFrom').value && $('#contentDateTo').value
      && $('#contentDateFrom').value > $('#contentDateTo').value;
    hint.textContent = range.from || range.to
      ? (range.from || '不限') + ' ~ ' + (range.to || '不限') + (reversed ? '（已按先后对调）' : '')
      : '';
  }
}

function contentQueryParams() {
  const params = new URLSearchParams();
  const q = $('#contentSearch').value.trim();
  if (q) params.set('q', q);
  if (S.contentAccountIds !== null) params.set('accountIds', JSON.stringify([...S.contentAccountIds].sort()));
  if (S.contentPlatformIds !== null) params.set('platformIds', JSON.stringify([...S.contentPlatformIds].sort()));
  const range = contentDateRange();
  if (range.from) params.set('from', range.from);
  if (range.to) params.set('to', range.to);
  return params.toString();
}

function contentRecordIdentity(content, accountMap) {
  const account = accountMap.get(content.accountId);
  return account ? { ...content, accountName: account.nickname || content.accountName, platform: account.platform } : content;
}

/** 分片查询的展示名：优先「平台 · 昵称」，平台分片退回平台名 */
function contentScopeLabel(scope) {
  if (!scope) return '全部范围';
  if (scope.accountId) {
    const a = S.accounts.find(x => x.id === scope.accountId);
    return a ? accountFailLabel(a) : scope.accountId;
  }
  if (scope.platform) {
    const p = (S.meta && Array.isArray(S.meta.platforms) || []).find(x => x.id === scope.platform);
    return p && p.name ? p.name : scope.platform;
  }
  return '全部范围';
}

async function fetchContentMatches(query) {
  // Fan out using existing single-account/platform APIs, including on older services.
  const base = new URLSearchParams(query);
  const accountIds = base.has('accountIds') ? JSON.parse(base.get('accountIds')) : null;
  const platformIds = base.has('platformIds') ? JSON.parse(base.get('platformIds')) : null;
  base.delete('accountIds'); base.delete('platformIds');
  if ((accountIds && !accountIds.length) || (platformIds && !platformIds.length)) return { total: 0, contents: [], failed: [] };
  const scopes = accountIds !== null
    ? accountIds.filter(id => S.accounts.some(a => a.id === id && (platformIds === null || platformIds.includes(a.platform)))).map(id => ({ accountId: id }))
    : platformIds !== null ? platformIds.map(platform => ({ platform })) : [{}];
  // 一个账号查询失败不该让整张表「加载失败」：分片跑 allSettled，成功多少显示多少
  const results = await Promise.allSettled(scopes.map(scope => {
    const params = new URLSearchParams(base);
    Object.entries(scope).forEach(([k, v]) => params.set(k, v));
    return api('/api/contents?' + params.toString(), { signal: AbortSignal.timeout(15000) });
  }));
  const accountMap = new Map(S.accounts.map(a => [a.id, a]));
  const rows = new Map();
  const failed = [];
  let total = 0;
  results.forEach((settled, i) => {
    if (settled.status !== 'fulfilled') {
      const reason = settled.reason || {};
      failed.push({ scope: scopes[i], message: reason.message || '请求失败' });
      return;
    }
    const r = settled.value || {};
    total += Number(r.total || 0);
    (r.contents || []).forEach(c => {
      // Display the latest identity for the owning account, including with older services.
      const record = contentRecordIdentity(c, accountMap);
      if (accountIds !== null && !accountIds.includes(record.accountId)) return;
      if (platformIds !== null && !platformIds.includes(record.platform)) return;
      rows.set(record.id || [record.accountId, record.platform, record.extId].join(':'), record);
    });
  });
  // 全部失败 = 一条都没取到，仍按「加载失败」处理，避免空表被当成「没有内容」
  if (scopes.length && failed.length === scopes.length) {
    throw new Error(failed.map(f => `${contentScopeLabel(f.scope)}：${f.message}`).join('；'));
  }
  return { total, contents: [...rows.values()].sort((a, b) => String(b.publishedAt || b.uploadedAt || '').localeCompare(String(a.publishedAt || a.uploadedAt || '')) || String(a.id).localeCompare(String(b.id))), failed };
}

function contentSourceLabel(c) {
  return c.source === 'distribution' ? '分发自动记录' : c.source === 'demo' ? '示例数据' : '真实采集';
}

function contentPublicationLabel(c) {
  return { uploaded: '已上传待发布', published: '已发布', reviewing: '审核中', failed: '上传后处理失败' }[c.publicationStatus]
    || (c.source === 'distribution' ? '待核验' : '已采集');
}

function contentMetricValue(c, key) {
  if (c.source === 'distribution' && c.stats?.[key] == null) return '';
  return Number(c.stats?.[key]) || 0;
}

function contentMissingLinkLabel(c) {
  if (c.source === 'distribution' && !c.extId) {
    return c.publicationStatus === 'uploaded' || c.publicationStatus === 'failed' ? '发布后获取作品链接' : '等待核验作品链接';
  }
  return '平台暂未提供作品链接';
}

/* 轻量签名：轮询时判断「这批记录有没有变」，绝不能对几千条做全字段 JSON.stringify（几 MB 字符串）。
   前半段是几个会变化的标量，后半段是一条滚动哈希 —— 兜住标题修正、账号改名、
   截图元数据被服务端清掉、播放量变化这类时间戳看不出来的变化。
   哈希输入都是短字符串，500~5000 行也只占几毫秒，远低于一次整表重排。 */
function contentRowsSignature(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let maxCollected = '', maxPublished = '', withShare = 0, hash = 0;
  for (const c of list) {
    const row = c || {};
    const collected = String(row.collectedAt || '');
    if (collected > maxCollected) maxCollected = collected;
    const published = String(row.publishedAt || '');
    if (published > maxPublished) maxPublished = published;
    if (row.shareUrl) withShare++;
    const stats = row.stats || {};
    const shot = (row.dataScreenshot && row.dataScreenshot.url) || '';
    const line = [
      row.id, row.title, row.accountName, row.accountId, row.platform, row.source,
      // extId 也要进签名：链接单元格 /「等待核验作品链接」文案都依赖它，只变 extId 时不重画会停在旧文案
      row.extId || '',
      row.publicationStatus, published, row.uploadedAt || '', row.url || '', row.shareUrl || '',
      stats.views, stats.likes, stats.comments, stats.shares, stats.favs,
      shot, row.screenshotError ? 1 : 0,
    ].join('\u0001');
    for (let i = 0; i < line.length; i++) hash = (hash * 31 + line.charCodeAt(i)) | 0;
  }
  return `${list.length}|${maxCollected}|${maxPublished}|${withShare}|${hash}`;
}

// Poll the local records while this view is open. Platform refresh stays on the
// explicit refresh button, including its selected seven-day/all-items scope.
async function refreshRecordedContents() {
  if (S.view !== 'content' || S.contentsLoading || S.contentRefreshing || S.contentsAutoRefreshing || csvExportState?.busy) return;
  S.contentsAutoRefreshing = true;
  const seq = S.contentsSeq;
  const query = contentQueryParams();
  try {
    const result = await fetchContentMatches(query);
    if (S.view === 'content' && seq === S.contentsSeq && !S.contentRefreshing && !csvExportState?.busy &&
        contentRowsSignature(result.contents || []) !== contentRowsSignature(S.contents)) await loadContents({ keepPage: true });
  } catch (e) { /* The next local poll can recover without interrupting the table. */ }
  finally { S.contentsAutoRefreshing = false; }
}

function contentUrl(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? String(value) : ''; }
  catch { return ''; }
}

/* 「无链接」口径：作品链接与分享链接都不可用。删除按钮只对这类记录开放，与后端一致。 */
function contentHasLink(c) {
  return !!(c && (contentUrl(c.url) || contentUrl(c.shareUrl)));
}

/* 需要补分享链接的行：视频号 + 还没有链接 +（分发作品必须已核验到 extId） */
function contentLinkCandidate(c) {
  return !!c && c.platform === 'channels' && !contentUrl(c.shareUrl) && (c.source !== 'distribution' || !!c.extId);
}

/* 点作品/分享链接 = 在账号的浏览器里同时开三个窗口（后台 / 前台 / 百度时间）。
   后台必须用账号自己的浏览器：创作者中心只认那个 profile 里的登录 Cookie。
   按住 Ctrl（⌘）/Shift 再点仍是原生行为——用本机浏览器打开这条链接。 */
const CONTENT_PANELS_HINT = '在账号浏览器里同时打开：创作者中心后台 / 客户端前台 / 百度时间（页面顶部就是实时时钟）。按住 Ctrl（⌘）再点＝用本机浏览器打开这条链接';

function contentLinksCell(c, opts = {}) {
  const work = contentUrl(c.url);
  const share = contentUrl(c.shareUrl);
  const links = [];
  const panels = ` data-content-panels="${esc(c.id)}" title="${esc(CONTENT_PANELS_HINT)}"`;
  const link = (label, url) => `<div class="content-link-item"><span class="muted-sm">${label}</span><a href="${esc(url)}" target="_blank" rel="noopener" class="content-url"${panels}>${esc(url)}</a><button class="btn btn-sm btn-ghost" data-copy-link="${esc(url)}">复制</button></div>`;
  if (work || share) links.push(`<button type="button" class="btn btn-sm btn-ghost content-panels-btn"${panels}>三屏打开</button>`);
  if (work) links.push(link('作品链接', work));
  if (share && share !== work) links.push(link('分享链接', share));
  if (c.linkError) links.push(`<span class="muted-sm">${esc(c.linkError)}</span>`);
  // 补链只跑当前页的前 20 条（见 fillContentLinks）：没轮到的行不能一直挂着「正在获取」，
  // 收尾时用 opts.autoFilling=false 重画成中性文案
  else if (!share && c.platform === 'channels' && (c.source !== 'distribution' || c.extId)) links.push(`<span class="muted-sm">${opts.autoFilling === false ? '未自动获取，导出时会补齐' : '正在自动获取分享链接…'}</span>`);
  if (!links.length) links.push(`<span class="muted-sm">${contentMissingLinkLabel(c)}</span>`);
  // 没有作品链接、也没有分享链接：给一个就地删除入口（批量入口在工具栏「删除无链接」）
  if (!work && !share) links.push(`<button type="button" class="btn btn-sm btn-ghost content-delete-linkless" data-content-delete="${esc(c.id)}" title="删除这条没有链接的记录（只删本地内容库记录，不影响平台作品）">删除</button>`);
  return `<div class="content-links">${links.join('')}</div>`;
}

/* 三屏打开：服务端拿这个账号自己的浏览器开三个窗口（后台 / 前台 / 百度时间）。
   账号浏览器是单进程 long-lived 的，重复点只会多开窗口，所以这里再加一道防抖。 */
let contentPanelsBusy = false;
async function openContentPanels(id) {
  if (!id) return;
  if (contentPanelsBusy) return toast('上一次三屏打开还没结束，稍等一下再点', 'warn');
  contentPanelsBusy = true;
  const hint = toast('正在启动账号浏览器，同时打开后台 / 前台 / 百度时间…', '', 12000);
  try {
    const r = await api('/api/contents/' + encodeURIComponent(id) + '/panels', { method: 'POST', body: '{}' });
    const panels = Array.isArray(r.panels) ? r.panels : [];
    const opened = panels.filter(p => p.ok);
    const missing = panels.filter(p => !p.ok);
    if (hint) hint.remove();
    if (!opened.length) {
      return toast('三屏打开失败：' + (r.error || missing.map(p => p.label + ' ' + (p.error || '未打开')).join('；')), 'err', 7000);
    }
    const skipped = missing.length ? '｜未打开：' + missing.map(p => p.label + '（' + (p.error || '失败') + '）').join('；') : '';
    toast('已打开 ' + opened.length + ' 个窗口：' + opened.map(p => p.label).join(' / ') + skipped, missing.length ? 'warn' : 'ok', 7000);
  } catch (e) {
    if (hint) hint.remove();
    toast('三屏打开失败：' + e.message, 'err', 7000);
  } finally {
    contentPanelsBusy = false;
  }
}

/** 删除勾选里没有链接的记录：有链接的一律跳过（服务端会再校验一次）。 */
async function deleteLinklessContents(ids) {
  const idSet = new Set((ids || []).map(String));
  const targets = S.contents.filter(c => idSet.has(c.id) && !contentHasLink(c));
  if (!targets.length) return toast('勾选的作品都有链接，没有可删除的无链接记录', 'warn');
  const preview = targets.slice(0, 5).map(c => '· ' + (c.title || '(无标题)')).join('\n');
  if (!confirm(`删除 ${targets.length} 条没有链接的作品记录？\n\n${preview}${targets.length > 5 ? `\n…共 ${targets.length} 条` : ''}\n\n只删本地内容库记录，不影响平台上的作品，也不删任务历史。`)) return;
  try {
    const r = await api('/api/contents/delete', { method: 'POST', body: JSON.stringify({ ids: targets.map(c => c.id) }) });
    const skipped = Array.isArray(r.skipped) ? r.skipped.length : 0;
    toast(`已删除 ${r.removed || 0} 条无链接记录${skipped ? `，跳过 ${skipped} 条已有链接的记录` : ''}`, r.removed ? 'ok' : 'warn');
  } catch (e) {
    return toast('删除失败：' + e.message, 'err');
  }
  // 重新拉一次当前范围，命中数与分页一并校正（勾选会被 updateContentSelection 按新结果裁剪）
  await loadContents({ keepPage: true });
}

function contentScreenshotUrl(value) {
  // Screenshot files are served only from the app's dedicated local directory.
  return /^\/content-screenshots\/[a-zA-Z0-9_-]+\.png$/.test(String(value || '')) ? value : '';
}

function contentScreenshotCell(c) {
  if (c.screenshotError) return `<div class="content-screenshot-cell"><span class="content-screenshot-error">截图未完成：${esc(c.screenshotError)}</span><small>${esc(fmtDate(c.screenshotAttemptedAt, true))}</small></div>`;
  const shot = c.dataScreenshot;
  const url = shot && contentScreenshotUrl(shot.url);
  if (!url) return '<span class="muted-sm">勾选导出后生成</span>';
  return `<div class="content-screenshot-cell"><a href="${esc(url)}" target="_blank" rel="noopener" title="查看${esc(c.title)}的后台数据截图"><img src="${esc(url)}" loading="lazy" alt="${esc(c.title)}的后台数据截图"/></a><small>${esc(fmtDate(shot.capturedAt, true))} · ${shot.kind === 'list-row' ? '后台作品行' : '作品数据页'}</small></div>`;
}

/* ================= 分页切片 ================= */
/* 总页数：空结果也算 1 页，避免除零和「第 0 页」这种文案 */
function contentPageCount(total, size) {
  const n = Math.max(0, Number(total) || 0);
  const per = CONTENT_PAGE_SIZES.includes(Number(size)) ? Number(size) : CONTENT_PAGE_SIZE_DEFAULT;
  return Math.max(1, Math.ceil(n / per));
}

/* 把页码夹进合法范围，返回当前页的切片边界（start 含、end 不含） */
function contentPageRange(total, page, size) {
  const n = Math.max(0, Number(total) || 0);
  const per = CONTENT_PAGE_SIZES.includes(Number(size)) ? Number(size) : CONTENT_PAGE_SIZE_DEFAULT;
  const pages = contentPageCount(n, per);
  const current = Math.min(Math.max(1, Math.floor(Number(page) || 1)), pages);
  const start = (current - 1) * per;
  return { total: n, page: current, pages, size: per, start, end: Math.min(n, start + per) };
}

/* 当前页的数据：越界的 S.contentsPage 在这里被就地夹到合法页码 */
function contentPageRows(rows = S.contents) {
  const list = Array.isArray(rows) ? rows : [];
  const range = contentPageRange(list.length, S.contentsPage, S.contentsPageSize);
  S.contentsPage = range.page;
  return list.slice(range.start, range.end);
}

/* 页码按钮：最多 7 个数字 + 省略号，首末页始终可见 */
function contentPageNumbers(page, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const shown = new Set([1, pages, page]);
  // 当前页左右各留 2 个，再向外补到 7 个（末页附近优先贴住当前页，别跑回开头）
  for (let d = 1; d <= 2; d++) {
    if (page - d >= 1) shown.add(page - d);
    if (page + d <= pages) shown.add(page + d);
  }
  for (let d = 3; shown.size < 7; d++) {
    let added = false;
    if (page - d >= 1) { shown.add(page - d); added = true; }
    if (shown.size < 7 && page + d <= pages) { shown.add(page + d); added = true; }
    if (!added) break;
  }
  for (let p = 2; shown.size < 7 && p < pages; p++) shown.add(p);
  return [...shown].sort((a, b) => a - b);
}

/* 分页条：放在 #contentTable 的 innerHTML 里，事件走容器上已有的委托（不再重复绑定） */
function contentPaginationHtml(range) {
  const { total, page, pages, size, start, end } = range;
  const nums = contentPageNumbers(page, pages);
  const seq = [];
  nums.forEach((n, i) => {
    if (i && n - nums[i - 1] > 1) seq.push('<span class="content-page-gap">…</span>');
    seq.push(`<button type="button" class="btn btn-sm btn-ghost content-page-btn${n === page ? ' is-active' : ''}" data-content-page="${n}"${n === page ? ' aria-current="page"' : ''}>${n}</button>`);
  });
  return `<div class="content-pagination" data-content-pagination role="navigation" aria-label="内容分页">
      <span class="content-pagination-info">共 ${fmtNum(total)} 条 · 第 ${total ? start + 1 : 0}–${end} 条</span>
      <div class="content-pagination-pages">
        <button type="button" class="btn btn-sm btn-ghost" data-content-page="prev"${page <= 1 ? ' disabled' : ''}>上一页</button>
        ${seq.join('')}
        <button type="button" class="btn btn-sm btn-ghost" data-content-page="next"${page >= pages ? ' disabled' : ''}>下一页</button>
      </div>
      ${contentSelectAllHtml(total)}
      <label class="content-pagination-size">每页
        <select data-content-page-size aria-label="每页显示条数">${CONTENT_PAGE_SIZES.map(n => `<option value="${n}"${n === size ? ' selected' : ''}>${n}</option>`).join('')}</select>
        条
      </label>
    </div>`;
}

/* 「全选当前结果」入口：表头复选框只是本页全选，跨页勾选原来得逐页点，这里补一个一次性入口。
   文案跟着勾选状态走：全选满了就变成「取消全选」。 */
function contentSelectAllHtml(total) {
  const all = Math.max(0, Number(total) || 0);
  const done = all > 0 && S.contentSelected.size >= all;
  return `<button type="button" class="btn btn-sm btn-ghost content-select-all" data-content-select-all${all ? '' : ' disabled'}>${done ? '取消全选' : `全选当前结果（${fmtNum(all)} 条）`}</button>`;
}

/* ---- 表格维度显示 ----
   勾选 = 显示。隐藏只是给整列（表头 + 每行单元格）加 hidden，不重画表格：
   滚动位置、正在自动补的分享链接、行勾选状态都原样保留；恢复时同理。 */
function contentVisibleColumns() {
  return CONTENT_COLUMNS.filter(c => !S.contentHiddenColumns.has(c.key));
}

function contentHiddenColumnLabels() {
  return CONTENT_COLUMNS.filter(c => S.contentHiddenColumns.has(c.key)).map(c => c.label);
}

/* 表格宽度下限 = 常驻勾选列 + 当前可见列的固定宽度之和；全显示时 1620px */
function contentTableMinWidth() {
  return CONTENT_COLUMN_PICK_WIDTH + contentVisibleColumns().reduce((sum, c) => sum + c.width, 0);
}

function contentColumnGroupState(group) {
  const cols = CONTENT_COLUMNS.filter(c => c.group === group);
  return { total: cols.length, visible: cols.filter(c => !S.contentHiddenColumns.has(c.key)).length };
}

/* 面板只在初始化时整块画一次；之后勾选/组头三态由 syncContentColumnIndicators() 原地同步 */
function renderContentColumnOptions() {
  const host = $('#filterColumnsOptions');
  if (!host) return;
  host.innerHTML = CONTENT_COLUMN_GROUPS.map(g => {
    const state = contentColumnGroupState(g.key);
    const options = CONTENT_COLUMNS.filter(c => c.group === g.key).map(c =>
      `<label class="content-filter-option content-column-option"><input type="checkbox" data-content-column="${esc(c.key)}" ${S.contentHiddenColumns.has(c.key) ? '' : 'checked'}/><span>${esc(c.label)}</span></label>`
    ).join('');
    return `<div class="content-columns-group">
      <label class="content-columns-group-head"><input type="checkbox" data-content-column-group="${esc(g.key)}" ${state.visible === state.total ? 'checked' : ''}/><b>${esc(g.label)}</b><span class="content-columns-count" data-content-column-count="${esc(g.key)}">${state.visible}/${state.total}</span></label>
      ${options}
    </div>`;
  }).join('');
  syncContentColumnIndicators();
}

function syncContentColumnIndicators() {
  const hidden = contentHiddenColumnLabels();
  const summary = $('#filterColumnsSummary');
  if (summary) {
    summary.textContent = hidden.length ? `已隐藏 ${hidden.length} 项` : '显示维度';
    summary.title = hidden.length ? `表格当前隐藏：${hidden.join('、')}` : '选择要在表格里显示的维度';
  }
  $$('#filterColumnsOptions [data-content-column]').forEach(cb => {
    cb.checked = !S.contentHiddenColumns.has(cb.dataset.contentColumn);
  });
  $$('#filterColumnsOptions [data-content-column-group]').forEach(cb => {
    const state = contentColumnGroupState(cb.dataset.contentColumnGroup);
    cb.checked = state.total > 0 && state.visible === state.total;
    cb.indeterminate = state.visible > 0 && state.visible < state.total;
    const count = $(`[data-content-column-count="${cb.dataset.contentColumnGroup}"]`);
    if (count) count.textContent = `${state.visible}/${state.total}`;
  });
}

function saveContentHiddenColumns() {
  try {
    if (S.contentHiddenColumns.size) localStorage.setItem(CONTENT_HIDDEN_COLUMNS_KEY, JSON.stringify([...S.contentHiddenColumns]));
    else localStorage.removeItem(CONTENT_HIDDEN_COLUMNS_KEY);
  } catch (e) { /* 隐私模式下忽略 */ }
}

function applyContentColumnVisibility() {
  const table = $('#contentTable table.content-data-table');
  if (!table) return;
  $$('[data-col]', table).forEach(el => { el.hidden = S.contentHiddenColumns.has(el.dataset.col); });
  // 宽度要和 min-width 一起写死：只写 min-width 时表格宽度走 auto 算法，浏览器会额外
  // 把勾选列撑宽几像素（36 → 41），列宽和 CSS 里声明的维度宽度对不上。
  const width = contentTableMinWidth() + 'px';
  table.style.width = width;
  table.style.minWidth = width;
}

/* 所有切换都走这里：先落状态再同步 UI。全隐会被拒绝（拒绝时把勾选框拨回状态里的样子） */
function commitContentHiddenColumns(next) {
  const valid = new Set([...next].filter(key => CONTENT_COLUMN_KEYS.has(key)));
  if (valid.size >= CONTENT_COLUMNS.length) {
    toast('至少保留一项维度；点「全部显示」可恢复', 'warn');
    syncContentColumnIndicators();
    return false;
  }
  S.contentHiddenColumns = valid;
  saveContentHiddenColumns();
  applyContentColumnVisibility();
  syncContentColumnIndicators();
  return true;
}

function setContentColumnVisible(key, visible) {
  const next = new Set(S.contentHiddenColumns);
  if (visible) next.delete(key); else next.add(key);
  return commitContentHiddenColumns(next);
}

function setContentColumnGroupVisibility(group, visible) {
  const next = new Set(S.contentHiddenColumns);
  CONTENT_COLUMNS.filter(c => c.group === group).forEach(c => { if (visible) next.delete(c.key); else next.add(c.key); });
  return commitContentHiddenColumns(next);
}

/* opts.autoFilling=false：这次重画后面不会再有补链任务（例如轮询触发的整表重画），
   没链接的行就直说「未自动获取」，别渲染成永远转圈的「正在自动获取分享链接」 */
function renderContentTable(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const range = contentPageRange(list.length, S.contentsPage, S.contentsPageSize);
  S.contentsPage = range.page; // 越界页码就地夹到末页
  const pageRows = list.slice(range.start, range.end);
  const pickedOnPage = pageRows.filter(c => S.contentSelected.has(c.id)).length;
  const allChecked = pageRows.length > 0 && pickedOnPage === pageRows.length;
  $('#contentTable').innerHTML = `<div class="content-table-scroll"><table class="content-data-table">
    <thead><tr><th data-col="pick"><input id="selectAllContents" type="checkbox" title="本页全选" aria-label="本页全选：勾选当前页全部作品"${allChecked ? ' checked' : ''}/></th><th data-col="title">标题</th><th data-col="screenshot">后台数据截图</th><th data-col="links">作品 / 分享链接</th><th data-col="account">账号</th><th data-col="platform">平台</th><th class="num" data-col="views">播放</th><th class="num" data-col="likes">点赞</th><th class="num" data-col="comments">评论</th><th class="num" data-col="shares">分享</th><th class="num" data-col="favs">收藏</th><th data-col="dates">发布时间 / 上传时间</th><th data-col="status">发布状态</th><th data-col="source">来源</th></tr></thead>
    <tbody>${pageRows.map(c => {
      const p = platformOf(c.platform);
      const metric = key => contentMetricValue(c, key) === '' ? '—' : fmtNum(contentMetricValue(c, key));
      const checked = S.contentSelected.has(c.id);
      return `<tr${checked ? ' class="is-checked"' : ''}>
        <td data-col="pick"><input type="checkbox" data-content-select="${esc(c.id)}" aria-label="勾选作品：${esc(c.title)}" ${checked ? 'checked' : ''}/></td>
        <td class="cell-title" data-col="title" title="${esc(c.title)}">${esc(c.title)}</td>
        <td data-col="screenshot" data-content-screenshot="${esc(c.id)}">${contentScreenshotCell(c)}</td>
        <td data-col="links" data-content-links="${esc(c.id)}">${contentLinksCell(c, { autoFilling: opts.autoFilling !== false })}</td>
        <td data-col="account"><span class="link-cell" data-open-account="${esc(c.accountId)}">${esc(c.accountName)}</span></td>
        <td data-col="platform"><span class="plat-badge">${platIcon(p, 14)}${esc(p.name)}</span></td>
        <td class="num" data-col="views"><b>${metric('views')}</b></td><td class="num" data-col="likes">${metric('likes')}</td>
        <td class="num" data-col="comments">${metric('comments')}</td><td class="num" data-col="shares">${metric('shares')}</td><td class="num" data-col="favs">${metric('favs')}</td>
        <td data-col="dates">${c.publishedAt ? fmtDate(c.publishedAt) : c.uploadedAt ? '上传 ' + fmtDate(c.uploadedAt) : '—'}</td>
        <td data-col="status"><span class="pill ${['uploaded', 'reviewing', 'failed'].includes(c.publicationStatus) ? 'pill-warn' : 'pill-gray'}">${contentPublicationLabel(c)}</span></td>
        <td data-col="source"><span class="pill ${c.source === 'distribution' ? 'pill-gray' : 'pill-ok'}">${contentSourceLabel(c)}</span></td>
      </tr>`;
    }).join('')}</tbody></table></div>${range.total ? contentPaginationHtml(range) : ''}`;
  // 重建后按 S.contentSelected 重算表头三态（本页全选语义）
  syncContentPageSelection();
  // 表格是整段重画的：隐藏维度和宽度下限必须跟着新 DOM 重新落一遍
  applyContentColumnVisibility();
}

/* 翻页/改每页条数只需重画当前页，不重新请求接口 */
function reRenderContentPage() {
  renderContentTable(S.contents);
  updateContentSelection();
}

/* 翻页/改每页条数后给新一页补分享链接（只在没有补链任务在跑时启动，避免翻页把请求刷爆） */
let contentLinkRefillQueued = false;
function fillContentLinksForPage() {
  if (S.contentsLinksPending) {
    // 上一轮还在跑时不能并发起新的；但重画会把新一页的行重新标成「正在自动获取」，
    // 旧那轮的收尾只改得到已经脱离文档的单元格 —— 所以等它结束后必须补补一次，否则这些行永远在转圈
    if (contentLinkRefillQueued) return;
    contentLinkRefillQueued = true;
    S.contentsLinksPending
      .then(() => { contentLinkRefillQueued = false; if (!S.contentsLinksPending) fillContentLinksForPage(); })
      .catch(() => { contentLinkRefillQueued = false; });
    return;
  }
  if (!S.contents.length) return;
  const seq = S.contentsSeq;
  // 按身份清空、不按 seq：补链在途时用户改筛选只会自增 seq（invalidateContentQuery 不碰 pending），
  // 那样 finally 里的 seq 比较失败，pending 会一直挂着一个「已结算」的 Promise，
  // 挡住翻页/改每页条数的补链，直到下一次 loadContents 才被清掉
  let run;
  run = fillContentLinks(contentPageRows(S.contents), seq)
    .catch(() => {})
    .finally(() => { if (S.contentsLinksPending === run) S.contentsLinksPending = null; });
  S.contentsLinksPending = run;
}

async function fillContentLinks(rows, seq) {
  // 只补当前页渲染出来的那几行，并封顶 20 条：原来把全量几百条都拿去逐个拉起浏览器
  const list = Array.isArray(rows) ? rows : [];
  const pending = list.filter(contentLinkCandidate).slice(0, CONTENT_LINK_FILL_LIMIT);
  let index = 0, done = 0, failed = 0;
  const hint = $('#contentLinkHint');
  if (!pending.length) { if (hint) hint.textContent = ''; return; }
  // 补链期间可能撞上重画（轮询 / 改名触发的 refreshSilently 会把 S.contents 里的记录整个换成新对象）：
  // 结果只写在手里的旧对象上就等于丢了 —— 表格和内存里都不剩。所以写回时按 id 找「当前活着」的那条记录，
  // 单元格也按 id 从当前 DOM 重新取（重画过的旧单元格已经脱离文档）
  let cells = new Map($$('[data-content-links]', $('#contentTable')).map(el => [el.dataset.contentLinks, el]));
  const cellFor = id => {
    const el = cells.get(id);
    if (el && el.isConnected) return el;
    cells = new Map($$('[data-content-links]', $('#contentTable')).map(x => [x.dataset.contentLinks, x]));
    return cells.get(id) || null;
  };
  const liveRecord = c => {
    const live = S.contents.find(x => x.id === c.id);
    if (!live || live === c) return live || c;
    if (c.shareUrl && !live.shareUrl) live.shareUrl = c.shareUrl;
    if (c.linkError && !live.linkError) live.linkError = c.linkError;
    return live;
  };
  const writeHint = () => {
    if (!hint) return;
    hint.textContent = `自动获取分享链接 ${done}/${pending.length}`;
  };
  const worker = async () => {
    while (index < pending.length && seq === S.contentsSeq) {
      const c = pending[index++];
      try {
        const r = await api('/api/contents/' + encodeURIComponent(c.id) + '/share-link', { method: 'POST', body: '{}' });
        if (!contentUrl(r.shortUrl)) throw new Error('平台暂未返回有效的分享链接');
        c.shareUrl = r.shortUrl;
      } catch (e) { c.linkError = '分享链接暂不可用：' + e.message; failed++; }
      done++;
      if (seq !== S.contentsSeq) return;
      // 先写回当前记录再取单元格：即使这一行已经不在当前页，结果也要留在 S.contents 里
      const live = liveRecord(c);
      const cell = cellFor(c.id);
      if (cell) cell.innerHTML = contentLinksCell(live);
      // 提示文案每 5 条写一次，别每条都动 DOM
      if (done % 5 === 0) writeHint();
    }
  };
  await worker();
  if (seq !== S.contentsSeq) return;
  // 收尾：封顶 20 条之外的行拿不到结果，必须把「正在自动获取」换成中性文案，否则那几十行永远在转圈。
  // 整页重画一次而不是只改没轮到的行：补到链接的行如果在补链期间被重画过，单元格里也还挂着「正在自动获取」
  let skipped = 0;
  for (const c of list) {
    const cell = cellFor(c.id);
    if (!cell) continue;
    // 用当前记录渲染：重画过的话 list 里那条已经是旧对象，拿它判断会漏掉刚补回来的链接
    const live = liveRecord(c);
    if (contentLinkCandidate(live) && !live.linkError) skipped++;
    cell.innerHTML = contentLinksCell(live, { autoFilling: false });
  }
  if (!hint) return;
  // 明确写「本页还有多少条没自动获取」，别让人把「已获取 20 条」当成整页都补齐了
  const got = done - failed;
  hint.textContent = `分享链接：已获取 ${got} 条${skipped ? `，本页其余 ${skipped} 条未自动获取` : ''}${failed ? `，${failed} 条暂不可用` : ''}`;
}

async function loadContents(opts = {}) {
  const seq = ++S.contentsSeq;
  // 筛选/账号/日期/搜索词变化都走这里：页码回到第 1 页（同一份结果的翻页不走这条路径）；
  // 后台轮询 / 刷新收尾 / 单行取链接传 keepPage:true，保留用户正在看的那一页
  S.contentsPage = opts.keepPage ? S.contentsPage : 1;
  // 新一轮查询开始就复位后台补链接的 Promise：否则「无结果 / 异常」分支里旧 pending 不会被 finally 清掉，
  // 导出会一直等一个早已死掉的 Promise（测试里也会白等到超时）
  S.contentsLinksPending = null;
  let box = null;
  let settled = false;
  // 「加载中」只覆盖表格数据本身：成功、失败、无结果、被新查询取代，都必须由最后一次请求收尾，
  // 否则 refreshAllContents() 之类依赖 finally 的路径一旦漏掉，导出按钮会永久灰着点不动。
  const settle = () => {
    if (settled) return;
    settled = true;
    if (seq !== S.contentsSeq) return; // 已有更新的查询接管，交由它收尾
    S.contentsLoading = false;
    updateContentSelection();
  };
  try {
    const query = contentQueryParams();
    box = $('#contentTable');
    S.contents = [];
    S.contentsLoading = true;
    // 刷新时保留已勾选的作品：导出勾选、刷新后再导出都依赖这份勾选，加载完成后按新结果过滤
    $('#contentSelectionHint').textContent = `已勾选 ${S.contentSelected.size} 条`;
    $('#btnContentExport').disabled = true;
    $('#btnContentExportSelected').disabled = true;
    $('#contentLinkHint').textContent = '';
    box.innerHTML = '<div class="empty">加载中…</div>';
    const r = await fetchContentMatches(query);
    if (seq !== S.contentsSeq) return false;
    const failed = Array.isArray(r.failed) ? r.failed : [];
    S.contents = r.contents || [];
    S.contentsQuery = query;
    const totalViews = S.contents.reduce((sum, c) => sum + (Number((c.stats || {}).views) || 0), 0);
    // 搜索范围里有失效账号，就要说清楚是谁 —— 否则「搜不到」会被当成平台没有这条内容
    const lost = contentLostAccounts();
    const lostNote = lost.length
      ? ` · ${lost.length} 个账号登录失效（${lostAccountsText(lost)}），结果可能不全`
      : '';
    // 只有部分账号查不到时照样渲染已取回的内容，但必须点明缺了谁
    // 分片既可能是单账号也可能是单平台：按实际分片说人话，别把平台说成账号
    const failedUnit = failed.length && failed.every(f => f.scope && f.scope.accountId) ? '个账号' : '个范围';
    const failedNote = failed.length
      ? ` · ${failed.length} ${failedUnit}查询失败（${failedScopeText(failed)}）`
      : '';
    // 「命中」是服务端匹配到的总数，「当前结果」是这一轮实际拿回来、可导出的条数（分页只影响屏幕显示）
    // 0 结果时不能还宣称「可导出」：此刻两个导出按钮都灰着，文案得跟着按钮走
    const exportNote = S.contents.length ? '（可导出，分页展示）' : '';
    $('#contentHint').textContent = `命中 ${r.total} 条 · 当前结果 ${S.contents.length} 条${exportNote} · 合计播放 ${fmtNum(totalViews)}${lostNote}${failedNote}`;
    const statusHost = $('#contentRefreshStatus');
    // 只在没在刷新时写这段文案：refreshAllContents() 结束后要在这里留「刷新完成：…」摘要，不能被覆盖
    if (statusHost && !S.contentRefreshing) {
      if (failed.length) {
        statusHost.textContent = '部分内容未取回：' + failed.map(f => `${contentScopeLabel(f.scope)}：${f.message}`).join('；');
      } else if (String(statusHost.textContent || '').startsWith('部分内容未取回：')) {
        // 本轮全部成功：清掉上一轮留下的失败文案，否则用户会一直以为数据不全
        statusHost.textContent = '';
      }
    }
    if (!S.contents.length) {
      box.innerHTML = `<div class="empty"><b>没有匹配的内容</b>换个关键词，或先给账号采集数据${
        lost.length
          ? `<br><span class="muted-sm">当前范围有 ${lost.length} 个账号登录失效，不在结果里：${esc(lostAccountsText(lost, 6))}</span>`
          : ''
      }</div>`;
      settle();
      return true;
    }
    renderContentTable(S.contents);
    // 表格已经可导出，立刻放行按钮；补分享链接要逐个拉起浏览器，绝不能挂在加载状态里
    settle();
    // 后台补链接：不 await，异常吞掉，函数内部自带 seq 守卫；只补当前页渲染出来的行
    // 收尾同样按身份清空（理由见 fillContentLinksForPage）：seq 变了也必须把自己那一格放掉
    let run;
    run = fillContentLinks(contentPageRows(S.contents), seq)
      .catch(() => {})
      .finally(() => { if (S.contentsLinksPending === run) S.contentsLinksPending = null; });
    S.contentsLinksPending = run;
    return true;
  } catch (e) {
    if (seq === S.contentsSeq) {
      if (box) box.innerHTML = `<div class="empty"><b>加载失败</b>${esc(e.message)}</div>`;
      // 表格清空了，提示行不能还挂着上一次成功的「命中 N 条」
      const hint = $('#contentHint');
      if (hint) hint.textContent = `加载失败：${e.message}`;
    }
    return false;
  } finally {
    settle();
  }
}

const CONTENT_CSV_FIELDS = [
  {
    "key": "title",
    "label": "标题",
    "index": 0
  },
  {
    "key": "account",
    "label": "账号",
    "index": 1
  },
  {
    "key": "platform",
    "label": "平台",
    "index": 2
  },
  {
    "key": "publishedAt",
    "label": "发布时间",
    "index": 3
  },
  {
    "key": "views",
    "label": "播放量",
    "index": 4
  },
  {
    "key": "likes",
    "label": "点赞",
    "index": 5
  },
  {
    "key": "comments",
    "label": "评论",
    "index": 6
  },
  {
    "key": "shares",
    "label": "分享",
    "index": 7
  },
  {
    "key": "favorites",
    "label": "收藏",
    "index": 8
  },
  {
    "key": "url",
    "label": "作品 / 分享链接",
    "index": 9
  },
  {
    "key": "linkStatus",
    "label": "链接状态",
    "index": 10
  },
  {
    "key": "source",
    "label": "数据来源",
    "index": 11
  },
  {
    "key": "collectedAt",
    "label": "采集时间",
    "index": 12
  },
  {
    "key": "extId",
    "label": "作品ID",
    "index": 13
  }
];
const CSV_FIELDS_KEY = 'account-hub.csv-fields.v1';
let csvExportState = null;
/** 作品链接与分享链接合并成一列：去重后按「作品链接 → 分享链接」顺序拼接 */
function contentLinkText(c) {
  return [contentUrl(c.url), contentUrl(c.shareUrl)].filter((url, i, list) => url && list.indexOf(url) === i).join(' ');
}
function contentCsv(rows, fieldKeys = CONTENT_CSV_FIELDS.map(f => f.key), linksPending = false) {
  const selected = CONTENT_CSV_FIELDS.filter(f => fieldKeys.includes(f.key));
  if (!selected.length) throw new Error('请至少选择一个导出字段');
  const escapeCsv = value => {
    let text = String(value == null ? '' : value);
    if (typeof value === 'string' && /^[\s\u0000-\u001f]*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  };
  const data = rows.map(c => {
    const st = c.stats || {};
    // 后台补分享链接还没跑完时，视频号「没链接」是「还没取到」而不是「平台没提供」
    const linkPending = linksPending && c.platform === 'channels' && !contentUrl(c.shareUrl);
    const linkStatus = c.linkError
      || (contentUrl(c.shareUrl) || contentUrl(c.url) ? '已获取' : c.source === 'distribution' && !c.extId ? contentMissingLinkLabel(c) : linkPending ? '分享链接获取中' : '平台暂未提供链接');
    const values = [c.title, c.accountName, platformOf(c.platform).name, c.publishedAt ? fmtDate(c.publishedAt, true) : '',
      contentMetricValue(c, 'views'), contentMetricValue(c, 'likes'), contentMetricValue(c, 'comments'), contentMetricValue(c, 'shares'), contentMetricValue(c, 'favs'),
      contentLinkText(c), linkStatus,
      contentSourceLabel(c) + (c.source === 'distribution' ? '（' + contentPublicationLabel(c) + '）' : ''),
      c.collectedAt ? fmtDate(c.collectedAt, true) : '', c.extId ? "'" + c.extId : ''];
    return selected.map(field => values[field.index]);
  });
  return '\ufeff' + [selected.map(field => field.label), ...data].map(row => row.map(escapeCsv).join(',')).join('\r\n') + '\r\n';
}

function updateCsvFields() {
  const busy = !!(csvExportState && csvExportState.busy);
  const captureInput = $('#csvCaptureScreenshots');
  const canCapture = csvExportState?.scope === 'selected' && csvExportRows().length > 0;
  if (!canCapture) captureInput.checked = false;
  const count = $$('#csvExportFields input:checked').length;
  $('#csvFieldsCount').textContent = `已选 ${count} / ${CONTENT_CSV_FIELDS.length} 个字段`;
  $('#csvExportConfirm').disabled = busy || !count;
  const capture = $('#csvCaptureScreenshots').checked;
  const refresh = $('#csvRefreshFirst').checked;
  // 按钮文案跟着勾选状态走，避免「写着刷新、其实直接导出」的误导；两个都勾时两个信息都要留在文案里
  $('#csvExportConfirm').textContent = busy
    ? (capture && refresh ? '正在刷新并截图导出…' : capture ? '正在截图并导出…' : refresh ? '正在刷新并导出…' : '正在导出…')
    : capture && refresh ? '刷新并导出 Excel' : capture ? '导出 Excel' : refresh ? '刷新并导出' : '导出 CSV';
  $$('#csvExportMask input, #csvExportMask button').forEach(el => { if (el.id !== 'csvExportConfirm') el.disabled = busy; });
  captureInput.disabled = busy || !canCapture;
  updateCsvScope();
}
/** 导出范围：勾选作品 / 当前表格；选中条数取自打开弹窗时的勾选快照 */
function csvExportRows(state = csvExportState) {
  if (!state) return [];
  return state.scope === 'selected' ? S.contents.filter(c => state.ids.has(c.id)) : S.contents;
}
function updateCsvScope() {
  const state = csvExportState;
  if (!state) return;
  const picked = S.contents.filter(c => state.ids.has(c.id)).length;
  $('#csvScopeSelectedCount').textContent = picked ? `已勾选 ${picked} 条` : '尚未勾选';
  $('#csvScopeAllCount').textContent = `共 ${S.contents.length} 条`;
  $$('#csvExportMask input[name="csvExportScope"]').forEach(el => {
    el.checked = el.value === state.scope;
    el.disabled = !!state.busy || (el.value === 'selected' && !picked);
  });
  const rows = csvExportRows();
  $('#csvExportScope').textContent = state.scope === 'selected'
    ? `导出范围：勾选的作品，本次导出 ${rows.length} 条（当前表格共 ${S.contents.length} 条）。`
    : `导出范围：当前表格全部作品，本次导出 ${rows.length} 条。`;
}
function closeCsvExport() {
  if (csvExportState && csvExportState.busy) return;
  const focus = csvExportState && csvExportState.returnFocus;
  csvExportState = null;
  $('#csvExportMask').classList.add('hidden');
  if (focus && focus.isConnected && !focus.disabled) focus.focus();
}
async function exportContents(preferSelected = false) {
  if (S.contentRefreshing) return toast('账号数据正在刷新，请完成后导出', 'warn');
  if (csvExportState && csvExportState.busy) return;
  if (S.contentsQuery !== contentQueryParams()) await loadContents();
  if (!S.contents.length) return toast('没有可导出的作品数据', 'warn');
  const ids = new Set(S.contentSelected);
  const picked = S.contents.filter(c => ids.has(c.id)).length;
  if (preferSelected && !picked) return toast('请先勾选要导出的作品', 'warn');
  // 默认跟着当前勾选走：勾了作品就默认只导出勾选的那几条，没勾才导出整张表
  const scope = picked ? 'selected' : 'all';
  let keys = CONTENT_CSV_FIELDS.map(f => f.key);
  try {
    const saved = JSON.parse(localStorage.getItem(CSV_FIELDS_KEY) || 'null');
    if (Array.isArray(saved) && saved.some(k => keys.includes(k))) {
      // 旧版本「作品链接 / 分享链接」是两个字段，合并后把 shareUrl 折算成 url
      const normalized = saved.map(k => k === 'shareUrl' ? 'url' : k);
      keys = keys.filter(k => normalized.includes(k));
    }
  } catch (e) {}
  csvExportState = { scope, ids, query: contentQueryParams(), returnFocus: document.activeElement, busy: false };
  $('#csvRefreshFirst').checked = false;
  $('#csvCaptureScreenshots').checked = false;
  $('#csvExportStatus').textContent = '默认导出表格里最近一次采集的数据；勾选「导出前刷新账号数据」才会回源重新采集。刷新时不同平台最多 3 个账号并行，同平台间隔至少 5 秒；刷新一律回源平台，不复用最近 60 秒的采集结果。遇到验证 / 限流暂停该平台至少 10 分钟；刷新失败时不会自动导出旧数据。';
  $('#csvExportFields').innerHTML = CONTENT_CSV_FIELDS.map(f => `<label class="csv-field-option"><input type="checkbox" value="${f.key}" ${keys.includes(f.key) ? 'checked' : ''}/><span>${f.label}</span></label>`).join('');
  updateCsvFields();
  $('#csvExportMask').classList.remove('hidden');
  const scopeInput = $('#csvExportMask input[name="csvExportScope"]:checked');
  (scopeInput || $('#csvExportFields input')).focus();
}
async function confirmCsvExport() {
  const state = csvExportState;
  if (!state || state.busy) return;
  const keys = $$('#csvExportFields input:checked').map(input => input.value);
  if (!keys.length) return updateCsvFields();
  if (state.query !== contentQueryParams()) { $('#csvExportStatus').textContent = '筛选条件已变化，请关闭后重新选择导出。'; return; }
  const refresh = $('#csvRefreshFirst').checked;
  const capture = $('#csvCaptureScreenshots').checked;
  if (capture && (state.scope !== 'selected' || !state.ids.size)) {
    $('#csvExportStatus').textContent = '请先勾选作品，并选择「仅导出勾选的作品」后截图导出。';
    return;
  }
  state.busy = true;
  updateCsvFields();
  updateContentSelection();
  let url;
  try {
    if (refresh) {
      $('#csvExportStatus').textContent = '正在刷新所选账号的数据，请稍候…';
      if (!await refreshAllContents()) throw new Error('刷新未全部成功，尚未导出文件。' + (S.contentRefreshSummary || '请确认账号已登录、采集服务已更新后重试。'));
    }
    if (state.query !== contentQueryParams() || S.contentsQuery !== state.query) throw new Error('刷新期间筛选范围发生变化，请重新打开导出。');
    const rows = csvExportRows(state);
    if (!rows.length) throw new Error(state.scope === 'selected' ? '勾选的作品已不在当前结果中，请重新勾选后导出。' : '刷新后没有可导出的作品。');
    if (state.scope === 'selected' && rows.length !== state.ids.size) throw new Error('部分勾选作品已不在当前结果中，请重新勾选后导出。');
    // 后台补分享链接可能还在跑：最多等 3 秒，等不到就照常导出，但链接状态要写「获取中」而不是「平台暂未提供」
    if (S.contentsLinksPending) {
      $('#csvExportStatus').textContent = '正在补齐视频号分享链接…';
      await Promise.race([S.contentsLinksPending, new Promise(r => setTimeout(r, 3000))]);
    }
    const linksPending = !!S.contentsLinksPending;
    const screenshotLimit = Math.min(500, Math.max(1, Number(S.meta.contentScreenshots?.maxRows) || 500));
    if (capture && rows.length > screenshotLimit) throw new Error(`含截图的 Excel 每次最多导出 ${screenshotLimit} 条作品，当前 ${rows.length} 条；请减少勾选作品后重试。`);
    let screenshotFailures = 0;
    let blob;
    if (capture) {
      state.capturing = true;
      $('#csvExportStatus').textContent = `正在为勾选的 ${rows.length} 条作品截图并生成 Excel，请稍候；未完成的截图将在表格中注明原因。`;
      const response = await fetch('/api/contents/export-xlsx', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: rows.map(c => c.id), fieldKeys: keys }),
        signal: AbortSignal.timeout(rows.length * 135000 + 15000),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || result.reason || 'Excel 生成失败，请重试');
      }
      blob = await response.blob();
      screenshotFailures = Math.min(rows.length, Math.max(0, Number(response.headers.get('X-Content-Screenshot-Failed')) || 0));
    } else blob = new Blob([contentCsv(rows, keys, linksPending)], { type: 'text/csv;charset=utf-8' });
    url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = (state.scope === 'selected' ? '勾选作品_' : '作品数据_') + fmtDate(new Date().toISOString(), true).replace(/[ :]/g, '-') + (capture ? '.xlsx' : '.csv');
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    try { localStorage.setItem(CSV_FIELDS_KEY, JSON.stringify(keys)); } catch (e) {}
    state.busy = false;
    closeCsvExport();
    // 截图会回写截图元数据，表格必须重画才能看到新图；但这是「重画」不是「换查询」，
    // 不能把用户翻到的页码重置回第 1 页
    if (capture) await loadContents({ keepPage: true });
    // 3 秒没补完就照常导出，但要告诉用户还有多少条视频号分享链接在后台继续补
    const stillPending = rows.filter(c => c.platform === 'channels' && !contentUrl(c.shareUrl)).length;
    toast(`已导出 ${rows.length} 条作品、${keys.length} 个字段${capture ? `，截图 ${rows.length - screenshotFailures} 条${screenshotFailures ? `，${screenshotFailures} 条未完成（原因见表格）` : ''}` : ''}${refresh ? '（已刷新）' : ''}${stillPending ? `；另有 ${stillPending} 条视频号分享链接仍在后台补齐` : ''}`, screenshotFailures || stillPending ? 'warn' : 'ok');
  } catch (e) {
    state.busy = false;
    $('#csvExportStatus').textContent = e.message;
    updateCsvFields();
  } finally {
    state.capturing = false;
    updateContentSelection();
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/* 复制到剪贴板：优先 Clipboard API，非安全上下文退到 execCommand */
async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) {
    return false;
  }
}

/* ================= 一键分发 ================= */
const DIST_MODES = {
  preview: '仅预览（不发布）',
  confirm: '填好待确认',
  auto: '自动提交',
  fill: '填好待确认',
  submit: '自动提交',
};

const DIST_STATUS = {
  pending: ['待处理', 'pill-gray'],
  running: ['执行中', 'pill-run'],
  success: ['成功', 'pill-ok'],
  need_confirm: ['待确认', 'pill-warn'],
  // 停在分步断点上等人确认：不是失败，也不是完成
  paused: ['已暂停', 'pill-warn'],
  failed: ['失败', 'pill-bad'],
  skipped: ['已跳过', 'pill-gray'],
  // 用户点刷新终止了这次分发：不是失败，是"先停在这儿"，还可以再分发一次
  cancelled: ['已终止', 'pill-gray'],
};

// 平台侧终态（由发布引擎回查页面文案得出，不是本地推测）
const PLATFORM_STATUS = {
  // 旧词表：改造前的任务只可能是这四种，历史记录继续按它显示
  // 旧 success 只代表"页面说发布成功"，证明不了公开可见 —— 不能再叫「已发布」，真正的已发布看新词表的 published
  success: ['已提交', 'pill-run'],
  reviewing: ['审核中', 'pill-run'],
  rejected: ['被拒/失败', 'pill-bad'],
  unknown: ['未确认', 'pill-gray'],
  // 新词表（lib/job-status.js PLATFORM_STATUSES）：填好未提交 / 结果未明 / 已提交 必须分开说
  none: ['平台无记录', 'pill-gray'],
  editor_ready: ['已填好未提交', 'pill-warn'],
  draft_saved: ['草稿已保存', 'pill-ok'],
  submit_unknown: ['结果未明', 'pill-bad'],
  submitted: ['已提交', 'pill-run'],
  scheduled: ['已定时', 'pill-run'],
  published: ['已发布', 'pill-ok'],
};

/* ---- 新语义词表：目标 / 执行状态 / 自校验结论 ----
 * 文案与后端 lib/job-status.js、lib/job-validation.js 对齐：
 * 执行状态只回答"这次跑到哪"，平台状态回答"平台上有没有"，两者都不许合并成一句"成功"。 */
const DIST_GOALS = ['upload', 'submit'];

const GOAL_LABEL = {
  preview: ['仅检查', 'pill-gray'],
  upload: ['上传待确认', 'pill-run'],
  submit: ['自动提交', 'pill-warn'],
};

const EXECUTION_STATUS = {
  queued: ['排队中', 'pill-gray'],
  running: ['执行中', 'pill-run'],
  retry_wait: ['等待重试', 'pill-run'],
  blocked: ['待处理', 'pill-warn'],
  completed: ['已完成', 'pill-ok'],
  failed: ['失败', 'pill-bad'],
  cancelled: ['已取消', 'pill-gray'],
};

// pass/fail 是"查过了"；pending/unverified 是"没查完 / 平台没给证据"，都不能当通过
const VALIDATION_STATUS = {
  pass: ['通过', 'pill-ok'],
  fail: ['未通过', 'pill-bad'],
  pending: ['校验中', 'pill-run'],
  unverified: ['有项未验证', 'pill-warn'],
  skip: ['已跳过', 'pill-gray'],
  empty: ['无记录', 'pill-gray'],
};

const JOB_STATUS = {
  pending: ['排队中', 'pill-gray'],
  queued: ['排队中', 'pill-gray'],
  running: ['进行中', 'pill-run'],
  // 有条目停在分步断点上：任务没结束，等人点「继续」
  paused: ['已暂停', 'pill-warn'],
  finished: ['已完成', 'pill-ok'],
  done: ['已完成', 'pill-ok'],
  failed: ['失败', 'pill-bad'],
  // 刷新终止：任务停在这儿，记录留着，随时可以重试
  cancelled: ['已终止', 'pill-gray'],
  canceled: ['已终止', 'pill-gray'],
};

function goalStatusOf(goal) {
  return GOAL_LABEL[goal] || ['—', 'pill-gray'];
}

function executionStatusOf(status) {
  return EXECUTION_STATUS[status] || null;
}

function validationStatusOf(status) {
  return VALIDATION_STATUS[status] || VALIDATION_STATUS.empty;
}

/** 目标 → 旧 mode（服务端执行器仍按 mode 分支，兼容旧 mode 字段） */
function goalToMode(goal) {
  return goal === 'preview' ? 'preview' : goal === 'submit' ? 'submit' : 'fill';
}

/** 旧 mode → 目标：confirm/auto 是更早的词表，历史任务和草稿里都可能有 */
function modeToGoal(mode) {
  if (mode === 'preview') return 'preview';
  if (mode === 'submit' || mode === 'auto') return 'submit';
  return 'upload';
}

/** 目标 → 运行方式（服务端 /api/distribute/run 只认 virtual-display / headed）：
 *  「后台全自动上传」跑在虚拟屏幕上，执行中可接管到前台；
 *  「前台上传（自己确认）」就是要人看着办，用有头窗口。 */
function distExecutionMode(goal) {
  return goal === 'submit' ? 'virtual-display' : 'headed';
}

/** 切换执行目标并同步两张卡片：preview 是旧词表，历史草稿恢复时并入前台上传。 */
function setDistGoal(goal) {
  S.distGoal = goal === 'submit' ? 'submit' : 'upload';
  S.distMode = goalToMode(S.distGoal);
  $$('#distModes .mode-card').forEach((card) => {
    const on = card.dataset.goal === S.distGoal;
    card.classList.toggle('active', on);
    const radio = card.querySelector('input');
    if (radio) radio.checked = on;
  });
  syncDistGuard();
}

function distStatusOf(s) {
  return DIST_STATUS[s] || [s || '未知', 'pill-gray'];
}

function jobStatusOf(s) {
  return JOB_STATUS[s] || [s || '未知', 'pill-gray'];
}

// 旧版本会在任务开始前把「正在核对已缓存的平台同步关系」预写进所有待处理条目，
// 而现在发布链路根本不查询平台，排队中的账号会一直挂着一句并不存在的进度。
// 渲染时把它归一成真实状态，旧数据和新任务都不会再误导。
function displayItemMessage(item) {
  const message = String(item?.message || '');
  if (item?.status === 'pending' && message.includes('正在核对已缓存的平台同步关系')) return '排队中，等待前一个账号完成';
  return message || '—';
}

function fmtSize(bytes) {
  const v = Number(bytes) || 0;
  if (!v) return '';
  return v >= 1048576 ? (v / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(v / 1024)) + ' KB';
}

function activeAccounts() {
  return S.accounts.filter((a) => !a.deleted && !a.archived);
}

/* ---- 按当前内容类型筛账号：不能发的平台不进目标账号列表 ---- */

/**
 * 专有平台（platforms.js 里标了 proprietary 的，目前只有星车场）是否允许进分发列表。
 * 两道闸都在服务端 /api/proprietary：全局开关 + 平台勾选；前端只做镜像，
 * 真正的拦截在 /api/distribute/run（手改请求也绕不过去）。
 */
const DIST_PROP_TITLE = '关闭后，星车场这类专有平台账号会从目标账号列表整体隐藏；已建任务不受影响';
function distProprietaryAllows(platformId) {
  const platform = platformOf(platformId);
  if (!platform || !platform.proprietary) return true;
  const cfg = S.proprietary || {};
  const row = (cfg.platforms || {})[platformId];
  return !!(cfg.enabled && row && row.enabled);
}

function distPublishableAccounts() {
  return activeAccounts().filter((a) =>
    platformSupportsType(a.platform, S.distType)
    && distProprietaryAllows(a.platform));
}

/** 加载专有平台配置并把分发页开关同步成服务端的真实状态 */
async function loadProprietaryConfig() {
  const box = $('#distProprietary');
  try {
    const r = await api('/api/proprietary');
    const platforms = {};
    for (const row of r.platforms || []) {
      platforms[row.id] = { enabled: !!row.proprietaryEnabled, accountId: (row.account && row.account.id) || '', accountName: (row.account && row.account.name) || '' };
    }
    S.proprietary = { enabled: r.enabled !== false, platforms };
    if (box) {
      box.checked = !!S.proprietary.enabled;
      box.disabled = false;
      box.parentElement.title = DIST_PROP_TITLE;
    }
  } catch (error) {
    // 读不到配置就**不能假装开关是开的**：宁可把开关标成不可用，也不要让用户以为
    // 星车场已经参与分发（实际被服务端拦下）。保持 S.proprietary 上一次已知值，只禁用控件。
    if (box) {
      box.disabled = true;
      box.parentElement.title = '专有平台配置读取失败，请刷新页面后重试';
    }
    console.warn('[proprietary] 配置读取失败：', error.message);
  }
  return S.proprietary;
}

/** 分发页顶部开关：写回服务端后重新筛账号，并把已被隐藏的账号从「已选」里清掉 */
async function setProprietaryEnabled(next) {
  const box = $('#distProprietary');
  if (box) box.disabled = true;
  try {
    await api('/api/proprietary/settings', { method: 'POST', body: JSON.stringify({ enabled: !!next }) });
    await loadProprietaryConfig();
    const removed = pruneDistAccountsForProprietary();
    renderDistAccounts();
    syncDistGuard();
    if (removed.length) {
      toast(`已隐藏 ${removed.length} 个专有平台账号：${[...new Set(removed.map((a) => distAccountPlatformName(a)))].join('、')}`, 'warn', 4200);
    } else {
      toast(next ? '已开启：专有平台可参与分发' : '已关闭：专有平台已从目标账号隐藏', 'ok', 2600);
    }
  } catch (error) {
    if (box) box.checked = !next;
    toast('切换失败：' + error.message, 'err', 4000);
  } finally {
    if (box) box.disabled = false;
  }
}

/** 切开关后把当前已选里、按新配置已不可见的账号剔除，返回被剔除的账号 */
function pruneDistAccountsForProprietary() {
  if (!S.accounts.length) return [];
  const byId = new Map(activeAccounts().map((a) => [a.id, a]));
  const removed = [];
  S.distAccountIds = S.distAccountIds.filter((id) => {
    const account = byId.get(id);
    if (!account || distProprietaryAllows(account.platform)) return true;
    removed.push(account);
    return false;
  });
  return removed;
}

/** 被当前内容类型挡掉的平台名（用于提示"已隐藏哪些平台"） */
function distBlockedPlatforms() {
  const allowed = new Set(distPublishableAccounts().map((a) => a.platform));
  const names = new Map();
  for (const a of activeAccounts()) {
    if (allowed.has(a.platform) || names.has(a.platform)) continue;
    // 专有平台被隐藏是"开关没开"，不是"不支持该内容类型"，混在这里会给出错误指引
    if (platformOf(a.platform).proprietary) continue;
    names.set(a.platform, distAccountPlatformName(a));
  }
  return [...names.values()];
}

/** 把已选里不支持当前内容类型的账号去掉，返回被去掉的账号（切换类型时用） */
function pruneDistAccountsForType() {
  if (!S.accounts.length) return [];
  const byId = new Map(activeAccounts().map((a) => [a.id, a]));
  const removed = [];
  S.distAccountIds = S.distAccountIds.filter((id) => {
    const account = byId.get(id);
    if (!account || platformSupportsType(account.platform, S.distType)) return true;
    removed.push(account);
    return false;
  });
  return removed;
}

function reportPrunedDistAccounts(removed) {
  if (!removed.length) return;
  const platforms = [...new Set(removed.map((a) => distAccountPlatformName(a)))];
  toast(`已自动取消 ${removed.length} 个不支持${distTypeLabel(S.distType)}的账号：${platforms.join('、')}`, 'warn', 4200);
}

function isJobDone(job) {
  if (!job) return false;
  if (['finished', 'done', 'failed', 'cancelled'].includes(job.status)) return true;
  if (['pending', 'queued', 'running', 'scheduled'].includes(job.status)) return false;
  const items = job.items || [];
  if (!items.length) return false;
  return items.every((i) => i.status !== 'pending' && i.status !== 'running');
}

/**
 * 还在等后台核验作品列表的条目。
 * 任务虽然结束了，这些条目仍会被自动收口成成功，所以前端要继续轮询，
 * 否则用户要手动刷新才能看到"待确认"变成"成功"。
 */
function autoPendingItems(job) {
  return ((job && job.items) || []).filter(
    (i) => i.status === 'need_confirm' && i.autoConfirm && i.autoConfirm.status === 'pending'
  );
}

function isDistJobRunning() {
  return !!(S.distJob && S.distJob.status !== 'scheduled' && !isJobDone(S.distJob));
}

/* ---- 目标账号多选 ---- */
let distSyncManager = null;
let distSyncController = null;
let distSyncPanel = null;
function ensureDistSyncManager() {
  if (!distSyncManager && window.PlatformSync) distSyncManager = PlatformSync.createManager({ request: api, getAccounts: () => activeAccounts().map(account => ({ ...account, platformName: platformOf(account.platform).name })) });
  return distSyncManager;
}
function paintDistSyncPlan() {
  if (!distSyncController) return;
  distSyncPanel?.render(distSyncController.state);
  PlatformSync.decorateAccounts($('#distAccounts'), distSyncController.state, distSyncManager.getAccounts());
  syncDistGuard();
}
function updateDistSyncPlan() {
  const manager = ensureDistSyncManager();
  if (!manager || !$('#distSyncPlan')) return;
  if (!distSyncController) {
    distSyncController = manager.createController(paintDistSyncPlan);
    distSyncPanel = PlatformSync.createPanel($('#distSyncPlan'), manager, distSyncController, { gotoAccounts: () => setView('accounts') });
  }
  distSyncController.update(S.distAccountIds, S.distType);
  paintDistSyncPlan();
}
function acceptDistSyncPlan(plan, ids, type) {
  distSyncController?.accept(plan, ids, type);
}

function distAccountName(account) {
  return window.AccountGroups.accountName(account) || '待同步昵称';
}

function distAccountPlatformName(account) {
  return platformOf(account.platform).name || account.platformName || '未知平台';
}

function distAccountGroupName(account) {
  return String((account && account.group) || '').trim() || UNGROUPED_NAME;
}

function distAccountIsFiltered() {
  return !!(S.distAccountQuery.trim() || S.distAccountGroups.length || S.distAccountPlatforms.length || S.distAccountsPicked);
}

function distAccountKeyword(account) {
  return [distAccountName(account), account.nickname, account.rawNickname, account.nameGroup, account.group, distAccountPlatformName(account), account.id]
    .join(' ').normalize('NFC').toLocaleLowerCase();
}

/** 组别、平台两个维度取交集，再叠加搜索与「仅看已选」 */
function filteredDistAccounts() {
  const query = S.distAccountQuery.trim().normalize('NFC').toLocaleLowerCase();
  const picked = new Set(S.distAccountIds);
  const groups = new Set(S.distAccountGroups);
  const platforms = new Set(S.distAccountPlatforms);
  return distPublishableAccounts().filter(a =>
    (!platforms.size || platforms.has(a.platform)) &&
    (!groups.size || groups.has(distAccountGroupName(a))) &&
    (!S.distAccountsPicked || picked.has(a.id)) &&
    (!query || distAccountKeyword(a).includes(query)));
}

/** 组别选项：默认分组置顶、未分组置底，其余按账号数降序（与账号页同一口径） */
function distAccountGroupOptions(list) {
  const counts = new Map();
  list.forEach(a => {
    const name = distAccountGroupName(a);
    counts.set(name, (counts.get(name) || 0) + 1);
  });
  const weight = (n) => (n === '默认分组' ? 0 : n === UNGROUPED_NAME ? 2 : 1);
  return [...counts.entries()].map(([name, total]) => ({ name, total }))
    .sort((a, b) => weight(a.name) - weight(b.name) || b.total - a.total || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/** 平台选项：按平台清单顺序排列，只列当前内容类型能发的平台 */
function distAccountPlatformOptions(list) {
  const order = (S.meta ? S.meta.platforms : []).map(p => p.id);
  const rank = pid => order.includes(pid) ? order.indexOf(pid) : order.length;
  const counts = new Map();
  list.forEach(a => counts.set(a.platform, (counts.get(a.platform) || 0) + 1));
  return [...counts.entries()].map(([id, total]) => ({
    id,
    name: distAccountPlatformName(list.find(a => a.platform === id) || { platform: id }),
    total,
  })).sort((a, b) => rank(a.id) - rank(b.id) || String(a.id).localeCompare(String(b.id)));
}

/**
 * 组别 × 平台双维筛选栏。两个维度都多选，跨维取交集；计数跟随搜索和另一个维度，
 * 这样点一个组别就能看到组里各平台有多少账号。
 */
function renderDistAccountFilters(list) {
  const query = S.distAccountQuery.trim().normalize('NFC').toLocaleLowerCase();
  const bySearch = query ? list.filter(a => distAccountKeyword(a).includes(query)) : list;

  const groupOptions = distAccountGroupOptions(list);
  const platformOptions = distAccountPlatformOptions(list);
  const groupNames = new Set(groupOptions.map(o => o.name));
  const platformIds = new Set(platformOptions.map(o => o.id));
  // 账号被删、改了分组或内容类型后，丢掉已不存在的筛选值，避免筛出空列表又找不到可取消的 chip
  S.distAccountGroups = S.distAccountGroups.filter(name => groupNames.has(name));
  S.distAccountPlatforms = S.distAccountPlatforms.filter(id => platformIds.has(id));
  const groups = new Set(S.distAccountGroups);
  const platforms = new Set(S.distAccountPlatforms);

  const inPlatform = platforms.size ? bySearch.filter(a => platforms.has(a.platform)) : bySearch;
  const inGroup = groups.size ? bySearch.filter(a => groups.has(distAccountGroupName(a))) : bySearch;
  const groupCounts = new Map();
  inPlatform.forEach(a => {
    const name = distAccountGroupName(a);
    groupCounts.set(name, (groupCounts.get(name) || 0) + 1);
  });
  const platformCounts = new Map();
  inGroup.forEach(a => platformCounts.set(a.platform, (platformCounts.get(a.platform) || 0) + 1));

  const allGroupsOn = !groups.size;
  const groupChips = [
    `<button type="button" class="chip ${allGroupsOn ? 'active' : ''}" data-dist-group="" aria-pressed="${allGroupsOn}" title="清空组别筛选，显示全部组别的账号">全部组别 <span class="chip-count">${inPlatform.length}</span></button>`,
    ...groupOptions.map(({ name }) => {
      const on = groups.has(name);
      const count = groupCounts.get(name) || 0;
      return `<button type="button" class="chip chip-group ${on ? 'active' : ''}" data-dist-group="${esc(name)}" aria-pressed="${on}" title="${esc(name)} · ${count} 个账号">${esc(name)} <span class="chip-count">${count}</span></button>`;
    }),
  ].join('');
  const allPlatformsOn = !platforms.size;
  const platformChips = [
    `<button type="button" class="chip ${allPlatformsOn ? 'active' : ''}" data-dist-platform="" aria-pressed="${allPlatformsOn}" title="清空平台筛选，显示全部平台的账号">全部平台 <span class="chip-count">${inGroup.length}</span></button>`,
    ...platformOptions.map(({ id, name }) => {
      const on = platforms.has(id);
      const count = platformCounts.get(id) || 0;
      return `<button type="button" class="chip ${on ? 'active' : ''}" data-dist-platform="${esc(id)}" aria-pressed="${on}" title="${esc(name)} · ${count} 个账号">${platIcon(platformOf(id), 14)} ${esc(name)} <span class="chip-count">${count}</span></button>`;
    }),
  ].join('');
  const groupBox = $('#distGroupChips');
  if (groupBox.innerHTML !== groupChips) groupBox.innerHTML = groupChips;
  const platformBox = $('#distPlatformChips');
  if (platformBox.innerHTML !== platformChips) platformBox.innerHTML = platformChips;
}


function syncDistAccountSummary() {
  const list = distPublishableAccounts();
  const picked = new Set(S.distAccountIds);
  const selected = list.filter(a => picked.has(a.id));
  const shown = filteredDistAccounts();
  const shownPicked = shown.filter(a => picked.has(a.id)).length;
  const hiddenPicked = selected.length - shownPicked;
  const label = distTypeLabel(S.distType);
  const blocked = distBlockedPlatforms();
  const blockedNote = blocked.length
    ? ` · 已隐藏 ${blocked.length} 个不支持${label}的平台（${blocked.slice(0, 4).join('、')}${blocked.length > 4 ? ' 等' : ''}）`
    : '';
  $('#distAccountSelection').textContent = `已选 ${selected.length} 个 · ${new Set(selected.map(a => a.platform)).size} 个平台`;
  const modeHint = S.distAccountMode === 'name'
    ? '同名账号归组，组内按平台选择'
    : S.distAccountMode === 'platform'
      ? '同平台账号归组，可勾选整组'
      : '同组别账号归组，可勾选整组';
  $('#distAccountFilterSummary').textContent = (distAccountIsFiltered()
    ? `显示 ${shown.length} / ${list.length} 个账号 · 结果内已选 ${shownPicked} 个${hiddenPicked ? ` · 筛选外仍选中 ${hiddenPicked} 个` : ''}`
    : `共 ${list.length} 个账号 · ${modeHint}`) + blockedNote;
  const dimNotes = [];
  if (S.distAccountGroups.length) dimNotes.push('组别：' + S.distAccountGroups.join('、'));
  if (S.distAccountPlatforms.length) dimNotes.push('平台：' + S.distAccountPlatforms.map(id => platformOf(id).name).join('、'));
  if (blocked.length) dimNotes.push(`不支持${label}，已隐藏：${blocked.join('、')}`);
  $('#distAccountFilterSummary').title = dimNotes.join(' · ');
  $('#btnDistResetFilters').hidden = !distAccountIsFiltered();
  $('#btnDistAll').textContent = distAccountIsFiltered() ? '全选结果' : '全选';
  $('#btnDistAll').disabled = !shown.length || shown.every(a => picked.has(a.id));
  $('#btnDistNone').disabled = !selected.length;
}

function syncDistAccountChecks() {
  const picked = new Set(S.distAccountIds);
  $$('#distAccounts input[data-acc]').forEach(input => {
    input.checked = picked.has(input.dataset.acc);
    input.closest('.dist-acc-item').classList.toggle('checked', input.checked);
  });
  $$('#distAccounts .dist-acc-group').forEach(group => {
    const inputs = $$('input[data-acc]', group);
    const on = inputs.filter(input => input.checked).length;
    const select = $('input[data-dist-group-select]', group);
    select.checked = on === inputs.length && on > 0;
    select.indeterminate = on > 0 && on < inputs.length;
    $('[data-dist-group-count]', group).textContent = `已选 ${on}/${inputs.length}`;
  });
  syncDistAccountSummary();
}

function distAccountSelectionChanged() {
  S.distAccountsReady = true;
  if (S.distAccountsPicked) {
    // 仅看已选时，取消勾选会移除当前行；把键盘焦点交给下一项。
    const controls = $$('#distAccounts input');
    const focusIndex = controls.indexOf(document.activeElement);
    renderDistAccounts();
    if (focusIndex >= 0) {
      const remaining = $$('#distAccounts input');
      (remaining[Math.min(focusIndex, remaining.length - 1)] || $('#distAccountsPicked')).focus();
    }
  } else syncDistAccountChecks();
  syncDistGuard();
  revalidateMedia();
  notifyCoverGuidance();
  renderArticleCoverPanel();
  scheduleAutoPreview();
  updateDistSyncPlan();
}

function resetDistAccountFilters() {
  S.distAccountQuery = '';
  S.distAccountGroups = [];
  S.distAccountPlatforms = [];
  S.distAccountsPicked = false;
  $('#distAccountSearch').value = '';
  $('#distAccountsPicked').checked = false;
}

function renderDistAccounts() {
  const box = $('#distAccounts');
  const list = distPublishableAccounts();

  if (!S.distAccountsReady) {
    // 默认一个都不勾：发到哪些账号必须是人自己点的，避免上次选完的账号被默认带上导致误发
    S.distAccountIds = [];
    S.distAccountsReady = true;
  } else {
    const alive = new Set(list.map((a) => a.id));
    S.distAccountIds = [...new Set(S.distAccountIds)].filter((id) => alive.has(id));
  }

  const order = (S.meta ? S.meta.platforms : []).map((p) => p.id);
  const rank = pid => order.includes(pid) ? order.indexOf(pid) : order.length;
  renderDistAccountFilters(list);
  $$('[data-dist-account-mode]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.distAccountMode === S.distAccountMode));
  });
  const shown = filteredDistAccounts();
  const byName = S.distAccountMode === 'name';
  const byPlatform = S.distAccountMode === 'platform';
  const byGroup = !byName && !byPlatform;
  const nameGroups = window.AccountGroups.groupAccountsByName(list);
  const groupOf = new Map();
  nameGroups.forEach(group => group.accounts.forEach(a => groupOf.set(a.id, group)));
  const visible = new Set(shown.map(a => a.id));
  const groups = byName
    ? nameGroups.map(group => ({ ...group, accounts: group.accounts.filter(a => visible.has(a.id)) })).filter(group => group.accounts.length)
    : byPlatform
      ? distAccountPlatformOptions(list).map(({ id, name }) => ({ key: 'platform:' + id, name, platform: id, accounts: shown.filter(a => a.platform === id) })).filter(group => group.accounts.length)
      : distAccountGroupOptions(list).map(({ name }) => ({ key: 'group:' + name, name, accounts: shown.filter(a => distAccountGroupName(a) === name) })).filter(group => group.accounts.length);

  box.innerHTML = groups.map(group => {
    const rows = group.accounts.slice().sort((a, b) => rank(a.platform) - rank(b.platform) || distAccountName(a).localeCompare(distAccountName(b), 'zh-CN') || String(a.id).localeCompare(String(b.id)));
    const groupName = group.name + (group.isUnknown ? ' · ' + String(rows[0].id).slice(-6) : '');
    // 按组别分区时，组头顺带列出组里涉及的平台图标，一眼看出这组能发几个平台
    const sectionPlatforms = byGroup ? [...new Set(group.accounts.map(a => a.platform))].sort((a, b) => rank(a) - rank(b)) : [];
    return `<section class="dist-acc-group" role="group" aria-label="${esc(groupName)}">
      <div class="dist-acc-group-head">
        <label class="dist-acc-group-select"><input type="checkbox" data-dist-group-select aria-label="选择当前结果中的整组：${esc(groupName)}" />
          ${byPlatform ? platIcon(platformOf(group.platform), 14) : ''}<b title="${esc(groupName)}">${esc(groupName)}</b></label>
        ${sectionPlatforms.length ? `<span class="dist-acc-group-platforms" aria-hidden="true">${sectionPlatforms.slice(0, 6).map(pid => platIcon(platformOf(pid), 13)).join('')}${sectionPlatforms.length > 6 ? `<span class="muted-sm">+${sectionPlatforms.length - 6}</span>` : ''}</span>` : ''}
        <span class="muted-sm" data-dist-group-count></span>
        ${byPlatform ? `<button type="button" class="dist-acc-preview" data-platform-window="${esc(group.platform)}" title="打开${esc(group.name)}预览窗口" aria-label="预览${esc(group.name)}">预览 ↗</button>` : ''}
      </div>
      <div class="dist-acc-items">${rows.map(a => {
        const name = distAccountName(a);
        const platform = distAccountPlatformName(a);
        const nameGroup = groupOf.get(a.id) || { accounts: [], isUnknown: false };
        // 同名同平台有多个账号时补 ID 尾号；按组别分区时以「同组同平台」为准
        const peers = byGroup
          ? group.accounts.filter(peer => peer.platform === a.platform)
          : nameGroup.accounts.filter(peer => peer.platform === a.platform);
        const suffix = peers.length > 1 || nameGroup.isUnknown ? ' · ' + String(a.id).slice(-6) : '';
        const identity = name + ' · ' + platform + suffix;
        const login = a.loginState === 'logged_out' ? '未登录' : a.loginState === 'logged_in' ? '' : '登录待检查';
        const small = byGroup ? platform : (a.group || UNGROUPED_NAME);
        return `<div class="dist-acc-row"><label class="dist-acc-item" title="${esc(identity + ' · ' + distAccountGroupName(a) + ' · ID: ' + a.id)}">
          <input type="checkbox" data-acc="${esc(a.id)}" aria-label="${esc(identity)}" />
          ${byName || byGroup ? platIcon(platformOf(a.platform), 14) : ''}
          <span class="dist-acc-copy"><span class="dist-acc-name">${esc((byName ? platform : name) + suffix)}</span><small>${esc(small)}${login && a.loginState !== 'logged_out' ? ' · ' + esc(login) : ''}</small></span>
          ${coverReqBadge(a.platform)}
          ${a.loginState === 'logged_out' ? '<span class="dist-acc-login-warn">未登录</span>' : ''}
        </label>${byPlatform ? '' : `<button type="button" class="dist-acc-preview" data-platform-window="${esc(a.platform)}" data-preview-account="${esc(a.id)}" title="预览：${esc(identity)}" aria-label="预览：${esc(identity)}">↗</button>`}</div>`;
      }).join('')}</div>
    </section>`;
  }).join('') || (list.length
    ? '<div class="empty"><b>没有符合条件的账号</b>可重置筛选查看全部账号，筛选不会取消已选账号。</div>'
    : activeAccounts().length
      ? `<div class="empty"><b>没有能发${distTypeLabel(S.distType)}的账号</b>不支持${distTypeLabel(S.distType)}的平台已自动隐藏（${esc(distBlockedPlatforms().join('、'))}），切换内容类型后可重新选择。</div>`
      : '<div class="empty"><b>还没有可选账号</b>先到「账号管理」创建账号环境</div>');

  syncDistAccountChecks();
  syncDistGuard();
  updateDistSyncPlan();
}

/* ---- 素材规格校验：视频 / 封面 ----
 * 规则来自 media-spec-core.js（与服务端同一份），这里只负责"读出真实参数 → 逐平台判定 → 报告"。
 * 视频参数优先用浏览器解码器读（webm、手机 MOV 的旋转都能正确处理），封面的宽高同理。
 */
function MediaSpecApi() {
  return window.MediaSpec || null;
}

function fileSizeMB(file) {
  return file ? Math.round((file.size / 1048576) * 10) / 10 : null;
}

/* 本地素材预览与规格探测分开管理，探测结束不会撤销播放器正在用的 URL。 */
const distMediaPreviews = {
  video: { file: null, url: '' },
  portrait: { file: null, url: '' },
  landscape: { file: null, url: '' },
};

const COVER_SLOTS = ['portrait', 'landscape'];

function pauseDistVideoPreview() {
  const player = $('#distVideoPlayer');
  if (player) player.pause();
}

/** 封面槽相关 DOM：全部走 data-cover-*，避免新增槽位时到处改 id */
const coverInput = (slot) => $(slot === 'portrait' ? '#distCoverPortrait' : '#distCoverLandscape');
const coverSlotRoot = (slot) => $(`#distCoverSlots [data-cover-slot="${slot}"]`);
const coverPart = (part, slot) => $(`#distCoverSlots [data-cover-${part}="${slot}"]`);
const coverSlotName = (slot) => ((window.CoverResolve && CoverResolve.SLOT_META[slot]) || {}).name || (slot === 'portrait' ? '竖版封面' : '横版封面');

function closeDistCoverPreview() {
  const dialog = $('#distCoverDialog');
  if (dialog && dialog.open) dialog.close();
  const image = $('#distCoverDialogImage');
  if (image) image.removeAttribute('src');
}

function openDistCoverPreview(slot) {
  const key = COVER_SLOTS.includes(slot) ? slot : 'portrait';
  const preview = distMediaPreviews[key];
  if (!preview || !preview.url) return;
  $('#distCoverDialogTitle').textContent = preview.file ? preview.file.name : coverSlotName(key);
  $('#distCoverDialogImage').src = preview.url;
  $('#distCoverDialog').showModal();
}

/**
 * 刷新视频 / 单个封面槽的预览。
 * 先解绑旧资源再释放 URL：换文件后不会还显示上一张。
 */
function refreshDistMediaPreview(kind) {
  if (kind === 'video') {
    const file = $('#distVideo').files[0] || null;
    const preview = distMediaPreviews.video;
    if (preview.file === file) return;
    const media = $('#distVideoPlayer');
    pauseDistVideoPreview();
    media.onerror = null;
    media.removeAttribute('src');
    media.load();
    if (preview.url) URL.revokeObjectURL(preview.url);
    preview.file = file;
    preview.url = '';
    $('#distVideoPreview').classList.toggle('hidden', !file);
    $('#distVideoPreviewError').classList.add('hidden');
    if (!file) return;
    const url = URL.createObjectURL(file);
    preview.url = url;
    media.onerror = () => {
      if (preview.url !== url) return;
      $('#distVideoPreviewError').classList.remove('hidden');
    };
    media.src = url;
    return;
  }

  const slot = COVER_SLOTS.includes(kind) ? kind : 'portrait';
  const input = coverInput(slot);
  const file = input && input.files ? input.files[0] || null : null;
  const preview = distMediaPreviews[slot];
  if (preview.file === file) {
    renderCoverSlot(slot);
    return;
  }
  const img = coverPart('img', slot);
  if (preview.url) URL.revokeObjectURL(preview.url);
  if (img) {
    img.onerror = null;
    img.removeAttribute('src');
  }
  preview.file = file;
  preview.url = file ? URL.createObjectURL(file) : '';
  if (img && preview.url) {
    const url = preview.url;
    img.onerror = () => {
      if (preview.url !== url) return;
      img.removeAttribute('src');
      preview.url = '';
      renderCoverSlot(slot);
    };
    img.src = url;
  }
  renderCoverSlot(slot);
}

/** 单个槽位的视觉状态：有图显示缩略图 + 文件名，没图显示拖入提示 */
function renderCoverSlot(slot) {
  const root = coverSlotRoot(slot);
  if (!root) return;
  const file = (coverInput(slot) && coverInput(slot).files[0]) || null;
  const meta = S.coversMeta[slot];
  const img = coverPart('img', slot);
  const empty = coverPart('empty', slot);
  const name = coverPart('name', slot);
  const viewBtn = coverPart('view', slot);
  const clearBtn = coverPart('clear', slot);
  const cropBtn = coverPart('crop', slot);

  root.classList.toggle('has-cover', !!file);
  if (empty) empty.classList.toggle('hidden', !!file);
  if (img) img.classList.toggle('hidden', !file || !distMediaPreviews[slot].url);
  if (viewBtn) viewBtn.disabled = !file;
  if (clearBtn) clearBtn.disabled = !file;
  if (cropBtn) cropBtn.disabled = !file && !otherCoverFile(slot);
  if (name) {
    if (!file) name.textContent = '';
    else {
      const dim = meta && meta.width && meta.height ? ` · ${meta.width}×${meta.height}` : '';
      // 裁剪出来的封面常常只有几十 KB，用 MB 会显示成 0.0
      const size = file.size >= 1048576 ? (file.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(file.size / 1024)) + ' KB';
      const note = coverNotes[slot] ? `（${coverNotes[slot]}）` : '';
      name.textContent = `${file.name}${dim} · ${size}${note}`;
    }
  }
}

/** 另一个槽里已有的文件（"用竖版裁出横版"的源图） */
function otherCoverFile(slot) {
  const other = slot === 'portrait' ? 'landscape' : 'portrait';
  const el = coverInput(other);
  return el && el.files ? el.files[0] || null : null;
}

/** 两张封面 / 路由一起刷新（选账号、换封面、裁完之后都走这里） */
function renderCoverPanel() {
  COVER_SLOTS.forEach(renderCoverSlot);
  renderCoverRoute();
  const hasP = !!(coverInput('portrait') && coverInput('portrait').files[0]);
  const hasL = !!(coverInput('landscape') && coverInput('landscape').files[0]);
  const badge = $('#distCoverBadge');
  if (badge) {
    const n = (hasP ? 1 : 0) + (hasL ? 1 : 0);
    badge.className = 'pill ' + (n ? 'pill-ok' : 'pill-gray');
    badge.textContent = n === 2 ? '横竖齐备' : n === 1 ? '只有 1 张' : '未设置';
  }
  // 顶部快捷按钮永远指向"缺的那张"：只缺横版就叫「竖版裁出横版」，反之亦然
  const quick = $('#btnDistCoverCrop');
  if (quick) {
    const target = hasP && !hasL ? 'landscape' : hasL && !hasP ? 'portrait' : 'landscape';
    quick.textContent = target === 'landscape' ? '竖版裁出横版' : '横版裁出竖版';
    quick.disabled = !hasP && !hasL;
    quick.dataset.coverCropTarget = target;
  }
  const hint = $('#distCoverHint');
  if (hint) {
    hint.textContent = hasP && hasL
      ? '操作台按平台展示位自动分配，可在下面手动对调'
      : hasP || hasL
        ? `缺${hasP ? '横版' : '竖版'}：平台需要时会用这张自动裁出来（本地识图取景），也可点「${hasP ? '竖版裁出横版' : '横版裁出竖版'}」自己微调`
        : '两张都留空则由平台自动截帧';
  }
  renderCoverRequirement();
}

/* ---- 只有一张封面时，自动裁出另一方向 ----
 * 用户手上常常只有一张竖图（手机拍的），平台却要横版。以前是报"请补充横版封面"，
 * 让人回去另找一张图；现在现场用本地识图取景裁出来（public/cover-focus.js：肤色/细节/
 * 饱和度 + 三分法重要性，纯本地、不联网、不调 API），裁完直接落进目标槽，
 * 用户不满意再点槽位进裁剪器微调，或直接换成自己的图。
 *
 * 判据用 coverPlan()，也就是"所选平台真的缺这个方向"：只发抖音（只要竖版）的任务
 * 不该凭空多出一张横图。目标槽已有图时绝不覆盖 —— 用户自己准备的永远优先。 */
let coverAutoFillLock = false;
let coverAutoFillSeq = 0;
let coverAutoFillKey = '';

/** 同一张源图 + 同一个缺向诉求只自动试一次：用户删掉自动裁出来的图，不该被立刻塞回去 */
function coverFillKey(plan, source) {
  const v = S.videoMeta ? S.videoMeta.width + 'x' + S.videoMeta.height : '-';
  const f = source ? source.name + ':' + source.size + ':' + source.lastModified : '-';
  return plan.state + '|' + f + '|' + v;
}

async function autoFillMissingCover() {
  if (coverAutoFillLock || S.distType !== 'video') return null;
  const plan = coverPlan();
  if (!plan) return null;
  if (plan.state !== 'missing-landscape' && plan.state !== 'missing-portrait') return null;
  const target = plan.state === 'missing-landscape' ? 'landscape' : 'portrait';
  const sourceSlot = target === 'landscape' ? 'portrait' : 'landscape';
  const targetInput = coverInput(target);
  if (!targetInput || (targetInput.files && targetInput.files[0])) return null;
  const source = otherCoverFile(target);
  const studio = window.CoverStudio;
  if (!source || !studio || typeof studio.autoCrop !== 'function') return null;
  // 用户正开着裁剪器自己调：别抢他手上的活
  if (typeof studio.isOpen === 'function' && studio.isOpen()) return null;
  const key = coverFillKey(plan, source);
  if (key === coverAutoFillKey) return null;
  coverAutoFillKey = key;
  const api = window.CoverResolve;
  const ratio = api ? api.SLOT_META[target].ratio : target === 'portrait' ? '9:16' : '16:9';
  coverAutoFillLock = true;
  const seq = ++coverAutoFillSeq;
  try {
    const made = await studio.autoCrop(source, ratio);
    if (!made || seq !== coverAutoFillSeq) return null;
    if (targetInput.files && targetInput.files[0]) return null; // 这期间用户自己放了图
    setCoverFile(target, made.file);
    const focusText = made.focus && made.focus.improved && window.CoverFocus
      ? '（' + window.CoverFocus.describe(made.focus) + '）'
      : '';
    toast(`已用${coverSlotName(sourceSlot)}自动裁出${coverSlotName(target)} ${made.plan.outW}×${made.plan.outH}${focusText}，不满意可点封面框调整`, 'ok');
    return made;
  } catch (e) {
    return null;
  } finally {
    coverAutoFillLock = false;
  }
}

/* ---- 封面方向需求：分发前就把"哪些平台要横版/竖版、我缺哪张、会怎样"说清楚 ----
 * 数据源是 CoverGuidance.selection → media-spec-core.SPECS（执行端同一份），
 * 这里只负责文案与定位，不在前端另写平台比例表。
 */
function coverPlan() {
  const api = window.CoverGuidance;
  if (!api || typeof api.selection !== 'function' || S.distType !== 'video') return null;
  const rows = mediaPlatformRows();
  if (!rows.length) return null;
  const covers = S.coversMeta || {};
  if (!S.videoMeta && !covers.portrait && !covers.landscape) return null;
  // 微博这类平台的封面框跟视频画幅走，所以计划要带上本次视频方向（否则竖屏视频会被报"缺竖版封面"却又不显示在哪）
  return api.selection(rows, { portrait: covers.portrait, landscape: covers.landscape }, S.coverRoute, S.videoMeta);
}

/** 账号行的小标签：这个平台封面默认要哪个方向（未知平台不显示） */
function coverReqBadge(platformId) {
  const api = window.CoverGuidance;
  if (!api || typeof api.requirement !== 'function' || S.distType !== 'video') return '';
  const req = api.requirement(platformId, S.videoMeta);
  if (!req.known) return '';
  // 双槽平台（百家号/汽车之家 16:9 + 3:4）要一次显示全，不能只写主比例
  const label = (req.slots && req.slots.length
    ? req.slots.map((s) => (s.direction === 'portrait' ? '竖版' : '横版') + ' ' + s.ratio)
    : [(req.direction === 'portrait' ? '竖版' : '横版') + ' ' + req.primary]).join(' · ');
  const title = `${req.name}：平台实际封面 ${req.ratioText}（media-spec-core 规格，执行端按此上传）`;
  return `<span class="dist-acc-cover ${req.direction}" title="${esc(title)}">${esc(label)}</span>`;
}

function coverReqNames(rows, max = 6) {
  const names = rows.map((r) => r.name);
  return names.length > max ? names.slice(0, max).join('、') + ` 等 ${names.length} 个` : names.join('、');
}

/** 某方向缺失平台的期望比例（双槽平台按该方向的真实槽位比例，不拿主比例凑） */
function coverReqRatios(rows, slot) {
  const seen = [];
  rows.forEach((r) => {
    const hit = (r.need && Array.isArray(r.need.slots) ? r.need.slots : [])
      .find((s) => (slot === 'portrait' ? s.direction === 'portrait' : s.direction !== 'portrait'));
    const ratio = (hit && hit.ratio) || r.primary;
    if (ratio && seen.indexOf(ratio) < 0) seen.push(ratio);
  });
  return seen.join(' / ');
}

/**
 * 用"当前仅有的那张封面"算它被兜底裁成缺失方向时的损失。
 * targetSlot 是缺的方向：缺横版时看现有竖版被裁成 16:9 会损失多少，反之亦然。
 */
function coverReqCropText(targetSlot, rows) {
  const cover = targetSlot === 'landscape' ? S.coversMeta.portrait : S.coversMeta.landscape;
  const first = rows[0];
  const hit = first && first.need && Array.isArray(first.need.slots)
    ? first.need.slots.find((s) => (targetSlot === 'landscape' ? s.direction !== 'portrait' : s.direction === 'portrait'))
    : null;
  const ratio = (hit && hit.ratio) || (first && first.primary);
  if (!cover || !ratio || !(cover.width > 0) || !(cover.height > 0)) return '';
  const crop = window.CoverGuidance.cropFor(cover.width, cover.height, ratio);
  // 智能取景只决定"窗口落在哪里"，取景范围（损失多少画面）由比例决定，所以百分比照旧
  return crop
    ? `按 ${ratio} 裁切会裁掉${crop.axis}约 ${crop.percent}%，自动取景会把主体挪到窗口中间`
    : '';
}

/** 分发面板里的常驻提示条（点"开始分发"之前就能看到；无缺失时变成绿色确认） */
function renderCoverRequirement() {
  const box = $('#distCoverReq');
  if (!box) return;
  const plan = coverPlan();
  if (!plan || plan.state === 'hidden' || !plan.known.length) {
    box.hidden = true;
    return;
  }
  const titleEl = $('#distCoverReqTitle');
  const textEl = $('#distCoverReqText');
  const platsEl = $('#distCoverReqPlats');
  const iconEl = $('#distCoverReqIcon');
  const fix = $('#btnDistCoverFix');
  const needL = plan.needsLandscape;
  const needP = plan.needsPortrait;
  const missL = plan.missingLandscape;
  const missP = plan.missingPortrait;
  let title = '';
  let text = '';
  let target = 'landscape';
  let plats = '';
  const chip = (r, slot) => `<span class="cover-req-plat" title="${esc(r.name + '：平台实际封面 ' + r.need.ratioText)}"><b>${esc(r.name)}</b><i>${esc(coverReqRatios([r], slot))}</i></span>`;
  const chipsOf = (rows, slot) => rows.slice(0, 10).map((r) => chip(r, slot)).join('') + (rows.length > 10 ? `<span class="cover-req-more">等 ${rows.length} 个</span>` : '');
  const group = (label, rows, slot) => (rows.length ? `<span class="cover-req-group"><em>${label} ${rows.length}</em>${chipsOf(rows, slot)}</span>` : '');

  if (plan.state === 'empty') {
    title = '还没选封面：将由平台自动截帧';
    const bits = [];
    if (needL.length) bits.push(`${needL.length} 个要横版 ${coverReqRatios(needL, 'landscape')}`);
    if (needP.length) bits.push(`${needP.length} 个要竖版 ${coverReqRatios(needP, 'portrait')}`);
    text = `所选 ${plan.known.length} 个平台里，${bits.join('，')}封面。不补封面时平台会从视频里截一帧，横版展示位可能只剩中间一条${needL.length ? '，部分平台会要求重新选择封面' : ''}。`;
    plats = group('横版', needL, 'landscape') + group('竖版', needP, 'portrait');
    target = needL.length >= needP.length ? 'landscape' : 'portrait';
  } else if (plan.state === 'missing-landscape') {
    title = '需要横版封面，当前只有竖版';
    const crop = coverReqCropText('landscape', missL);
    text = `所选 ${missL.length} 个平台要横版 ${coverReqRatios(missL, 'landscape')} 封面（${coverReqNames(missL)}）。`
      + '当前只有竖版封面，执行时会自动裁出横版（本地识图取景'
      + (crop ? `，${crop}` : '')
      + '），也可以现在手动裁一张。';
    plats = group('横版', missL, 'landscape');
    target = 'landscape';
  } else if (plan.state === 'missing-portrait') {
    title = '需要竖版封面，当前只有横版';
    const crop = coverReqCropText('portrait', missP);
    text = `所选 ${missP.length} 个平台要竖版 ${coverReqRatios(missP, 'portrait')} 封面（${coverReqNames(missP)}）。`
      + '当前只有横版封面，执行时会自动裁出竖版（本地识图取景'
      + (crop ? `，${crop}` : '')
      + '），也可以现在手动裁一张。';
    plats = group('竖版', missP, 'portrait');
    target = 'portrait';
  } else {
    title = '封面方向齐备';
    const bits = [];
    if (needL.length) bits.push(`${needL.length} 个要横版`);
    if (needP.length) bits.push(`${needP.length} 个要竖版`);
    text = `所选 ${plan.known.length} 个平台：${bits.join('、')}，对应封面都已就位。`;
    const flipped = plan.rows.filter((r) => r.fallback).length;
    if (flipped) text += ` 另有 ${flipped} 个平台按当前路由使用另一方向的封面。`;
  }

  box.dataset.state = plan.state;
  box.hidden = false;
  if (titleEl) titleEl.textContent = title;
  if (textEl) textEl.textContent = text;
  if (platsEl) platsEl.innerHTML = plats;
  if (iconEl) iconEl.textContent = plan.state === 'ready' ? '✓' : '!';
  if (fix) {
    fix.hidden = plan.state === 'ready';
    fix.dataset.coverFixSlot = target;
    fix.textContent = target === 'portrait' ? '现场裁出竖版' : '现场裁出横版';
  }
  // 用户可能先放封面、后勾平台：等需求真的冒出来时再补一张（同一张图只试一次）
  if (plan.state === 'missing-landscape' || plan.state === 'missing-portrait') {
    autoFillMissingCover();
  }
}

/** 一键把用户带到要补的那个封面槽（滚动 + 闪一下 + 聚焦） */
function locateCoverSlot(slot) {
  const target = slot === 'portrait' ? 'portrait' : 'landscape';
  const panel = $('#distCoverPanel');
  if (panel) {
    panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    panel.classList.remove('cover-req-flash');
    // 读一次 offsetWidth 强制重启 CSS 动画，连点也能再次闪
    void panel.offsetWidth;
    panel.classList.add('cover-req-flash');
    setTimeout(() => panel.classList.remove('cover-req-flash'), 1800);
  }
  const frame = document.querySelector(`#distCoverSlots [data-cover-frame="${target}"]`);
  if (frame) {
    try { frame.focus({ preventScroll: true }); } catch (e) { frame.focus(); }
  }
  toast(`已定位到${target === 'portrait' ? '竖版' : '横版'}封面：点一下选框或把图片拖进来`, 'warn');
}

/**
 * 平台 → 封面的分发清单。
 * 规则来自 cover-resolve.js（服务端与发布引擎用同一份），这里只负责展示与手动对调。
 */
function renderCoverRoute() {
  const box = $('#distCoverRoute');
  if (!box) return;
  const api = window.CoverResolve;
  const rows = mediaPlatformRows();
  if (!api) {
    box.innerHTML = '';
    return;
  }
  const presence = {
    portrait: S.coversMeta.portrait,
    landscape: S.coversMeta.landscape,
  };
  if (!rows.length) {
    box.innerHTML = '<span class="muted-sm">勾选目标账号后，这里会列出每个平台实际使用的封面</span>';
    return;
  }
  const chips = rows.map((p) => {
    // 带上视频方向：微博/知乎竖版视频的封面位是竖版，这里必须和真正上传时取同一张
    const r = api.resolve(presence, p.id, S.coverRoute, S.videoMeta);
    const cls = !r.slot ? 'empty' : r.fallback ? 'fallback' : r.slot;
    const label = r.slot ? api.SLOT_META[r.slot].name : '缺少' + api.SLOT_META[r.wanted].name;
    const title = r.slot
      ? `${p.name} 默认要${api.SLOT_META[r.wanted].name}${r.fallback ? '，当前用' + api.SLOT_META[r.slot].name + '兜底' : ''}；点击对调`
      : `${p.name} 缺少${api.SLOT_META[r.wanted].name}，执行时会用现有的另一方向自动裁出；也可以点右边单独裁一张`;
    const target = api.autoSlot(p.id, S.videoMeta);
    // 平台自己的封面槽位：知乎/微博随视频画幅（竖版视频 9:16），其余按平台主比例。
    // 比例沿用槽位画布（9:16 / 16:9），平台展示位比例由服务端发布时再预裁，
    // 避免把 3:4 这种展示比例写进共享槽位、反而让知乎等 9:16 平台再裁一次。
    const ratio = api.SLOT_META[target].ratio;
    const cropTitle = `为${p.name}单独裁一张${api.SLOT_META[target].name}（${ratio}），写回该槽位`;
    return `<span class="cover-route-item">
      <button type="button" class="cover-route-chip ${cls}" data-cover-flip="${esc(p.id)}" data-plat-count="${p.count || 1}" title="${esc(title)}">
        <b>${esc(p.name)}</b>${p.count > 1 ? `<i>×${p.count}</i>` : ''}<span>${esc(label)}${r.slot ? ' ' + api.SLOT_META[r.slot].ratio : ''}</span>
      </button>
      <button type="button" class="cover-route-crop" data-cover-crop-plat="${esc(p.id)}" title="${esc(cropTitle)}" aria-label="${esc(cropTitle)}">裁<span>${esc(ratio)}</span></button>
    </span>`;
  }).join('');
  const fallbacks = rows.filter((p) => !api.resolve(presence, p.id, S.coverRoute, S.videoMeta).cover).length;
  const haveAny = !!(presence.portrait || presence.landscape);
  const warnText = haveAny
    ? `${fallbacks} 个平台缺目标方向，执行时会自动裁出`
    : `${fallbacks} 个平台未设封面，将由平台截帧`;
  box.innerHTML =
    `<span class="cover-route-label">封面分发</span>${chips}` +
    (fallbacks ? `<span class="cover-route-warn">${warnText}</span>` : '');
}

function setupDistMediaPreviews() {
  const dialog = $('#distCoverDialog');
  $('#distCoverDialogClose').addEventListener('click', closeDistCoverPreview);
  if (dialog) {
    dialog.addEventListener('close', () => $('#distCoverDialogImage').removeAttribute('src'));
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) closeDistCoverPreview();
    });
  }
  // 槽位内的按钮：裁剪 / 大图 / 清除；点空白框 = 选文件（已有图则打开裁剪器）
  const slots = $('#distCoverSlots');
  if (slots) {
    slots.addEventListener('click', (e) => {
      const crop = e.target.closest('[data-cover-crop]');
      if (crop) return openCoverStudio(crop.dataset.coverCrop);
      const view = e.target.closest('[data-cover-view]');
      if (view) return openDistCoverPreview(view.dataset.coverView);
      const clear = e.target.closest('[data-cover-clear]');
      if (clear) return clearCoverSlot(clear.dataset.coverClear);
      // 每槽一个显式的「选择图片」：槽里已经有图时点空白框会去裁剪器，这条始终直达系统文件框
      const pickSlot = e.target.closest('[data-cover-pick]');
      if (pickSlot) {
        const slot = pickSlot.dataset.coverPick;
        return openFilePicker(coverInput(slot), { label: coverSlotName(slot) });
      }
      const frame = e.target.closest('[data-cover-frame]');
      if (frame) {
        const slot = frame.dataset.coverFrame;
        if (coverInput(slot).files[0]) openCoverStudio(slot);
        else openFilePicker(coverInput(slot), { label: coverSlotName(slot) });
      }
    });
    slots.addEventListener('keydown', (e) => {
      const frame = e.target.closest && e.target.closest('[data-cover-frame]');
      if (!frame || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      frame.click();
    });
  }
  $('#btnDistCoverCrop')?.addEventListener('click', (e) => {
    // 目标槽由 renderCoverPanel 按"缺哪张"决定：只缺横版就裁横版，只缺竖版就裁竖版
    const target = (e.currentTarget.dataset.coverCropTarget === 'portrait') ? 'portrait' : 'landscape';
    const source = (coverInput(target) && coverInput(target).files[0]) || otherCoverFile(target);
    if (!source) return toast('先往任一封面框里放一张图，再裁成另一种比例', 'warn');
    openCoverStudio(target);
  });
  $('#btnDistCoverClearAll')?.addEventListener('click', () => {
    COVER_SLOTS.forEach(clearCoverSlot);
  });
  $('#btnDistCoverFix')?.addEventListener('click', (e) => {
    locateCoverSlot(e.currentTarget.dataset.coverFixSlot || 'landscape');
  });
  const route = $('#distCoverRoute');
  if (route) {
    route.addEventListener('click', (e) => {
      const crop = e.target.closest('[data-cover-crop-plat]');
      if (crop) return cropCoverForPlatform(crop.dataset.coverCropPlat);
      const chip = e.target.closest('[data-cover-flip]');
      if (!chip) return;
      flipCoverRoute(chip.dataset.coverFlip);
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pauseDistVideoPreview();
  });
}

/** 手动对调某个平台的封面槽位；再点一次回到平台默认 */
function flipCoverRoute(platformId) {
  const api = window.CoverResolve;
  if (!api || !platformId) return;
  // 带上视频方向：微博竖版视频的默认槽就是竖版，对调/回默认都要按同一套判定
  const cur = api.resolve(S.coversMeta, platformId, S.coverRoute, S.videoMeta).slot;
  const next = cur === 'portrait' ? 'landscape' : 'portrait';
  const auto = api.autoSlot(platformId, S.videoMeta);
  if (next === auto) delete S.coverRoute[platformId];
  else S.coverRoute[platformId] = next;
  renderCoverRoute();
  revalidateMedia();
  const name = api.SLOT_META[next].name;
  const row = mediaPlatformRows().find((p) => p.id === platformId);
  toast(`${(row && row.name) || platformId} 改用${name}${next === auto ? '（平台默认）' : ''}`, 'ok');
}

/**
 * 按某个平台本次真正要的封面比例单独裁一张（知乎/微博随视频画幅，其余平台按主比例）。
 * 不再替平台决定"横版还是竖版"：知乎竖版视频该拿 9:16 就用 9:16 取景，
 * 裁完写回该平台的默认槽位并把路由钉到这张，避免裁完仍被别的槽位覆盖。
 */
async function cropCoverForPlatform(platformId) {
  const api = window.CoverResolve;
  const studio = window.CoverStudio;
  if (!api || !platformId) return;
  if (!studio) return toast('裁剪器未加载，刷新页面再试', 'err');
  const row = mediaPlatformRows().find((p) => p.id === platformId);
  const name = (row && row.name) || platformOf(platformId).name || platformId;
  const slot = api.autoSlot(platformId, S.videoMeta);
  const slotName = api.SLOT_META[slot].name;
  const ratio = api.SLOT_META[slot].ratio;
  const source = (coverInput(slot) && coverInput(slot).files[0]) || otherCoverFile(slot);
  if (!source) return toast(`先往任一封面框里放一张图，再为${name}裁 ${ratio} 封面`, 'warn');
  const file = await studio.open({
    file: source,
    ratio,
    title: `为${name}裁切封面（${ratio}）`,
  });
  if (!file) return;
  setCoverFile(slot, file);
  // 这张就是给该平台默认方向用的：清掉手动对调，让平台重新按视频画幅/主比例取这张
  delete S.coverRoute[platformId];
  renderCoverRoute();
  toast(`已为${name}生成 ${ratio} 封面并写入${slotName}：${file.name}`, 'ok');
}

function clearCoverSlot(slot) {
  const input = coverInput(slot);
  if (!input) return;
  try { input.value = ''; } catch (e) {}
  S.coversMeta[slot] = null;
  syncPrimaryCover();
  refreshDistMediaPreview(slot);
  renderCoverPanel();
  refreshMediaCheck();
}

/** 兼容旧字段：S.coverMeta 始终指向"主封面"（竖版优先） */
function syncPrimaryCover() {
  S.coverMeta = S.coversMeta.portrait || S.coversMeta.landscape || null;
}

/**
 * 打开裁剪器：源图优先取本槽，本槽空则取另一槽；输出写回目标槽。
 * @param {string} targetSlot 写回的槽位
 */
async function openCoverStudio(targetSlot) {
  const studio = window.CoverStudio;
  if (!studio) return toast('裁剪器未加载，刷新页面再试', 'err');
  const slot = COVER_SLOTS.includes(targetSlot) ? targetSlot : 'landscape';
  const source = (coverInput(slot) && coverInput(slot).files[0]) || otherCoverFile(slot);
  if (!source) return toast('先往封面框里放一张图，再裁成需要的比例', 'warn');
  const api = window.CoverResolve;
  const ratio = api ? api.SLOT_META[slot].ratio : slot === 'portrait' ? '9:16' : '16:9';
  const file = await studio.open({
    file: source,
    ratio,
    title: `裁剪${coverSlotName(slot)}（${ratio}）`,
  });
  if (!file) return;
  setCoverFile(slot, file);
  toast(`已生成${coverSlotName(slot)}：${file.name}`, 'ok');
}

/**
 * 往指定槽位放图：走 input，压缩 / 探测 / 校验 / 预览都在 change 链上，不做第二套逻辑。
 * @param {string} slot 'portrait'|'landscape'
 * @param {File} file
 */
function setCoverFile(slot, file) {
  const input = coverInput(slot);
  if (!input || !file) return;
  setInputFiles(slot === 'portrait' ? '#distCoverPortrait' : '#distCoverLandscape', [file]);
}

/** 按图片实际方向自动落槽：竖图进竖槽、横图进横槽 */
async function placeCoverByOrientation(file) {
  const meta = await probeImageFile(file);
  const api = window.CoverResolve;
  const slot = (meta && api && api.slotOfImage(meta.width, meta.height)) || 'portrait';
  setCoverFile(slot, file);
  return slot;
}

/** 读视频真实参数；读不出来返回 null（交给服务端探针判） */
function probeVideoFile(file) {
  return new Promise((resolve) => {
    if (!file) return resolve(null);
    let url = '';
    const v = document.createElement('video');
    let done = false;
    const timer = setTimeout(() => finish(null), 8000);
    function finish(meta) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (url) URL.revokeObjectURL(url); } catch (e) {}
      resolve(meta);
    }
    v.preload = 'metadata';
    v.muted = true;
    v.onloadedmetadata = () =>
      finish({
        fileName: file.name,
        sizeMB: fileSizeMB(file),
        width: v.videoWidth || null,
        height: v.videoHeight || null,
        durationSec: Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : null,
        source: 'browser',
      });
    v.onerror = () => finish(null);
    try {
      url = URL.createObjectURL(file);
      v.src = url;
    } catch (e) {
      finish(null);
    }
  });
}

/** 读封面图片的宽高 */
function probeImageFile(file) {
  return new Promise((resolve) => {
    if (!file) return resolve(null);
    let url = '';
    const img = new Image();
    let done = false;
    const timer = setTimeout(() => finish(null), 8000);
    function finish(meta) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (url) URL.revokeObjectURL(url); } catch (e) {}
      resolve(meta);
    }
    img.onload = () =>
      finish({
        fileName: file.name,
        sizeMB: fileSizeMB(file),
        width: img.naturalWidth || null,
        height: img.naturalHeight || null,
        source: 'browser',
      });
    img.onerror = () => finish(null);
    try {
      url = URL.createObjectURL(file);
      img.src = url;
    } catch (e) {
      finish(null);
    }
  });
}

/** 已选账号涉及的平台（去重，带上账号数，报告里要说清"哪些平台受影响"） */
function mediaPlatformRows() {
  const map = new Map();
  for (const id of S.distAccountIds) {
    const acc = S.accounts.find((a) => a.id === id);
    if (!acc || !acc.platform) continue;
    const row = map.get(acc.platform) || { id: acc.platform, name: platformOf(acc.platform).name || acc.platform, count: 0 };
    row.count += 1;
    map.set(acc.platform, row);
  }
  return Array.from(map.values());
}

/** 重新探测 + 校验；seq 防止快速连选文件时旧结果覆盖新结果 */
async function refreshMediaCheck() {
  const seq = ++S.mediaSeq;
  if (S.distType !== 'video') {
    S.videoMeta = null;
    S.coverMeta = null;
    S.coversMeta = { portrait: null, landscape: null };
    S.mediaCheck = null;
    S.mediaRejected = null;
    renderMediaReport();
    return null;
  }
  const vFile = $('#distVideo').files[0] || null;
  const coverFiles = COVER_SLOTS.map((slot) => (coverInput(slot) && coverInput(slot).files[0]) || null);
  const [vProbe, ...cProbes] = await Promise.all([probeVideoFile(vFile), ...coverFiles.map((f) => probeImageFile(f))]);
  const unknown = file => file ? { fileName: file.name, sizeMB: fileSizeMB(file), width: null, height: null } : null;
  const video = vProbe || unknown(vFile);
  const coversMeta = {};
  COVER_SLOTS.forEach((slot, i) => {
    coversMeta[slot] = cProbes[i] || unknown(coverFiles[i]);
  });
  if (seq !== S.mediaSeq) return null;
  S.videoMeta = video;
  S.coversMeta = coversMeta;
  syncPrimaryCover();
  S.mediaRejected = null;
  const api = MediaSpecApi();
  S.mediaCheck = api
    ? api.validateMedia({ video, covers: coversMeta, route: S.coverRoute, platforms: mediaPlatformRows() })
    : null;
  renderCoverPanel();
  renderMediaReport();
  syncDistGuard();
  return S.mediaCheck;
}

/** 只重算不重探测：账号勾选变化时平台集合变了，用已有参数重新按新平台判定即可 */
function revalidateMedia() {
  if (!S.videoMeta && !S.coverMeta) {
    renderCoverPanel();
    renderMediaReport();
    return;
  }
  const api = MediaSpecApi();
  S.mediaRejected = null;
  S.mediaCheck = api
    ? api.validateMedia({ video: S.videoMeta, covers: S.coversMeta, route: S.coverRoute, platforms: mediaPlatformRows() })
    : null;
  renderCoverPanel();
  renderMediaReport();
  syncDistGuard();
}

/** 封面差异仅在选素材、选账号或执行时提醒，不在表单中常驻说明。 */
function coverReminderText() {
  const api = window.CoverGuidance;
  const resolve = window.CoverResolve;
  if (!api || S.distType !== 'video' || !S.videoMeta) return '';
  const selected = mediaPlatformRows();
  if (!selected.length) return '';
  const presence = { portrait: S.coversMeta.portrait, landscape: S.coversMeta.landscape };
  const anyCover = S.coversMeta.portrait || S.coversMeta.landscape;
  const source = anyCover || S.videoMeta;
  if (!(source.width > 0 && source.height > 0)) {
    return `无法读取${anyCover ? '封面' : '视频'}尺寸，请在平台发布页确认封面裁剪。`;
  }
  const reminders = selected.map(p => {
    // 每个平台用的可能是不同那张封面，提示也必须跟着换（否则会拿竖图去对 B 站的比例）
    const picked = resolve ? resolve.resolve(presence, p.id, S.coverRoute, S.videoMeta).cover : anyCover;
    const crops = api.assess(p.id, S.videoMeta, picked).slots.filter(s => s.crop);
    if (!crops.length) return '';
    return `${p.name}：${crops.map(s => `${s.ratio} 可能裁${s.crop.axis}约 ${s.crop.percent}%`).join('、')}`;
  }).filter(Boolean);
  return reminders.length ? `${anyCover ? '当前封面' : '使用视频截帧作封面时'}，${reminders.join('；')}。可在封面裁剪器里按比例重新取景。` : '';
}

function notifyCoverGuidance(force = false) {
  const text = coverReminderText();
  if (!force && text === S.coverReminderKey) return false;
  S.coverReminderKey = text;
  $$('#toasts [data-cover-reminder]').forEach(el => el.remove());
  if (!text) return false;
  const el = toast(text, 'warn', 6500);
  el.dataset.coverReminder = 'true';
  el.setAttribute('role', 'status');
  return true;
}

/** 组装报告里的单条问题（错误类型 / 平台 / 文件 / 原因 / 修正要求） */
function mediaIssueHtml(row) {
  return `<div class="media-issue ${row.severity === 'warn' ? 'warn' : 'error'}">
    <div class="media-issue-head">
      <span class="media-type">${esc(row.type || '规格不符')}</span>
      <span class="media-plat">${esc(row.platformName || '通用')}</span>
      <span class="media-file" title="${esc(row.fileName || '')}">${esc(row.fileName || '—')}</span>
    </div>
    <div class="media-issue-row"><b>原因</b>${esc(row.reason || '')}</div>
    ${row.actual || row.expected ? `<div class="media-issue-row"><b>实测 / 要求</b>${esc(row.actual || '—')}　→　${esc(row.expected || '—')}</div>` : ''}
    <div class="media-issue-row fix"><b>修正要求</b>${esc(row.fix || '')}</div>
  </div>`;
}

/** 渲染「素材规格校验」面板：这是操作台上唯一需要用户照着改的地方 */
function renderMediaReport() {
  const box = $('#distMedia');
  if (!box) return;
  const badge = $('#distMediaBadge');
  const summary = $('#distMediaSummary');
  const filesEl = $('#distMediaFiles');
  const errEl = $('#distMediaErrors');
  const api = MediaSpecApi();

  if (S.distType !== 'video') {
    box.classList.remove('has-error');
    badge.className = 'pill pill-gray';
    badge.textContent = '不适用';
    summary.textContent = S.distType === 'imageText' ? '图文分发按图片规则校验' : '文章可附配图，按选择顺序插入正文末尾';
    filesEl.innerHTML = '';
    errEl.hidden = true;
    errEl.innerHTML = '';
    renderCoverRequirement();
    return;
  }

  const rejected = S.mediaRejected;
  const check = S.mediaCheck;
  const errors = (rejected && rejected.errors) || (check && check.errors) || [];
  const warnings = ((rejected && rejected.warnings) || (check && check.warnings) || [])
    .filter(w => !w.id.startsWith('cover_crop_') && w.id !== 'cover_requirement_unverified');
  const video = (rejected && rejected.media && rejected.media.video) || S.videoMeta;
  const rejectedCovers = rejected && rejected.media && rejected.media.covers;
  const coverSet = rejectedCovers && (rejectedCovers.portrait || rejectedCovers.landscape)
    ? rejectedCovers
    : S.coversMeta;
  // 素材区芯片与顶部分发提示同源：说"几个平台需要这张"，避免出现"没选封面却全绿"
  const plan = coverPlan();
  // 双槽平台两个方向的 chip 都要标需求，所以按 needs* 计数而不是主槽位
  const needCount = (slot) => (plan ? plan.rows.filter((r) => (slot === 'portrait' ? r.need.needsPortrait : r.need.needsLandscape)).length : 0);

  const fileChip = (role, meta, title, opts = {}) => {
    const label = title || (role === 'video' ? '视频' : '封面');
    const needN = opts.needCount || 0;
    if (!meta) {
      const cls = needN ? 'media-chip empty missing-need' : 'media-chip empty';
      return `<div class="${cls}"><b>${label}</b><span>未选择${needN ? ` · ${needN} 个平台需要` : ''}</span></div>`;
    }
    const dims = meta.width && meta.height ? `${meta.width}×${meta.height}` : '尺寸未知';
    const extra = [
      meta.ratio || (api && meta.width ? api.ratioLabel(meta.width, meta.height) : ''),
      api && meta.width ? api.orientationLabel(api.orientationOf(meta.width, meta.height)) : '',
      meta.durationSec ? (api ? api.fmtSec(meta.durationSec) : '') : '',
      meta.sizeMB ? (api ? api.fmtMB(meta.sizeMB) : meta.sizeMB + ' MB') : '',
    ].filter(Boolean);
    const bad = errors.some((e) => e.role === role);
    return `<div class="media-chip ${bad ? 'bad' : 'ok'}">
      <b>${label}</b>
      <span class="media-chip-name" title="${esc(meta.fileName || '')}">${esc(meta.fileName || '')}</span>
      <span class="media-chip-meta">${esc(dims)}${extra.length ? ' · ' + esc(extra.join(' · ')) : ''}</span>
      ${needN && !bad ? `<span class="media-chip-need">${needN} 个平台需要</span>` : ''}
    </div>`;
  };

  /* 封面按槽位分开显示：一眼看出缺的是竖版还是横版，而不是"封面未选择" */
  filesEl.innerHTML =
    fileChip('video', video) +
    fileChip('cover', coverSet && coverSet.portrait, '竖版封面', { needCount: needCount('portrait') }) +
    fileChip('cover', coverSet && coverSet.landscape, '横版封面', { needCount: needCount('landscape') });

  if (errors.length) {
    badge.className = 'pill pill-bad';
    badge.textContent = '未通过 · ' + errors.length + ' 项';
    const plats = Array.from(new Set(errors.map((e) => e.platformName).filter(Boolean)));
    summary.textContent = `已阻止发送：${errors.length} 项不符合 ${plats.join('、') || '目标平台'} 的要求`;
  } else if (!video) {
    badge.className = 'pill pill-gray';
    badge.textContent = '待校验';
    summary.textContent = '选择视频后按目标平台自动校验';
  } else {
    badge.className = 'pill pill-ok';
    badge.textContent = warnings.length ? '通过 · 有提示' : '通过';
    const plats = mediaPlatformRows().map((p) => p.name);
    summary.textContent = plats.length
      ? `本地规格检查通过：${plats.join('、')}${warnings.length ? `，${warnings.length} 条提示` : ''}`
      : '已完成通用规格检查';
  }

  const rows = errors.concat(warnings);
  box.classList.toggle('has-error', errors.length > 0);
  errEl.hidden = rows.length === 0;
  errEl.innerHTML =
    (rejected ? '<div class="media-rejected-banner">服务端已拒绝本次分发，任务未创建</div>' : '') +
    errors.map(mediaIssueHtml).join('') +
    // 提示项只做单行摘要：同一段视频在不同平台会重复同一条提示，展开成卡片会淹没有效信息
    warnings.filter(w => !w.id.startsWith('cover_crop_') && w.id !== 'cover_requirement_unverified')
      .map(
        (w) => `<div class="media-warn-line">
          <span class="media-warn-tag">提示</span>
          <span class="media-plat">${esc(w.platformName || '通用')}</span>
          <span class="media-warn-text">${esc(w.reason || '')}</span>
        </div>`
      )
      .join('');
  renderCoverRequirement();
}

/** 服务端返回的规格错误（预览/发送任一环节）→ 统一落到报告面板 */
function applyServerMediaReport(payload) {
  if (!payload || !Array.isArray(payload.errors) || !payload.errors.length) return false;
  S.mediaRejected = { errors: payload.errors, warnings: [], media: payload.media || {} };
  renderMediaReport();
  syncDistGuard();
  return true;
}

/* ---- 就绪状态与按钮守卫 ---- */
function distGuardReasons(forPublishing = false) {
  const reasons = [];
  if (S.distType === 'imageText') {
    const imgs = ($('#distImages').files || []).length;
    if (!imgs) reasons.push('选择至少 1 张图片');
  } else if (S.distType === 'article') {
    try {
      const article = distArticleEditor ? distArticleEditor.snapshot() : { text: $('#distDesc').value };
      if (!article.text.trim()) reasons.push('填写文章正文');
    } catch (error) { reasons.push(error.message); }
    if (distArticleImportBusy) reasons.push('等待图文导入完成');
  } else {
    const v = $('#distVideo').files[0];
    if (!v) reasons.push('选择视频文件');
  }
  if (!$('#distTitle').value.trim()) reasons.push('填写标题');
  if (!S.distAccountIds.length) reasons.push('勾选至少一个目标账号');
  // 素材规格：任何一条硬性不符都直接拦住发送（方向/比例/分辨率/体积/时长）
  if (S.distType === 'video') {
    const errs = (S.mediaRejected && S.mediaRejected.errors) || (S.mediaCheck && S.mediaCheck.errors) || [];
    if (errs.length) {
      const first = errs[0];
      reasons.push(`修正「${first.type}」（${first.platformName}${errs.length > 1 ? ' 等 ' + errs.length + ' 项' : ''}）`);
    }
  }
  if (forPublishing) {
    if (S.distType === 'article' && window.ArticleCover) {
      const covers = ArticleCover.summarize(mediaPlatformRows(), distArticleCovers);
      if (covers.missingRequired.length) {
        const first = covers.missingRequired[0];
        reasons.push(`准备${first.platformName}的${first.label}`);
      }
      for (const row of covers.rows) for (const slot of row.slots) {
        if (['oversize', 'undersize', 'unreadable', 'unsupported'].includes(slot.state)) reasons.push(`修正${row.name}的${slot.label}尺寸或格式`);
      }
    }
    if (distSyncController?.state.loading) reasons.push('等待同步计划计算完成');
    const scheduleError = SchedulePicker.getError();
    if (scheduleError) reasons.push(scheduleError);
  }
  return reasons;
}

function syncDistGuard() {
  const reasons = distGuardReasons(true);
  const n = S.distAccountIds.length;
  const total = distPublishableAccounts().length;
  const jobRunning = isDistJobRunning();
  const btn = $('#btnDistRun');
  btn.disabled = reasons.length > 0 || S.distBusy || jobRunning;
  btn.textContent = S.distBusy ? '提交中…' : '开始分发';
  $('#distGuard').textContent = jobRunning
    ? '当前任务正在执行，结束后可再次分发'
    : reasons.length
      ? '还需要：' + reasons.join('、')
      : `已就绪：${n} 个账号 · ${goalStatusOf(S.distGoal)[0]}`;
  $('#distAccSummary').textContent = `已选 ${n} / ${total} 个账号`;
  const t = $('#distTitle').value.trim();
  $('#distTitleCount').textContent = t.length + ' 字';
  $('#distContentSummary').textContent = t ? `标题「${t.slice(0, 12)}${t.length > 12 ? '…' : ''}」` : '尚未填写内容';
}

function buildDistForm(withMode, accountIds = S.distAccountIds, mode = goalToMode(S.distGoal)) {
  const fd = new FormData();
  const article = S.distType === 'article' && typeof distArticleEditor !== 'undefined' && distArticleEditor ? distArticleEditor.snapshot() : null;
  const video = $('#distVideo').files[0];
  if (S.distType === 'imageText' || S.distType === 'article') {
    const imgs = (article ? article.images : Array.from($('#distImages').files || [])).slice(0, 20);
    imgs.forEach((f) => fd.append('images', f));
  } else if (S.distType === 'video') {
    if (video) fd.append('video', video);
    // 封面按槽位分开上报：服务端与发布引擎用 cover-resolve.js 决定每个平台用哪张
    COVER_SLOTS.forEach((slot) => {
      const el = coverInput(slot);
      const file = el && el.files ? el.files[0] : null;
      if (!file) return;
      const field = slot === 'portrait' ? 'coverPortrait' : 'coverLandscape';
      fd.append(field, file);
      const meta = S.coversMeta[slot];
      if (meta && meta.width) fd.append(field + 'Width', meta.width);
      if (meta && meta.height) fd.append(field + 'Height', meta.height);
    });
    // 浏览器解码出来的真实参数随表单上报：服务端探针读不到容器时（webm/加密 mp4）用它兜底
    if (S.videoMeta) {
      if (S.videoMeta.width) fd.append('videoWidth', S.videoMeta.width);
      if (S.videoMeta.height) fd.append('videoHeight', S.videoMeta.height);
      if (S.videoMeta.durationSec) fd.append('videoDuration', S.videoMeta.durationSec);
    }
    if (Object.keys(S.coverRoute || {}).length) fd.append('coverRoute', JSON.stringify(S.coverRoute));
  }
  fd.append('contentType', S.distType);
  fd.append('title', $('#distTitle').value.trim());
  fd.append('desc', article ? article.text : $('#distDesc').value);
  if (S.distType === 'article' && article) fd.append('articleBlocks', JSON.stringify(article.blocks));
  if (S.distType === 'article') {
    const platforms = new Set(accountIds.map(id => S.accounts.find(acc => acc.id === id)?.platform).filter(Boolean));
    for (const platform of platforms) for (const [slot, cover] of Object.entries(distArticleCovers[platform] || {})) {
      if (['main', 'portrait'].includes(slot) && cover.file) fd.append('articleCover_' + platform + '_' + slot, cover.file);
    }
  }
  fd.append('topics', $('#distTopics').value.trim());
  // 用户指定默认「无需声明 / 原创」，仍允许逐条调整。
  const declEl = $('#distDeclaration');
  if (declEl) fd.append('declaration', declEl.value || '');
  const copyrightEl = $('#distCopyright');
  if (copyrightEl) fd.append('copyright', copyrightEl.value || '原创');
  fd.append('accountIds', JSON.stringify(accountIds));
  fd.append('overrides', JSON.stringify(S.distOverrides || {}));
  const when = $('#distSchedule').value;
  if (when) fd.append('scheduledAt', SchedulePicker.toISO(when));
  if (withMode) {
    /* goal 是这一趟的目标（preview/upload/submit），mode 是执行器内部的分支（仍要传，服务端按它跑）；
     * 后台执行使用 Virtual Display Driver 上的有头浏览器。 */
    fd.append('mode', mode);
    fd.append('goal', S.distGoal);
    fd.append('executionMode', distExecutionMode(S.distGoal));
  }
  return fd;
}

/* ---- 适配预览 ---- */
/* charCount 可能是数字，也可能是 {used,max}；limits 可能单独给出上限 */
function charUsed(c) {
  if (typeof c === 'number') return c;
  if (typeof c === 'string' && c.trim() !== '' && isFinite(Number(c))) return Number(c);
  if (c && typeof c === 'object') {
    if (c.used != null) return c.used;
    if (c.count != null) return c.count;
    if (c.value != null) return c.value;
  }
  return null;
}

function charMax(c, limit) {
  let max = null;
  if (c && typeof c === 'object') max = c.max != null ? c.max : c.limit != null ? c.limit : c.total != null ? c.total : null;
  if (max == null && typeof limit === 'number' && limit > 0) max = limit;
  return max;
}

function charText(c, limit) {
  const used = charUsed(c);
  const max = charMax(c, limit);
  if (used == null) return max ? `-/${max}` : '';
  return max ? `${used}/${max}` : `${used} 字`;
}

function charOver(c, limit) {
  const used = charUsed(c);
  const max = charMax(c, limit);
  return used != null && max != null && max > 0 && used > max;
}

function renderDistPreview() {
  const box = $('#distPreview');
  // 用户正在卡片里输入（微调面板）时直接跳过：轮询每 2 秒重写 innerHTML 会把未保存的输入吞掉
  if (box && box.contains(document.activeElement) && document.activeElement.matches('input, textarea, select')) return;
  const items = (S.distPreview && S.distPreview.items) || [];
  if (!items.length) {
    box.innerHTML = '<div class="empty" style="grid-column:1/-1"><b>没有适配结果</b>换一组账号或重新预览</div>';
    return;
  }
  const v = S.distPreview.video || {};
  const imgs = S.distPreview.images || [];
  const isImg = S.distPreview.contentType === 'imageText' || S.distType === 'imageText';
  const isArticle = S.distPreview.contentType === 'article' || S.distType === 'article';
  const media = isArticle
    ? `文章${imgs.length ? ' · 配图 ' + imgs.length + ' 张（按选择顺序插入正文末尾）' : ' · 无配图'}`
    : isImg
    ? `图片 ${imgs.length} 张${imgs[0] && imgs[0].sizeMB ? ' · 首图 ' + esc(imgs[0].sizeMB) + ' MB' : ''}`
    : `视频 ${esc(v.name || '已选择文件')}${v.sizeMB ? ' · ' + esc(v.sizeMB) + ' MB' : ''}`;
  const head = `<div class="muted-sm" style="grid-column:1/-1">
    ${media} · 共 ${items.length} 个账号${Object.keys(S.distOverrides || {}).length ? ' · 已微调 ' + Object.keys(S.distOverrides).length + ' 个平台' : ''}
  </div>`;

  box.innerHTML = head + items
    .map((it, i) => {
      const p = platformOf(it.platform);
      const name = it.platformName || p.name;
      const syncCovered = (S.distPreview.syncPlan?.covered || []).find(row => row.accountId === it.accountId);
      const warns = (it.warnings || [])
        .map((w) => `<div class="warn-item ${w.level === 'error' ? 'error' : 'warn'}">${esc(w.message)}</div>`)
        .join('');
      const topics = (it.topics || []).length
        ? `<div class="dist-topics">${it.topics
            .map((t) => `<span class="topic-chip">${esc(String(t).startsWith('#') ? t : '#' + t)}</span>`)
            .join('')}</div>`
        : '<div class="dist-topics"><span class="topic-chip none">未设置话题</span></div>';
      const desc = it.desc || '';
      const longDesc = desc.length > 110;
      const tid = 'dist-desc-' + i;
      const tc = it.charCount || {};
      const lim = it.limits || {};
      const cover = it.cover || {};
      const coverRatio = cover.ratio || '';
      const coverNote = cover.note || '';
      let coverText =
        coverNote && coverRatio && coverNote.indexOf(coverRatio) >= 0
          ? coverNote
          : [coverRatio || '按平台默认', coverNote].filter(Boolean).join(' · ');
      const coverApi = window.CoverGuidance;
      const resolveApi = window.CoverResolve;
      if (coverApi && S.distType === 'video') {
        // 该平台实际会收到的是哪张封面：预览里必须和真正执行时一致
        const presence = { portrait: S.coversMeta.portrait, landscape: S.coversMeta.landscape };
        const picked = resolveApi ? resolveApi.resolve(presence, it.platform, S.coverRoute, S.videoMeta) : { slot: '', cover: S.coverMeta, meta: null };
        const plan = coverApi.assess(it.platform, S.videoMeta, picked.cover);
        const using = picked.slot ? `${resolveApi.SLOT_META[picked.slot].name} ${resolveApi.SLOT_META[picked.slot].ratio}` : '平台自动截帧';
        coverText = using + ' · ' + plan.slots.map(s => s.ratio + ' ' + s.label + (s.crop ? '（需裁' + s.crop.axis + '）' : '')).join(' / ') + '；详见上方封面提醒';
      }
      // 微博这类 titleMax=0 的平台没有独立标题，标题文字并入正文首行
      const noTitle = lim.titleMax === 0;

      return `<div class="dist-card ${it.blocked ? 'blocked' : ''}">
        <div class="dist-card-head">
          ${platIcon(p, 12)}
          <button type="button" class="btn btn-sm btn-ghost" data-platform-window="${esc(it.platform)}" data-preview-account="${esc(it.accountId)}">${esc(name)} · 预览 / 发送 ↗</button>
          <span class="dist-acc">${esc(it.accountName || '')}</span>
          ${it.blocked ? '<span class="pill pill-bad">该平台将跳过</span>' : ''}
          ${it.hasOverride ? '<span class="pill pill-warn">已微调</span>' : ''}
          <button class="btn btn-sm btn-ghost" data-ov-toggle="${esc(it.platform)}">微调</button>
        </div>

        <div class="dist-override${S.distOverridesOpen[it.platform] ? '' : ' hidden'}" id="ov-${esc(it.platform)}">
          <input data-ov-field="title" value="${esc(((S.distOverrides[it.platform] || {}).title) || '')}" />
          <textarea data-ov-field="desc" rows="3">${esc(((S.distOverrides[it.platform] || {}).desc) || '')}</textarea>
          <input data-ov-field="topics" value="${esc((((S.distOverrides[it.platform] || {}).topics) || []).join(','))}" />
          <div class="dist-override-actions">
            <button class="btn btn-sm btn-primary" data-ov-save="${esc(it.platform)}">保存并重新适配</button>
            <button class="btn btn-sm btn-ghost" data-ov-clear="${esc(it.platform)}">清除微调</button>
          </div>
        </div>

        ${syncCovered ? `<div class="platform-sync-card">由 ${esc(PlatformSync.accountLabel(distSyncManager?.getAccounts() || S.accounts, syncCovered.viaAccountId))} 平台同步，本次不直接发送；同步结果仍需核验。</div>` : ''}
        <div class="dist-line">
          <div class="dist-line-label">适配后标题
            ${noTitle ? '<span class="char-count">无独立标题</span>'
              : `<span class="char-count ${charOver(tc.title, lim.titleMax) ? 'over' : ''}">${esc(charText(tc.title, lim.titleMax))}</span>`}
          </div>
          <div class="dist-adapted-title ${noTitle ? 'dist-note' : ''}">${noTitle
            ? '该平台没有独立标题字段，标题文字会并入正文首行'
            : esc(it.title || '（空标题）')}</div>
        </div>

        <div class="dist-line">
          <div class="dist-line-label">适配后正文
            <span class="char-count ${charOver(tc.desc, lim.descMax) ? 'over' : ''}">${esc(charText(tc.desc, lim.descMax))}</span>
          </div>
          <div class="dist-adapted-desc ${longDesc ? 'clamp' : ''}" id="${tid}">${esc(desc || '（空正文）')}</div>
          ${longDesc ? `<button class="dist-more" data-expand="${tid}">展开全文</button>` : ''}
        </div>

        <div class="dist-line">
          <div class="dist-line-label">话题</div>
          ${topics}
        </div>

        ${
          isArticle
            ? ''
            : `<div class="dist-cover">
          <b>封面建议</b>
          <span>${esc(coverText)}</span>
        </div>`
        }

        ${warns ? `<div class="warn-list">${warns}</div>` : ''}
        ${(S.distShots || {})[it.accountId]
          ? `<div class="dist-shot">
               <div class="dist-shot-head"><b>现场截图</b><span class="muted-sm">最近一次执行</span>
                 <a class="link-cell" href="${esc(S.distShots[it.accountId])}" target="_blank" rel="noopener">看大图</a></div>
               <a href="${esc(S.distShots[it.accountId])}" target="_blank" rel="noopener">
                 <img src="${esc(S.distShots[it.accountId])}" alt="执行截图" loading="lazy"/>
               </a>
             </div>`
          : ''}
      </div>`;
    })
    .join('');
}

let distPreviewSeq = 0;
let distPreviewController = null;
let distPreviewMediaEntry = null;
const distPreviewFileIds = new WeakMap();
let distPreviewFileId = 0;
function previewMediaKey(form) {
  return [...form.entries()].filter(([, value]) => value instanceof File).map(([field, file]) => {
    if (!distPreviewFileIds.has(file)) distPreviewFileIds.set(file, ++distPreviewFileId);
    return field + ':' + distPreviewFileIds.get(file);
  }).join('|');
}
function invalidateDistPreview() {
  ++distPreviewSeq;
  distPreviewController?.abort();
  const button = $('#btnDistPreview');
  if (button) { button.disabled = false; button.textContent = '预览各平台适配结果'; }
}
async function previewMediaId(form) {
  const key = previewMediaKey(form);
  if (!key) return null;
  if (!distPreviewMediaEntry || distPreviewMediaEntry.key !== key) {
    const entry = { key, promise: null };
    entry.promise = apiForm('/api/distribute/media', form).then(r => r.mediaId).catch(error => {
      if (distPreviewMediaEntry === entry) distPreviewMediaEntry = null;
      throw error;
    });
    distPreviewMediaEntry = entry;
  }
  return distPreviewMediaEntry.promise;
}

async function previewDistribute(silent) {
  silent = silent === true;
  if (S.distType === 'imageText') {
    if (!($('#distImages').files || []).length) return toast('请先选择至少 1 张图片', 'warn');
  } else if (S.distType === 'article') {
    if (!$('#distDesc').value.trim()) return toast('请先填写文章正文', 'warn');
  } else if (!$('#distVideo').files[0]) {
    return toast('请先选择视频文件', 'warn');
  }
  if (!S.distAccountIds.length) return toast('请至少勾选一个目标账号', 'warn');
  let form;
  try { form = buildDistForm(false); }
  catch (error) { return toast('预览未完成：' + error.message, 'err'); }
  invalidateDistPreview();
  const seq = distPreviewSeq;
  const body = Object.fromEntries([...form.entries()].filter(([, value]) => !(value instanceof File)));
  const current = () => seq === distPreviewSeq;
  const controller = new AbortController();
  distPreviewController = controller;
  const btn = $('#btnDistPreview');
  btn.disabled = true;
  btn.textContent = '预览中…';
  if (!silent) $('#distPreview').innerHTML = '<div class="empty" style="grid-column:1/-1">正在按平台规则适配…</div>';
  try {
    body.mediaId = await previewMediaId(form);
    if (!current()) return;
    let r;
    try {
      r = await api('/api/distribute/preview', { method: 'POST', body: JSON.stringify(body), signal: controller.signal });
    } catch (error) {
      if (error.payload?.code !== 'PREVIEW_MEDIA_EXPIRED' || !current()) throw error;
      // A service restart or cache expiry needs one new probe, then JSON again.
      if (distPreviewMediaEntry?.key === previewMediaKey(form)) distPreviewMediaEntry = null;
      body.mediaId = await previewMediaId(form);
      if (!current()) return;
      r = await api('/api/distribute/preview', { method: 'POST', body: JSON.stringify(body), signal: controller.signal });
    }
    if (!current()) return;
    S.distPreview = r;
    /* 阶段定义由服务端给出（lib/publish-stages.js 是唯一数据源），前端只负责渲染下拉，
     * 不复制一份顺序 —— 两边错位就会出现"选了第 7 步、实际停在第 5 步"。 */
    if (Array.isArray(r.stages) && r.stages.length) {
      S.distStages = r.stages;
    }
    if (r.syncPlan) acceptDistSyncPlan(r.syncPlan, JSON.parse(body.accountIds || '[]'), body.contentType || S.distType);
    /* 服务端探针是权威口径：浏览器解不出元数据时（webm / HEVC / 加密 mp4）用它补全，
     * 否则面板会一直停在「待校验」，封面建议还会跟视频真实方向打架。 */
    if (S.distType === 'video' && r.media && r.media.video && r.media.video.width && r.media.video.height
      && !(S.videoMeta && S.videoMeta.width)) {
      S.videoMeta = Object.assign({ source: 'server' }, r.media.video);
      if (r.media.covers) {
        COVER_SLOTS.forEach((slot) => {
          const c = r.media.covers[slot];
          if (c && c.width) S.coversMeta[slot] = Object.assign({ source: 'server' }, c);
        });
      } else if (r.media.cover && r.media.cover.width) {
        S.coversMeta.portrait = Object.assign({ source: 'server' }, r.media.cover);
      }
      syncPrimaryCover();
      const msApi = MediaSpecApi();
      S.mediaCheck = msApi
        ? msApi.validateMedia({ video: S.videoMeta, covers: S.coversMeta, route: S.coverRoute, platforms: mediaPlatformRows() })
        : null;
      renderCoverPanel();
      renderMediaReport();
      syncDistGuard();
    }
    // 服务端比前端更权威（探针读到的是文件真实参数）：有硬性不符就同步到报告面板
    if (Array.isArray(r.mediaErrors) && r.mediaErrors.length) {
      applyServerMediaReport({ errors: r.mediaErrors, media: r.media });
    }
    renderDistPreview();
    const blocked = (r.items || []).filter((i) => i.blocked).length;
    const mediaBad = (r.mediaErrors || []).length;
    if (!silent) {
      if (mediaBad) {
        const first = r.mediaErrors[0];
        toast(`规格校验未通过：${first.type} · ${first.platformName}，已阻止发送`, 'err');
      } else {
        toast(
          `已适配 ${(r.items || []).length} 个账号` + (blocked ? `，其中 ${blocked} 个平台将跳过` : ''),
          blocked ? 'warn' : 'ok'
        );
      }
    }
  } catch (e) {
    if (!current() || e.name === 'AbortError') return;
    $('#distPreview').innerHTML = `<div class="empty" style="grid-column:1/-1"><b>预览失败</b>${esc(e.message)}</div>`;
    toast('预览失败：' + e.message, 'err');
  } finally {
    if (current()) {
      btn.disabled = false;
      btn.textContent = '预览各平台适配结果';
      distPreviewController = null;
    }
  }
}

/* ---- 执行与轮询 ---- */

/**
 * 能力提示汇总成一条。
 * 服务端只是告知"这个账号不走无头浏览器上传，但仍按它的通道执行"，不拦任务，
 * 所以不逐条弹，也别写成"失败"。
 */
function notifyCapabilityWarnings(list) {
  const rows = Array.isArray(list) ? list.filter(Boolean) : [];
  if (!rows.length) return;
  const accounts = new Set(rows.map((w) => w.accountId || w.accountName || '')).size || rows.length;
  const platforms = [...new Set(rows.map((w) => w.platformName || w.platform || '').filter(Boolean))];
  const reasons = [...new Set(rows.map((w) => String(w.reason || w.message || '').trim()).filter(Boolean))];
  // 有平台的说明就用它（通常已经点了平台名），没有才自己补平台列表
  const head = `${accounts} 个账号使用平台接口通道` + (!reasons.length && platforms.length ? `（${platforms.join('、')}）` : '');
  const tail = reasons.length ? '：' + reasons[0] : '，已按各自可用通道处理';
  toast(head + tail, 'warn', 6500);
}

/**
 * 轮询节奏：有活干就快，全在等人就慢。
 * 有 running/queued → 2 秒；剩下全是 retry_wait/blocked → 8 秒；
 * 其余情况（旧任务没有 executionStatus、或任务已收口但还在等分享链接/自动核验）保持原来的 2 秒。
 */
function distPollInterval(job) {
  const items = (job && job.items) || [];
  if (!items.length) return 2000;
  const exec = (it) => String(it.executionStatus || '');
  const busy = items.some((it) => ['running', 'queued'].includes(exec(it)) || ['running', 'pending'].includes(it.status));
  if (busy) return 2000;
  const idle = items.every((it) => ['retry_wait', 'blocked'].includes(exec(it)));
  return idle ? 8000 : 2000;
}


async function runDistribute() {
  if (S.distBusy || isDistJobRunning()) return;
  const reasons = distGuardReasons(true);
  if (reasons.length) return toast('还不能开始：请' + reasons.join('、'), 'warn');
  const coverReminder = coverReminderText();
  const syncReminder = distSyncController && window.PlatformSync ? PlatformSync.describe(distSyncController.state, distSyncManager.getAccounts()).join('\n') : '';
  // 后台全自动流程沿用提交前的确认。
  if (S.distGoal === 'submit' && !confirm('「后台全自动上传」会在虚拟屏幕中上传、填写并在自校验通过后自动发布；已覆盖的账号由源平台同步。执行中可接管到前台。\n\n' +
      (syncReminder ? syncReminder + '\n\n' : '') + (coverReminder ? coverReminder + '\n\n' : '') + '确认继续？')) return;
  if (S.distGoal !== 'submit') notifyCoverGuidance(true);

  S.distBusy = true;
  syncDistGuard();
  try {
    const requestedIds = S.distAccountIds.slice(), requestedType = S.distType;
    const r = await apiForm('/api/distribute/run', buildDistForm(true));
    if (r.syncPlan) acceptDistSyncPlan(r.syncPlan, requestedIds, requestedType);
    S.distJobId = r.jobId;
    S.distJob = { id: r.jobId, status: r.scheduledAt ? 'scheduled' : 'pending', items: [] };
    if (r.scheduledAt) {
      // 定时任务：不进轮询，提示即可，到点由后台调度器执行
      toast('已加入定时队列：' + SchedulePicker.format(r.scheduledAt) + ' 自动执行', 'ok');
      SchedulePicker.setValue('');
      await loadDistHistory();
      await loadSchedulerBadge();
      return;
    }
    toast(S.distGoal === 'submit'
      ? '后台全自动任务已创建，可在任务中接管到前台'
      : '前台上传任务已创建，上传和校验完成后由你确认发布', 'ok');
    // 能力受限只汇总一条，别一个账号弹一次把操作台刷满
    notifyCapabilityWarnings(r.capabilityWarnings);
    startDistPoll(r.jobId);
  } catch (e) {
    // 422 = 服务端规格校验拒收：把逐条错误摆到操作台上，而不是只弹一句 toast
    if (e.payload && e.payload.code === 'MEDIA_SPEC_MISMATCH') {
      applyServerMediaReport(e.payload);
      const first = (e.payload.errors || [])[0];
      toast(
        '已阻止发送：' + (first ? first.type + ' · ' + first.platformName + '，' + first.fix : e.message),
        'err'
      );
    } else {
      toast('开始分发失败：' + e.message, 'err');
    }
  } finally {
    S.distBusy = false;
    syncDistGuard();
  }
}

/* 定时队列角标 */
async function loadSchedulerBadge() {
  const el = $('#distQueueBadge');
  if (!el) return;
  try {
    const r = await api('/api/scheduler/status');
    const n = r.scheduled || 0;
    el.textContent = r.running ? `定时队列 ${n} 个` : '调度器未启用';
    el.className = 'pill ' + (n > 0 ? 'pill-warn' : 'pill-gray');
  } catch (e) {
    el.textContent = '定时队列 -';
  }
}

function startDistPoll(jobId) {
  stopDistPoll();
  S.distJobId = jobId;
  const seq = S.distPollSeq;
  const current = () => S.distJobId === jobId && S.distPollSeq === seq;
  let completionAnnounced = false;
  let autoSettled = false;
  let errors = 0;
  let lastJob = null; // 最近一次拿到的任务：用来决定下一次多久后再拉
  // 渲染出错只往控制台报一次：它和服务端连接无关，不能拿「连接中断」反复弹给用户
  let renderErrorLogged = false;
  const logRenderError = (e) => {
    if (renderErrorLogged) return;
    renderErrorLogged = true;
    console.error('[dist] 渲染任务状态失败（与服务端连接无关，轮询继续）', e);
  };
  let rendering = false; // 本轮是否已进入渲染阶段：用来区分「渲染炸了」和「请求失败」
  const tick = async () => {
    if (!current()) return;
    rendering = false;
    try {
      /* 只有「这次请求本身失败」才算连接问题。以前把渲染也包在同一个 try 里：
       * 任何前端渲染异常都会被当成断线，每 2 秒弹一次「任务状态连接中断」，
       * 真正的报错反而被这句提示盖住（stageLabelOf 未定义就是这么藏了半天）。 */
      let r = null;
      try {
        r = await api('/api/jobs/' + jobId, { signal: AbortSignal.timeout(15000) });
      } catch (e) {
        if (!current()) return;
        errors += 1;
        if (errors === 1) toast('任务状态连接中断，正在自动重连…', 'warn');
        return; // 排下一次由下面的 finally 按退避时间来做
      }
      if (!current()) return;
      errors = 0;
      lastJob = r.job;
      S.distJob = r.job;
      rendering = true;
      if (typeof updateDistributionPreviewJob === 'function') updateDistributionPreviewJob(r.job);
      syncShotsFromJob(r.job);
      renderDistJob(r.job);
      if (S.distPreview) renderDistPreview();
      if (isJobDone(r.job)) {
        const its = r.job.items || [];
        const pendingShare = its.some(i => i.shareLink && ['pending', 'retrying'].includes(i.shareLink.status));
        // 还有条目在等后台核验作品列表：继续轮询，等它自己收口，别提前停下
        const pendingAuto = autoPendingItems(r.job).length;
        if (!pendingShare && !pendingAuto) stopDistPoll();
        if (completionAnnounced) {
          // 自动核验把"待确认"清空之后，历史列表的成功/待确认计数要跟着刷新一次
          if (!pendingAuto && !autoSettled) {
            autoSettled = true;
            loadDistHistory();
          }
          return;
        }
        completionAnnounced = true;
        const failedN = its.filter((i) => i.status === 'failed').length;
        const skippedN = its.filter((i) => i.status === 'skipped').length;
        const parts = [];
        if (failedN) parts.push(`${failedN} 个账号失败，可在下表重试`);
        if (skippedN) parts.push(`${skippedN} 个账号已跳过`);
        const needsConfirm = its.some((i) => i.status === 'need_confirm');
        const pendingSync = its.filter(item => item.syncFromAccountId && item.status === 'need_confirm').length;
        if (pendingAuto) {
          toast(`任务结束：${pendingAuto} 个账号待确认，正在后台自动核验作品列表（无需手动点击）`, 'warn');
        } else if (pendingSync) {
          toast(`源账号处理结束；${pendingSync} 个账号等待平台同步核验，尚未记为成功`, 'warn');
        } else {
          toast(parts.length ? '任务结束：' + parts.join('，') : needsConfirm ? '任务结束，可在保留的发布窗口继续确认，也可开始下一次分发' : '任务完成，可开始下一次分发', parts.length ? 'warn' : 'ok');
        }
        loadDistHistory();
      }
    } catch (e) {
      if (!current()) return;
      if (rendering) {
        // 渲染出错只记一次控制台：它和服务端连接无关，绝不能冒充「连接中断」
        logRenderError(e);
        return;
      }
      errors += 1;
      if (errors === 1) toast('任务状态连接中断，正在自动重连…', 'warn');
    } finally {
      // 等本次请求完成再安排下一次，防止慢请求重叠或旧任务覆盖当前任务。
      // 出错时保留原来的退避（2s 起翻倍，封顶 15s）；正常时按任务节奏走。
      const delay = errors
        ? Math.min(15000, 2000 * Math.pow(2, Math.min(errors, 3)))
        : distPollInterval(lastJob || S.distJob);
      if (current()) S.distPollTimer = setTimeout(tick, delay);
    }
  };
  tick();
}

function stopDistPoll() {
  S.distPollSeq += 1;
  if (S.distPollTimer) {
    clearTimeout(S.distPollTimer);
    S.distPollTimer = null;
  }
}

/**
 * 自校验摘要（表格里那一列）。
 * pass/fail 才给分数：分数统一是「通过项 / 总项」，别把 6/7 读成"6 项没通过"。
 * pending / unverified 只说状态，不能拿数字冒充结论。
 */
function validationSummaryOf(v) {
  const st = (v && v.status) || 'empty';
  const counts = (v && v.counts) || {};
  const total = Number(counts.total) || 0;
  const pass = Number(counts.pass) || 0;
  const fail = Number(counts.fail) || 0;
  if (st === 'pass' && total > pass) {
    const remaining = [
      [fail, '不符'], [Number(counts.pending) || 0, '待校验'],
      [Number(counts.unverified) || 0, '未验证'], [Number(counts.skip) || 0, '不适用'],
    ].filter(([n]) => n > 0).map(([n, label]) => `${n} 项${label}`).join('、');
    const onlySkipped = Number(counts.skip) === total - pass;
    return { text: onlySkipped ? `${pass} 项通过 · ${total - pass} 项不适用` : `部分通过 ${pass}/${total}`,
      cls: onlySkipped ? 'pill-ok' : 'pill-warn',
      title: `必需检查项通过；全部 ${total} 项中 ${pass} 项通过，${remaining || '其余项未通过'}。这不是文件上传进度，也不表示已发布成功` };
  }
  if (st === 'pass') return { text: total ? `${pass}/${total} 通过` : '通过', cls: 'pill-ok', title: total ? `${total} 项全部通过` : '必需项全部通过' };
  if (st === 'fail') return { text: total ? `${pass}/${total} 未通过` : '未通过', cls: 'pill-bad', title: total ? `${total} 项中 ${pass} 项通过、${fail} 项不符` : '有检查项不符' };
  if (st === 'pending') return { text: '校验中', cls: 'pill-run', title: '自校验还没跑完' };
  if (st === 'unverified') return { text: '有项未验证', cls: 'pill-warn', title: '必需项缺少平台证据，不能算通过' };
  return { text: '—', cls: 'pill-gray', title: v ? '没有校验记录' : '尚未校验' };
}

/** 阶段 id → 中文名。
 *  阶段定义的唯一数据源是服务端 lib/publish-stages.js（/api/distribute/stages），
 *  这里拿不到就退回 id 本身 —— 绝不能因为缺一张名字表把整个任务表渲染炸掉：
 *  这个函数曾经在改版时被删掉，调用点却留着，于是每次轮询渲染都抛
 *  ReferenceError，被轮询的 catch 误报成「任务状态连接中断」，一直弹。 */
function stageLabelOf(id) {
  const defs = Array.isArray(S.distStages) ? S.distStages : [];
  const hit = defs.find((d) => d.id === id);
  return hit ? hit.label : String(id == null ? '' : id);
}

/** 启动时把阶段定义取回来：刷新页面后没有 preview 响应，历史任务也要显示中文阶段名 */
async function refreshStageDefs() {
  try {
    const r = await api('/api/distribute/stages');
    if (Array.isArray(r.stages) && r.stages.length) S.distStages = r.stages;
  } catch (e) {
    // 老服务端没有这个接口：保持用 id 兜底，不影响任务渲染
  }
}

function renderDistJob(job, prefix = 'dist') {
  if (prefix === 'dist') renderDistJob(job, 'history');
  const box = $('#' + prefix + 'JobTable');
  const countsBox = $('#' + prefix + 'JobCounts');
  const stateBox = $('#' + prefix + 'RunState');
  if (prefix === 'dist') syncDistGuard();

  if (!job) {
    box.innerHTML = '<div class="empty"><b>暂无进行中的任务</b>任务开始后会在这里显示每个账号的执行进度</div>';
    countsBox.innerHTML = '';
    $('#' + prefix + 'Progress').classList.add('hidden');
    stateBox.className = 'pill pill-gray';
    stateBox.textContent = '空闲';
    return;
  }

  const js = jobStatusOf(job.status);
  // 改造后发布不再查询平台，服务端也不会再写 syncChecking；但历史任务里可能残留
  // true（进程中断时 finally 没跑到），只认"确实在跑"的任务，否则旧任务永远显示正在核对。
  const syncChecking = job.syncChecking === true && job.status === 'running';
  stateBox.className = 'pill ' + (syncChecking ? 'pill-run' : js[1]);
  stateBox.textContent = syncChecking ? '正在核对同步关系' : js[0];

  const items = job.items || [];
  const c = job.counts || {};
  // 详情接口没有 counts；即使有，store 的 counts 会把 skipped 算进 pending，所以优先按 items 自身状态统计
  const hasItems = items.length > 0;
  const countOf = (st) => items.filter((i) => i.status === st).length;
  const total = hasItems ? items.length : c.total != null ? c.total : 0;
  const success = hasItems ? countOf('success') : c.success || 0;
  const failed = hasItems ? countOf('failed') : c.failed || 0;
  const confirmN = hasItems ? countOf('need_confirm') : c.need_confirm || 0;
  const skippedN = hasItems ? countOf('skipped') : 0;
  const pausedN = hasItems ? countOf('paused') : 0;
  // 刷新终止掉的条目：既不是失败也不是跳过，单独数，免得用户以为这一批出错了
  const cancelledN = hasItems ? countOf('cancelled') : 0;
  const runningN = countOf('running') + countOf('pending');
  const autoN = hasItems ? autoPendingItems(job).filter(item => !item.syncFromAccountId).length : 0;
  const syncPendingN = items.filter(item => item.syncFromAccountId && item.status === 'need_confirm').length;
  const manualConfirmN = Math.max(0, confirmN - autoN - syncPendingN);

  // 任务级目标：新任务读 goal，旧任务只能按 mode 折算（与后端 effectiveGoal 同口径）
  const jobGoal = job.goal ? job.goal : job.mode ? modeToGoal(job.mode) : '';
  const jobGoalText = jobGoal ? goalStatusOf(jobGoal)[0] : '—';

  $('#' + prefix + 'JobSub').textContent = `${job.title || (job.content && job.content.title) || '未命名任务'} · ${jobGoalText} · 创建于 ${fmtDate(job.createdAt, true)}${job.finishedAt ? ' · 结束于 ' + fmtDate(job.finishedAt, true) : ''}`;

  countsBox.innerHTML = [
    `<span class="pill pill-gray">共 ${fmtNum(total)} 个账号</span>`,
    success ? `<span class="pill pill-ok">成功 ${fmtNum(success)}</span>` : '',
    failed ? `<span class="pill pill-bad">失败 ${fmtNum(failed)}</span>` : '',
    manualConfirmN ? `<span class="pill pill-warn">待确认 ${fmtNum(manualConfirmN)}</span>` : '',
    syncPendingN ? `<span class="pill pill-warn">等待平台同步核验 ${fmtNum(syncPendingN)}</span>` : '',
    autoN ? `<span class="pill pill-run" title="后台正在核对平台作品列表，命中后自动记为成功，无需手动点击">自动核验中 ${fmtNum(autoN)}</span>` : '',
    skippedN ? `<span class="pill pill-gray">跳过 ${fmtNum(skippedN)}</span>` : '',
    pausedN ? `<span class="pill pill-warn" title="停在分步断点上等人确认：窗口已保留，点「继续」会跑完剩下的步骤">已暂停 ${fmtNum(pausedN)}</span>` : '',
    cancelledN ? `<span class="pill pill-gray" title="刷新时被终止的账号，没有向平台提交；需要继续时点「重试」重新跑">已终止 ${fmtNum(cancelledN)}</span>` : '',
    runningN ? `<span class="pill pill-run">进行中 ${fmtNum(runningN)}</span>` : '',
  ].join('');

  // 进度条：已处理 / 总数 + 当前正在跑的账号
  const done = success + failed + confirmN + skippedN + pausedN + cancelledN;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const runningItems = items.filter((i) => i.status === 'running');
  $('#' + prefix + 'Progress').classList.remove('hidden');
  $('#' + prefix + 'ProgressFill').style.width = pct + '%';
  $('#' + prefix + 'ProgressText').textContent =
    (syncChecking ? '正在核对同步关系，核对首发账号与平台同步目标后开始上传 · ' : '') + `${done}/${total} 已处理（${pct}%）` +
    (runningItems.length ? ` · ${runningItems.length > 1 ? '并行处理中 ' + runningItems.length + ' 个账号：' : '正在执行 '}${runningItems.map(i => i.accountName || i.accountId).join('、')}` : '') +
    (job.status === 'finished' ? ' · 任务结束' : '') +
    (job.status === 'cancelled' || job.status === 'canceled' ? ' · 已终止，视频与文案保留在表单里' : '');

  if (!items.length) {
    box.innerHTML = `<div class="empty"><b>${syncChecking ? '正在核对同步关系' : '任务已创建，等待执行'}</b>${job.error ? esc(job.error) : syncChecking ? '正在核对首发账号与平台同步目标，完成后开始处理素材。' : '每个账号的执行结果会逐个出现在这里'}</div>`;
    return;
  }

  box.innerHTML = `<table class="job-table">
    <thead><tr>
      <th style="width:19%">账号</th><th style="width:10%">平台</th><th style="width:9%">状态</th>
      <th style="width:9%">平台终态</th><th style="width:11%">目标 / 运行</th><th style="width:10%">自校验</th>
      <th>说明</th><th style="width:96px">步骤</th>
    </tr></thead>
    <tbody>${items
    .map((it, i) => {
      const p = platformOf(it.platform);
      const syncPending = !!it.syncFromAccountId && it.status === 'need_confirm';
      const st = syncPending ? ['等待平台同步核验', 'pill-warn']
        : it.status === 'need_confirm' && it.readyForPublish === true ? ['已就绪，待发布', 'pill-ok']
        : it.status === 'need_confirm' && it.readyForPublish === false ? ['需补齐或人工处理', 'pill-warn']
        : distStatusOf(it.status);
      const steps = it.steps || [];
      const bad = it.status === 'failed';
      const paused = it.status === 'paused';
      // 刷新时被终止的账号：没向平台提交过，重试是安全的，给它「重新分发」入口
      const cancelledItem = it.status === 'cancelled';
      const trace = Array.isArray(it.stageTrace) ? it.stageTrace : [];
      const syncCoveredItem = !!it.syncFromAccountId;
      const rowId = prefix + '-steps-' + i;
      const shot = shotUrl(it.screenshot);
      const ps = PLATFORM_STATUS[it.platformStatus] || null;
      const ac = it.autoConfirm || null;
      const autoOn = !syncCoveredItem && it.status === 'need_confirm' && !!ac && ac.status === 'pending';
      const autoDead = !syncCoveredItem && it.status === 'need_confirm' && !!ac && ac.status === 'exhausted';
      // 新语义：目标 / 运行方式 / 自校验。旧条目没有这些字段，一律按"没有"渲染，不猜。
      const goalInfo = goalStatusOf(it.goal || jobGoal);
      const actual = it.actualMode === 'headed' && it.windowPlacement?.kind === 'virtual'
        ? ['虚拟屏幕', 'pill-run', '本次使用 Virtual Display Driver 上的有头浏览器']
        : it.actualMode === 'headless' ? ['无头', 'pill-run', '历史任务使用无头浏览器执行']
        : it.actualMode === 'headed' ? ['前台窗口', 'pill-warn', '本次浏览器窗口位于主屏幕']
        : null;
      const val = it.validation || null;
      const valSum = validationSummaryOf(val);
      const requiredMissing = (val && Array.isArray(val.requiredMissing)) ? val.requiredMissing : [];
      const execRaw = String(it.executionStatus || '');
      // blocked = 卡住等人，不是"已完成"：不再默认给一键确认，先看原因
      const isBlocked = execRaw === 'blocked';
      const waitRecheck = execRaw === 'retry_wait';
      const valFailed = !!(val && val.status === 'fail');
      const platformUnknown = it.platformStatus === 'submit_unknown';
      // 兜底的人工收口只留给"确实需要人去看一眼"的两类：自校验没过、或点过发布但结果不明
      const showManualConfirm = valFailed || platformUnknown;
      // 其余 old-style 待确认条目（含旧任务）保留原来的「确认已完成」，别一刀切掉
      const showConfirmComplete = !isBlocked && !showManualConfirm && (bad || paused || it.status === 'need_confirm');
      return `<tr>
        <td><div class="job-acc">
          <b>${esc(it.accountName || it.accountId)}</b>
          <span>${esc(it.at ? fmtDate(it.at, true) : '')}</span>
        </div></td>
        <td><span class="plat-badge">${platIcon(p, 14)}${esc(it.platformName || p.name)}</span></td>
        <td><span class="pill ${st[1]}">${esc(st[0])}</span></td>
        <td>${ps ? `<span class="pill ${ps[1]}">${esc(ps[0])}</span>` : '<span class="muted-sm">—</span>'}</td>
        <td><div class="job-goal-cell">
          <span class="pill ${goalInfo[1]}" title="本次目标">${esc(goalInfo[0])}</span>
          ${actual ? `<span class="pill ${actual[1]}" title="${esc(actual[2])}">${esc(actual[0])}</span>` : '<span class="muted-sm">—</span>'}
        </div></td>
        <td><button type="button" class="pill job-val-badge ${valSum.cls}" data-validation="${esc(it.accountId)}" title="${esc(valSum.title)}">${esc(valSum.text)}</button></td>
        <td>
          <div class="job-cell-actions"><button type="button" class="btn btn-sm btn-primary" data-takeover="${esc(it.accountId)}" data-takeover-job="${esc(job.id)}" ${p.engine === 'xccqc-api' ? 'disabled title="接口发布平台，没有可接管的浏览器"' : 'title="停止该账号的自动操作，将原窗口调到前台并保留上传和编辑状态"'}>${it.manualTakeover?.state === 'active' ? '打开接管窗口' : '接管到前台'}</button></div>
          ${it.status === 'running' && it.currentStep ? `<div class="muted-sm">正在${esc(it.currentStep)}${it.heartbeatAt ? ' · 最近响应 ' + esc(fmtDate(it.heartbeatAt, true)) : ''}</div>` : ''}
          <div class="job-msg ${bad ? 'fail' : ''}">${esc(syncPending ? '等待平台同步核验；源账号：' + (S.accounts.find(account => account.id === it.syncFromAccountId)?.nickname || it.syncFromAccountId) : displayItemMessage(it))}</div>
          ${valFailed && requiredMissing.length
            ? `<div class="job-msg fail">未通过：${esc(requiredMissing.map((m) => m.label || m.key || '').filter(Boolean).join('、'))}</div>`
            : ''}
          ${it.shareUrl ? `<a class="link-cell" href="${esc(it.shareUrl)}" target="_blank" rel="noopener">分享链接已保存 · 打开</a>`
            : it.shareLink ? `<div class="muted-sm">${it.shareLink.status === 'manual' ? '已停止自动获取分享链接，请在平台手动复制并保存' : it.shareLink.status === 'failed' ? '分享链接获取失败：' + esc(it.shareLink.error) : '正在后台自动获取分享链接' + (it.shareLink.error ? '：' + esc(it.shareLink.error) : '')}</div>` : ''}
          ${trace.length
            ? `<div class="stage-trace">${trace.map((t) => `<span class="pill ${t.ok ? 'pill-ok' : 'pill-bad'}" title="${esc(t.detail || '')}">${esc(stageLabelOf(t.id))}${t.ok ? ' ✓' : ' ✕'}</span>`).join('<span class="stage-sep">·</span>')}</div>`
            : ''}
          ${autoOn ? `<div class="muted-sm auto-hint" title="${esc(ac.error || '后台正在核对平台作品列表，命中会自动记为成功')}">自动核验中${ac.attempts ? ' · 第 ' + fmtNum(ac.attempts) + ' 次' : ''}${ac.error ? '：' + esc(ac.error) : ''}</div>` : ''}
          ${!syncCoveredItem
            ? `<div class="job-cell-actions">${bad || paused || cancelledItem
              ? `<button class="btn btn-sm btn-ghost" data-retry="${esc(it.accountId)}" title="${cancelledItem ? '刷新时被终止，还没向平台提交过：重新派发这条账号' : paused ? '重新派发这条，跑到结束（不会在同一个断点上再停一次）' : '重新派发这条账号'}">${cancelledItem ? '重新分发' : paused ? '继续' : '重试该账号'}</button>`
              : ''}${waitRecheck
              ? `<button class="btn btn-sm btn-ghost" data-recheck="${esc(it.accountId)}" title="现在去平台回查一次结果（只读，不会重传素材，也不会再点发布）">立即回查</button>`
              : ''}${showManualConfirm
              ? `<button class="btn btn-sm btn-ghost" data-confirm="${esc(it.accountId)}" title="仅在你已亲眼确认平台结果后使用：确认后这条记为「成功」，不会再次分发或重传">手动确认</button>`
              : ''}${showConfirmComplete
              ? `<button class="btn btn-sm ${bad || paused || autoOn || autoDead ? 'btn-ghost' : 'btn-primary'}" data-confirm="${esc(it.accountId)}" title="${autoOn ? '自动核验会自动完成，通常无需点击；确认确实没发出去要急用时再点' : paused ? '在保留的窗口里已经点过发布了？点这里把状态收口为成功' : '在保留的平台窗口里已经手动传完视频 / 点完发布？点这里把状态收口为成功'}">${autoOn || autoDead ? '手动确认' : '确认已完成'}</button>`
              : ''}<button class="btn btn-sm ${isBlocked && !showManualConfirm ? 'btn-primary' : 'btn-ghost'}" data-validation="${esc(it.accountId)}" title="${isBlocked ? '这条卡住了：先看校验报告里缺什么、平台现在是什么状态' : '打开这条账号的自校验明细'}">${isBlocked ? '查看原因' : '查看报告'}</button></div>`
            : ''}
        </td>
        <td>${steps.length
            ? `<button class="btn btn-sm btn-ghost" data-steps="${rowId}" data-count="${steps.length}">${steps.length} 步 ▾</button>`
            : '<span class="muted-sm">—</span>'}</td>
      </tr>
      ${steps.length
          ? `<tr class="job-steps-row hidden" id="${rowId}"><td colspan="8">
              <ul class="step-list">${steps
                .map(
                  (s) => `<li class="step-row">
                    <span class="step-dot ${s.ok ? '' : 'bad'}"></span>
                    <span class="step-name">${esc(s.name)}</span>
                    <span class="step-detail">${esc(s.detail || '')}</span>
                  </li>`
                )
                .join('')}</ul>
              ${shot
                ? `<div class="job-shot"><span class="muted-sm">现场截图</span>
                     <a href="${esc(shot)}" target="_blank" rel="noopener">
                       <img src="${esc(shot)}" alt="执行截图" loading="lazy"/>
                     </a>
                   </div>`
                : ''}
            </td></tr>`
          : ''}`;
    })
    .join('')}</tbody></table>`;
}

// 把后端记录的本地路径(data/uploads/xx)映射成可访问的静态地址；认不出就返回空串，避免渲染破图
function shotUrl(p) {
  if (!p) return '';
  const s = String(p).replace(/\\/g, '/');
  if (/^https?:\/\//i.test(s) || s.charAt(0) === '/') return s;
  const i = s.indexOf('uploads/');
  return i >= 0 ? '/' + s.slice(i) : '';
}

function loadDistJob(jobId, resume, focusDetail = false) {
  if (!jobId) return;
  stopDistPoll();
  S.distJobId = jobId;
  const seq = S.distPollSeq;
  api('/api/jobs/' + jobId, { signal: AbortSignal.timeout(15000) })
    .then((r) => {
      if (S.distJobId !== jobId || S.distPollSeq !== seq) return;
      S.distJob = r.job;
      if (typeof updateDistributionPreviewJob === 'function') updateDistributionPreviewJob(r.job);
      syncShotsFromJob(r.job);
      renderDistJob(r.job);
      if (S.distPreview) renderDistPreview();
      if (resume !== false && (!isJobDone(r.job) || (r.job.items || []).some(i => i.shareLink && ['pending', 'retrying'].includes(i.shareLink.status)))) startDistPoll(jobId);
      markDistHistoryActive();
      if (focusDetail && S.view === 'history') $('#historyDetail').scrollIntoView({ block: 'start' });
    })
    .catch((e) => {
      if (S.distJobId !== jobId || S.distPollSeq !== seq) return;
      toast('任务详情加载失败：' + e.message, 'err');
      if (resume !== false) startDistPoll(jobId);
    });
}

/**
 * /retry 会把目标条目分流成三类：重跑（count）、只读回查（rechecked）、禁止重试（forbidden）。
 * count 只数重跑的那部分，所以 count===0 既可能是"全转成回查了"，也可能是"全被禁止了"，
 * 一律当失败提示就会把已经做完的回查说成没做。
 */
function retryResultToast(r) {
  const res = r || {};
  const count = Number(res.count) || 0;
  const rechecked = Array.isArray(res.rechecked) ? res.rechecked : [];
  const forbidden = Array.isArray(res.forbidden) ? res.forbidden : [];
  if (count > 0) return { text: `已重新发起 ${count} 个账号`, type: 'ok' };
  if (rechecked.length && forbidden.length) {
    return { text: `回查 ${rechecked.length} 个 / 禁止 ${forbidden.length} 个`, type: 'warn' };
  }
  if (rechecked.length) {
    return { text: `${rechecked.length} 个账号已转入只读回查（点过发布但结果未明，不会重发）`, type: 'ok' };
  }
  if (forbidden.length) {
    return { text: '不能自动重试：' + (forbidden[0].reason || ''), type: 'warn' };
  }
  return { text: '没有可重试的账号', type: 'warn' };
}

async function takeoverDistItem(button) {
  const jobId = button.dataset.takeoverJob, accountId = button.dataset.takeover;
  if (!jobId || !accountId || button.disabled) return;
  const previousText = button.textContent;
  let opened = false;
  button.disabled = true; button.textContent = '正在打开…';
  try {
    const result = await api(`/api/jobs/${encodeURIComponent(jobId)}/items/${encodeURIComponent(accountId)}/takeover`, {
      method: 'POST', body: '{}', signal: AbortSignal.timeout(120000),
    });
    opened = true;
    toast(result.detail || '接管窗口已打开，请核对页面后继续操作', result.skipped ? 'warn' : 'ok');
    const updated = await api('/api/jobs/' + encodeURIComponent(jobId));
    if (S.distJobId === jobId) {
      S.distJob = updated.job;
      if (typeof updateDistributionPreviewJob === 'function') updateDistributionPreviewJob(updated.job);
      renderDistJob(updated.job);
    }
  } catch (e) { toast(e.message || '打开接管窗口失败', 'bad'); }
  finally { button.disabled = false; button.textContent = opened ? '打开接管窗口' : previousText; }
}

async function retryDistItem(accountId) {
  if (!S.distJobId) return;
  if (accountId && (S.distJob?.items || []).some(item => item.accountId === accountId && item.syncFromAccountId)) return toast('该账号由源平台同步，请先核对同步结果，避免重复发布。', 'warn');
  try {
    const r = await api('/api/jobs/' + S.distJobId + '/retry', { method: 'POST', body: JSON.stringify(accountId ? { accountId } : {}) });
    const t = retryResultToast(r);
    toast(t.text, t.type);
    // 点过发布但结果不明的条目会走只读回查：任务里的条目状态已经被回查结果改写过，必须重新拉一次
    loadDistJob(S.distJobId, true);
    loadDistHistory();
  } catch (e) {
    toast('重试失败：' + e.message, 'err');
  }
}

/**
 * 人工收口：填好待确认 / 执行失败的条目，引擎已经退出，留在平台窗口里等人接手。
 * 人在那边把视频传完、把发布点完之后，这里给出唯一的回写通道 —— 否则这一行会永远停在「待确认」，
 * 任务历史和「成功 N / 待确认 N」计数也永远对不上。
 */
async function confirmDistItem(accountId) {
  if (!S.distJobId || !accountId) return;
  const job = S.distJob || {};
  const item = (job.items || []).find((i) => i.accountId === accountId) || {};
  const name = item.accountName || accountId;
  // 点过发布但结果不明：本地"这次执行成功"证明不了作品真的公开可见，
  // 前端不能替人下结论 —— 文案先让人去平台后台看一眼，再显式带上 ack 交给后端。
  const platformUnknown = item.platformStatus === 'submit_unknown';
  const ask = platformUnknown
    ? `「${name}」上一次发布的结果没有确认。请先去平台后台确认这条内容是否真的发出去了。\n\n确认已经发出去了才点确定——这会把条目记为成功，但平台状态仍会显示「结果未明」。`
    : `确认「${name}」已经在平台窗口里处理完（视频已上传 / 已点发布）？\n\n确认后这条记为「成功」，不会再次分发或重传视频。`;
  if (!confirm(ask)) return;
  try {
    await api('/api/jobs/' + S.distJobId + '/items/' + encodeURIComponent(accountId) + '/confirm', {
      method: 'POST',
      /* 只在本地确认是"结果未明"时才带这个表态。无条件带 true 会让后端的拦截形同虚设：
       * 前端 S.distJob 一旦过期（本地不是 unknown、后端已经是），就会绕过 409 直接收口，
       * 而且连那段风险文案都不会弹。宁可让后端拒一次、把话说明白。 */
      body: JSON.stringify({ acknowledgeUnknown: platformUnknown }),
    });
    toast(`已把「${name}」收口为成功`, 'ok');
    await loadDistJob(S.distJobId, false);
    loadDistHistory();
  } catch (e) {
    // 平台状态未明时后端会 409 拒绝：那句 error 是写给人看的完整说明，原样弹，别再包一层"确认失败"
    const raw = (e.payload && e.payload.error) || e.message;
    if (e.status === 409) toast(raw, 'warn');
    else toast('确认失败：' + raw, 'err');
  }
}

/* ---- 条目自校验报告 ---- */

/** 报告头部：账号 · 平台 · 目标 · 结论。结论要等接口回来才知道，先占位。 */
function validationHeadHtml(item, accountId) {
  const p = platformOf(item.platform);
  const job = S.distJob || {};
  const goal = item.goal || job.goal || (job.mode ? modeToGoal(job.mode) : '');
  const g = goalStatusOf(goal);
  return `<div class="val-head">
    <b class="val-acc">${esc(item.accountName || accountId)}</b>
    <span class="plat-badge">${platIcon(p, 14)}${esc(item.platformName || p.name)}</span>
    <span class="pill ${g[1]}" title="本次目标">${esc(g[0])}</span>
    <span class="pill pill-gray" id="valVerdict">读取中…</span>
  </div>`;
}

/** 单条检查项：状态 / 名称 / 来源 / 期望 / 实际 / 细节 / 证据（长文本折叠）/ 时间 */
function validationCheckHtml(c) {
  const vs = validationStatusOf(c.status);
  const evidence = String(c.evidence || '').trim();
  const detail = String(c.detail || '').trim();
  const expected = c.expected == null ? '' : String(c.expected);
  const actual = c.actual == null ? '' : String(c.actual);
  return `<div class="val-row">
    <div class="val-row-head">
      <span class="pill ${vs[1]}">${esc(vs[0])}</span>
      <b class="val-check-label">${esc(c.label || c.key || '')}${c.required ? '<i class="val-req">必需</i>' : ''}</b>
      <span class="val-source">${esc(c.source || '')}</span>
      <span class="val-time">${esc(c.at ? fmtDate(c.at, true) : '')}</span>
    </div>
    <div class="val-kv"><span>期望 <b>${esc(expected || '—')}</b></span><span>实际 <b>${esc(actual || '—')}</b></span></div>
    ${detail ? `<div class="val-detail">${esc(detail)}</div>` : ''}
    ${evidence ? `<details class="val-evidence"><summary>证据</summary><pre>${esc(evidence)}</pre></details>` : ''}
  </div>`;
}

function validationReportHtml(r) {
  const report = (r && r.report) || {};
  const checks = Array.isArray(report.checks) ? report.checks : [];
  if (!checks.length) {
    return `<div class="empty"><b>该条目还没有校验记录</b>等这一条跑到自校验，或者点下方「重新自检」回查平台（只读，不会重传或再点发布）</div>`;
  }
  const n = report.counts || {};
  const parts = [`共 ${fmtNum(n.total != null ? n.total : checks.length)} 项`];
  if (n.pass) parts.push(`通过 ${fmtNum(n.pass)}`);
  if (n.fail) parts.push(`未通过 ${fmtNum(n.fail)}`);
  if (n.pending) parts.push(`待校验 ${fmtNum(n.pending)}`);
  if (n.unverified) parts.push(`未验证 ${fmtNum(n.unverified)}`);
  if (n.skip) parts.push(`跳过 ${fmtNum(n.skip)}`);
  return `<div class="val-summary">${esc(parts.join(' · '))}${report.finishedAt ? ` · 完成于 ${esc(fmtDate(report.finishedAt, true))}` : ''}</div>
    ${report.note ? `<p class="val-note">${esc(report.note)}</p>` : ''}
    <div class="val-rows">${checks.map(validationCheckHtml).join('')}</div>`;
}

/** 打开报告（只读接口：不上传、不提交） */
async function openValidationReport(accountId) {
  const jobId = S.distJobId;
  if (!jobId || !accountId) return;
  const seq = ++S.validationSeq;
  const current = () => seq === S.validationSeq;
  S.validationAccountId = accountId;
  const item = ((S.distJob && S.distJob.items) || []).find((i) => i.accountId === accountId) || {};
  const head = validationHeadHtml(item, accountId);
  const body = $('#validationBody');
  const recheckBtn = $('#btnValidationRecheck');
  if (recheckBtn) {
    recheckBtn.disabled = true;
    recheckBtn.dataset.validationAccount = accountId;
    recheckBtn.textContent = '重新自检';
  }
  body.innerHTML = head + '<div class="empty">正在读取校验记录…</div>';
  $('#validationMask').classList.remove('hidden');
  try {
    const r = await api(`/api/jobs/${encodeURIComponent(jobId)}/items/${encodeURIComponent(accountId)}/validation`);
    if (!current()) return;
    body.innerHTML = head + validationReportHtml(r);
    const verdict = $('#valVerdict');
    if (verdict) {
      const vs = validationStatusOf((r.validation && r.validation.status) || (r.report && r.report.status));
      verdict.className = 'pill ' + vs[1];
      verdict.textContent = vs[0];
    }
    if (recheckBtn) recheckBtn.disabled = false;
  } catch (e) {
    if (!current()) return;
    body.innerHTML = head + `<div class="empty"><b>读取校验记录失败</b>${esc(e.message)}</div>`;
  }
}

function closeValidation() {
  // 关闭即作废进行中的请求，迟到的响应不再往隐藏的弹层里写
  S.validationSeq++;
  S.validationAccountId = null;
  $('#validationMask').classList.add('hidden');
}

/**
 * 立即回查 / 重新自检：调 recheck 让服务端只读回查平台事实。
 * 409 的三种拒绝（禁查 / 正在查 / 环境被占）都带 error 文案，原样提示，别自己编一句"失败"。
 */
async function recheckDistItem(accountId, btn) {
  const jobId = S.distJobId;
  if (!jobId || !accountId) return;
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '正在回查平台…'; }
  const tally = { confirmed: ['ok', '已确认'], pending: ['warn', '仍未确认'], blocked: ['err', '未能回查'], done: ['ok', '无需复核'] };
  try {
    const r = await api(`/api/jobs/${encodeURIComponent(jobId)}/items/${encodeURIComponent(accountId)}/recheck`, { method: 'POST', body: '{}' });
    const tone = (tally[r.action] || ['warn'])[0];
    toast(r.message || (tally[r.action] || [''])[1] || '已回查平台', tone, 6500);
    await loadDistJob(jobId, true);
    // 弹层还开着就顺手把报告刷成最新的
    if (!$('#validationMask').classList.contains('hidden') && S.validationAccountId === accountId) openValidationReport(accountId);
  } catch (e) {
    toast(e.message || '回查失败', 'err', 7000);
  } finally {
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = oldText; }
  }
}

/* ---- 任务历史 ---- */
async function loadDistHistory() {
  const box = $('#distHistory');
  try {
    const r = await api('/api/jobs');
    S.distHistory = r.jobs || [];
    if (!S.distHistory.length) {
      box.innerHTML = '<div class="empty"><b>还没有任务</b>开始一次分发后，历史任务会出现在这里</div>';
      return;
    }
    box.innerHTML = S.distHistory
      .map((j) => {
        const js = jobStatusOf(j.status);
        const c = j.counts || {};
        const total = c.total != null ? c.total : (c.success || 0) + (c.failed || 0) + (c.pending || 0) + (c.need_confirm || 0);
        const title = (j.content && j.content.title) || j.title || '未命名任务';
        const vd = j.content && j.content.video;
        const vname = typeof vd === 'string' ? vd : (vd && vd.name) || '';
        const video = vname ? ' · ' + vname : '';
        // 待确认里有一部分正在后台自动核验，分开显示，避免让人以为还得自己点
        const autoN = c.auto_confirm || 0;
        const manualN = Math.max(0, (c.need_confirm || 0) - autoN);
        return `<div class="job-row ${j.id === S.distJobId ? 'active' : ''}" data-job="${esc(j.id)}">
          <span class="pill ${js[1]}">${esc(js[0])}</span>
          <span class="job-row-title" title="${esc(title + video)}">${esc(title)}${esc(video)}</span>
          <span class="job-row-counts">${fmtNum(total)} 个账号 · 成功 ${fmtNum(c.success)}${c.failed ? ` · <i>失败 ${fmtNum(c.failed)}</i>` : ''}${manualN ? ` · 待确认 ${fmtNum(manualN)}` : ''}${autoN ? ` · 核验中 ${fmtNum(autoN)}` : ''}</span>
          <span class="job-row-meta">${esc(j.goal ? goalStatusOf(j.goal)[0] : (DIST_MODES[j.mode] || j.mode || '—'))} · ${fmtDate(j.createdAt, true)}</span>
          <button type="button" class="job-row-del" data-job-del="${esc(j.id)}" title="删除这条任务记录（不影响账号与已发布作品）" aria-label="删除任务：${esc(title)}">✕</button>
        </div>`;
      })
      .join('');
  } catch (e) {
    box.innerHTML = `<div class="empty"><b>历史加载失败</b>${esc(e.message)}</div>`;
  }
}

function markDistHistoryActive() {
  $$('#distHistory .job-row').forEach((r) => r.classList.toggle('active', r.dataset.job === S.distJobId));
}

/** 记录被删掉后，把「当前任务」与「任务详情」两块面板清回初始状态 */
function clearDistJobView(jobId) {
  if (jobId && S.distJobId && S.distJobId !== jobId) return;
  stopDistPoll();
  S.distJobId = null;
  S.distJob = null;
  S.distShots = {};
  if (typeof updateDistributionPreviewJob === 'function') updateDistributionPreviewJob(null);
  renderDistJob(null);
  const sub = $('#distJobSub');
  if (sub) sub.textContent = '尚未开始，选好内容与账号后点「开始分发」';
  const hSub = $('#historyJobSub');
  if (hSub) hSub.textContent = '从上方选择一条任务，查看执行结果与步骤';
  const state = $('#historyRunState');
  if (state) { state.className = 'pill pill-gray'; state.textContent = '未选择任务'; }
  const counts = $('#historyJobCounts');
  if (counts) counts.innerHTML = '';
  const prog = $('#historyProgress');
  if (prog) prog.classList.add('hidden');
  const table = $('#historyJobTable');
  if (table) table.innerHTML = '<div class="empty"><b>请选择一条历史任务</b>在此查看每个账号的状态、分享链接及执行步骤</div>';
}

/**
 * 删除一条分发任务记录。
 * 只摘记录本身：账号、操作日志、平台上已发布的作品都不受影响。
 * 状态仍是「执行中」的多半是进程中断留下的残留，服务端会先拒一次，这里把选择权交回给人再强删 ——
 * 否则那些错误残留的记录永远清不掉。
 */
async function deleteDistJob(jobId, force) {
  if (!jobId) return;
  const j = (S.distHistory || []).find((x) => x.id === jobId) || {};
  const title = (j.content && j.content.title) || j.title || '这条任务';
  const active = ['pending', 'queued', 'running'].includes(j.status);
  if (!force) {
    const extra = active ? '\n\n注意：它的状态还是「执行中」，可能只是上次报错留下的残留记录。' : '';
    if (!confirm(`删除任务记录「${title}」？\n\n只删这条记录，不影响账号、操作日志和平台上已发布的作品。${extra}`)) return;
  }
  try {
    await api('/api/jobs/' + encodeURIComponent(jobId) + (force ? '?force=1' : ''), { method: 'DELETE' });
    if (S.distJobId === jobId) clearDistJobView(jobId);
    markDistHistoryActive();
    toast(force ? '已强制删除残留的任务记录' : '已删除任务记录', 'ok');
    await loadDistHistory();
  } catch (e) {
    if (e.status === 409 && !force) {
      if (confirm(e.message + '\n\n确认没有窗口还在跑，强制删除这条残留记录？')) return deleteDistJob(jobId, true);
      return;
    }
    if (e.status === 404) {
      // 记录已经不在了（别的窗口删过）：按删除成功处理，顺手把界面刷新干净
      if (S.distJobId === jobId) clearDistJobView(jobId);
      toast('这条记录已经不存在了，列表已刷新', 'warn');
      await loadDistHistory();
      return;
    }
    toast('删除失败：' + e.message, 'err');
  }
}

/** 批量清理已结束的任务记录（执行中 / 定时队列中的保留） */
async function clearFinishedDistJobs() {
  if (!confirm('清理所有「已结束」的任务记录？\n\n只删记录，不影响账号、操作日志和平台上已发布的作品；执行中与定时队列里的任务会保留。')) return;
  try {
    const r = await api('/api/jobs?scope=finished', { method: 'DELETE' });
    await loadDistHistory();
    if (S.distJobId && !(S.distHistory || []).some((j) => j.id === S.distJobId)) clearDistJobView(S.distJobId);
    toast(r.removed ? `已清理 ${r.removed} 条任务记录` : '没有可清理的已结束任务', r.removed ? 'ok' : 'warn');
  } catch (e) {
    toast('清理失败：' + e.message, 'err');
  }
}

/**
 * 清理「作废」任务（一条发布成功都没有的任务）及其独占素材。
 * 服务端默认 dryRun:true —— 必须先拿计划给人看数量与释放空间，再显式传 dryRun:false 才真删；
 * 有任务还在跑时服务端直接 409 BUSY，这里只提示、不重试（重试也是白等）。
 */
async function purgeVoidJobs(btn) {
  if (!btn || btn.disabled) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在统计…';
  try {
    const plan = await api('/api/jobs/purge', { method: 'POST', body: JSON.stringify({ scope: 'void', dryRun: true }) });
    if (!plan.jobs) {
      toast('没有可清理的作废任务', 'warn');
      return;
    }
    const sample = (plan.sample || []).slice(0, 5).join('、');
    const extra = sample ? `\n\n例如：${sample}${(plan.sample || []).length > 5 ? ' 等' : ''}` : '';
    if (!confirm(`将删除 ${plan.jobs} 个作废任务（无任何发布成功条目）及其独占素材，释放 ${plan.freedHuman}。执行中的任务会保留。${extra}`)) return;
    btn.textContent = '正在清理…';
    const r = await api('/api/jobs/purge', { method: 'POST', body: JSON.stringify({ scope: 'void', dryRun: false }) });
    // 正在看详情的任务可能刚被删掉：先把详情区清回初始态，再刷新列表
    if (S.distJobId && (r.jobIds || []).includes(S.distJobId)) clearDistJobView(S.distJobId);
    await loadDistHistory();
    toast(`已清理 ${r.jobs} 个作废任务、${r.files} 个独占素材文件，释放 ${r.freedHuman}`, 'ok');
    const first = (r.errors || [])[0];
    if (first) {
      // errors 里既有 {path,error} 也有字符串：只挑一句给人看，明细留给服务端日志
      const detail = typeof first === 'string' ? first : (first.error || first.path || '');
      toast(`${r.errors.length} 项跳过或失败${detail ? '：' + String(detail).slice(0, 80) : ''}`, 'warn');
    }
  } catch (e) {
    if (e.status === 409) toast('有任务正在执行，结束后再清理', 'warn', 6000);
    else toast('清理失败：' + e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function loadDistributeView(opts = {}) {
  // 专有平台开关必须和账号列表一起回来：否则列表会先按旧状态渲染一遍再收敛，
  // 用户会看到星车场"忽隐忽现"。两个请求互不依赖，并发即可。
  await Promise.all([
    loadProprietaryConfig(),
    api('/api/accounts')
      .then((r) => { S.accounts = (r.accounts || []).map(normalizeAccountIdentity); })
      .catch(() => {}),
  ]);
  renderDistAccounts();
  /* 刷新走的是同一个入口，但它的意思是"把任务停下来"而不是"换内容类型"：
   * opts.keepPreview 透传下去，别把用户点开的分发预览顺手作废掉。 */
  applyDistType(S.distType, { keepPreview: !!opts.keepPreview });
  renderCoverPanel(); // 两个封面槽 + 平台分发清单的初始态
  loadSchedulerBadge();
  if (S.distJobId) loadDistJob(S.distJobId, true);
}

let distImageFiles = [];
let distImagePreviewUrls = [];
let distArticleEditor = null;
let distArticleImportBusy = false;
let distArticleModeDraft = null;
let distArticleCovers = {};
let distArticleCoverPending = null;
let distArticleCoverSeq = 0;
// 正文配图快照：{index, file, name, width, height, mimeType, sizeMB}，供封面面板和选题图弹窗共用
let distArticleImageFiles = [];
let distArticleImageRows = [];
// 每张配图的探测结果按 File 缓存，避免每次重画面板都重新解码一遍
const distArticleImageMeta = new WeakMap();
// 选题图弹窗里的缩略图 objectURL，关窗必须全部撤销
let distArticlePickerUrls = [];

function articleCoverChanged() {
  renderArticleCoverPanel();
  syncDistGuard();
  scheduleAutoPreview();
}

function renderArticleCoverPanel() {
  const panel = $('#distArticleCoverPanel');
  if (!panel) return;
  panel.classList.toggle('hidden', S.distType !== 'article');
  if (S.distType !== 'article' || !window.ArticleCover) return;
  syncArticleImageRows();
  ArticleCover.render(panel, {
    platforms: mediaPlatformRows(), covers: distArticleCovers,
    articleImages: distArticleImageRows,
    onChoose: chooseArticleCover,
    onCrop: cropArticleCover,
    onClear: (platform, slot) => {
      ++distArticleCoverSeq;
      if (distArticleCovers[platform]) delete distArticleCovers[platform][slot];
      articleCoverChanged();
    },
    onPickArticle: openArticleImagePicker,
  });
}

function chooseArticleCover(platform, slot, crop = false) {
  const input = $('#distArticleCoverFile');
  if (!input || !['main', 'portrait'].includes(slot)) return;
  distArticleCoverPending = { platform, slot, crop, seq: ++distArticleCoverSeq };
  input.value = '';
  input.onchange = async () => {
    const pending = distArticleCoverPending, file = input.files[0];
    distArticleCoverPending = null;
    if (!file || !pending) return;
    try {
      const prepared = await shrinkOversizeImage(file);
      if (pending.seq !== distArticleCoverSeq) return;
      if (prepared.reason) throw new Error(prepared.reason);
      const meta = await probeImageFile(prepared.file);
      if (!meta?.width || !meta?.height) throw new Error('无法读取封面图片，请选择 JPG、PNG 或 WebP 图片');
      if (pending.seq !== distArticleCoverSeq) return;
      (distArticleCovers[pending.platform] ||= {})[pending.slot] = { file: prepared.file, meta };
      articleCoverChanged();
      if (pending.crop) await cropArticleCover(pending.platform, pending.slot);
    } catch (error) { toast('封面未更新：' + error.message, 'err'); }
  };
  openFilePicker(input, { label: '文章封面图片' });
}

async function cropArticleCover(platform, slot) {
  const rule = window.ArticleCover?.getRule(platform)?.slots?.find(row => row.id === slot);
  const source = distArticleCovers[platform]?.[slot]?.file || $('#distImages').files[0];
  if (!source) return chooseArticleCover(platform, slot, true);
  if (!window.CoverStudio) return toast('裁剪器未加载，请刷新页面', 'err');
  // Unknown platform rules still permit a manual crop, with no platform ratio
  // claimed. Start at the source ratio when a matching preset is available.
  const sourceMeta = distArticleCovers[platform]?.[slot]?.meta || await probeImageFile(source);
  const sourceRatio = CoverStudio.RATIOS.find(row => sourceMeta?.width > 0 && Math.abs(sourceMeta.width / sourceMeta.height - row.w / row.h) < 0.02)?.id;
  const ratio = rule?.ratio || sourceRatio || '1:1';
  const seq = ++distArticleCoverSeq;
  const file = await CoverStudio.open({ file: source, ratio, title: rule?.ratio
    ? `${platformOf(platform).name} · ${rule.label || '文章封面'}（${rule.ratio}）`
    : `${platformOf(platform).name} · 手动裁剪（请按发布页选择比例）` });
  if (!file || seq !== distArticleCoverSeq) return;
  const meta = await probeImageFile(file);
  if (seq !== distArticleCoverSeq || !meta?.width) return;
  // 保留来源标注：裁剪出来的仍是"从正文第 N 张来的"封面，卡片上要如实显示。
  // 槽位本来是空的、直接拿正文配图裁的情况也要标上，否则可追溯性会断在这里。
  let keptSource = distArticleCovers[platform]?.[slot]?.source;
  if (!keptSource && source) {
    const bodyIndex = articleImageFiles().indexOf(source);
    // key 一起带上：覆盖判定按文件身份，缺了 key 会让"同一张图"永远判不成同一个
    if (bodyIndex >= 0) keptSource = { kind: 'article', index: bodyIndex, name: source.name, key: articleImageKey(source) };
  }
  // cropped：这张已经单独裁过。全局重新套用同一张正文图时必须算「会被覆盖」，
  // 否则用户的裁剪结果会被静默换回原图（同一张图不裁的话重套得到的是同一个结果，才不用确认）。
  (distArticleCovers[platform] ||= {})[slot] = { file, meta, cropped: true, ...(keptSource ? { source: keptSource } : {}) };
  articleCoverChanged();
  toast('已保存该平台的封面裁剪', 'ok');
}

/* ---- 从正文配图选题图 ---- */

/** 带缓存的配图探测：同一批 File 反复画面板时不再重新解码 */
async function probeArticleImage(file) {
  const cached = distArticleImageMeta.get(file);
  if (cached) return cached;
  const meta = await probeImageFile(file);
  if (meta) distArticleImageMeta.set(file, meta);
  return meta;
}

function articleImageFiles() { return Array.from($('#distImages')?.files || []); }

function sameArticleImageFiles(a, b) {
  return a.length === b.length && a.every((file, index) => file === b[index]);
}

/** 把 #distImages 的 File 列表探成 rankSlots 能吃的行；顺序与正文 imageIndex 一致 */
async function articleImageRows(files) {
  const list = files || articleImageFiles();
  return Promise.all(list.map(async (file, index) => {
    const meta = await probeArticleImage(file);
    return {
      index, file, name: file.name,
      width: Number(meta?.width) || 0, height: Number(meta?.height) || 0,
      // 精确字节一起带上：判定体积上限时不能用四舍五入后的 MB，否则会和 assess 说反
      sizeBytes: file.size,
      mimeType: String(file.type || '').toLowerCase(), sizeMB: fileSizeMB(file),
    };
  }));
}

/** 面板用的配图快照：先放占位行让张数立刻正确，探测完再换成带尺寸的行 */
function syncArticleImageRows() {
  const files = articleImageFiles();
  if (sameArticleImageFiles(files, distArticleImageFiles)) return;
  distArticleImageFiles = files;
  distArticleImageRows = files.map((file, index) => ({
    index, file, name: file.name, width: 0, height: 0, sizeBytes: file.size,
    mimeType: String(file.type || '').toLowerCase(), sizeMB: fileSizeMB(file),
  }));
  if (!files.length) return;
  articleImageRows(files).then((rows) => {
    if (!sameArticleImageFiles(files, distArticleImageFiles)) return; // 期间换了配图，这次结果作废
    distArticleImageRows = rows;
    renderArticleCoverPanel();
  });
}

/** 所有已选平台的槽位摊平（带平台信息），交给 rankSlots 一次算完 */
function articleCoverSlots() {
  const slots = [];
  for (const row of mediaPlatformRows()) {
    const rule = window.ArticleCover.getRule(row.id);
    // verified 要一起带上：推荐只能建立在已核实且真有约束的槽位上（未知规则平台没有约束）
    for (const slot of rule.slots) {
      slots.push({ ...slot, platform: row.id, platformName: row.name, verified: rule.verified });
    }
  }
  return slots;
}

/**
 * 套用时真正生效的压缩上限（字节）：所有目标槽位 maxMB 的最小值，再和浏览器压缩上限取小。
 * 压缩只按一个上限跑、不看槽位，弹窗的判定和实际产物必须是同一个数，否则 18MB 图会被
 * 说成"推荐"、却在点选时被静默重编码。maxExclusive 的槽位要求严格小于，再减 1 字节，
 * 不然产物恰好等于上限仍会被 assess 判成 oversize。
 */
function articleCoverShrinkCap(slots) {
  let capBytes = COVER_MAX_BYTES;
  for (const slot of Array.isArray(slots) ? slots : []) {
    const maxMB = Number(slot && slot.maxMB);
    if (!(maxMB > 0)) continue;
    capBytes = Math.min(capBytes, Math.round(maxMB * 1024 * 1024) - (slot.maxExclusive ? 1 : 0));
  }
  return capBytes;
}

/** 正文配图的文件身份：删掉前面的图后下标会整体平移，只有身份不变，覆盖判定只能用它 */
function articleImageKey(file) {
  return file ? [file.name || '', file.size || 0, file.lastModified || 0].join('|') : '';
}

/** 快捷裁剪的目标槽位：优先第一个真的带比例的平台（知乎这类自由比例平台没有可裁的目标） */
function articleCoverCropTarget(slots) {
  const list = slots || articleCoverSlots();
  return list.find((slot) => slot.ratio) || list[0] || null;
}

function revokeArticlePickerUrls() {
  distArticlePickerUrls.forEach((url) => { try { URL.revokeObjectURL(url); } catch (e) {} });
  distArticlePickerUrls = [];
}

function articleImageHint(entry) {
  const direct = entry.readyCount - (entry.unverifiedCount || 0);
  const parts = [];
  if (direct) parts.push(direct + ' 个槽位可直接用');
  // 未知规则平台没有可核实的比例：照实说"待确认"，不并进"可直接用"
  if (entry.unverifiedCount) parts.push(entry.unverifiedCount + ' 个平台比例待确认');
  if (entry.shrinkCount) parts.push(entry.shrinkCount + ' 个选后尝试自动压缩体积');
  if (entry.cropCount) parts.push(entry.cropCount + ' 个需轻裁');
  if (entry.heavyCropCount) parts.push(entry.heavyCropCount + ' 个裁剪幅度偏大');
  if (entry.failedCount) parts.push(entry.failedCount + ' 个尺寸或格式不符');
  return parts.join(' · ') || '没有可用槽位';
}

/** 悬停提示：逐槽说明这张图对每个平台是什么结论，避免网格里只给一个笼统标签 */
function articleImageSlotTitle(entry) {
  const text = { ready: '可直接用', unverified: '比例待平台确认', crop: '需裁剪', undersize: '尺寸偏小',
    oversize: '文件过大', unsupported: '格式不符', unreadable: '尺寸读不到', shrink: '体积超限，选后自动压缩' };
  return entry.slots.map((row) => {
    const detail = row.state === 'crop' && row.crop ? '需裁剪' + row.crop.axis + '约' + row.crop.percent + '%' : (text[row.state] || row.state);
    return (row.platform ? row.platform + ' ' : '') + (row.label || row.id) + '：' + detail;
  }).join('\n');
}

function closeArticleImagePicker() {
  const dialog = $('#distArticleImagePicker'), grid = $('#distArticleImagePickerGrid');
  if (dialog?.open) dialog.close();
  // 只撤销 URL 不够：DOM 里的 <img src="blob:…"> 仍然持有已解码的图（最多 20 张），要连内容一起清掉
  if (grid) grid.innerHTML = '';
  revokeArticlePickerUrls();
}

async function openArticleImagePicker() {
  const dialog = $('#distArticleImagePicker'), grid = $('#distArticleImagePickerGrid');
  if (!dialog || !grid || !window.ArticleCover) return toast('选题图功能未加载，请刷新页面', 'err');
  const slots = articleCoverSlots();
  if (!slots.length) return toast('先勾选至少一个目标账号，再选题图', 'warn');
  const rows = await articleImageRows();
  if (!rows.length) return toast('正文还没有配图，先在下方添加配图或导入 Word', 'warn');
  // willShrink：套用前会跑 shrinkOversizeImage，判定必须知道这件事，
  // 否则 >10MB 的图弹窗说"文件过大不可用"、套用后卡片说"已准备"，两边说反话。
  // shrinkCapMB：压缩产物的真实上限（与套用时传给 shrinkOversizeImage 的 capBytes 同源），
  // 18MB 的图对 20MB 的头条槽位不超限，但产物上限是 10MB，它照样会被重编码，标签必须说这件事。
  const shrinkCapBytes = articleCoverShrinkCap(slots);
  const ranking = ArticleCover.rankSlots(slots, rows,
    { willShrink: true, shrinkCapMB: shrinkCapBytes / (1024 * 1024) });
  const byIndex = new Map(ranking.images.map((entry) => [entry.index, entry]));
  // 快捷裁剪只对一个目标槽位生效（见 articleCoverCropTarget），其它槽位按原图套用后各自显示裁剪提示
  const primary = articleCoverCropTarget(slots);
  // 按钮上必须写明按哪个平台的比例裁：primary 往往不是用户正在看的那个平台，只写比例等于让用户猜
  const primaryName = primary && (primary.platformName || platformOf(primary.platform).name || primary.platform);
  const cropLabel = primary && primary.ratio ? '选它并按 ' + primaryName + ' ' + primary.ratio + ' 裁剪' : '选它并裁剪';
  // 文案必须和真实行为一致：无比例平台点了确实会打开手动裁剪器（不是"按原图套用"）
  const cropTitle = primary && primary.ratio
    ? '只对 ' + primaryName + ' 按 ' + primary.ratio + ' 裁剪，其余平台需在各自卡片上单独裁剪'
    : '目标槽位没有固定比例，选后会打开手动裁剪器；取消则保留原图套用';
  revokeArticlePickerUrls();
  grid.innerHTML = rows.map((row) => {
    const entry = byIndex.get(row.index);
    if (!entry) return '';
    const url = URL.createObjectURL(row.file);
    distArticlePickerUrls.push(url);
    const position = row.index + 1;
    const label = ArticleCover.imageLabel(entry);
    return '<figure class="article-image-pick' + (entry.best ? ' best' : '') + (row.width ? '' : ' unreadable') + '"' +
      ' data-article-image-index="' + row.index + '" title="' + esc(articleImageSlotTitle(entry)) + '">' +
      '<img src="' + esc(url) + '" alt="正文第 ' + position + ' 张配图：' + esc(row.name) + '">' +
      '<figcaption class="article-image-pick-meta"><span class="article-image-pick-no">第 ' + position + ' 张</span>' +
      '<span class="article-image-pick-size">' + (row.width ? row.width + '×' + row.height : '尺寸读不到') + '</span>' +
      '<span class="article-image-pick-tag' + (entry.best ? ' best' : '') + '" data-article-image-tag>' + esc(label) + '</span></figcaption>' +
      '<p class="muted-sm article-image-pick-hint">' + esc(articleImageHint(entry)) + '</p>' +
      '<div class="article-image-pick-actions">' +
      '<button type="button" class="btn btn-sm btn-soft" data-pick-article-image="' + row.index + '">选它</button>' +
      '<button type="button" class="btn btn-sm btn-ghost" title="' + esc(cropTitle) + '" data-pick-article-image-crop="' + row.index + '">' +
      esc(cropLabel) + '</button></div></figure>';
  }).join('');
  const hint = $('#distArticleImagePickerHint');
  if (hint) hint.textContent = '共 ' + rows.length + ' 张正文配图。选一张会套用到 ' + new Set(slots.map((slot) => slot.platform)).size +
    ' 个平台的 ' + slots.length + ' 个封面槽位；每个槽位仍按各自平台的规则单独校验，不合适时发布前会被拦住。' +
    // 没有推荐时必须说明原因，别让用户以为第一张就是"推荐"。
    // 「一张都不合格」和「多张并列」是两个不同原因，不能都用同一句话打发
    (!ranking.best ? (ranking.constrainedSlotCount
      ? (ranking.topScore > 0
        ? '多张配图在已核实的槽位上得分相同，无法给出推荐，请按原图自行判断。'
        : '当前没有一张配图满足已核实的硬性要求，请按原图自行判断。')
      : '各平台比例待确认，无法给出推荐，请按原图自行判断。') : '');
  if (!dialog.open) dialog.showModal();
  // 默认聚焦推荐图，没有推荐时聚焦"最接近"的那张：只高亮，不替用户写槽位
  const focusTarget = (ranking.best || ranking.nearest) && grid.querySelector(
    '[data-article-image-index="' + (ranking.best || ranking.nearest).index + '"] [data-pick-article-image]');
  if (focusTarget) focusTarget.focus();
}

/**
 * 全局套用会盖掉哪些"已经准备好的槽位"：distArticleCovers 里已有 file、
 * 且不是「同一张正文图且没再单独裁过」的槽位——那种情况重跑一次得到的是同一个结果，不算覆盖。
 * "同一张图"按文件身份（name+size+lastModified）判，不按正文下标：删掉正文前面的图后
 * 下标会整体平移，[A,B] 删掉 A 后 B 变成第 0 张，按下标判会把「换成另一张图」当成同一个结果。
 * 裁过的必须算：裁剪后的槽位仍带着同一张图的 source，但 file 已经是裁剪产物，重套会把它换回原图。
 */
function articleCoverOverwriteList(image) {
  const list = [], key = articleImageKey(image && image.file);
  for (const row of mediaPlatformRows()) {
    const selected = distArticleCovers[row.id] || {};
    for (const rule of window.ArticleCover.getRule(row.id).slots) {
      const cover = selected[rule.id];
      if (!cover || !cover.file) continue;
      const from = cover.source;
      if (from && from.kind === 'article' && from.key === key && !cover.cropped) continue;
      list.push({ platform: row.id, platformName: row.name || platformOf(row.id).name,
        slot: rule.id, label: rule.label || rule.id });
    }
  }
  return list;
}

/** 把某张正文配图套用到所有已选平台的每个封面槽位（槽位各自 assess，不做任何"自动修正"） */
async function applyArticleImageToCovers(image, { crop = false, platform = '', slot = 'main' } = {}) {
  if (!mediaPlatformRows().length) return toast('先勾选至少一个目标账号，再选题图', 'warn');
  // 覆盖已裁好的封面必须先确认：全局套用会盖掉各平台独立裁剪的结果，且不可恢复。
  // 没有可覆盖的槽位时不弹确认，别把常规操作变成两步。
  const overwritten = articleCoverOverwriteList(image);
  if (overwritten.length) {
    const detail = overwritten.map((row) => '· ' + row.platformName + ' · ' + row.label + '（' + row.slot + '）').join('\n');
    const go = confirm(`这次套用会覆盖 ${overwritten.length} 个已经准备好的封面槽位：\n\n${detail}\n\n` +
      '覆盖后原来的裁剪结果无法恢复。继续套用？');
    if (!go) return toast('已取消套用，原有封面保持不变', 'warn');
  }
  const seq = ++distArticleCoverSeq;
  try {
    // 压缩上限必须和弹窗判定用的是同一个数：按当前目标槽位的 maxMB 取小，再受 10MB 全局上限约束
    const prepared = await shrinkOversizeImage(image.file, articleCoverShrinkCap(articleCoverSlots()));
    if (prepared.reason) throw new Error(prepared.reason);
    const meta = await probeImageFile(prepared.file);
    if (!meta?.width || !meta?.height) throw new Error('无法读取这张配图，请换一张 JPG、PNG 或 WebP 图片');
    if (seq !== distArticleCoverSeq) return; // 期间用户换了封面或清空了素材，这次写入作废
    // 压缩/探测要几秒，期间账号勾选可能变了：这里重新取一次平台，别往已取消的平台里写封面
    const rows = mediaPlatformRows();
    if (!rows.length) return;
    // key 是覆盖判定用的文件身份；index 只用来显示「来自正文第 N 张」
    const source = { kind: 'article', index: image.index, name: image.name, key: articleImageKey(image.file) };
    let count = 0;
    for (const row of rows) {
      for (const rule of window.ArticleCover.getRule(row.id).slots) {
        (distArticleCovers[row.id] ||= {})[rule.id] = { file: prepared.file, meta, source };
        count += 1;
      }
    }
    articleCoverChanged();
    // 重编码过的图不再是原文件：prepared.note 没有内容（JPEG 分支）时也必须说出来，不能静默降质
    const recodeNote = prepared.shrunk && !prepared.note
      ? '；已重编码为 ' + (/^image\/png$/i.test(prepared.file.type || '') ? 'PNG' : 'JPEG') +
        '（原 ' + (prepared.fromBytes / 1048576).toFixed(1) + 'MB）'
      : '';
    toast(`已把正文第 ${image.index + 1} 张套用到 ${count} 个封面槽位` +
      (overwritten.length ? `，覆盖了 ${overwritten.length} 个已准备槽位` : '') +
      (crop ? '，接着裁剪当前平台的封面' : '，其余槽位可在卡片上单独裁剪') +
      (prepared.note ? '；' + prepared.note : recodeNote), 'ok');
    if (crop && platform) await cropArticleCover(platform, slot);
  } catch (error) { toast('封面未更新：' + error.message, 'err'); }
}

function setupArticleImagePicker() {
  const dialog = $('#distArticleImagePicker'), grid = $('#distArticleImagePickerGrid');
  if (!dialog || !grid) return;
  $('#distArticleImagePickerClose')?.addEventListener('click', closeArticleImagePicker);
  // ESC / 点击遮罩关闭时同样要撤销缩略图 URL，否则会一直占着内存
  dialog.addEventListener('close', revokeArticlePickerUrls);
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeArticleImagePicker();
  });
  grid.addEventListener('click', async (event) => {
    const plain = event.target.closest('[data-pick-article-image]');
    const withCrop = event.target.closest('[data-pick-article-image-crop]');
    const button = plain || withCrop;
    if (!button) return;
    const index = Number(button.dataset.pickArticleImage || button.dataset.pickArticleImageCrop);
    const primary = articleCoverCropTarget();
    const rows = await articleImageRows();
    const image = rows[index];
    if (!image) return;
    // 先关窗（撤销缩略图 URL），再写槽位；写入的是 File 本身，不依赖 objectURL
    closeArticleImagePicker();
    await applyArticleImageToCovers(image, {
      crop: !!withCrop, platform: primary?.platform || '', slot: primary?.id || 'main',
    });
  });
}
function ensureDistArticleEditor() {
  if (!distArticleEditor && window.ArticleImport) distArticleEditor = ArticleImport.createEditor({
    textarea: $('#distDesc'), preview: $('#distArticlePreview'), toolbar: $('#distArticleFormatTools'),
    getFiles: () => Array.from($('#distImages').files || []),
    setFiles: files => setInputFiles('#distImages', files),
    enabled: () => S.distType === 'article',
    onChange: () => {
      syncDistGuard();
      try { $('#distArticleWordCount').textContent = distArticleEditor.snapshot().text.length + ' / 20000 字'; } catch (_) {}
    },
  });
  return distArticleEditor;
}
function captureDistArticleSelection() {
  if (S.distType === 'article') return ensureDistArticleEditor()?.captureSelection();
  const field = $('#distDesc');
  return { value: field.value, start: field.selectionStart, end: field.selectionEnd };
}
function articleImportNotice(message, error = false) {
  const element = $('#distArticleImportStatus');
  if (element) { element.textContent = message; element.classList.toggle('error', error); }
}
async function insertArticleImport(result, selection) {
  if (!result.text.trim() && !result.images.length) throw new Error('没有识别到可粘贴的文字或图片，原正文已保留。');
  if (S.distType === 'imageText') {
    const field = $('#distDesc');
    const current = Array.from($('#distImages').files || []);
    if (current.length + result.images.length > 20) throw new Error('导入后会超过20张图片，请先移除部分图片；原正文已保留。');
    const same = !selection || selection.value === field.value;
    if (result.text) field.setRangeText(result.text, same ? selection?.start ?? field.selectionStart : field.value.length,
      same ? selection?.end ?? field.selectionEnd : field.value.length, 'end');
    if (result.images.length) setInputFiles('#distImages', current.concat(result.images));
    field.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    applyDistType('article');
    ensureDistArticleEditor().insert(result, selection);
  }
  articleImportNotice(`已识别 ${result.text.length} 字、${result.images.length} 张图片。${(result.messages || []).join(' ')}`);
  syncDistGuard(); scheduleAutoPreview();
}
async function importArticleWord(file) {
  if (!file || distArticleImportBusy) return;
  distArticleImportBusy = true; syncDistGuard();
  articleImportNotice('正在识别 Word 正文与图片…');
  const selection = captureDistArticleSelection();
  try {
    const result = await ArticleImport.importWord(file);
    applyDistType('article');
    if (!$('#distTitle').value.trim()) $('#distTitle').value = file.name.replace(/\.docx?$/i, '');
    await insertArticleImport(result, selection);
  } catch (error) { articleImportNotice(error.message, true); }
  finally { distArticleImportBusy = false; syncDistGuard(); scheduleAutoPreview(); }
}
function refreshDistImagesPreview() {
  distImagePreviewUrls.forEach(url => URL.revokeObjectURL(url));
  distImagePreviewUrls = [];
  const list = $('#distImagesPreview');
  if (!list) return;
  const files = Array.from($('#distImages').files || []);
  list.hidden = !files.length;
  list.innerHTML = files.map((file, index) => {
    const url = URL.createObjectURL(file);
    distImagePreviewUrls.push(url);
    return `<li><img src="${esc(url)}" alt="${S.distType === 'article' ? '文章配图' : '图片'} ${index + 1}：${esc(file.name)}"><span title="${esc(file.name)}">${index + 1}. ${esc(file.name)}</span><button type="button" class="btn btn-sm btn-ghost" data-remove-dist-image="${index}" aria-label="移除图片 ${index + 1}：${esc(file.name)}">移除</button></li>`;
  }).join('');
}

/** 切换内容类型：视频 / 图文 / 文章 */
function applyDistType(type, opts = {}) {
  const next = ['video', 'imageText', 'article'].includes(type) ? type : 'video';
  const wasArticle = S.distType === 'article';
  if (S.distType === 'article' && next !== 'article' && distArticleEditor) {
    try { distArticleModeDraft = distArticleEditor.snapshot(); $('#distDesc').value = distArticleModeDraft.text; }
    catch (error) { toast(error.message, 'err'); return; }
  }
  S.distType = ['video', 'imageText', 'article'].includes(type) ? type : 'video';
  if (next !== 'article') distArticleEditor?.clear();
  const isImg = S.distType === 'imageText';
  const isArt = S.distType === 'article';
  const vb = $('#distVideoBox');
  const ib = $('#distImageBox');
  const cb = $('#distCoverPanel');
  if (vb) vb.classList.toggle('hidden', isImg || isArt);
  if (ib) ib.classList.toggle('hidden', !isImg && !isArt);
  if (cb) cb.classList.toggle('hidden', isImg || isArt);
  renderArticleCoverPanel();
  $('#distArticleTools')?.classList.toggle('hidden', !isImg && !isArt);
  $('#distArticlePreviewWrap')?.classList.toggle('hidden', !isArt);
  $('#distDesc')?.classList.toggle('hidden', isArt);
  $('#distDescLabel')?.setAttribute('for', isArt ? 'distArticlePreview' : 'distDesc');
  if (isArt && !wasArticle) {
    const files = Array.from($('#distImages').files || []);
    const cached = distArticleModeDraft;
    const same = cached && cached.text === $('#distDesc').value && cached.images.length === files.length && cached.images.every((file, i) => file === files[i]);
    ensureDistArticleEditor()?.reset({ text: $('#distDesc').value, blocks: same ? cached.blocks : undefined, files });
  }
  if (isImg || isArt) pauseDistVideoPreview();
  $$('#distTypes .mode-card').forEach((el) => {
    const input = el.querySelector('input');
    const on = !!input && input.value === S.distType;
    el.classList.toggle('active', on);
    if (input) input.checked = on;
  });

  // 正文区的语义随类型变化
  const label = $('#distDescLabel');
  const hint = $('#distDescHint');
  const desc = $('#distDesc');
  if (label) label.textContent = isArt ? '文章正文' : '文案';
  const imageLabel = $('#distImagesLabel');
  if (imageLabel) imageLabel.textContent = isArt ? '文章配图（可在正文中调整位置）' : '图片（至少 1 张，最多 20 张）';
  const imageHint = $('#distImagesHint');
  if (imageHint) imageHint.textContent = isArt ? '配图可不选，最多 20 张；再次选择可追加，点击下方「移除」可删除单张。' : '按当前顺序上传，点击下方「移除」可删除单张。';
  if (hint) {
    hint.textContent = isArt
      ? '在上方直接编辑图文，选中文字后设置加粗、下划线等格式；支持 Ctrl+V 和 Word 导入，配图保留在对应段落间。删除图片请点击配图的「移除」。'
      : '';
  }
  if (desc) {
    desc.rows = isArt ? 12 : 4;
  }

  const st = $('#distFileState');
  if (st) {
    if (isArt) st.textContent = `文章 · ${($('#distImages').files || []).length ? '配图 ' + $('#distImages').files.length + ' 张' : '无配图'}`;
    else if (isImg) {
      const n = ($('#distImages').files || []).length;
      st.textContent = n ? `已选 ${n} 张图片` : '未选择图片';
    } else {
      const f = $('#distVideo').files[0];
      st.textContent = f ? '已选视频 ' + f.name : '未选择视频';
    }
  }
  // 换内容类型后，已选账号里不能发这种内容的平台立刻退出（例：图文去掉视频号），
  // 目标账号列表本身也要按新类型重画：不能发的平台隐藏，切回去才会重新出现。
  const removed = pruneDistAccountsForType();
  if (removed.length && !opts.silent) reportPrunedDistAccounts(removed);
  if (S.accounts.length) renderDistAccounts();
  renderArticleCoverPanel();
  // 类型变了，上一份预览（可能还带着刚被取消的平台）不再成立，直接作废。
  // 例外：只刷新、类型没变时留着它（keepPreview）—— 刷新是"把任务停下来"，不该顺手
  // 把用户点开的分发预览关掉，那看起来像把填好的内容弄丢了。
  if (S.distPreview && !opts.keepPreview) {
    S.distPreview = null;
    renderDistPreview();
  } else if (S.distPreview && opts.keepPreview) {
    renderDistPreview();
  }
  syncDistGuard();
  const editor = ensureDistArticleEditor();
  if (isArt) editor?.syncFiles(Array.from($('#distImages').files || []));
  editor?.render();
  // 类型切换会改变"是否需要媒体校验"：视频→重跑校验，图文/文章→清空报告
  refreshMediaCheck();
}

/* 手机发布取用「一键分发」操作台当前内容：只读快照，不改表单、不提交、不建任务。
 * 手机发布页通过这个出口读同一份 DOM/内存状态，避免两边各存一份草稿。 */
window.DistWorkbench = {
  snapshot() {
    try {
      let article = null;
      if (S.distType === 'article') {
        try {
          article = typeof distArticleEditor !== 'undefined' && distArticleEditor ? distArticleEditor.snapshot() : null;
        } catch (_) { article = null; }
      }
      const video = ($('#distVideo') && $('#distVideo').files && $('#distVideo').files[0]) || null;
      const imageList = article && Array.isArray(article.images) ? article.images : Array.from(($('#distImages') && $('#distImages').files) || []);
      const images = imageList.slice(0, 20);
      const covers = {};
      COVER_SLOTS.forEach((slot) => {
        const file = coverInput(slot) && coverInput(slot).files ? coverInput(slot).files[0] : null;
        if (file) covers[slot] = file;
      });
      return {
        type: S.distType,
        title: String(($('#distTitle') && $('#distTitle').value) || '').trim(),
        desc: String((article ? article.text : ($('#distDesc') && $('#distDesc').value)) || ''),
        topics: String(($('#distTopics') && $('#distTopics').value) || '').trim(),
        overrides: JSON.parse(JSON.stringify(S.distOverrides || {})),
        video,
        images,
        covers,
        mediaCount: (video ? 1 : 0) + images.length,
      };
    } catch (error) {
      return null;
    }
  },
};

/* ---- 拖拽上传 ---- */
function setInputFiles(sel, files) {
  const el = $(sel);
  if (!el) return;
  const dt = new DataTransfer();
  files.forEach((f) => dt.items.add(f));
  el.files = dt.files;
  if (sel === '#distImages') distImageFiles = files.slice();
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/* ---- 打开文件选择器：全站唯一入口 -----------------------------------------
   为什么不能到处直接 input.click()：Chromium 遇到下面几种情况会**静默**放弃这次
   请求——不弹窗、不报错、控制台也没声音，表现就是「点了没反应，文件管理器不出来」：
     1) 同一个页面上的选择框还挂着没关（连点两下、或上一次请求还没结束）；
     2) 调用栈里已经没有用户激活了（在 await 之后才 click）；
     3) 点的是已经被重建/摘掉的旧节点（列表重绘、面板重渲之后）；
     4) 页面不在前台，原生对话框被系统创建到浏览器窗口后面，用户以为"没弹"；
     5) 浏览器策略直接拒绝（某些内嵌 webview / 无激活场景）。
   所以统一走这里：重入保护（change/cancel 才释放）+ 节点与禁用态检查 +
   先把窗口提到前台 + 优先 showPicker()（失败会同步抛错，能提示用户而不是干等）+
   失败回落到 click()。任何新增的「选择文件」都必须调它，不要再写裸 click()。 */
const PICKER_REENTRY_MS = 1500; // 同一页面里连续两次请求的静默窗口
let pickerBusyAt = 0; // 上一次真正发起请求的时间戳（0 = 空闲）
const pickerReleases = new WeakMap(); // input → 释放函数，用于 change/cancel 时解锁

/** 浏览器是否在 1.5s 内刚弹过一次选择框（此时再弹会被浏览器吞掉） */
function pickerBusy() {
  return pickerBusyAt > 0 && Date.now() - pickerBusyAt < PICKER_REENTRY_MS;
}

/**
 * 打开系统文件选择器。
 * @param {string|HTMLInputElement} target 文件输入框（选择器或元素）
 * @param {{ label?: string, quiet?: boolean }} [opts] label 用于提示文案；quiet=true 时重复点击不打扰
 * @returns {boolean} 是否真的发起了请求
 */
function openFilePicker(target, opts = {}) {
  const input = typeof target === 'string' ? $(target) : target;
  if (!input || input.tagName !== 'INPUT' || input.type !== 'file') return false;
  const label = opts.label || input.getAttribute('aria-label') || '文件';
  // 节点被重建/摘掉时，浏览器不会给任何反馈，最容易被当成"点了没反应"
  if (!input.isConnected) {
    if (!opts.quiet) toast(`「${label}」控件刚被刷新，请再点一次`, 'warn');
    return false;
  }
  if (input.disabled) {
    if (!opts.quiet) toast(`「${label}」当前不可用，请稍后再试`, 'warn');
    return false;
  }
  // 重入保护：既不重复弹（浏览器会吞掉第二次），也不打乱 change 的归属
  if (pickerBusy()) {
    if (!opts.quiet) toast('文件选择框已经打开了，请先在里面选好文件', 'warn');
    return false;
  }
  pickerBusyAt = Date.now();
  const release = () => {
    if (pickerBusyAt) pickerBusyAt = 0;
    pickerReleases.delete(input);
    clearTimeout(timer);
  };
  // change = 用户选完；cancel = 用户点了取消/按了 Esc（Chrome 113+）。两者都要解锁，
  // 否则下一次点击会被上面的重入保护挡掉，看起来就是"第二次点没反应"。
  input.addEventListener('change', release, { once: true });
  input.addEventListener('cancel', release, { once: true });
  const timer = setTimeout(release, 60000); // 兜底：万一两个事件都没来
  pickerReleases.set(input, release);
  try { window.focus(); } catch (_) {} // 让系统把对话框挂到前台窗口上
  if (typeof input.showPicker === 'function') {
    try {
      input.showPicker();
      return true;
    } catch (error) {
      // 未渲染（display:none 的隐藏输入）或无激活时这里会抛；不吞掉，回落到 click()
      console.warn('[picker] showPicker 被拒绝，改用 click():', input.id || label, error && error.message);
    }
  }
  try { input.click(); } catch (_) { return false; }
  return true;
}

/* ---- 封面超大自动压缩（纯前端 canvas，>10MB 时压到 10MB 以内） ---- */

const COVER_MAX_BYTES = 10 * 1024 * 1024;
// 写回 input 时置位：写回会再触发一次 change，靠它跳过压缩，避免死循环
let coverWriteBack = false;
// 最近一次压缩结果，供"写回那一次 change"渲染文案
let coverShrinkInfo = null;
// 每个封面槽的压缩备注（"已压缩，原 14.2 MB"），显示在文件名后面
const coverNotes = { portrait: '', landscape: '' };
// 封面选择序号：压缩期间用户又换了文件时，作废旧结果
let coverPickSeq = 0;

/** 压缩输出的文件名：把扩展名换成输出格式（cover.png -> cover.jpg） */
function coverOutName(name, ext) {
  const base = String(name || 'cover').replace(/\.[^./\\]+$/, '') || 'cover';
  return base + '.' + ext;
}

/** canvas.toBlob 的 Promise 封装：不支持或抛错时返回 null，由调用方降级 */
function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') return resolve(null);
    try {
      canvas.toBlob((b) => resolve(b || null), type, quality);
    } catch (e) {
      resolve(null);
    }
  });
}

/** 解码图片：优先 createImageBitmap（快、不挂 DOM），失败回退 <img> + objectURL */
async function decodeImageFile(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      return {
        src: bmp,
        width: bmp.width,
        height: bmp.height,
        release: () => {
          if (typeof bmp.close === 'function') bmp.close();
        },
      };
    } catch (e) {
      // 个别浏览器不支持某些格式（如部分 BMP/GIF），走下面的 <img>
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败'));
      el.src = url;
    });
    return {
      src: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

/**
 * 图片超过 maxBytes 时在浏览器端压到以内，不中断流程。
 * 返回 { file, shrunk, reason, note, fromBytes, toBytes, fromWH, wh }
 * - shrunk=false 且 reason=''：无需压缩（非图片 / 体积没超）
 * - shrunk=false 且 reason 有值：压缩失败，file 仍是原图，由调用方提示
 */
async function shrinkOversizeImage(file, maxBytes = COVER_MAX_BYTES) {
  const asIs = {
    file,
    shrunk: false,
    reason: '',
    note: '',
    fromBytes: file ? file.size : 0,
    toBytes: file ? file.size : 0,
    fromWH: null,
    wh: null,
  };
  if (!file) return asIs;
  const isImg = /^image\//.test(file.type || '') || /\.(jpe?g|png|webp|bmp|gif)$/i.test(file.name || '');
  if (!isImg || file.size <= maxBytes) return asIs;

  let decoded;
  try {
    decoded = await decodeImageFile(file);
  } catch (e) {
    return Object.assign(asIs, { reason: '图片解码失败' });
  }
  if (!decoded.width || !decoded.height) {
    decoded.release();
    return Object.assign(asIs, { reason: '读不到图片尺寸' });
  }

  const fromWH = [decoded.width, decoded.height];
  // 文案里的上限必须跟着 maxBytes 走：正文配图会传更小的 cap，写死 10MB 就是错的承诺
  const capMB = Math.round(maxBytes / (1024 * 1024) * 10) / 10;
  const isPng = /^image\/png$/i.test(file.type || '') || /\.png$/i.test(file.name || '');
  const isGif = /^image\/gif$/i.test(file.type || '') || /\.gif$/i.test(file.name || '');
  // 输出格式策略：PNG 先试无损；其余（JPEG/BMP/GIF/WebP）统一转 JPEG（GIF 只取首帧）
  const stages = isPng
    ? [
        { type: 'image/png', ext: 'png', qualities: [undefined], rounds: 2, note: '' },
        {
          type: 'image/jpeg',
          ext: 'jpg',
          qualities: [0.9, 0.8, 0.7, 0.6, 0.5],
          rounds: 6,
          note: 'PNG 无损压缩后仍超过 ' + capMB + 'MB，已转 JPEG（透明区域会变成白底）',
        },
      ]
    : [
        {
          type: 'image/jpeg',
          ext: 'jpg',
          qualities: [0.9, 0.8, 0.7, 0.6, 0.5],
          rounds: 7,
          note: isGif ? 'GIF 只保留首帧，已转 JPEG' : '',
        },
      ];

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  // 画布单边有上限（Chrome 16384），超大图先整体缩一点，避免画出来是空白
  const baseScale = Math.min(1, 8192 / Math.max(decoded.width, decoded.height));
  const MAX_ENCODES = 20; // 编码总次数上限，别让大图反复 toBlob 把主线程卡死
  let encodes = 0;
  let lastBlob = null;

  try {
    for (const stage of stages) {
      let scale = baseScale;
      for (let r = 0; r < stage.rounds; r++) {
        const w = Math.max(1, Math.round(decoded.width * scale));
        const h = Math.max(1, Math.round(decoded.height * scale));
        canvas.width = w;
        canvas.height = h;
        if (stage.type === 'image/jpeg') {
          // JPEG 没有透明通道：先铺白底，避免透明区域变黑
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, w, h);
        } else {
          ctx.clearRect(0, 0, w, h);
        }
        ctx.drawImage(decoded.src, 0, 0, w, h);

        // 首轮在原分辨率上跑完整质量阶梯（0.9 → 0.5）；之后每轮缩画布，只用两档质量省时间
        const quals = r === 0 || stage.type === 'image/png' ? stage.qualities : [0.8, 0.6];
        for (const q of quals) {
          if (encodes >= MAX_ENCODES) break;
          encodes += 1;
          const blob = await canvasToBlob(canvas, stage.type, q);
          if (!blob) break;
          lastBlob = blob;
          if (blob.size <= maxBytes) {
            return {
              file: new File([blob], coverOutName(file.name, stage.ext), {
                type: stage.type,
                lastModified: Date.now(),
              }),
              shrunk: true,
              reason: '',
              note: stage.note,
              fromBytes: file.size,
              toBytes: blob.size,
              fromWH,
              wh: [w, h],
            };
          }
        }
        if (encodes >= MAX_ENCODES) break;
        // 这一轮的质量阶梯都压不下来 → 按 0.85 缩小画布再试
        scale *= 0.85;
      }
    }
  } catch (e) {
    return Object.assign(asIs, { reason: '画布绘制失败：' + (e.message || e) });
  } finally {
    decoded.release();
  }

  return Object.assign(asIs, {
    reason: lastBlob ? '已压到最小（' + fmtSize(lastBlob.size) + '）仍超过 ' + capMB + 'MB' : '浏览器无法编码该图片',
  });
}

/**
 * 封面 change 的核心：超大封面先压缩并写回对应槽的 input。
 * 返回 true 表示已写回 —— 写回会再触发一次 change，文本/校验/预览交给那一次，避免重复跑。
 * @param {string} slot 'portrait'|'landscape'
 */
async function shrinkCoverInput(slot, input, file) {
  if (!input || !file) return false;
  if (coverWriteBack) return false; // 写回触发的 change：不再压缩，防死循环
  if (file.size <= COVER_MAX_BYTES) return false;
  const isImg = /^image\//.test(file.type || '') || /\.(jpe?g|png|webp|bmp|gif)$/i.test(file.name || '');
  if (!isImg) return false;

  const seq = coverPickSeq;
  const nameEl = coverPart('name', slot);
  if (nameEl) nameEl.textContent = '正在压缩…（' + (file.size / 1048576).toFixed(1) + ' MB）';
  input.classList.add('busy');
  try {
    const res = await shrinkOversizeImage(file);
    if (seq !== coverPickSeq) return true; // 期间又换了封面：本次结果作废，交给最新那次
    if (!res.shrunk) {
      toast('封面过大且自动压缩失败，仍按原图使用：' + (res.reason || '未知原因'), 'warn');
      return false;
    }
    coverShrinkInfo = res;
    coverNotes[slot] = '已压缩，原 ' + (res.fromBytes / 1048576).toFixed(1) + ' MB';
    coverWriteBack = true;
    try {
      setInputFiles(slot === 'portrait' ? '#distCoverPortrait' : '#distCoverLandscape', [res.file]);
    } finally {
      coverWriteBack = false;
    }
    const dim = (wh) => (wh && wh[0] ? wh[0] + '×' + wh[1] : '尺寸未知');
    const msg =
      '封面已自动压缩：' +
      (res.fromBytes / 1048576).toFixed(1) +
      ' MB → ' +
      (res.toBytes / 1048576).toFixed(1) +
      ' MB（' +
      dim(res.fromWH) +
      ' → ' +
      dim(res.wh) +
      '）' +
      (res.note ? '；' + res.note : '');
    toast(msg, 'ok');
    return true;
  } finally {
    input.classList.remove('busy');
  }
}

async function handleDroppedFiles(files) {
  const word = files.find(file => /\.docx?$/i.test(file.name));
  if (word) return importArticleWord(word);
  const videos = files.filter((f) => /^video\//.test(f.type) || /\.(mp4|mov|m4v|webm)$/i.test(f.name));
  const images = files.filter((f) => /^image\//.test(f.type));
  const texts = files.filter((f) => /\.(md|markdown|txt)$/i.test(f.name));

  // 文本文件：首行当标题，其余当正文
  if (texts.length) {
    const f = texts[0];
    let raw = '';
    try {
      raw = await f.text();
    } catch (e) {
      return toast('读取文件失败：' + e.message, 'err');
    }
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    let i = lines.findIndex((l) => l.trim());
    if (i < 0) i = 0;
    const titleLine = String(lines[i] || '').replace(/^#+\s*/, '').trim();
    const body = lines.slice(i + 1).join('\n').trim();
    applyDistType('article');
    if (titleLine) $('#distTitle').value = titleLine.slice(0, 80);
    if (ensureDistArticleEditor()) distArticleEditor.reset({ text: body || raw.trim(), files: Array.from($('#distImages').files || []) });
    else $('#distDesc').value = body || raw.trim();
    if (images.length) setInputFiles('#distImages', Array.from($('#distImages').files || []).concat(images).slice(0, 20));
    applyDistType('article');
    toast(`已读入「${f.name}」：标题「${titleLine.slice(0, 16)}」+ 正文 ${body.length} 字`, 'ok');
    return;
  }

  if (videos.length) {
    applyDistType('video');
    setInputFiles('#distVideo', [videos[0]]);
    // 一起拖进来的图片按自己的方向落槽（竖图进竖槽、横图进横槽）
    if (images.length) await placeCoverByOrientation(images[0]);
    toast('已放入视频' + (images.length ? '与封面' : ''), 'ok');
    return;
  }

  if (images.length) {
    const article = S.distType === 'article';
    if (!article) applyDistType('imageText');
    const selected = article ? Array.from($('#distImages').files || []).concat(images) : images;
    setInputFiles('#distImages', selected.slice(0, 20));
    toast(article ? `已追加文章配图，当前 ${Math.min(selected.length, 20)} 张` : `已放入 ${Math.min(images.length, 20)} 张图片`, 'ok');
    return;
  }

  toast('没识别到可用的文件（支持视频 / 图片 / .md / .txt）', 'warn');
}

/* ---- 一键分发：自动预览 / 草稿 / 截图同步 ---- */

/** 把任务的现场截图按账号收进 S.distShots，供适配预览卡片直接展示 */
function syncShotsFromJob(job) {
  if (!job || !job.items) return;
  const shots = {};
  for (const it of job.items) {
    const url = shotUrl(it.screenshot);
    if (url) shots[it.accountId] = url;
  }
  // 只保留本次任务涉及的账号，避免旧任务残留
  S.distShots = shots;
}

/** 内容/账号一变就自动重新适配（防抖 900ms，纯服务端计算，不开浏览器） */
function scheduleAutoPreview() {
  invalidateDistPreview();
  if (S.distType === 'video' && !$('#distVideo').files[0]) return;
  if (S.distType === 'imageText' && !($('#distImages').files || []).length) return;
  if (distGuardReasons().length) return;
  clearTimeout(S.distAutoTimer);
  S.distAutoTimer = setTimeout(() => {
    if (!distGuardReasons().length) previewDistribute(true);
  }, 900);
}

function setupDistDrop() {
  const zone = $('#distContent');
  if (!zone || zone.dataset.dropReady) return;
  zone.dataset.dropReady = '1';
  let depth = 0;
  const on = (ev, fn) => zone.addEventListener(ev, fn);

  on('dragenter', (e) => {
    e.preventDefault();
    depth++;
    zone.classList.add('dropping');
  });
  on('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  on('dragleave', (e) => {
    e.preventDefault();
    depth = Math.max(0, depth - 1);
    if (!depth) zone.classList.remove('dropping');
  });
  on('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    zone.classList.remove('dropping');
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
    if (!files.length) return;
    await handleDroppedFiles(files);
  });
}

/* 封面投放区：两个槽各自认图，且必须截断冒泡，否则会被 #distContent 当成图文导入。
   丢在槽里 = 放进该槽（比例不符也照收，后面用「裁剪」改成对的）；
   丢在整块面板的空白处 = 按图片本来是横是竖自动落槽。 */
function setupCoverDrop() {
  const panel = $('#distCoverPanel');
  if (!panel || panel.dataset.dropReady) return;
  panel.dataset.dropReady = '1';
  let depth = 0;

  const pickImage = (files) =>
    files.find((f) => /^image\//.test(f.type || '') || /\.(jpe?g|png|webp|bmp|gif)$/i.test(f.name || ''));

  /** 落点 → 槽位；落在面板空白处返回 '' 表示让图片自己决定 */
  const slotAt = (target) => {
    const el = target && target.closest ? target.closest('[data-cover-slot]') : null;
    return el ? el.dataset.coverSlot : '';
  };

  const setDropping = (on, target) => {
    const slot = slotAt(target);
    const zone = slot ? coverSlotRoot(slot) : panel;
    if (zone) zone.classList.toggle('is-dropping', on);
  };

  panel.addEventListener('dragenter', (e) => {
    e.preventDefault();
    e.stopPropagation(); // 别让外层 #distContent 也进入拖拽态
    depth += 1;
    setDropping(true, e.target);
  });

  panel.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    setDropping(true, e.target);
  });

  panel.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    depth = Math.max(0, depth - 1);
    if (!depth) setDropping(false, e.target);
  });

  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    // 关键：不冒泡，否则外层会把这张图判成「图文」并塞进 #distImages
    e.stopPropagation();
    depth = 0;
    setDropping(false, e.target);

    const slot = slotAt(e.target);
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
    if (!files.length) return;
    const img = pickImage(files);
    if (!img) {
      toast('封面只支持图片文件（JPG/PNG/WebP）', 'warn');
      return;
    }
    // 图文/纯文章下封面区是隐藏的，先切回视频让用户看到导入结果
    if (S.distType !== 'video') applyDistType('video');
    if (slot) {
      setCoverFile(slot, img); // 走唯一入口：压缩 + 校验 + 预览都在 change 链上
      toast(`已放入${coverSlotName(slot)}：` + img.name, 'ok');
    } else {
      placeCoverByOrientation(img).then((picked) => toast(`已放入${coverSlotName(picked)}：` + img.name, 'ok'));
    }
  });
}

/* 「一键分发」右上角的刷新 = 终止这次分发，但控制台里已经填好的东西原样留着。
 *
 * 点刷新的人，十有八九是这批任务卡住了、跑歪了，想重来一遍。所以这里做两件事：
 *   1) 把手上的活停掉 —— 后端会中断正在跑的浏览器动作，把还没向平台提交的账号标成
 *      「已终止」，任务收敛到「已终止」（记录保留，随时能重试）；
 *   2) 重新拉账号与任务列表。
 *
 * 反过来，视频、文案、封面、图片、已选账号、定时时间一概不碰：刷新是"停"，不是"清空"。
 * 填了半天的内容因为点了一下刷新就没了，那才是真正让人火大的 bug。
 */
async function refreshDistribute() {
  if (S.distRefreshBusy) return;
  S.distRefreshBusy = true;
  const btn = $('#btnDistRefresh');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '正在终止…'; }
  let count = 0;
  let scheduled = 0;
  try {
    /* 批量队列先就地停住：它是一条条自己打 /api/distribute/run 的，
     * 不先停就会在取消之后继续开出新任务，等于白取消。 */
    if (window.DistBatch && typeof window.DistBatch.stopHard === 'function') window.DistBatch.stopHard();
    const r = await api('/api/jobs/cancel', { method: 'POST', body: JSON.stringify({ reason: '刷新已终止本次分发' }) });
    count = r.count || 0;
    scheduled = r.scheduled || 0;
  } catch (e) {
    toast('终止分发失败：' + e.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label || '刷新'; }
    S.distRefreshBusy = false;
  }
  /* 顺序不能反：先终止再拉列表。反过来的话，刚拉到的"进行中"会被随后的取消盖成旧视图。 */
  await loadDistributeView({ keepPreview: true });
  if (S.distJobId) loadDistJob(S.distJobId, false);
  syncDistGuard();
  if (S.distPreview) renderDistPreview();
  /* 定时任务默认不跟着刷新一起停（那是给未来排的队），但必须说清楚，
   * 免得用户以为"所有任务都停了"而漏掉明天的稿子。 */
  const kept = scheduled ? `（另有 ${scheduled} 个定时任务未动）` : '';
  toast(count
    ? `已终止 ${count} 个分发任务，视频与文案已保留${kept}`
    : `已刷新账号与任务列表，视频与文案已保留${kept}`, 'ok');
}

/* ================= 设置 ================= */
async function loadSettings() {
  const m = S.meta;
  const iso = [
    ['独立账号环境', '本地模式使用账号专属目录。比特模式绑定账号专属的比特环境，Cookie 与本地存储由对应环境保存。'],
    ['浏览器指纹', '本地模式按账号种子生成声明参数。比特模式使用比特浏览器管理的指纹配置。'],
    ['固定代理校验', '比特模式启动前读取环境的实际代理配置，要求固定 HTTP、HTTPS 或 SOCKS5 代理，以及 WebRTC 替换或禁止。'],
    ['真实出口验证', '比特模式启动时探测公网 IP，阻止与本机直连出口、其他已验证账号出口相同，或偏离首次绑定出口的环境。'],
  ];
  $('#isoList').innerHTML = iso
    .map(([t, d], i) => `<div class="iso-item"><div class="iso-idx">${i + 1}</div><div><b>${t}</b><p>${d}</p></div></div>`)
    .join('');

  $('#runtimeList').innerHTML = `
    <div class="kv"><span>浏览器内核</span><b>${esc(m.engine ? m.engine.kind + ' · ' + (m.engine.fullVersion || '启动时检测版本') : '未找到')}</b></div>
    <div class="kv"><span>内核路径</span><b>${esc(m.engine ? m.engine.path : '请设置 AH_CHROME_PATH')}</b></div>
    <div class="kv"><span>数据目录</span><b>${esc(m.dataDir)}</b></div>
    <div class="kv"><span>账号环境</span><b>${esc(m.profilesDir + '\\<账号ID>')}</b></div>
    <div class="kv"><span>采集适配器</span><b>${m.adapters.map((a) => esc(a.platform) + '(' + a.probes + ')').join(' · ')}</b></div>
    <div class="kv"><span>服务端口</span><b>127.0.0.1:5178</b></div>`;
  loadLogs();
  loadBitbrowserSettings();
}

async function loadLogs() {
  try {
    const r = await api('/api/logs?limit=60');
    S.logs = r.logs;
    const map = { success: '#0f9d63', info: '#2c62f6', error: '#d93b3b', warn: '#c47f00' };
    $('#logList').innerHTML = r.logs.length
      ? r.logs
          .map(
            (l) => `<div class="log-row">
              <span class="log-time">${fmtDate(l.at, true)}</span>
              <span class="log-dot" style="background:${map[l.level] || '#9aa2b1'}"></span>
              <span class="log-msg">${esc(l.action)} · ${esc(l.detail)}</span>
            </div>`
          )
          .join('')
      : '<div class="empty">暂无日志</div>';
  } catch (e) {}
}

/* ================= 比特浏览器连接与环境绑定 ================= */
async function loadBitbrowserSettings() {
  const status = $('#bitbrowserSettingsStatus');
  status.textContent = '正在读取连接配置…';
  try {
    const settings = await api('/api/bitbrowser/settings');
    $('#bitbrowserApiUrl').value = settings.apiUrl || 'http://127.0.0.1:54345';
    $('#bitbrowserToken').value = '';
    $('#bitbrowserTokenState').textContent = settings.tokenConfigured ? '已保存 Token，留空即可保留' : '尚未保存 Token';
    status.textContent = '';
  } catch (e) {
    status.textContent = e.message;
    status.dataset.kind = 'error';
  }
}

async function saveBitbrowserSettings() {
  const button = $('#btnBitbrowserSave');
  const status = $('#bitbrowserSettingsStatus');
  if (button.disabled) return;
  button.disabled = true;
  status.dataset.kind = '';
  status.textContent = '正在保存…';
  try {
    const body = { apiUrl: $('#bitbrowserApiUrl').value.trim() };
    const token = $('#bitbrowserToken').value.trim();
    if (token) body.token = token;
    await api('/api/bitbrowser/settings', { method: 'POST', body: JSON.stringify(body) });
    await loadBitbrowserSettings();
    $('#bitbrowserConnection').className = 'pill pill-gray';
    $('#bitbrowserConnection').textContent = '配置已保存 · 待检测';
    status.textContent = '连接配置已保存，可检测连接后在账号详情绑定环境。';
  } catch (e) {
    status.textContent = '保存失败 · ' + e.message;
    status.dataset.kind = 'error';
  } finally { button.disabled = false; }
}

async function checkBitbrowserConnection() {
  const button = $('#btnBitbrowserHealth');
  const badge = $('#bitbrowserConnection');
  const status = $('#bitbrowserSettingsStatus');
  if (button.disabled) return;
  button.disabled = true;
  status.dataset.kind = '';
  status.textContent = '正在检测已保存的 Local API 连接…';
  try {
    await api('/api/bitbrowser/health', { method: 'POST', body: '{}' });
    badge.className = 'pill pill-ok';
    badge.textContent = 'Local API 已连接';
    status.textContent = '连接成功，请在账号详情选择并绑定比特环境。';
  } catch (e) {
    badge.className = 'pill pill-warn';
    badge.textContent = '连接失败';
    status.textContent = e.message;
    status.dataset.kind = 'error';
  } finally { button.disabled = false; }
}

function bitbrowserPicker(profileId = '', accountId = '') {
  return `<div class="bitbrowser-picker" data-account-id="${esc(accountId)}">
    <label class="field-label">比特环境 ID<input class="bb-profile-id" aria-label="比特环境 ID" value="${esc(profileId)}" placeholder="粘贴环境 ID，或从下方列表选择" autocomplete="off" /></label>
    <div class="bitbrowser-actions"><input class="bb-query" aria-label="按名称搜索比特环境" placeholder="按环境名称搜索" /><button type="button" class="btn btn-sm btn-ghost" data-bb-action="load">读取环境</button></div>
    <select class="bb-profiles" aria-label="选择比特环境"><option value="">读取后选择环境</option></select>
    <div class="bitbrowser-pagination"><button type="button" class="btn btn-sm btn-ghost" data-bb-action="prev" disabled>上一页</button><span class="bb-page muted-sm">每页 100 个环境</span><button type="button" class="btn btn-sm btn-ghost" data-bb-action="next" disabled>下一页</button></div>
    <p class="bitbrowser-status bb-status" role="status" aria-live="polite"></p>
  </div>`;
}

const bitbrowserPickerRequests = new WeakMap();
async function loadBitbrowserProfiles(picker, page = 0) {
  const request = (bitbrowserPickerRequests.get(picker) || 0) + 1;
  bitbrowserPickerRequests.set(picker, request);
  const status = $('.bb-status', picker);
  const current = () => picker.isConnected && bitbrowserPickerRequests.get(picker) === request;
  const controls = $$('[data-bb-action], .bb-profiles', picker);
  controls.forEach(control => { control.disabled = true; });
  status.dataset.kind = '';
  status.textContent = '正在读取比特环境…';
  const name = $('.bb-query', picker).value.trim();
  try {
    const result = await api('/api/bitbrowser/profiles?' + new URLSearchParams({ page, pageSize: 100, name }));
    if (!current()) return;
    const profiles = result.list || [];
    const selected = $('.bb-profile-id', picker).value.trim();
    $('.bb-profiles', picker).innerHTML = '<option value="">选择环境后填入 ID</option>' + profiles.map(profile => {
      const owner = S.accounts.find(account => account.id !== picker.dataset.accountId && account.browserBinding?.provider === 'bitbrowser' && account.browserBinding.profileId === profile.id);
      const label = [profile.seq ? '#' + profile.seq : '', profile.name || profile.id, profile.proxyType || '代理未配置', owner ? '已绑定其他账号' : ''].filter(Boolean).join(' · ');
      return `<option value="${esc(profile.id)}" ${owner ? 'disabled' : ''} ${profile.id === selected ? 'selected' : ''}>${esc(label)}</option>`;
    }).join('');
    picker.dataset.page = String(page);
    const total = Number(result.total);
    picker.dataset.hasNext = String(Number.isFinite(total) ? (page + 1) * 100 < total : profiles.length === 100);
    $('.bb-page', picker).textContent = `第 ${page + 1} 页${Number.isFinite(total) ? ' · 共 ' + total + ' 个环境' : ''}`;
    status.textContent = profiles.length ? '选择已配置独立代理的环境，绑定时将校验配置。' : '没有找到环境，可修改名称搜索或粘贴环境 ID。';
  } catch (e) {
    if (!current()) return;
    status.dataset.kind = 'error';
    status.textContent = e.message;
  } finally {
    if (current()) {
      controls.forEach(control => { control.disabled = false; });
      $('[data-bb-action="prev"]', picker).disabled = !Number(picker.dataset.page);
      $('[data-bb-action="next"]', picker).disabled = picker.dataset.hasNext !== 'true';
    }
  }
}

function bitbrowserAccountPanel(account) {
  const binding = account.browserBinding?.provider === 'bitbrowser' ? account.browserBinding : null;
  const isolation = account.networkIsolation || {};
  return `<div class="section-title">比特浏览器与 IP 隔离</div>
    <div class="bitbrowser-account" data-account-id="${esc(account.id)}">
      ${binding ? `<div class="kv"><span>绑定环境</span><b>${esc(binding.profileName || binding.profileId)}</b></div>
        <div class="kv"><span>环境 ID</span><b>${esc(binding.profileId)}</b></div>
        <div class="kv"><span>环境代理</span><b>${esc([binding.proxyType, binding.proxyHost, binding.proxyPort].filter(Boolean).join(' · '))}</b></div>
        <div class="kv"><span>最近出口</span><b>${esc(isolation.ip || '等待验证')}${isolation.verifiedAt ? ' · ' + esc(fmtDate(isolation.verifiedAt, true)) : ''}</b></div>
        ${isolation.status === 'failed' ? `<p class="bitbrowser-status" data-kind="error">${esc(isolation.error || '最近一次出口校验失败')}</p>` : ''}` : '<p class="muted-sm">当前使用本地浏览器，可绑定已配置固定独立代理的比特环境。</p>'}
      <fieldset class="bitbrowser-binding-fields" ${account.running ? 'disabled' : ''}>
        ${bitbrowserPicker(binding?.profileId || '', account.id)}
        <div class="bitbrowser-actions"><button type="button" class="btn btn-sm btn-primary" data-bb-account="bind">${binding ? '更新环境绑定' : '绑定比特环境'}</button>${binding ? '<button type="button" class="btn btn-sm btn-ghost" data-bb-account="unbind">解除绑定</button>' : ''}</div>
      </fieldset>
      ${account.running ? '<p class="muted-sm">请先关闭该账号窗口，再修改环境绑定。</p>' : ''}
      ${binding ? '<div class="bitbrowser-actions"><button type="button" class="btn btn-sm btn-soft" data-bb-account="check">检测真实出口 IP</button></div>' : ''}
      <p class="bitbrowser-status bb-account-status" role="status" aria-live="polite"></p>
      <p class="muted-sm">每个账号绑定一个环境。独立公网 IP 需由代理提供；启动时会校验实际出口，检测失败、重复或发生变化时会阻止启动。</p>
      <button type="button" class="btn btn-sm btn-ghost" data-bb-settings>连接比特浏览器</button>
    </div>`;
}

async function changeBitbrowserBinding(panel, action) {
  if (panel.dataset.busy === 'true') return;
  const accountId = panel.dataset.accountId;
  const profileId = $('.bb-profile-id', panel).value.trim();
  const status = $('.bb-account-status', panel);
  if (action === 'bind' && !profileId) {
    status.textContent = '请填写或选择一个比特环境 ID。';
    status.dataset.kind = 'error';
    return;
  }
  panel.dataset.busy = 'true';
  $$('[data-bb-account]', panel).forEach(button => { button.disabled = true; });
  status.dataset.kind = '';
  status.textContent = action === 'check' ? '正在通过该环境检测真实公网出口…' : '正在保存环境绑定…';
  try {
    const result = await api('/api/accounts/' + encodeURIComponent(accountId) + '/bitbrowser' + (action === 'check' ? '/check' : ''), {
      method: action === 'unbind' ? 'DELETE' : 'POST',
      body: JSON.stringify(action === 'bind' ? { profileId } : {}),
    });
    toast(action === 'check' ? '真实出口已验证 · ' + (result.ip || result.networkIsolation?.ip || '') : action === 'unbind' ? '已解除比特环境绑定' : '已绑定比特环境，下次启动会验证真实出口', 'ok');
    await refreshSilently();
    if (S.drawerId === accountId) await openDrawer(accountId);
  } catch (e) {
    if (panel.isConnected) {
      status.textContent = e.message;
      status.dataset.kind = 'error';
    }
    await refreshSilently();
  } finally {
    panel.dataset.busy = 'false';
    $$('[data-bb-account]', panel).forEach(button => { button.disabled = false; });
  }
}

/* ================= 抽屉：账号详情 ================= */
async function openDrawer(accId) {
  S.drawerId = accId;
  // 抽屉是「先切 id 再取数据」：序号 + id 双校验，迟到的旧响应一律丢弃。
  // 否则快速点 A→B 时 A 的响应会覆盖 B 的界面，而 #drawer 的委托读的是 S.drawerId(=B)：
  // 界面显示 A 的昵称指纹，点「删除账号」删的却是 B。
  const seq = ++S.drawerSeq;
  const current = () => seq === S.drawerSeq && S.drawerId === accId;
  $('#drawerMask').classList.remove('hidden');
  $('#drawer').classList.remove('hidden');
  $('#drawerBody').innerHTML = '<div class="empty">加载中…</div>';
  try {
    const r = await api('/api/accounts/' + accId);
    if (!current()) return;
    const a = normalizeAccountIdentity(r.account);
    const p = platformOf(a.platform);
    const fp = a.fingerprint;
    $('#drawerTitle').innerHTML = `<h2>${esc(a.nickname)}</h2><div class="card-sub">${esc(p.name)} · ${esc(a.group || '未分组')} · ${esc(a.id)}</div>`;

    const fpRows = [
      ['指纹种子', fp.seed],
      ['屏幕', fp.screen.label + ` / DPR ${fp.screen.dpr}`],
      ['CPU', `${fp.hardwareConcurrency} 核`],
      ['内存', fp.deviceMemory ? `声明 ${fp.deviceMemory} GB（遗留字段，已不再注入）` : '由浏览器自报（不注入）'],
      ['User-Agent', fp.ua],
      ['平台标识', fp.platform + ' · ' + fp.osLabel],
      ['语言', fp.languages.join(', ')],
      ['时区', fp.timezone],
      ['WebGL 渲染器', fp.gpu.renderer],
      ['Canvas 噪声种子', String(fp.canvasNoise)],
      ['代理', a.proxy && a.proxy.server ? a.proxy.server : '直连'],
      ['配置目录', 'data/profiles/' + a.id],
    ];

    const contents = r.contents.slice(0, 12);
    const metrics = r.metrics;

    // 主页链接走同一套解析规则：这里只是把结果和"为什么没有"展示出来
    let homeInfo = null;
    try {
      const hr = await api('/api/accounts/home-links', { method: 'POST', body: JSON.stringify({ ids: [a.id] }) });
      homeInfo = (hr.rows || [])[0] || null;
    } catch (e) {}
    const homeManual = homeInfo && homeInfo.source === 'manual' ? homeInfo.url : (a.homePage || '');
    if (!current()) return; // 取主页链接期间用户又点了别的账号：这份渲染作废

    $('#drawerBody').innerHTML = `
      <div class="section-title">登录身份</div>
      <div class="identity-row">
        ${identityAvatar(a, 48)}
        <div class="identity-meta">
          <b>${esc((a.platformProfile && a.platformProfile.name) || a.nickname)}</b>
          <span class="muted-sm">${a.platformProfile && a.platformProfile.id ? 'ID ' + esc(a.platformProfile.id) : '尚未识别到平台 ID'}
            ${a.platformProfile && a.platformProfile.at ? ' · ' + ago(a.platformProfile.at) + '识别' : ''}</span>
        </div>
        <button class="btn btn-sm btn-soft" data-drawer="profile">${a.platformProfile && a.platformProfile.at ? '重新识别' : '识别身份'}</button>
      </div>

      ${a.platform === 'qctt' ? `<div class="section-title">账号设置</div>
      <form class="account-settings" data-account-settings="${esc(a.id)}">
        <label>分组<input name="group" value="${esc(a.group || '')}" maxlength="100" /></label>
        <label>备注<input name="note" value="${esc(a.note || '')}" placeholder="用于区分账号" maxlength="500" /></label>
        <button class="btn btn-sm btn-soft" type="submit">保存设置</button>
      </form><p class="muted-sm">${esc(p.note)}</p>` : ''}

      <div class="section-title">公开主页</div>
      <div class="home-link-box">
        ${homeInfo && homeInfo.url
          ? `<div class="home-link-value"><a href="${esc(homeInfo.url)}" target="_blank" rel="noopener">${esc(homeInfo.url)}</a><span class="pill pill-gray">${esc(homeSourceLabel(homeInfo.source))}</span></div>
             ${homeInfo.source === 'work' ? `<div class="muted-sm">${esc(homeInfo.note)}</div>` : ''}`
          : `<div class="muted-sm">${esc((homeInfo && homeInfo.note) || '尚未获取主页链接')}</div>`}
        <div class="home-link-edit">
          <input id="homePageInput" type="url" placeholder="https://…（该账号在平台的公开主页）" value="${esc(homeManual)}">
          <button class="btn btn-sm btn-soft" data-drawer="save-home">保存</button>
        </div>
        ${PROBE_PLATFORMS.includes(a.platform)
          ? `<div class="home-link-edit"><button class="btn btn-sm btn-ghost" data-drawer="probe-home" title="进这个账号自己的浏览器读主页链接：抖音走「我的主页」、头条走「点头像」、知乎/懂车帝/小红书走搜索或创作后台接口">${homeInfo && homeInfo.source === 'probe' ? '重新读取主页链接' : '进浏览器读取主页链接'}</button></div>`
          : ''}
        <div class="muted-sm">导出主页链接时，这里手工填写的内容优先于自动推导。</div>
      </div>

      <div class="section-title">环境状态</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${statePills(a)}
        <span class="pill ${a.dataSource === 'demo' ? 'pill-gray' : a.dataSource === 'live' ? 'pill-ok' : 'pill-gray'}">${a.dataSource === 'demo' ? '示例数据' : a.dataSource === 'live' ? '真实采集' : '无数据'}</span>
        <span class="pill pill-gray">最近采集 ${a.lastCollectAt ? ago(a.lastCollectAt) : '从未'}</span>
        <span class="pill pill-gray">最近打开 ${a.lastOpenedAt ? ago(a.lastOpenedAt) : '从未'}</span>
        <span class="pill pill-gray">最近登录刷新 ${a.loginRefreshAt ? ago(a.loginRefreshAt) : '未记录'}</span>
        ${a.loginExpiredAt
          ? `<span class="pill pill-warn">已到期（${ago(a.loginExpiredAt)}），需重新扫码</span>`
          : a.loginRefreshAt
            ? `<span class="pill pill-gray">剩 ${ttlRemainText(a.loginRefreshAt)}</span>`
            : '<span class="pill pill-gray">有效期 —</span>'}
      </div>

      <div class="section-title">操作</div>
      <div class="environment-report"><b>账号隔离检查</b>
        ${((a.environment || {}).checks || []).map(c => `<p class="${c.level === 'warn' ? 'environment-warn' : ''}">${esc(c.text)}</p>`).join('')}
        <small>${esc((a.environment || {}).note || '本地检查不代表平台无法关联账号')}</small>
      </div>
      ${bitbrowserAccountPanel(a)}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${p.proprietary
          ? '<button class="btn btn-sm btn-primary" data-drawer="platform-settings">星车场管理</button>'
          : a.running
          ? '<button class="btn btn-sm btn-ghost" data-drawer="close">关闭浏览器</button>'
          : '<button class="btn btn-sm btn-primary" data-drawer="open">打开浏览器</button>'}
        ${a.platform === 'qctt' ? '<button class="btn btn-sm btn-primary" data-drawer="creator">发布 / 内容管理 ↗</button>' : ''}
        ${a.platform === 'qctt' ? '<button class="btn btn-sm btn-ghost" data-drawer="login-page">打开登录页</button>' : ''}
        ${p.proprietary ? '' : `<button class="btn btn-sm btn-soft" data-drawer="collect">采集数据</button>
        <button class="btn btn-sm btn-soft" data-drawer="login-refresh" title="刚扫码登录成功、想立刻重新开始 24 小时计时时点这里">已重新登录</button>
        <button class="btn btn-sm btn-ghost" data-drawer="probe">指纹自检</button>`}
        <button class="btn btn-sm btn-ghost" data-drawer="seed">载入示例数据</button>
        <button class="btn btn-sm btn-danger-ghost" data-drawer="delete">删除账号</button>
      </div>
      <div id="probeResult" style="margin-top:12px"></div>

      <div class="section-title">${a.browserBinding?.provider === 'bitbrowser' ? '比特环境指纹' : '指纹配置（声明值）'}</div>
      ${a.browserBinding?.provider === 'bitbrowser'
        ? '<p class="muted-sm">指纹配置由绑定的比特环境管理，可通过「指纹自检」读取正在运行的浏览器参数。</p>'
        : `${a.versionAligned ? `<p class="muted-sm">当前运行版本：${esc(a.effectiveFingerprint.uaFullVersion)}；已按本机浏览器内核匹配，种子保持不变。</p>` : '<p class="muted-sm">内核版本尚未确认；下次启动会读取本机浏览器版本，实际是否匹配以自检结果为准。</p>'}
          <table class="fp-table">${fpRows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>`}

      <div class="section-title">近 14 天流量</div>
      <div class="chart" style="height:150px">${miniChart(metrics.slice(-14))}</div>

      <div class="section-title">已发布内容（${r.contents.length}）</div>
      ${contents.length
        ? `<div class="mini-list">${contents
            .map(
              (c) => `<div class="mini-row">
                <span class="mini-title" title="${esc(c.title)}">${esc(c.title)}</span>
                <span class="mini-num">${fmtNum(c.stats.views)}</span>
                <span class="mini-date">${fmtDate(c.publishedAt).slice(5)}</span>
              </div>`
            )
            .join('')}</div>`
        : '<div class="empty"><b>暂无内容</b>采集或载入示例数据后展示</div>'}
    `;
  } catch (e) {
    if (!current()) return; // 失败也要校验：旧账号的错误不能顶掉当前账号的界面
    $('#drawerBody').innerHTML = `<div class="empty"><b>加载失败</b>${esc(e.message)}</div>`;
  }
}

function miniChart(points) {
  if (!points.length) return '<div class="empty" style="padding:20px">暂无数据</div>';
  const W = 460, H = 150, padL = 6, padR = 6, padT = 10, padB = 8;
  const max = Math.max(...points.map((p) => p.views || 0), 1);
  const step = (W - padL - padR) / Math.max(points.length - 1, 1);
  const y = (v) => padT + (H - padT - padB) * (1 - v / max);
  const line = points.map((p, i) => (i ? 'L' : 'M') + (padL + i * step).toFixed(1) + ' ' + y(p.views || 0).toFixed(1)).join(' ');
  const area = line + ` L ${W - padR} ${H - padB} L ${padL} ${H - padB} Z`;
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <defs><linearGradient id="g2" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2c62f6" stop-opacity=".18"/><stop offset="100%" stop-color="#2c62f6" stop-opacity="0"/>
    </linearGradient></defs>
    <path d="${area}" fill="url(#g2)"/>
    <path d="${line}" fill="none" stroke="#2c62f6" stroke-width="2"/>
  </svg>`;
}

function closeDrawer() {
  S.drawerId = null;
  $('#drawerMask').classList.add('hidden');
  $('#drawer').classList.add('hidden');
}

/* ================= 操作 ================= */
/**
 * 「为什么说它在线」的展示文案。
 * 视频号这类平台 Cookie 分不出真假（掉线账号也有 sessionid / wxuin），
 * 这种情况下后端会给 source:'ui'，界面上就必须说"看到的是创作者后台"，
 * 而不是把 Cookie 名单当证据摆给用户看。
 */
function loginEvidence(login) {
  if (!login) return '';
  if (login.source === 'ui' && login.ui) {
    return (login.ui.kind === 'console' ? '登录界面已进入创作者后台' : '登录界面停在二维码登录页')
      + (login.profile && login.profile.name ? '（' + login.profile.name + '）' : '');
  }
  return (login.cookies || []).join(', ');
}

async function actOpen(accId, entry) {
  if (S.busy.has(accId)) return;
  const manualIdentity = !canSyncAccountIdentity(S.accounts.find(a => a.id === accId));
  queueIdentitySync(accId);
  S.busy.add(accId);
  renderAccounts();
  try {
    const r = await api('/api/accounts/' + accId + '/open', { method: 'POST', body: JSON.stringify(entry ? { entry } : {}) });
    const merged = handleAccountMergeResponse(r);
    if (!merged) {
      let message = manualIdentity
        ? '账号窗口已打开，请在平台窗口手动确认登录；自动登录检测和昵称头像同步尚未接入'
        : r.reused ? '浏览器已在运行，已切到前台' : '浏览器已启动，请在弹出的窗口完成扫码登录';
      if (entry === 'creator' && r.navigation) {
        message = r.navigation.requiresLogin
          ? '已打开汽车头条登录页，登录后再次点击「发布 / 内容管理」进入后台'
          : '已打开汽车头条创作中心，请按平台提示继续操作';
      }
      toast(message, 'ok');
      if (!manualIdentity && r.login && r.login.state === 'logged_in') toast('检测到有效登录态：' + loginEvidence(r.login), 'ok');
      // 已登录会话不该停在登录页：后台送进创作者界面，成功/被踢回都明确告诉用户
      if (r.home && r.home.ok) toast('已进入创作者后台：' + r.home.url, 'ok');
      else if (r.home && r.home.landedLogin) toast('登录态已失效，窗口停在登录页，请重新扫码', 'warn');
    }
  } catch (e) {
    toast('启动失败：' + e.message, 'err');
    setIdentitySyncMessage(accId, '账号已创建，登录窗口未能打开；重新打开后自动同步');
  } finally {
    S.busy.delete(accId);
    await refreshSilently();
    syncPendingIdentities();
  }
}

async function actClose(accId) {
  try {
    await api('/api/accounts/' + accId + '/close', { method: 'POST', body: '{}' });
    toast('浏览器已关闭，登录态已保存到该账号目录', 'ok');
  } catch (e) {
    toast('关闭失败：' + e.message, 'err');
  }
  await refreshSilently();
  if (S.drawerId === accId) openDrawer(accId);
}

async function actLogin(accId) {
  try {
    const r = await api('/api/accounts/' + accId + '/login');
    const l = r.login;
    if (!handleAccountMergeResponse(r)) {
      if (l.state === 'logged_in') toast('已登录：' + loginEvidence(l), 'ok');
      else if (l.state === 'logged_out') toast('未登录，请点击「打开浏览器」扫码', 'warn');
      else toast(l.reason || '无法判断', 'warn');
    }
  } catch (e) {
    toast(e.message, 'err');
  }
  await refreshSilently();
  if (S.drawerId === accId) openDrawer(accId);
}

function needsDouyinCollectorRestart(accounts) {
  const adapter = S.meta && (S.meta.adapters || []).find(a => a.platform === 'douyin');
  return accounts.some(a => a.platform === 'douyin') && Number(adapter && adapter.version || 1) < 2;
}
function collectEngineInfo() {
  const info = S.meta && S.meta.collectEngine;
  if (!info) return { engine: 'native', mediaCrawler: null };
  return info;
}
function mediaCrawlerReady() {
  const info = collectEngineInfo();
  return info.engine === 'mediacrawler' && info.mediaCrawler && info.mediaCrawler.available;
}
function requireCurrentCollector(accounts) {
  // MediaCrawler 自己带各平台实现，不依赖抖音页内适配器版本；切到它就不再拦。
  if (mediaCrawlerReady()) return true;
  if (!needsDouyinCollectorRestart(accounts)) return true;
  toast('抖音采集修复已安装，请关闭原 AccountHub 服务窗口并重新启动控制台，再进行采集或平台搜索', 'warn');
  return false;
}
function syncContentCollectEngineUI() {
  const select = $('#contentCollectEngine');
  const hint = $('#contentCollectEngineHint');
  if (!select) return;
  const info = collectEngineInfo();
  select.value = info.engine === 'mediacrawler' ? 'mediacrawler' : 'native';
  if (!hint) return;
  if (info.engine === 'mediacrawler') {
    const mc = info.mediaCrawler || {};
    hint.textContent = mc.available ? 'MediaCrawler 可用' : 'MediaCrawler 未就绪：' + ((mc.missing || []).join('、') || '组件缺失');
    hint.style.color = mc.available ? '' : '#b26a00';
  } else {
    hint.textContent = '当前用平台适配器采集';
    hint.style.color = '';
  }
}
async function onCollectEngineChange(event) {
  const engine = event.target.value === 'mediacrawler' ? 'mediacrawler' : 'native';
  const select = event.target;
  select.disabled = true;
  try {
    const r = await api('/api/collect-engine', {
      method: 'POST',
      body: JSON.stringify({ engine, by: 'content-toolbar' }),
    });
    S.meta.collectEngine = Object.assign({}, S.meta.collectEngine || {}, r);
    syncContentCollectEngineUI();
    toast(engine === 'mediacrawler' ? '采集引擎已切换为 MediaCrawler' : '采集引擎已切回平台适配器', 'ok');
  } catch (error) {
    syncContentCollectEngineUI();
    toast('切换采集引擎失败：' + (error.payload && error.payload.error || error.message), 'err');
  } finally {
    select.disabled = false;
  }
}

async function actCollect(accId) {
  if (!requireCurrentCollector(S.accounts.filter(a => a.id === accId))) return;
  toast('正在通过该账号的浏览器环境采集…');
  try {
    const r = await api('/api/accounts/' + accId + '/collect', { method: 'POST', body: JSON.stringify({ cache: false }) });
    if (r.empty) toast(r.message || '登录正常，该账号暂无已发布作品', 'ok');
    else toast(`采集成功：${r.items} 条（新增 ${r.added}，更新 ${r.updated}）`, 'ok');
  } catch (e) {
    // api() 在 ok:false 时直接抛错，所以「登录失效 / 采集失败」的原因只能从 err.payload 里读
    const p = e.payload || {};
    if (p.needLogin) toast(p.reason || '登录态已失效，请在账号里重新扫码登录', 'warn');
    else toast('采集失败：' + (p.reason || e.message), 'err');
    if (p.diagnostics) console.warn('采集诊断', p.diagnostics);
  }
  await refreshSilently();
  if (S.drawerId === accId) openDrawer(accId);
}

/* 刚扫码登录成功后手动重新开始 24 小时「登录有效期」计时 */
async function actLoginRefresh(accId) {
  try {
    await api('/api/accounts/' + encodeURIComponent(accId) + '/login-refresh', { method: 'POST', body: '{}' });
    // 只重开计时，登录态要等巡检 / 扫码轮询复核，别承诺"已恢复登录"
    toast('已重新计时，登录态待下次巡检确认', 'ok');
  } catch (e) {
    toast(e.message, 'err');
    return;
  }
  await refreshSilently();
  if (S.drawerId === accId) await openDrawer(accId);
}

async function actProfile(accId) {
  toast('正在识别登录身份（昵称 / 头像）…');
  try {
    const r = await api('/api/accounts/' + accId + '/profile', { method: 'POST', body: '{}' });
    if (r.ok) {
      if (!handleAccountMergeResponse(r)) {
        toast(`已识别：${r.name || '(无昵称)'}${r.avatar ? ' · 含头像' : ' · 未取到头像'}`, 'ok');
      }
    } else {
      toast('识别失败：' + (r.error || '未知原因'), 'warn');
    }
  } catch (e) {
    toast('识别失败：' + e.message, 'err');
  }
  await refreshSilently();
  if (S.drawerId === accId) openDrawer(accId);
}

async function actProbe(accId) {
  const box = $('#probeResult');
  if (box) box.innerHTML = '<div class="empty" style="padding:18px">正在读取真实环境…</div>';
  try {
    const r = await api('/api/accounts/' + accId + '/fingerprint');
    if (!r.probe.ok) throw new Error(r.probe.reason);
    const d = r.probe.data;
    const rows = [
      ['UA 与本机内核主版本', d.versionAligned && d.engineVersion ? d.ua.includes('Chrome/' + d.engineVersion.split('.')[0] + '.') : '尚未确认'],
      ['navigator.webdriver 读数', String(d.webdriver)],
      ['CPU 核数', d.cores],
      ['内存 GB', d.memory],
      ['屏幕', d.screen + ' @' + d.dpr],
      ['时区', d.timezone],
      ['插件数', d.plugins],
      ['WebGL', d.glRenderer],
      ['Canvas SHA-256', d.canvasHash],
      ['Canvas 重复读取', d.canvasStable === true ? '一致' : '不一致，请检查'],
      ['内核版本匹配', d.versionAligned ? '已按本机版本匹配' : '尚未确认'],
    ];
    if (box)
      box.innerHTML = `<table class="fp-table">${rows
        .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${typeof v === 'boolean' ? (v ? '✓ 是' : '✗ 否') : esc(v)}</td></tr>`)
        .join('')}</table>`;
    toast('指纹自检完成', 'ok');
  } catch (e) {
    if (box) box.innerHTML = `<div class="empty" style="padding:18px">${esc(e.message)}</div>`;
    toast('自检失败：' + e.message, 'err');
  }
}

async function actSeed(accId) {
  try {
    await api('/api/accounts/' + accId + '/seed-demo', { method: 'POST', body: '{}' });
    toast('已载入示例数据', 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
  await refreshSilently();
  if (S.drawerId === accId) openDrawer(accId);
}

async function actDelete(accId) {
  if (!confirm('删除该账号？\n\n将同时移除它的独立浏览器目录（Cookie / 缓存 / 登录态），不可恢复。')) return;
  try {
    await api('/api/accounts/' + accId + '?purgeProfile=1', { method: 'DELETE' });
    toast('账号已删除', 'ok');
    closeDrawer();
    await refreshSilently();
    loadOverview();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function refreshSilently() {
  try {
    const distSignature = accounts => JSON.stringify(accounts.map(a => [a.id, a.platform, a.nickname, a.rawNickname, (a.platformProfile || {}).name, a.nameGroup, a.group, a.loginState, a.deleted, a.archived]));
    const oldDistSignature = S.view === 'distribute' ? distSignature(S.accounts) : '';
    const r = await api('/api/accounts');
    S.accounts = (r.accounts || []).map(normalizeAccountIdentity);
    processAccountMergeEvents(r.mergeEvents);
    fillAccountSelect();
    // 巡检状态跟着静默刷新一起更新（20s 节流），掉线能在一屏内自动变红标
    if (!S.watchAt || Date.now() - S.watchAt > WATCH_POLL_MS) loadWatch({ silent: true });
    if (S.view === 'accounts') renderAccounts();
    if (S.view === 'distribute' && oldDistSignature !== distSignature(S.accounts)) {
      renderDistAccounts();
      revalidateMedia();
      scheduleAutoPreview();
    }
    if (S.view === 'content') {
      if (S.contentsQuery !== contentQueryParams()) await loadContents();
      else if (!S.contentsLoading && S.contents.length) {
        const accountMap = new Map(S.accounts.map(a => [a.id, a]));
        const next = S.contents.map(c => contentRecordIdentity(c, accountMap));
        // 数据本身必须更新（否则状态陈旧），但没变化就别整表重画：轮询每 20s 一次，重建几千行会周期性卡死
        const changed = contentRowsSignature(next) !== contentRowsSignature(S.contents);
        S.contents = next;
        // 轮询重画后面不会再跑补链：没链接的行必须直接写「未自动获取」，否则会被重新标成永远转圈的「正在自动获取」
        if (changed) { renderContentTable(S.contents, { autoFilling: false }); updateContentSelection(); }
      }
    }
  } catch (e) {}
}

/* ================= 自动同步新账号身份 ================= */
const IDENTITY_SYNC_KEY = 'account-hub.pending-identity-sync.v1';

function normalizeAccountIdentity(account) {
  const name = String((account.platformProfile || {}).name || '').trim();
  return name ? { ...account, nickname: name, displayName: name } : account;
}

function canSyncAccountIdentity(account) {
  const platform = platformOf(account && account.platform);
  return platform.loginDetection !== 'manual' && (!platform.capabilities || platform.capabilities.autoLoginDetection !== false);
}

function persistIdentitySync() {
  // Remove stale jobs when a platform explicitly uses manual login confirmation.
  for (const id of Object.keys(S.identitySyncTasks)) {
    const account = S.accounts.find(a => a.id === id);
    if (account && !canSyncAccountIdentity(account)) delete S.identitySyncTasks[id];
  }
  try { localStorage.setItem(IDENTITY_SYNC_KEY, JSON.stringify(S.identitySyncTasks)); } catch (e) {}
}

function restoreIdentitySync() {
  try {
    const tasks = JSON.parse(localStorage.getItem(IDENTITY_SYNC_KEY) || '{}');
    if (tasks && typeof tasks === 'object' && !Array.isArray(tasks)) {
      for (const account of S.accounts) {
        if (!canSyncAccountIdentity(account)) continue;
        const task = tasks[account.id];
        if (task && typeof task === 'object') S.identitySyncTasks[account.id] = {
          attempts: Number(task.attempts) || 0, nextAttemptAt: 0,
          message: '等待登录后自动同步平台昵称与头像',
        };
      }
      persistIdentitySync();
    }
  } catch (e) {}
}

function queueIdentitySync(id) {
  if (!canSyncAccountIdentity(S.accounts.find(a => a.id === id))) {
    delete S.identitySyncTasks[id];
    persistIdentitySync();
    return;
  }
  S.identitySyncTasks[id] = { attempts: 0, nextAttemptAt: 0, message: '正在打开登录窗口，登录后自动同步昵称与头像' };
  persistIdentitySync();
}

function setIdentitySyncMessage(id, message, delay = 6000) {
  const task = S.identitySyncTasks[id];
  if (!task) return;
  Object.assign(task, { message, nextAttemptAt: Date.now() + delay });
  persistIdentitySync();
  if (S.view === 'accounts') renderAccounts();
}

async function syncPendingIdentities() {
  if (S.identitySyncBusy) return;
  S.identitySyncBusy = true;
  try {
    for (const id of Object.keys(S.identitySyncTasks)) {
      const task = S.identitySyncTasks[id];
      const account = S.accounts.find(a => a.id === id);
      if (!account || !canSyncAccountIdentity(account)) { delete S.identitySyncTasks[id]; persistIdentitySync(); continue; }
      if (task.nextAttemptAt > Date.now() || S.busy.has(id)) continue;
      if (!account.running) {
        setIdentitySyncMessage(id, '等待打开浏览器登录，打开后自动继续同步');
        continue;
      }
      // Profile DOM extraction may navigate: never run it over an active publish form.
      if (S.distBusy || (S.distJob && S.distJob.status === 'running' && (S.distJob.items || []).some(i => i.accountId === id))) continue;
      try {
        const result = await api('/api/accounts/' + encodeURIComponent(id) + '/login');
        if (handleAccountMergeResponse(result)) {
          await refreshSilently();
          continue;
        }
        if (!result.login || result.login.state !== 'logged_in') {
          setIdentitySyncMessage(id, '等待扫码登录，完成后自动同步昵称和头像');
          continue;
        }
        setIdentitySyncMessage(id, '已登录，正在同步平台昵称与头像…');
        const profile = await api('/api/accounts/' + encodeURIComponent(id) + '/profile', { method: 'POST', body: '{}' });
        if (handleAccountMergeResponse(profile)) {
          await refreshSilently();
          continue;
        }
        task.attempts++;
        await refreshSilently();
        if (profile.name && String(profile.name).trim() && profile.avatar) {
          delete S.identitySyncTasks[id];
          persistIdentitySync();
          if (S.view === 'accounts') renderAccounts();
          if (S.drawerId === id) openDrawer(id);
          toast('已自动同步平台昵称与头像：' + profile.name, 'ok');
        } else {
          setIdentitySyncMessage(id, profile.name ? '昵称已同步，头像暂未取得，正在自动重试' : '身份信息尚不完整，正在自动重试', Math.min(60000, 15000 * task.attempts));
        }
      } catch (e) {
        task.attempts++;
        setIdentitySyncMessage(id, '身份同步暂未完成，将自动重试：' + e.message, Math.min(60000, 15000 * task.attempts));
      }
    }
  } finally { S.identitySyncBusy = false; }
}

/* ================= 新建账号 ================= */
function openModal() {
  S.newPlatform = 'douyin';
  S.manualPlatformPicked = false;
  S.detectSeq++;
  clearTimeout(S.detectTimer);
  S.detectTimer = null;
  $('#fDetect').value = '';
  setDetectBadge('等待输入', '');
  $('#fGroup').value = '';
  $('#fNote').value = '';
  $('#fSeed').value = '';
  $('#fProxyServer').value = '';
  $('#fProxyUser').value = '';
  $('#fProxyPass').value = '';
  $('#fBrowserProvider').value = 'local';
  $('#newLocalBrowserFields').classList.remove('hidden');
  $('#newBitbrowserFields').classList.add('hidden');
  $('#newBitbrowserPicker').innerHTML = bitbrowserPicker();
  $('#platformPick').innerHTML = (S.meta ? S.meta.platforms : [])
    .map(
      (p) => `<div class="pp ${p.id === S.newPlatform ? 'active' : ''}" data-pp="${p.id}">
        <div class="pp-mark pp-mark-img">${platIcon(p, 26)}</div>
        <div class="pp-name">${esc(p.name)}</div>
        <div class="pp-role">${esc(p.role)}</div>
      </div>`
    )
    .join('');
  $('#modalMask').classList.remove('hidden');
}

function closeModal() {
  $('#modalMask').classList.add('hidden');
}

async function submitNewAccount() {
  const submit = $('#modalSubmit');
  if (submit.disabled) return;
  const usesBitbrowser = $('#fBrowserProvider').value === 'bitbrowser';
  const profileId = $('#newBitbrowserPicker .bb-profile-id').value.trim();
  if (usesBitbrowser && !profileId) {
    toast('请选择比特环境或填写环境 ID', 'warn');
    $('#newBitbrowserPicker .bb-profile-id').focus();
    return;
  }
  submit.disabled = true;
  const proxyServer = $('#fProxyServer').value.trim();
  const body = {
    platform: S.newPlatform,
    // Compatibility with an already-running older server; no user-entered name.
    nickname: platformOf(S.newPlatform).name || S.newPlatform,
    group: $('#fGroup').value.trim() || '默认分组',
    note: $('#fNote').value.trim(),
    seed: usesBitbrowser ? '' : $('#fSeed').value.trim(),
    proxy: !usesBitbrowser && proxyServer ? { server: proxyServer, username: $('#fProxyUser').value.trim(), password: $('#fProxyPass').value } : null,
  };
  if (usesBitbrowser) body.browserBinding = { provider: 'bitbrowser', profileId };
  try {
    const result = await api('/api/accounts', { method: 'POST', body: JSON.stringify(body) });
    closeModal();
    toast(canSyncAccountIdentity({ platform: body.platform })
      ? '账号已创建，正在打开登录窗口；登录后自动同步平台昵称和头像'
      : '账号已创建，正在打开平台窗口；请手动扫码登录，自动登录检测和昵称头像同步尚未接入', 'ok');
    await refreshSilently();
    setView('accounts');
    if (result.account && result.account.id) await actOpen(result.account.id);
  } catch (e) {
    toast('创建失败：' + e.message, 'err');
  } finally {
    submit.disabled = false;
  }
}

/* ================= 新建账号：自动识别平台 ================= */
function setDetectBadge(text, kind) {
  const el = $('#detectBadge');
  el.className = 'detect-badge' + (kind ? ' ' + kind : '');
  el.textContent = text;
}

function pickPlatform(id, manual) {
  S.newPlatform = id;
  if (manual) S.manualPlatformPicked = true;
  $$('#platformPick .pp').forEach((n) => n.classList.toggle('active', n.dataset.pp === id));
}

function normalizeConfidence(c) {
  if (typeof c === 'number' && isFinite(c)) return c > 1 ? c / 100 : c;
  const s = String(c || '').toLowerCase();
  if (s === 'high' || s === 'h') return 0.9;
  if (s === 'medium' || s === 'mid' || s === 'm') return 0.6;
  if (s === 'low' || s === 'l') return 0.3;
  const n = parseFloat(s);
  return isFinite(n) ? (n > 1 ? n / 100 : n) : 0;
}

function applyDetect(r) {
  const known = S.meta ? S.meta.platforms.some((p) => p.id === r.platform) : false;

  if (!known || r.matched === false) {
    setDetectBadge('未识别到平台，请手动选择', 'warn');
    return;
  }
  if (S.manualPlatformPicked) {
    setDetectBadge(`已手动选择：${platformOf(S.newPlatform).name}（未采纳自动识别）`, '');
    return;
  }
  pickPlatform(r.platform, false);
  const pname = platformOf(r.platform).name;
  const conf = normalizeConfidence(r.confidence);
  if (conf >= 0.75) setDetectBadge(`已识别：${pname}（高置信度）`, 'ok');
  else setDetectBadge(`可能是 ${pname}（请确认）`, 'warn');
}

async function detectPlatform(text) {
  const q = String(text || '').trim();
  const seq = ++S.detectSeq;
  if (!q) {
    setDetectBadge(S.manualPlatformPicked ? `已手动选择：${platformOf(S.newPlatform).name}` : '等待输入', '');
    return;
  }
  setDetectBadge('识别中…', '');
  try {
    const r = await api('/api/accounts/detect', { method: 'POST', body: JSON.stringify({ text: q }) });
    if (seq !== S.detectSeq) return; // 已有更新的输入，丢弃旧响应
    applyDetect(r);
  } catch (e) {
    if (seq !== S.detectSeq) return;
    setDetectBadge('识别失败，请手动选择平台', 'err');
  }
}

/* ================= 服务重启（左下角「⟳ 重启服务」） =================
 * 为什么不在服务端直接跑 重启.bat：那个脚本靠 netstat 找 5178 的 PID 再 taskkill /T，
 * 它由 node 拉起时自己也在同一棵进程树里，/T 会把脚本一起带走 —— 旧的杀掉、新的没人起。
 * 所以服务端只 spawn 一个独立窗口的脚本去等端口释放，再 node server.js（见 lib/service-control.js）。
 * 前端这里只做两件事：显示 PID（确认真的换了进程）+ 轮询等新进程接管。 */
let restartBusy = false;

/** 运行时长文案：遮罩里写秒，状态行里写「x 分钟」这种更好读的量级 */
function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 60) return s + ' 秒';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分钟';
  return Math.floor(s / 86400) + ' 天 ' + Math.floor((s % 86400) / 3600) + ' 小时';
}

/**
 * 轮询用的 fetch 选项：必须带超时。新进程还没监听时，有的内核会把连接吊到十几秒，
 * 一轮就把等待预算吃光，60 秒里其实只问了几次。AbortSignal.timeout 老内核没有，
 * 有才带，没有就退化成普通 fetch —— 绝不能因为缺这个 API 直接抛错。
 */
function pollFetchOptions() {
  const opt = { cache: 'no-store' };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    try { opt.signal = AbortSignal.timeout(3000); } catch (_) {}
  }
  return opt;
}

/** 拉一次服务状态；旧服务没有这个接口（404 HTML）时静默降级，不弹 toast */
async function pollServiceInfo() {
  const line = $('#serviceLine');
  try {
    const res = await fetch('/api/system/info?ts=' + Date.now(), pollFetchOptions());
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json || json.ok === false || !json.pid) throw new Error('服务状态无效');
    if (line) line.textContent = `PID ${json.pid} · 已运行 ${fmtUptime(json.uptimeSec)}`;
    return json;
  } catch (_) {
    if (line) line.textContent = '服务状态未知';
    return null;
  }
}

/** 重启遮罩用 DOM 现造：index.html 的结构不因为这个功能变动 */
function showRestartOverlay(port) {
  let overlay = document.querySelector('.restart-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'restart-overlay';
    const card = document.createElement('div');
    card.className = 'restart-card';
    const spinner = document.createElement('div');
    spinner.className = 'restart-spinner';
    const title = document.createElement('div');
    title.className = 'restart-title';
    const sub = document.createElement('div');
    sub.className = 'restart-sub';
    card.append(spinner, title, sub);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }
  overlay.querySelector('.restart-title').textContent = '正在重启服务…';
  // 端口不能写死 5178：AH_PORT 起的实例端口是别的，写死等于把用户指向错的地址
  overlay.querySelector('.restart-sub').textContent =
    '已关闭账号浏览器，正在等待新进程接管 127.0.0.1:' + (Number(port) || 5178) +
    '。新服务在后台运行，原来那个命令行窗口可以关掉。';
  return overlay;
}

/** 60 秒都没等到新进程：把遮罩变成「怎么办」的提示，别让用户对着转圈干等 */
function markRestartTimeout(overlay) {
  if (!overlay) return;
  const spinner = overlay.querySelector('.restart-spinner');
  if (spinner) spinner.remove();
  overlay.querySelector('.restart-title').textContent = '服务没有在 60 秒内回来';
  // 不能让用户去双击 重启.bat：它固定找 5178，AH_PORT 起的实例上会起错端口
  overlay.querySelector('.restart-sub').textContent = '请双击项目根目录的 启动.bat 重新启动服务，然后重新加载本页。';
  if (overlay.querySelector('[data-restart-reload]')) return;
  const btn = document.createElement('button');
  btn.className = 'btn btn-primary btn-sm';
  btn.dataset.restartReload = '1';
  btn.textContent = '重新加载';
  btn.addEventListener('click', () => location.reload());
  overlay.querySelector('.restart-card').appendChild(btn);
}

async function restartService(btn) {
  if (restartBusy) return;
  // 闸门必须在第一个 await 之前落下：双击时第二次点击是在 confirm 弹窗之前进来的，
  // 等 await 之后再置位等于没防住 —— 用户会收到两次「确认重启」并发出两个请求。
  restartBusy = true;
  const label = btn ? btn.textContent : '';
  let overlay = null;
  try {
    // 先看一眼有没有任务在跑：confirm 里必须说清楚会打断什么，不能等用户事后发现
    const before = await pollServiceInfo();
    const runningJobs = before ? Number(before.runningJobs) || 0 : 0;
    if (runningJobs > 0 && !confirm(`当前有 ${runningJobs} 个任务在跑，重启会中断，已打开的发布流程会失败。\n\n仍然重启服务？`)) return;
    if (!confirm('重启会关闭所有账号浏览器、中断进行中的发布，并短暂断连约 10 秒。\n\n确认重启服务？')) return;

    if (btn) { btn.disabled = true; btn.textContent = '重启中…'; }
    const r = await api('/api/system/restart', { method: 'POST', body: JSON.stringify({ confirm: true }) });
    const oldPid = r.pid || (before && before.pid) || null;
    overlay = showRestartOverlay(Number(r.port) || (before && before.port) || 5178);
    if (!oldPid) {
      // 拿不到旧 PID 就没法判断「这是新进程」，退化成固定等待，绝不把老进程当成新进程
      await new Promise((ok) => setTimeout(ok, 8000));
      location.reload();
      return;
    }
    let back = false;
    // 50 × 1.2 秒 ≈ 60 秒，和超时文案里的「60 秒」对齐
    for (let i = 0; i < 50; i++) {
      await new Promise((ok) => setTimeout(ok, 1200));
      try {
        const res = await fetch('/api/system/info?ts=' + Date.now(), pollFetchOptions());
        if (!res.ok) continue;
        const json = await res.json();
        if (json && json.ok !== false && json.pid && json.pid !== oldPid) { back = true; break; }
      } catch (_) {
        // 旧进程已关、新进程还没监听：这几轮就是网络错误，继续等
      }
    }
    if (back) { location.reload(); return; }
    markRestartTimeout(overlay);
    toast('服务没有在 60 秒内回来，请双击项目根目录的 启动.bat 重新启动服务，然后重新加载本页', 'err', 12000);
  } catch (e) {
    toast('重启失败：' + e.message, 'err', 8000);
  } finally {
    // 取消 confirm / 失败 / 成功 reload 都会走到这里，统一复位才不会有「点一次就再也点不动」
    restartBusy = false;
    // 成功那条路会 location.reload()，走到这里的都是失败：按钮必须能再点
    if (btn) { btn.disabled = false; btn.textContent = label || '⟳ 重启服务'; }
  }
}

function bindRestartService() {
  const btn = $('#btnRestartService');
  if (!btn) return;
  btn.addEventListener('click', () => { restartService(btn); });
  pollServiceInfo();
  setInterval(() => {
    // 页面在后台时跳过这一轮：没人看的状态行不值得占连接，也免得和重启轮询抢带宽
    if (document.hidden) return;
    pollServiceInfo();
  }, 60000);
}

/* ================= 事件绑定 ================= */
function bind() {
  document.addEventListener('click', e => {
    if (e.target.closest('[data-account-platform-settings]')) {
      e.preventDefault();
      showAccountPlatformSettings();
    }
  });
  window.addEventListener('proprietarychange', async () => {
    await loadProprietaryConfig();
    await refreshSilently();
    pruneDistAccountsForProprietary();
    if (S.view === 'distribute') { renderDistAccounts(); syncDistGuard(); }
  });
  document.addEventListener('click', e => {
    const button = e.target.closest('[data-platform-window]');
    if (button) openPlatformWindow(button.dataset.platformWindow, button.dataset.previewAccount);
  });
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => { if (b.dataset.view) setView(b.dataset.view); }));

  $('#btnNewAccount').addEventListener('click', openModal);
  // 爆款内容：点击行展开详情
  $('#topTable').addEventListener('click', (e) => {
    if (e.target.closest('[data-open-account]')) return; // 账号链接仍走抽屉
    const tr = e.target.closest('tr[data-content]');
    if (tr) openContentDetail(tr.dataset.content);
  });

  $('#topTable').addEventListener('keydown', (e) => {
    if (e.target.matches('tr[data-content]') && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openContentDetail(e.target.dataset.content);
    }
  });
  $('#detailClose').addEventListener('click', closeDetail);
  $('#detailMask').addEventListener('click', (e) => {
    if (e.target === $('#detailMask')) closeDetail();
  });
  // 详情里的动作
  $('#detailBody').addEventListener('click', async (e) => {
    const accLink = e.target.closest('[data-open-account]');
    if (accLink) {
      e.stopPropagation();
      closeDetail();
      openDrawer(accLink.dataset.openAccount);
      return;
    }
    const copy = e.target.closest('[data-copy-title]');
    if (copy) {
      const ok = await copyText(copy.dataset.copyTitle || '');
      toast(ok ? '标题已复制' : '复制失败，请手动选择', ok ? 'ok' : 'err');
      return;
    }
    const sh = e.target.closest('[data-share]');
    if (sh) {
      e.stopPropagation(); // document 上挂着同一个委托：这里拦下，保证一次点击只发一次请求
      await refreshShareLink(sh.dataset.share, sh, { reload: false });
    }
  });

  $('#modalClose').addEventListener('click', closeModal);
  $('#modalCancel').addEventListener('click', closeModal);
  $('#modalSubmit').addEventListener('click', submitNewAccount);
  $('#fBrowserProvider').addEventListener('change', () => {
    const usesBitbrowser = $('#fBrowserProvider').value === 'bitbrowser';
    $('#newBitbrowserFields').classList.toggle('hidden', !usesBitbrowser);
    $('#newLocalBrowserFields').classList.toggle('hidden', usesBitbrowser);
  });
  $('#modalMask').addEventListener('click', (e) => {
    if (e.target.id === 'modalMask') closeModal();
  });
  $('#platformPick').addEventListener('click', (e) => {
    const pp = e.target.closest('.pp');
    if (!pp) return;
    pickPlatform(pp.dataset.pp, true);
    setDetectBadge(`已手动选择：${platformOf(pp.dataset.pp).name}`, '');
  });

  // 账号名称/链接 → 自动识别平台（debounce 300ms）
  $('#fDetect').addEventListener('input', (e) => {
    const v = e.target.value;
    clearTimeout(S.detectTimer);
    S.detectTimer = setTimeout(() => detectPlatform(v), 300);
  });

  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#drawerMask').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#csvExportMask').classList.contains('hidden')) { closeCsvExport(); return; }
      closeDrawer();
      closeModal();
      closeDetail();
    }
  });

  // 总览时间范围
  $('#trendRange').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    S.days = Number(b.dataset.days);
    $$('#trendRange button').forEach((n) => n.classList.toggle('active', n === b));
    loadOverview();
  });

  // 全局搜索
  $('#globalSearch').addEventListener('input', (e) => {
    const v = e.target.value;
    if (S.view === 'content') {
      $('#contentSearch').value = v;
      // 内容页和 #contentSearch 走同一份 260ms debounce，别每敲一个字符就查一次几千条
      scheduleContentSearch();
    } else {
      if (S.view !== 'accounts') setView('accounts');
      S.accountQuery = v;
      $('#accountSearch').value = v;
      renderAccounts();
    }
  });

  $('#accountSearch').addEventListener('input', (e) => {
    S.accountQuery = e.target.value;
    renderAccounts();
  });

  $('#platformChips').addEventListener('click', (e) => {
    const c = e.target.closest('.chip');
    if (!c) return;
    S.platformFilter = c.dataset.platform;
    renderAccounts();
  });

  // 分组筛选：多选切换（「全部分组」清空选择），在跨平台分组视图内收窄账号
  $('#groupChips').addEventListener('click', (e) => {
    const c = e.target.closest('.chip');
    if (!c) return;
    toggleGroupFilter(c.dataset.group || '');
    renderAccounts();
  });

  // 同名跨平台分组：组头按钮 + 组内行内操作
  bindAccountGroupDrag();
  $('#ipGroups').addEventListener('click', (e) => {
    const ipBtn = e.target.closest('[data-ipact]');
    if (ipBtn) {
      const key = ipBtn.dataset.groupkey || '';
      const act = ipBtn.dataset.ipact;
      if (act === 'toggle') {
        S.ipCollapsed[key] = !isNameGroupCollapsed(key);
        renderAccounts();
        return;
      }
      if (act === 'pickgroup') {
        toggleGroupPick(key);
        return;
      }
      runGroupAction(key, act);
      return;
    }
    const b = e.target.closest('[data-act]');
    if (!b || !b.dataset.acc) return;
    const id = b.dataset.acc;
    const act = b.dataset.act;
    if (act === 'platform-settings') showAccountPlatformSettings();
    if (act === 'open') actOpen(id);
    if (act === 'creator') actOpen(id, 'creator');
    if (act === 'close') actClose(id);
    if (act === 'login') actLogin(id);
    if (act === 'collect') actCollect(id);
    if (act === 'detail') openDrawer(id);
  });

  $('#nameGroupDisplay').addEventListener('click', e => {
    const b = e.target.closest('[data-group-display]');
    if (!b) return;
    S.nameGroupDisplay = b.dataset.groupDisplay === 'detail' ? 'detail' : 'compact';
    S.ipCollapsed = {};
    try { localStorage.setItem(NAME_GROUP_DISPLAY_KEY, JSON.stringify(S.nameGroupDisplay)); } catch (e) {}
    renderAccounts();
  });

  $('#btnProbeAllIp').addEventListener('click', probeAllIps);

  // 登录态巡检：手动触发 / 暂停，顶部告警条点击跳账号页
  $('#btnWatchRun').addEventListener('click', runWatchNow);
  $('#btnWatchToggle').addEventListener('click', toggleWatch);
  $('#watchBar').addEventListener('click', (e) => {
    if (e.target.closest('[data-watch-go]')) setView('accounts');
  });

  // 平台同步关联关系：手工维护「源账号 → 目标账号」，分发时据此跳过目标账号
  $('#btnAssocAdd')?.addEventListener('click', addAssociation);
  $('#assocList')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-assoc-row]');
    if (!row) return;
    if (e.target.closest('[data-assoc-delete]')) deleteAssociation(row.dataset.assocRow);
  });
  $('#assocList')?.addEventListener('change', (e) => {
    const row = e.target.closest('[data-assoc-row]');
    if (!row || !e.target.matches('[data-assoc-toggle]')) return;
    toggleAssociation(row.dataset.assocRow, e.target.checked);
  });

  // 勾选账号：导出主页链接/复制链接的输入来源
  $('#ipGroups').addEventListener('change', (e) => {
    const box = e.target.closest('[data-pick]');
    if (!box) return;
    toggleAccountPick(box.dataset.pick, box.checked);
  });
  $('#btnExportHome').addEventListener('click', () => exportHomeLinks('csv'));
  $('#btnCopyHome').addEventListener('click', () => exportHomeLinks('copy'));
  $('#btnProbeHome').addEventListener('click', probeHomeLinks);
  $('#btnClearPick').addEventListener('click', clearAccountPick);

  // 抽屉内操作
  $('#drawer').addEventListener('submit', e => {
    const form = e.target.closest('[data-account-settings]');
    if (form) { e.preventDefault(); saveAccountSettings(form); }
  });
  $('#drawer').addEventListener('click', (e) => {
    const b = e.target.closest('[data-drawer]');
    if (!b || !S.drawerId) return;
    const act = b.dataset.drawer;
    const id = S.drawerId;
    if (act === 'platform-settings') { closeDrawer(); showAccountPlatformSettings(); }
    if (act === 'open') actOpen(id);
    if (act === 'creator') actOpen(id, 'creator');
    if (act === 'login-page') actOpen(id, 'login');
    if (act === 'close') actClose(id);
    if (act === 'collect') actCollect(id);
    if (act === 'login-refresh') actLoginRefresh(id);
    if (act === 'probe') actProbe(id);
    if (act === 'profile') actProfile(id);
    if (act === 'seed') actSeed(id);
    if (act === 'delete') actDelete(id);
    if (act === 'save-home') saveHomePage(id, ($('#homePageInput') || {}).value || '');
    if (act === 'probe-home') probeAccountHomeLink(id);
  });

  // Top 表格里点账号
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-open-account]');
    if (t) {
      openDrawer(t.dataset.openAccount);
    }
  });

  // 内容表：取视频号分享链接（浏览器真实请求，等价于点「分享」）
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-share]');
    if (!btn) return;
    await refreshShareLink(btn.dataset.share, btn);
  });

  $('#csvExportFields').addEventListener('change', updateCsvFields);
  $('#csvExportScopeGroup').addEventListener('change', e => {
    if (!csvExportState || e.target.name !== 'csvExportScope') return;
    csvExportState.scope = e.target.value;
    updateCsvFields();
  });
  $('#csvRefreshFirst').addEventListener('change', updateCsvFields);
  $('#csvCaptureScreenshots').addEventListener('change', updateCsvFields);
  $('#csvFieldsAll').addEventListener('click', () => { $$('#csvExportFields input').forEach(el => { el.checked = true; }); updateCsvFields(); });
  $('#csvFieldsNone').addEventListener('click', () => { $$('#csvExportFields input').forEach(el => { el.checked = false; }); updateCsvFields(); });
  $('#csvExportConfirm').addEventListener('click', confirmCsvExport);
  ['csvExportClose', 'csvExportCancel'].forEach(id => $('#' + id).addEventListener('click', closeCsvExport));
  $('#csvExportMask').addEventListener('click', e => { if (e.target.id === 'csvExportMask') closeCsvExport(); });
  $('#csvExportMask').addEventListener('keydown', e => {
    if (e.key !== 'Tab') return;
    const elements = $$('button:not(:disabled), input:not(:disabled)', $('#csvExportMask'));
    if (!elements.length) { e.preventDefault(); return; }
    const first = elements[0], last = elements[elements.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  $('#btnContentExport').addEventListener('click', () => exportContents(false));
  $('#btnContentExportSelected').addEventListener('click', () => exportContents(true));
  $('#btnContentDeleteLinkless').addEventListener('click', () => deleteLinklessContents([...S.contentSelected]));
  // 「清空勾选」在工具栏里、不在 #contentTable 内，所以委托绑在它的父容器上（只绑这一次）。
  // 空结果时它是唯一的取消入口：分页条连同「取消全选」都不渲染，表格里也没有行可点
  $('#contentSelectionHint').parentElement.addEventListener('click', e => {
    if (!e.target.closest('[data-content-clear-selection]')) return;
    S.contentSelected.clear();
    updateContentSelection();
  });
  $('#contentTable').addEventListener('change', e => {
    if (e.target.matches('[data-content-page-size]')) {
      // 每页条数：白名单校验后记忆，回到第 1 页（同一份结果，不重查接口）
      const size = Number(e.target.value);
      S.contentsPageSize = CONTENT_PAGE_SIZES.includes(size) ? size : CONTENT_PAGE_SIZE_DEFAULT;
      S.contentsPage = 1;
      try { localStorage.setItem(CONTENT_PAGE_SIZE_KEY, String(S.contentsPageSize)); } catch (err) { /* 隐私模式下忽略 */ }
      reRenderContentPage();
      // 新露出来的行还没补过分享链接：跟翻页一样补一次（内部有 S.contentsLinksPending 守卫，不会并发刷请求）
      fillContentLinksForPage();
      return;
    }
    const row = e.target.closest('[data-content-select]');
    if (row) {
      if (row.checked) S.contentSelected.add(row.dataset.contentSelect); else S.contentSelected.delete(row.dataset.contentSelect);
    } else if (e.target.id === 'selectAllContents') {
      // 表头全选 = 本页全选：只影响当前页的行，全量勾选仍可通过逐页勾选累积
      const pageIds = contentPageRows(S.contents).map(c => c.id);
      if (e.target.checked) pageIds.forEach(id => S.contentSelected.add(id));
      else pageIds.forEach(id => S.contentSelected.delete(id));
    } else return;
    updateContentSelection();
  });
  $('#contentTable').addEventListener('click', async e => {
    // 全选 / 取消全选当前结果（跨页勾选的一次性入口；表头复选框仍只作用于本页）
    const bulkBtn = e.target.closest('[data-content-select-all]');
    if (bulkBtn) {
      const allIds = S.contents.map(c => c.id);
      const allPicked = allIds.length > 0 && S.contentSelected.size >= allIds.length;
      S.contentSelected = allPicked ? new Set() : new Set(allIds);
      updateContentSelection(); // 内部会带上按钮文案与表头三态
      return;
    }
    const pageBtn = e.target.closest('[data-content-page]');
    if (pageBtn) {
      // 翻页只切前端切片，不重新请求 /api/contents
      const raw = pageBtn.dataset.contentPage;
      const target = raw === 'prev' ? S.contentsPage - 1 : raw === 'next' ? S.contentsPage + 1 : Number(raw);
      if (!Number.isFinite(target)) return;
      S.contentsPage = target; // 越界由 renderContentTable() 夹取
      reRenderContentPage();
      fillContentLinksForPage();
      return;
    }
    // 行内删除：只出现在没有作品/分享链接的记录上
    const deleteBtn = e.target.closest('[data-content-delete]');
    if (deleteBtn) {
      e.preventDefault();
      await deleteLinklessContents([deleteBtn.dataset.contentDelete]);
      return;
    }
    // 点作品/分享链接（或「三屏打开」按钮）：在账号自己的浏览器里同时开
    // 创作者中心后台 / 客户端前台 / 百度时间 三个窗口（后台只认该 profile 的登录 Cookie）。
    // 带修饰键时不动，交给浏览器原生行为——用本机浏览器打开这条链接本身。
    const panelsEntry = e.target.closest('[data-content-panels]');
    if (panelsEntry) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button > 0) return;
      e.preventDefault();
      await openContentPanels(panelsEntry.dataset.contentPanels);
      return;
    }
    const button = e.target.closest('[data-copy-link]');
    if (!button) return;
    const copied = await copyText(button.dataset.copyLink);
    toast(copied ? '链接已复制' : '复制失败，请选择链接文本手动复制', copied ? 'ok' : 'warn');
  });

  // Multiple account/platform choices: OR within each field, AND across fields.
  ['filterAccount', 'filterPlatform'].forEach(id => $('#' + id).addEventListener('change', e => {
    // 整组勾选（名称分组 / 自选分组 / 平台组）：一次性增删组内所有账号
    const groupKey = e.target.dataset.contentGroupSelect;
    if (groupKey) {
      const inGroup = S.contentAccountGroupIds[groupKey] || [];
      const eligible = contentPlatformAccounts().map(a => a.id);
      if (S.contentAccountIds === null) S.contentAccountIds = new Set(eligible);
      inGroup.forEach(accId => { if (e.target.checked) S.contentAccountIds.add(accId); else S.contentAccountIds.delete(accId); });
      reconcileContentFilters();
      renderContentFilters();
      loadContents();
      return;
    }
    const all = e.target.dataset.contentFilterAll;
    const kind = all || e.target.dataset.contentFilter;
    if (!kind) return;
    const key = kind === 'account' ? 'contentAccountIds' : 'contentPlatformIds';
    const options = kind === 'account' ? contentPlatformAccounts().map(a => a.id) : contentAvailablePlatforms().map(p => p.id);
    if (all) S[key] = e.target.checked ? null : new Set();
    else {
      if (S[key] === null) S[key] = new Set(options);
      if (e.target.checked) S[key].add(e.target.value); else S[key].delete(e.target.value);
    }
    reconcileContentFilters(kind === 'platform');
    renderContentFilters();
    loadContents();
  }));
  // 切换账号分组方式：只重排选项，不动已勾选的账号，不必重新查作品
  $('#filterAccount').addEventListener('click', e => {
    const modeBtn = e.target.closest('[data-account-group-mode]');
    if (!modeBtn) return;
    e.preventDefault();
    const mode = modeBtn.dataset.accountGroupMode;
    if (!CONTENT_ACCOUNT_MODES.includes(mode) || mode === S.contentAccountMode) return;
    S.contentAccountMode = mode;
    try { localStorage.setItem(CONTENT_ACCOUNT_MODE_KEY, JSON.stringify(mode)); } catch (err) { /* 隐私模式下忽略 */ }
    renderContentFilters();
  });
  // 按名称/分组查账号：只过滤选项，不动已勾选范围
  $('#accountGroupSearch').addEventListener('input', e => {
    S.contentAccountQuery = e.target.value || '';
    renderContentFilters();
  });

  // 表格维度显示：勾选=显示。隐藏走 hidden 属性，不重新请求数据、不重画表格
  renderContentColumnOptions();
  $('#filterColumns').addEventListener('change', e => {
    const col = e.target.dataset.contentColumn;
    if (col) { setContentColumnVisible(col, e.target.checked); return; }
    const group = e.target.dataset.contentColumnGroup;
    if (group) setContentColumnGroupVisibility(group, e.target.checked);
  });
  $('#btnContentColumnsAll').addEventListener('click', () => commitContentHiddenColumns(new Set()));

  document.addEventListener('click', e => {
    $$('.content-multiselect[open]').forEach(el => { if (!el.contains(e.target)) el.open = false; });
  });
  // 发布时间筛选：预设切换 / 自定义区间 / 清空，都要顺手刷新旁边的「实际生效区间」提示
  $('#filterRange').addEventListener('change', () => {
    syncContentDateUI();
    loadContents();
  });
  ['#contentDateFrom', '#contentDateTo'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('change', () => {
      syncContentDateUI();
      loadContents();
    });
  });
  const dateClear = $('#btnContentDateClear');
  if (dateClear) {
    dateClear.addEventListener('click', () => {
      // 清空 = 回到「全部时间」：只清两个框的话，下次同步又会用近 7 天兜底填回来
      $('#contentDateFrom').value = '';
      $('#contentDateTo').value = '';
      $('#filterRange').value = '0';
      syncContentDateUI();
      loadContents();
    });
  }
  syncContentDateUI();
  $('#contentSearch').addEventListener('input', scheduleContentSearch);
  const collectEngineSelect = $('#contentCollectEngine');
  if (collectEngineSelect) {
    collectEngineSelect.addEventListener('change', onCollectEngineChange);
  }

  // 到平台按需搜索：本地没有的历史作品，用关键词去平台逐页取（不落全量）
  $('#btnContentRefreshAll').addEventListener('click', refreshAllContents);
  $('#btnPlatformSearch').addEventListener('click', async () => {
    const targets = contentTargetAccounts();
    const q = $('#contentSearch').value.trim();
    if (!targets.length) return toast('请勾选要搜索的账号与平台', 'warn');
    if (!requireCurrentCollector(targets)) return;
    if (!q) return toast('请输入要搜索的关键词', 'warn');
    const btn = $('#btnPlatformSearch');
    btn.disabled = true;
    let done = 0;
    let succeeded = 0, matched = 0, fetched = 0;
    const failures = []; // { label:'平台 · 昵称', needLogin, reason }
    const partial = []; // 搜到了，但平台接口不支持翻页，覆盖范围有限
    const stat = $('#contentRefreshStatus');
    // 每个账号都要拉起自己的浏览器上下文（独立用户目录 = 独立进程），
    // 全部并发会把内存打爆，也容易触发平台风控。3 是实测安全上限。
    const SEARCH_CONCURRENCY = 3;
    // 限并发执行，结果按原顺序返回（单个任务抛错也转成失败项，不中断整批）
    async function mapWithLimit(items, limit, fn) {
      const out = new Array(items.length);
      let next = 0;
      const worker = async () => {
        while (next < items.length) {
          const i = next++;
          try {
            out[i] = await fn(items[i], i);
          } catch (e) {
            out[i] = { t: items[i], ok: false, needLogin: false, reason: e.message || '搜索失败' };
          }
        }
      };
      const size = Math.max(1, Math.min(limit, items.length));
      await Promise.all(Array.from({ length: size }, worker));
      return out;
    }
    try {
      const results = await mapWithLimit(targets, SEARCH_CONCURRENCY, async (t) => {
        btn.textContent = `搜索中 ${done}/${targets.length}`;
        if (stat) stat.textContent = `平台搜索「${q}」：已完成 ${done}/${targets.length}，正在搜 ${accountFailLabel(t)}…`;
        try {
          const r = await api('/api/accounts/' + encodeURIComponent(t.id) + '/fetch-search', { method: 'POST', body: JSON.stringify({ q }) });
          return { t, ok: true, r };
        } catch (e) {
          const p = e.payload || {};
          return { t, ok: false, needLogin: !!p.needLogin, reason: p.reason || p.error || e.message || '搜索失败' };
        } finally {
          done++;
        }
      });
      for (const x of results) {
        if (!x.ok) {
          failures.push({ label: accountFailLabel(x.t), needLogin: x.needLogin, reason: x.reason });
          continue;
        }
        succeeded++;
        matched += Number(x.r.matched) || 0;
        fetched += Number(x.r.fetched) || 0;
        if (x.r.partial) partial.push({ label: accountFailLabel(x.t), note: x.r.note || '搜索范围有限' });
      }
      const lost = failures.filter(f => f.needLogin);
      const other = failures.filter(f => !f.needLogin);
      const bits = [`成功 ${succeeded} 个账号`];
      if (failures.length) bits.push(`失败 ${failures.length} 个`);
      bits.push(`扫描 ${fetched} 条`, `命中 ${matched} 条`);
      // toast 短、状态行常驻：失效账号必须点名到「平台 · 昵称」，否则不知道该去哪个后台重新扫码
      const lines = [`平台搜索「${q}」：${bits.join(' · ')}`];
      if (lost.length) lines.push(`登录失效（${lost.length} 个，需打开对应平台窗口重新扫码）：${lost.map(f => `${f.label}（${f.reason}）`).join('、')}`);
      if (other.length) lines.push(`其他失败（${other.length} 个）：${other.map(f => `${f.label}（${f.reason}）`).join('、')}`);
      if (partial.length) lines.push(`覆盖范围有限（${partial.length} 个，平台接口不支持翻页，只搜了最近一页）：${partial.map(f => f.label).join('、')}`);
      if (stat) stat.textContent = lines.join('\n');
      const toastTail = lost.length
        ? `｜登录失效：${lost.slice(0, 2).map(f => f.label).join('、')}${lost.length > 2 ? ` 等 ${lost.length} 个` : ''}`
        : other.length
          ? `｜失败：${other.slice(0, 2).map(f => f.label).join('、')}${other.length > 2 ? ` 等 ${other.length} 个` : ''}`
          : '';
      toast(`平台搜索：${bits.join(' · ')}${toastTail}`, failures.length ? 'warn' : 'ok', failures.length ? 8000 : undefined);
      await loadContents();
    } finally { btn.disabled = false; btn.textContent = '到平台搜索'; }
  });

  $('#btnRefreshLogs').addEventListener('click', loadLogs);
  $('#btnBitbrowserSave').addEventListener('click', saveBitbrowserSettings);
  $('#btnBitbrowserHealth').addEventListener('click', checkBitbrowserConnection);
  document.addEventListener('click', e => {
    const profileButton = e.target.closest('[data-bb-action]');
    if (profileButton && !profileButton.disabled) {
      const picker = profileButton.closest('.bitbrowser-picker');
      const action = profileButton.dataset.bbAction;
      const page = Number(picker.dataset.page) || 0;
      loadBitbrowserProfiles(picker, action === 'prev' ? Math.max(0, page - 1) : action === 'next' ? page + 1 : 0);
      return;
    }
    const accountButton = e.target.closest('[data-bb-account]');
    if (accountButton && !accountButton.disabled) {
      changeBitbrowserBinding(accountButton.closest('.bitbrowser-account'), accountButton.dataset.bbAccount);
      return;
    }
    if (e.target.closest('[data-bb-settings]')) {
      closeDrawer();
      setView('settings');
    }
  });
  document.addEventListener('change', e => {
    if (e.target.matches('.bb-profiles') && e.target.value) {
      $('.bb-profile-id', e.target.closest('.bitbrowser-picker')).value = e.target.value;
    }
  });

  /* ---- 一键分发 ---- */
  $('#btnDistRefresh').addEventListener('click', refreshDistribute);
  $('#btnDistPreview').addEventListener('click', previewDistribute);
  $('#btnDistRun').addEventListener('click', runDistribute);
  // 专有平台（星车场）总开关：写回服务端后重筛账号，已选里的专有账号会被自动清掉
  const propSwitch = $('#distProprietary');
  if (propSwitch) {
    propSwitch.addEventListener('change', (e) => setProprietaryEnabled(e.currentTarget.checked));
  }

  $('#distModes').addEventListener('change', (e) => {
    const card = e.target.closest('.mode-card');
    if (!card || !card.dataset.goal) return;
    setDistGoal(card.dataset.goal);
  });


  // 内容类型：视频 / 图文
  $('#distTypes').addEventListener('change', (e) => {
    if (e.target.name !== 'distType') return;
    applyDistType(e.target.value);
  });

  // 拖拽上传：视频 / 图片 / .md .txt
  setupDistDrop();
  // 封面区的独立投放：只接图片，且会截断冒泡，不改动外层判定
  setupCoverDrop();
  setupDistMediaPreviews();
  setupArticleImagePicker();
  ensureDistArticleEditor();
  $('#distImportWord')?.addEventListener('click', () => openFilePicker('#distWordFile', { label: 'Word 文档' }));
  $('#distWordFile')?.addEventListener('change', async event => { await importArticleWord(event.target.files[0]); event.target.value = ''; });
  $('#distPasteArticle')?.addEventListener('click', async () => {
    const selection = captureDistArticleSelection();
    try { await insertArticleImport(await ArticleImport.readClipboard(), selection); }
    catch (error) { articleImportNotice(error.message + ' 可在正文框内按 Ctrl+V 重试。', true); (S.distType === 'article' ? $('#distArticlePreview') : $('#distDesc')).focus(); }
  });
  const pasteArticle = event => {
    if (!['article', 'imageText'].includes(S.distType) || !event.clipboardData) return;
    const data = event.clipboardData, html = data.getData('text/html'), text = data.getData('text/plain'), rtf = data.getData('text/rtf'), files = Array.from(data.files || []);
    if (S.distType !== 'article' && !html && !files.some(file => /^image\//.test(file.type)) && !/\\pict\b/.test(rtf || '')) return;
    event.preventDefault();
    const selection = captureDistArticleSelection();
    if (distArticleImportBusy) return;
    distArticleImportBusy = true; syncDistGuard();
    ArticleImport.fromClipboard({ files, getData: type => type === 'text/html' ? html : type === 'text/plain' ? text : type === 'text/rtf' ? rtf : '' })
      .then(result => insertArticleImport(result, selection)).catch(error => articleImportNotice(error.message, true))
      .finally(() => { distArticleImportBusy = false; syncDistGuard(); });
  };
  $('#distDesc').addEventListener('paste', pasteArticle);
  $('#distArticlePreview').addEventListener('paste', pasteArticle);

  // 内容变化时自动重新适配。
  ['#distTitle', '#distDesc', '#distTopics'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('input', scheduleAutoPreview);
  });
  // 选文件后刷新文件名、重跑规格校验、刷新守卫状态
  // 封面 >10MB 时先在前端压到 10MB 以内再写回对应槽（写回那次 change 由 coverWriteBack 跳过压缩）
  $('#distVideo').addEventListener('change', async () => {
    const f = $('#distVideo').files[0] || null;
    refreshDistMediaPreview('video');
    $('#distVideoName').textContent = f ? f.name + ' · ' + (f.size / 1048576).toFixed(1) + ' MB' : '';
    $('#distFileState').textContent = f
      ? `${f.name}（${fmtSize(f.size) || '未知大小'}）`
      : '未选择视频';
    await refreshMediaCheck();
    notifyCoverGuidance();
    scheduleAutoPreview();
  });

  COVER_SLOTS.forEach((slot) => {
    const el = coverInput(slot);
    if (!el) return;
    el.addEventListener('change', async () => {
      const f = el.files ? el.files[0] || null : null;
      // 触发瞬间的快照：true 表示这次是压缩结果写回 input 引起的那一次
      const isWriteBack = coverWriteBack;
      if (!f) coverNotes[slot] = '';
      refreshDistMediaPreview(slot);
      if (!isWriteBack) {
        coverNotes[slot] = '';
        coverPickSeq += 1; // 每次新选择都换序号，作废还在跑的旧压缩
        if (await shrinkCoverInput(slot, el, f)) {
          return; // 已写回：文本、校验、预览都由写回那次 change 完成
        }
      }
      S.coversMeta[slot] = await probeImageFile(f);
      syncPrimaryCover();
      renderCoverPanel();
      // 只放了竖版而平台要横版时，现场裁一张横版补上（本地识图取景）
      await autoFillMissingCover();
      await refreshMediaCheck();
      notifyCoverGuidance();
      scheduleAutoPreview();
    });
  });

  $('#distImages').addEventListener('change', () => {
    const chosen = Array.from($('#distImages').files || []);
    const files = S.distType === 'article' && chosen.length
      ? [...new Set(distImageFiles.concat(chosen))].slice(0, 20)
      : chosen.slice(0, 20);
    if (chosen.length > 20 || (S.distType === 'article' && distImageFiles.length + chosen.filter(file => !distImageFiles.includes(file)).length > 20)) toast('每篇最多保留 20 张图片，请核对下方配图顺序。', 'warn');
    distImageFiles = files;
    const dt = new DataTransfer();
    files.forEach(file => dt.items.add(file));
    $('#distImages').files = dt.files;
    if (S.distType === 'article') ensureDistArticleEditor()?.syncFiles(files);
    const total = files.reduce((s, f) => s + f.size, 0);
    $('#distImagesName').textContent = files.length
      ? `已选 ${files.length} 张 · 合计 ${(total / 1048576).toFixed(1)} MB`
      : '';
    refreshDistImagesPreview();
    applyDistType(S.distType === 'article' ? 'article' : 'imageText');
    scheduleAutoPreview();
  });
  $('#distImagesPreview')?.addEventListener('click', event => {
    const remove = event.target.closest('[data-remove-dist-image]');
    if (!remove) return;
    const index = Number(remove.dataset.removeDistImage);
    setInputFiles('#distImages', Array.from($('#distImages').files || []).filter((file, i) => i !== index));
  });
  /* 整块选择区都能点开选择框。
     以前只有原生「选择文件」按钮那一小块热区，点在标签文案、虚线框留白、文件名上
     全都毫无反应——用户看到的就是"点了添加图片，文件管理器没出来"。
     这里只兜底"没点到任何原生控件"的空白点击，输入框/标签自己的点击不动（避免一次点击弹两次）。 */
  [
    ['#distImageBox', '#distImages', '图片'],
    ['#distVideoBox', '#distVideo', '视频'],
  ].forEach(([box, sel, label]) => {
    $(box)?.addEventListener('click', (event) => {
      if (event.target.closest('input, label, button, a, video, #distImagesPreview, #distVideoPreview')) return;
      openFilePicker(sel, { label, quiet: true });
    });
  });

  SchedulePicker.init(document, syncDistGuard);

  $('#distAccounts').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-acc], input[data-dist-group-select]');
    if (!cb) return;
    const ids = cb.hasAttribute('data-dist-group-select')
      ? $$('input[data-acc]', cb.closest('.dist-acc-group')).map(input => input.dataset.acc)
      : [cb.dataset.acc];
    const set = new Set(S.distAccountIds);
    ids.forEach(id => cb.checked ? set.add(id) : set.delete(id));
    S.distAccountIds = Array.from(set);
    distAccountSelectionChanged();
  });

  $('#btnDistAll').addEventListener('click', () => {
    S.distAccountIds = [...new Set([...S.distAccountIds, ...filteredDistAccounts().map(a => a.id)])];
    distAccountSelectionChanged();
  });
  $('#btnDistNone').addEventListener('click', () => {
    S.distAccountIds = [];
    distAccountSelectionChanged();
  });
  $$('[data-dist-account-mode]').forEach(button => button.addEventListener('click', () => {
    S.distAccountMode = button.dataset.distAccountMode;
    renderDistAccounts();
  }));
  $('#distAccountSearch').addEventListener('input', e => {
    S.distAccountQuery = e.target.value;
    renderDistAccounts();
  });
  const bindDistAccountDim = (selector, key, dataKey) => {
    $(selector).addEventListener('click', (event) => {
      const chip = event.target.closest(`[${dataKey}]`);
      if (!chip) return;
      const value = chip.getAttribute(dataKey);
      // 点「全部组别 / 全部平台」= 清空该维度；其余 chip 多选切换
      if (!value) S[key] = [];
      else {
        const next = new Set(S[key]);
        if (next.has(value)) next.delete(value); else next.add(value);
        S[key] = [...next];
      }
      renderDistAccounts();
      // chips 会随渲染重建，把键盘焦点还给刚点的那个
      const again = $$(`${selector} [${dataKey}]`).find(el => el.getAttribute(dataKey) === value);
      if (again) again.focus({ preventScroll: true });
    });
  };
  bindDistAccountDim('#distGroupChips', 'distAccountGroups', 'data-dist-group');
  bindDistAccountDim('#distPlatformChips', 'distAccountPlatforms', 'data-dist-platform');
  $('#distAccountsPicked').addEventListener('change', e => {
    S.distAccountsPicked = e.target.checked;
    renderDistAccounts();
  });
  $('#btnDistResetFilters').addEventListener('click', () => {
    resetDistAccountFilters();
    renderDistAccounts();
  });

  // 注意：视频/封面的 change 只在上面那一处统一处理（探测 + 校验 + 守卫），这里不再重复绑定
  $('#distTitle').addEventListener('input', syncDistGuard);

  // 预览卡片：展开/收起长正文
  $('#distPreview').addEventListener('click', async (e) => {
    // 展开/收起长正文
    const b = e.target.closest('[data-expand]');
    if (b) {
      const t = document.getElementById(b.dataset.expand);
      if (!t) return;
      const clamped = t.classList.toggle('clamp');
      b.textContent = clamped ? '展开全文' : '收起';
      return;
    }
    // 分平台微调：打开/收起编辑区（展开状态记在 S 里，重渲染后不折叠）
    const tg = e.target.closest('[data-ov-toggle]');
    if (tg) {
      const box = document.getElementById('ov-' + tg.dataset.ovToggle);
      if (box) {
        box.classList.toggle('hidden');
        S.distOverridesOpen[tg.dataset.ovToggle] = !box.classList.contains('hidden');
      }
      return;
    }
    // 保存微调
    const save = e.target.closest('[data-ov-save]');
    if (save) {
      const pid = save.dataset.ovSave;
      const box = document.getElementById('ov-' + pid);
      if (!box) return;
      const title = box.querySelector('[data-ov-field="title"]').value.trim();
      const desc = box.querySelector('[data-ov-field="desc"]').value;
      const topics = box.querySelector('[data-ov-field="topics"]').value.trim();
      const row = {};
      if (title) row.title = title;
      if (desc) row.desc = desc;
      if (topics) row.topics = topics.split(/[,，\s]+/).filter(Boolean);
      if (Object.keys(row).length) S.distOverrides[pid] = row;
      else delete S.distOverrides[pid];
      toast(Object.keys(row).length ? '已保存该平台微调，正在重新适配…' : '已清除该平台微调', 'ok');
      await previewDistribute(true);
      return;
    }
    // 清除微调
    const clear = e.target.closest('[data-ov-clear]');
    if (clear) {
      delete S.distOverrides[clear.dataset.ovClear];
      toast('已清除该平台微调，正在重新适配…', 'ok');
      await previewDistribute(true);
    }
  });

  // 分平台微调：边打字边落盘到 S.distOverrides，避免轮询重渲染把未保存的输入清掉
  // 这里只写状态，不重新适配（重新渲染会打断输入）；真正生效仍走「保存并重新适配」
  $('#distPreview').addEventListener('input', (e) => {
    const field = e.target.closest('[data-ov-field]');
    if (!field) return;
    const box = field.closest('.dist-override');
    if (!box || !box.id || box.id.indexOf('ov-') !== 0) return;
    const pid = box.id.slice(3);
    const row = { ...(S.distOverrides[pid] || {}) };
    const kind = field.dataset.ovField;
    if (kind === 'topics') {
      const list = String(field.value || '').split(/[,，\s]+/).filter(Boolean);
      if (list.length) row.topics = list;
      else delete row.topics;
    } else {
      const text = String(field.value || '').trim();
      if (text) row[kind] = text;
      else delete row[kind];
    }
    if (Object.keys(row).length) S.distOverrides[pid] = row;
    else delete S.distOverrides[pid];
  });

  // 任务表格：展开步骤 / 重试单个账号 / 人工确认已完成 / 自校验报告 / 立即回查
  ['distJobTable', 'historyJobTable'].forEach(id => $('#' + id).addEventListener('click', (e) => {
    const takeover = e.target.closest('[data-takeover]');
    if (takeover) { takeoverDistItem(takeover); return; }
    const s = e.target.closest('[data-steps]');
    if (s) {
      const row = document.getElementById(s.dataset.steps);
      if (!row) return;
      const willOpen = row.classList.contains('hidden');
      row.classList.toggle('hidden', !willOpen);
      s.textContent = `${s.dataset.count || ''} 步 ${willOpen ? '▴' : '▾'}`;
      s.classList.toggle('active', willOpen);
      return;
    }
    const valBtn = e.target.closest('[data-validation]');
    if (valBtn) {
      openValidationReport(valBtn.dataset.validation);
      return;
    }
    const recheck = e.target.closest('[data-recheck]');
    if (recheck) {
      recheckDistItem(recheck.dataset.recheck, recheck);
      return;
    }
    const confirmed = e.target.closest('[data-confirm]');
    if (confirmed) {
      confirmDistItem(confirmed.dataset.confirm);
      return;
    }
    const b = e.target.closest('[data-retry]');
    if (!b) return;
    retryDistItem(b.dataset.retry);
  }));

  // 自校验报告弹层：关闭 / 重新自检 / 点遮罩关闭
  $('#validationClose')?.addEventListener('click', closeValidation);
  $('#btnValidationClose')?.addEventListener('click', closeValidation);
  $('#validationMask')?.addEventListener('click', (e) => {
    if (e.target === $('#validationMask')) closeValidation();
  });
  $('#btnValidationRecheck')?.addEventListener('click', (e) => {
    recheckDistItem(e.currentTarget.dataset.validationAccount || S.validationAccountId, e.currentTarget);
  });

  // 任务历史：加载详情 / 删除单条记录
  $('#distHistory').addEventListener('click', (e) => {
    const del = e.target.closest('[data-job-del]');
    if (del) {
      e.preventDefault();
      e.stopPropagation();
      deleteDistJob(del.dataset.jobDel);
      return;
    }
    const row = e.target.closest('.job-row');
    if (!row) return;
    loadDistJob(row.dataset.job, true, true);
  });
  $('#btnDistHistory').addEventListener('click', loadDistHistory);
  $('#btnDistHistoryClear').addEventListener('click', clearFinishedDistJobs);
  const purgeVoidBtn = $('#btnDistPurgeVoid');
  purgeVoidBtn.addEventListener('click', () => purgeVoidJobs(purgeVoidBtn));

  $('#btnPurgeDemo').addEventListener('click', async () => {
    if (!confirm('将删除所有「示例数据」账号及其浏览器目录，真实账号保留。\n\n确认继续？')) return;
    try {
      const r = await api('/api/demo/purge', { method: 'POST', body: '{}' });
      toast(`已清理示例账号 ${r.removedAccounts} 个，保留 ${r.kept} 个真实账号`, 'ok');
      await refreshSilently();
      loadOverview();
      setView('accounts');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $('#btnResetDemo').addEventListener('click', async () => {
    if (!confirm('将删除全部账号（含真实账号）及其浏览器配置目录（Cookie / 缓存 / 登录态），不可恢复。\n\n确认继续？')) return;
    try {
      await api('/api/demo/reset', { method: 'POST', body: '{}' });
      toast('已清空，界面可重新创建账号', 'ok');
      await refreshSilently();
      loadOverview();
      setView('accounts');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  bindRestartService();

  window.addEventListener('resize', () => {
    if (S.view === 'overview' && S.analytics) renderTrend(S.analytics.series);
  });
}

/* ================= 启动 ================= */
(async function init() {
  // 清理旧版自动保存的分发草稿。
  try { localStorage.removeItem('ah_dist_draft_v1'); } catch (e) {}
  try {
    S.meta = await api('/api/meta');
    syncContentCollectEngineUI();
    $('#engineInfo').innerHTML = S.meta.engine
      ? `内核：${esc(S.meta.engine.kind)} · ${esc(S.meta.engine.fullVersion || '启动时检测版本')}<br/>端口：127.0.0.1:5178`
      : '未找到浏览器内核';
    await loadAccounts();
    loadWatch({ silent: true });
    refreshStageDefs(); // 阶段定义（不阻塞首屏，失败退回 id 显示）
    restoreIdentitySync();
    bind();
    setView(location.hash === '#accounts' ? 'accounts' : 'overview');
    if (location.hash === '#accounts') $('#accountPlatformSettings').open = true;
    syncPendingIdentities();
    // 关闭/离开控制台页面 = 这一轮发布结束：告诉服务端归档分界线，供腾讯文档同步使用
    const notifyClose = () => {
      try {
        const body = new Blob([JSON.stringify({ at: Date.now() })], { type: 'application/json' });
        if (!(navigator.sendBeacon && navigator.sendBeacon('/api/tencent-sync/close', body))) {
          fetch('/api/tencent-sync/close', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ at: Date.now() }),
            keepalive: true,
          });
        }
      } catch (e) {}
    };
    window.addEventListener('pagehide', notifyClose);
    // Continue pending identity sync even when another console page is selected.
    setInterval(async () => {
      // 页面在后台时不做任何轮询：既省资源，也避免用户切回来时看到一次巨大的重绘抖动
      if (document.visibilityState !== 'visible') return;
      if (S.identityPollBusy) return;
      S.identityPollBusy = true;
      try {
        if (S.view === 'accounts' || S.view === 'overview' || Object.keys(S.identitySyncTasks).length) await refreshSilently();
        await syncPendingIdentities();
        if (S.view === 'content') await refreshRecordedContents();
      } finally { S.identityPollBusy = false; }
    }, 20000);
  } catch (e) {
    document.body.innerHTML = `<div style="padding:40px;font-family:sans-serif">初始化失败：${esc(e.message)}<br/>请确认服务已启动：node server.js</div>`;
  }
})();
