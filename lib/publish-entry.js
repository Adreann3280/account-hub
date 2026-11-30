'use strict';
/**
 * 发布页入口：SPA 路由守卫的兜底导航
 *
 * 背景（2026-11-04 实测，账号 acc_example）：
 * 搜狐号创作者后台 mp.sohu.com/mpfe/v4 是 Vue SPA，存在引导期的路由守卫。
 * 冷启动时**直接**打开 /contentManagement/news/addvideo（addarticle / addatlas 同理），
 * 应用初始化完成后会把地址重定向回 /contentManagement/first/page（我的内容），
 * 用户看到的现象就是「没进入发布内容界面」，后续所有文件框、标题框都找不到。
 *
 * 实测结论：
 *   直接打开 addvideo        → 约 2s 后跳到 first/page
 *   先打开 first/page，等侧栏渲染（sessionStorage.vuex 写入 currentAccount），
 *   再 goto addvideo         → 稳定停留在发布页（20s 内不跳）
 *
 * 因此对声明了 entryWarmup 的平台：先落首页预热，再进发布页，并校验路由是否稳定；
 * 若仍被打回，退化成「点侧栏『发布内容』→ 点对应内容类型页签」的应用内跳转。
 */

const { clickElement } = require('./publish-common');

/** 取 pathname 并去掉末尾斜杠，用于路由比较（忽略 query / hash） */
function pathOf(url) {
  try {
    return new URL(String(url || '')).pathname.replace(/\/+$/, '');
  } catch (e) {
    return '';
  }
}

/** SPA 的 #/ 或 #!/ 路由，忽略路由参数和末尾斜杠。普通锚点不参与比较。 */
function hashPathOf(url) {
  if (!/^#!?\//.test(url.hash)) return '';
  return url.hash.replace(/^#!?/, '').split('?')[0].replace(/\/+$/, '') || '/';
}

/** 当前页面是否停在同域、同路径的目标路由上，包含 SPA 哈希路由。 */
function routeMatches(currentUrl, targetUrl) {
  try {
    const current = new URL(String(currentUrl || ''));
    const target = new URL(String(targetUrl || ''));
    return current.origin === target.origin && pathOf(current.href) === pathOf(target.href) &&
      hashPathOf(current) === hashPathOf(target);
  } catch (e) {
    return false;
  }
}

/** 默认的"应用挂载完成"文案（搜狐号侧栏） */
const DEFAULT_READY = ['发布内容', '我的内容'];

/**
 * 侧栏是否已经渲染出来（= SPA 应用挂载完成，会话态已写入）
 * 平台可用 entry.ready / entry.login 覆盖：
 *   entry.ready  这些文案必须同时出现
 *   entry.login  出现任一文案说明还停在登录页/加载失败页 → 未就绪
 * @param {import('playwright-core').Page} page
 * @param {object} [platform]
 */
async function appReady(page, platform) {
  const cfg = (platform && platform.entry) || {};
  const ready = cfg.ready && cfg.ready.length ? cfg.ready : DEFAULT_READY;
  const loginMarks = cfg.login || [];
  return page
    .evaluate(({ ready, loginMarks }) => {
      const txt = document.body ? document.body.innerText : '';
      if (loginMarks.some((m) => txt.includes(m))) return false;
      return ready.every((t) => txt.includes(t));
    }, { ready, loginMarks })
    .catch(() => false);
}

async function waitAppReady(page, timeoutMs = 12000, platform) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await appReady(page, platform)) return true;
    await page.waitForTimeout(500);
  }
  return false;
}

/**
 * 等路由稳定停在目标地址上。
 * 只判断"此刻相等"是不够的：搜狐号会先渲染目标路由，1~2s 后才重定向，
 * 所以必须连续 stableMs 毫秒都相等才算进入成功。
 */
async function waitRouteStable(page, targetUrl, { timeoutMs = 15000, stableMs = 2500 } = {}) {
  const t0 = Date.now();
  let since = 0;
  while (Date.now() - t0 < timeoutMs) {
    if (routeMatches(page.url(), targetUrl)) {
      if (!since) since = Date.now();
      if (Date.now() - since >= stableMs) return true;
    } else {
      since = 0;
    }
    await page.waitForTimeout(400);
  }
  return false;
}

