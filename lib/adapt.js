'use strict';
const coverGuidance = require('../public/cover-guidance');
/**
 * 平台内容适配 —— 同一份文案，按各平台的上限/格式微调，并给出可读的校验提示
 *
 * 设计要点：
 *  - 平台规则表内置在本文件（不依赖 lib/platforms.js），保证本模块可独立运行、可单测；
 *  - 所有字数按**码点**计（Array.from），避免 emoji / 生僻字把长度算错；
 *  - 截断顺序：先按平台合并（微博：标题进正文）→ 再拼话题 → 最后整体截断，
 *    截断时宁可少放一个话题，也不把「#话题#」切一半；
 *  - error = 硬限制（平台直接拒稿），warn = 建议（可能被裁切/推荐量受影响）。
 */

/** 平台规则表（键为平台 id，与 lib/platforms.js 的 id 一致） */
const PLATFORM_RULES = {
  sohu: {
    name: '搜狐号', titleMax: 72, titleMin: 5, descMax: 2000, coverRatio: '16:9',
    maxMB: 4096, maxSec: 3600, topicStyle: 'hash', topicMax: 5, titleAsText: false,
  },
  douyin: {
    name: '抖音', titleMax: 30, titleMin: 1, descMax: 1000, coverRatio: '9:16',
    maxMB: 4096, maxSec: 1800, topicStyle: 'hash', topicMax: 5, titleAsText: false,
  },
  xiaohongshu: {
    name: '小红书', titleMax: 20, titleMin: 1, descMax: 1000, coverRatio: '3:4',
    maxMB: 2048, maxSec: 900, topicStyle: 'hash', topicMax: 10, titleAsText: false,
  },
  channels: {
    // 视频号没有独立标题框，feed 上的那段就是「描述」；标题原样并入描述（titleMax=0 表示无独立标题）
    name: '微信视频号', titleMax: 0, titleMin: 0, descMax: 1000, coverRatio: '9:16',
    maxMB: 2048, maxSec: 1800, topicStyle: 'hash', topicMax: 10, titleAsText: true,
  },
  kuaishou: {
    // 快手发布页只有「作品描述」，没有标题框 → 标题并进描述首行
    name: '快手', titleMax: 0, titleMin: 0, descMax: 500, coverRatio: '9:16',
    maxMB: 4096, maxSec: 1800, topicStyle: 'hash', topicMax: 5, titleAsText: true,
  },
  bilibili: {
    name: 'B 站', titleMax: 80, titleMin: 1, descMax: 2000, coverRatio: '16:9',
    maxMB: 8192, maxSec: 36000, topicStyle: 'hash', topicMax: 10, titleAsText: false,
  },
  weibo: {
    // 2026-11-04 实测：视频发布页有独立标题框（≤30 字）+「设置微博内容」正文，
    // 不再是"标题并进正文"的老结构
    name: '微博', titleMax: 30, titleMin: 1, descMax: 2000, coverRatio: '16:9',
    maxMB: 2048, maxSec: 1800, topicStyle: 'hash-tight', topicMax: 3, titleAsText: false,
  },
  zhihu: {
    name: '知乎', titleMax: 50, titleMin: 1, descMax: 2000, coverRatio: '16:9',
    maxMB: 4096, maxSec: 3600, topicStyle: 'hash', topicMax: 5, titleAsText: false,
  },
  toutiao: {
    name: '今日头条', titleMax: 30, titleMin: 5, descMax: 400, coverRatio: '16:9',
    maxMB: 4096, maxSec: 1800, topicStyle: 'hash', topicMax: 5, titleAsText: false,
  },
  baijiahao: {
    name: '百家号', titleMax: 30, titleMin: 8, descMax: 200, coverRatio: '16:9',
    maxMB: 4096, maxSec: 1800, topicStyle: 'hash', topicMax: 3, titleAsText: false,
  },
  // 车类 / 资讯类（2026-11-02 新增）：以长图文为主，正文上限远高于短视频平台
  yiche: {
    name: '易车', titleMax: 50, titleMin: 1, descMax: 400, coverRatio: '16:9',
    maxMB: 2048, maxSec: 3600, topicStyle: 'hash', topicMax: 5, titleAsText: false,
  },
  xccqc: {
    // 星车场：标题是后台硬校验的 6~30 汉字（少于 6 字前端直接拦），简介 ≤100 字，
    // 单文件前端 accept 只放 mp4/flv/mov、上限 2GB。走 HTTP API 分发（lib/publish-xccqc.js）。
    name: '星车场', titleMax: 30, titleMin: 6, descMax: 100, coverRatio: '16:9',
    maxMB: 2048, maxSec: 0, topicStyle: 'hash', topicMax: 0, titleAsText: false,
  },
  autohome: {
    name: '汽车之家', titleMax: 30, titleMin: 5, descMax: 20000, coverRatio: '16:9',
    maxMB: 2048, maxSec: 1800, topicStyle: 'hash', topicMax: 3, titleAsText: false,
  },
  dongchedi: {
    name: '懂车帝', titleMax: 30, titleMin: 1, descMax: 1000, coverRatio: '9:16',
    maxMB: 4096, maxSec: 1800, topicStyle: 'hash', topicMax: 5, titleAsText: false,
  },
  yidian: {
    name: '一点号', titleMax: 30, titleMin: 5, descMax: 200, coverRatio: '16:9',
    maxMB: 2048, maxSec: 1800, topicStyle: 'hash', topicMax: 3, titleAsText: false,
  },
};

