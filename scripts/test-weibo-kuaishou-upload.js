'use strict';
/**
 * 微博 / 快手 视频自动上传回归（2026-11-04）
 *
 * 覆盖两个真实 bug：
 *   微博 —— 发布页只认拖拽：往 input[type=file] 塞文件，fileplatform 会收片、接口全 200，
 *           但页面永远停在"上传视频"落地页，标题/正文/发布按钮一个都不出来。
 *   快手 —— ① 会话 Cookie 名单过时 + 把风控码 500002/10001 当未登录 → 已登录账号被判未登录；
 *           ② 发布页没有标题框，旧配置却按"有标题"填 → 永远卡在"标题未填入"；
 *           ③ 冷启动直连发布页会渲染"应用加载失败"，需要刷新重试；
 *           ④ 上次中断留下的草稿弹窗会盖住上传区。
 *
 * 全部离线：只验证配置与纯函数，不开浏览器、不碰真实账号。
 */
const assert = require('node:assert/strict');
const { getPlatform } = require('../lib/platforms');
const publish = require('../lib/publish');
const adapt = require('../lib/adapt');
const weiboForm = require('../lib/weibo-form');
const { OPTIONS } = require('../lib/declaration');

let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; console.log('  ✓ ' + msg); };

const weibo = getPlatform('weibo');
const kuaishou = getPlatform('kuaishou');

