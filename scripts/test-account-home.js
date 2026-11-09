'use strict';
/**
 * 账号主页链接规则回归测试（纯 Node，不联网、不读真实账号）
 *
 * 覆盖 lib/account-home.js 这个「唯一口径」：
 *   - 已验证平台的模板推导（微博 / B 站 / 百家号 / 汽车之家 / 懂车帝 …）
 *   - 标识防误拼：抖音数字 uid 不能拼成 /user/{uid}，小红书 redId 不能当 24 位 user_id
 *   - 手工 homePage 优先、非法手工值被丢弃并回落到规则
 *   - reason 语义：ok / no_home_page / platform_unsupported / id_unconfirmed / work_fallback
 *   - 视频号「作品代替主页」：挑播放最高（并列取最新）、跳过没链接的作品、公众号不参与
 *   - buildHomeLinks 行数、字段完整性、中文 note、contentLookup 懒加载
 *
 * 跑法：node scripts/test-account-home.js
 */
const assert = require('node:assert/strict');
const home = require('../lib/account-home');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

/* ---------- 规则表 ---------- */

section('规则表');
ok(home.homeRuleFor('douyin') !== null, '抖音有规则');
ok(home.homeRuleFor('sohu') === null, '搜狐没有规则');
ok(home.homeRuleFor('nope') === null, '未知平台没有规则');
ok(JSON.stringify(home.RULES.douyin.keys) === JSON.stringify(['platformProfile.homeId']), '抖音只认 homeId，不认 platformProfile.id');
ok(home.RULES.bilibili.url === 'https://space.bilibili.com/{id}', 'B 站模板正确');

// 写入侧 lib/platforms.js 的 homePattern 是刻意的重复声明（profile.js 不 require 本模块），
// 这里做一次漂移检查：凡是声明了 homePattern 的平台，必须与 RULES.pattern 逐字一致。
const { PLATFORMS } = require('../lib/platforms');
const hinted = PLATFORMS.filter((p) => p.profile && p.profile.homePattern);
ok(hinted.length >= 5, '写入侧至少声明了 5 个平台的 homePattern（抖音/小红书/知乎/快手/头条）');
for (const platform of hinted) {
  const rule = home.RULES[platform.id];
  ok(Boolean(rule), platform.id + '：写入侧有 homePattern 时本模块必须有对应规则');
  if (rule) ok(rule.pattern.source === platform.profile.homePattern.source, platform.id + '：homePattern 与 RULES.pattern 逐字一致');
}

// 更严的一条：只要写入侧声明了 homeKeys（= 会往 platformProfile.homeId 写值），
// 就必须同时声明 homePattern。否则 findFirstKey 只做「非空 / 长度 / 数字阈值」的粗筛，
// 会把接口里蹭到的同名字段写进 homeId —— 而导出侧 keys 里 homeId 优先级高于 platformProfile.id，
// 脏值会顶掉原本正确的 ID，轻则退化成"无链接"，重则拼出指向别人的主页，且漂移检查看不见。
const declared = PLATFORMS.filter((p) => p.profile && Array.isArray(p.profile.homeKeys) && p.profile.homeKeys.length);
ok(declared.length >= 5, '写入侧至少 5 个平台声明了 homeKeys');
for (const platform of declared) {
  const rule = home.RULES[platform.id];
  ok(Boolean(rule), platform.id + '：有 homeKeys 就必须有对应 RULES');
  ok(Boolean(platform.profile.homePattern), platform.id + '：有 homeKeys 必须同时声明 homePattern（否则写库没有形态过滤）');
  if (rule && platform.profile.homePattern) {
    ok(rule.pattern.source === platform.profile.homePattern.source, platform.id + '：homeKeys 平台两侧 pattern 一致');
  }
}

// 反向：规则只认 platformProfile.homeId 的平台，写入侧必须真能产出 homeId，
// 否则这条规则永远是 id_unconfirmed（形同虚设）。
const needsHomeId = Object.entries(home.RULES)
  .filter(([, rule]) => rule.keys.length && rule.keys.every((k) => k === 'platformProfile.homeId'))
  .map(([id]) => id);
ok(needsHomeId.length >= 5, '至少 5 个平台只认 homeId');
for (const id of needsHomeId) {
  const platform = PLATFORMS.find((p) => p.id === id);
  ok(Boolean(platform && platform.profile && Array.isArray(platform.profile.homeKeys) && platform.profile.homeKeys.length),
    id + '：规则只认 homeId，写入侧必须声明 homeKeys');
}

