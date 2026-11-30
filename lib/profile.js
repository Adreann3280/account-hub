'use strict';
/**
 * 登录身份识别：拿到"当前登录的是哪个号"——昵称、平台 ID、头像
 *
 * 三条路，按可靠性从高到低：
 *   1) 平台自己的用户信息接口（platforms.js 里的 profile.url + 字段路径）
 *   2) 登录校验接口（platform.verify）顺带返回的名字/ID
 *   3) 页面 DOM 兜底：取页头里接近方形的那张图当头像，取 nickname/userName 类节点当名字
 *
 * 头像会**下载到本地**（data/avatars/<accountId>.jpg）再对外提供 /avatars/...，
 * 因为多数平台的头像 CDN 有防盗链，直接在页面里引外链大概率是裂图。
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');

/** 按 'data.user.nickname' 这种路径取值 */
function pickByPath(obj, dotPath) {
  if (!obj || !dotPath) return '';
  const parts = String(dotPath).split('.');
  let cur = obj;
  for (const k of parts) {
    if (cur == null) return '';
    cur = cur[k];
  }
  return cur == null ? '' : cur;
}

/**
 * 头像地址规范化：协议补全 + 尺寸占位符替换
 *
 * 有些平台给的是带尺寸模板的地址：易车 `avatarPath` / `userinfo.avator` 形如
 * `http://pic.../106587737_{0}_xxxx.jpg`，`{0}` 必须换成具体像素宽（易车只认 60/120），
 * 原样请求是 404。小红书这类则是小尺寸缩略图（w/80）需要换大。
 * 这两种都按平台声明的 avatarReplace 统一处理，谁取到的头像都要过这一关。
 * 替换后仍残留 `{n}` 占位符的地址必然 404，宁可返回空串让上层保留旧头像，也不落库。
 */
function normalizeAvatarUrl(url, cfg) {
  let avatar = String(url == null ? '' : url).trim();
  if (!avatar) return '';
  if (avatar.startsWith('//')) avatar = 'https:' + avatar;
  // 有些平台默认给的是小尺寸缩略图（小红书 w/80），按声明替换成更大的
  if (cfg && Array.isArray(cfg.avatarReplace)) {
    for (const pair of cfg.avatarReplace) {
      if (Array.isArray(pair) && pair[0] && avatar.includes(pair[0])) {
        avatar = avatar.split(pair[0]).join(pair[1]);
      }
    }
  }
  if (/\{\d+\}/.test(avatar)) return '';
  return avatar;
}

/**
 * 在任意 JSON 里按「键名精确匹配」深度优先找一个非空字符串值
 *
 * 用途：平台的主页标识（抖音 sec_uid、小红书 user_id、知乎 url_token…）在接口响应里
 * 位置不固定（有时在 data.user，有时在 user，有时埋在数组第一项），而 id 字段又不能换语义，
 * 所以按候选键名扫一遍，扫不到就返回空串（上层不写这个键）。
 *
 * 规则：
 *   - 只认 keys 里的键名，区分大小写、不做模糊/正则匹配
 *   - 数字型 ID 允许转成字符串，但必须 >= 1000 —— 否则 status:1 / type:2 这类字段会误命中
 *   - 布尔值、对象、数组一律不接受；字符串去首尾空格后要非空，且长度 <= 200
 *   - opts.pattern 给了正则就再验一道形态：形不符的候选值跳过继续找（口径与
 *     lib/account-home.js 的 RULES.pattern 一致），避免把别的字段写进 homeId 拼出死链
 *   - 最大递归深度 6 层，数组最多看前 5 个元素（防止大响应体把这次同步拖慢）
 *   - 对象自己这一层的键先检查，再往子节点下钻（命中率更高、结果更稳定）
 */
