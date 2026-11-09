'use strict';
/**
 * 账号「公开主页链接」解析 —— 全项目主页链接规则的唯一口径。
 *
 * 输入一个本地账号（lib/store.js 的 account）与它的平台 id，输出该账号在平台侧的
 * 公开主页地址，供账号页、导出、概览等所有需要展示主页的入口复用。
 * 任何新页面/新接口想显示主页链接，都必须走这里，不要各自拼模板。
 *
 * 解析优先级（严格按此顺序，见 resolveHomeLink）：
 *   1. 账号上手工填写的 homePage（经 normalizeHomeUrl 校验通过）—— source=manual
 *   2. 平台没有公开主页（公众号 / 企鹅号）—— reason=no_home_page
 *   3. 平台有主页但本项目暂无可靠规则（搜狐 / 易车 / 一点）—— reason=platform_unsupported
 *   4. 有规则但账号缺可用标识 / 标识形态不符 —— reason=id_unconfirmed
 *   5. 规则可用 —— 模板拼出链接，source=derived，reason=ok
 *   6. 上面 2~4 都拿不到链接时，若调用方愿意提供作品列表，用这个号的一条代表作顶上
 *      —— source=work，reason=work_fallback（说明列会写清本来为什么没拿到）
 *
 * 注意：platformProfile.id 在不同平台语义不同。
 *   例如抖音它是数字 uid，不是 sec_uid，直接套 /user/{id} 会拼出死链，
 *   所以抖音只认 platformProfile.homeId（另一路采集写入）。
 * 每个规则的 keys / pattern 就是为了挡住这类误拼。
 *
 * 已知采集缺口（2026-11-06 实测 db.json）：
 *   抖音创作者中心 user/info 只回数字 uid、不给 sec_uid；
 *   头条号 user/profile/auth/info 只回纯数字 media_id（套 /c/user/token/ 是死链）。
 *   这两个平台的 homeId 目前基本采不到 → 它们**必然**落到作品兜底，不是新 bug。
 */
const platforms = require('./platforms');

/** 平台确实没有可导出的公开主页 */
const NO_HOME_PLATFORMS = ['channels', 'wechat', 'qq'];

/* 「作品代替主页」是**所有平台**的最后兜底，不再是视频号专属：
 *   视频号没有对外主页、只能给作品分享短链；
 *   抖音/头条/小红书/快手这类平台主页要 sec_uid / user_token 才能拼，而创作者中心接口
 *   只回数字 uid，采集侧拿不到 → 拼不出来；
 *   搜狐/易车/一点压根没有稳定规则。
 * 与其导出一列空链接让人手工补，不如用账号自己的作品顶上（作品页本来就是公开可访问的），
 * 来源列写清楚「作品代替」，说明列写明用的是哪一条。
 * 只有调用方给了作品列表（options.contents / contentLookup）才会尝试。 */

/**
 * 平台主页规则表。只写已验证可用的模板，不要臆造。
 * label        —— 中文名，用于日志与提示
 * url          —— 模板，{id} 为标识占位
 * keys         —— 从账号取标识的候选顺序，支持点路径
 * pattern      —— 标识必须匹配，防止把别的字段误当标识
 * requiresText —— 规则不可用时给用户看的说明
 */
