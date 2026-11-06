'use strict';
/**
 * 主页链接探针的纯函数回归（不起浏览器、不联网）
 *
 * 覆盖 lib/home-link-probe.js 里"从一段文本/URL 里认出主页标识"的部分：
 *   - 抖音 sec_uid：必须 MS4wLjAB 开头，数字 uid 绝不认
 *   - 头条 token：允许 '='，但必须至少含一个字母（纯数字 media_id 是死链）
 *   - 抖音分享短链 v.douyin.com
 *   - 账号名匹配（宽松，用于搜索结果/作品页作者校验）
 * 以及 lib/account-home.js 对 homePageSource='probe' 的来源标注。
 *
 * 跑法：node scripts/test-home-link-probe.js
 */
const assert = require('node:assert/strict');
const probe = require('../lib/home-link-probe');
const home = require('../lib/account-home');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

const SEC = 'MS4wLjABAAAAx1y2z3test_token-abc';

section('抖音 sec_uid');
ok(probe.douyinUrlFromSec(SEC) === 'https://www.douyin.com/user/' + SEC, 'sec_uid 拼出 /user/<sec_uid>');
ok(probe.douyinUrlFromSec('2893503067850855') === '', '纯数字 uid 不拼主页（避免死链）');
ok(probe.douyinUrlFromSec('') === '', '空值返回空');
ok(probe.sniff('https://www.douyin.com/user/' + SEC).sec === SEC, '从 /user/<sec_uid> URL 里认出 sec_uid');
ok(probe.sniff(`{"user":{"sec_uid":"${SEC}"}}`).sec === SEC, '从接口 JSON 里认出 sec_uid');
ok(probe.sniff('https://www.douyin.com/user/self?from_tab_name=main').sec === '', '/user/self 里没有 sec_uid');
ok(probe.sniff('https://v.douyin.com/iAbCdEfG/').short === 'https://v.douyin.com/iAbCdEfG/', '认出抖音分享短链');

section('头条 token');
ok(probe.toutiaoUrlFromToken('MS4wLjABAAAA_token=') === 'https://www.toutiao.com/c/user/token/MS4wLjABAAAA_token=/', 'token 里的 = 原样保留，不被编码');
ok(probe.toutiaoUrlFromToken('1734000000000123') === '', '纯数字 media_id 不拼主页');
ok(probe.toutiaoUrlFromToken('') === '', '空 token 返回空');
ok(probe.sniff('https://www.toutiao.com/c/user/token/MS4wLjABAAAAxx/').token === 'MS4wLjABAAAAxx', '从主页 URL 里认出 token');
ok(probe.sniff('"home_url":"https://www.toutiao.com/c/user/token/AbCd_123-=/index"').token === 'AbCd_123-=', '从接口 JSON 里认出 token');

// 2026-11-06 实测：创作者中心点头像开出来的主页 token 是 200+ 字符长串（末尾 ==），
// 旧规则 {6,60} 会把它当垃圾丢掉 —— 这条就是防回归的。
const LONG_TOKEN = 'Cit1I4I2_8WkolgWhn-rZM4rf2gY0sKuIEGsj8UYXmMyL8K3YOVLFYTRy_UPGkkKPAAAAAAAAAAAAA' +
  'BRG_PkoAS3u6Bo4QKnbMgeSRIPSZnAwFyXdHTMtPUk3xMm6HV0sVVZ1MEIFPiv43ExNBD886AOGMPFg-oEIgEDb6j9Fg==';
ok(LONG_TOKEN.length > 60, '长 token 样本超过旧的 60 字符上限（实际 ' + LONG_TOKEN.length + '）');
ok(probe.toutiaoUrlFromToken(LONG_TOKEN) === 'https://www.toutiao.com/c/user/token/' + LONG_TOKEN + '/', '200+ 字符的长 token 也能拼出主页链接');
ok(probe.sniff('https://www.toutiao.com/c/user/token/' + LONG_TOKEN + '/?enter_from=mp_profile').token === LONG_TOKEN, '点头像开出的主页地址（带 ?enter_from）能认出长 token');
ok(probe.sniff('{"home_url":"https://www.toutiao.com/c/user/token/' + LONG_TOKEN + '/"}').token.length === LONG_TOKEN.length, '接口 JSON 里的长 token 同样能认');