(async () => {
  console.log('\n[1] 微博：上传通道必须是拖拽');
  ok(weibo.publish.upload && weibo.publish.upload.mode === 'drop', 'publish.upload.mode = drop');
  ok(Array.isArray(weibo.publish.upload.target) && weibo.publish.upload.target.some((s) => /area_video_button_upload/.test(s)),
    '拖拽落点优先指向 #area_video_button_upload');
  ok(weibo.publish.selectors.title.some((s) => s.includes('填写标题')), '标题选择器命中「填写标题（0～30个字）」');
  ok(weibo.publish.selectors.desc.some((s) => s.includes('想分享给大家')), '正文选择器命中「设置微博内容」textarea');
  ok(weibo.publish.selectors.submit[0].includes('text-is("发布")'), '发布按钮用 :text-is("发布") 精确匹配');
  ok(weibo.publish.titleAsText === false && weibo.publish.titleMax === 30, '微博有独立标题框（≤30 字）');

  console.log('\n[2] 微博：必选项（类型 / 内容声明）有配置且能映射');
  ok(weibo.publish.required && weibo.publish.required.typeOptions.join(',') === '原创,二创', '类型选项 = 原创/二创');
  ok(weibo.publish.required.typeLabel === '原创', '默认选「原创」');
  const map = weibo.publish.required.declaration.options;
  for (const opt of OPTIONS) ok(!!map[opt], '内容声明映射覆盖内部选项「' + opt + '」');
  ok(Object.values(map).includes('我的内容无需声明'), '默认映射到平台的「我的内容无需声明」');
  ok(typeof weiboForm.fillRequired === 'function', '引擎钩子 fillRequired 可用');

  console.log('\n[3] 快手：登录态以会话 Cookie 为准');
  ok(kuaishou.sessionCookies.join(',') === 'kuaishou.web.cp.api_st,kuaishou.web.cp.api_ph', '会话 Cookie 用真实名字 cp.api_st / cp.api_ph');
  ok(kuaishou.verify.required !== true, '不再强制接口确认（接口对非站点请求一律 500002）');
  ok(kuaishou.entryWarmup === true, '声明首页预热（直连发布页会「应用加载失败」）');
  ok(kuaishou.entry && kuaishou.entry.ready.includes('发布作品'), '预热就绪判定用「发布作品」');

  console.log('\n[4] 快手：表单结构（无标题框 / div 发布按钮 / 草稿弹窗）');
  ok(kuaishou.publish.titleAsText === true && kuaishou.publish.titleMax === 0, '标题并入作品描述');
  ok(Array.isArray(kuaishou.publish.selectors.title) && kuaishou.publish.selectors.title.length === 0, '明确声明没有标题框');
  ok(kuaishou.publish.selectors.desc.some((s) => s.includes('_description_')), '正文选择器命中作品描述');
  ok(kuaishou.publish.selectors.submit.some((s) => s.includes('_button-primary')), '发布按钮命中 div._button-primary');
  ok(kuaishou.publish.draftDialog && kuaishou.publish.draftDialog.discard === '放弃', '草稿弹窗默认「放弃」开新任务');
  const a = adapt.adapt({ title: '标题', desc: '正文', topics: ['话题'] }, 'kuaishou');
  ok(a.desc.includes('标题') && Array.from(a.desc.match(/标题/g) || []).length === 1, '标题只并进正文一次');

  console.log('\n[5] waitUploadStarted：没有进度文案也能靠网络请求判定');
  const silentPage = {
    frames: () => [{ evaluate: async () => '视频发布 上传视频 拖拽视频到此处也可上传' }],
    waitForTimeout: async () => {},
  };
  const noEvidence = await publish.waitUploadStarted(silentPage, 'a.mp4', 1200, { hits: [] });
  ok(noEvidence.ok === false, '无请求、无文案 → 不误报成功');
  const withRequest = await publish.waitUploadStarted(silentPage, 'a.mp4', 1200, { hits: ['weibo.com/ajax/multimedia/dispatch'] });
  ok(withRequest.ok === true && /上传请求/.test(withRequest.evidence), '有上传请求即判成功：' + withRequest.evidence);

  const progressPage = {
    frames: () => [{ evaluate: async () => '上传中 0.54MB/ 1.87MB 暂停 删除' }],
    waitForTimeout: async () => {},
  };
  const byText = await publish.waitUploadStarted(progressPage, 'a.mp4', 1200, null);
  ok(byText.ok === true && /上传中|MB/.test(byText.evidence), '进度文案（含 MB 计数）也算成功：' + byText.evidence);

  console.log('\n[6] watchUploadRequests：只收上传类 POST');
  const handlers = {};
  const fakePage = {
    on: (ev, fn) => { handlers[ev] = fn; },
    off: (ev) => { delete handlers[ev]; },
  };
  const probe = publish.watchUploadRequests(fakePage);
  handlers.request({ method: () => 'POST', url: () => 'https://up-cn2.video.weibocdn.com/2/fileplatform/upload.json?x=1' });
  handlers.request({ method: () => 'POST', url: () => 'https://upload.kuaishouzt.com/api/upload/fragment' });
  handlers.request({ method: () => 'GET', url: () => 'https://example.com/fileplatform/ping' });
  handlers.request({ method: () => 'POST', url: () => 'https://weibo.com/ajax/settings/save' });
  ok(probe.hits.length === 2, '命中 2 条真实上传请求（GET 与无关 POST 被忽略）');
  ok(probe.hits.every((u) => !/^https?:/.test(u)), '命中记录去掉协议与 query，便于写进步骤');
  probe.stop();
  ok(!handlers.request, 'stop() 会摘掉监听');

  console.log('\n[7] dropFileOnPage：CDP 不可用时如实失败，不抛异常');
  const badPage = {
    locator: () => ({ first: () => ({ count: async () => 0 }) }),
    viewportSize: () => ({ width: 1280, height: 800 }),
    waitForTimeout: async () => {},
    context: () => ({ newCDPSession: async () => { throw new Error('no cdp'); } }),
  };
  const bad = await publish.dropFileOnPage(badPage, ['#nope'], 'a.mp4');
  ok(bad.ok === false && /拖拽派发失败/.test(bad.detail), '无 CDP 时返回 ok:false：' + bad.detail);

  const sent = [];
  const goodPage = {
    locator: () => ({ first: () => ({ count: async () => 1, boundingBox: async () => ({ x: 100, y: 50, width: 200, height: 100 }) }) }),
    viewportSize: () => ({ width: 1280, height: 800 }),
    waitForTimeout: async () => {},
    context: () => ({ newCDPSession: async () => ({ send: async (type, args) => { sent.push({ type, args }); } }) }),
  };
  const good = await publish.dropFileOnPage(goodPage, ['#area_video_button_upload'], 'C:/tmp/a.mp4');
  ok(good.ok === true, '命中拖拽区时成功：' + good.detail);
  ok(sent.every((s) => s.type === 'Input.dispatchDragEvent'), '走 CDP Input.dispatchDragEvent');
  ok(sent.map((s) => s.args.type).join(',') === 'dragEnter,dragOver,drop', '派发 dragEnter→dragOver→drop');
  ok(sent[2].args.data.files[0] === 'C:/tmp/a.mp4', 'drop 携带真实文件路径');
  ok(sent[0].args.x === 200 && sent[0].args.y === 100, '落点取元素中心');

  console.log(`\n共 ${pass} 项：全部通过 ✓`);
})().catch((e) => {
  console.error('\n✗ ' + (e && e.message ? e.message : e));
  process.exitCode = 1;
});