const RULES = {
  weibo: {
    label: '微博',
    url: 'https://weibo.com/u/{id}',
    keys: ['platformProfile.homeId', 'platformProfile.id'],
    pattern: /^\d{6,20}$/,
    requiresText: '需要微博数字 UID',
  },
  bilibili: {
    label: 'B 站',
    url: 'https://space.bilibili.com/{id}',
    keys: ['platformProfile.homeId', 'platformProfile.id'],
    pattern: /^\d{4,16}$/,
    requiresText: '需要 B 站 mid',
  },
  baijiahao: {
    label: '百家号',
    url: 'https://baijiahao.baidu.com/u?app_id={id}',
    keys: ['platformProfile.homeId', 'platformProfile.id'],
    pattern: /^\d{6,20}$/,
    requiresText: '需要百家号 app_id',
  },
  autohome: {
    label: '汽车之家',
    url: 'https://i.autohome.com.cn/{id}',
    keys: ['platformProfile.homeId', 'platformProfile.id'],
    pattern: /^\d{5,12}$/,
    requiresText: '需要汽车之家用户 ID',
  },
  dongchedi: {
    label: '懂车帝',
    url: 'https://www.dongchedi.com/user/{id}',
    keys: ['platformProfile.homeId', 'platformProfile.id'],
    pattern: /^\d{6,25}$/,
    requiresText: '需要懂车帝用户 ID',
  },
  // 抖音的 platformProfile.id 是数字 uid，不是 sec_uid，只认 homeId
  douyin: {
    label: '抖音',
    url: 'https://www.douyin.com/user/{id}',
    keys: ['platformProfile.homeId'],
    pattern: /^MS4wLjAB[A-Za-z0-9_-]{10,}$/,
    requiresText: '需要抖音 sec_uid',
  },
  xiaohongshu: {
    label: '小红书',
    url: 'https://www.xiaohongshu.com/user/profile/{id}',
    keys: ['platformProfile.homeId'],
    pattern: /^[0-9a-f]{24}$/,
    requiresText: '需要小红书 user_id（24 位）',
  },
  zhihu: {
    label: '知乎',
    url: 'https://www.zhihu.com/people/{id}',
    keys: ['platformProfile.homeId'],
    pattern: /^[A-Za-z0-9_-]{3,60}$/,
    requiresText: '需要知乎 url_token',
  },
  kuaishou: {
    label: '快手',
    url: 'https://www.kuaishou.com/profile/{id}',
    keys: ['platformProfile.homeId'],
    pattern: /^[A-Za-z0-9_-]{6,40}$/,
    requiresText: '需要快手 eid',
  },
  toutiao: {
    label: '今日头条',
    url: 'https://www.toutiao.com/c/user/token/{id}/',
    keys: ['platformProfile.homeId'],
    // 头条 user token 是 base64 形态，必然含字母；这里额外要求「至少一个字母」，
    // 挡掉后台 media_id（纯数字）——数字串能过字符集校验，但拼出来是死链。
    // 头条 token 实测有两种：作品页作者卡 ~60 字符，创作者中心点头像开出的主页是 200+ 字符长串。
    // 上限放到 400（与 lib/home-link-probe.js 一致），下限仍要求至少含一个字母——纯数字 media_id 是死链。
    pattern: /^(?=.*[A-Za-z])[A-Za-z0-9_\-=]{6,400}$/,
    requiresText: '需要头条 user token',
  },
};

/** 平台 id 对应的规则，没有则 null */
function homeRuleFor(platformId) {
  if (!platformId || typeof platformId !== 'string') return null;
  return RULES[platformId] || null;
}

/** 取点路径值，如 'platformProfile.homeId' */
function pickPath(source, path) {
  if (!source || typeof source !== 'object') return undefined;
  let current = source;
  for (const part of String(path).split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

/**
 * 规范化用户输入的主页链接。
 * 补协议、只留 http/https、校验 host 形态；非法一律返回 ''（绝不抛错）。
 */
function normalizeHomeUrl(input) {
  if (typeof input !== 'string') return '';
  let text = input.trim();
  if (!text) return '';
  // 长度上限：明显不是链接的长文本
  if (text.length > 500) return '';
  // 未编码的空白/换行说明不是 URL
  if (/\s/.test(text)) return '';

  // 带其它协议（ftp:、javascript:、data: …）一律拒绝，不尝试补全
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text);
  if (scheme && !/^https?$/i.test(scheme[1]) && !text.startsWith('//')) return '';

  if (text.startsWith('//')) text = 'https:' + text;
  else if (!/^https?:\/\//i.test(text)) text = 'https://' + text;

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '';
  }
  if (!/^https?:$/.test(parsed.protocol)) return '';
  // host 只接受 ASCII 域名/IP + 可选端口（中文域名、裸词一律当非法）
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/.test(parsed.host)) return '';
  if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname)) return '';
  return 'https://' + parsed.host + parsed.pathname + parsed.search + parsed.hash;
}

/** 只接受 http/https 的地址，其余（空串、相对路径、javascript: 等）一律当没有 */
function httpUrl(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    return /^https?:$/.test(parsed.protocol) ? text : '';
  } catch {
    return '';
  }
}