/* ---------- 正常推导 ---------- */

section('正常推导');
const weibo = home.resolveHomeLink('weibo', { platformProfile: { id: '1234567890' } });
ok(weibo.url === 'https://weibo.com/u/1234567890' && weibo.source === 'derived' && weibo.reason === 'ok', '微博：数字 UID 拼出 /u/{id}');
const weiboPrefer = home.resolveHomeLink('weibo', { platformProfile: { homeId: '7654321', id: '1111111' } });
ok(weiboPrefer.url === 'https://weibo.com/u/7654321', '微博：homeId 优先于 platformProfile.id');
ok(home.resolveHomeLink('bilibili', { platformProfile: { id: '354612345' } }).url === 'https://space.bilibili.com/354612345', 'B 站：mid 拼出 space 链接');
const bilibiliLongMid = home.resolveHomeLink('bilibili', { platformProfile: { id: '3546393664817572' } }, {
  contents: [{ url: 'https://www.bilibili.com/video/BV1CYtc62Ehf' }],
});
ok(bilibiliLongMid.url === 'https://space.bilibili.com/3546393664817572' && bilibiliLongMid.source === 'derived', 'B 站：16 位 mid 生成主页并优先于作品代替');
ok(home.resolveHomeLink('baijiahao', { platformProfile: { id: '1734000000000' } }).url === 'https://baijiahao.baidu.com/u?app_id=1734000000000', '百家号：app_id 拼接');
ok(home.resolveHomeLink('autohome', { platformProfile: { id: '12345678' } }).url === 'https://i.autohome.com.cn/12345678', '汽车之家：用户 ID 拼接');
ok(home.resolveHomeLink('dongchedi', { platformProfile: { id: '98765432101' } }).url === 'https://www.dongchedi.com/user/98765432101', '懂车帝：用户 ID 拼接');
ok(home.resolveHomeLink('kuaishou', { platformProfile: { homeId: '3xabcdefg9' } }).url === 'https://www.kuaishou.com/profile/3xabcdefg9', '快手：eid 拼接');
ok(home.resolveHomeLink('toutiao', { platformProfile: { homeId: 'MS4wLjABAAAA_token=' } }).url === 'https://www.toutiao.com/c/user/token/MS4wLjABAAAA_token=/', '头条：user token 拼接且 = 不被编码');
ok(home.resolveHomeLink('toutiao', { platformProfile: { homeId: 'MS4wLx-Yz==' } }).url === 'https://www.toutiao.com/c/user/token/MS4wLx-Yz==/', '头条：token 里的 - 与 = 原样保留');
const toutiaoMedia = home.resolveHomeLink('toutiao', { platformProfile: { homeId: '1734000000000123' } });
ok(toutiaoMedia.url === '' && toutiaoMedia.reason === 'id_unconfirmed', '头条：纯数字 media_id 不被拼成 /c/user/token 死链');

/* ---------- 标识防误拼 ---------- */

section('标识防误拼');
const douyinUid = home.resolveHomeLink('douyin', { platformProfile: { id: '1234567890' } });
ok(douyinUid.url === '', '抖音：数字 uid 不拼主页（避免死链）');
ok(douyinUid.reason === 'id_unconfirmed', '抖音：只有 uid 时判为 id_unconfirmed');
ok(douyinUid.platformIdOnPlatform === '', '抖音：id_unconfirmed 不返回平台标识');
const douyinSec = home.resolveHomeLink('douyin', { platformProfile: { id: '1234567890', homeId: 'MS4wLjABAAAAtest_token-123' } });
ok(douyinSec.url === 'https://www.douyin.com/user/MS4wLjABAAAAtest_token-123' && douyinSec.reason === 'ok', '抖音：有合法 sec_uid 时能拼主页');
const xhsRed = home.resolveHomeLink('xiaohongshu', { platformProfile: { id: '1234567890' } });
ok(xhsRed.reason === 'id_unconfirmed' && xhsRed.url === '', '小红书：10 位 redId 不通过 24 位 hex 校验');
ok(home.resolveHomeLink('xiaohongshu', { platformProfile: { homeId: '5f1c2d3e4b5a6c7d8e9f0a1b' } }).url === 'https://www.xiaohongshu.com/user/profile/5f1c2d3e4b5a6c7d8e9f0a1b', '小红书：24 位 hex 可拼主页');
ok(home.resolveHomeLink('zhihu', { platformProfile: { homeId: 'xingchechang-01' } }).url === 'https://www.zhihu.com/people/xingchechang-01', '知乎：url_token 可拼主页');
const zhihuHash = home.resolveHomeLink('zhihu', { platformProfile: { id: '0f3a9b2c8d7e6f5a4b3c2d1e' } });
ok(zhihuHash.reason === 'id_unconfirmed' && zhihuHash.url === '', '知乎：hash id 不被当成 url_token');
ok(zhihuHash.reason === 'id_unconfirmed', '知乎：缺 homeId 时 id_unconfirmed');
ok(home.resolveHomeLink('bilibili', { platformProfile: { id: 'abc' } }).reason === 'id_unconfirmed', 'B 站：非数字 mid 判为 id_unconfirmed');
ok(home.resolveHomeLink('bilibili', { platformProfile: { id: '35463936648175720' } }).reason === 'id_unconfirmed', 'B 站：超过 16 位的 mid 判为 id_unconfirmed');

