'use strict';
// 「内容与流量」里点一条作品的链接，在**账号自己的浏览器**里同时开三个窗口：
//   ① 创作者中心后台（这个平台的作品管理页）
//   ② 客户端前台（这条作品的公开页）
//   ③ 百度时间（百度搜索「北京时间校准」，页面顶部就是实时时钟）
//
// 为什么必须用账号浏览器：创作者后台只认该账号 profile 里的登录 Cookie，
// 把链接复制到用户本机的 Chrome/Edge 打开，看到的永远是登录页。
//
// 口径约定：
//   - 后台地址只在这里解析一次，前端不自己拼 URL（同 server.js 的 PROPRIETARY_LINKS）。
//   - 不推导「作品详情页」：各平台详情页没有公开规则，猜出来的地址只会把用户丢进 404。
//     能确定的只有「这个平台的作品管理页」，所以后台窗口开在那里，用户自己点进这一条。
//   - 发布/上传表单页不算后台入口（小红书的 contentUrl 就是 /publish/publish，微博的是
//     /upload/channel），打开表单页等于把用户丢进「发新作品」，一律退回创作者中心首页。

const { getPlatform } = require('./platforms');

const LABELS = { backend: '创作者中心后台', front: '客户端前台', baidu: '百度时间' };
// 面板的固定顺序：也是窗口槽位与返回顺序。
const PANEL_ORDER = ['backend', 'front', 'baidu'];
// 发布/上传/编辑表单页。注意 bilibili 的 /platform/upload-manager/article 是作品管理页
// （upload-manager 是栏目名，不含独立的 upload 路径段），小红书 /new/note-manager 里的 new
// 同样不能进黑名单，所以只认整段 upload|publish|create|editor|draft。
const FORM_PAGE = /(?:^|\/)(?:upload|publish|create|editor|draft)(?=\/|$)/i;

function httpUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch (error) {
    return '';
  }
}

function isFormPage(value) {
  try {
    const url = new URL(value);
    return FORM_PAGE.test(url.pathname);
  } catch (error) {
    return true;
  }
}

// 采集适配器里登录实测过的作品列表页（只有 page 模式才有），比平台配置的 contentUrl 更可靠。
function pageAdapter(platformId) {
  try {
    const adapter = require('./collect').ADAPTERS[platformId];
    return adapter && adapter.mode === 'page' ? adapter : null;
  } catch (error) {
    return null;
  }
}

// 创作者中心后台地址：实测列表页 > 平台 contentUrl > 创作者中心首页 > 登录页。
function backendUrl(platformId) {
  const platform = getPlatform(platformId) || {};
  const adapter = pageAdapter(platformId);
  const candidates = (adapter ? [...(adapter.pageUrls || []), adapter.pageUrl] : [])
    .concat([platform.contentUrl, platform.homeUrl, platform.loginUrl]);
  for (const candidate of candidates) {
    const url = httpUrl(candidate);
    if (url && !isFormPage(url)) return url;
  }
  return '';
}

// 客户端前台：作品链接优先，没有就退回分享链接。
function frontUrl(content) {
  return httpUrl(content && content.url) || httpUrl(content && content.shareUrl);
}

// 百度时间：固定搜「北京时间校准」，百度结果页顶部会渲染实时时钟卡片
// （中国北京时间 UTC+8、日期、日出日落）。是固定页面，与作品内容无关。
const BAIDU_TIME_URL = 'https://www.baidu.com/s?ie=utf-8&wd=' + encodeURIComponent('北京时间校准');

function baiduTimeUrl() {
  return BAIDU_TIME_URL;
}

function panelUrl(key, content, platformId) {
  if (key === 'backend') return backendUrl(platformId);
  if (key === 'front') return frontUrl(content);
  return baiduTimeUrl();
}

// 三块面板的完整计划；打不开的那块带上原因，让前端能一次性告诉用户哪块缺什么。
function planPanels({ content, account } = {}) {
  const platformId = (account && account.platform) || (content && content.platform) || '';
  const reasons = {
    backend: '这个平台没有可以打开的作品管理页',
    front: '这条作品还没有前台链接（作品链接与分享链接都为空）',
  };
  return PANEL_ORDER.map(key => {
    const url = panelUrl(key, content, platformId);
    return { key, label: LABELS[key], url, error: url ? '' : reasons[key] };
  });
}

// 三个窗口的槽位（逻辑像素矩形）：后台占左半屏整高（后台页面最密，需要宽度），
// 前台和百度上下叠在右半屏。用户随时能拖，这里只保证「一开就在该在的位置」。
function panelSlots(area) {
  const left = Math.round(Number(area.left));
  const top = Math.round(Number(area.top));
  const width = Math.round(Number(area.width));
  const height = Math.round(Number(area.height));
  const halfWidth = Math.floor(width / 2);
  const halfHeight = Math.floor(height / 2);
  return {
    backend: { left, top, width: halfWidth, height },
    front: { left: left + halfWidth, top, width: width - halfWidth, height: halfHeight },
    baidu: { left: left + halfWidth, top: top + halfHeight, width: width - halfWidth, height: height - halfHeight },
  };
}