function workViews(item) {
  const stats = item && item.stats && typeof item.stats === 'object' ? item.stats : {};
  const n = Number(stats.views);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function workTime(item) {
  const t = Date.parse((item && item.publishedAt) || '');
  return Number.isFinite(t) ? t : 0;
}

/**
 * 从作品列表里挑一条能顶替主页的：播放量最高，并列取最新的一条。
 *
 * 只认已经有链接的记录：视频号的 url 常年是空的，要用 nonceId 换分享短链才会写进
 * shareUrl，所以没换过链接的作品直接跳过（宁可选个播放低的，也不导出空链接）。
 */
function pickWorkLink(contents) {
  const list = Array.isArray(contents) ? contents : [];
  let best = null;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const url = httpUrl(item.shareUrl) || httpUrl(item.url);
    if (!url) continue;
    const candidate = {
      url,
      title: typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim() : '',
      views: workViews(item),
      publishedAt: typeof item.publishedAt === 'string' ? item.publishedAt : '',
    };
    if (!best || candidate.views > best.views) { best = candidate; continue; }
    if (candidate.views === best.views && workTime(candidate) > workTime(best)) best = candidate;
  }
  return best;
}

/**
 * 只算「平台主页」这一步（手工值 → 无主页 → 无规则 → 标识不符 → 模板推导），
 * 不碰作品兜底。作品兜底在 resolveHomeLink 里做，这样批量解析可以「先算便宜的，
 * 算不出来才去查作品」，避免给每个账号都白读一遍作品库。
 * 返回 { url, source, reason, platformIdOnPlatform, rejected? }
 */
function resolvePlatformHomeLink(platformId, account) {
  const acc = account && typeof account === 'object' ? account : {};

  // 1) 用户手工填写优先；浏览器探针写进来的同样存 homePage，但来源要如实标成 probe
  const manual = normalizeHomeUrl(acc.homePage);
  if (manual) {
    return { url: manual, source: acc.homePageSource === 'probe' ? 'probe' : 'manual', reason: 'ok', platformIdOnPlatform: '' };
  }

  // 2) 平台没有公开主页（能不能用作品顶，交给上层决定）
  if (NO_HOME_PLATFORMS.includes(platformId)) {
    return { url: '', source: '', reason: 'no_home_page', platformIdOnPlatform: '' };
  }

  // 3) 暂无规则
  const rule = homeRuleFor(platformId);
  if (!rule) return { url: '', source: '', reason: 'platform_unsupported', platformIdOnPlatform: '' };

  // 4) 按 keys 顺序取标识，第一个形态符合的才用
  let rejected = '';
  for (const key of rule.keys) {
    const raw = pickPath(acc, key);
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const id = String(raw).trim();
    if (!id) continue;
    if (!rule.pattern.test(id)) {
      if (!rejected) rejected = id;
      continue;
    }
    // pattern 已把标识限制在安全字符集内（含头条 token 的 '='），直接替换即可，
    // 不能再 encodeURIComponent，否则 '=' 会被转义成 %3D 拼出死链。
    return {
      url: rule.url.replace('{id}', id),
      source: 'derived',
      reason: 'ok',
      platformIdOnPlatform: id,
    };
  }

  // 5) 有规则但缺可用标识（rejected 非空说明"有值但形态不符"，别拼死链）
  return { url: '', source: '', reason: 'id_unconfirmed', platformIdOnPlatform: '', rejected };
}

/**
 * 解析单个账号的主页链接：先按平台规则算，算不出来再用这个账号的作品顶上。
 * options.contents —— 该账号的作品列表；不传 = 不尝试作品兜底（返回原始的失败结果）。
 * 返回 { url, source, reason, platformIdOnPlatform, work?, workMissing? }
 */
function resolveHomeLink(platformId, account, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const base = resolvePlatformHomeLink(platformId, account);
  if (base.url) return base;
  // 没给作品列表就老老实实报「为什么没有」，不要假装查过
  if (!Array.isArray(opts.contents)) return base;
  const work = pickWorkLink(opts.contents);
  if (work) {
    return Object.assign({}, base, {
      url: work.url,
      source: 'work',
      reason: 'work_fallback',
      platformIdOnPlatform: '',
      work,
      // 记下"本来是为什么拿不到主页"，说明列要据此写清楚原因
      baseReason: base.reason,
    });
  }
  // 查过作品才知道"确实没得用"，这个标记只影响提示文案
  return Object.assign({}, base, { workMissing: true });
}

