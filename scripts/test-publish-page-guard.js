'use strict';
/**
 * 发布页类型守卫 + 懂车号视频入口 回归脚本（纯逻辑，不起浏览器、不碰账号数据）
 *
 * 背景：懂车号发视频时打的是 /profile_v2/publish/article（文章编辑器），
 * 视频文件传不上去，标题正文却写进了文章草稿。修复分两层：
 *   1) lib/platforms.js 里 dongchedi.publish.url 改到视频页 /publish/video
 *   2) lib/publish.js 增加 classifyPublishPage 守卫，走错页时在填表之前中止
 *
 * 跑法：node scripts/test-publish-page-guard.js
 */
const { classifyPublishPage } = require('../lib/publish');
const { PLATFORMS, getPlatform } = require('../lib/platforms');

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
const section = (t) => console.log('\n' + t);

// ------------------------------------------------ [1] classifyPublishPage
section('[1] 页面类型判定');
{
  const r = classifyPublishPage('文章发布-懂车号', 'https://mp.dcdapp.com/profile_v2/publish/article');
  ok(r.mismatch === true, '懂车号文章页 → 判定为走错页');
  ok(r.kind === 'article', 'kind = article');
  ok(/文章编辑器/.test(r.detail), 'detail 说明是文章编辑器：' + r.detail);
}
{
  const r = classifyPublishPage('视频发布-懂车号', 'https://mp.dcdapp.com/profile_v2/publish/video');
  ok(r.mismatch === false, '懂车号视频页 → 放行');
  ok(r.kind === 'video', 'kind = video');
}
{
  const r = classifyPublishPage('发布视频 - 西瓜视频', 'https://mp.toutiao.com/profile_v4/xigua/upload-video');
  ok(r.mismatch === false && r.kind === 'video', '头条西瓜 upload-video → 放行');
}
{
  const r = classifyPublishPage('百家号', 'https://baijiahao.baidu.com/builder/rc/edit?type=videoV2');
  ok(r.mismatch === false && r.kind === 'video', '百家号 type=videoV2 → 放行（不能被 type=video 前缀误判）');
}
{
  const r = classifyPublishPage('内容发布 - 某平台', 'https://mp.example.com/publish/new');
  ok(r.mismatch === false && r.kind === 'unknown', '既无文章也无视频证据 → 放行并标 unknown（不误杀）');
}
{
  const r = classifyPublishPage('', '');
  ok(r.mismatch === false, '空标题空 URL 不拦截');
}
{
  // 标题与 URL 同时给出视频证据时，即便标题里带"文章"也不该拦
  const r = classifyPublishPage('文章与视频发布', 'https://mp.example.com/publish/video');
  ok(r.mismatch === false && r.kind === 'video', '标题含"文章"但 URL 明确是视频页 → 放行');
}
{
  // 平台换入口后的静默 404：URL 没变，只有标题能看出来
  const r = classifyPublishPage('(13 封私信 / 36 条消息) 404 - 知乎', 'https://www.zhihu.com/creator/video/upload');
  ok(r.mismatch === true && r.kind === 'missing', '页面 404 → kind=missing（交给调用方判"地址已失效"）');
  const ok2 = classifyPublishPage('页面不存在', 'https://mp.example.com/publish/video');
  ok(ok2.kind === 'missing', '「页面不存在」标题同样判 missing，不被 URL 视频特征救回');
}

// ------------------------------------------------ [2] 平台配置
section('[2] 懂车号视频入口');
for (const id of ['autohome', 'yidian']) {
  const platform = getPlatform(id);
  ok(classifyPublishPage('', platform.publish.url).kind === 'video', platform.name + ' 视频入口可识别');
  const articleUrl = id === 'yidian'
    ? 'https://mp.yidianzixun.com/#/Writing/articleEditor' : platform.publish.article.url;
  ok(classifyPublishPage('', articleUrl).mismatch, platform.name + ' 文章入口阻止视频任务填写');
}
{
  const p = getPlatform('dongchedi');
  ok(!!p, '平台存在');
  ok(/publish\/video/.test(p.publish.url), 'publish.url 指向视频页：' + p.publish.url);
  ok(!/publish\/article/.test(p.publish.url), 'publish.url 不再是文章页');
  const g = classifyPublishPage('视频发布-懂车号', p.publish.url);
  ok(g.mismatch === false, '用配置的 URL 打开不会被守卫拦下');
}

// ------------------------------------------------ [3] 全平台回归
section('[3] 所有平台：视频入口不能是文章编辑器');
{
  const bad = [];
  for (const p of PLATFORMS) {
    if (!p.publish || !p.publish.url) continue;
    const v = classifyPublishPage('', p.publish.url);
    if (v.kind === 'article') bad.push(p.id + ' → ' + p.publish.url);
  }
  ok(bad.length === 0, bad.length ? '以下平台的视频入口指向文章页：' + bad.join('；') : '全部平台的视频入口都不是文章编辑器');
}

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
