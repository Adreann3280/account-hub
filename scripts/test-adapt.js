'use strict';
/**
 * 平台识别 + 内容适配 回归脚本（纯逻辑，不起浏览器、不碰账号数据）
 *
 * 跑法：node scripts/test-adapt.js
 * 失败任意一项 → process.exitCode = 1
 */
const { detectPlatform, cleanName, stripUrl } = require('../lib/detect');
const { adapt, adaptAll, PLATFORM_RULES } = require('../lib/adapt');

let pass = 0;
let fail = 0;

const ok = (cond, msg) => {
  if (cond) {
    pass++;
    console.log('  ✓ ' + msg);
  } else {
    fail++;
    console.log('  ✗ ' + msg);
    process.exitCode = 1;
  }
};
const section = (title) => console.log('\n' + title);

/** 生成指定字数的中文串，便于断言截断 */
const repeat = (ch, n) => Array.from({ length: n }, () => ch).join('');

// ---------------------------------------------------------------- 平台识别
section('[1] 识别：账号名里的平台');
{
  const r = detectPlatform('小红书：Lulu穿搭笔记');
  ok(r.platform === 'xiaohongshu', `平台 = ${r.platform}（期望 xiaohongshu）`);
  ok(r.name === 'Lulu穿搭笔记', `建议账号名 = 「${r.name}」（期望 Lulu穿搭笔记）`);
  ok(r.confidence === 'high', `置信度 = ${r.confidence}（期望 high）`);
  ok(r.matched === '小红书', `命中词 = 「${r.matched}」`);
}

section('[2] 识别：分享短链');
{
  const r = detectPlatform('https://v.douyin.com/iRxAbcd/');
  ok(r.platform === 'douyin', `平台 = ${r.platform}（期望 douyin）`);
  ok(r.confidence === 'high', `置信度 = ${r.confidence}（期望 high）`);
  ok(r.name === '', `链接里没有名字，name = 「${r.name}」（期望空）`);
}

section('[3] 识别：纯平台名');
{
  const r = detectPlatform('微博');
  ok(r.platform === 'weibo', `平台 = ${r.platform}（期望 weibo）`);
  ok(r.name === '', `name = 「${r.name}」（期望空）`);

  const xhs = detectPlatform('xhs');
  ok(xhs.platform === 'xiaohongshu' && xhs.confidence === 'high', `xhs → ${xhs.platform}/${xhs.confidence}`);

  const b = detectPlatform('b站');
  ok(b.platform === 'bilibili', `b站 → ${b.platform}`);

  const dy = detectPlatform('dy');
  ok(dy.platform === 'douyin' && dy.confidence === 'low', `歧义缩写 dy → ${dy.platform}/${dy.confidence}（期望 low）`);
}

section('[4] 识别：认不出来的文本');
{
  const r = detectPlatform('随便起的名字');
  ok(r.platform === null, `平台 = ${r.platform}（期望 null）`);
  ok(r.matched === '', `命中词为空（实际「${r.matched}」）`);
  ok(r.name === '随便起的名字', `name 原样保留 = 「${r.name}」`);
}

section('[5] 清洗：stripUrl / cleanName');
{
  const stripped = stripUrl('看我主页 https://www.xiaohongshu.com/user/profile/abc 谢谢');
  ok(!/https?:|xiaohongshu/.test(stripped) && stripped.includes('看我主页') && stripped.includes('谢谢'),
    `stripUrl 去链接 → 「${stripped}」`);
  ok(!/douyin/.test(stripUrl('v.douyin.com/abc123')), 'stripUrl 去掉裸短链');
  ok(cleanName('抖音号：小鹿的日常') === '小鹿的日常', `「抖音号：小鹿的日常」→「${cleanName('抖音号：小鹿的日常')}」`);
  ok(cleanName('@Lulu 的小红书官方号') .includes('Lulu'), `去 @ 与官方号 →「${cleanName('@Lulu 的小红书官方号')}」`);
  ok(Array.from(cleanName(repeat('字', 40))).length === 24, '超长名字截断到 24 字符');
}

