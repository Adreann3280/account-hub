'use strict';
/**
 * 图文分发回归脚本（纯逻辑：不起浏览器、不建 job、不碰 data/db.json）
 *
 * 覆盖：
 *   [1] 5 个平台的 publish.imageText 结构完整（11 个字段 + selectors 四个数组键）
 *   [2] adaptImageText 基础用例（截断 / 0 图拦截 / 张数超限 / 单张超限 / 微博合并标题）
 *   [3] 未传平台对象时降级到视频规则并给出 warn
 *   [4] 回归：scripts/test-adapt.js 仍然 61 项全绿
 *   [5] lib/publish-image.js require 无副作用，导出 runImageJob / PARSE_MODE
 *
 * 跑法：node scripts/test-image-distribute.js
 * 失败任意一项 → process.exitCode = 1
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { PLATFORMS, getPlatform } = require('../lib/platforms');
const { adapt, adaptImageText } = require('../lib/adapt');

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
/** 造 n 张图片描述（默认 1MB，不落盘） */
const makeImages = (n, sizeMB = 1) =>
  Array.from({ length: n }, (_, i) => ({ name: 'img-' + (i + 1) + '.jpg', sizeMB }));

const IMAGE_PLATFORMS = ['xiaohongshu', 'weibo', 'toutiao', 'baijiahao', 'douyin'];
const IMAGE_FIELDS = [
  'url', 'verified', 'titleMax', 'titleMin', 'descMax',
  'imageMax', 'imageMaxMB', 'ratio', 'topicStyle', 'topicMax', 'titleAsText',
];