/** 预热：落到平台首页，等应用挂载完成 */
async function warmup(page, platform, timeoutMs) {
  const home = platform && (platform.homeUrl || platform.loginUrl);
  if (!home) return false;
  if (!routeMatches(page.url(), home)) {
    await page.goto(home, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }
  // 被守卫直接送回登录页 = 登录态无效，别在这里白等满 12s
  // （homeUrl 与 loginUrl 同址的平台不适用，否则会把正常首页当成登录页）
  if (
    platform &&
    platform.loginUrl &&
    !routeMatches(home, platform.loginUrl) &&
    routeMatches(page.url(), platform.loginUrl)
  ) return false;
  return waitAppReady(page, timeoutMs || 12000, platform);
}

/** 点击后轮询等路由跳到目标（SPA 的 router.push 有延迟，不能只等一次固定时长） */
async function waitRouteChange(page, targetUrl, timeoutMs = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (routeMatches(page.url(), targetUrl)) return true;
    await page.waitForTimeout(300);
  }
  return false;
}

/**
 * 兜底：走应用内菜单进入（点「发布内容」/「发表视频」，再点内容类型页签）
 * @returns {Promise<string|false>} 成功时返回被点中的入口文案
 */
async function clickPublishMenu(page, targetUrl, platform) {
  const cfg = (platform && platform.entry) || {};
  const texts = cfg.menu && cfg.menu.length ? cfg.menu : ['发布内容'];
  const target = new URL(targetUrl);
  const leaf = (hashPathOf(target) || pathOf(targetUrl)).split('/').pop();

  // 1) 平台声明的入口文案：先精确、再模糊（模糊是为了兜住"发表视频"里的图标/角标节点）
  for (const text of texts) {
    for (const exact of [true, false]) {
      try {
        const loc = page.getByText(text, { exact }).first();
        if (!(await loc.count())) continue;
        await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        await clickElement(page, loc, { timeout: 8000 }).catch(() => {});
        if (await waitRouteChange(page, targetUrl)) return text;
      } catch (e) {
        /* 单个候选点不动不算失败，继续下一个 */
      }
    }
  }

  // 2) 按路由叶子节点找链接（搜狐号的 addvideo / addarticle / addatlas）
  if (leaf) {
    try {
      const tab = page.locator('a[href*="' + leaf + '"]').first();
      if (await tab.count()) {
        await clickElement(page, tab, { timeout: 8000 }).catch(() => {});
        if (await waitRouteChange(page, targetUrl)) return 'a[href*=' + leaf + ']';
      }
    } catch (e) {}
  }

  // 3) 再兜一层：按内容类型文字点（文章 / 图集 / 视频 / 动态）
  const typeText = { addarticle: '文章', addatlas: '图集', addvideo: '视频', addmoment: '动态' }[leaf];
  if (typeText) {
    try {
      const byText = page.getByText(typeText, { exact: true }).first();
      if (await byText.count()) {
        await clickElement(page, byText, { timeout: 8000 }).catch(() => {});
        if (await waitRouteChange(page, targetUrl)) return typeText;
      }
    } catch (e) {}
  }
  return false;
}

/**
 * 已登录账号「打开浏览器」时应落在创作者后台，而不是停在登录页。
 * 视频号助手实测：/login.html 在登录态有效时**也不会**自动跳转 /platform，
 * 用户看到的就是"打不开创作者界面"。
 * @returns {Promise<{ok:boolean, url:string, via:string, landedLogin:boolean}>}
 */