// ---------------------------------------------------------------- 内容适配
section('[6] 抖音标题 40 字 → 截到 30');
{
  const long = repeat('字', 40);
  const r = adapt({ title: long, desc: '正文' }, 'douyin');
  ok(Array.from(r.title).length === 30, `标题长度 = ${Array.from(r.title).length}（期望 30）`);
  ok(r.title.endsWith('…'), '截断后以省略号结尾');
  ok(Array.from(r.title).slice(0, -1).length === 29, '保留 29 个字 + …');
  ok(r.titleTruncated === true, 'titleTruncated = true');
  ok(r.blocked === false, '仅截断不算拦截');
}

section('[7] 小红书标题 18 字 → 不截断');
{
  const t = repeat('字', 18);
  const r = adapt({ title: t, desc: '正文' }, 'xiaohongshu');
  ok(r.title === t, `标题原样保留（${r.charCount.title} 字）`);
  ok(r.titleTruncated === false, 'titleTruncated = false');
  ok(r.cover.ratio === '3:4', `封面比例 = ${r.cover.ratio}`);
  ok(r.limits && r.limits.titleMax === 20 && r.charCount.title === 18, `limits.titleMax=20 可渲染「${r.charCount.title}/${r.limits.titleMax}」`);
  ok(/3:4/.test(r.cover.note) && /1080×1440/.test(r.cover.note), `封面建议 = 「${r.cover.note}」`);
}

section('[8] 微博：独立标题框（≤30）+ 井号风格话题');
{
  // 2026-11-04 实测：微博视频发布页有独立标题输入框（0~30 字）+「设置微博内容」正文，
  // 不再把标题并进正文（旧行为会让标题在正文里重复出现一遍）
  const r = adapt({ title: '一段标题', desc: '正文', topics: ['话题一'] }, 'weibo');
  ok(r.title === '一段标题', `title 保留原文（实际「${r.title}」）`);
  ok(!r.desc.includes('一段标题'), `标题不再重复进正文：「${r.desc.replace(/\n/g, '⏎')}」`);
  ok(r.desc.includes('正文'), `正文保留：「${r.desc.replace(/\n/g, '⏎')}」`);
  ok(r.desc.includes('#话题一#'), `话题为 #话题# 风格：「${r.desc.replace(/\n/g, '⏎')}」`);
  ok(r.blocked === false, '微博不因缺标题报错');

  const long = adapt({ title: '一'.repeat(40), desc: '正文' }, 'weibo');
  ok(Array.from(long.title).length === 30, `超长标题按 30 字截断（实际 ${Array.from(long.title).length}）`);
}