// 显示器信息读不到就退回「不摆位」——窗口照样开，只是按浏览器默认位置层叠。
async function slotsFor(display, keys) {
  try {
    const screen = await display.target('primary');
    const area = screen && screen.workArea;
    if (!area || ![area.left, area.top, area.width, area.height].every(Number.isFinite)) return {};
    const slots = panelSlots(area);
    return Object.fromEntries(keys.filter(key => slots[key]).map(key => [key, slots[key]]));
  } catch (error) {
    return {};
  }
}

function summarize(panel, opened) {
  return {
    key: panel.key,
    label: panel.label,
    url: panel.url || '',
    ok: !!(opened && opened.ok),
    error: opened ? (opened.error || '') : (panel.error || ''),
  };
}

// 每个账号最多保留这三块窗口：再点别的作品时把已有窗口导航过去，而不是继续堆新窗口。
const panelWindows = new Map();

// 只有还活着、且仍属于同一个账号浏览器的页面才能复用。
function livePage(page, context) {
  if (!page || !context) return null;
  try {
    if (page.isClosed()) return null;
    if (page.context() !== context) return null;
    return page;
  } catch (error) {
    return null;
  }
}

function sameUrl(page, url) {
  try {
    return page.url() === url;
  } catch (error) {
    return false;
  }
}

/**
 * 在账号浏览器里打开三块面板。
 * @param {{content: object, account: object, deps?: {open?: Function, display?: object}}} options
 * deps 只为测试注入，生产路径直接用 browser / browser-display。
 */
async function revealContentPanels({ content, account, deps = {} } = {}) {
  const plan = planPanels({ content, account });
  const ready = plan.filter(panel => panel.url);
  if (!ready.length) {
    return { ok: false, status: 409, opened: 0, total: 0, panels: plan.map(panel => summarize(panel)),
      error: plan.map(panel => panel.label + '：' + panel.error).join('；') };
  }
  const openAccountBrowser = deps.open || require('./browser').open;
  const display = deps.display || require('./browser-display');
  // manualAccess：这是用户自己点的动作，账号被自动任务占着也要让窗口开出来。
  let session;
  try {
    session = await openAccountBrowser(account, { headless: false, bringToFront: false, manualAccess: true });
  } catch (error) {
    const reason = '打开账号浏览器失败：' + (error.message || error);
    return {
      ok: false, status: 502, opened: 0, total: plan.length, reused: false, error: reason,
      panels: plan.map(panel => summarize(panel, { ok: false, error: reason })),
    };
  }
  const context = session.context;
  const slots = await slotsFor(display, ready.map(panel => panel.key));
  // 同一个账号复用上次的三块窗口：重复点同一件作品只刷新内容，换作品时把窗口导航过去。
  const known = panelWindows.get(account.id) || {};
  const keep = {};
  const results = new Map();
  // 浏览器刚启动时已经有一个空白窗口：直接拿它当第一块，否则会多出一个空窗口。
  let spare = !session.reused && session.page && !session.page.isClosed() ? session.page : null;
  for (const panel of ready) {
    const previous = livePage(known[panel.key], context);
    try {
      let page;
      if (previous) {
        page = previous;
        if (!sameUrl(page, panel.url)) await page.goto(panel.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      } else if (spare) {
        page = spare;
        spare = null;
        if (slots[panel.key]) await display.setBounds(context, page, slots[panel.key]).catch(() => {});
        await page.goto(panel.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      } else {
        page = await display.openWindow(context, { url: panel.url, bounds: slots[panel.key] });
      }
      keep[panel.key] = page;
      results.set(panel.key, summarize(panel, { ok: true }));
    } catch (error) {
      results.set(panel.key, summarize(panel, { ok: false, error: error.message || String(error) }));
    }
  }
  if (spare && !spare.isClosed()) { await spare.close().catch(() => {}); spare = null; }
  if (Object.keys(keep).length) panelWindows.set(account.id, keep);
  else panelWindows.delete(account.id);
  // 三个窗口一起提到前面（倒序抬升，最后抬的是创作者中心后台：它是最常用的起点）。
  for (const panel of [...ready].reverse()) {
    const page = keep[panel.key];
    if (page && !page.isClosed()) await page.bringToFront().catch(() => {});
  }
  const panels = plan.map(panel => results.get(panel.key) || summarize(panel));
  const opened = panels.filter(panel => panel.ok);
  return {
    ok: opened.length > 0,
    status: opened.length ? 200 : 502,
    opened: opened.length,
    total: panels.length,
    panels,
    reused: !!session.reused,
    error: opened.length ? '' : panels.map(panel => panel.label + '：' + (panel.error || '未打开')).join('；'),
  };
}

module.exports = { revealContentPanels, planPanels, panelSlots, backendUrl, frontUrl, baiduTimeUrl, isFormPage, PANEL_ORDER };