section('知乎 / 小红书 / 懂车帝 / 快手 标识');
ok(probe.zhihuUrlFromToken('xing-chang-qi-che-20') === 'https://www.zhihu.com/people/xing-chang-qi-che-20', '知乎 url_token 拼 people 主页');
ok(probe.zhihuUrlFromToken('xing-che-chang-76', 'org') === 'https://www.zhihu.com/org/xing-che-chang-76', '知乎机构号拼 org 主页');
ok(probe.zhihuUrlFromToken('') === '' && probe.zhihuUrlFromToken('中文') === '', '知乎非法 token 返回空');
ok(probe.xhsUrlFromUserId('61d4028f00000000100088f3') === 'https://www.xiaohongshu.com/user/profile/61d4028f00000000100088f3', '小红书 24 位 user_id 拼主页');
ok(probe.xhsUrlFromUserId('1659487929') === '', '小红书 redId 不拼主页（不是主页标识）');
ok(probe.dongchediUrlFromUid('1385024980781555') === 'https://www.dongchedi.com/user/1385024980781555', '懂车帝 uid 拼主页');
ok(probe.dongchediUrlFromUid('abc') === '' && probe.dongchediUrlFromUid('123') === '', '懂车帝非数字/过短 uid 返回空');
ok(probe.kuaishouUrlFromEid('3xu74f9km4iadhc') === 'https://www.kuaishou.com/profile/3xu74f9km4iadhc', '快手 eid 拼主页');
ok(probe.kuaishouUrlFromEid('4380722474') === '', '快手数字 userId 不当地址（web 只认 eid）');
ok(probe.kuaishouEidFromBody('{"userIdStr":"3xu74f9km4iadhc"}') === '3xu74f9km4iadhc', '从后台响应体捞 userIdStr');
ok(probe.kuaishouEidFromBody('{"eid":"3xabcdefghi"}') === '3xabcdefghi', '从后台响应体捞 eid');
ok(probe.kuaishouEidFromBody('{"userId":4380722474}') === '', '纯数字 userId 不当 eid');
ok(probe.kuaishouEidFromBody('') === '', '空响应体返回空');
ok(probe.PROBE_PLATFORMS.length === 6 && ['zhihu', 'xiaohongshu', 'dongchedi', 'kuaishou'].every((p) => probe.PROBE_PLATFORMS.includes(p)), '探针覆盖抖音/头条/知乎/小红书/懂车帝/快手 6 个平台');

section('账号名匹配');
ok(probe.looksLikeName('星车场直击', '星车场直击') === true, '完全一致');
ok(probe.looksLikeName('星车场直击 · 头条号', '星车场直击') === true, '包含也算匹配');
ok(probe.looksLikeName('别的账号', '星车场直击') === false, '不同名不匹配');
ok(probe.looksLikeName('', '星车场直击') === false, '空文本不匹配');
ok(probe.looksLikeName('随便什么', '') === false, '没有账号名时判 false（调用方据此决定是否跳过校验）');

section('来源标注：浏览器读取');
const probed = home.resolvePlatformHomeLink('douyin', { homePage: 'https://www.douyin.com/user/' + SEC, homePageSource: 'probe' });
ok(probed.url === 'https://www.douyin.com/user/' + SEC && probed.source === 'probe', 'homePageSource=probe 时来源是 probe');
const manual = home.resolvePlatformHomeLink('douyin', { homePage: 'https://www.douyin.com/user/' + SEC });
ok(manual.source === 'manual', '没标来源的仍算手工填写');
const probedRow = home.buildHomeLinks([{ id: 'x', platform: 'douyin', nickname: 'n', homePage: 'https://v.douyin.com/iAbCdEfG/', homePageSource: 'probe' }])[0];
ok(probedRow.source === 'probe' && probedRow.url === 'https://v.douyin.com/iAbCdEfG/', '批量行：短链也能作为浏览器读取结果导出');
ok(probedRow.note.includes('浏览器'), '说明列写明是浏览器读到的');

console.log('\n' + (fail === 0 ? '✓ 全部 ' + pass + ' 条断言通过' : '✗ 失败 ' + fail + ' 条，通过 ' + pass + ' 条'));
