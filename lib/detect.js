'use strict';
/**
 * 平台识别 —— 把用户随手输入的一串文本，猜成「哪个平台 + 账号叫什么」
 *
 * 支持三类输入：
 *   ① 纯平台名/别名：  '抖音' 'xhs' 'b站'
 *   ② 账号名字符串：    '小红书：Lulu穿搭笔记' '抖音号：小鹿的日常'
 *   ③ 主页/分享链接：   'https://www.xiaohongshu.com/user/profile/xxx' 'v.douyin.com/abc'
 *
 * 置信度约定：
 *   high —— 命中了域名，或命中了唯一性强的中文名/全拼（抖音、小红书、b站、toutiao…）
 *   low  —— 只命中了歧义缩写（dy / ks / bz / zh），界面应提示用户确认
 */

/** 平台别名表：domains 只用于链接识别；strong 为高置信别名；weak 为歧义缩写 */
const PLATFORM_ALIASES = {
  ...require('./domestic-platforms').DOMESTIC_ALIASES,
  sohu: {
    name: '搜狐号', domains: ['mp.sohu.com', 'sohu.com'],
    strong: ['搜狐号', '搜狐', 'sohu'], weak: [],
  },
  yiche: {
    name: '易车', domains: ['yiche.com', 'bitauto.com'],
    strong: ['易车号', '易车', 'yiche'], weak: [],
  },
  douyin: {
    name: '抖音',
    domains: ['douyin.com', 'iesdouyin.com'],
    strong: ['抖音', 'douyin'],
    weak: ['dy'],
  },
  xiaohongshu: {
    name: '小红书',
    domains: ['xiaohongshu.com', 'xhslink.com'],
    strong: ['小红书', '红书', 'xiaohongshu', 'xhs', 'redbook'],
    weak: [],
  },
  channels: {
    name: '微信视频号',
    domains: ['channels.weixin.qq.com'],
    strong: ['微信视频号', '视频号', 'channels', 'wechannels'],
    weak: [],
  },
  kuaishou: {
    name: '快手',
    domains: ['kuaishou.com', 'gifshow.com', 'chenzhongtech.com'],
    strong: ['快手', 'kuaishou', 'gifshow'],
    weak: ['ks'],
  },
  bilibili: {
    name: 'B 站',
    domains: ['bilibili.com', 'b23.tv', 'bili2233.cn'],
    strong: ['哔哩哔哩', 'b站', 'bilibili', 'bili', '小破站'],
    weak: [],
  },
  weibo: {
    name: '微博',
    domains: ['weibo.com', 'weibo.cn', 't.cn'],
    strong: ['新浪微博', '微博', 'weibo', 'sina'],
    weak: [],
  },
  zhihu: {
    name: '知乎',
    domains: ['zhihu.com'],
    strong: ['知乎', 'zhihu'],
    weak: ['zh'],
  },
  toutiao: {
    name: '今日头条',
    domains: ['toutiao.com', 'ixigua.com'],
    strong: ['今日头条', '头条', 'toutiao', '西瓜视频', 'xigua'],
    weak: [],
  },
  baijiahao: {
    name: '百家号',
    domains: ['baijiahao.baidu.com', 'baijiahao.com'],
    strong: ['百度百家号', '百家号', 'baijiahao'],
    weak: ['bz'],
  },
};

/** 是否为纯 ASCII 别名（需要加词边界，避免 dy 命中 Dyson 这类误伤） */
const isAscii = (s) => /^[a-z0-9]+$/.test(s);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 全部别名（按码点长度倒序，保证「今日头条」优先于「头条」、「小红书」优先于「红书」） */
const ALL_ALIASES = (() => {
  const list = [];
  for (const [platform, cfg] of Object.entries(PLATFORM_ALIASES)) {
    for (const word of cfg.strong) list.push({ platform, word, confidence: 'high' });
    for (const word of cfg.weak) list.push({ platform, word, confidence: 'low' });
  }
  const len = (w) => Array.from(w).length;
  return list.sort((a, b) => len(b.word) - len(a.word));
})();

/** 全部域名（长的先试，channels.weixin.qq.com 优先于其它 qq 域名） */
const ALL_DOMAINS = (() => {
  const list = [];
  for (const [platform, cfg] of Object.entries(PLATFORM_ALIASES)) {
    for (const host of cfg.domains) list.push({ platform, host });
  }
  return list.sort((a, b) => b.host.length - a.host.length);
})();

/**
 * 剔除链接：http(s) 链接、以及 xhslink.com / v.douyin.com / b23.tv 这类裸短链
 * @param {string} text
 * @returns {string}
 */
