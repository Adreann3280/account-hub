/* Cover display slots are independent of the video's orientation. Shared by Node and browser. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CoverGuidance = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const CHECKED_ON = '2026-11-04';
  const practice = { title: '中国气象报社封面实操（2024）', url: 'https://www.zgqxb.com.cn/bszx/jltt/202411/t20241128_6716819.html' };
  const slot = (ratio, label) => ({ ratio, label });
  const RULES = {
    bilibili: {
      status: '已确认双横版展示位',
      mandatory: '4:3、16:9 两处均需检查；未确认必须另传两张图片，可在平台选择或生成封面。',
      landscape: [slot('4:3', '列表封面'), slot('16:9', '播放页封面')],
      portrait: [slot('4:3', '列表封面'), slot('16:9', '播放页封面')],
      note: '视频可横可竖，封面展示位不随视频改成竖版。更换封面时检查“双比例同步改动”。',
      sources: [{ title: '哔哩哔哩客服说明（2026-03）', url: 'https://www.bilibili.com/opus/1106096748969852979' }],
    },
    douyin: {
      status: '横竖展示位，必填待核实',
      mandatory: '有横、竖封面设置场景；未确认当前网页端强制另传两张图片。',
      landscape: [slot('4:3', '横封面参考'), slot('3:4', '主页竖封面参考')],
      portrait: [slot('3:4', '主页展示安全区')],
      note: '竖版 9:16 截帧在主页可能裁成 3:4；横视频也要检查主页竖封面。比例来自实操记录，按当次裁剪框确认。',
      sources: [practice],
    },
    kuaishou: {
      status: '横竖展示位，必填待核实',
      mandatory: '网页发布是否强制另传封面待核实；开放 API 的 cover 必填不能套用于当前网页流程。',
      landscape: [slot('4:3', '横向展示参考'), slot('3:4', '主页竖封面参考')],
      portrait: [slot('3:4', '主页展示安全区')],
      note: '横视频可有独立竖封面，竖视频注意 3:4 中央安全区；具体裁剪框需在发布页确认。',
      sources: [practice, { title: '快手开放 API（仅 API 的封面必填）', url: 'https://open.kuaishou.com/platformDocs/openAbility/contentManagement/createAVideo.html' }],
    },
    channels: {
      status: '横竖裁切场景，必填待核实',
      mandatory: '横视频有横、竖封面适配记录；当前账号是否强制设置两个封面待核实。',
      landscape: [slot('4:3', '横封面参考'), slot('3:4', '主页竖封面参考')],
      portrait: [slot('3:4', '主页竖封面参考')],
      note: '主页与分享卡片可能裁成不同比例。参考实操记录，不能用广告素材的 6:7 直接当作普通视频发布硬限制。',
      sources: [{ title: '视频号双封面实操记录（2026-08，非官方规则）', url: 'https://github.com/dreammis/social-auto-upload/issues/262' }, practice],
    },
    xiaohongshu: {
      status: '建议竖封面，强制性待核实',
      mandatory: '未确认必须另传横、竖两张封面；3:4 是当前操作台的封面建议。',
      landscape: [slot('3:4', '笔记封面建议')],
      portrait: [slot('3:4', '笔记封面建议')],
      note: '横视频与竖视频都应检查笔记封面构图；9:16 截帧适配 3:4 时会裁上下。',
      sources: [],
    },
    baijiahao: {
      status: '历史有双封面，当前待核实',
      mandatory: '历史小视频入口有横、竖封面设置；不能据此认定当前所有视频都强制双封面。',
      landscape: [slot('16:9', '横封面参考')],
      portrait: [slot('16:9', '横封面参考'), slot('9:16', '竖封面参考')],
      note: '横版按普通视频参考，竖版另检查小视频入口。比例为操作台参考值，具体以当前页面为准。',
      sources: [{ title: '百度经验小视频操作记录（2021，历史参考）', url: 'https://jingyan.baidu.com/article/fec7a1e51b134f5090b4e782.html' }],
    },
  };
  // 星车场（xccqc）的封面比例来自 lib/platforms.js 的 publish.coverRatio: '16:9'。
  const REFERENCE_RATIOS = { weibo: '16:9', zhihu: '16:9', toutiao: '16:9', sohu: '16:9', yiche: '16:9', autohome: '16:9', dongchedi: '9:16', yidian: '16:9', xccqc: '16:9' };
  for (const id of Object.keys(REFERENCE_RATIOS)) {
    const ratio = REFERENCE_RATIOS[id];
    RULES[id] = {
      status: '强制性待核实',
      mandatory: '尚无足够证据确认强制横封面、竖封面或双封面。',
      landscape: [slot(ratio, '操作台参考封面')], portrait: [slot(ratio, '操作台参考封面')],
      note: '比例沿用操作台配置，仅作备图参考，不代表平台硬限制；横竖视频分别核对发布页裁剪框。',
      sources: id === 'toutiao' ? [{ title: '头条官方横竖视频入口说明', url: 'https://baike.toutiao.com/detail/211/212/217?enter_from=left_navigation' }] : [],
    };
  }
  for (const id of ['wechat', 'netease', 'qq', 'dayu']) {
    RULES[id] = {
      status: '手动发布，规则待核实', mandatory: '当前仅接入账号环境，尚未核实视频封面必填项。',
      landscape: [], portrait: [], sources: [],
      note: '请在平台窗口确认视频发布入口；公众号文章首图规格不适用于所有视频场景。',
    };
  }
  const UNKNOWN = { status: '待核实', mandatory: '尚未核实封面要求。', landscape: [], portrait: [], sources: [], note: '请以当前发布页为准。' };
  function getRule(id) { return RULES[id] || UNKNOWN; }
  function value(ratio) { const [w, h] = String(ratio).split(':').map(Number); return w > 0 && h > 0 ? w / h : null; }
  function cropFor(width, height, ratio) {
    const w = Number(width), h = Number(height), target = value(ratio);
    if (!(w > 0 && h > 0 && target)) return null;
    // A 1% tolerance avoids reporting encoder rounding (e.g. 1080×608) as a crop.
    if (Math.abs(w / h - target) / target <= 0.01) return null;
    const cropWidth = w / h > target ? h * target : w;
    const cropHeight = w / h > target ? h : w / target;
    return { width: Math.round(cropWidth), height: Math.round(cropHeight), axis: w / h > target ? '左右' : '上下', percent: Math.round((1 - cropWidth * cropHeight / (w * h)) * 100) };
  }
  function assess(id, video, cover) {
    const rule = getRule(id);
    const orientation = video && video.width > 0 && video.height > 0 ? (video.width > video.height ? 'landscape' : video.width < video.height ? 'portrait' : 'square') : '';
    const slots = orientation === 'landscape' ? rule.landscape : orientation === 'portrait' ? rule.portrait : [...rule.landscape, ...rule.portrait].filter((s, i, a) => a.findIndex(t => t.ratio === s.ratio) === i);
    const source = cover || video;
    return { ...rule, orientation, sourceKind: cover ? '已选封面' : '视频截帧参考', slots: slots.map(s => ({ ...s, crop: source && cropFor(source.width, source.height, s.ratio) })) };
  }
  return { RULES, CHECKED_ON, getRule, cropFor, assess };
});
