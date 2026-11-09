'use strict';
/**
 * 「公开主页链接」浏览器探针 —— 平台接口给不出主页标识时，用账号自己的浏览器把它点出来。
 *
 * 为什么需要它（2026-11-06 实测 db.json）：
 *   抖音创作者中心 user/info 只回数字 uid，不回 sec_uid；
 *   头条号 user/profile/auth/info 只回纯数字 media_id，套 /c/user/token/ 是死链。
 *   光靠接口永远拼不出主页，但这两家的主页链接在页面上是现成的：
 *     抖音：从「我的主页」或创作者中心的响应里，按本账号 UID 核对 sec_uid；
 *     头条：创作者中心点右上角头像会跳到 www.toutiao.com/c/user/token/<token>/，
 *           拿不到时退一步用「搜索账号 ID」结果里的作者主页链接。
 *
 * 这里只负责"把链接找出来"：主页链接的唯一口径仍是 lib/account-home.js。
 * 找到后写回 account.homePage + homePageSource='probe'（来源列显示「浏览器读取」），
 * 用户手工填过的一律不覆盖。
 *
 * 多路取证，任一路命中即止（全部记进 attempts，失败时能看出卡在哪）：
 *   1) 页面 URL 本身带主页标识（/user/<sec_uid>、/c/user/token/<token>）
 *   2) 页面 DOM 里的 <a href> 带主页标识
 *   3) 网络响应体里出现主页标识（创作者中心首屏接口里通常就有）
 *   4) 抖音只接受 UID 与本账号一致的用户对象，避免把推荐账号的 sec_uid 当成自己
 *   5) 头条兜底：搜索账号 ID / 打开自己的一条作品页，从作者链接里取 token
 */
const store = require('./store');
const browser = require('./browser');
const { normalizeHomeUrl } = require('./account-home');
const { getPlatform } = require('./platforms');

/** 探针支持哪些平台（其余平台主页要么能按规则拼，要么平台本身没有公开主页） */
const PROBE_PLATFORMS = ['toutiao', 'douyin', 'zhihu', 'xiaohongshu', 'dongchedi', 'kuaishou'];

const ZHIHU_PEOPLE_URL = /^https?:\/\/(?:www\.)?zhihu\.com\/(?:people|org)\/([A-Za-z0-9_-]{3,60})/;
const XHS_USER_ID = /^[0-9a-f]{24}$/;
const DONGCHEDI_USER_URL = /^https?:\/\/(?:www\.)?dongchedi\.com\/user\/(\d{5,25})/;
const KUAISHOU_PROFILE_URL = /^https?:\/\/(?:www\.)?kuaishou\.com\/profile\/([A-Za-z0-9_-]{6,40})/;

const DOUYIN_USER_URL = /^https?:\/\/(?:www\.)?douyin\.com\/user\/(MS4wLjAB[A-Za-z0-9_-]{10,})/;
const DOUYIN_SEC = /MS4wLjAB[A-Za-z0-9_-]{10,}/;
// 头条 token 有两种长度：作品页作者卡里是 ~60 字符的 sec_uid 形态，
// 创作者中心点头像开出来的主页地址是 200+ 字符的长串（末尾带 ==）。
// 实测（2026-11-06）长串才是「点头像」这条路的常态，所以上限放到 400。
const TOUTIAO_TOKEN_URL = /^https?:\/\/(?:www\.)?toutiao\.com\/c\/user\/token\/([A-Za-z0-9_\-=.%]{6,400})/;
const TOUTIAO_TOKEN_RAW = /toutiao\.com\/c\/user\/token\/([A-Za-z0-9_\-=.%]{6,400})/;

const isLoginUrl = (url) => /(?:^|\/\/)(?:[^/]*\.)?(?:login|passport|sso)[./]|login_page|passport\./i.test(String(url || ''));

