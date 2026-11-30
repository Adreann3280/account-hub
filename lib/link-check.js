'use strict';

/**
 * 发布链接核对。
 *
 * 负责三件事：
 *  1. 从用户粘贴的「平台名 + 作品链接」文本里解析出每条链接及其声明的平台；
 *  2. 识别链接实际属于哪个平台（含短链、跳转后的 finalUrl），并可选地抓取发布页元信息；
 *  3. 把发布页封面与本批次封面（以及视频首帧）做多比例 dHash 比对。
 *
 * 设计原则与 lib/store.js、lib/cover-derive.js 保持一致：软失败。
 * 单条链接的任何异常都只落到该条结果的 issues 上，绝不让整个 checkLinks 抛出。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const DEFAULT_TIMEOUT_MS = 12000;
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_CONCURRENCY = 3;
const DEFAULT_MAX_VARIANTS = 8;

// dHash 只能看到亮度梯度的方向，纯色图的 64 位 dHash 全都是 0，
// 因此仅靠汉明距离无法区分「红色纯色图」和「蓝色纯色图」。
// 这里额外做一次平均颜色校验：当 dHash 相似但平均颜色差异很大时判为不同封面。
const COLOR_VETO_DISTANCE = 80;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/* -------------------------------------------------------------------------- */
/* 平台链接规则                                                                */
/* -------------------------------------------------------------------------- */

/**
 * id -> 链接特征。
 * hosts / shortHosts 用后缀匹配（host 等于或以上级域名结尾都算）。
 * pathPatterns 只针对 pathname + search 判断。
 */
