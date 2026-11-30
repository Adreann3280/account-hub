'use strict';
// Isolated fixtures: no live account, no real window and no platform is touched here.
// The browser layer is injected through deps, so this suite stays in the fast group.
const assert = require('node:assert/strict');
const express = require('express');
const panels = require('../lib/content-panels');
const { installContentPanelRoutes } = require('../lib/content-panel-routes');

const TIME_URL = 'https://www.baidu.com/s?ie=utf-8&wd=' + encodeURIComponent('北京时间校准');

function fakePage(label, context) {
  const ctx = context || { id: 'ctx-' + label };
  const page = {
    label, visits: [], focused: 0, closed: false, current: 'about:blank',
    isClosed: () => page.closed,
    context: () => ctx,
    url: () => page.current,
    goto: async url => { page.visits.push(url); page.current = url; },
    bringToFront: async () => { page.focused++; },
    close: async () => { page.closed = true; },
  };
  return page;
}

function fakeDisplay(context) {
  const ctx = context || { id: 'ctx-display' };
  const calls = { targets: [], bounds: [], windows: [], pages: [] };
  const display = {
    calls,
    target: async kind => {
      calls.targets.push(kind);
      return { deviceName: 'DISPLAY1', virtual: false, workArea: { left: 0, top: 0, width: 1000, height: 800 } };
    },
    setBounds: async (sessionContext, page, area) => { calls.bounds.push({ page, area }); return area; },
    openWindow: async (sessionContext, options) => {
      const page = fakePage('window-' + (calls.windows.length + 1), ctx);
      // 真实实现里 openWindow 直接把新窗口导航到目标地址，这里照做但不计入 visits。
      page.current = options.url;
      calls.windows.push(options);
      calls.pages.push(page);
      return page;
    },
  };
  return display;
}

/* ---------- 后台地址口径 ---------- */
function backendChecks() {
  // 采集适配器里登录实测过的列表页优先于平台配置
  assert.equal(panels.backendUrl('kuaishou'), 'https://cp.kuaishou.com/article/manage/video');
  assert.equal(panels.backendUrl('sohu'), 'https://mp.sohu.com/mpfe/v4/contentManagement/news/articlelist');
  assert.equal(panels.backendUrl('xiaohongshu'), 'https://creator.xiaohongshu.com/new/note-manager');
  // 没有适配器的平台用 contentUrl
  assert.equal(panels.backendUrl('douyin'), 'https://creator.douyin.com/creator-micro/content/manage');
  assert.equal(panels.backendUrl('baijiahao'), 'https://baijiahao.baidu.com/builder/rc/content');
  // /platform/upload-manager/article 是作品管理页，不是上传表单页
  assert.equal(panels.backendUrl('bilibili'), 'https://member.bilibili.com/platform/upload-manager/article');
  // 小红书的 contentUrl 是发布页：即便没有适配器也不能打开发布表单
  assert.equal(panels.isFormPage('https://creator.xiaohongshu.com/publish/publish?source=official'), true);
  assert.equal(panels.isFormPage('https://weibo.com/upload/channel'), true);
  assert.equal(panels.isFormPage('https://member.bilibili.com/platform/upload-manager/article'), false);
  assert.equal(panels.isFormPage('https://creator.xiaohongshu.com/new/note-manager'), false);
  // 微博的 contentUrl 是上传页 → 退回创作者中心首页
  assert.equal(panels.backendUrl('weibo'), 'https://weibo.com/');
  // 未知平台没有后台入口，也不能凭空拼一个
  assert.equal(panels.backendUrl('nope'), '');
  assert.equal(panels.backendUrl(''), '');
  for (const platform of ['douyin', 'channels', 'zhihu', 'toutiao', 'dongchedi', 'yidian', 'xccqc', 'autohome', 'yiche']) {
    const url = panels.backendUrl(platform);
    assert.ok(url.startsWith('https://'), platform + ' 应该有 https 后台入口');
    assert.equal(panels.isFormPage(url), false, platform + ' 不能落到发布/上传表单页');
  }
}