/** 去 HTML 标签（知乎搜索结果的名字里带 <em> 高亮） */
function stripTags(text) {
  return String(text || '').replace(/<[^>]*>/g, '').replace(/\s+/g, '').trim();
}

/** 同一个 context 里发 GET 拿 JSON（走账号自己的 Cookie/UA/代理） */
async function getJson(ctx, url, referer, timeout = 20000) {
  try {
    const res = await ctx.request.get(url, {
      headers: { referer: referer || '', 'accept-language': 'zh-CN,zh;q=0.9' },
      timeout,
    });
    if (typeof res.ok === 'function' && !res.ok()) return { status: res.status(), json: null };
    return { status: res.status(), json: await res.json().catch(() => null) };
  } catch (e) {
    return { status: 0, json: null, error: e.message };
  }
}

/** 抖音 sec_uid → 规范主页链接 */
function douyinUrlFromSec(sec) {
  const value = String(sec || '').trim();
  return /^MS4wLjAB[A-Za-z0-9_-]{10,}$/.test(value) ? `https://www.douyin.com/user/${value}` : '';
}

/** 同一个用户对象里的 UID 必须与本账号相符，推荐列表里的其他用户一律跳过。 */
function douyinSecForUid(text, uid) {
  const knownUid = String(uid || '').trim();
  if (!/^\d+$/.test(knownUid) || typeof text !== 'string') return '';
  let json;
  try {
    // 保留平台数字 UID 的原始精度，部分响应使用未加引号的长整数。
    json = JSON.parse(text.replace(/("(?:uid|user_id|userId)"\s*:\s*)(\d+)(?=\s*[,}])/g, '$1"$2"'));
  } catch {
    return '';
  }
  const pending = [json];
  const matches = new Set();
  while (pending.length) {
    const user = pending.pop();
    if (!user || typeof user !== 'object') continue;
    const ids = [user.uid, user.user_id, user.userId];
    if (ids.some((id) => String(id || '') === knownUid)) {
      const sec = String(user.sec_uid || user.secUid || user.sec_user_id || '').trim();
      if (douyinUrlFromSec(sec)) matches.add(sec);
    }
    for (const value of Object.values(user)) {
      if (value && typeof value === 'object') pending.push(value);
    }
  }
  return matches.size === 1 ? matches.values().next().value : '';
}

/** 头条 token → 规范主页链接（token 可能含 '='，不做 URL 编码，否则死链） */
function toutiaoUrlFromToken(token) {
  const value = String(token || '').trim().replace(/\/+$/, '');
  if (!/^(?=.*[A-Za-z])[A-Za-z0-9_\-=]{6,400}$/.test(value)) return '';
  return `https://www.toutiao.com/c/user/token/${value}/`;
}

/** 知乎 url_token → 主页链接（机构号是 /org/，个人号是 /people/） */
function zhihuUrlFromToken(token, kind) {
  const value = String(token || '').trim();
  if (!/^[A-Za-z0-9_-]{3,60}$/.test(value)) return '';
  return `https://www.zhihu.com/${kind === 'org' ? 'org' : 'people'}/${value}`;
}

/** 小红书 24 位 user_id → 主页链接 */
function xhsUrlFromUserId(id) {
  const value = String(id || '').trim();
  return XHS_USER_ID.test(value) ? `https://www.xiaohongshu.com/user/profile/${value}` : '';
}

/** 懂车帝 uid（纯数字）→ 主页链接 */
function dongchediUrlFromUid(uid) {
  const value = String(uid || '').trim();
  return /^\d{5,25}$/.test(value) ? `https://www.dongchedi.com/user/${value}` : '';
}

/** 快手 eid（3x 开头）→ 主页链接 */
function kuaishouUrlFromEid(eid) {
  const value = String(eid || '').trim();
  return /^3x[A-Za-z0-9_-]{5,40}$/.test(value) ? `https://www.kuaishou.com/profile/${value}` : '';
}