/** 未知平台时兜底用的通用规则（宽松，仅提示不拦截） */
const GENERIC_RULE = {
  name: '', titleMax: 30, titleMin: 1, descMax: 1000, coverRatio: '16:9',
  maxMB: 4096, maxSec: 3600, topicStyle: 'hash', topicMax: 5, titleAsText: false,
};

/** 封面尺寸建议（各平台主流推荐值）：shape 说明横竖，size 给像素 */
const COVER_HINT = {
  '9:16': { shape: '竖图', size: '1080×1920' },
  '3:4': { shape: '竖图', size: '1080×1440' },
  '4:3': { shape: '横图', size: '1440×1080' },
  '16:9': { shape: '横图', size: '1920×1080' },
  '1:1': { shape: '方图', size: '1080×1080' },
};

const isFilled = (v) => v !== undefined && v !== null && v !== '';
const toNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const cpLen = (s) => Array.from(String(s == null ? '' : s)).length;

/**
 * 合并平台规则与外部覆盖
 * overrides 支持 titleMax/descMax/topicMax 等原始键，也接受 title/desc/topics 这类简写；
 * 任意字段为空（undefined/null/''）则忽略，保持内置值。
 */
function resolveRule(platform, overrides) {
  const builtin = PLATFORM_RULES[platform];
  const rule = builtin ? { ...builtin } : { ...GENERIC_RULE, name: String(platform || '未知平台') };
  const o = overrides && typeof overrides === 'object' ? overrides : {};

  const pick = (...keys) => {
    for (const k of keys) if (isFilled(o[k])) return o[k];
    return undefined;
  };
  const setNum = (field, ...keys) => {
    const v = pick(...keys);
    if (v === undefined) return;
    const n = toNum(v);
    if (n !== null) rule[field] = n;
  };

  setNum('titleMax', 'titleMax', 'title');
  setNum('titleMin', 'titleMin');
  setNum('descMax', 'descMax', 'desc');
  setNum('topicMax', 'topicMax', 'topics');
  setNum('maxMB', 'maxMB');
  setNum('maxSec', 'maxSec');

  const name = pick('name');
  if (name !== undefined) rule.name = String(name);
  const coverRatio = pick('coverRatio');
  if (coverRatio !== undefined) rule.coverRatio = String(coverRatio);
  const topicStyle = pick('topicStyle');
  if (topicStyle !== undefined) rule.topicStyle = String(topicStyle);
  if (isFilled(o.titleAsText)) rule.titleAsText = Boolean(o.titleAsText);

  return { rule, unknown: !builtin };
}