const PLATFORM_LINKS = {
  douyin: {
    name: '抖音',
    hosts: ['douyin.com', 'iesdouyin.com'],
    pathPatterns: [/^\/video\//, /^\/note\//, /^\/share\/video\//],
    shortHosts: ['v.douyin.com'],
  },
  xiaohongshu: {
    name: '小红书',
    hosts: ['xiaohongshu.com'],
    pathPatterns: [/^\/explore\//, /^\/discovery\/item\//],
    shortHosts: ['xhslink.com'],
  },
  channels: {
    name: '微信视频号',
    hosts: ['channels.weixin.qq.com', 'weixin.qq.com'],
    pathPatterns: [/^\/sph/, /^\/web\/sph/, /^\/finder/],
    shortHosts: [],
  },
  kuaishou: {
    name: '快手',
    hosts: ['kuaishou.com', 'kuaishouapp.com'],
    pathPatterns: [/^\/short-video\//, /^\/fw\/photo\//, /^\/video\//],
    shortHosts: ['v.kuaishou.com'],
  },
  bilibili: {
    name: 'B 站',
    hosts: ['bilibili.com', 'bilibili.tv'],
    pathPatterns: [/^\/video\/(?:BV|av|ep)/i, /^\/bangumi\/play\//i],
    shortHosts: ['b23.tv'],
  },
  weibo: {
    name: '微博',
    hosts: ['weibo.com', 'weibo.cn', 'm.weibo.cn'],
    pathPatterns: [/^\/\d+\/[A-Za-z0-9]+/, /^\/detail\//, /^\/status\//, /^\/tv\/show\//],
    shortHosts: [],
  },
  zhihu: {
    name: '知乎',
    hosts: ['zhihu.com'],
    pathPatterns: [/^\/zvideo\//, /^\/question\/\d+\/answer\/\d+/, /^\/p\/\d+/],
    shortHosts: [],
  },
  toutiao: {
    name: '今日头条',
    hosts: ['toutiao.com'],
    pathPatterns: [/^\/video\//, /^\/article\//, /^\/w\/\d+/, /^\/i\d+/],
    shortHosts: [],
  },
  baijiahao: {
    name: '百家号',
    hosts: ['baijiahao.baidu.com'],
    pathPatterns: [/^\/s\b/],
    shortHosts: [],
  },
  sohu: {
    name: '搜狐号',
    hosts: ['sohu.com'],
    pathPatterns: [/^\/a\/\d+/, /^\/v\/\d+/, /^\/n\//],
    shortHosts: [],
  },
  yiche: {
    name: '易车',
    hosts: ['yiche.com'],
    pathPatterns: [/^\/video\//, /^\/news\//, /^\/kuan\//],
    shortHosts: [],
  },
  autohome: {
    name: '汽车之家',
    hosts: ['autohome.com.cn'],
    pathPatterns: [/^\/news\//, /^\/video\//, /^\/drive\//],
    shortHosts: [],
  },
  dongchedi: {
    name: '懂车帝',
    hosts: ['dongchedi.com'],
    pathPatterns: [/^\/video\//, /^\/article\//, /^\/motor\//],
    shortHosts: [],
  },
  yidian: {
    name: '一点号',
    hosts: ['yidianzixun.com'],
    pathPatterns: [/^\/article\//],
    shortHosts: [],
  },
  xccqc: {
    name: '星车场',
    hosts: ['xccqc.net', 'xccqc.com'],
    pathPatterns: [/^\/video\//, /^\/article\//, /^\/news\//],
    shortHosts: [],
  },
  qq: {
    name: '企鹅号',
    hosts: ['om.qq.com', 'page.om.qq.com', 'new.qq.com'],
    pathPatterns: [/^\/omn\//, /^\/rain\/a\//, /^\/page\//, /^\/c\//],
    shortHosts: [],
  },
  wechat: {
    name: '微信公众号',
    hosts: ['mp.weixin.qq.com', 'weixin.qq.com'],
    pathPatterns: [/^\/s\b/],
    shortHosts: [],
  },
  netease: {
    name: '网易号',
    hosts: ['163.com', 'netease.com'],
    pathPatterns: [/^\/article\//, /^\/video\//, /^\/dy\/article\//],
    shortHosts: [],
  },
  dayu: {
    name: '大鱼号',
    hosts: ['dayu.163.com', 'mp.dayu.163.com'],
    pathPatterns: [/^\/v\/\d+/, /^\/article\//],
    shortHosts: [],
  },
  qctt: {
    name: '汽车头条',
    hosts: ['qctt.cn', 'qctt.com'],
    pathPatterns: [/^\/article\//, /^\/video\//],
    shortHosts: [],
  },
  xigua: {
    name: '西瓜视频',
    hosts: ['ixigua.com', 'xigua.com'],
    pathPatterns: [/^\/\d+\/?$/, /^\/video\//],
    shortHosts: [],
  },
};

/**
 * 平台名别名。extractEntries 会把别名绑定到离它最近的 URL。
 * 这里故意包含英文 id，方便粘贴「douyin https://…」这种写法。
 */
const PLATFORM_ALIASES = {
  douyin: ['抖音', '抖音号', '抖音短视频', 'douyin'],
  xiaohongshu: ['小红书', '小红书号', 'xhs', 'xiaohongshu', '红书'],
  channels: ['微信视频号', '视频号', 'channels'],
  kuaishou: ['快手', '快手号', 'kuaishou', 'gifshow'],
  bilibili: ['B站', 'bilibili', '哔哩哔哩', 'bili'],
  weibo: ['微博', '新浪微博', 'weibo'],
  zhihu: ['知乎', 'zhihu'],
  toutiao: ['今日头条', '头条号', '头条', 'toutiao'],
  baijiahao: ['百家号', '百家', 'baijiahao'],
  sohu: ['搜狐号', '搜狐', 'sohu'],
  yiche: ['易车号', '易车', 'yiche'],
  autohome: ['汽车之家', '之家', 'autohome'],
  dongchedi: ['懂车帝', 'dongchedi', 'dcar'],
  yidian: ['一点号', '一点资讯', 'yidian', 'yidianzixun'],
  xccqc: ['星车场', '星车场号', 'xccqc'],
  qq: ['企鹅号', '企鹅', 'qq号', 'qq'],
  wechat: ['微信公众号', '公众号', '微信', 'wechat', 'mp.weixin'],
  netease: ['网易号', '网易', 'netease', '163'],
  dayu: ['大鱼号', '大鱼', 'dayu'],
  qctt: ['汽车头条', 'qctt'],
  xigua: ['西瓜视频', '西瓜', 'xigua', 'ixigua'],
};

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                  */
/* -------------------------------------------------------------------------- */

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isAsciiWordChar(ch) {
  return /[a-z0-9]/i.test(ch || '');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hostMatches(host, pattern) {
  const h = String(host || '')
    .toLowerCase()
    .replace(/\.$/, '');
  const p = String(pattern || '')
    .toLowerCase()
    .replace(/^\./, '')
    .replace(/\.$/, '');
  if (!h || !p) return false;
  return h === p || h.endsWith('.' + p);
}

function normalizeHostname(hostname) {
  return String(hostname || '')
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.$/, '');
}

/**
 * 宽松地把一段文本解析成 URL。
 * 支持 http(s)://、//host/path、www.example.com/path。
 * 解析失败或不是 http(s) 时返回 null。
 */
function parseUrlLoose(raw) {
  let text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  text = text.replace(/&amp;/gi, '&');
  if (text.startsWith('//')) {
    text = 'https:' + text;
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[\/?#]|$)/i.test(text)) return null;
    text = 'https://' + text;
  }
  let url;
  try {
    url = new URL(text);
  } catch (_err) {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  return url;
}

function isHttpUrl(raw) {
  const parsed = parseUrlLoose(raw);
  if (!parsed) return false;
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

function parseIPv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host || ''));
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isPrivateIPv4(parts) {
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // 链路本地 / 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // 组播/保留
  return false;
}

function isPrivateIPv6(host) {
  const h = normalizeHostname(host);
  if (!h) return true;
  if (h === '::' || h === '::1') return true;
  if (h.startsWith('::ffff:')) {
    const v4 = parseIPv4(h.slice('::ffff:'.length));
    return v4 ? isPrivateIPv4(v4) : true;
  }
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // fc00::/7
  if (/^fe[89ab]/.test(h)) return true; // fe80::/10
  return false;
}

/**
 * 判断 URL 是否指向本机 / 内网 / 云元数据。
 * 解析失败返回 false（交给 invalid-url 处理）。
 */
function isPrivateAddress(raw) {
  const parsed = raw instanceof URL ? raw : parseUrlLoose(raw);
  if (!parsed) return false;
  const host = normalizeHostname(parsed.hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === 'metadata.google.internal') return true;
  const v4 = parseIPv4(host);
  if (v4) return isPrivateIPv4(v4);
  if (host.includes(':')) return isPrivateIPv6(host);
  return false;
}

/* -------------------------------------------------------------------------- */
/* URL 规范化                                                                  */
/* -------------------------------------------------------------------------- */

// 只影响曝光统计、不影响作品内容的参数，直接丢弃。
const TRACKING_EXACT = new Set([
  'from',
  'spm',
  'source',
  'share',
  'share_source',
  'share_from',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_tag',
  'shareid',
  'share_id',
  'share_token',
  'sharesource',
  'is_share',
  'is_copy_url',
  'is_from',
  'is_from_web',
  'is_from_app',
  'is_from_webapp',
  'is_new',
  'only_share',
  'vd_source',
  'buvid',
  'buvid3',
  'buvid4',
  'up_id',
  'spmid',
  'from_spmid',
  'from_source',
  'from_article',
  'scene',
  'subscene',
  'timestamp',
  'ts',
  'stamp',
  'wxshare',
  'tt_from',
  'tt_from_source',
  'video_source',
  'enter_from',
  'enter_source',
  'enter_id',
  'origin_source',
  'source_id',
  'sourceid',
  'srcid',
  'src',
  'refer',
  'referer',
  'ref',
  'ref_src',
  'channel',
  'app_id',
  'appid',
  'app_name',
  'appname',
  'client_id',
  'clientid',
  'platform_id',
  'platformid',
  'log_id',
  'logid',
  'click_id',
  'clickid',
  'trace_id',
  'traceid',
  'request_id',
  'requestid',
  'session_id',
  'sessionid',
  'user_id',
  'userid',
  'uid',
  'openid',
  'unionid',
  'pass_ticket',
  'wx_header',
  'clicktime',
  'page_id',
  'pageid',
  'feed_id',
  'feedid',
  'item_id',
  'itemid',
  'group_id',
  'groupid',
  'article_id',
  'articleid',
  'track_id',
  'trackid',
  'spm_id_from',
  'unique_k',
]);

const TRACKING_PREFIXES = [
  'utm_',
  'share_',
  'is_from_',
  'from_',
  'enter_',
  'spm',
  'tt_',
  'wx_',
  'track_',
  'trace_',
  'log_',
  'click_',
  'source_',
  'client_',
  'app_',
  'session_',
];

// 打开页面需要、但不参与「重复链接」判定。
const VOLATILE_KEYS = new Set(['xsec_token', 'xsec_source']);

function isTrackingParam(key) {
  const name = String(key || '').toLowerCase();
  if (!name) return false;
  if (VOLATILE_KEYS.has(name)) return false;
  if (TRACKING_EXACT.has(name)) return true;
  return TRACKING_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix));
}

/**
 * 返回用于展示/打开页面的规范 URL：
 *  - 去掉空白和首尾常见标点；
 *  - 协议、主机小写（URL 构造函数自动完成）；
 *  - 去掉 hash；
 *  - 去掉追踪参数并排序，保留 xsec_token 这类打开必需参数；
 *  - 去掉非根路径末尾的斜杠。
 */
function normalizeUrl(raw) {
  // 用户直接粘贴时 URL 首尾常带全角标点，先按 extractEntries 同样的规则清掉。
  const parsed = parseUrlLoose(trimUrlToken(raw));
  if (!parsed) return '';
  parsed.hash = '';
  const kept = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!isTrackingParam(key)) kept.push([key, value]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  parsed.search = '';
  for (const [key, value] of kept) parsed.searchParams.append(key, value);
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  }
  return parsed.toString();
}

/**
 * 重复判定的 key：在 normalizeUrl 基础上再去掉 xsec_token 这类只能使用一次的打开参数。
 */
function dedupeKey(raw) {
  const normalized = normalizeUrl(raw);
  if (!normalized) return '';
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch (_err) {
    return normalized;
  }
  for (const key of VOLATILE_KEYS) parsed.searchParams.delete(key);
  return parsed.toString();
}

/* -------------------------------------------------------------------------- */
/* 平台识别                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 识别 URL 所属平台。
 * @returns {{platform:string,name:string,matchedBy:'host'|'path'|'short'}|null}
 */
function detectPlatform(raw) {
  const parsed = parseUrlLoose(raw);
  if (!parsed) return null;
  const host = normalizeHostname(parsed.hostname);
  const pathAndQuery = parsed.pathname + parsed.search;

  let pathHit = null;
  let shortHit = null;
  let hostHit = null;

  for (const [id, def] of Object.entries(PLATFORM_LINKS)) {
    const pathMatched = def.pathPatterns.some((re) => re.test(pathAndQuery));
    const matchedHost = def.hosts.filter((pattern) => hostMatches(host, pattern)).sort((a, b) => b.length - a.length)[0];
    const matchedShort = def.shortHosts.find((pattern) => hostMatches(host, pattern));

    if (pathMatched && matchedHost) {
      // 同一路径特征可能被多个平台命中（例如 mp.dayu.163.com 也属于 163.com），
      // 取 host 特征最长的那个平台。
      if (!pathHit || matchedHost.length > pathHit.hostLength) {
        pathHit = { id, def, hostLength: matchedHost.length };
      }
      continue;
    }
    if (matchedShort) {
      if (!shortHit) shortHit = { id, def };
      continue;
    }
    if (matchedHost && (!hostHit || matchedHost.length > hostHit.hostLength)) {
      hostHit = { id, def, hostLength: matchedHost.length };
    }
  }

  const picked = pathHit || shortHit || hostHit;
  if (!picked) return null;
  return {
    platform: picked.id,
    name: picked.def.name,
    matchedBy: pathHit ? 'path' : shortHit ? 'short' : 'host',
  };
}

/** 链接特征命中，用于区分「平台自认作物页链接」和「只有域名」。 */
function looksLikeWorkLink(raw) {
  const parsed = parseUrlLoose(raw);
  if (!parsed) return false;
  const host = normalizeHostname(parsed.hostname);
  const pathAndQuery = parsed.pathname + parsed.search;
  for (const def of Object.values(PLATFORM_LINKS)) {
    if (!def.pathPatterns.some((re) => re.test(pathAndQuery))) continue;
    if (def.hosts.some((pattern) => hostMatches(host, pattern))) return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* 粘贴文本解析                                                                */
/* -------------------------------------------------------------------------- */

// 遇到空白、引号、中文标点或任意 CJK 字符就认为 URL 结束。
// 中文平台的作品 URL 基本不会包含未编码的汉字，这样也能处理「链接后面紧跟平台名」。
const URL_TOKEN_RE = /(?:https?:\/\/|www\.)[^\s<>"'`\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;

const TRIM_URL_HEAD = /^[<(\[【「『《〈“‘（〔]+/;
const TRIM_URL_TAIL = /[>)\]】」』》〉”。，、；：！？.,;:!?'"”’）〕]+$/u;

function trimUrlToken(token) {
  let text = String(token == null ? '' : token).trim();
  text = text.replace(TRIM_URL_HEAD, '');
  text = text.replace(TRIM_URL_TAIL, '');
  text = text.replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '');
  return text;
}

function findUrlTokens(line) {
  const tokens = [];
  for (const match of line.matchAll(URL_TOKEN_RE)) {
    const start = match.index;
    const raw = match[0];
    tokens.push({ start, end: start + raw.length, raw });
  }
  return tokens;
}

/**
 * 在所有平台别名中找出与文本重叠的匹配。
 * 长别名优先（「汽车头条」不会被拆成「头条」，「微信视频号」不会被拆成「视频号」）。
 */
function aliasOccurrences(segment) {
  const source = String(segment || '');
  if (!source) return [];
  const lower = source.toLowerCase();
  const found = [];
  for (const [platform, aliases] of Object.entries(PLATFORM_ALIASES)) {
    for (const alias of aliases) {
      const needle = alias.toLowerCase();
      if (!needle) continue;
      let from = 0;
      for (;;) {
        const index = lower.indexOf(needle, from);
        if (index < 0) break;
        from = index + 1;
        if (/^[a-z0-9]+$/i.test(alias)) {
          const before = index > 0 ? lower[index - 1] : '';
          const after = index + needle.length < lower.length ? lower[index + needle.length] : '';
          if (isAsciiWordChar(before) || isAsciiWordChar(after)) continue;
        }
        found.push({ platform, start: index, end: index + needle.length, length: needle.length });
      }
    }
  }
  // 长别名先占位，避免短别名嵌入长别名。
  found.sort((a, b) => b.length - a.length || a.start - b.start);
  const used = new Uint8Array(source.length);
  const kept = [];
  for (const item of found) {
    let clash = false;
    for (let i = item.start; i < item.end; i += 1) {
      if (used[i]) {
        clash = true;
        break;
      }
    }
    if (clash) continue;
    for (let i = item.start; i < item.end; i += 1) used[i] = 1;
    kept.push(item);
  }
  kept.sort((a, b) => a.start - b.start);
  return kept;
}

function platformNameOf(id) {
  return (PLATFORM_LINKS[id] && PLATFORM_LINKS[id].name) || '';
}

/**
 * 从用户粘贴的自由文本中解析链接条目。
 * 平台名遵循「同一行优先、最近优先」：先看 URL 前方，再看 URL 后方，最后看上一行。
 *
 * @returns {Array<{index:number,raw:string,url:string,declaredPlatform:string,declaredName:string,context:string}>}
 */
function extractEntries(text) {
  const entries = [];
  const source = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '');
  const lines = source.split('\n');
  const tokensByLine = lines.map(findUrlTokens);

  let index = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const tokens = tokensByLine[lineIndex];
    for (let k = 0; k < tokens.length; k += 1) {
      const token = tokens[k];
      const raw = trimUrlToken(token.raw);
      if (!raw) continue;

      const before = line.slice(k > 0 ? tokens[k - 1].end : 0, token.start);
      const after = line.slice(token.end, k + 1 < tokens.length ? tokens[k + 1].start : line.length);

      let hit = null;
      const beforeHits = aliasOccurrences(before);
      if (beforeHits.length) hit = beforeHits[beforeHits.length - 1];

      if (!hit) {
        const afterHits = aliasOccurrences(after);
        if (afterHits.length) hit = afterHits[0];
      }

      // 上一行是纯平台名（例如「抖音：」单独一行）时，绑定给本行链接。
      if (!hit && lineIndex > 0 && tokensByLine[lineIndex - 1].length === 0) {
        const previousHits = aliasOccurrences(lines[lineIndex - 1]);
        if (previousHits.length) hit = previousHits[previousHits.length - 1];
      }

      let parsed = parseUrlLoose(raw);
      const url = parsed ? parsed.toString() : raw;
      // 解析失败也保留条目，交给 checkLinks 报 invalid-url。
      if (!parsed) parsed = null;

      entries.push({
        index,
        raw,
        url,
        declaredPlatform: hit ? hit.platform : '',
        declaredName: hit ? platformNameOf(hit.platform) : '',
        context: line.trim().slice(0, 240),
      });
      index += 1;
    }
  }

  return entries;
}

/* -------------------------------------------------------------------------- */
/* HTML 元信息                                                                 */
/* -------------------------------------------------------------------------- */

function decodeEntities(value) {
  return String(value == null ? '' : value)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (match, code) => {
      const n = Number(code);
      if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return match;
      try {
        return String.fromCodePoint(n);
      } catch (_err) {
        return match;
      }
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, code) => {
      const n = parseInt(code, 16);
      if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return match;
      try {
        return String.fromCodePoint(n);
      } catch (_err) {
        return match;
      }
    });
}

function parseAttributes(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match;
  while ((match = re.exec(tag))) {
    const key = match[1].toLowerCase();
    const value = match[2] !== undefined ? match[2] : match[3] !== undefined ? match[3] : match[4];
    attrs[key] = value;
  }
  return attrs;
}

function extractMetaTags(html) {
  const metas = [];
  const re = /<meta\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = parseAttributes(match[0]);
    const key = String(attrs.property || attrs.name || attrs.itemprop || '')
      .toLowerCase()
      .trim();
    if (!key || attrs.content === undefined) continue;
    metas.push({ key, content: decodeEntities(attrs.content).trim() });
  }
  return metas;
}

function firstMeta(metas, key) {
  const wanted = String(key || '').toLowerCase();
  const hit = metas.find((item) => item.key === wanted && item.content);
  return hit ? hit.content : '';
}

function extractLinkImageSrc(html) {
  const re = /<link\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = parseAttributes(match[0]);
    const rel = String(attrs.rel || '')
      .toLowerCase()
      .trim();
    if (rel.split(/\s+/).includes('image_src') && attrs.href) return decodeEntities(attrs.href).trim();
  }
  return '';
}

function extractVideoPoster(html) {
  const re = /<video\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = parseAttributes(match[0]);
    if (attrs.poster) return decodeEntities(attrs.poster).trim();
  }
  return '';
}

function looksLikeImageRef(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (/^data:/i.test(text)) return false;
  return (
    /^(?:https?:)?\/\//i.test(text) ||
    text.startsWith('/') ||
    text.startsWith('./') ||
    /\.(?:jpe?g|png|webp|gif|avif|bmp)(?:[?#].*)?$/i.test(text)
  );
}

function collectJsonLdImages(html) {
  const images = [];
  const seen = new Set();
  const push = (value) => {
    const text = String(value || '').trim();
    if (!text || seen.has(text) || !looksLikeImageRef(text)) return;
    seen.add(text);
    images.push(text);
  };
  const walk = (node, depth) => {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    for (const key of ['image', 'thumbnailUrl', 'thumbnail']) {
      if (!(key in node)) continue;
      const value = node[key];
      if (typeof value === 'string') push(value);
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string') push(item);
          else if (item && typeof item === 'object') {
            if (item.url) push(item.url);
            if (item.contentUrl) push(item.contentUrl);
          }
        }
      } else if (value && typeof value === 'object') {
        if (value.url) push(value.url);
        if (value.contentUrl) push(value.contentUrl);
      }
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') walk(value, depth + 1);
    }
  };

  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html))) {
    const body = match[1].trim();
    if (!body) continue;
    try {
      walk(JSON.parse(body), 0);
    } catch (_err) {
      // JSON-LD 不是严格 JSON 很常见，忽略即可。
    }
  }
  return images;
}

function resolveMaybeUrl(value, baseUrl) {
  const text = decodeEntities(value).trim();
  if (!text || /^data:/i.test(text) || /^javascript:/i.test(text)) return '';
  try {
    const resolved = new URL(text, baseUrl);
    if (!/^(?:https?|file):$/.test(resolved.protocol)) return '';
    return resolved.toString();
  } catch (_err) {
    return '';
  }
}

function extractTitle(html) {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return '';
  return decodeEntities(match[1]).replace(/\s+/g, ' ').trim();
}

function looksBlocked(status, title, bodyText) {
  if (status === 401 || status === 403 || status === 429) return true;
  const strong = /验证码|captcha|请稍后再试|安全验证|人机验证|滑动验证|访问过于频繁|请求过于频繁|环境异常|异常访问|verify you are human|access denied/i;
  if (strong.test(title) || strong.test(bodyText)) return true;
  // 「验证」单字太宽泛，只在标题里出现时才认定为拦截页。
  if (/验证/.test(title)) return true;
  if (bodyText.length > 0 && bodyText.length < 6000 && /验证/.test(bodyText)) return true;
  return false;
}

/**
 * 判断页面是否只是一个「JS 壳」：服务端 HTML 里几乎没有可见正文，也没有
 * 任何封面候选，只有若干脚本等着浏览器去渲染。这类页面抓不到封面是正常
 * 现象，应该提示用户人工核对，而不是断定作品没有封面。
 */
function htmlLooksLikeShell(html, title, coverUrls) {
  if (!html) return false;
  if (Array.isArray(coverUrls) && coverUrls.length > 0) return false;
  const scriptCount = (html.match(/<script\b/gi) || []).length;
  if (scriptCount === 0) return false;
  const stripped = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template\b[\s\S]*?<\/template>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ');
  const bodyText = stripped.replace(/\s+/g, '');
  if (bodyText.length >= 120) return false;
  if (!title) return true;
  // 有 title 但基本没有正文（常见于 SPA 先渲染站点名），同样按壳处理。
  return bodyText.length < 40;
}

/* -------------------------------------------------------------------------- */
/* B 站官方 view API                                                           */
/* -------------------------------------------------------------------------- */

/** 从 B 站作品链接里提取 BV 号或 av 号；不是作品链接时返回 null。 */
function bilibiliWorkRef(url) {
  const parsed = typeof url === 'string' ? parseUrlLoose(url) : url;
  if (!parsed) return null;
  const host = String(parsed.hostname || '').toLowerCase();
  const isBili =
    host === 'bilibili.com' ||
    host.endsWith('.bilibili.com') ||
    host === 'bilibili.tv' ||
    host.endsWith('.bilibili.tv') ||
    host === 'b23.tv' ||
    host.endsWith('.b23.tv');
  if (!isBili) return null;

  const pathname = parsed.pathname || '';
  const bv = /\/video\/(BV[0-9A-Za-z]{4,})/i.exec(pathname);
  if (bv) return { type: 'bvid', value: bv[1] };
  const av = /\/video\/av(\d+)/i.exec(pathname);
  if (av) return { type: 'aid', value: av[1] };
  const numeric = /\/video\/(\d+)(?:\/|$)/.exec(pathname);
  if (numeric) return { type: 'aid', value: numeric[1] };
  return null;
}

function bilibiliCoverUrl(value) {
  let text = String(value == null ? '' : value).trim();
  if (!text) return '';
  if (text.startsWith('//')) text = 'https:' + text;
  // 官方接口常返回 http 图片地址，统一升到 https，避免抓取时被拦。
  text = text.replace(/^http:\/\//i, 'https://');
  if (/^https?:\/\//i.test(text)) return text;
  if (text.startsWith('/')) return 'https://www.bilibili.com' + text;
  return '';
}

/**
 * 调用 B 站官方 view API 读取作品标题、简介和封面。
 * 返回 null 表示接口不可用/作品不存在，由调用方回退到 HTML 抓取。
 */
async function fetchBilibiliMeta(ref, options = {}) {
  const fetchImpl = options.fetchImpl;
  const timeoutMs = clampNumber(options.timeoutMs, 100, 120000, DEFAULT_TIMEOUT_MS);
  if (!ref || typeof fetchImpl !== 'function') return null;

  const param = ref.type === 'aid' ? 'aid=' + encodeURIComponent(ref.value) : 'bvid=' + encodeURIComponent(ref.value);
  const apiUrl = 'https://api.bilibili.com/x/web-interface/view?' + param;
  try {
    const response = await withTimeout(
      (signal) =>
        fetchImpl(apiUrl, {
          redirect: 'follow',
          signal,
          headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'zh-CN,zh;q=0.9',
            Accept: 'application/json, text/plain, */*',
            Referer: 'https://www.bilibili.com/',
          },
        }),
      timeoutMs
    );
    if (!response || response.ok !== true) return null;
    const buffer = response.body
      ? await withTimeout(() => readBodyLimited(response, 2 * 1024 * 1024), timeoutMs)
      : Buffer.alloc(0);
    let json;
    try {
      json = JSON.parse(new TextDecoder('utf-8').decode(buffer));
    } catch (_err) {
      return null;
    }
    if (!json || Number(json.code) !== 0 || !json.data) return null;
    const data = json.data;
    const coverUrl = bilibiliCoverUrl(data.pic);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: apiUrl,
      finalUrl: apiUrl,
      title: String(data.title || ''),
      description: String(data.desc || data.dynamic || ''),
      coverUrl,
      coverUrls: coverUrl ? [coverUrl] : [],
      blocked: false,
      error: '',
      shell: false,
      source: 'bilibili-api',
    };
  } catch (_err) {
    return null;
  }
}

/**
 * 把 fetch 的响应体读成 Buffer，最多 maxBytes 字节。
 */
async function readBodyLimited(response, maxBytes) {
  const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
  if (!reader) {
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer).subarray(0, maxBytes);
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    const room = maxBytes - total;
    if (room <= 0) {
      try {
        await reader.cancel();
      } catch (_err) {
        // 已读够，忽略取消时的异常。
      }
      break;
    }
    const piece = value.length > room ? value.subarray(0, room) : value;
    chunks.push(Buffer.from(piece));
    total += piece.length;
    if (total >= maxBytes) {
      try {
        await reader.cancel();
      } catch (_err) {
        // 同上。
      }
      break;
    }
  }
  return Buffer.concat(chunks);
}

function errorText(err) {
  if (!err) return '未知错误';
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return '抓取超时';
  if (err.code === 'TIMEOUT') return '抓取超时';
  return String(err.message || err);
}

function withTimeout(promiseFactory, timeoutMs) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      controller.abort();
      const err = new Error('抓取超时');
      err.code = 'TIMEOUT';
      reject(err);
    }, timeoutMs);
    Promise.resolve()
      .then(() => promiseFactory(controller.signal))
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      );
  });
}

/**
 * 抓取发布页元信息。
 *
 * @param {string} url
 * @param {{timeoutMs?:number,maxBytes?:number,fetchImpl?:Function,allowPrivateHosts?:boolean}} options
 * @returns {Promise<{ok:boolean,status:number,statusText:string,url:string,finalUrl:string,title:string,description:string,coverUrl:string,coverUrls:string[],blocked:boolean,error:string}>}
 */
async function fetchPageMeta(url, options = {}) {
  const timeoutMs = clampNumber(options.timeoutMs, 100, 120000, DEFAULT_TIMEOUT_MS);
  const maxBytes = clampNumber(options.maxBytes, 1, 64 * 1024 * 1024, MAX_PAGE_BYTES);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const allowPrivateHosts = options.allowPrivateHosts === true;

  const out = {
    ok: false,
    status: 0,
    statusText: '',
    url: String(url || ''),
    finalUrl: '',
    title: '',
    description: '',
    coverUrl: '',
    coverUrls: [],
    blocked: false,
    error: '',
    shell: false,
    source: '',
  };

  const parsed = parseUrlLoose(url);
  if (!parsed) {
    out.error = 'URL 无法解析';
    return out;
  }
  out.url = parsed.toString();
  out.finalUrl = out.url;

  if (!allowPrivateHosts && isPrivateAddress(parsed)) {
    out.error = '链接指向本机/内网地址，已跳过抓取';
    return out;
  }
  if (typeof fetchImpl !== 'function') {
    out.error = '当前环境没有可用的 fetch';
    return out;
  }

  try {
    // 直链 B 站作品优先走官方 view API：HTML 经常被判定为拦截页，
    // 而且 og:image 有时是透明占位图，只有 API 能稳定拿到真实封面。
    const directBiliRef = bilibiliWorkRef(parsed);
    // 记录已经尝试过的直链作品号，避免 API 失败后对同一作品再请求一次。
    const directBiliKey = directBiliRef ? `${directBiliRef.type}:${directBiliRef.value}` : '';
    if (directBiliRef) {
      const directApi = await fetchBilibiliMeta(directBiliRef, { fetchImpl, timeoutMs });
      if (directApi) {
        directApi.url = out.url;
        directApi.finalUrl = out.url;
        return directApi;
      }
    }

    const response = await withTimeout(
      (signal) =>
        fetchImpl(out.url, {
          redirect: 'follow',
          signal,
          headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          },
        }),
      timeoutMs
    );
    if (!response || typeof response !== 'object') {
      out.error = '抓取实现没有返回响应';
      return out;
    }

    out.status = Number(response.status) || 0;
    out.statusText = String(response.statusText || '');
    out.finalUrl = (response.url || out.url).toString();

    if (!allowPrivateHosts && isPrivateAddress(out.finalUrl)) {
      out.ok = false;
      out.error = '跳转后指向本机/内网地址，已拒绝读取';
      return out;
    }

    // 短链（b23.tv）先跟随跳转拿到 finalUrl，再按 BV/av 号走官方 view API。
    // 直链 B 站已经请求过同一作品号时不再重复请求（API 失败就直接解析 HTML）。
    const finalBiliRef = bilibiliWorkRef(out.finalUrl);
    const finalBiliKey = finalBiliRef ? `${finalBiliRef.type}:${finalBiliRef.value}` : '';
    if (finalBiliRef && finalBiliKey !== directBiliKey) {
      const apiMeta = await fetchBilibiliMeta(finalBiliRef, { fetchImpl, timeoutMs });
      if (apiMeta) {
        if (response.body && typeof response.body.cancel === 'function') {
          try {
            await response.body.cancel();
          } catch (_err) {
            // 取消未读取的 HTML 流失败不影响 API 结果。
          }
        }
        apiMeta.url = out.url;
        apiMeta.finalUrl = out.finalUrl;
        return apiMeta;
      }
    }

    const contentType = String((response.headers && response.headers.get && response.headers.get('content-type')) || '');
    const charsetMatch = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType);
    let buffer = Buffer.alloc(0);
    if (response.body) {
      buffer = await withTimeout((signal) => readBodyLimited(response, maxBytes), timeoutMs);
    } else if (typeof response.text === 'function') {
      // 兼容测试/自定义 fetchImpl 返回的轻量响应对象（只有 text()，没有 body 流）。
      const textBody = await withTimeout(() => response.text(), timeoutMs);
      buffer = Buffer.from(String(textBody == null ? '' : textBody), 'utf8').subarray(0, maxBytes);
    } else if (typeof response.arrayBuffer === 'function') {
      const arrayBuffer = await withTimeout(() => response.arrayBuffer(), timeoutMs);
      buffer = Buffer.from(arrayBuffer).subarray(0, maxBytes);
    }

    let html = '';
    try {
      const charset = charsetMatch ? charsetMatch[1] : 'utf-8';
      html = new TextDecoder(charset).decode(buffer);
    } catch (_err) {
      html = new TextDecoder('utf-8').decode(buffer);
    }

    const metas = extractMetaTags(html);
    const htmlTitle = extractTitle(html);
    const ogTitle = firstMeta(metas, 'og:title');
    const twitterTitle = firstMeta(metas, 'twitter:title');
    const ogDescription = firstMeta(metas, 'og:description');
    const description = firstMeta(metas, 'description');

    out.title = ogTitle || twitterTitle || htmlTitle || '';
    out.description = ogDescription || description || '';

    const coverCandidates = [];
    for (const meta of metas) {
      if (meta.key === 'og:image' || meta.key === 'og:image:url' || meta.key === 'og:image:secure_url' || meta.key === 'twitter:image' || meta.key === 'twitter:image:src') {
        if (meta.content) coverCandidates.push(meta.content);
      }
    }
    const imageSrc = extractLinkImageSrc(html);
    if (imageSrc) coverCandidates.push(imageSrc);
    const poster = extractVideoPoster(html);
    if (poster) coverCandidates.push(poster);
    for (const image of collectJsonLdImages(html)) coverCandidates.push(image);

    const seen = new Set();
    for (const candidate of coverCandidates) {
      const resolved = resolveMaybeUrl(candidate, out.finalUrl);
      if (!resolved || seen.has(resolved)) continue;
      seen.add(resolved);
      out.coverUrls.push(resolved);
    }
    out.coverUrl = out.coverUrls[0] || '';

    out.shell = htmlLooksLikeShell(html, out.title, out.coverUrls);
    out.blocked = looksBlocked(out.status, out.title, html);
    // 标准 Response 一定有 ok；轻量假响应可能只给 status，这里按 2xx 兜底。
    if (typeof response.ok === 'boolean') out.ok = response.ok;
    else out.ok = out.status >= 200 && out.status < 300;
    if (!out.ok && !out.error) out.error = `HTTP ${out.status}`;
    return out;
  } catch (err) {
    out.ok = false;
    out.error = errorText(err);
    return out;
  }
}

/* -------------------------------------------------------------------------- */
/* 图片指纹（dHash）                                                           */
/* -------------------------------------------------------------------------- */

let cachedFfmpegPath = null;

function resolveFfmpegPath(options = {}) {
  if (options.ffmpegPath) return String(options.ffmpegPath);
  if (cachedFfmpegPath) return cachedFfmpegPath;
  try {
    cachedFfmpegPath = require('ffmpeg-static');
  } catch (_err) {
    cachedFfmpegPath = 'ffmpeg';
  }
  return cachedFfmpegPath;
}

function runFfmpeg(args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      options.ffmpegPath,
      args,
      {
        encoding: 'buffer',
        maxBuffer: options.maxBuffer || 4 * 1024 * 1024,
        timeout: options.timeoutMs || 20000,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          err.message = `${err.message}${err.stderr && err.stderr.length ? '：' + Buffer.from(err.stderr).toString('utf8').trim() : ''}`;
          reject(err);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function bitsFromGrayRaw(raw) {
  // 9x8 灰度：每行 9 个像素，比较相邻两像素得到 8 位，共 8 行 = 64 位。
  let bits = '';
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const left = raw[y * 9 + x];
      const right = raw[y * 9 + x + 1];
      bits += left > right ? '1' : '0';
    }
  }
  return bits;
}

function bitsToHex(bits) {
  let hex = '';
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

/**
 * 计算图片的 64 位 dHash。
 *
 * @param {string} filePath
 * @param {{ffmpegPath?:string}} options
 * @returns {Promise<{ok:boolean,bits:string,hash:string,width:number,height:number,avg:number,error?:string}>}
 */
async function imageFingerprint(filePath, options = {}) {
  const target = filePath ? path.resolve(String(filePath)) : '';
  if (!target) return { ok: false, bits: '', hash: '', width: 0, height: 0, avg: 0, error: '缺少图片路径' };
  if (!fs.existsSync(target)) {
    return { ok: false, bits: '', hash: '', width: 0, height: 0, avg: 0, error: '图片不存在：' + target };
  }

  const ffmpegPath = resolveFfmpegPath(options);
  let raw;
  try {
    raw = await runFfmpeg(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        target,
        '-vf',
        'scale=9:8:flags=area',
        '-pix_fmt',
        'gray',
        '-f',
        'rawvideo',
        '-',
      ],
      { ffmpegPath, maxBuffer: 1024 * 1024 }
    );
  } catch (err) {
    return { ok: false, bits: '', hash: '', width: 0, height: 0, avg: 0, error: errorText(err) };
  }

  if (!raw || raw.length < 72) {
    return { ok: false, bits: '', hash: '', width: 0, height: 0, avg: 0, error: 'ffmpeg 输出不足 72 字节' };
  }

  const bits = bitsFromGrayRaw(raw);
  let sum = 0;
  for (let i = 0; i < 72; i += 1) sum += raw[i];

  let width = 0;
  let height = 0;
  try {
    // 只用来补充尺寸信息，失败不影响指纹本身。
    const probe = require('./media-spec').probeImage;
    if (typeof probe === 'function') {
      const info = probe(target);
      if (info) {
        width = Number(info.width) || 0;
        height = Number(info.height) || 0;
      }
    }
  } catch (_err) {
    // 忽略。
  }

  return {
    ok: true,
    bits,
    hash: bitsToHex(bits),
    width,
    height,
    avg: Math.round((sum / 72) * 100) / 100,
    error: '',
  };
}

function toBitString(value) {
  if (typeof value === 'string') {
    const bits = value.replace(/[^01]/g, '');
    return bits.length >= 64 ? bits.slice(0, 64) : bits.padEnd(64, '0');
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buffer = Buffer.from(value);
    if (buffer.length === 8) {
      let bits = '';
      for (const byte of buffer) bits += byte.toString(2).padStart(8, '0');
      return bits;
    }
    if (buffer.length >= 64) {
      const text = buffer.subarray(0, 64).toString('latin1');
      if (/^[01]{64}$/.test(text)) return text;
    }
    let bits = '';
    for (const byte of buffer) bits += byte.toString(2).padStart(8, '0');
    return bits.padEnd(64, '0').slice(0, 64);
  }
  return ''.padEnd(64, '0');
}

/** 两个 64 位 dHash 的汉明距离。a/b 可以是 64 位字符串，也可以是 8 字节 Buffer。 */
function hammingDistance(a, b) {
  const left = toBitString(a);
  const right = toBitString(b);
  let distance = 0;
  for (let i = 0; i < 64; i += 1) {
    if (left[i] !== right[i]) distance += 1;
  }
  return distance;
}

/** 读取图片平均 RGB（用于补充 dHash 对纯色不敏感的缺陷）。 */
async function averageRgb(filePath, options = {}) {
  const ffmpegPath = resolveFfmpegPath(options);
  try {
    const raw = await runFfmpeg(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        String(filePath),
        '-vf',
        'scale=1:1:flags=area',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        '-',
      ],
      { ffmpegPath, maxBuffer: 1024 * 1024 }
    );
    if (!raw || raw.length < 3) return null;
    return [raw[0], raw[1], raw[2]];
  } catch (_err) {
    return null;
  }
}

