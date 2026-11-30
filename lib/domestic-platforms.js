'use strict';

// Official entry pages checked 2026-11-03. These are account-environment entries;
// no authenticated API, cookie or publishing selector has been verified.
// Penguin identity uses the official page's creator config, without DOM guessing.
const wechatEntry = require('./wechat-entry');
const ENTRIES = [
  { id: 'wechat', name: '微信公众号', color: '#07C160', url: wechatEntry.LOGIN_URL,
    contentUrl: wechatEntry.CONTENT_URL,
    domains: ['mp.weixin.qq.com'], strong: ['微信公众号', '微信公众平台', '公众号', 'wechat'] },
  { id: 'netease', name: '网易号', color: '#E60012', url: 'https://mp.163.com/',
    domains: ['mp.163.com'], strong: ['网易号', '网易自媒体', '网易创作者', 'netease'] },
  { id: 'qq', name: '企鹅号', color: '#1677FF', url: 'https://om.qq.com/userAuth/index',
    domains: ['om.qq.com'], strong: ['企鹅号', '腾讯内容开放平台', '企鹅自媒体', 'qiehao'] },
  { id: 'dayu', name: '大鱼号', color: '#FF7A18', url: 'https://mp.dayu.com/',
    domains: ['mp.dayu.com'], strong: ['大鱼号', '大鱼', 'dayu'] },
  { id: 'qctt', name: '汽车头条', color: '#00A5BC', url: require('./qctt-entry').LOGIN_URL,
    homeUrl: require('./qctt-entry').HOME_URL, contentUrl: require('./qctt-entry').HOME_URL,
    domains: ['qctt.cn'], strong: ['汽车头条', '头条客', 'qctt', 'qichetoutiao'] },
  { id: 'xigua', name: '西瓜视频', color: '#FF3B55', url: 'https://studio.ixigua.com/',
    domains: ['ixigua.com'], strong: ['西瓜视频', '西瓜创作平台', '西瓜创作者', 'xigua', 'ixigua'] },
];

const DOMESTIC_PLATFORMS = ENTRIES.map(entry => ({
  id: entry.id, name: entry.name, role: '账号管理 / 平台手动发布',
  color: entry.color, accent: entry.color,
  loginUrl: entry.url, homeUrl: entry.homeUrl || entry.url, contentUrl: entry.contentUrl || entry.url,
  sessionCookies: [], deviceCookies: [], loginDetection: 'manual',
  metricLabels: { views: '阅读/播放', likes: '点赞', comments: '评论', shares: '分享', fans: '粉丝增量' },
  capabilities: { accountEnvironment: true, autoPublish: false, collect: false, autoLoginDetection: false },
  note: '已接入独立账号环境。请在平台窗口登录并手动发布；自动登录检测、身份同步、采集和自动填充尚待接入或实测。',
  ...(entry.id === 'qctt' ? {
    role: '头条客 / 发布与内容管理',
    bypassSystemProxy: true,
    profile: { pageUrl: entry.homeUrl, allowDom: false, readFromPage: require('./qctt-profile').readIdentity },
    note: '支持独立账号登录、本人昵称与头像识别及创作中心入口，在汽车头条后台手动发布和管理内容。登录状态由用户在平台窗口确认。',
  } : {}),
  ...(entry.id === 'qq' ? {
    // 2026-11-06 实测：企鹅号已接入自动登录检测与采集。
    // 会话凭据是 .om.qq.com 下的 omaccesstoken / omtoken。
    // 刻意不加 verify：身份仍由后台 g_userInfo 读（profile.readFromPage），
    // 采集侧靠 Cookie 判定登录态即可，避免把身份来源换成接口。
    sessionCookies: ['omaccesstoken', 'omtoken'],
    loginDetection: 'auto',
    capabilities: { accountEnvironment: true, autoPublish: false, collect: true, autoLoginDetection: true },
    profile: { pageUrl: 'https://om.qq.com/', allowDom: false, readFromPage: require('./qq-profile').readIdentity },
    note: '已接入独立账号环境，支持读取企鹅号后台的账号昵称与头像、自动判定登录态与作品采集；发布仍由用户在平台窗口手动发布。',
  } : {}),
}));
const DOMESTIC_ALIASES = Object.fromEntries(ENTRIES.map(entry => [entry.id, {
  name: entry.name, domains: entry.domains, strong: entry.strong, weak: [],
}]));

module.exports = { DOMESTIC_PLATFORMS, DOMESTIC_ALIASES };