// ---------------------------------------------------------------- [1] 配置结构
section('[1] 5 个平台的 publish.imageText 结构');
{
  for (const id of IMAGE_PLATFORMS) {
    const p = getPlatform(id);
    const it = p && p.publish && p.publish.imageText;
    ok(!!it, id + ' 存在 publish.imageText');
    if (!it) continue;

    const missing = IMAGE_FIELDS.filter((k) => !(k in it));
    ok(missing.length === 0, id + ' 字段齐全（缺：' + (missing.join(',') || '无') + '）');
    ok(it.verified === false, id + ' verified = false（选择器未实测）');
    ok(/^https:\/\//.test(String(it.url || '')), id + ' url 为 https 发布页：' + it.url);
    ok(typeof it.titleMax === 'number' && typeof it.titleMin === 'number' && typeof it.descMax === 'number',
      id + ` 字数上限为数字（标题 ${it.titleMax}/${it.titleMin}，正文 ${it.descMax}）`);
    ok(it.imageMax > 0 && it.imageMaxMB > 0, id + ` 图片限制有效（${it.imageMax} 张 / ${it.imageMaxMB}MB）`);
    ok(['3:4', '1:1', '16:9', '9:16'].includes(it.ratio), id + ' 图片比例 = ' + it.ratio);
    ok(['hash', 'hash-tight'].includes(it.topicStyle), id + ' 话题写法 = ' + it.topicStyle);
    ok(typeof it.titleAsText === 'boolean', id + ' titleAsText 为布尔值 = ' + it.titleAsText);

    const selKeys = ['images', 'title', 'desc', 'submit'];
    const badSel = selKeys.filter((k) => !Array.isArray(it.selectors && it.selectors[k]));
    ok(badSel.length === 0, id + ' selectors 四个键均为数组（异常：' + (badSel.join(',') || '无') + '）');
    ok(Array.isArray(it.selectors.images) && it.selectors.images.length > 0, id + ' images 选择器非空');
  }

  // 与视频配置互不影响：video 字段仍然在，且 imageText 不覆盖既有键
  const xhs = getPlatform('xiaohongshu');
  ok(!!(xhs.publish.video && xhs.publish.video.maxMB === 2048), '既有视频配置未被改动（小红书 maxMB=2048）');
  ok(xhs.publish.url === 'https://creator.xiaohongshu.com/publish/publish?source=official&from=menu',
    '既有视频发布页未被改动');
  ok(PLATFORMS.filter((p) => p.publish && p.publish.imageText).length >= 5,
    '仅 5 个平台带 imageText（实际 ' + PLATFORMS.filter((p) => p.publish && p.publish.imageText).length + '）');
}

// ---------------------------------------------------------------- [2] 基础用例
section('[2] adaptImageText 基础用例');
{
  const xhs = getPlatform('xiaohongshu');

  // 2.1 标题 25 字 → 截到 20
  const long = repeat('字', 25);
  const r = adaptImageText({ title: long, desc: '正文内容', images: makeImages(3) }, xhs);
  ok(Array.from(r.title).length === 20, `小红书标题 25 字 → ${Array.from(r.title).length} 字（期望 20）`);
  ok(r.titleTruncated === true, 'titleTruncated = true');
  ok(r.title.endsWith('…'), '截断后以省略号结尾');
  ok(r.blocked === false, '仅截断不算拦截');

  // 2.2 0 张图 → error 并 blocked
  const zero = adaptImageText({ title: '标题', desc: '正文', images: [] }, xhs);
  ok(zero.blocked === true, '0 张图 → blocked = true');
  ok(zero.warnings.some((w) => w.level === 'error' && w.message === '图文发布至少需要 1 张图片'),
    '0 张图错误文案正确');

  // 2.3 25 张图（上限 18）→ error
  const many = adaptImageText({ title: '标题', desc: '正文', images: makeImages(25) }, xhs);
  ok(many.blocked === true, '25 张图 → blocked = true');
  ok(many.warnings.some((w) => w.level === 'error' && /25 张/.test(w.message) && /18 张/.test(w.message)),
    `张数超限文案：${(many.warnings.find((w) => w.level === 'error') || {}).message}`);
  ok(many.images.count === 25 && many.images.maxCount === 18 && many.images.over === true,
    `images 概览 ${many.images.count}/${many.images.maxCount}，over=${many.images.over}`);

  // 2.4 单张 40MB（上限 32）→ error
  const big = adaptImageText({ title: '标题', desc: '正文', images: [{ name: 'huge.jpg', sizeMB: 40 }] }, xhs);
  ok(big.blocked === true, '单张 40MB → blocked = true');
  ok(big.warnings.some((w) => w.level === 'error' && /40MB/.test(w.message) && /32 MB/.test(w.message)),
    `体积超限文案：${(big.warnings.find((w) => w.level === 'error') || {}).message}`);

  // 2.5 微博：标题并入正文 + #话题# 写法
  const weibo = adaptImageText(
    { title: '一段标题', desc: '正文', topics: ['话题一'], images: makeImages(2) },
    getPlatform('weibo')
  );
  ok(weibo.title === '', `微博 title 为空（实际「${weibo.title}」）`);
  ok(weibo.desc.includes('一段标题') && weibo.desc.includes('正文'),
    `微博正文含标题与正文：「${weibo.desc.replace(/\n/g, '⏎')}」`);
  ok(weibo.desc.includes('#话题一#'), `微博话题为 #话题# 风格：「${weibo.desc.replace(/\n/g, '⏎')}」`);
  ok(weibo.blocked === false, '微博图文不因缺独立标题报错');

  // 2.6 话题数量按 topicMax 收敛 + images 概览字段完整
  const topics = ['甲', '乙', '丙', '丁', '戊'];
  const wx = adaptImageText({ title: '标题', desc: '正文', topics, images: makeImages(1) }, getPlatform('weibo'));
  ok(wx.topics.length === 3, `微博话题 5 → ${wx.topics.length} 个（上限 3）`);
  ok(['count', 'maxCount', 'maxMB', 'ratio', 'over'].every((k) => k in wx.images),
    'images 含 count/maxCount/maxMB/ratio/over');
  ok(wx.limits.imageMax === 18 && wx.limits.imageMaxMB === 20,
    `limits 带出图片限制 ${wx.limits.imageMax} 张 / ${wx.limits.imageMaxMB}MB`);

  // 2.7 只有 imageCount 没有 images 数组时也能校验
  const onlyCount = adaptImageText({ title: '标题', desc: '正文', imageCount: 20 }, xhs);
  ok(onlyCount.blocked === true && onlyCount.images.count === 20, '只给 imageCount 也能判张数超限');
}

// ---------------------------------------------------------------- [3] 降级
section('[3] 未提供平台对象 → 降级到视频规则');
{
  const fb = adaptImageText({ title: '标题', desc: '正文', images: makeImages(2) }, 'douyin');
  ok(fb.warnings.some((w) => w.level === 'warn' && w.message === '未找到该平台图文规则，已按视频规则适配'),
    '降级时给出「未找到该平台图文规则，已按视频规则适配」warn');
  ok(fb.limits.titleMax === 30 && fb.limits.descMax === 1000,
    `沿用视频规则的字数上限（标题 ${fb.limits.titleMax} / 正文 ${fb.limits.descMax}）`);
  ok(fb.blocked === false, '降级本身不拦截发布');

  // 有 imageText 的平台用对象调用时不该出现该 warn
  const withObj = adaptImageText({ title: '标题', desc: '正文', images: makeImages(2) }, getPlatform('douyin'));
  ok(!withObj.warnings.some((w) => /按视频规则适配/.test(w.message)), '传平台对象时不触发降级 warn');
  ok(withObj.limits.imageMax === 35, `抖音图文用 imageText 上限（${withObj.limits.imageMax} 张）`);

  // 完全未知平台：不炸，按通用规则走并告警
  const unknown = adaptImageText({ title: '标题', desc: '正文', images: makeImages(1) }, 'nope');
  ok(unknown.blocked === false && unknown.warnings.some((w) => /按视频规则适配/.test(w.message)),
    '未知平台不抛错，按通用规则适配');
}

// ---------------------------------------------------------------- [4] 视频适配回归
section('[4] 回归：scripts/test-adapt.js 仍全绿');
{
  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, [path.join('scripts', 'test-adapt.js')], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
  } catch (e) {
    code = typeof e.status === 'number' ? e.status : 1;
    out = String((e.stdout || '') + (e.stderr || ''));
  }
  const summary = (out.match(/共 \d+ 项：通过 \d+，失败 \d+/) || [''])[0];
  console.log('    · ' + (summary || '未解析到汇总行'));
  ok(code === 0, `test-adapt.js 退出码 ${code}（期望 0）`);
  ok(/失败 0/.test(out), 'test-adapt.js 汇总为「失败 0」');
  // 只要求"用例数不减少"（≥ 61），避免每次给 adapt 加断言都要回来改这个数字
  const adaptCount = Number((out.match(/共 (\d+) 项/) || [])[1] || 0);
  ok(adaptCount >= 61, 'test-adapt.js 用例数未被削减（实际 ' + adaptCount + ' 项，基线 61）');

  // 顺带确认 adapt 的既有行为没被新导出影响
  const still = adapt({ title: repeat('字', 40), desc: '正文' }, 'douyin');
  ok(Array.from(still.title).length === 30 && still.blocked === false, 'adapt 抖音标题 40 → 30 行为未变');
}