/* ---------- 手工值优先 / 非法手工值回落 ---------- */

section('手工主页链接');
const manual = home.resolveHomeLink('bilibili', { homePage: 'space.bilibili.com/999', platformProfile: { id: '354612345' } });
ok(manual.url === 'https://space.bilibili.com/999' && manual.source === 'manual' && manual.reason === 'ok', '手工值优先于规则推导，source=manual');
const manualHttp = home.resolveHomeLink('weibo', { homePage: 'http://weibo.com/u/1234567890' });
ok(manualHttp.url === 'https://weibo.com/u/1234567890' && manualHttp.source === 'manual', '手工 http 值被统一成 https');
const badJs = home.resolveHomeLink('bilibili', { homePage: 'javascript:alert(1)', platformProfile: { id: '354612345' } });
ok(badJs.url === 'https://space.bilibili.com/354612345' && badJs.source === 'derived', 'javascript: 伪链接被丢弃并回落到规则');
const badText = home.resolveHomeLink('dongchedi', { homePage: '不是链接', platformProfile: { id: '98765432101' } });
ok(badText.url === 'https://www.dongchedi.com/user/98765432101' && badText.source === 'derived', '非链接文本被丢弃并回落到规则');
const badOnly = home.resolveHomeLink('douyin', { homePage: '不是链接' });
ok(badOnly.reason === 'id_unconfirmed', '非法手工值 + 无规则标识 → id_unconfirmed');

/* ---------- 无公开主页 / 无规则 ---------- */

section('平台能力差异');
const channels = home.resolveHomeLink('channels', { platformProfile: { id: 'abc' } });
ok(channels.reason === 'no_home_page' && channels.url === '', '视频号：没给作品列表时仍是 no_home_page');
ok(home.resolveHomeLink('wechat', {}).reason === 'no_home_page', '公众号：no_home_page');
ok(home.resolveHomeLink('qq', {}).reason === 'no_home_page', '企鹅号：no_home_page');
const sohu = home.resolveHomeLink('sohu', { platformProfile: { id: '123456' } });
ok(sohu.reason === 'platform_unsupported' && sohu.url === '', '搜狐：platform_unsupported');
ok(home.resolveHomeLink('yiche', {}).reason === 'platform_unsupported', '易车：platform_unsupported');
ok(home.resolveHomeLink('yidian', {}).reason === 'platform_unsupported', '一点资讯：platform_unsupported');

/* ---------- 作品代替主页（全平台最后兜底） ---------- */

section('作品代替主页：选条规则');
const works = [
  { extId: 'w1', title: '播放一般\n第二行', shareUrl: 'https://weixin.qq.com/sph/AAA', publishedAt: '2026-10-01T00:00:00.000Z', stats: { views: 100 } },
  { extId: 'w2', title: '最高播放', shareUrl: 'https://weixin.qq.com/sph/BBB', publishedAt: '2026-09-01T00:00:00.000Z', stats: { views: 20861 } },
  { extId: 'w3', title: '没换过分享链接', url: '', publishedAt: '2026-10-20T00:00:00.000Z', stats: { views: 99999 } },
];
const picked = home.pickWorkLink(works);
ok(picked.url === 'https://weixin.qq.com/sph/BBB' && picked.views === 20861, '挑播放量最高的那条，且跳过没链接的作品');
ok(picked.title === '最高播放', '标题保留原文');
ok(home.pickWorkLink(works).publishedAt === '2026-09-01T00:00:00.000Z', '作品发布时间一并带出');