/**
 * 快手后台的接口都带 __NS_sig3 签名，自己再请求会 500002/10001，
 * 只能从页面自己发出的响应体里把 userIdStr（= eid）捞出来。
 */
function kuaishouEidFromBody(text) {
  const raw = String(text || '');
  const patterns = [/"userIdStr"\s*:\s*"([A-Za-z0-9_-]{6,40})"/, /"userEid"\s*:\s*"([A-Za-z0-9_-]{6,40})"/, /"eid"\s*:\s*"([A-Za-z0-9_-]{6,40})"/];
  for (const re of patterns) {
    const m = re.exec(raw);
    if (m && /^3x[A-Za-z0-9_-]{5,40}$/.test(m[1])) return m[1];
  }
  return '';
}

/** 从任意文本/URL 里抠出抖音 sec_uid、头条 token、抖音短链 */
function sniff(text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return { sec: '', token: '', short: '' };
  const user = DOUYIN_USER_URL.exec(raw);
  const token = TOUTIAO_TOKEN_RAW.exec(raw);
  const sec = (user && user[1]) || (DOUYIN_SEC.exec(raw) || [''])[0];
  const short = (/\bhttps?:\/\/v\.douyin\.com\/[A-Za-z0-9_]+\/?/.exec(raw) || [''])[0];
  return { sec: sec || '', token: (token && token[1]) || '', short: short || '' };
}

/**
 * 收网络响应体：只看平台自己域的 JSON/文本，限条数与体积，防止把一次探针拖成几十兆。
 * 命中回调即止。
 */
function watchBodies(page, hostRe, onText, limit = 40) {
  let count = 0;
  let stopped = false;
  const handler = async (response) => {
    if (stopped || count >= limit) return;
    try {
      const url = response.url();
      if (!hostRe.test(url)) return;
      const type = String(response.headers()['content-type'] || '');
      if (!/json|text|javascript/i.test(type)) return;
      const length = Number(response.headers()['content-length'] || 0);
      if (length > 800 * 1024) return;
      count += 1;
      const text = await response.text().catch(() => '');
      if (text && text.length < 800 * 1024) onText(text, url);
    } catch (e) {}
  };
  page.on('response', handler);
  return () => { stopped = true; try { page.off('response', handler); } catch (e) {} };
}