function findFirstKey(obj, keys, opts) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(keys) || !keys.length) return '';
  const conf = Object.assign({ maxDepth: 6, maxArray: 5, maxLen: 200, minNumber: 1000, pattern: null }, opts || {});
  const wanted = new Set(keys.map((k) => String(k)));
  const seen = new Set();

  const accept = (v) => {
    let s = '';
    if (typeof v === 'string') s = v.trim();
    else if (typeof v === 'number') {
      if (!Number.isFinite(v) || v < conf.minNumber) return '';
      s = String(v);
    } else return '';
    if (!s || s.length > conf.maxLen) return '';
    if (conf.pattern && conf.pattern.test && !conf.pattern.test(s)) return '';
    return s;
  };

  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > conf.maxDepth) return '';
    // 环形引用（解析后的 JSON 一般没有，但调用方可能传对象字面量）直接跳过
    if (seen.has(node)) return '';
    seen.add(node);

    if (Array.isArray(node)) {
      const n = Math.min(node.length, conf.maxArray);
      for (let i = 0; i < n; i++) {
        const got = walk(node[i], depth + 1);
        if (got) return got;
      }
      return '';
    }
    const own = Object.keys(node);
    for (const k of own) {
      if (!wanted.has(k)) continue;
      const got = accept(node[k]);
      if (got) return got;
    }
    for (const k of own) {
      if (wanted.has(k)) continue;
      const got = walk(node[k], depth + 1);
      if (got) return got;
    }
    return '';
  };

  return walk(obj, 0);
}

/** 平台声明了 homeKeys 才去扫，避免每个平台都白跑一遍 */
function pickHomeId(json, cfg) {
  if (!json || !cfg || !Array.isArray(cfg.homeKeys) || !cfg.homeKeys.length) return '';
  return findFirstKey(json, cfg.homeKeys, { pattern: cfg.homePattern || null });
}

/** 平台本人主页展示的站内号（抖音号/小红书号/快手号），用于和手机识别结果核对 */
function pickDisplayId(json, cfg) {
  if (!json || !cfg || !Array.isArray(cfg.displayKeys) || !cfg.displayKeys.length) return '';
  return findFirstKey(json, cfg.displayKeys, { pattern: cfg.displayPattern || null });
}

/** 从接口响应里按平台的字段声明取值 */
function extractByConfig(json, cfg) {
  if (!json || !cfg) return null;
  if (typeof cfg.parse === 'function') {
    const parsed = cfg.parse(json);
    // 自定义 parse 的平台自己决定 id/name/avatar；homeId/displayId 只在它没给的时候补一次
    if (!parsed || typeof parsed !== 'object') return parsed;
    const extras = {};
    if (!parsed.homeId) {
      const home = pickHomeId(json, cfg);
      if (home) extras.homeId = home;
    }
    if (!parsed.displayId) {
      const display = pickDisplayId(json, cfg);
      if (display) extras.displayId = display;
    }
    return Object.keys(extras).length ? Object.assign({}, parsed, extras) : parsed;
  }
  const name = String(pickByPath(json, cfg.name) || '').trim();
  const id = String(pickByPath(json, cfg.id) || '').trim();
  let avatar = normalizeAvatarUrl(pickByPath(json, cfg.avatar), cfg);
  if (!avatar && cfg.avatarList) {
    const arr = pickByPath(json, cfg.avatarList);
    if (Array.isArray(arr) && arr.length) avatar = normalizeAvatarUrl(arr[0], cfg);
  }
  if (!name && !id && !avatar) return null;
  const out = { name, id, avatar };
  const home = pickHomeId(json, cfg);
  if (home) out.homeId = home;
  const display = pickDisplayId(json, cfg);
  if (display) out.displayId = display;
  return out;
}

/**
 * 通用 DOM 猜测是否允许：调用方可以否决（身份同步正在填写编辑器时），
 * 平台也可以声明 allowDom:false —— 「宁可认不出，也不要瞎猜」。
 */
function allowDomScrape(opts, platform) {
  if (opts.allowDom === false) return false;
  if (platform.profile && platform.profile.allowDom === false) return false;
  return true;
}