/** 说明里的作品标题别太长，表格一列放不下 */
function shortTitle(title, max = 40) {
  const text = String(title || '').trim();
  if (!text) return '';
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/** 每种 reason 给前端直接展示的中文说明 */
function noteFor(info, rule, platformName) {
  const reason = (info && info.reason) || '';
  const source = (info && info.source) || '';
  const rejected = info && info.rejected;
  const work = info && info.work;
  const where = platformName || '该平台';
  // 作品代替是兜底：先说清"主页为什么没拿到"，再说"用了哪条作品"
  if (reason === 'work_fallback') {
    const base = info && info.baseReason;
    const why = base === 'no_home_page' ? `${where}没有公开主页链接`
      : base === 'platform_unsupported' ? `${where}暂无稳定主页规则`
        : `${where}主页标识没取到`;
    const views = work && work.views ? `，播放 ${String(work.views)}` : '';
    return `${why}，已用代表作品「${shortTitle(work && work.title) || '未命名作品'}」代替${views}`;
  }
  const tip = info && info.workMissing ? '；也没有可代替的作品链接（先在作品列表里对一条作品「取分享链接」）' : '';
  if (reason === 'ok') {
    if (source === 'manual') return '使用手工填写的主页链接';
    if (source === 'probe') return '浏览器进主页读到的链接';
    return '按平台规则生成的主页链接';
  }
  if (reason === 'no_home_page') return `${where}没有公开主页链接${tip}`;
  if (reason === 'platform_unsupported') return `该平台暂无稳定主页规则，可手工填写${tip}`;
  if (reason === 'id_unconfirmed' && rejected) {
    // 有平台 ID 但套不上主页格式（如抖音给的是 uid 不是 sec_uid），
    // 直接说清"为什么这个号拿不到"，比笼统的"缺少标识"更好排查。
    const who = rule && rule.label ? rule.label : '';
    return `平台标识「${rejected}」不符合${who}主页格式，可在详情里手工填写主页链接${tip}`;
  }
  const hint = rule && rule.requiresText ? String(rule.requiresText).replace(/^需要/, '') : '账号标识';
  return '缺少' + hint + '，可在详情里手工填写主页链接' + tip;
}

/**
 * 批量解析。platformLookup 可选，默认用 lib/platforms.getPlatform 取平台中文名。
 * options.contentLookup(accountId) 可选：返回该账号的作品列表，用于「作品代替主页」兜底。
 * **只在按规则算不出链接的账号上调用**——能正常拼出主页的账号一次都不查作品（懒加载）。
 * 返回行数与入参一致，拿不到链接的行 url 为空字符串且 note 非空。
 */
function buildHomeLinks(accounts, platformLookup, options) {
  const list = Array.isArray(accounts) ? accounts : [];
  const lookup = typeof platformLookup === 'function' ? platformLookup : (id) => platforms.getPlatform(id);
  const contentLookup = options && typeof options.contentLookup === 'function' ? options.contentLookup : null;
  return list.map((account) => {
    const acc = account && typeof account === 'object' ? account : {};
    const platformId = acc.platform || '';
    // 先按平台规则算（纯函数、零成本）；算不出来才去翻作品库
    let info = resolvePlatformHomeLink(platformId, acc);
    if (!info.url && contentLookup) {
      info = resolveHomeLink(platformId, acc, { contents: contentLookup(acc.id || '') });
    }
    const profile = acc.platformProfile && typeof acc.platformProfile === 'object' ? acc.platformProfile : {};
    const platform = lookup(platformId);
    const platformName = (platform && platform.name) || acc.platformName || platformId;
    return {
      accountId: acc.id || '',
      nickname: acc.nickname || '',
      group: acc.group || '',
      platform: platformId,
      platformName,
      profileName: profile.name || acc.nickname || '',
      platformAccountId: profile.id || '',
      url: info.url,
      source: info.source,
      reason: info.reason,
      // 作品代替主页时把作品信息单独带出来，前端/表格不用去解析 note 文本
      workTitle: info.work ? info.work.title : '',
      workPublishedAt: info.work ? info.work.publishedAt : '',
      workViews: info.work ? info.work.views : 0,
      note: noteFor(info, homeRuleFor(platformId), platformName),
    };
  });
}

module.exports = {
  RULES,
  NO_HOME_PLATFORMS,
  normalizeHomeUrl,
  homeRuleFor,
  httpUrl,
  pickWorkLink,
  resolvePlatformHomeLink,
  resolveHomeLink,
  buildHomeLinks,
};
