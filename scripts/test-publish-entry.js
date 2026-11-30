'use strict';
/**
 * 发布页入口回归测试（纯逻辑级，**不启动浏览器、不访问网络、不发布内容**）
 *
 * 覆盖 2026-11-04 的线上故障：搜狐号未进入发布内容界面。
 * 根因有两个，这里各锁一条：
 *   1. SPA 冷启动直接打开发布页会被路由守卫重定向回「我的内容」→ enterPublishPage 必须预热后重进
 *   2. 首页列表筛选框「标题最多输入5个字」会被 input[placeholder*="标题"] 误命中
 *      → 平台配置里不允许再出现这种松选择器（否则"表单已就绪"是假阳性）
 *
 * 用法： node scripts/test-publish-entry.js
 */
const assert = require('node:assert/strict');
const { enterPublishPage, enterPlatformHome, routeMatches, pathOf } = require('../lib/publish-entry');
const { getPlatform } = require('../lib/platforms');

const HOME = 'https://mp.sohu.com/mpfe/v4/contentManagement/first/page';
const TARGET = 'https://mp.sohu.com/mpfe/v4/contentManagement/news/addvideo';

let pass = 0;
function ok(cond, msg, extra) {
  assert.ok(cond, msg + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
  pass++;
  console.log('  ✓ ' + msg);
}

/**
 * 构造一个假 Page：只实现 enterPublishPage 用到的那几个方法
 * @param {{start:string, redirectTo?:string, redirectAfterTicks?:number, clickMenuResult?:boolean,
 *          bounceAll?:boolean, menuTexts?:string[], clickTo?:string}} o
 */
function fakePage(o) {
  const state = { url: o.start, gotos: [], ticks: 0, warmed: pathOf(o.start) === pathOf(HOME), clicks: [] };
  const menuTexts = o.menuTexts || [];
  const clickTo = o.clickTo || TARGET;
  const page = {
    viewportSize: () => ({ width: 1280, height: 800 }),
    mouse: { move: async () => {} },
    url: () => state.url,
    goto: async (url) => {
      state.gotos.push(url);
      state.url = url;
      state.ticks = 0;
      if (pathOf(url) === pathOf(HOME)) state.warmed = true;
      // bounceAll：模拟视频号那种"goto 发布页一律被守卫打回首页"
      const homePath = pathOf(o.homeUrl || HOME);
      if (o.bounceAll && pathOf(url) !== homePath) state.url = o.redirectTo || o.homeUrl || HOME;
      // 真实原因：没经过首页预热就直奔发布页，才会被路由守卫打回；
      // alwaysRedirect 用来模拟守卫一直生效（必须判失败，不能假装进入）
      if (o.redirectTo && url === TARGET && (o.alwaysRedirect || !state.warmed)) state.pendingRedirect = true;
    },
    waitForTimeout: async () => {
      state.ticks++;
      // 停在首页并渲染出来 = 预热生效，之后进发布页不会再被守卫打回
      if (pathOf(state.url) === pathOf(HOME)) state.warmed = true;
      if (state.pendingRedirect && state.ticks >= (o.redirectAfterTicks || 2)) {
        state.url = o.redirectTo;
        state.pendingRedirect = false;
      }
    },
    // appReady：预热时侧栏渲染完成
    evaluate: async () => true,
    getByText: (text, opts) => ({
      first() {
        const hit = menuTexts.includes(text) && (!opts || opts.exact !== true || menuTexts.includes(text));
        return {
          count: async () => (hit ? 1 : 0),
          scrollIntoViewIfNeeded: async () => {},
          boundingBox: async () => ({ x: 100, y: 100, width: 180, height: 40 }),
          evaluate: async () => ({ left: 1, top: 1, width: 178, height: 38 }),
          click: async options => {
            if (!hit) throw new Error('元素不存在');
            if (options?.trial) return;
            state.clicks.push(text);
            state.url = clickTo;
          },
        };
      },
    }),
    locator: () => ({ count: async () => 0, first() { return { count: async () => 0, click: async () => {} }; } }),
  };
  return { page, state, o };
}

const sohu = getPlatform('sohu');
const fake = { id: 'x', name: '假平台', entryWarmup: true, homeUrl: HOME };
const plain = { id: 'y', name: '普通平台' };

(async () => {
  /* 1) 路由比较 */
  ok(pathOf(TARGET + '?a=1#h') === '/mpfe/v4/contentManagement/news/addvideo', 'pathOf 忽略 query/hash');
  ok(routeMatches(TARGET + '?x=1', TARGET), '同一路由带参数视为命中');
  ok(!routeMatches(HOME, TARGET), '首页 ≠ 发布页');
  ok(!routeMatches('', TARGET), '空 URL 不算命中');
  ok(!routeMatches(TARGET.replace('mp.sohu.com', 'other.invalid'), TARGET), '不同站点的同名路径不算命中');
  ok(routeMatches(TARGET + '/#section', TARGET), '普通页面锚点和末尾斜杠不影响路由');
  const hashHome = 'https://mp.yidianzixun.com/#/Home';
  const hashVideo = 'https://mp.yidianzixun.com/#/Video/create';
  ok(!routeMatches(hashHome, hashVideo), '一点号哈希首页不能误判为视频发布页');
  ok(!routeMatches('https://mp.yidianzixun.com/', hashVideo), '未挂载哈希路由不能误判为视频发布页');
  ok(routeMatches(hashVideo + '/?id=1', hashVideo), '相同哈希路由忽略参数与末尾斜杠');
  ok(!routeMatches(hashVideo.toLowerCase(), hashVideo), '哈希路由保留大小写');
  {
    const { page, state } = fakePage({ start: hashHome });
    const r = await enterPublishPage(page, plain, hashVideo, { routeTimeoutMs: 200, stableMs: 40 });
    ok(r.ok && state.gotos[0] === hashVideo, '哈希首页必须实际导航后才能进入视频发布页', r);
  }
  {
    const { page } = fakePage({ start: hashHome });
    page.goto = async () => {};
    const r = await enterPublishPage(page, { ...plain, homeUrl: hashHome }, hashVideo, {
      routeTimeoutMs: 40, stableMs: 10,
    });
    ok(!r.ok && r.url === hashHome, '一点号始终退回哈希首页时必须判失败', r);
  }

  /* 2) 关键场景：冷启动被重定向 → 预热后进入 */
  {
    const { page, state } = fakePage({ start: HOME, redirectTo: HOME });
    const r = await enterPublishPage(page, fake, TARGET, { routeTimeoutMs: 200, stableMs: 60 });
    ok(r.ok, '有 entryWarmup 时能进入发布页（不被守卫打回）', r);
    ok(state.gotos[0] === TARGET, '第一次导航目标是发布页', state.gotos);
    ok(r.warmed === true, '确实做过首页预热');
    ok(r.via.includes('预热'), '步骤文案标明走的是预热路径', r.via);
  }

  /* 3) 已在发布页 → 不重复导航 */
  {
    const { page, state } = fakePage({ start: TARGET });
    const r = await enterPublishPage(page, fake, TARGET, { routeTimeoutMs: 200, stableMs: 40 });
    ok(r.ok && r.via === '已在发布页', '已在发布页时直接返回', r);
    ok(state.gotos.length === 0, '不产生多余导航', state.gotos);
  }

  /* 4) 始终被重定向 → 必须失败，而不是假装进入 */
  {
    const { page } = fakePage({ start: HOME, redirectTo: HOME, redirectAfterTicks: 1, alwaysRedirect: true });
    const r = await enterPublishPage(page, fake, TARGET, { routeTimeoutMs: 400, stableMs: 150 });
    ok(!r.ok, '路由始终被打回时必须判失败（避免"表单已就绪"假阳性）', r);
    ok(r.url === HOME, '返回值带出实际停留地址，便于用户定位', r.url);
  }

  /* 5) 未声明 entryWarmup 的平台：首次失败后也会补预热再试 */
  {
    const { page, state } = fakePage({ start: 'https://example.com/', redirectTo: HOME });
    const r = await enterPublishPage(page, Object.assign({}, plain, { homeUrl: HOME }), TARGET, {
      routeTimeoutMs: 200,
      stableMs: 60,
    });
    ok(r.ok, '普通平台遇到守卫时能自救（补预热重试）', r);
    ok(r.attempts === 2, '记录了第二次尝试', r.attempts);
    ok(state.gotos.length === 2 && state.gotos.every((u) => u === TARGET), '向导守卫场景下共尝试两次进发布页', state.gotos);
  }

  /* 6) 平台配置锁：搜狐号必须声明 entryWarmup，且标题选择器不能再误命中列表筛选框 */
  ok(sohu.entryWarmup === true, '搜狐号已声明 entryWarmup');
  const configs = [sohu.publish, sohu.publish.imageText, sohu.publish.article];
  for (const cfg of configs) {
    const flat = JSON.stringify(cfg.selectors);
    ok(!flat.includes('placeholder*="标题"'), cfg.url.split('/').pop() + ' 不再使用松选择器 placeholder*="标题"');
    ok(flat.includes('请输入标题'), cfg.url.split('/').pop() + ' 使用真实占位符「请输入标题」');
  }
  ok(JSON.stringify(sohu.publish.selectors.video).includes('chunkUploader-input'), '视频页优先命中真实上传框 chunkUploader-input');
  ok(JSON.stringify(sohu.publish.article.selectors.submit).includes('publish-report-btn'), '发布按钮按真实的 li.publish-report-btn 配置');

  /* 7) 平台配置锁：视频号必须声明入口守卫（2026-11-04 实测 goto 必被 vue-router 打回首页） */
  const channels = getPlatform('channels');
  const CH_HOME = channels.homeUrl;
  const CH_CREATE = channels.publish.url;
  ok(channels.entryWarmup === true, '视频号已声明 entryWarmup');
  ok(!!(channels.entry && channels.entry.menu && channels.entry.menu.includes('发表视频')), '视频号声明了应用内入口「发表视频」');
  ok(!!(channels.entry && channels.entry.ready && channels.entry.ready.includes('内容管理')), '视频号声明了应用挂载标志（侧栏文案）');
  ok(!!(channels.entry && channels.entry.login && channels.entry.login.length), '视频号声明了登录页识别文案，避免把登录页当成就绪');
  ok(channels.entry.preferMenu === true, '视频号优先走应用内入口（goto 会被打回）');

  /* 8) 视频号形态：goto 发布页一律被弹回，只能靠应用内入口进入 */
  {
    const { page, state } = fakePage({
      start: CH_HOME,
      bounceAll: true,
      homeUrl: CH_HOME,
      menuTexts: ['发表视频'],
      clickTo: CH_CREATE,
    });
    const r = await enterPublishPage(page, channels, CH_CREATE, { routeTimeoutMs: 300, stableMs: 60 });
    ok(r.ok, '视频号：goto 被打回时仍能靠「发表视频」进入发布页', r);
    ok(r.via.includes('发表视频'), '步骤文案标明走的是应用内入口', r.via);
    ok(state.clicks.includes('发表视频'), '确实点的是「发表视频」', state.clicks);
    ok(page.url() === CH_CREATE, '最终停在发布页', page.url());
  }

  /* 9) 视频号形态 + 找不到入口 → 必须判失败（不能假装进入创作界面） */
  {
    const { page } = fakePage({ start: CH_HOME, bounceAll: true, homeUrl: CH_HOME });
    const r = await enterPublishPage(page, channels, CH_CREATE, { routeTimeoutMs: 300, stableMs: 60 });
    ok(!r.ok, '入口找不到时判失败，避免"停在首页却以为进了发布页"', r);
    ok(r.url === CH_HOME, '返回值带出实际停留地址', r.url);
  }

  /* 10) 已登录账号「打开浏览器」：从登录页显式导航到创作者后台 */
  {
    const { page } = fakePage({ start: 'https://channels.weixin.qq.com/login.html' });
    const h = await enterPlatformHome(page, channels, { timeoutMs: 300, stableMs: 60 });
    ok(h.ok, '登录页 → 创作者后台首页 能导航成功', h);
    ok(h.landedLogin === false, '正常进入后台不算登录态失效');
    ok(page.url() === CH_HOME, '最终停在 /platform', page.url());
  }

  /* 11) 后台把用户踢回登录页 → 必须报 landedLogin，交给上层提示重新扫码 */
  {
    const loginOnly = {
      url: () => 'https://channels.weixin.qq.com/login.html',
      goto: async () => {},
      waitForTimeout: async () => {},
    };
    const h = await enterPlatformHome(loginOnly, channels, { timeoutMs: 200, stableMs: 50 });
    ok(!h.ok && h.landedLogin === true, '被踢回登录页时标记 landedLogin', h);
  }

  console.log('\nPASS: 发布页入口预热/路由校验/选择器回归 共 ' + pass + ' 项');
})().catch((e) => {
  console.error('\nFAIL:', e.message);
  process.exitCode = 1;
});