function colorDistance(a, b) {
  if (!a || !b) return null;
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.round(Math.sqrt((dr * dr + dg * dg + db * db) / 3) * 10) / 10;
}

function parseRatioLabel(label) {
  const match = /^(\d+(?:\.\d+)?)\s*[:：xX\/]\s*(\d+(?:\.\d+)?)$/.exec(String(label == null ? '' : label).trim());
  if (!match) return null;
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (!(w > 0) || !(h > 0)) return null;
  return { w, h, value: w / h };
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function ratioLabelOf(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!(w > 0) || !(h > 0)) return '';
  const g = gcd(w, h);
  return `${Math.round(w / g)}:${Math.round(h / g)}`;
}

function normalizeRatioLabel(label) {
  const parsed = parseRatioLabel(label);
  if (!parsed) return '';
  const g = gcd(parsed.w, parsed.h);
  return `${Math.round(parsed.w / g)}:${Math.round(parsed.h / g)}`;
}

/* -------------------------------------------------------------------------- */
/* 封面比对                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 对每个期望封面按多种比例裁切后与候选图做 dHash 比对。
 *
 * @param {{
 *   expectedPaths?: Array<{path:string,source?:'cover'|'poster'}>,
 *   candidatePath?: string,
 *   ratios?: string[],
 *   outDir?: string,
 *   maxVariants?: number,
 *   ffmpegPath?: string
 * }} options
 */