const tie = home.pickWorkLink([
  { extId: 'a', title: '旧', shareUrl: 'https://weixin.qq.com/sph/OLD', publishedAt: '2026-09-01T00:00:00.000Z', stats: { views: 500 } },
  { extId: 'b', title: '新', shareUrl: 'https://weixin.qq.com/sph/NEW', publishedAt: '2026-10-01T00:00:00.000Z', stats: { views: 500 } },
]);
ok(tie.url === 'https://weixin.qq.com/sph/NEW', '播放量并列时取发布时间更新的那条');

const badScheme = home.pickWorkLink([{ extId: 'y', title: '伪链接', shareUrl: 'javascript:alert(1)', stats: {} }]);
ok(badScheme === null, '非 http(s) 链接的作品被忽略');
ok(home.pickWorkLink([]) === null, '空作品列表返回 null');
ok(home.pickWorkLink(undefined) === null, '未给作品列表返回 null');

section('作品代替主页：视频号');
const fallback = home.resolveHomeLink('channels', { id: 'acc_ch' }, { contents: works });
ok(fallback.url === 'https://weixin.qq.com/sph/BBB', '视频号：用作品链接代替主页');
ok(fallback.source === 'work' && fallback.reason === 'work_fallback', '视频号：source=work、reason=work_fallback');
ok(fallback.work && fallback.work.views === 20861, '视频号：返回作品明细（播放量）');
ok(fallback.platformIdOnPlatform === '', '视频号：作品代替时不冒充平台 ID');
ok(fallback.baseReason === 'no_home_page', '视频号：记下"本来为什么没有主页"');

const fallbackNoLink = home.resolveHomeLink('channels', {}, { contents: [{ extId: 'x', title: '只有 ID', url: '' }] });
ok(fallbackNoLink.url === '' && fallbackNoLink.reason === 'no_home_page', '视频号：作品都没有链接时仍是 no_home_page');
ok(fallbackNoLink.workMissing === true, '视频号：查过作品但没得用，标记 workMissing');

const fallbackEmpty = home.resolveHomeLink('channels', {}, { contents: [] });
ok(fallbackEmpty.reason === 'no_home_page' && fallbackEmpty.workMissing === true, '视频号：作品列表为空也标记 workMissing');

const manualWins = home.resolveHomeLink('channels', { homePage: 'https://weixin.qq.com/sph/MANUAL' }, { contents: works });
ok(manualWins.source === 'manual' && manualWins.url === 'https://weixin.qq.com/sph/MANUAL', '视频号：手工主页优先于作品代替');

section('作品代替主页：其它平台同样兜底');
// 抖音：只有数字 uid（不是 sec_uid），平台规则算不出主页 → 用作品顶上
const douyinWorks = [
  { extId: 'd1', title: '抖音作品', url: 'https://www.douyin.com/video/7699412212250692905', publishedAt: '2026-10-05T00:00:00.000Z', stats: { views: 3000 } },
];
const dy = home.resolveHomeLink('douyin', { platformProfile: { id: '2893503067850855' } }, { contents: douyinWorks });
ok(dy.url === 'https://www.douyin.com/video/7699412212250692905' && dy.source === 'work', '抖音：缺 sec_uid 时用作品链接代替');
ok(dy.baseReason === 'id_unconfirmed', '抖音：baseReason 记录 id_unconfirmed');
// 抖音规则只认 platformProfile.homeId，数字 uid 从来不是候选，不会被误当 sec_uid
ok(!dy.rejected, '抖音：数字 uid 不进 rejected（规则不认 platformProfile.id）');

// 头条：纯数字 media_id 拼不出 /c/user/token/ → 用作品顶上
const tt = home.resolveHomeLink('toutiao', { platformProfile: { homeId: '1734000000000123' } }, {
  contents: [{ extId: 't1', title: '头条视频', url: 'https://www.toutiao.com/video/7702036367336816694/', publishedAt: '2026-10-06T00:00:00.000Z', stats: { views: 900 } }],
});
ok(tt.url === 'https://www.toutiao.com/video/7702036367336816694/' && tt.source === 'work', '头条：缺 user token 时用作品链接代替');
ok(tt.baseReason === 'id_unconfirmed', '头条：baseReason 记录 id_unconfirmed');
ok(tt.rejected === '1734000000000123', '头条：纯数字 media_id 被拒时保留诊断值（说明列会点名）');