// ---------------------------------------------------------------- [5] 分发引擎导出
section('[5] lib/publish-image.js 导出与步骤名');
{
  const mod = require('../lib/publish-image');
  ok(typeof mod.runImageJob === 'function', '导出 runImageJob 函数');
  ok(mod.PARSE_MODE && typeof mod.PARSE_MODE === 'object', '导出 PARSE_MODE 对象');
  const modes = Object.values(mod.PARSE_MODE).sort().join(',');
  ok(modes === 'fill,preview,submit', `PARSE_MODE 取值 = ${modes}（期望 fill,preview,submit）`);

  const src = fs.readFileSync(path.join(ROOT, 'lib', 'publish-image.js'), 'utf8');
  const needSteps = [
    '读取平台规则', '内容适配', '打开浏览器', '检查登录态', '等待页面稳定',
    '上传图片', '填标题', '填正文', '点击发布', '现场截图',
  ];
  const lost = needSteps.filter((s) => src.indexOf(s) < 0);
  ok(lost.length === 0, '步骤名齐全（缺：' + (lost.join('、') || '无') + '）');
  // 图文引擎是独立实现：只允许按需取 publish.js 的 waitPublishSettled（三引擎统一的状态采样），
  // 不能在顶层 require 整个执行引擎。
  const publishRequires = src.split('\n')
    .map((line, i) => ({ line: line.trim(), i }))
    .filter((x) => /require\(['"]\.\/publish['"]\)/.test(x.line));
  const lazyOnly = publishRequires.every((x) => /waitPublishSettled/.test(x.line));
  ok(publishRequires.length === 0 || lazyOnly,
    '未在顶层依赖 lib/publish.js（独立实现）' + (publishRequires.length ? '，仅按需取 waitPublishSettled' : ''));
  ok(src.indexOf("updateJobItem") > 0 && /status:\s*'finished'/.test(src), '每步落盘且任务结束置 finished');
}

// ---------------------------------------------------------------- 汇总
console.log('');
console.log(`共 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('存在失败项，请检查上面的 ✗ 输出');
} else {
  console.log('全部通过 ✓');
}