/* ---------- 前台与百度时间 ---------- */
function linkChecks() {
  assert.equal(panels.frontUrl({ url: 'https://www.douyin.com/video/1' }), 'https://www.douyin.com/video/1');
  assert.equal(panels.frontUrl({ url: '', shareUrl: 'https://v.douyin.com/abc/' }), 'https://v.douyin.com/abc/');
  assert.equal(panels.frontUrl({ url: 'javascript:alert(1)', shareUrl: 'file:///etc/passwd' }), '');
  assert.equal(panels.frontUrl(null), '');
  assert.equal(panels.baiduTimeUrl(), TIME_URL, '百度时间固定搜「北京时间校准」');
  assert.equal(panels.baiduTimeUrl({ title: ' 你好 世界 & 你好 ' }), TIME_URL, '百度时间与作品标题无关');
}

/* ---------- 窗口槽位 ---------- */
function slotChecks() {
  const area = { left: 0, top: 0, width: 1000, height: 800 };
  const slots = panels.panelSlots(area);
  for (const key of panels.PANEL_ORDER) {
    const slot = slots[key];
    for (const field of ['left', 'top', 'width', 'height']) assert.ok(Number.isInteger(slot[field]), key + ' 槽位必须是整数');
    assert.ok(slot.width > 0 && slot.height > 0, key + ' 槽位必须有面积');
    assert.ok(slot.left >= area.left && slot.top >= area.top);
    assert.ok(slot.left + slot.width <= area.left + area.width, key + ' 不能超出工作区右边');
    assert.ok(slot.top + slot.height <= area.top + area.height, key + ' 不能超出工作区下边');
  }
  // 左半屏后台独占整高，右半屏上下两块拼满
  const overlap = ['front', 'baidu'].some(key => {
    const a = slots[key], b = slots.backend;
    return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
  });
  assert.equal(overlap, false, '右半屏两块不能压到左半屏的后台窗口');
  assert.equal(slots.backend.height, 800);
  assert.equal(slots.front.height + slots.baidu.height, 800);
  assert.equal(slots.backend.width, 500);
  assert.equal(slots.backend.width + slots.front.width, 1000);
  assert.equal(slots.baidu.top, slots.front.height, '右半屏两块必须紧贴，中间不留缝');
  // 奇数宽度也不能丢像素
  const odd = panels.panelSlots({ left: -100, top: 40, width: 1001, height: 801 });
  assert.equal(odd.backend.width + odd.front.width, 1001);
  assert.equal(odd.front.height + odd.baidu.height, 801);
  assert.equal(odd.backend.left, -100);
  assert.equal(odd.baidu.top, 40 + odd.front.height);
}

/* ---------- 面板计划 ---------- */
function planChecks() {
  const content = { id: 'c1', platform: 'douyin', title: ' 一条标题 ', url: 'https://www.douyin.com/video/1' };
  const account = { id: 'a1', platform: 'douyin' };
  const plan = panels.planPanels({ content, account });
  assert.deepEqual(plan.map(p => p.key), ['backend', 'front', 'baidu']);
  assert.deepEqual(plan.map(p => p.label), ['创作者中心后台', '客户端前台', '百度时间']);
  assert.ok(plan.every(p => p.url && !p.error));
  // 账号的平台决定后台地址（内容的 platform 只是记账口径）
  const mixed = panels.planPanels({ content: { ...content, platform: 'douyin' }, account: { id: 'a2', platform: 'kuaishou' } });
  assert.equal(mixed[0].url, 'https://cp.kuaishou.com/article/manage/video');
  // 后台/前台缺地址要说明缺什么；百度时间是固定页面，永远有地址
  const empty = panels.planPanels({ content: { id: 'c2', platform: 'nope' }, account: { id: 'a3', platform: 'nope' } });
  assert.deepEqual(empty.map(p => p.url), ['', '', TIME_URL]);
  assert.ok(empty[0].error && empty[1].error);
  assert.equal(empty[2].error, '');
  // 没有标题也照样开满三块：百度时间不依赖作品内容
  const untitled = panels.planPanels({ content: { id: 'c3', platform: 'douyin', url: 'https://www.douyin.com/video/2' }, account });
  assert.deepEqual(untitled.map(p => p.url), ['https://creator.douyin.com/creator-micro/content/manage', 'https://www.douyin.com/video/2', TIME_URL]);
  assert.ok(untitled.every(p => !p.error));
}