// 有规则且算得出来时，绝不被作品顶掉
const keepRule = home.resolveHomeLink('weibo', { platformProfile: { id: '1234567890' } }, { contents: works });
ok(keepRule.source === 'derived' && keepRule.url === 'https://weibo.com/u/1234567890', '能按规则算出来时不用作品代替');

// 手工值同理
const keepManual = home.resolveHomeLink('douyin', { homePage: 'https://www.douyin.com/user/MS4wLjABAAAAtoken' }, { contents: douyinWorks });
ok(keepManual.source === 'manual', '手工主页不会被作品顶掉');

// 没有作品可用时，仍如实报原来的原因
const nothing = home.resolveHomeLink('douyin', { platformProfile: { id: '123' } }, { contents: [] });
ok(nothing.url === '' && nothing.reason === 'id_unconfirmed' && nothing.workMissing === true, '抖音：无作品可代替时如实报 id_unconfirmed');

section('作品代替：批量与懒加载');
const chAccounts = [
  { id: 'acc_ch', platform: 'channels', nickname: '星车场视频号' },
  { id: 'acc_ch0', platform: 'channels', nickname: '没作品视频号' },
  { id: 'acc_wb2', platform: 'weibo', nickname: '星车场微博', platformProfile: { id: '1234567890' } },
  { id: 'acc_manual2', platform: 'channels', nickname: '手填视频号', homePage: 'https://weixin.qq.com/sph/HAND' },
  { id: 'acc_dy2', platform: 'douyin', nickname: '星车场抖音', platformProfile: { id: '2893503067850855' } },
];
const lookups = [];
const batch = home.buildHomeLinks(chAccounts, undefined, {
  contentLookup: (id) => {
    lookups.push(id);
    if (id === 'acc_ch') return works;
    if (id === 'acc_ch0') return [];
    if (id === 'acc_dy2') return douyinWorks;
    return works;
  },
});
ok(batch[0].url === 'https://weixin.qq.com/sph/BBB' && batch[0].source === 'work', '批量：视频号行拿到作品链接');
ok(batch[0].workTitle === '最高播放' && batch[0].workViews === 20861, '批量：行内带作品标题与播放量');
ok(batch[0].note.includes('代表作品') && batch[0].note.includes('最高播放'), '批量：note 说明用了哪条作品');
ok(batch[1].url === '' && batch[1].reason === 'no_home_page', '批量：没作品的视频号行仍无链接');
ok(batch[1].note.includes('取分享链接'), '批量：没作品时 note 指明去取分享链接');
ok(batch[2].url === 'https://weibo.com/u/1234567890' && batch[2].source === 'derived', '批量：微博行不受影响');
ok(!lookups.includes('acc_wb2'), '批量：规则可算的账号不查作品（懒加载）');
ok(!lookups.includes('acc_manual2'), '批量：手工主页账号不查作品（懒加载）');
ok(batch[3].source === 'manual' && batch[3].url === 'https://weixin.qq.com/sph/HAND', '批量：手工主页行仍优先');
ok(batch[4].url === 'https://www.douyin.com/video/7699412212250692905', '批量：抖音行作品代替');
ok(batch[4].note.includes('主页标识没取到') && batch[4].note.includes('代表作品'), '批量：抖音行 note 说清"标识没取到 + 用了哪条作品"');
const noLookup = home.buildHomeLinks([{ id: 'acc_ch', platform: 'channels', nickname: 'x' }]);
ok(noLookup[0].reason === 'no_home_page' && noLookup[0].note === '微信视频号没有公开主页链接', '批量：不传 contentLookup 时只说平台没有主页');

/* ---------- normalizeHomeUrl ---------- */