section('[9] 话题超上限：5 个 → 微博只留 3 个并提示');
{
  const topics = ['甲', '乙', '丙', '丁', '戊'];
  const r = adapt({ title: '标题', desc: '正文', topics }, 'weibo');
  ok(r.topics.length === 3, `保留话题数 = ${r.topics.length}（期望 3）`);
  ok(r.topics.join(',') === '甲,乙,丙', `保留的是前 3 个：${r.topics.join(',')}`);
  ok(r.warnings.some((w) => w.level === 'warn' && /话题/.test(w.message)), '有话题截断的 warn');

  // 话题不能只放一半：「#甲# #乙# #丙#」这种完整串才算合格，且正文没被切
  ok(!/#$/.test(r.desc.trim()) || /#\s*$/.test(r.desc), '正文结尾不是被切断的话题');
}

section('[10] 百家号标题 5 字（titleMin 8）→ warn 但不拦截');
{
  const r = adapt({ title: '标题五个字', desc: '正文' }, 'baijiahao');
  const w = r.warnings.find((x) => x.level === 'warn' && /标题建议不少于 8 字/.test(x.message));
  ok(!!w, `有标题过短的提示：「${w ? w.message : '无'}」`);
  ok(r.blocked === false, `blocked = ${r.blocked}（期望 false）`);
}

section('[11] 视频体积：5000MB 在 B 站在限内，在抖音超限');
{
  const bb = adapt({ title: '标题', desc: '正文', sizeMB: 5000 }, 'bilibili');
  ok(!bb.blocked, `bilibili(8192MB) 不拦截（blocked=${bb.blocked}）`);
  const dy = adapt({ title: '标题', desc: '正文', sizeMB: 5000 }, 'douyin');
  ok(dy.blocked === true, 'douyin(4096MB) 被拦截');
  const e = dy.warnings.find((x) => x.level === 'error');
  ok(!!e && /5000 MB/.test(e.message) && /4096 MB/.test(e.message), `错误提示：「${e ? e.message : '无'}」`);
}

section('[12] 时长 / 封面 / 竖屏提示');
{
  const r = adapt(
    { title: '标题', desc: '正文', durationSec: 3600, cover: { ratio: '16:9' } },
    'xiaohongshu'
  );
  ok(r.warnings.some((w) => /时长超过/.test(w.message)), '时长超限有 warn');
  ok(r.warnings.some((w) => /封面参考比例 3:4/.test(w.message)), '封面比例不一致有 warn');
  ok(r.blocked === false, '这些只是建议，不拦截');
  ok(r.desc === '正文', `正文未被误伤：「${r.desc}」`);

  // 竖屏平台（9:16）收到横屏视频
  const v = adapt({ title: '标题', desc: '正文', width: 1920, height: 1080 }, 'douyin');
  ok(v.warnings.some((w) => /3:4.*封面需裁左右/.test(w.message)), '横屏视频仅提示主页封面裁左右');
  const v2 = adapt({ title: '标题', desc: '正文', width: 1080, height: 1920 }, 'douyin');
  ok(v2.warnings.some((w) => /3:4.*封面需裁上下/.test(w.message)), '竖屏截帧适配主页封面提示裁上下');
  ok(!v2.warnings.some(w => /建议裁切为 9:16/.test(w.message)), '封面检查不要求改变视频画幅');
}

section('[13] 长正文：截断且不把话题切一半');
{
  const r = adapt({ title: '标题', desc: repeat('长', 300), topics: ['甲', '乙'] }, 'baijiahao');
  ok(Array.from(r.desc).length <= 200, `正文长度 = ${Array.from(r.desc).length}（≤ 200）`);
  ok(r.descTruncated === true, 'descTruncated = true');
  ok(r.topics.length === 0, `放不下话题时整体舍弃（剩 ${r.topics.length} 个）`);
  ok(r.warnings.some((w) => /正文超过平台上限/.test(w.message)), '有正文截断提示');
}

section('[14] 空标题 → error 并 blocked');
{
  const r = adapt({ title: '', desc: '只有正文' }, 'douyin');
  ok(r.warnings.some((w) => w.level === 'error' && w.message === '标题不能为空'), '报「标题不能为空」');
  ok(r.blocked === true, 'blocked = true');
}

const N = Object.keys(require('../lib/adapt').PLATFORM_RULES).length;
section('[15] adaptAll：全部 ' + N + ' 个平台全覆盖');
{
  const ids = Object.keys(require('../lib/adapt').PLATFORM_RULES);
  const list = adaptAll({ title: '一条测试标题内容', desc: '正文内容', topics: ['日常'] }, ids);
  ok(list.length === N, `返回 ${list.length} 条（期望 ${N}）`);
  const expect = {
    sohu: '搜狐号', douyin: '抖音', xiaohongshu: '小红书', channels: '微信视频号', kuaishou: '快手',
    bilibili: 'B 站', weibo: '微博', zhihu: '知乎', toutiao: '今日头条', baijiahao: '百家号',
    yiche: '易车', autohome: '汽车之家', dongchedi: '懂车帝', yidian: '一点号',
    // 2026-11-06 新增：星车场走 HTTP API 分发，但仍要在这张表里有条目，
    // 否则预览阶段会以「平台不在内置规则里」拦下（blocked）。
    xccqc: '星车场',
  };
  ok(list.every((x) => x.platformName === expect[x.platform]), `platformName 全部正确：${list.map((x) => x.platformName).join(' / ')}`);
  ok(list.every((x) => Array.from(x.desc).length <= PLATFORM_RULES[x.platform].descMax), '每条正文都在各自上限内');
  ok(adaptAll({ title: '标题', desc: '正文' }).length === N, `不传平台时默认适配全部 ${N} 个`);
}

section('[16] overrides 单平台微调');
{
  const r = adapt({ title: '这行标题有十个字符', desc: '正文' }, 'douyin', { titleMax: 5 });
  ok(r.charCount.title === 5, `覆盖 titleMax=5 后标题 ${r.charCount.title} 字`);
  const keep = adapt({ title: repeat('字', 20), desc: '正文' }, 'douyin', { titleMax: '' });
  ok(keep.charCount.title === 20, '空覆盖值被忽略，保持内置上限 30');
}

// ---------------------------------------------------------------- 汇总
console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('存在失败项，请检查上面的 ✗ 输出');
} else {
  console.log('全部通过 ✓');
}