/** 页面兜底：页头方形图当头像，nickname 类文本当名字 */
async function extractFromDom(page, platform, opts = {}) {
  try {
    if (!opts.loaded) {
      await page.goto((platform.profile && platform.profile.pageUrl) || platform.homeUrl || platform.loginUrl, { waitUntil: 'domcontentloaded', timeout: 40000 });
      await page.waitForTimeout(3500);
    } else {
      // 复用的标签页刚到 domcontentloaded，给前端一点时间挂载用户信息
      await page.waitForTimeout(800).catch(() => {});
    }
    // 被重定向到登录页时不要抓，否则会把平台 logo 当成头像、把"登录"当成昵称
    if (/login|signin|passport/i.test(page.url())) return null;
    // 平台自己知道怎么读身份（微博：首页 $CONFIG）。这条路比通用选择器可靠得多，
    // 有声明就直接用，别再去 DOM 里猜。
    const readOwn = platform.profile && platform.profile.readFromPage;
    if (typeof readOwn === 'function') {
      const own = await Promise.resolve()
        .then(() => readOwn(page))
        .catch(() => null);
      if (own && (own.name || own.id || own.uid)) {
        return {
          name: own.name || '',
          id: String(own.id || own.uid || ''),
          avatar: own.avatar || '',
          source: 'page-config',
        };
      }
    }
    // allowDom:false = 平台明确要求「宁可认不出，也不要瞎猜」
    //（微博首页信息流里全是别人的昵称，猜一次就会把随机博主当成账号本体）
    if (!allowDomScrape(opts, platform)) return null;
    return await page.evaluate(() => {
      const text = (el) => (el && el.innerText ? el.innerText.trim() : '');
      let name = '';
      const sels = [
        '[class*="nickname"]',
        '[class*="nickName"]',
        '[class*="user-name"]',
        '[class*="userName"]',
        '[class*="user_name"]',
        '[class*="nick"]',
        '[class*="account-name"]',
        '[class*="avatar"] + *',
      ];
      // 信息流里的作者不是"我"：微博首页每条微博的昵称类名都带 nick，
      // 不排掉就会把某个博主的名字写进账号档案（历史 bug）。
      const inFeed = (el) => !!(el.closest && el.closest('article, [class*="feed"], [class*="Feed"]'));
      for (const s of sels) {
        for (const el of Array.from(document.querySelectorAll(s)).slice(0, 6)) {
          if (inFeed(el)) continue;
          const t = text(el);
          if (t && t.length >= 1 && t.length <= 24 && !/登录|退出|设置/.test(t)) {
            name = t;
            break;
          }
        }
        if (name) break;
      }
      let avatar = '';
      // 只在页头找「小尺寸、接近正方」的图：内容卡片封面通常更大更靠下，
      // 之前小红书的头像就误抓成了作品封面插画。
      const imgs = Array.from(document.querySelectorAll('img'))
        .map((img) => ({ src: img.currentSrc || img.src || '', r: img.getBoundingClientRect() }))
        .filter(
          (x) =>
            x.src &&
            x.r.width >= 24 &&
            x.r.width <= 96 &&
            x.r.top >= 0 &&
            x.r.top < 150 &&
            Math.abs(x.r.width - x.r.height) < 10
        )
        .sort((a, b) => {
          const sa = /avatar/i.test(a.src) ? 1 : 0;
          const sb = /avatar/i.test(b.src) ? 1 : 0;
          return sb - sa || b.r.width - a.r.width;
        });
      if (imgs.length) avatar = imgs[0].src;
      return { name, avatar, id: '' };
    });
  } catch (e) {
    return null;
  }
}

/** 下载头像到本地，返回可访问的相对地址（带时间戳避免缓存） */
async function cacheAvatar(acc, ctx, url, referer) {
  if (!url) return '';
  try {
    const res = await ctx.request.get(url, {
      timeout: 15000,
      headers: referer ? { referer } : {},
    });
    if (!res.ok()) return '';
    const ct = String(res.headers()['content-type'] || '');
    // CDN / login error pages can return HTTP 200; never save their HTML as an avatar.
    if (!/^image\/(?:jpeg|jpg|png|webp|gif|avif|bmp|x-icon)(?:\s*;|$)/i.test(ct)) return '';
    const buf = await res.body();
    if (!buf || buf.length < 200 || buf.length > 3 * 1024 * 1024) return '';
    const ext = /png/i.test(ct) ? '.png' : /webp/i.test(ct) ? '.webp' : /gif/i.test(ct) ? '.gif' : /avif/i.test(ct) ? '.avif' : /bmp/i.test(ct) ? '.bmp' : /x-icon/i.test(ct) ? '.ico' : '.jpg';
    const dir = path.join(store.DATA_DIR, 'avatars');
    fs.mkdirSync(dir, { recursive: true });
    // 同一账号只保留一份，扩展名变了就把旧的删掉
    for (const old of fs.readdirSync(dir)) {
      if (old.startsWith(acc.id + '.')) {
        try {
          fs.unlinkSync(path.join(dir, old));
        } catch (e) {}
      }
    }
    const file = acc.id + ext;
    fs.writeFileSync(path.join(dir, file), buf);
    return '/avatars/' + file + '?v=' + Date.now();
  } catch (e) {
    return '';
  }
}