section('链接规范化');
ok(home.normalizeHomeUrl('//x.com/a') === 'https://x.com/a', '// 开头补 https:');
ok(home.normalizeHomeUrl('space.bilibili.com/123') === 'https://space.bilibili.com/123', '裸域名补 https://');
ok(home.normalizeHomeUrl('  https://x.com/a  ') === 'https://x.com/a', '首尾空白被 trim');
ok(home.normalizeHomeUrl('https://x.com/a b') === '', '含空格判定非法');
ok(home.normalizeHomeUrl('https://x.com/' + 'a'.repeat(600)) === '', '超长输入判定非法');
ok(home.normalizeHomeUrl('') === '', '空串返回空');
ok(home.normalizeHomeUrl('   ') === '', '纯空白返回空');
ok(home.normalizeHomeUrl(null) === '', '非字符串返回空');
ok(home.normalizeHomeUrl('ftp://x.com/a') === '', 'ftp 协议被拒绝');
ok(home.normalizeHomeUrl('javascript:alert(1)') === '', 'javascript 伪协议被拒绝');
ok(home.normalizeHomeUrl('不是链接') === '', '中文裸词被拒绝');
ok(home.normalizeHomeUrl('https://weibo.com/u/1234567890') === 'https://weibo.com/u/1234567890', '合法链接原样返回');

/* ---------- 批量 ---------- */

section('批量解析');
const accounts = [
  { id: 'acc_wb', platform: 'weibo', nickname: '星车场', group: '品牌一组', platformProfile: { name: '星车场', id: '1234567890' } },
  { id: 'acc_dy', platform: 'douyin', nickname: '星车场抖音', group: '品牌一组', platformProfile: { name: '星车场', id: '1234567890' } },
  { id: 'acc_wx', platform: 'channels', nickname: '星车场视频号', group: '品牌二组', platformProfile: { name: '星车场', id: 'finder_001' } },
  { id: 'acc_sh', platform: 'sohu', nickname: '星车场搜狐', group: '', platformProfile: { id: '888888' } },
  { id: 'acc_manual', platform: 'bilibili', nickname: '星车场 B 站', group: '品牌一组', homePage: 'https://space.bilibili.com/354612345', platformProfile: { name: '星车场', id: '354612345' } },
];
const before = JSON.stringify(accounts);
const rows = home.buildHomeLinks(accounts);
ok(rows.length === accounts.length, 'buildHomeLinks 返回行数与输入一致');
ok(rows[0].url === 'https://weibo.com/u/1234567890' && rows[0].source === 'derived' && rows[0].reason === 'ok', '第 1 行：微博规则推导成功');
ok(rows[0].accountId === 'acc_wb' && rows[0].nickname === '星车场' && rows[0].group === '品牌一组', '行内保留 accountId / nickname / group');
ok(rows[0].platform === 'weibo' && rows[0].platformName === '微博', '行内含平台 id 与中文名');
ok(rows[0].profileName === '星车场' && rows[0].platformAccountId === '1234567890', '行内含平台昵称与平台侧 ID');
ok(rows[1].url === '' && rows[1].reason === 'id_unconfirmed' && rows[1].note.length > 0, '抖音行：无链接但 note 非空');
ok(rows[1].note.includes('sec_uid') && rows[1].note.includes('手工填写'), '抖音行 note 指明缺 sec_uid 且可手工填写');
ok(rows[2].reason === 'no_home_page' && rows[2].note === '微信视频号没有公开主页链接', '视频号行：no_home_page 且 note 点名平台');
ok(rows[3].reason === 'platform_unsupported' && rows[3].note.length > 0, '搜狐行：platform_unsupported 且 note 非空');
ok(rows[4].source === 'manual' && rows[4].url === 'https://space.bilibili.com/354612345', '手工行：source=manual');
for (const row of rows) {
  const keys = ['accountId', 'nickname', 'group', 'platform', 'platformName', 'profileName', 'platformAccountId', 'url', 'source', 'reason', 'note'];
  ok(keys.every((k) => Object.prototype.hasOwnProperty.call(row, k)), '字段齐全：' + row.accountId);
  if (!row.url) ok(row.note !== '' && row.reason !== 'ok', '无链接行 note 非空：' + row.accountId);
}
ok(JSON.stringify(accounts) === before, 'buildHomeLinks 不修改入参');
const custom = home.buildHomeLinks([{ id: 'x', platform: 'weibo', platformProfile: { id: '1234567890' } }], () => ({ name: '自定义平台名' }));
ok(custom[0].platformName === '自定义平台名', 'platformLookup 可注入平台名');

/* ---------- 汇总 ---------- */

console.log('\n' + (fail === 0 ? '✓ 全部 ' + pass + ' 条断言通过' : '✗ 失败 ' + fail + ' 条，通过 ' + pass + ' 条'));