async function compareCover(options = {}) {
  const expectedPaths = Array.isArray(options.expectedPaths) ? options.expectedPaths.filter((item) => item && item.path) : [];
  const candidatePath = options.candidatePath ? path.resolve(String(options.candidatePath)) : '';
  const outDir = options.outDir ? path.resolve(String(options.outDir)) : path.join(os.tmpdir(), 'ah-linkcheck-covers');
  const maxVariants = clampNumber(options.maxVariants, 1, 32, DEFAULT_MAX_VARIANTS);
  const ffmpegPath = options.ffmpegPath;

  const result = {
    checked: false,
    matched: null,
    distance: null,
    source: '',
    ratio: '',
    colorDistance: null,
    reason: '',
    expected: [],
  };

  if (!expectedPaths.length) {
    result.reason = '没有可比对的期望封面';
    return result;
  }
  if (!candidatePath) {
    result.reason = '没有候选封面';
    return result;
  }

  const candidateFingerprint = await imageFingerprint(candidatePath, { ffmpegPath });
  if (!candidateFingerprint.ok) {
    result.reason = '候选图无法解析：' + candidateFingerprint.error;
    return result;
  }

  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (err) {
    result.reason = '无法创建裁切输出目录：' + errorText(err);
    return result;
  }

  const fingerprintCache = new Map();
  const getFingerprint = (filePath) => {
    const key = path.resolve(filePath);
    if (!fingerprintCache.has(key)) fingerprintCache.set(key, imageFingerprint(key, { ffmpegPath }));
    return fingerprintCache.get(key);
  };

  // 目标比例：调用方给的（平台 coverRatio + coverSlots）去重；候选图自身比例不在其中时补进去。
  const ratios = [];
  const seenRatios = [];
  const addRatio = (label, list) => {
    const parsed = parseRatioLabel(label);
    if (!parsed) return;
    if (seenRatios.some((value) => Math.abs(value - parsed.value) < 0.005)) return;
    seenRatios.push(parsed.value);
    list.push(normalizeRatioLabel(label));
  };
  for (const ratio of Array.isArray(options.ratios) ? options.ratios : []) addRatio(ratio, ratios);
  let candidateRatioLabel = '';
  if (candidateFingerprint.width > 0 && candidateFingerprint.height > 0) {
    candidateRatioLabel = ratioLabelOf(candidateFingerprint.width, candidateFingerprint.height);
    addRatio(candidateRatioLabel, ratios);
  }
  const targetRatios = ratios.slice(0, maxVariants);

  let deriveCover;
  try {
    deriveCover = require('./cover-derive').deriveCover;
  } catch (err) {
    result.reason = '封面裁切模块不可用：' + errorText(err);
    return result;
  }
  if (typeof deriveCover !== 'function') {
    result.reason = '封面裁切模块不可用';
    return result;
  }

  let best = null;
  for (const expected of expectedPaths) {
    const expectedPath = path.resolve(String(expected.path));
    const source = expected.source === 'poster' ? 'poster' : 'cover';
    const entry = { path: expectedPath, source, ratio: '原图', distance: null, ok: false, reason: '' };
    result.expected.push(entry);

    // 1) 原图比例
    const original = await getFingerprint(expectedPath);
    if (original.ok) {
      const distance = hammingDistance(original.bits, candidateFingerprint.bits);
      entry.ratio = ratioLabelOf(original.width, original.height) || '原图';
      entry.distance = distance;
      entry.ok = true;
      if (!best || distance < best.distance) {
        best = { path: expectedPath, source, ratio: entry.ratio, distance };
      }
    } else {
      entry.reason = original.error;
    }

    // 2) 平台可能使用的每个槽位比例
    for (const ratio of targetRatios) {
      let derived;
      try {
        derived = await deriveCover(expectedPath, ratio, { outDir });
      } catch (err) {
        entry.reason = entry.reason || errorText(err);
        continue;
      }
      if (!derived || !derived.path) {
        entry.reason = entry.reason || '裁切失败';
        continue;
      }
      if (derived.same && path.resolve(derived.path) === expectedPath) {
        // 与第 1) 步完全一样，不重复计算；但若原图指纹失败，这里再试一次。
        if (original.ok) continue;
      }
      const fingerprint = await getFingerprint(derived.path);
      if (!fingerprint.ok) {
        entry.reason = entry.reason || fingerprint.error;
        continue;
      }
      const distance = hammingDistance(fingerprint.bits, candidateFingerprint.bits);
      if (!best || distance < best.distance) {
        best = { path: path.resolve(derived.path), source, ratio, distance };
      }
    }
  }

  if (!best) {
    result.reason = '所有期望封面都无法读取或裁切';
    return result;
  }

  // 纯色图 dHash 全为 0，需要平均颜色兜底。
  let expectedRgb = null;
  if (best.distance <= 18) {
    expectedRgb = await averageRgb(best.path, { ffmpegPath });
  }
  const candidateRgb = expectedRgb ? await averageRgb(candidatePath, { ffmpegPath }) : null;
  const colorGap = colorDistance(expectedRgb, candidateRgb);

  result.checked = true;
  result.distance = best.distance;
  result.source = best.source;
  result.ratio = best.ratio;
  result.colorDistance = colorGap;

  if (colorGap !== null && colorGap > COLOR_VETO_DISTANCE) {
    result.matched = false;
    result.reason = `封面 dHash 距离 ${best.distance}，但平均颜色差异明显（${colorGap}），判定为不同封面`;
  } else if (best.distance <= 10) {
    result.matched = true;
    result.reason = `封面 dHash 距离 ${best.distance}（${best.ratio}），判定为一致`;
  } else if (best.distance <= 18) {
    result.matched = null;
    result.reason = `封面 dHash 距离 ${best.distance}（${best.ratio}）处于不确定区间 11-18，可能不一致`;
  } else {
    result.matched = false;
    result.reason = `封面 dHash 距离 ${best.distance}（${best.ratio}）超过 18，明显不同`;
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* 抓取封面图                                                                  */
/* -------------------------------------------------------------------------- */

function imageExtension(contentType, url) {
  const type = String(contentType || '').toLowerCase();
  if (type.includes('png')) return 'png';
  if (type.includes('webp')) return 'webp';
  if (type.includes('gif')) return 'gif';
  if (type.includes('bmp')) return 'bmp';
  if (type.includes('avif')) return 'avif';
  if (type.includes('jpeg') || type.includes('jpg')) return 'jpg';
  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch (_err) {
    pathname = String(url || '');
  }
  const ext = /\.([a-z0-9]{2,5})$/i.exec(pathname);
  return ext ? ext[1].toLowerCase() : 'jpg';
}

function looksLikeImage(contentType, url) {
  const type = String(contentType || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  if (type && !type.startsWith('application/octet-stream')) return false;
  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch (_err) {
    pathname = String(url || '');
  }
  return /\.(?:jpe?g|png|webp|gif|bmp|avif)$/i.test(pathname);
}

/**
 * 下载封面候选图，最多 12MB。返回 {ok,buffer,contentType,error}。
 * 只接受 http/https，且默认拒绝本机/内网地址。
 */
async function fetchRemoteImage(url, options = {}) {
  const out = { ok: false, buffer: null, contentType: '', error: '' };
  const parsed = parseUrlLoose(url);
  if (!parsed) {
    out.error = '图片地址无法解析';
    return out;
  }
  if (options.allowPrivateHosts !== true && isPrivateAddress(parsed)) {
    out.error = '图片地址指向本机/内网，已拒绝下载';
    return out;
  }
  const timeoutMs = clampNumber(options.timeoutMs, 100, 120000, DEFAULT_TIMEOUT_MS);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    out.error = '当前环境没有可用的 fetch';
    return out;
  }

  try {
    const response = await withTimeout(
      (signal) =>
        fetchImpl(parsed.toString(), {
          redirect: 'follow',
          signal,
          headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'zh-CN,zh;q=0.9',
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
        }),
      timeoutMs
    );
    const contentType = String((response.headers && response.headers.get && response.headers.get('content-type')) || '');
    out.contentType = contentType;
    if (!response.ok) {
      out.error = `图片返回 HTTP ${response.status}`;
      return out;
    }
    if (!looksLikeImage(contentType, parsed.toString())) {
      out.error = `返回内容不是图片（${contentType || '未知类型'}）`;
      return out;
    }
    const length = Number((response.headers && response.headers.get && response.headers.get('content-length')) || 0);
    if (length > MAX_IMAGE_BYTES) {
      out.error = '图片超过 12MB 上限';
      return out;
    }
    if (response.url && options.allowPrivateHosts !== true && isPrivateAddress(response.url)) {
      out.error = '图片跳转到本机/内网地址，已拒绝下载';
      return out;
    }
    const buffer = response.body ? await readBodyLimited(response, MAX_IMAGE_BYTES) : Buffer.alloc(0);
    if (!buffer.length) {
      out.error = '图片为空';
      return out;
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      out.error = '图片超过 12MB 上限';
      return out;
    }
    out.ok = true;
    out.buffer = buffer;
    return out;
  } catch (err) {
    out.error = errorText(err);
    return out;
  }
}

/* -------------------------------------------------------------------------- */
/* 平台比例                                                                    */
/* -------------------------------------------------------------------------- */

/** 读取 platforms.js 中该平台的封面比例与所有 coverSlots 比例。 */
function platformCoverRatios(platformId) {
  if (!platformId) return [];
  const ratios = [];
  try {
    const platformsModule = require('./platforms');
    const platform = typeof platformsModule.getPlatform === 'function' ? platformsModule.getPlatform(platformId) : null;
    if (!platform) return [];
    const publish = platform.publish || platform;
    if (typeof publish.coverRatio === 'string' && publish.coverRatio) ratios.push(publish.coverRatio);
    const slots = publish.coverSlots || platform.coverSlots;
    if (slots && typeof slots === 'object') {
      for (const slot of Object.values(slots)) {
        if (slot && typeof slot.ratio === 'string' && slot.ratio) ratios.push(slot.ratio);
      }
    }
  } catch (_err) {
    return ratios;
  }
  return ratios;
}

/* -------------------------------------------------------------------------- */
/* 标题相似度                                                                  */
/* -------------------------------------------------------------------------- */

function cleanPageTitle(title, platformId) {
  let text = String(title == null ? '' : title)
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  // B 站经典后缀。
  text = text.replace(/\s*_哔哩哔哩_bilibili\s*$/i, '');
  const suffixes = [];
  if (platformId && PLATFORM_LINKS[platformId]) suffixes.push(PLATFORM_LINKS[platformId].name);
  suffixes.push(
    '抖音',
    '小红书',
    '微信视频号',
    '视频号',
    '快手',
    '哔哩哔哩',
    'bilibili',
    'B站',
    '微博',
    '知乎',
    '今日头条',
    '头条',
    '百家号',
    '搜狐号',
    '易车',
    '汽车之家',
    '懂车帝',
    '一点号',
    '星车场',
    '企鹅号',
    '微信公众号',
    '网易号',
    '大鱼号',
    '汽车头条',
    '西瓜视频'
  );
  const unique = Array.from(new Set(suffixes.filter(Boolean)));
  const suffixPattern = new RegExp('\\s*[-_|｜—–·]\\s*(?:' + unique.map(escapeRegExp).join('|') + ')\\s*$', 'i');
  text = text.replace(suffixPattern, '');
  return text.trim();
}

function normalizeForSimilarity(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text) {
  const out = [];
  for (let i = 0; i < text.length - 1; i += 1) out.push(text.slice(i, i + 2));
  return out;
}

/** 字符 bigram Dice 系数。 */
function titleDice(a, b) {
  const left = normalizeForSimilarity(a);
  const right = normalizeForSimilarity(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const leftGrams = bigrams(left);
  const rightGrams = bigrams(right);
  if (!leftGrams.length || !rightGrams.length) return 0;
  const counts = new Map();
  for (const gram of leftGrams) counts.set(gram, (counts.get(gram) || 0) + 1);
  let common = 0;
  for (const gram of rightGrams) {
    const count = counts.get(gram) || 0;
    if (count > 0) {
      common += 1;
      counts.set(gram, count - 1);
    }
  }
  return (2 * common) / (leftGrams.length + rightGrams.length);
}

/* -------------------------------------------------------------------------- */
/* 结果辅助                                                                    */
/* -------------------------------------------------------------------------- */

function makeIssue(code, level, message) {
  return { code, level, message };
}

function makeEmptyPage(url) {
  return {
    ok: false,
    url: url || '',
    finalUrl: '',
    title: '',
    status: 0,
    blocked: false,
    error: '',
    shell: false,
    coverUrl: '',
    skipped: true,
  };
}

function makeEmptyCover() {
  return {
    checked: false,
    matched: null,
    distance: null,
    source: '',
    ratio: '',
    reason: '',
    expectedCount: 0,
  };
}

function finalizeStatus(issues) {
  if (issues.some((issue) => issue.level === 'error')) return 'error';
  if (issues.some((issue) => issue.level === 'warn')) return 'warn';
  return 'ok';
}

function findBatchPlatform(batch, platformId) {
  if (!batch || !Array.isArray(batch.platforms) || !platformId) return null;
  return (
    batch.platforms.find((item) => {
      if (typeof item === 'string') return item === platformId;
      return item && (item.platform === platformId || item.id === platformId);
    }) || null
  );
}

function resolveBatchImage(batchImage) {
  const rawPath = typeof batchImage === 'string' ? batchImage : batchImage && batchImage.path;
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const target = path.resolve(rawPath);
  try {
    return fs.statSync(target).isFile() ? target : '';
  } catch (_err) {
    return '';
  }
}

/* -------------------------------------------------------------------------- */
/* 主流程                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 核对一批粘贴的发布链接。
 *
 * @param {{
 *   text?: string,
 *   batch?: object,
 *   fetchMeta?: Function,
 *   fetchImage?: Function,
 *   allowNetwork?: boolean,
 *   allowPrivateHosts?: boolean,
 *   timeoutMs?: number,
 *   maxPages?: number,
 *   outDir?: string
 * }} options
 */
async function checkLinks(options = {}) {
  const checkedAt = new Date().toISOString();
  const allowNetwork = options.allowNetwork !== false;
  const allowPrivateHosts = options.allowPrivateHosts === true;
  const timeoutMs = clampNumber(options.timeoutMs, 100, 120000, DEFAULT_TIMEOUT_MS);
  const maxPages = clampNumber(options.maxPages, 1, 100, 8);
  const fixedOutDir = options.outDir ? path.resolve(String(options.outDir)) : '';
  const batch = options.batch && typeof options.batch === 'object' ? options.batch : null;

  const fetchMeta =
    typeof options.fetchMeta === 'function'
      ? options.fetchMeta
      : (url, extra) => fetchPageMeta(url, { ...(extra || {}), allowPrivateHosts });
  const fetchImage =
    typeof options.fetchImage === 'function'
      ? options.fetchImage
      : (url, extra) => fetchRemoteImage(url, { ...(extra || {}), allowPrivateHosts });

  let results = [];
  let tempDir = '';

  const ensureWorkDir = () => {
    if (fixedOutDir) {
      fs.mkdirSync(fixedOutDir, { recursive: true });
      return fixedOutDir;
    }
    if (!tempDir) tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-linkcheck-'));
    return tempDir;
  };

  try {
    const entries = extractEntries(options.text);
    results = entries.map((entry) => ({
      index: entry.index,
      raw: entry.raw,
      url: entry.url,
      normalizedUrl: '',
      declaredPlatform: entry.declaredPlatform,
      declaredName: entry.declaredName,
      platform: '',
      platformName: '',
      status: 'ok',
      issues: [],
      page: makeEmptyPage(entry.url),
      cover: makeEmptyCover(),
      titleSimilarity: null,
      batchPlatform: '',
    }));

    // 重复判定必须先按输入顺序串行完成：后面的抓取是并发的，
    // 若边抓边判，先完成的条目可能抢走「第一条」的身份。
    const seenDedupe = new Set();
    const prepared = entries.map((entry) => {
      const parsed = parseUrlLoose(entry.url);
      if (!parsed) return { parsed: null, duplicate: false, key: '' };
      const key = dedupeKey(parsed);
      let duplicate = false;
      if (key) {
        if (seenDedupe.has(key)) duplicate = true;
        else seenDedupe.add(key);
      }
      return { parsed, duplicate, key };
    });
    let fetchedCount = 0;

    const tasks = results.map((result, position) => async () => {
      const entry = entries[position];
      const preparedEntry = prepared[position];
      const issues = result.issues;

      const parsed = preparedEntry.parsed;
      if (!parsed) {
        issues.push(makeIssue('invalid-url', 'error', '链接格式无法解析'));
        result.page = { ...makeEmptyPage(entry.url), error: 'URL 无法解析' };
        return;
      }

      result.url = parsed.toString();
      result.normalizedUrl = normalizeUrl(parsed) || parsed.toString();
      if (preparedEntry.duplicate) {
        issues.push(makeIssue('duplicate-url', 'error', '同一次粘贴中出现了重复链接（仅判断第一条）'));
        result.page = { ...makeEmptyPage(result.url), error: '重复链接，已跳过抓取' };
        return;
      }

      const detected = detectPlatform(parsed);
      let platform = detected ? detected.platform : '';
      let platformName = detected ? detected.name : '';

      if (detected) {
        result.platform = platform;
        result.platformName = platformName;
        if (entry.declaredPlatform && entry.declaredPlatform !== detected.platform) {
          issues.push(
            makeIssue(
              'platform-mismatch',
              'error',
              `声明发布到「${entry.declaredName || platformNameOf(entry.declaredPlatform)}」，但链接实际指向「${detected.name}」`
            )
          );
        }
      } else if (entry.declaredPlatform) {
        platform = entry.declaredPlatform;
        platformName = platformNameOf(platform);
        result.platform = platform;
        result.platformName = platformName;
        issues.push(
          makeIssue(
            'platform-unknown',
            'warn',
            `无法从链接识别平台，暂按声明的「${entry.declaredName || platformName}」处理`
          )
        );
      } else {
        issues.push(makeIssue('platform-unknown', 'warn', '无法从链接识别发布平台'));
      }

      const privateHit = !allowPrivateHosts && isPrivateAddress(parsed);
      if (privateHit) {
        issues.push(makeIssue('link-private-address', 'error', '链接指向本机/内网地址，已跳过抓取'));
        result.page = { ...makeEmptyPage(result.url), error: '链接指向本机/内网地址，已跳过抓取' };
        return;
      }

      if (!allowNetwork) {
        result.page = { ...makeEmptyPage(result.url), skipped: true, error: '已关闭网络抓取' };
        return;
      }
      if (fetchedCount >= maxPages) {
        issues.push(makeIssue('link-unreachable', 'warn', `本次最多抓取 ${maxPages} 个页面，剩余链接已跳过`));
        result.page = { ...makeEmptyPage(result.url), error: `超过 maxPages=${maxPages}，已跳过` };
        return;
      }
      fetchedCount += 1;

      let meta;
      try {
        meta = await fetchMeta(result.url, { timeoutMs });
      } catch (err) {
        meta = { ok: false, status: 0, statusText: '', url: result.url, finalUrl: '', title: '', description: '', coverUrl: '', coverUrls: [], blocked: false, error: errorText(err) };
      }
      if (!meta || typeof meta !== 'object') {
        meta = { ok: false, status: 0, statusText: '', url: result.url, finalUrl: '', title: '', description: '', coverUrl: '', coverUrls: [], blocked: false, error: '抓取实现没有返回结果' };
      }

      const page = makeEmptyPage(result.url);
      page.ok = meta.ok === true;
      page.status = Number(meta.status) || 0;
      page.statusText = String(meta.statusText || '');
      page.finalUrl = String(meta.finalUrl || meta.url || result.url || '');
      page.title = String(meta.title || '');
      page.blocked = meta.blocked === true;
      page.error = String(meta.error || '');
      page.shell = meta.shell === true;
      page.coverUrl = String(
        meta.coverUrl || (Array.isArray(meta.coverUrls) && meta.coverUrls.length ? meta.coverUrls[0] : '') || ''
      );
      page.skipped = false;
      result.page = page;

      if (page.finalUrl) {
        const finalDetected = detectPlatform(page.finalUrl);
        if (finalDetected && finalDetected.platform !== result.platform) {
          const previous = result.platform;
          result.platform = finalDetected.platform;
          result.platformName = finalDetected.name;
          platform = finalDetected.platform;
          platformName = finalDetected.name;
          if (!issues.some((issue) => issue.code === 'platform-mismatch')) {
            if (previous) {
              issues.push(
                makeIssue(
                  'platform-mismatch',
                  'error',
                  `链接跳转后实际指向「${finalDetected.name}」，与识别到的平台不一致`
                )
              );
            } else if (entry.declaredPlatform && entry.declaredPlatform !== finalDetected.platform) {
              issues.push(
                makeIssue(
                  'platform-mismatch',
                  'error',
                  `声明发布到「${entry.declaredName || platformNameOf(entry.declaredPlatform)}」，但链接跳转后实际指向「${finalDetected.name}」`
                )
              );
            }
          }
        }
      }

      const finalUrl = page.finalUrl || result.url;
      const inputNormalized = result.normalizedUrl;
      const finalNormalized = normalizeUrl(finalUrl) || finalUrl;
      if (finalNormalized && inputNormalized && finalNormalized !== inputNormalized) {
        issues.push(makeIssue('link-redirect', 'info', `链接发生跳转：${result.url} → ${finalUrl}`));
      }

      const finalPrivate = !allowPrivateHosts && page.finalUrl && isPrivateAddress(page.finalUrl);
      if (finalPrivate) {
        issues.push(makeIssue('link-private-address', 'error', '链接跳转后指向本机/内网地址，已拒绝抓取'));
        page.ok = false;
        page.skipped = true;
        page.error = '跳转后指向本机/内网地址';
        return;
      }

      if (page.blocked || page.status === 401 || page.status === 403 || page.status === 429) {
        issues.push(makeIssue('link-blocked', 'warn', `发布页拒绝访问或要求验证（HTTP ${page.status || '未知'}），无法确认链接内容`));
        return;
      }

      if (!page.ok) {
        if (page.status === 404 || page.status === 410) {
          issues.push(makeIssue('link-unreachable', 'error', `链接返回 HTTP ${page.status}，页面不存在或已删除`));
        } else if (page.error) {
          issues.push(makeIssue('link-unreachable', 'error', `链接无法访问：${page.error}`));
        } else {
          issues.push(makeIssue('link-unreachable', 'error', '链接无法访问'));
        }
        return;
      }

      // ------------------------------------------------------------------
      // 批次平台检查
      // ------------------------------------------------------------------
      const batchPlatform = findBatchPlatform(batch, result.platform);
      result.batchPlatform = typeof batchPlatform === 'string'
        ? batchPlatform
        : batchPlatform
          ? batchPlatform.platform || batchPlatform.id || ''
          : '';
      if (batch && Array.isArray(batch.platforms) && result.platform && !batchPlatform) {
        issues.push(
          makeIssue(
            'platform-not-in-batch',
            'warn',
            `链接平台「${result.platformName || platformName}」不在本批次计划发布的平台中`
          )
        );
      }

      // ------------------------------------------------------------------
      // 封面比对
      // ------------------------------------------------------------------
      const expected = [];
      if (batch) {
        const coverPath = resolveBatchImage(batch.cover);
        if (coverPath) expected.push({ path: coverPath, source: 'cover' });
        const posterPath = resolveBatchImage(batch.poster);
        if (posterPath) expected.push({ path: posterPath, source: 'poster' });
      }
      result.cover.expectedCount = expected.length;

      if (batch && expected.length === 0) {
        issues.push(makeIssue('cover-unverifiable', 'warn', '本批次没有封面，无法比对'));
      } else if (expected.length > 0) {
        if (!page.coverUrl) {
          // JS 壳页面（正文和封面都靠脚本渲染）抓不到封面是正常现象，
          // 不能据此断言作品没有封面。
          if (page.shell) {
            issues.push(
              makeIssue('cover-unverifiable', 'warn', '平台页面由脚本渲染，抓不到封面，请人工核对')
            );
          } else {
            issues.push(makeIssue('cover-missing', 'warn', '发布页能打开，但没有抓到封面图'));
          }
        } else {
          let image;
          try {
            image = await fetchImage(page.coverUrl, { timeoutMs });
          } catch (err) {
            image = { ok: false, buffer: null, contentType: '', error: errorText(err) };
          }
          if (!image || image.ok !== true || !image.buffer || !image.buffer.length) {
            result.cover.reason = (image && image.error) || '封面下载失败';
            issues.push(makeIssue('cover-missing', 'warn', `发布页抓到了封面地址，但下载失败：${result.cover.reason}`));
          } else if (image.buffer.length > MAX_IMAGE_BYTES) {
            result.cover.reason = '封面超过 12MB';
            issues.push(makeIssue('cover-missing', 'warn', '发布页封面超过 12MB，未下载比对'));
          } else if (!looksLikeImage(image.contentType, page.coverUrl)) {
            result.cover.reason = `下载内容不是图片（${image.contentType || '未知类型'}）`;
            issues.push(makeIssue('cover-missing', 'warn', result.cover.reason));
          } else {
            const workDir = ensureWorkDir();
            const extension = imageExtension(image.contentType, page.coverUrl);
            let candidatePath = path.join(
              workDir,
              `page-cover-${result.index}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${extension}`
            );
            try {
              fs.writeFileSync(candidatePath, Buffer.from(image.buffer));
            } catch (err) {
              candidatePath = '';
              result.cover.reason = '候选封面写入失败：' + errorText(err);
            }

            if (candidatePath) {
              let comparison;
              try {
                comparison = await compareCover({
                  expectedPaths: expected,
                  candidatePath,
                  ratios: platformCoverRatios(result.platform),
                  outDir: workDir,
                });
              } catch (err) {
                comparison = { checked: false, matched: null, distance: null, source: '', ratio: '', reason: errorText(err) };
              }
              result.cover = {
                checked: comparison.checked === true,
                matched: comparison.matched === undefined ? null : comparison.matched,
                distance: comparison.distance === undefined ? null : comparison.distance,
                source: comparison.source || '',
                ratio: comparison.ratio || '',
                reason: comparison.reason || '',
                expectedCount: expected.length,
              };
              if (!comparison.checked) {
                issues.push(
                  makeIssue('cover-unverifiable', 'warn', `封面比对失败：${comparison.reason || '无法读取图片'}`)
                );
              } else if (comparison.matched === false) {
                issues.push(makeIssue('cover-mismatch', 'error', '封面与本批次明显不同'));
              } else if (comparison.matched === null) {
                issues.push(
                  makeIssue('cover-uncertain', 'warn', `封面可能与本批次不一致（${comparison.reason || '处于不确定区间'}）`)
                );
              } else if (comparison.source === 'poster') {
                issues.push(
                  makeIssue('cover-from-video-frame', 'info', '发布页封面与视频首帧一致（可能沿用了视频封面）')
                );
              }
            } else {
              issues.push(makeIssue('cover-missing', 'warn', `封面下载后无法写入临时文件：${result.cover.reason}`));
            }
          }
        }
      }

      // ------------------------------------------------------------------
      // 标题相似度
      // ------------------------------------------------------------------
      const expectedTitle =
        (batchPlatform && batchPlatform.copy && batchPlatform.copy.title) ||
        (batch && batch.baseCopy && batch.baseCopy.title) ||
        '';
      const pageTitle = cleanPageTitle(page.title, result.platform);
      if (pageTitle && expectedTitle) {
        const similarity = titleDice(pageTitle, expectedTitle);
        result.titleSimilarity = Math.round(similarity * 1000) / 1000;
        if (similarity < 0.35) {
          issues.push(
            makeIssue(
              'title-mismatch',
              'warn',
              `发布页标题与本批次文案差异较大（相似度 ${result.titleSimilarity.toFixed(3)}）`
            )
          );
        }
      }
    });

    // 最多 3 条并发抓取；结果仍按输入顺序存放。
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const current = cursor;
        cursor += 1;
        if (current >= tasks.length) return;
        try {
          await tasks[current]();
        } catch (err) {
          const result = results[current];
          if (result) {
            result.issues.push(makeIssue('link-unreachable', 'error', `处理链接时出错：${errorText(err)}`));
            result.page = { ...makeEmptyPage(result.url), error: errorText(err) };
          }
        }
      }
    };
    const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, tasks.length) }, () => worker());
    await Promise.all(workers);

    // 同一批次里同一平台出现多条链接 -> warn
    const platformCounts = new Map();
    for (const result of results) {
      if (!result.platform) continue;
      platformCounts.set(result.platform, (platformCounts.get(result.platform) || 0) + 1);
    }
    for (const result of results) {
      if (!result.platform) continue;
      if ((platformCounts.get(result.platform) || 0) > 1 && !result.issues.some((issue) => issue.code === 'platform-duplicate')) {
        result.issues.push(
          makeIssue('platform-duplicate', 'warn', `同一批次里「${result.platformName || result.platform}」出现了多条链接`)
        );
      }
    }

    for (const result of results) result.status = finalizeStatus(result.issues);

    const summary = { total: results.length, ok: 0, warn: 0, error: 0 };
    for (const result of results) {
      if (result.status === 'error') summary.error += 1;
      else if (result.status === 'warn') summary.warn += 1;
      else summary.ok += 1;
    }

    return { ok: true, checkedAt, summary, results };
  } catch (err) {
    return {
      ok: false,
      checkedAt,
      summary: { total: results.length, ok: 0, warn: 0, error: 0 },
      results,
      error: errorText(err),
    };
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (_err) {
        // 临时目录清理失败不影响结果。
      }
    }
  }
}

module.exports = {
  PLATFORM_LINKS,
  PLATFORM_ALIASES,
  detectPlatform,
  normalizeUrl,
  extractEntries,
  fetchPageMeta,
  imageFingerprint,
  hammingDistance,
  compareCover,
  checkLinks,
  // 供测试/调试使用的内部小工具（不属于任务书的稳定接口）。
  isPrivateAddress,
  titleDice,
  dedupeKey,
  looksLikeWorkLink,
};