/** 页面上所有 <a href> 的绝对地址 + 文本 */
async function readAnchors(page) {
  try {
    return await page.evaluate(() => Array.from(document.querySelectorAll('a[href]')).map((a) => ({
      href: a.href || '',
      text: (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
    })));
  } catch (e) {
    return [];
  }
}

/** 账号名是否出现在这段文本里（宽松比较：去空白、忽略大小写） */
function looksLikeName(text, name) {
  const a = String(text || '').replace(/\s+/g, '').toLowerCase();
  const b = String(name || '').replace(/\s+/g, '').toLowerCase();
  if (!a || !b) return false;
  return a.includes(b) || b.includes(a.slice(0, 8));
}

/**
 * 头条：先创作者中心（URL / DOM / 首屏接口三条路），再点一次头像，
 * 都不行就搜账号 ID、最后拿自己一条作品页的作者链接兜底。
 */
async function probeToutiao(ctx, page, acc, attempts) {
  const name = (acc.platformProfile && acc.platformProfile.name) || acc.nickname || '';
  const userId = String((acc.platformProfile && acc.platformProfile.id) || '').trim();
  const found = [];

  const takeHttp = (raw, via) => {
    const s = sniff(raw);
    if (s.token) {
      const url = toutiaoUrlFromToken(decodeURIComponent(s.token));
      if (url) { found.push({ url, homeId: s.token, via }); return true; }
    }
    return false;
  };

  // 1) 创作者中心首屏：URL + DOM + 响应体一起看
  let stop = watchBodies(page, /toutiao\.com/, (text) => { if (!found.length) takeHttp(text, 'creator-api'); });
  await page.goto('https://mp.toutiao.com/profile_v4/index', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(3000);
  if (isLoginUrl(page.url())) { stop(); attempts.push('创作者中心 → 被重定向到登录页'); return { needLogin: true }; }
  takeHttp(page.url(), 'creator-url');
  if (!found.length) {
    for (const a of await readAnchors(page)) {
      if (TOUTIAO_TOKEN_URL.test(a.href) && (!name || looksLikeName(a.text, name) || !a.text)) {
        takeHttp(a.href, 'creator-dom');
        if (found.length) break;
      }
    }
  }
  stop();
  if (found.length) return found[0];

  // 2) 点头像：会跳到 /c/user/token/<token>/（可能新开标签页，也可能本页跳走）
  attempts.push('创作者中心首屏没找到 token，点头像重试');
  try {
    // 实测（2026-11-06）：头条号后台右上角头像是个 div（.auth-avator，背景图），
    // 点它会新开一个标签页到 /c/user/token/<token>/?enter_from=mp_profile —— 这就是权威主页地址。
    const avatar = page.locator('.auth-avator, .user-auth-avator, .user-panel').first();
    if (await avatar.count()) {
      const popup = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
      await avatar.click({ timeout: 5000 }).catch(() => {});
      const fresh = await popup;
      await page.waitForTimeout(2500);
      for (const p of [fresh, page, ...ctx.pages()].filter(Boolean)) {
        if (!p || p.isClosed()) continue;
        takeHttp(p.url(), 'creator-avatar-url');
        if (found.length) break;
        for (const a of await readAnchors(p)) {
          takeHttp(a.href, 'creator-avatar-dom');
          if (found.length) break;
        }
        if (found.length) break;
      }
      if (fresh && !fresh.isClosed()) await fresh.close().catch(() => {});
    } else {
      attempts.push('头像元素没找到（选择器未命中）');
    }
  } catch (e) {
    attempts.push('点头像失败：' + e.message.slice(0, 60));
  }
  if (found.length) return found[0];

  // 3) 搜账号 ID：结果里的作者主页链接
  if (userId) {
    attempts.push('搜账号 ID ' + userId);
    await page.goto('https://www.toutiao.com/search/?keyword=' + encodeURIComponent(userId), { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(2500);
    for (const a of await readAnchors(page)) {
      if (!TOUTIAO_TOKEN_URL.test(a.href)) continue;
      if (name && a.text && !looksLikeName(a.text, name)) continue;
      takeHttp(a.href, 'search-dom');
      if (found.length) break;
    }
    if (found.length) return found[0];
    attempts.push('搜索结果里没有匹配的作者主页链接');
  }

  // 4) 自己的一条作品页：作者卡片上的主页链接
  const work = (store.listContents({ accountId: acc.id }) || []).find((c) => /^https?:\/\/(?:www\.)?toutiao\.com\//.test(c.url || ''));
  if (work) {
    attempts.push('打开自己的作品页找作者链接：' + work.url);
    await page.goto(work.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(2500);
    for (const a of await readAnchors(page)) {
      if (!TOUTIAO_TOKEN_URL.test(a.href)) continue;
      if (name && a.text && !looksLikeName(a.text, name)) continue;
      takeHttp(a.href, 'work-page-dom');
      if (found.length) break;
    }
  }
  if (found.length) return found[0];
  return { reason: '没找到头条主页 token' };
}

/**
 * 抖音：先打开「我的主页」，再回创作者中心，按本账号 UID 核对响应里的 sec_uid。
 * 普通主页链接、推荐用户和剪贴板无法证明账号归属，只有同一用户对象 UID 相符才采纳。
 */
async function probeDouyin(ctx, page, acc, attempts) {
  const knownUid = String((acc.platformProfile && acc.platformProfile.id) || '').trim();
  if (!/^\d+$/.test(knownUid)) return { reason: '缺少抖音数字 UID，无法核对主页所属账号' };
  attempts.push('创作者中心用户接口，按 UID=' + knownUid + ' 核对 sec_uid');
  const response = await ctx.request.get('https://creator.douyin.com/web/api/media/user/info/', {
    headers: { referer: 'https://creator.douyin.com/creator-micro/home' },
    timeout: 15000,
  }).catch(() => null);
  if (response && response.ok()) {
    const sec = douyinSecForUid(await response.text().catch(() => ''), knownUid);
    if (sec) return { url: douyinUrlFromSec(sec), homeId: sec, via: 'creator-api-uid' };
  }
  const found = [];
  const stop = watchBodies(page, /^https?:\/\/(?:[A-Za-z0-9-]+\.)*douyin\.com\//, (text) => {
    if (found.length) return;
    const sec = douyinSecForUid(text, knownUid);
    if (sec) found.push({ url: douyinUrlFromSec(sec), homeId: sec, via: 'profile-api-uid' });
  }, 80);
  try {
    attempts.push('打开我的主页，按 UID=' + knownUid + ' 核对用户响应');
    await page.goto('https://www.douyin.com/user/self', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(4500);
    if (found.length) return found[0];
    attempts.push('回创作者中心，继续按本账号 UID 核对 sec_uid');
    await page.goto('https://creator.douyin.com/creator-micro/home', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(2500);
    if (found.length) return found[0];
    if (isLoginUrl(page.url())) return { needLogin: true, reason: '抖音创作者中心需要重新登录' };
    return { reason: '响应里没有与本账号 UID 一致的 sec_uid，无法确认主页归属' };
  } finally {
    stop();
  }
}


/** 账号名（优先平台昵称） */
function profileName(acc) {
  return String((acc.platformProfile && acc.platformProfile.name) || acc.nickname || '').trim();
}

/**
 * 在页面里扫「主页链接 + 可见文本」，文本用来核对是不是同一个号。
 * 搜索结果页的链接很多是别人的，必须靠名字或平台 ID 收敛。
 */
async function scanProfileAnchors(page, pattern) {
  try {
    return await page.evaluate((src) => {
      const re = new RegExp(src, 'i');
      const seen = new Set();
      const out = [];
      for (const a of Array.from(document.querySelectorAll('a[href]'))) {
        const m = re.exec(a.href);
        if (!m || seen.has(m[1])) continue;
        seen.add(m[1]);
        const card = a.closest('li, [class*="card"], [class*="item"], [class*="result"]') || a;
        out.push({
          id: m[1],
          href: a.href.split('#')[0].split('?')[0],
          text: (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
          cardText: (card.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        });
      }
      return out;
    }, pattern.source);
  } catch (e) {
    return [];
  }
}

/**
 * 知乎：搜索接口 search_v3?t=people 直接给 { name, url_token, id }。
 * 先用平台 ID 精确匹配（平台 ID 唯一且不受昵称改字影响），再退回名字全等。
 * 实测（2026-11-06）：两个号的平台 ID 都能在返回里精确命中。
 */
async function probeZhihu(ctx, page, acc, attempts) {
  const name = profileName(acc);
  const knownId = String((acc.platformProfile && acc.platformProfile.id) || '').trim();
  if (!name && !knownId) return { reason: '账号既没有昵称也没有平台 ID，无法搜索' };
  const referer = 'https://www.zhihu.com/search?type=people&q=' + encodeURIComponent(name || knownId);
  const api = 'https://www.zhihu.com/api/v4/search_v3?t=people&q=' + encodeURIComponent(name || knownId) + '&correction=1&offset=0&limit=20';
  attempts.push('知乎搜索接口 t=people');
  const { json, status } = await getJson(ctx, api, referer);
  const rows = (json && Array.isArray(json.data)) ? json.data : [];
  if (!rows.length) {
    attempts.push('知乎搜索接口没返回结果（status=' + status + '），可能被风控或未登录');
    return { reason: '知乎搜索接口没返回结果' };
  }
  const people = rows.map((r) => r.object || r).filter((o) => o && (o.url_token || o.urlToken));
  const toUrl = (o) => zhihuUrlFromToken(o.url_token || o.urlToken, /org/i.test(String(o.type || '')) ? 'org' : '');
  if (knownId) {
    const byId = people.find((o) => String(o.id || '') === knownId);
    const url = byId ? toUrl(byId) : '';
    if (url) return { url, via: 'search-api-id' };
    attempts.push('搜索结果里没有 id=' + knownId + ' 的账号，改用名字匹配');
  }
  const target = stripTags(name);
  const byName = people.filter((o) => stripTags(o.name) === target);
  if (byName.length === 1) {
    const url = toUrl(byName[0]);
    if (url) return { url, via: 'search-api-name' };
  }
  attempts.push(byName.length > 1 ? `同名账号 ${byName.length} 个，无法确认哪一个` : '按名字也没匹配到（同名/改名/搜索被折叠）');
  return { reason: byName.length > 1 ? '知乎搜索命中多个同名账号，请在详情里手工填' : '知乎没匹配到该账号' };
}

/**
 * 小红书：创作后台 user/info 直接回 userId（24 位，就是主页标识），比网页搜索可靠得多
 * —— 网页搜索要 www 域登录态，多数账号只在创作后台登录，搜出来是空的。
 */
async function probeXiaohongshu(ctx, page, acc, attempts) {
  const cfg = getPlatform('xiaohongshu') || {};
  if (cfg.profile && cfg.profile.url) {
    attempts.push('小红书创作后台 user/info');
    const { json, status } = await getJson(ctx, cfg.profile.url, (cfg.homeUrl || 'https://creator.xiaohongshu.com') + '/');
    const userId = String((json && json.data && (json.data.userId || json.data.user_id)) || '').trim();
    if (xhsUrlFromUserId(userId)) {
      return { url: xhsUrlFromUserId(userId), homeId: userId, via: 'creator-api' };
    }
    attempts.push('创作后台接口里没有 24 位 userId（status=' + status + '）');
  }
  const name = profileName(acc);
  if (name) {
    attempts.push('改用网页搜索（需要 www 登录态）');
    const url = 'https://www.xiaohongshu.com/search_result?keyword=' + encodeURIComponent(name) + '&type=user';
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(3500);
    const loggedOut = await page.evaluate(() => /登录后查看搜索结果/.test(document.body.innerText || '')).catch(() => false);
    if (loggedOut) { attempts.push('小红书网页端未登录，搜索页只显示登录提示'); return { needLogin: true, reason: '小红书网页搜索需要登录（创作后台登录不算）' }; }
    const hits = await scanProfileAnchors(page, /xiaohongshu\.com\/user\/profile\/([0-9a-f]{24})/);
    const hit = hits.find((h) => looksLikeName(h.cardText || h.text, name));
    if (hit) return { url: `https://www.xiaohongshu.com/user/profile/${hit.id}`, homeId: hit.id, via: 'search-dom' };
    attempts.push('搜索结果里没有匹配的小红书主页链接');
  }
  return { reason: '小红书没取到主页标识' };
}

/** 懂车帝：创作后台 user/info 回 uid（就是 /user/<uid> 的标识）；取不到再去搜索页对名字/ID */
async function probeDongchedi(ctx, page, acc, attempts) {
  const cfg = getPlatform('dongchedi') || {};
  if (cfg.profile && cfg.profile.url) {
    attempts.push('懂车帝创作后台 user/info');
    const { json, status } = await getJson(ctx, cfg.profile.url, cfg.profile.pageUrl || cfg.homeUrl);
    const uid = String((json && json.data && (json.data.uid || json.data.user_id || '')) || '').trim();
    if (dongchediUrlFromUid(uid)) return { url: dongchediUrlFromUid(uid), homeId: uid, via: 'creator-api' };
    attempts.push('创作后台接口里没有 uid（status=' + status + '）');
  }
  const name = profileName(acc);
  const knownId = String((acc.platformProfile && acc.platformProfile.id) || '').trim();
  const keyword = name || knownId;
  if (!keyword) return { reason: '懂车帝没取到 uid，也没有可搜索的名字' };
  attempts.push('懂车帝搜索页：' + keyword);
  await page.goto('https://www.dongchedi.com/search?keyword=' + encodeURIComponent(keyword), { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(3500);
  const hits = await scanProfileAnchors(page, /dongchedi\.com\/user\/(\d{5,25})/);
  const byId = knownId ? hits.find((h) => h.id === knownId) : null;
  if (byId) return { url: `https://www.dongchedi.com/user/${byId.id}`, homeId: byId.id, via: 'search-dom-id' };
  const byName = hits.find((h) => looksLikeName(h.text || h.cardText, name));
  if (byName) return { url: `https://www.dongchedi.com/user/${byName.id}`, homeId: byName.id, via: 'search-dom-name' };
  attempts.push('搜索结果里没有匹配的懂车帝主页链接');
  return { reason: '懂车帝没匹配到该账号' };
}

/**
 * 快手：接口全要 __NS_sig3 签名，自己发请求一律 500002/10001 —— 只能搭页面自己的便车：
 * 内容管理页会发 works/v2/video/pc/photo/list，响应里带 userIdStr（= eid，3x 开头）。
 * 拿到 eid 就能拼 https://www.kuaishou.com/profile/<eid>。
 * 实在拿不到再退回网页搜索（该平台搜索要登录态，多数情况为空）。
 */
async function probeKuaishou(ctx, page, acc, attempts) {
  const holder = { eid: '' };
  const stop = watchBodies(page, /kuaishou\.com/, (text) => {
    if (!holder.eid) holder.eid = kuaishouEidFromBody(text);
  }, 80);

  attempts.push('快手创作后台：拦截内容管理页自己发的接口（接口要签名，不能自己请求）');
  await page.goto('https://cp.kuaishou.com/article/manage/video', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(5500);
  if (!holder.eid) {
    attempts.push('内容管理页没捞到，改开后台首页');
    await page.goto('https://cp.kuaishou.com/profile', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(5000);
  }
  stop();
  if (holder.eid) {
    return { url: kuaishouUrlFromEid(holder.eid), homeId: holder.eid, via: 'creator-capture' };
  }
  attempts.push('后台接口里没有 userIdStr（可能没登录或页面结构变了）');

  const name = profileName(acc);
  if (!name) return { reason: '快手后台没捞到 eid，账号也没有昵称可搜索' };
  const q = encodeURIComponent(name);
  for (const url of ['https://www.kuaishou.com/search/user?searchKey=' + q, 'https://www.kuaishou.com/search/video?searchKey=' + q]) {
    attempts.push('快手搜索页：' + url.replace('https://www.kuaishou.com', ''));
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(5000);
    const hits = await scanProfileAnchors(page, /kuaishou\.com\/profile\/([A-Za-z0-9_-]{6,40})/);
    const hit = hits.find((h) => looksLikeName(h.cardText || h.text, name)) || (hits.length === 1 ? hits[0] : null);
    if (hit) return { url: kuaishouUrlFromEid(hit.id), homeId: hit.id, via: 'search-dom' };
    attempts.push(hits.length ? `命中 ${hits.length} 个主页但对不上名字` : '搜索页没有渲染出主页链接');
  }
  return { reason: '快手没取到 eid（后台接口无 userIdStr，搜索页也不返回结果），请在详情里手工填一次' };
}

const RECIPES = {
  toutiao: probeToutiao,
  douyin: probeDouyin,
  zhihu: probeZhihu,
  xiaohongshu: probeXiaohongshu,
  dongchedi: probeDongchedi,
  kuaishou: probeKuaishou,
};


/**
 * 探一个账号的主页链接（不落库）。
 * @returns {Promise<{ok:boolean,url?:string,homeId?:string,via?:string,needLogin?:boolean,reason?:string,attempts:string[]}>}
 */
async function probeHomeLink(acc, opts = {}) {
  if (!acc || !acc.id) return { ok: false, reason: '账号不存在', attempts: [] };
  const recipe = RECIPES[acc.platform];
  if (!recipe) return { ok: false, reason: '该平台暂不支持浏览器读取主页链接', attempts: [] };

  const platform = getPlatform(acc.platform) || {};
  const attempts = [];
  // 已手工填写的不动，避免覆盖用户明确指定的地址
  const manual = normalizeHomeUrl(acc.homePage);
  if (manual && (acc.homePageSource || 'manual') !== 'probe') {
    return { ok: true, url: manual, via: 'manual', attempts, skipped: 'manual' };
  }

  let opened;
  try {
    opened = await browser.open(acc, {
      headless: opts.headless !== false,
      newPage: true,
      navigateIfReused: false,
      url: platform.homeUrl || 'about:blank',
    });
  } catch (e) {
    return { ok: false, reason: '启动浏览器失败：' + e.message, attempts };
  }

  const page = opened.page || (opened.context ? await opened.context.newPage().catch(() => null) : null);
  if (!page) {
    if (!opened.reused) await opened.context.close().catch(() => {});
    return { ok: false, reason: '拿不到可用标签页', attempts };
  }

  try {
    const r = await recipe(opened.context, page, acc, attempts);
    if (r && r.url) {
      store.addLog(acc.id, 'home-link', `浏览器读取主页链接成功（${r.via}）：${r.url}`, 'success');
      return { ok: true, url: r.url, homeId: r.homeId || '', via: r.via || '', attempts };
    }
    const needLogin = !!(r && r.needLogin);
    const reason = (r && r.reason) || (needLogin ? '登录态已失效' : '没找到主页链接');
    store.addLog(acc.id, 'home-link', `浏览器读取主页链接失败：${reason}｜${attempts.join(' | ')}`, 'error');
    return { ok: false, reason, needLogin, attempts };
  } catch (e) {
    store.addLog(acc.id, 'home-link', `浏览器读取主页链接异常：${e.message}｜${attempts.join(' | ')}`, 'error');
    return { ok: false, reason: '读取异常：' + e.message, attempts };
  } finally {
    await page.close().catch(() => {});
    // 我们自己拉起的浏览器（非复用）用完就关，别在后台挂一堆窗口
    if (!opened.reused && opened.context) {
      const pages = opened.context.pages().filter((p) => !p.isClosed());
      if (!pages.length) await opened.context.close().catch(() => {});
    }
  }
}

/**
 * 探到就把链接落库（写 homePage，来源 probe）。
 * 手工填写的绝不被覆盖；探不到不改任何字段。
 */
async function probeAndSave(acc, opts = {}) {
  const result = await probeHomeLink(acc, opts);
  if (!result.ok || !result.url) return Object.assign({}, result, { saved: false });
  const current = normalizeHomeUrl(acc.homePage);
  if (current && (acc.homePageSource || 'manual') !== 'probe') {
    return Object.assign({}, result, { saved: false, url: current, via: 'manual' });
  }
  store.updateAccount(acc.id, {
    homePage: result.url,
    homePageSource: 'probe',
    homePageAt: new Date().toISOString(),
  });
  return Object.assign({}, result, { saved: true });
}

module.exports = {
  PROBE_PLATFORMS,
  probeHomeLink,
  probeAndSave,
  // 纯函数，测试用
  sniff,
  douyinUrlFromSec,
  douyinSecForUid,
  toutiaoUrlFromToken,
  zhihuUrlFromToken,
  xhsUrlFromUserId,
  dongchediUrlFromUid,
  kuaishouUrlFromEid,
  kuaishouEidFromBody,
  looksLikeName,
};