/* ---------- 开窗编排 ---------- */
async function revealChecks() {
  const content = { id: 'c1', platform: 'douyin', title: '一条标题', url: 'https://www.douyin.com/video/1' };
  const account = { id: 'a1', platform: 'douyin' };
  const backendUrl = 'https://creator.douyin.com/creator-micro/content/manage';

  // 浏览器本次才启动：首启那个空白窗口直接当后台，不能再多出第四个窗口。
  const ctx1 = { id: 'ctx-a1' };
  const display = fakeDisplay(ctx1);
  const opened = [];
  const firstPage = fakePage('first', ctx1);
  const fresh = await panels.revealContentPanels({
    content, account,
    deps: {
      display,
      open: async (acc, options) => { opened.push({ acc, options }); return { reused: false, page: firstPage, context: ctx1 }; },
    },
  });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].acc, account);
  assert.equal(opened[0].options.headless, false);
  assert.equal(opened[0].options.bringToFront, false, '开窗过程不能抢焦点');
  assert.equal(opened[0].options.manualAccess, true, '用户手动点的必须能开');
  assert.equal(fresh.ok, true);
  assert.equal(fresh.opened, 3);
  assert.equal(fresh.reused, false);
  assert.equal(display.calls.windows.length, 2, '首启窗口 + 2 个新窗口 = 三个');
  assert.deepEqual(firstPage.visits, [backendUrl], '首启窗口去后台');
  assert.equal(display.calls.windows[0].url, 'https://www.douyin.com/video/1');
  assert.equal(display.calls.windows[1].url, TIME_URL);
  // 槽位：后台左半屏、前台右上、百度右下
  const slots = panels.panelSlots({ left: 0, top: 0, width: 1000, height: 800 });
  assert.deepEqual(display.calls.bounds[0].area, slots.backend);
  assert.deepEqual(display.calls.windows[0].bounds, slots.front);
  assert.deepEqual(display.calls.windows[1].bounds, slots.baidu);
  assert.equal(firstPage.focused, 1, '最后把后台窗口提到最前');
  assert.deepEqual(fresh.panels.map(p => p.key), ['backend', 'front', 'baidu']);
  assert.ok(fresh.panels.every(p => p.ok && !p.error));
  const [frontPage, baiduPage] = display.calls.pages;

  // 再点同一件作品：三块窗口原地复用，不新开窗口，也不重复加载没变的地址。
  const again = await panels.revealContentPanels({
    content, account,
    deps: { display, open: async () => ({ reused: true, page: fakePage('extra', ctx1), context: ctx1 }) },
  });
  assert.equal(display.calls.windows.length, 2, '重复点同一件作品不能再开新窗口');
  assert.equal(again.ok, true);
  assert.equal(again.opened, 3);
  assert.equal(firstPage.visits.length, 1, '地址没变就不重新加载');
  assert.equal(frontPage.visits.length, 0, '地址没变就不重新加载');
  assert.equal(baiduPage.visits.length, 0, '地址没变就不重新加载');
  assert.equal(frontPage.current, 'https://www.douyin.com/video/1');

  // 换一件作品：把这三块窗口导航过去，而不是再堆三个窗口。
  const other = { id: 'c2', platform: 'douyin', title: '另一条标题', url: 'https://www.douyin.com/video/2' };
  const moved = await panels.revealContentPanels({
    content: other, account,
    deps: { display, open: async () => ({ reused: true, page: fakePage('extra2', ctx1), context: ctx1 }) },
  });
  assert.equal(display.calls.windows.length, 2, '换作品也只是导航已有窗口');
  assert.equal(moved.opened, 3);
  assert.deepEqual(frontPage.visits, ['https://www.douyin.com/video/2']);
  assert.equal(baiduPage.visits.length, 0, '百度时间是固定页面，换作品不用重新导航');
  assert.equal(baiduPage.current, TIME_URL);
  assert.equal(firstPage.visits.length, 1, '同一平台后台地址不变，就不重新加载');

  // 用户自己关掉其中一块：只补那一块，另外两块继续复用。
  frontPage.closed = true;
  const patched = await panels.revealContentPanels({
    content: other, account,
    deps: { display, open: async () => ({ reused: true, page: fakePage('extra3', ctx1), context: ctx1 }) },
  });
  assert.equal(patched.opened, 3);
  assert.equal(display.calls.windows.length, 3, '只补被关掉的那一块');
  assert.equal(display.calls.windows[2].url, 'https://www.douyin.com/video/2');
  assert.deepEqual(display.calls.windows[2].bounds, slots.front);

  // 另一个账号、浏览器已经在跑：三块面板都开新窗口，不能塞进别的账号的窗口里。
  const ctx2 = { id: 'ctx-a2' };
  const reusedDisplay = fakeDisplay(ctx2);
  const reused = await panels.revealContentPanels({
    content, account: { id: 'a2', platform: 'douyin' },
    deps: { display: reusedDisplay, open: async () => ({ reused: true, page: fakePage('existing', ctx2), context: ctx2 }) },
  });
  assert.equal(reused.reused, true);
  assert.equal(reusedDisplay.calls.windows.length, 3);
  assert.equal(reused.opened, 3);
  assert.equal(reusedDisplay.calls.windows[2].url, TIME_URL);

  // 作品没有标题：三块都照开，百度时间不依赖标题。
  const ctx3 = { id: 'ctx-a3' };
  const untitledDisplay = fakeDisplay(ctx3);
  const untitled = await panels.revealContentPanels({
    content: { id: 'c4', platform: 'douyin', url: 'https://www.douyin.com/video/4' }, account: { id: 'a3', platform: 'douyin' },
    deps: { display: untitledDisplay, open: async () => ({ reused: true, page: fakePage('x', ctx3), context: ctx3 }) },
  });
  assert.equal(untitled.ok, true);
  assert.equal(untitled.opened, 3);
  assert.equal(untitled.error, '');
  assert.equal(untitledDisplay.calls.windows.length, 3);
  assert.equal(untitledDisplay.calls.windows[2].url, TIME_URL);

  // 后台和前台都没有地址，只剩百度时间：只开一个窗口，另两块明确报缺。
  const ctxPartial = { id: 'ctx-a3b' };
  const partialDisplay = fakeDisplay(ctxPartial);
  const partial = await panels.revealContentPanels({
    content: { id: 'c4b', platform: 'nope' }, account: { id: 'a3b', platform: 'nope' },
    deps: { display: partialDisplay, open: async () => ({ reused: true, page: fakePage('xb', ctxPartial), context: ctxPartial }) },
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.opened, 1);
  assert.equal(partial.error, '');
  assert.equal(partial.panels[0].ok, false);
  assert.equal(partial.panels[1].ok, false);
  assert.equal(partial.panels[2].ok, true);
  assert.equal(partialDisplay.calls.windows.length, 1);
  assert.equal(partialDisplay.calls.windows[0].url, TIME_URL);

  // 什么都不缺、但账号浏览器启动失败：要说清原因，而不是抛一个没人接的异常。
  const failed = await panels.revealContentPanels({
    content, account: { id: 'a4', platform: 'douyin' },
    deps: { display: fakeDisplay({ id: 'ctx-a4' }), open: async () => { throw Object.assign(new Error('浏览器启动失败'), { code: 'LAUNCH_FAILED' }); } },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 502);
  assert.match(failed.error, /浏览器启动失败/);
  assert.equal(failed.panels.length, 3);
  assert.ok(failed.panels.every(p => !p.ok));

  // 显示器读不到：窗口照开，只是不摆位。
  const ctx6 = { id: 'ctx-a6' };
  const blind = await panels.revealContentPanels({
    content, account: { id: 'a6', platform: 'douyin' },
    deps: {
      display: Object.assign(fakeDisplay(ctx6), { target: async () => { throw new Error('no display'); } }),
      open: async () => ({ reused: true, page: fakePage('z', ctx6), context: ctx6 }),
    },
  });
  assert.equal(blind.ok, true);
  assert.equal(blind.opened, 3);
}

/* ---------- 路由 ---------- */
async function routeChecks() {
  const rows = [
    { id: 'live', accountId: 'a', platform: 'douyin', title: '标题', url: 'https://www.douyin.com/video/1' },
    { id: 'orphan', accountId: 'gone', platform: 'douyin', title: '标题', url: 'https://www.douyin.com/video/2' },
  ];
  const accounts = [{ id: 'a', platform: 'douyin' }];
  const logs = [];
  const store = {
    load: () => ({ contents: rows, accounts }),
    addLog: (accountId, action, detail, level) => logs.push({ accountId, action, detail, level }),
  };
  const results = [];
  const fakePanels = {
    revealContentPanels: async ({ content, account }) => {
      results.push({ content, account });
      if (content.id === 'orphan') throw new Error('不该走到这里');
      return { ok: true, opened: 3, total: 3, panels: [
        { key: 'backend', label: '创作者中心后台', url: 'https://creator.douyin.com/creator-micro/content/manage', ok: true, error: '' },
        { key: 'front', label: '客户端前台', url: content.url, ok: true, error: '' },
        { key: 'baidu', label: '百度时间', url: TIME_URL, ok: true, error: '' },
      ] };
    },
  };
  const app = express();
  app.use(express.json());
  installContentPanelRoutes(app, { store, panels: fakePanels });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = id => fetch(base + '/api/contents/' + id + '/panels', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  try {
    assert.equal((await post('missing')).status, 404);
    const orphan = await post('orphan');
    assert.equal(orphan.status, 409);
    assert.match((await orphan.json()).error, /账号/);
    assert.equal(logs.length, 0, '找不到记录/账号时不留日志');

    const live = await post('live');
    assert.equal(live.status, 200);
    const body = await live.json();
    assert.equal(body.ok, true);
    assert.equal(body.panels.length, 3);
    assert.deepEqual(results.map(r => r.content.id), ['live']);
    assert.deepEqual(logs, [{ accountId: 'a', action: 'panels', detail: '三屏打开：创作者中心后台 / 客户端前台 / 百度时间', level: 'info' }]);

    // 全失败的返回：状态码透传（502），日志记 warn。
    fakePanels.revealContentPanels = async () => ({ ok: false, status: 502, opened: 0, total: 3, error: '打开账号浏览器失败：启动失败',
      panels: [{ key: 'backend', label: '创作者中心后台', url: '', ok: false, error: '启动失败' }] });
    const bad = await post('live');
    assert.equal(bad.status, 502);
    assert.match((await bad.json()).error, /启动失败/);
    assert.equal(logs.at(-1).level, 'warn');
    assert.match(logs.at(-1).detail, /三屏打开失败/);
    assert.equal(logs.at(-1).accountId, 'a');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

(async () => {
  backendChecks();
  linkChecks();
  slotChecks();
  planChecks();
  await revealChecks();
  await routeChecks();
  console.log('PASS: 三屏打开（后台/前台/百度时间）—— 后台地址口径、表单页退回、前台回退、百度时间固定地址与不依赖标题、窗口槽位、首启复用、窗口复用与导航、关掉补开、部分失败、启动失败、路由 404/409/日志。未访问任何真实账号。');
})().catch(e => { console.error(e); process.exitCode = 1; });