async function enterPlatformHome(page, platform, options = {}) {
  const home = platform && (platform.homeUrl || platform.loginUrl);
  const out = { ok: false, url: page && page.url ? page.url() : '', via: '', landedLogin: false };
  if (!page || !home) return out;
  if (routeMatches(page.url(), home)) {
    out.ok = true;
    out.via = '已在后台首页';
    out.url = page.url();
    return out;
  }
  await page.goto(home, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  out.ok = await waitRouteStable(page, home, {
    timeoutMs: options.timeoutMs || 12000,
    stableMs: options.stableMs || 1500,
  });
  out.url = page.url();
  out.via = out.ok ? '直达' : '未停在后台首页';
  out.landedLogin = /login|passport|signin/i.test(out.url) && pathOf(out.url) !== pathOf(home);
  return out;
}

/**
 * 确保浏览器停在发布页上
 * @param {import('playwright-core').Page} page
 * @param {object} platform lib/platforms.js 里的平台定义
 * @param {string} url 目标发布页
 * @param {{routeTimeoutMs?:number, stableMs?:number, warmTimeoutMs?:number}} [options] 仅测试用
 * @returns {Promise<{ok:boolean, url:string, via:string, warmed:boolean, attempts:number}>}
 */
async function enterPublishPage(page, platform, url, options = {}) {
  const routeOpt = { timeoutMs: options.routeTimeoutMs || 15000, stableMs: options.stableMs || 2500 };
  const result = { ok: false, url: page.url(), via: '', warmed: false, attempts: 0 };
  if (!url) return result;

  // 常见情况：已经在发布页上，别再重载一次
  if (routeMatches(page.url(), url) && (await waitRouteStable(page, url, { timeoutMs: 3000, stableMs: routeOpt.stableMs }))) {
    result.ok = true;
    result.url = page.url();
    result.via = '已在发布页';
    return result;
  }

  // 声明了 entryWarmup 的平台必须先预热，否则会被路由守卫打回首页
  if (platform && platform.entryWarmup) {
    result.warmed = await warmup(page, platform, options.warmTimeoutMs);
    /* 一点号冷启动实测（qa 2026-11-10，连续 4 次）：侧栏「创作/管理」文案已经渲染，
     * 不代表 SPA 路由守卫已经挂好；此时直接 goto 深链约一半概率被打回 #/Home。
     * 给应用 1s 初始化时间再跳，降低首次进入的 flake。 */
    if (result.warmed) await page.waitForTimeout(1000);
  }

  /**
   * 声明了 entry.preferMenu 的平台，预热完先试应用内入口。
   * 视频号助手属于这一类：守卫对"goto 发布页"始终生效（预热也救不回来），
   * 只有点「发表视频」这类应用内入口才会稳定停在 /platform/post/create。
   */
  if (platform && platform.entry && platform.entry.preferMenu && result.warmed) {
    // 首帧侧栏已渲染 ≠ 应用已可交互：立刻点会点空，先给 SPA 一点时间挂完事件
    await page.waitForTimeout(1200);
    let via = await clickPublishMenu(page, url, platform);
    // 侧栏可能是折叠态 / 事件还没挂上：重新预热一次再点，通常第二次就进得去
    if (!via) {
      await warmup(page, platform, options.warmTimeoutMs);
      await page.waitForTimeout(800);
      via = await clickPublishMenu(page, url, platform);
    }
    if (via && await waitRouteStable(page, url, routeOpt)) {
      result.attempts = 1;
      result.ok = true;
      result.via = '侧栏「' + via + '」进入';
      result.url = page.url();
      return result;
    }
  }

  result.attempts = 1;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  result.ok = await waitRouteStable(page, url, routeOpt);
  if (result.ok) {
    result.via = result.warmed ? '首页预热后进入' : '直达';
    result.url = page.url();
    return result;
  }

  // 没预热过 → 补一次预热重试（其他平台遇到同类守卫也能自救）
  if (!result.warmed) {
    result.attempts = 2;
    result.warmed = await warmup(page, platform, options.warmTimeoutMs);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    result.ok = await waitRouteStable(page, url, routeOpt);
    if (result.ok) {
      result.via = '重试（首页预热）后进入';
      result.url = page.url();
      return result;
    }
  } else {
    /* 预热过却仍被打回（一点号冷启动最常见）：说明 SPA 还没初始化完就跳了。
     * 再等 2s、重新预热（此时多半已停在首页）、多给 1.2s 后整轮重跳一次。
     * 只加一次，避免失败时把 45s×N 的 goto 叠成几分钟。 */
    result.attempts += 1;
    await page.waitForTimeout(2000);
    result.warmed = (await warmup(page, platform, options.warmTimeoutMs)) || result.warmed;
    await page.waitForTimeout(1200);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    result.ok = await waitRouteStable(page, url, routeOpt);
    if (result.ok) {
      result.via = '再次预热（等 SPA 初始化）后进入';
      result.url = page.url();
      return result;
    }
  }

  // 最后兜底：走应用内菜单
  result.attempts += 1;
  const via = await clickPublishMenu(page, url, platform);
  if (via && await waitRouteStable(page, url, routeOpt)) {
    result.ok = true;
    result.via = '侧栏「' + via + '」进入';
  }
  result.url = page.url();
  return result;
}

module.exports = {
  enterPublishPage,
  enterPlatformHome,
  routeMatches,
  pathOf,
  waitRouteStable,
  warmup,
  appReady,
  clickPublishMenu,
};