function stripUrl(text) {
  let s = String(text == null ? '' : text);
  // 带协议的链接，一直吃到空白或中文标点为止
  s = s.replace(/https?:\/\/[^\s"'<>，。；、）)】]+/gi, ' ');
  // 裸域名（含短链）：至少一级子域 + 2 位以上 TLD，可带路径
  s = s.replace(
    /(?<![a-z0-9.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s"'<>，。；、）)】]*)?/gi,
    ' '
  );
  return s.replace(/[ \t]{2,}/g, ' ').trim();
}

/** 去掉文本里所有平台别名（中文整词替换；ASCII 加词边界） */
function removePlatformWords(text) {
  let s = text;
  for (const { word } of ALL_ALIASES) {
    if (isAscii(word)) {
      s = s.replace(new RegExp(`(?<![a-z0-9])${esc(word)}(?![a-z0-9])`, 'gi'), ' ');
    } else {
      s = s.replace(new RegExp(esc(word), 'gi'), ' ');
    }
  }
  return s;
}

/** 首尾需要剥掉的分隔符与标点 */
const TRIM_CHARS = '\\s：:－\\-|｜·,，。、\\/／_~～"\'“”‘’()（）\\[\\]【】';

/**
 * 清洗出「建议账号名」
 * 去链接、去 @ #、去平台词、去 账号/号/官方号 等标签、去首尾标点、压缩空格，最长 24 个字符
 * @param {string} text
 * @returns {string}
 */
function cleanName(text) {
  let s = stripUrl(text);
  s = s.replace(/[@#]/g, ' ');
  s = removePlatformWords(s);

  // 标签词（抖音号：xx → 号：xx）与首尾标点交替剥离，最多几轮即可收敛
  const sepStart = new RegExp(`^[${TRIM_CHARS}]+`);
  const sepEnd = new RegExp(`[${TRIM_CHARS}]+$`);
  const labelStart = /^(?:账号名|账号|官方账号|官方号|主页|用户名|昵称|昵称是|号)\s*/;
  const labelEnd = /(?:账号名|账号|官方号|号)$/;
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(sepStart, '').replace(sepEnd, '');
    s = s.replace(labelStart, '').replace(labelEnd, '');
    if (s === before) break;
  }

  s = s.replace(/\s+/g, ' ').trim();
  const cp = Array.from(s);
  return cp.length > 24 ? cp.slice(0, 24).join('') : s;
}

/**
 * 识别平台 + 猜账号名
 * @param {string} text
 * @returns {{platform: string|null, name: string, matched: string, confidence: 'high'|'low'}}
 */
function detectPlatform(text) {
  const raw = String(text == null ? '' : text);
  // Alias words inside an unrelated URL are not evidence of its platform.
  const aliasText = stripUrl(raw);
  const lower = aliasText.toLowerCase();

  // 1) 对完整链接只看 hostname，不能把路径或查询中的平台链接当作实际域名。
  const hosts = [];
  const withoutLinks = raw.replace(/https?:\/\/[^\s"'<>，。；、）)】]+/gi, link => {
    try { hosts.push(new URL(link).hostname.toLowerCase()); } catch (e) {}
    return ' ';
  });
  for (const match of withoutLinks.matchAll(/(?<![a-z0-9/.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?![a-z0-9.-])/gi)) hosts.push(match[0].toLowerCase());
  for (const { platform, host } of ALL_DOMAINS) {
    const matched = hosts.find(candidate => candidate === host || candidate.endsWith('.' + host));
    if (matched) {
      return {
        platform,
        name: cleanName(raw),
        matched,
        confidence: 'high',
      };
    }
  }

  // 2) 高置信别名（中文名/全拼），长的优先
  for (const { platform, word, confidence } of ALL_ALIASES) {
    if (confidence !== 'high') continue;
    if (isAscii(word)) {
      const re = new RegExp(`(?<![a-z0-9])${esc(word)}(?![a-z0-9])`, 'i');
      if (re.test(lower)) return { platform, name: cleanName(raw), matched: word, confidence: 'high' };
    } else if (lower.includes(word.toLowerCase())) {
      const at = lower.indexOf(word.toLowerCase());
      return { platform, name: cleanName(raw), matched: aliasText.slice(at, at + word.length), confidence: 'high' };
    }
  }

  // 3) 歧义缩写，能识别但需要人工确认
  for (const { platform, word, confidence } of ALL_ALIASES) {
    if (confidence !== 'low') continue;
    const re = new RegExp(`(?<![a-z0-9])${esc(word)}(?![a-z0-9])`, 'i');
    if (re.test(lower)) {
      const at = lower.search(re);
      return { platform, name: cleanName(raw), matched: aliasText.slice(at, at + word.length), confidence: 'low' };
    }
  }

  return { platform: null, name: cleanName(raw), matched: '', confidence: 'low' };
}

module.exports = { PLATFORM_ALIASES, detectPlatform, cleanName, stripUrl };
