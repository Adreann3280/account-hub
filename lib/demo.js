'use strict';
/**
 * 示例数据生成器
 * 只为让首版界面可验证（无真实账号也能看到完整交互与图表）。
 * 所有示例数据在界面上都带「示例」标记，且可一键清空，不会与真实采集数据混淆。
 */
const crypto = require('crypto');
const store = require('./store');
const { buildFingerprint } = require('./fingerprint');
const { PLATFORMS } = require('./platforms');

function rngFor(seedStr) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PRESETS = [
  {
    platform: 'douyin',
    nickname: '小鹿的日常',
    group: '餐饮探店号',
    note: '主号，日更 1 条，晚 18:00-20:00 发布',
    titles: ['城中村 8 元一碗的猪脚饭', '这家店老板脾气差但排队 40 分钟', '凌晨两点的烧烤摊', '一个人吃掉 6 斤小龙虾', '开店 20 年的老面馆', '9.9 元的自助早餐值不值', '被本地人私藏的苍蝇馆子', '这家店的辣椒油有点东西'],
  },
  {
    platform: 'xiaohongshu',
    nickname: 'Lulu 穿搭笔记',
    group: '服饰种草号',
    note: '图文为主，每周 3-4 篇',
    titles: ['160 小个子秋冬通勤穿搭', '这件大衣我穿了三年还没过时', '一百块搞定的约会穿搭', '梨形身材显瘦裤装合集', '学生党平价外套清单', '通勤包实测：这个容量真能装', '冷白皮显气色口红三支'],
  },
  {
    platform: 'channels',
    nickname: '知味实验室',
    group: '食品品牌号',
    note: '品牌自播切片，需扫码登录',
    titles: ['配料表只有三样的酸奶', '常温保存的鲜炖银耳', '减盐酱油到底差在哪', '办公室囤货零食测评', '一杯冲好的燕麦拿铁'],
  },
  {
    platform: 'kuaishou',
    nickname: '老王赶海日记',
    group: '户外生活号',
    note: '老铁向内容，评论区互动高',
    titles: ['退潮后滩涂上捡到一桶花蛤', '这块礁石下面藏着螃蟹窝', '赶海遇到搁浅的小海豚', '凌晨四点出海收网', '今天赶海收获卖了 380 块'],
  },
  {
    platform: 'bilibili',
    nickname: '一只阿岚',
    group: '数码测评号',
    note: '中长视频，周更，稿件数据可直读接口',
    titles: ['两千块的二手相机还能拍吗', '把十年前的笔记本装上新系统', '自建 NAS 的成本到底多少', '这期我们聊聊色彩科学', '拆解一台 1998 年的随身听'],
  },
];

function seedAccount(preset, { withData = true } = {}) {
  const platform = PLATFORMS.find((p) => p.id === preset.platform);
  const seed = crypto.randomBytes(6).toString('hex');
  const acc = store.createAccount({
    platform: preset.platform,
    nickname: preset.nickname,
    group: preset.group,
    note: preset.note,
    proxy: null,
    fingerprint: buildFingerprint(seed),
  });

  if (!withData) return acc;

  const rng = rngFor(seed + preset.platform);
  const n = 8 + Math.floor(rng() * 6);
  const now = Date.now();
  const base = preset.platform === 'bilibili' ? 8000 : preset.platform === 'channels' ? 4000 : 12000;

  const contents = [];
  for (let i = 0; i < n; i++) {
    const daysAgo = Math.floor(rng() * 60) + 1;
    const views = Math.round(base * (0.2 + rng() * 2.6));
    const likeRate = 0.02 + rng() * 0.07;
    contents.push({
      extId: 'demo_' + preset.platform + '_' + i,
      title: preset.titles[i % preset.titles.length] + (i >= preset.titles.length ? '（二）' : ''),
      url: '',
      publishedAt: new Date(now - daysAgo * 86400000).toISOString(),
      stats: {
        views,
        likes: Math.round(views * likeRate),
        comments: Math.round(views * likeRate * (0.08 + rng() * 0.15)),
        shares: Math.round(views * likeRate * (0.05 + rng() * 0.2)),
        favs: Math.round(views * likeRate * (0.2 + rng() * 0.5)),
      },
    });
  }
  store.upsertContents(acc.id, preset.platform, contents, 'demo');

  // 30 天日粒度趋势
  const points = [];
  let fansBase = 200 + Math.floor(rng() * 400);
  for (let d = 29; d >= 0; d--) {
    const date = new Date(now - d * 86400000).toISOString().slice(0, 10);
    const wave = 0.75 + Math.sin((29 - d) / 4.2) * 0.28 + rng() * 0.2;
    const views = Math.round((base * 1.6) * wave);
    points.push({
      date,
      views,
      likes: Math.round(views * 0.05),
      comments: Math.round(views * 0.006),
      shares: Math.round(views * 0.004),
      fans: Math.max(0, Math.round(fansBase * wave * 0.02 + rng() * 20)),
    });
    fansBase += points[points.length - 1].fans;
  }
  store.replaceMetrics(acc.id, points);

  store.updateAccount(acc.id, {
    dataSource: 'demo',
    loginState: 'unknown',
    lastCollectAt: new Date(now - 3600000).toISOString(),
    lastCollectResult: { ok: true, adapter: 'demo', count: contents.length },
  });
  store.addLog(acc.id, 'seed', `生成示例数据：${contents.length} 条作品 / 30 天趋势`, 'info');
  return acc;
}

function seedAll({ force = false } = {}) {
  const existing = store.listAccounts();
  if (existing.length && !force) return { skipped: true, accounts: existing.length };
  const created = PRESETS.map((p) => seedAccount(p));
  return { skipped: false, accounts: created.length };
}

function resetAll() {
  for (const a of store.listAccounts()) {
    store.deleteAccount(a.id);
    try {
      store.removeProfileDir(a.id);
    } catch (e) {}
  }
  return true;
}

/**
 * 只清理"示例账号"：dataSource === 'demo' 且从未真实采集过的账号，
 * 以及其余账号下 source === 'demo' 的示例作品。真实账号与真实数据一律保留。
 */
function purgeDemoAccounts() {
  const accounts = store.listAccounts();
  const isDemo = (a) => a.dataSource === 'demo';
  const targets = accounts.filter(isDemo);
  for (const a of targets) {
    store.deleteAccount(a.id);
    try {
      store.removeProfileDir(a.id);
    } catch (e) {}
  }
  // 保留下来的账号里，把示例作品也清掉
  let removedContents = 0;
  for (const a of accounts.filter((x) => !isDemo(x))) {
    removedContents += store.deleteContentsBySource(a.id, 'demo');
  }
  return { removedAccounts: targets.length, removedContents, kept: accounts.length - targets.length };
}

module.exports = { seedAll, seedAccount, resetAll, purgeDemoAccounts, PRESETS };