/**
 * 识别账号的登录身份
 * @returns {Promise<{ok:boolean,name:string,id:string,avatar:string,source:string,reason?:string}>}
 */
async function fetchProfile(acc, opts = {}) {
  const browser = require('./browser');
  const platform = require('./platforms').getPlatform(acc.platform);
  if (!platform) return { ok: false, reason: '未知平台' };

  let tempOpened = false;
  if (!browser.isRunning(acc.id)) {
    try {
      await browser.open(acc, { headless: true, url: platform.homeUrl || platform.loginUrl });
      tempOpened = true;
    } catch (e) {
      return { ok: false, reason: '启动浏览器失败：' + e.message };
    }
  }
  const sess = browser.sessions.get(acc.id);
  if (!sess) return { ok: false, reason: '浏览器上下文不可用' };
  const ctx = sess.context;
  // 有些平台的用户信息接口要先知道 uid，而 uid 只存在于页面里（微博 Cookie 里没有 uid）。
  // 这类平台由 profile.needsPage 声明：只开一次标签页，后面的 DOM 兜底复用它，避免重复导航。
  // 声明在 try 之外，出错时也能在 finally 里收干净。
  let identityPage = null;

  try {
    let found = null;
    let source = '';

    const ensureIdentityPage = async () => {
      if (identityPage) return identityPage;
      identityPage = await ctx.newPage();
      await identityPage
        .goto((platform.profile && platform.profile.pageUrl) || platform.homeUrl || platform.loginUrl, { waitUntil: 'domcontentloaded', timeout: 40000 })
        .catch(() => {});
      return identityPage;
    };

    // 1) 平台专用用户信息接口
    if (platform.profile && platform.profile.url) {
      try {
        let url = platform.profile.url;
        if (platform.profile.needsPage) {
          const page = await ensureIdentityPage().catch(() => null);
          url = page && typeof platform.profile.resolveUrl === 'function'
            ? await Promise.resolve().then(() => platform.profile.resolveUrl(page)).catch(() => '')
            : '';
        }
        if (url) {
          const headers = Object.assign(
            { referer: platform.homeUrl + '/', 'accept-language': 'zh-CN,zh;q=0.9' },
            platform.profile.headers || {}
          );
          const res = await ctx.request.get(url, { headers, timeout: 15000 });
          const json = await res.json().catch(() => null);
          const got = typeof res.ok === 'function' && !res.ok() ? null : extractByConfig(json, platform.profile);
          if (got) {
            found = got;
            source = 'profile-api';
          }
        }
      } catch (e) {}
    }

    // 2) 登录校验接口顺带取
    if (!found && platform.verify) {
      try {
        const headers = Object.assign({ referer: platform.homeUrl.replace(/\/+$/, '') + '/', 'accept-language': 'zh-CN,zh;q=0.9' }, platform.verify.headers || {});
        const res =
          platform.verify.method === 'POST'
            ? await ctx.request.post(platform.verify.url, {
                headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
                data: typeof platform.verify.body === 'function' ? platform.verify.body() : platform.verify.body || {},
                timeout: 15000,
              })
            : await ctx.request.get(platform.verify.url, { headers, timeout: 15000 });
        const json = await res.json().catch(() => null);
        // 主页标识（sec_uid / url_token…）和站内号（抖音号/小红书号）也从这个响应里顺手捞，拿不到就不设
        const homeId = pickHomeId(json, platform.profile);
        const displayId = pickDisplayId(json, platform.profile);
        if (typeof platform.verify.parse === 'function') {
          const verified = res.status() >= 200 && res.status() < 300 ? platform.verify.parse(json) : null;
          if (verified && verified.verdict === 'in' && verified.profile) {
            found = Object.assign({}, verified.profile);
            if (homeId && !found.homeId) found.homeId = homeId;
            if (displayId && !found.displayId) found.displayId = displayId;
            source = 'verify-api';
          }
        } else if (json) {
          const d = json.data || json.user || json;
          const name = d.userName || d.nickName || d.nickname || d.name || '';
          const id = d.redId || d.userId || d.uid || d.secUid || '';
          const avatar =
            d.avatar || d.avatarUrl || d.face || (d.avatar_larger && d.avatar_larger.url_list && d.avatar_larger.url_list[0]) || '';
          if (name || id || avatar) {
            found = { name: String(name), id: String(id), avatar: String(avatar) };
            if (homeId) found.homeId = homeId;
            if (displayId) found.displayId = displayId;
            source = 'verify-api';
          }
        }
      } catch (e) {}
    }

    // 3) 页面兜底（页面打不开就跳过，不阻断）
    //    平台自带 readFromPage 时照样跑，哪怕它不允许通用猜测。
    const hasOwnReader = !!(platform.profile && typeof platform.profile.readFromPage === 'function');
    if ((!found || !found.avatar || !found.name) && (hasOwnReader || allowDomScrape(opts, platform))) {
      // 身份同步可能在填写待发布内容时触发，不能导航已有的编辑器或登录页
      //（新开标签页来做，用完即关）。
      let dom = null;
      try {
        if (identityPage) {
          dom = await extractFromDom(identityPage, platform, { loaded: true, allowDom: opts.allowDom });
        } else {
          identityPage = await ctx.newPage();
          dom = await extractFromDom(identityPage, platform, { allowDom: opts.allowDom });
        }
      } catch (e) {
        // 无法新开标签页时，仍可保留接口已取得的部分身份。
      }
      if (dom && (dom.name || dom.avatar || dom.id)) {
        found = {
          name: (found && found.name) || dom.name || '',
          id: (found && found.id) || dom.id || '',
          avatar: (found && found.avatar) || dom.avatar || '',
          // DOM 兜底拿不到主页标识/站内号，这里不能把接口已取到的值清空
          homeId: (found && found.homeId) || '',
          displayId: (found && found.displayId) || '',
        };
        const tag = dom.source || 'dom';
        source = source ? source + '+' + tag : tag;
      }
    }
    // 不管头像来自 profile 接口、登录校验接口还是页面兜底，都按平台声明规范化一次
    if (found) found.avatar = normalizeAvatarUrl(found.avatar, platform.profile) || '';

    if (!found || (!found.name && !found.avatar && !found.id)) {
      // 视频号：CGI 采集可用但网页端会话过期时，普通接口一律 300333/300334
      const hint =
        acc.platform === 'channels'
          ? '视频号网页端登录已失效（采集接口仍可用），请点「打开浏览器」重新扫码后再识别'
          : '未识别到登录身份（可能未登录，或该平台首页结构已变）';
      return { ok: false, reason: hint };
    }

    const avatar = await cacheAvatar(acc, ctx, found.avatar, platform.homeUrl);
    const profile = {
      name: found.name || '',
      id: found.id || '',
      avatar: avatar || found.avatar || '',
      source,
      at: new Date().toISOString(),
    };
    // 只有真拿到主页标识才写这个键：store.updateAccount 用 Object.assign 合并 platformProfile，
    // 写空字符串会把上一次采到的 homeId 抹掉
    if (found.homeId) profile.homeId = String(found.homeId);
    if (found.displayId) profile.displayId = String(found.displayId);
    // 账号名与平台昵称保持同步（需求：多数账号名就叫平台昵称）
    const patch = { platformProfile: profile };
    if (profile.name && String(profile.name).trim() && String(acc.nickname || '') !== profile.name) {
      patch.nickname = profile.name;
    }
    store.updateAccount(acc.id, patch);
    const merge = await require('./account-merge').mergeDuplicates(acc.id);
    const saved = merge.account || store.getAccount(acc.id) || acc;
    store.addLog(
      saved.id,
      'profile',
      `识别登录身份：${profile.name || '(无昵称)'}${profile.id ? ' · ' + profile.id : ''}${avatar ? ' · 含头像' : ''}`,
      'success'
    );
    return Object.assign({ ok: true }, profile, require('./account-merge').responseFields(merge), {
      accountId: saved.id,
      account: saved,
    });
  } catch (e) {
    return { ok: false, reason: '识别失败：' + e.message };
  } finally {
    if (identityPage) await identityPage.close().catch(() => {});
    if (tempOpened) await browser.close(acc.id).catch(() => {});
  }
}

module.exports = { fetchProfile, extractByConfig, extractFromDom, pickByPath, normalizeAvatarUrl };