/** 话题归一：支持数组或 'a,b #c' 字符串，去 # 去空白去重 */
function normalizeTopics(input) {
  const list = Array.isArray(input)
    ? input
    : String(input == null ? '' : input).split(/[,，、;；]/);
  const out = [];
  for (const item of list) {
    const s = String(item == null ? '' : item)
      .replace(/^[#\s]+/, '')
      .replace(/[#\s]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** 按平台话题风格渲染（hash → #话题；hash-tight → #话题#） */
function renderTopics(topics, style) {
  return topics
    .map((t) => (style === 'hash-tight' ? `#${t}#` : `#${t}`))
    .join(' ');
}

/** 截断到 n 个码点，末尾补 '…'（保留 n-1 个字符） */
function clip(s, n) {
  const cp = Array.from(String(s == null ? '' : s));
  if (cp.length <= n) return { text: cp.join(''), truncated: false };
  if (n <= 0) return { text: '', truncated: true };
  return { text: cp.slice(0, n - 1).join('') + '…', truncated: true };
}

/**
 * 按平台规则适配一条内容
 * @param {object} base 基础内容 { title, desc, topics, cover:{ratio}, sizeMB, durationSec, width, height }
 * @param {string} platform 平台 id
 * @param {object} [overrides] 单平台微调（覆盖规则字段，空值忽略）
 */
function adapt(base, platform, overrides) {
  const src = base && typeof base === 'object' ? base : {};
  const { rule, unknown } = resolveRule(platform, overrides);

  const warnings = [];
  const warn = (message) => warnings.push({ level: 'warn', message });
  const error = (message) => warnings.push({ level: 'error', message });

  if (unknown) error(`未知平台 ${platform}，已按通用规则适配，发布前请人工确认`);

  // ---------- 标题 ----------
  const titleRaw = String(src.title == null ? '' : src.title).trim();
  // titleAsText（视频号、微博这类没有独立标题框的平台）：标题会原样并入正文，
  // 不能再按"短标题"上限截断，长度由正文上限统一约束
  const titleClip = rule.titleAsText
    ? { text: titleRaw, truncated: false }
    : rule.titleMax > 0
      ? clip(titleRaw, rule.titleMax)
      : { text: '', truncated: false };
  const title = titleClip.text;
  const titleTruncated = titleClip.truncated;

  // ---------- 话题 ----------
  // 视频号历史素材中会把多个 #话题 连写在同一个数组项里。
  const topicInput = platform === 'channels'
    ? (Array.isArray(src.topics) ? src.topics : [src.topics])
      .flatMap(item => String(item == null ? '' : item).split(/[#＃,，、;；\s]+/u))
    : src.topics;
  const allTopics = normalizeTopics(topicInput);
  let topics = allTopics;
  if (rule.topicMax > 0 && allTopics.length > rule.topicMax) {
    topics = allTopics.slice(0, rule.topicMax);
    warn(`话题共 ${allTopics.length} 个，超过平台上限 ${rule.topicMax} 个，已保留前 ${rule.topicMax} 个`);
  }

  // ---------- 正文（先合并标题与话题，再统一截断） ----------
  const body = String(src.desc == null ? '' : src.desc).trim();
  // 微博这类「标题即正文首行」的平台：用原始标题（titleMax=0 时 title 为空，但标题文字不能丢）
  const mergeTitle = rule.titleAsText ? (title || titleRaw) : '';
  const head = mergeTitle ? (body ? `${mergeTitle}\n${body}` : mergeTitle) : body;

  /* 正文里已经手写过的話題不再重复追加：2026-11-16 抖音验收 job_4064b8614bef 实测，
   * 原始 desc 自带「#验收测试 #自动化发布」，这里又拼了一行同样的話題 →
   * 正文出现两遍，且抖音编辑器会把 '\n\n' 折成单个换行，回读永远对不上预期，
   * 任务被判「正文没写进去」（截图里正文其实已经写进去了）。 */
  const headFlat = String(head).replace(/[#＃\s]+/gu, '');
  const compose = (list) => {
    const fresh = list.filter((t) => headFlat.indexOf(String(t).replace(/[#＃\s]+/gu, '')) < 0);
    const tag = renderTopics(fresh, rule.topicStyle);
    return [head, tag].filter(Boolean).join('\n\n');
  };

  let desc = '';
  let descTruncated = false;

  if (rule.descMax <= 0) {
    desc = '';
    if (head || topics.length) descTruncated = true;
  } else if (cpLen(compose(topics)) <= rule.descMax) {
    desc = compose(topics);
  } else {
    // 放不下就一个个丢话题，直到正文本身能塞进上限
    let keep = topics.length - 1;
    while (keep > 0 && cpLen(compose(topics.slice(0, keep))) > rule.descMax) keep--;

    if (keep > 0 && cpLen(compose(topics.slice(0, keep))) <= rule.descMax) {
      const dropped = topics.length - keep;
      desc = compose(topics.slice(0, keep));
      topics = topics.slice(0, keep);
      descTruncated = true;
      warn(`正文超过平台上限 ${rule.descMax} 字，已舍弃 ${dropped} 个话题`);
    } else {
      const dropped = topics.length;
      const bodyClip = clip(head, rule.descMax);
      desc = bodyClip.text;
      topics = [];
      descTruncated = true;
      warn(`正文超过平台上限 ${rule.descMax} 字，已截断${dropped ? `，并舍弃 ${dropped} 个话题` : ''}`);
    }
  }

  // ---------- 标题校验 ----------
  if (!rule.titleAsText) {
    if (!title && rule.titleMax > 0) {
      error('标题不能为空');
    } else if (title && rule.titleMin > 0 && cpLen(title) < rule.titleMin) {
      warn(`标题建议不少于 ${rule.titleMin} 字，当前 ${cpLen(title)} 字`);
    }
  }

  // ---------- 视频规格校验 ----------
  const video = src.video && typeof src.video === 'object' ? src.video : {};
  const sizeMB = toNum(src.sizeMB !== undefined ? src.sizeMB : video.sizeMB);
  const durationSec = toNum(src.durationSec !== undefined ? src.durationSec : video.durationSec);
  const width = toNum(src.width !== undefined ? src.width : video.width);
  const height = toNum(src.height !== undefined ? src.height : video.height);

  if (sizeMB !== null && rule.maxMB > 0 && sizeMB > rule.maxMB) {
    error(`视频 ${sizeMB} MB 超过平台上限 ${rule.maxMB} MB`);
  }
  if (durationSec !== null && rule.maxSec > 0 && durationSec > rule.maxSec) {
    const minutes = Math.round(rule.maxSec / 60);
    warn(`时长超过平台建议上限 ${minutes} 分钟`);
  }

  // 封面按展示位分别检查，不建议为了封面而裁剪视频本身。
  const coverPlan = coverGuidance.assess(platform, { width, height }, src.cover);
  const curRatio = src.cover && src.cover.ratio || src.coverRatio;
  if (curRatio && coverPlan.slots.length && !coverPlan.slots.some(s => s.ratio === curRatio)) {
    warn('封面参考比例 ' + coverPlan.slots.map(s => s.ratio).join(' / ') + '，当前 ' + curRatio + '，请检查裁剪框（不作为硬限制）');
  }
  for (const s of coverPlan.slots.filter(s => s.crop)) {
    warn(coverPlan.sourceKind + '适配 ' + s.ratio + ' 封面需裁' + s.crop.axis + '；请调整封面取景或加边，视频画幅无需因此改变');
  }
  const coverNote = coverPlan.status + ' · ' + coverPlan.slots.map(s => s.ratio + ' ' + s.label + (COVER_HINT[s.ratio] ? '（' + COVER_HINT[s.ratio].size + '）' : '')).join(' / ');

  return {
    platform,
    platformName: rule.name,
    title,
    desc,
    topics: topics.slice(),
    cover: { ratio: rule.coverRatio, note: coverNote, guidance: coverPlan },
    titleTruncated,
    descTruncated,
    warnings,
    blocked: warnings.some((w) => w.level === 'error'),
    charCount: { title: cpLen(title), desc: cpLen(desc) },
    // 字数上限一并带出，界面可直接渲染「18/30」而无需在前端再抄一份平台表
    limits: {
      titleMax: rule.titleMax,
      descMax: rule.descMax,
      topicMax: rule.topicMax,
      maxMB: rule.maxMB,
      maxSec: rule.maxSec,
    },
  };
}

/**
 * 一次适配多个平台
 * @param {object} base
 * @param {string[]} [platforms] 平台 id 数组，省略则适配内置全部平台
 * @param {object} [overridesByPlatform] { douyin: {...} } 可选，单平台微调
 */
function adaptAll(base, platforms, overridesByPlatform) {
  const ids = Array.isArray(platforms) && platforms.length ? platforms : Object.keys(PLATFORM_RULES);
  const ov = overridesByPlatform && typeof overridesByPlatform === 'object' ? overridesByPlatform : {};
  return ids.map((id) => adapt(base, id, ov[id]));
}

/* ================================================================
 * 图文适配（adaptImageText）
 *
 * 与 adapt 的差别只在「载体是图片而不是视频」：
 *   - 校验图片张数与单张体积（平台的硬限制，超了直接拒稿）
 *   - 不再校验视频体积/时长/横竖屏，改为提示图片比例
 *   - 规则优先取 platform.publish.imageText（平台图画配置），
 *     拿不到就降级用 PLATFORM_RULES 的视频规则并明确告警，保证接口不会因为缺配置而不可用
 * ================================================================ */

/** 平台没给图文配置时的兜底图片限制（宽松值，仅提示不误伤） */
const IMAGE_FALLBACK = { imageMax: 9, imageMaxMB: 10 };
const IMAGE_FALLBACK_WARN = '未找到该平台图文规则，已按视频规则适配';

/** 12 个图文规则字段里取数字，0 是合法值（微博 titleMax=0），不能被 || 吃掉 */
const numOr = (v, d) => {
  const n = toNum(v);
  return n === null ? d : n;
};

/**
 * 解析图文规则
 * @param {string|object} platform 平台 id，或 lib/platforms.js 里的平台对象（优先读 publish.imageText）
 * @returns {{rule: object, id: string, fallback: boolean}}
 */
function resolveImageRule(platform, overrides) {
  let id = '';
  let nameHint = '';
  let info = null;

  if (platform && typeof platform === 'object') {
    id = String(platform.id || platform.platform || '');
    nameHint = String(platform.name || '');
    const pub = platform.publish && typeof platform.publish === 'object' ? platform.publish : null;
    if (pub && pub.imageText && typeof pub.imageText === 'object') info = pub.imageText;
  } else if (platform !== undefined && platform !== null) {
    id = String(platform);
  }

  const builtin = id ? PLATFORM_RULES[id] : null;
  const base = builtin ? builtin : { ...GENERIC_RULE, name: nameHint || id || '未知平台' };

  // 先用视频规则铺底：字段名大多同构（titleMax/descMax/topicStyle/titleAsText），
  // 只有 coverRatio → ratio、maxMB → imageMaxMB 需要换名
  const rule = {
    name: nameHint || base.name,
    titleMax: base.titleMax,
    titleMin: base.titleMin,
    descMax: base.descMax,
    ratio: base.coverRatio || '16:9',
    topicStyle: base.topicStyle || 'hash',
    topicMax: base.topicMax,
    titleAsText: !!base.titleAsText,
    imageMax: IMAGE_FALLBACK.imageMax,
    imageMin: 1,
    imageMaxMB: IMAGE_FALLBACK.imageMaxMB,
  };

  const fallback = !info;
  if (info) {
    rule.titleMax = numOr(info.titleMax, rule.titleMax);
    rule.titleMin = numOr(info.titleMin, rule.titleMin);
    rule.descMax = numOr(info.descMax, rule.descMax);
    rule.imageMax = numOr(info.imageMax, rule.imageMax);
    rule.imageMin = numOr(info.imageMin, rule.imageMin);
    rule.imageMaxMB = numOr(info.imageMaxMB, rule.imageMaxMB);
    rule.topicMax = numOr(info.topicMax, rule.topicMax);
    if (isFilled(info.ratio)) rule.ratio = String(info.ratio);
    else if (isFilled(info.coverRatio)) rule.ratio = String(info.coverRatio);
    if (isFilled(info.topicStyle)) rule.topicStyle = String(info.topicStyle);
    if (isFilled(info.titleAsText)) rule.titleAsText = Boolean(info.titleAsText);
    if (isFilled(info.name)) rule.name = String(info.name);
  }

  /* ---- overrides：与 adapt 一致，空值忽略，支持简写 ---- */
  const o = overrides && typeof overrides === 'object' ? overrides : {};
  const pickOv = (...keys) => {
    for (const k of keys) if (isFilled(o[k])) return o[k];
    return undefined;
  };
  const setOvNum = (field, ...keys) => {
    const v = pickOv(...keys);
    if (v === undefined) return;
    const n = toNum(v);
    if (n !== null) rule[field] = n;
  };

  setOvNum('titleMax', 'titleMax', 'title');
  setOvNum('titleMin', 'titleMin');
  setOvNum('descMax', 'descMax', 'desc');
  setOvNum('topicMax', 'topicMax', 'topics');
  setOvNum('imageMax', 'imageMax');
  setOvNum('imageMaxMB', 'imageMaxMB');
  const ovRatio = pickOv('ratio', 'coverRatio');
  if (ovRatio !== undefined) rule.ratio = String(ovRatio);
  const ovStyle = pickOv('topicStyle');
  if (ovStyle !== undefined) rule.topicStyle = String(ovStyle);
  if (isFilled(o.titleAsText)) rule.titleAsText = Boolean(o.titleAsText);
  if (isFilled(o.name)) rule.name = String(o.name);

  return { rule, id, fallback };
}

/**
 * 图文内容适配
 * @param {object} base { title, desc, topics, images:[{name,sizeMB,path}], imageCount }
 * @param {string|object} platform 平台 id 或平台对象（带 publish.imageText 时优先用图文规则）
 * @param {object} [overrides]
 * @returns 与 adapt 相同结构，额外多一个 images 字段
 */
function adaptImageText(base, platform, overrides) {
  const src = base && typeof base === 'object' ? base : {};
  const { rule, id, fallback } = resolveImageRule(platform, overrides);

  const warnings = [];
  const warn = (message) => warnings.push({ level: 'warn', message });
  const error = (message) => warnings.push({ level: 'error', message });

  if (fallback) warn(IMAGE_FALLBACK_WARN);

  /* ---------- 图片：先数张数，再逐个看体积 ---------- */
  const files = Array.isArray(src.images) ? src.images.filter((x) => x && typeof x === 'object') : [];
  const declaredCount = toNum(src.imageCount !== undefined ? src.imageCount : src.images && src.images.length);
  const count = declaredCount === null ? files.length : Math.max(0, declaredCount);

  const oversized = [];
  files.forEach((f, i) => {
    const mb = toNum(f.sizeMB);
    if (mb === null || !(rule.imageMaxMB > 0)) return;
    if (mb > rule.imageMaxMB) oversized.push((f.name || '第 ' + (i + 1) + ' 张') + ' ' + mb + 'MB');
  });

  if (count <= 0) {
    error('图文发布至少需要 1 张图片');
  } else if (rule.imageMin > 0 && count < rule.imageMin) {
    error(`图文发布至少需要 ${rule.imageMin} 张图片（当前 ${count} 张）`);
  } else if (rule.imageMax > 0 && count > rule.imageMax) {
    error(`图片 ${count} 张，超过平台上限 ${rule.imageMax} 张`);
  }
  if (oversized.length) {
    error(`单张图片超过平台上限 ${rule.imageMaxMB} MB：${oversized.join('、')}`);
  }

  /* ---------- 标题 ---------- */
  const titleRaw = String(src.title == null ? '' : src.title).trim();
  // 微博这类 titleMax=0 的平台不保留标题字段，但原文要留给正文合并
  const titleClip = rule.titleMax > 0 ? clip(titleRaw, rule.titleMax) : { text: '', truncated: false };
  const title = titleClip.text;
  const titleTruncated = titleClip.truncated;

  /* ---------- 话题 ---------- */
  const allTopics = normalizeTopics(src.topics);
  let topics = allTopics;
  if (rule.topicMax > 0 && allTopics.length > rule.topicMax) {
    topics = allTopics.slice(0, rule.topicMax);
    warn(`话题共 ${allTopics.length} 个，超过平台上限 ${rule.topicMax} 个，已保留前 ${rule.topicMax} 个`);
  }

  /* ---------- 正文：合并标题与话题后统一截断（放不下先丢话题） ---------- */
  const body = String(src.desc == null ? '' : src.desc).trim();
  const mergeTitle = rule.titleAsText ? (title || titleRaw) : '';
  const head = mergeTitle ? (body ? `${mergeTitle}\n${body}` : mergeTitle) : body;

  /* 与 adapt() 同一处修正：正文里已写过的话题不再重复追加 */
  const headFlat = String(head).replace(/[#＃\s]+/gu, '');
  const compose = (list) => {
    const fresh = list.filter((t) => headFlat.indexOf(String(t).replace(/[#＃\s]+/gu, '')) < 0);
    const tag = renderTopics(fresh, rule.topicStyle);
    return [head, tag].filter(Boolean).join('\n\n');
  };

  let desc = '';
  let descTruncated = false;

  if (rule.descMax <= 0) {
    desc = '';
    if (head || topics.length) descTruncated = true;
  } else if (cpLen(compose(topics)) <= rule.descMax) {
    desc = compose(topics);
  } else {
    let keep = topics.length - 1;
    while (keep > 0 && cpLen(compose(topics.slice(0, keep))) > rule.descMax) keep--;

    if (keep > 0 && cpLen(compose(topics.slice(0, keep))) <= rule.descMax) {
      const dropped = topics.length - keep;
      desc = compose(topics.slice(0, keep));
      topics = topics.slice(0, keep);
      descTruncated = true;
      warn(`正文超过平台上限 ${rule.descMax} 字，已舍弃 ${dropped} 个话题`);
    } else {
      const dropped = topics.length;
      const bodyClip = clip(head, rule.descMax);
      desc = bodyClip.text;
      topics = [];
      descTruncated = true;
      warn(`正文超过平台上限 ${rule.descMax} 字，已截断${dropped ? `，并舍弃 ${dropped} 个话题` : ''}`);
    }
  }

  /* ---------- 标题校验（无独立标题框的平台不校验） ---------- */
  if (!rule.titleAsText && rule.titleMax > 0) {
    if (!title) error('标题不能为空');
    else if (rule.titleMin > 0 && cpLen(title) < rule.titleMin) {
      warn(`标题建议不少于 ${rule.titleMin} 字，当前 ${cpLen(title)} 字`);
    }
  }

  /* ---------- 图片比例提示（不拦截：平台会自己裁切） ---------- */
  const curRatio =
    (src.images && !Array.isArray(src.images) && src.images.ratio) ||
    (Array.isArray(src.images) && src.images[0] && src.images[0].ratio) ||
    src.ratio || '';
  if (curRatio && String(curRatio) !== rule.ratio) {
    warn(`该平台图文建议 ${rule.ratio}，当前 ${curRatio}，可能被裁切`);
  }

  const hint = COVER_HINT[rule.ratio];
  const coverNote = hint
    ? `建议 ${rule.ratio} ${hint.shape}，${hint.size}`
    : `建议 ${rule.ratio} 比例图片`;

  return {
    platform: id,
    platformName: rule.name,
    title,
    desc,
    topics: topics.slice(),
    cover: { ratio: rule.ratio, note: coverNote },
    titleTruncated,
    descTruncated,
    warnings,
    blocked: warnings.some((w) => w.level === 'error'),
    charCount: { title: cpLen(title), desc: cpLen(desc) },
    // 图片概览：前端可直接渲染「12/18 张」「单张 ≤32MB」「3:4」
    images: {
      count,
      maxCount: rule.imageMax,
      maxMB: rule.imageMaxMB,
      ratio: rule.ratio,
      over: (rule.imageMax > 0 && count > rule.imageMax) || oversized.length > 0,
    },
    limits: {
      titleMax: rule.titleMax,
      descMax: rule.descMax,
      topicMax: rule.topicMax,
      imageMax: rule.imageMax,
      imageMaxMB: rule.imageMaxMB,
    },
  };
}

/* ================= 文章（长文，可配图）适配 ================= */

const ARTICLE_GENERIC = {
  name: '',
  titleMax: 30,
  titleMin: 5,
  descMax: 20000,
  descMin: 100,
  topicStyle: 'hash',
  topicMax: 3,
  titleAsText: false,
  imageMax: 20,
  imageMaxMB: 10,
};

/** 从平台对象（优先）或平台 id 解析文章规则 */
function resolveArticleRule(platform) {
  const isObj = platform && typeof platform === 'object';
  const id = isObj ? platform.id : String(platform || '');
  const cfg = isObj && platform.publish && platform.publish.article ? platform.publish.article : null;
  if (cfg) {
    return {
      id,
      rule: {
        name: (isObj && platform.name) || id,
        titleMax: numOr(cfg.titleMax, ARTICLE_GENERIC.titleMax),
        titleMin: numOr(cfg.titleMin, ARTICLE_GENERIC.titleMin),
        descMax: numOr(cfg.descMax, ARTICLE_GENERIC.descMax),
        descMin: numOr(cfg.descMin, ARTICLE_GENERIC.descMin),
        topicStyle: cfg.topicStyle || 'hash',
        topicMax: numOr(cfg.topicMax, ARTICLE_GENERIC.topicMax),
        titleAsText: !!cfg.titleAsText,
        imageMax: numOr(cfg.imageMax, ARTICLE_GENERIC.imageMax),
        imageMaxMB: numOr(cfg.imageMaxMB, ARTICLE_GENERIC.imageMaxMB),
      },
      supported: true,
    };
  }
  return {
    id,
    rule: Object.assign({}, ARTICLE_GENERIC, { name: (isObj && platform.name) || id }),
    supported: false,
  };
}

/**
 * 文章适配：标题、正文（+ 末尾话题）及按选择顺序附加的正文配图。
 * 与 adapt / adaptImageText 返回同构，方便前端统一渲染
 */
function adaptArticle(base, platform, overrides) {
  const src = base && typeof base === 'object' ? base : {};
  const { rule, id, supported } = resolveArticleRule(platform);
  // overrides 只认数值型规则（与 adapt 保持一致），文字覆盖由调用方先合并进 base
  const o = overrides && typeof overrides === 'object' ? overrides : {};
  const numOrOv = (field, ...keys) => {
    for (const k of keys) {
      if (isFilled(o[k])) {
        const n = toNum(o[k]);
        if (n !== null) rule[field] = n;
      }
    }
  };
  numOrOv('titleMax', 'titleMax', 'title');
  numOrOv('descMax', 'descMax', 'desc');
  numOrOv('descMin', 'descMin');
  numOrOv('topicMax', 'topicMax', 'topics');

  const warnings = [];
  const warn = (message) => warnings.push({ level: 'warn', message });
  const error = (message) => warnings.push({ level: 'error', message });

  if (!supported) error('该平台不支持纯文章发布，请改用视频或图文');

  const titleRaw = String(src.title == null ? '' : src.title).trim();
  const titleClip = rule.titleMax > 0 ? clip(titleRaw, rule.titleMax) : { text: '', truncated: false };
  const title = titleClip.text;

  const bodyRaw = String(src.desc == null ? '' : src.desc).replace(/\r\n?/g, '\n').replace(/^(?:[^\S\n]*\n)+/, '').trimEnd();
  const allTopics = normalizeTopics(src.topics);
  const topics = rule.topicMax > 0 ? allTopics.slice(0, rule.topicMax) : [];
  const topicLine = topics.length ? '\n\n' + renderTopics(topics, rule.topicStyle) : '';
  const bodyClip = clip(bodyRaw + topicLine, rule.descMax);
  const images = Array.isArray(src.images) ? src.images : [];
  const oversized = images.filter(image => Number(image && image.sizeMB) > rule.imageMaxMB);

  /* 校验 */
  if (!titleRaw) error('文章标题不能为空');
  else if (rule.titleMin > 0 && cpLen(titleRaw) < rule.titleMin) error(`标题至少 ${rule.titleMin} 字（当前 ${cpLen(titleRaw)} 字）`);
  if (titleClip.truncated) warn(`标题超过 ${rule.titleMax} 字，已截断`);

  if (!bodyRaw) error('文章正文不能为空');
  else if (rule.descMin > 0 && cpLen(bodyRaw) < rule.descMin) error(`正文至少 ${rule.descMin} 字（当前 ${cpLen(bodyRaw)} 字）`);
  if (bodyClip.truncated) warn(`正文超过 ${rule.descMax} 字，已截断`);
  if (allTopics.length > topics.length) warn(`话题 ${allTopics.length} 个，超过上限 ${rule.topicMax} 个，多余的已丢弃`);
  if (images.length > rule.imageMax) error(`文章配图最多 ${rule.imageMax} 张，当前 ${images.length} 张`);
  if (oversized.length) error(`文章配图单张不能超过 ${rule.imageMaxMB} MB，请先压缩图片`);

  return {
    platform: id,
    platformName: rule.name,
    supported,
    contentType: 'article',
    title,
    desc: bodyClip.text,
    topics,
    cover: null,
    images: { count: images.length, maxCount: rule.imageMax, maxMB: rule.imageMaxMB,
      over: images.length > rule.imageMax || oversized.length > 0 },
    titleTruncated: titleClip.truncated,
    descTruncated: bodyClip.truncated,
    warnings,
    blocked: warnings.some((w) => w.level === 'error'),
    charCount: { title: cpLen(title), desc: cpLen(bodyClip.text) },
    limits: { titleMax: rule.titleMax, titleMin: rule.titleMin, descMax: rule.descMax, descMin: rule.descMin,
      imageMax: rule.imageMax, imageMaxMB: rule.imageMaxMB },
  };
}

module.exports = { PLATFORM_RULES, adapt, adaptAll, adaptImageText, adaptArticle };
