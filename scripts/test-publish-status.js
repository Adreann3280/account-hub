'use strict';
/**
 * 发布终态回查回归测试（纯函数级，**不会启动浏览器、不会发布任何内容**）
 *
 * 覆盖三件事：
 *   1. classifyPublishText 的判定顺序与命中片段（失败优先，避免"发布失败"被误判成功）
 *   2. lib/publish.js 的导出完整性 + 语法
 *   3. require('../lib/publish') 无副作用（不拉起浏览器、不写数据库）
 *
 * 用法： node scripts/test-publish-status.js
 */
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PUBLISH = path.join(ROOT, 'lib', 'publish.js');

let pass = 0;
let fail = 0;

function ok(cond, msg, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + msg);
  } else {
    fail++;
    console.log('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
  }
}

/* ---------------- 1) 纯函数 ---------------- */

const { classifyPublishText, runJob, PARSE_MODE } = require(PUBLISH);

console.log('\n[1] classifyPublishText 判定');

// [页面文案, 期望 state, 期望 matched]
const CASES = [
  // —— 成功 ——
  ['发布成功', 'success', '发布成功'],
  ['视频已发布，去看看', 'success', '已发布'],
  ['投稿成功，感谢分享', 'success', '投稿成功'],
  // 「提交成功，正在审核」同时命中 success 与 reviewing 两个正则：
  // 判定顺序是 失败 → 成功 → 审核中，所以这里落在 success。
  // 理由：提交动作已经确定完成（平台收稿了），审核只是后续流程；
  // 判 success 才能避免用户以为没成功而重试，造成同一内容重复投稿。
  ['提交成功，正在审核', 'success', '提交成功'],
  ['发布完成', 'success', '发布完成'],
  ['视频已上传成功，将在转码后发布，发布进度请查看视频管理', 'success', '视频已上传成功，将在转码后发布'],
  // —— 审核中 ——
  // 「正在审核中」同时含"正在审核"与"审核中"，正则按分支顺序先命中"正在审核"（片段只是排查线索，不影响 state）
  ['正在审核中', 'reviewing', '正在审核'],
  ['作品审核中，请耐心等待', 'reviewing', '审核中'],
  ['待审核', 'reviewing', '待审核'],
  ['审核通过后将展示在个人主页', 'reviewing', '审核通过后'],
  // —— 失败 ——
  // 含"发布"但不是"发布成功"：必须落在 rejected，否则用户会以为发出去了
  ['发布失败，请重试', 'rejected', '发布失败'],
  ['图片尺寸不符合要求', 'rejected', '图片尺寸'],
  ['请上传封面', 'rejected', '请上传'],
  ['标题不能为空', 'rejected', '不能为空'],
  ['内容违规，已下架', 'rejected', '违规'],
  ['上传失败，网络异常', 'rejected', '上传失败'],
  ['视频超出限制', 'rejected', '超出限制'],
  // —— 失败优先：同时含失败与成功关键词 ——
  ['审核不通过，建议重新发布成功后再试', 'rejected', '审核不通过'],
  ['发布失败：发布成功提示未出现', 'rejected', '发布失败'],
  // —— 未知 ——
  ['', 'unknown', ''],
  ['   \n\t ', 'unknown', ''],
  ['首页 消息 数据 我', 'unknown', ''],
  ['这是一个普通页面，没有任何提示', 'unknown', ''],
  ['视频已上传成功，请填写正文', 'unknown', ''],
];

for (const [text, expectState, expectMatched] of CASES) {
  let r;
  try {
    r = classifyPublishText(text);
  } catch (e) {
    ok(false, '「' + text + '」不应抛错：' + e.message);
    continue;
  }
  const label = text === '' ? '(空字符串)' : text;
  ok(
    r && r.state === expectState,
    '「' + label + '」→ ' + expectState,
    r && r.state
  );
  if (expectMatched) {
    ok(r.matched === expectMatched, '  └ 命中片段 = ' + expectMatched, r.matched);
  }
}

console.log('\n[2] 边界与健壮性');

// 非字符串入参不该抛错（页面 evaluate 出错时可能传 null）
for (const v of [null, undefined, 0, false, {}, []]) {
  let r = null;
  try {
    r = classifyPublishText(v);
    ok(r && r.state === 'unknown' && r.matched === '', '非字符串入参 ' + JSON.stringify(v) + ' → unknown');
  } catch (e) {
    ok(false, '非字符串入参 ' + JSON.stringify(v) + ' 抛错：' + e.message);
  }
}

// 结构化返回值：只允许这四个 state
const ALLOWED = new Set(['success', 'reviewing', 'rejected', 'unknown']);
ok(
  CASES.every(([t]) => ALLOWED.has(classifyPublishText(t).state)),
  '所有用例结果都落在 {success, reviewing, rejected, unknown}'
);

// 真实场景：页面文字很长（文本节点拼接 + 换行），仍要能识别
const longText = ['抖音创作服务平台', '', '视频管理'].concat(new Array(200).fill('占位文字')).join('\n') +
  '\n\n发布成功\n\n返回首页';
let longRes = null;
try {
  longRes = classifyPublishText(longText.slice(0, 3000));
} catch (e) {}
ok(longRes && longRes.state === 'success', '3000 字长文本仍可识别（模拟 innerText.slice(0,3000)）', longRes);

// matched 必须是"原文片段"而不是整段文字
ok(
  classifyPublishText(longText).matched === '发布成功',
  'matched 只返回命中片段',
  classifyPublishText(longText).matched
);

/* ---------------- 2.5) 风控识别与致命失败（2026-11-07 风控审计P0-9/P0-7b） ---------------- */

console.log('\n[2.5] 风控文案识别 matchRiskText');

const { matchRiskText, isFatalEnvFailure } = require(PUBLISH);

const RISK_HITS = [
  '请完成安全验证',
  '拖动滑块完成拼图',
  '访问频繁，请稍后再试',
  '操作频繁',
  '触发风控',
  '账号异常，请重新登录',
  'Too Many Requests',
  'rate limit exceeded',
  '请完成 captcha 验证',
];
for (const t of RISK_HITS) {
  ok(!!matchRiskText(t), '命中风控：「' + t + '」→ ' + matchRiskText(t));
}

// 不能把普通内容问题误判成风控：那会白白冷却整个平台，把能发的内容也堵住
const RISK_MISS = ['发布成功', '图片尺寸不符合要求', '标题不能为空', '请上传封面', '网络超时', ''];
for (const t of RISK_MISS) {
  ok(matchRiskText(t) === '', '不误判为风控：「' + t + '」');
}
ok(matchRiskText(null) === '' && matchRiskText(undefined) === '', '非字符串入参不抛错');

console.log('\n[2.6] 致命环境失败 isFatalEnvFailure（命中即中止整批）');

for (const t of ['未登录，请先在账号里完成登录', 'page.waitForTimeout: Target page, context or browser has been closed',
  'browserContext.newPage: Target page, context or browser has been closed', '上传页面已中断，无法确认上传结果']) {
  ok(isFatalEnvFailure(t) === true, '判为致命：「' + t.slice(0, 40) + '」');
}
// 内容级失败不中止整批：换下一个账号很可能就成功
for (const t of ['图片尺寸不符合要求', '未找到发布按钮', '标题与正文都未能写入', ''])
  ok(isFatalEnvFailure(t) === false, '不中止整批：「' + t + '」');
ok(isFatalEnvFailure(null) === false && isFatalEnvFailure(undefined) === false, '非字符串入参不抛错');

/* ---------------- 2.55) 基线文本排除（2026-11-08 图文/视频误判修复） ----------------
 *
 * 背景：微博视频页默认显示「请进行内容声明（必填）」，而 REJECTED_RE 含「必填」。
 * 提交后 2.5s 采样时表单还没消失 → 已发布的稿子被判"发布被拒"。
 * 修法不是删词表（真实校验提示必须留住），而是点发布前抓一次基线，
 * 采样时把"基线里也有的片段"当静态表单文案排除。
 */

console.log('\n[2.55] 基线文本排除 classifyPublishText(text, { baselineText })');

// 1) 静态「必填」被基线排除：页面上只有静态必填提示 + 成功文案 → 应判 success
{
  const baseline = '发布视频\n标题\n简介\n请进行内容声明（必填）\n发布';
  const text = '发布视频\n标题\n简介\n请进行内容声明（必填）\n发布成功\n返回首页';
  const r = classifyPublishText(text, { baselineText: baseline });
  ok(r.state === 'success' && r.matched === '发布成功',
    '静态「必填」被基线排除 → 不被误判成 rejected', r);
  // 只有静态必填、没有任何成功文案时，不能凭静态文案判失败
  const onlyStatic = classifyPublishText(baseline, { baselineText: baseline });
  ok(onlyStatic.state === 'unknown',
    '整页都是基线文案时 → unknown（不判 rejected）', onlyStatic);
}

// 2) 提交后新出现的「标题不能为空」仍判 rejected（真实表单校验必须抓住）
{
  const baseline = '发布视频\n标题\n简介\n请进行内容声明（必填）';
  const text = baseline + '\n标题不能为空';
  const r = classifyPublishText(text, { baselineText: baseline });
  ok(r.state === 'rejected' && r.matched === '不能为空',
    '新出现的「标题不能为空」仍判 rejected', r);
  // 基线里的静态「必填」不能把同一类别里的新证据一起吞掉
  ok(r.matched !== '必填', '命中的是新证据而不是静态的「必填」', r.matched);
}

// 3) 成功文案不受影响：带基线时 success / reviewing 的判定与片段都不变
{
  const baseline = '创作中心\n内容管理\n已发布的视频\n请上传封面';
  const cases = [
    ['发布成功', 'success', '发布成功'],
    ['提交成功，正在审核', 'success', '提交成功'],
    ['作品审核中，请耐心等待', 'reviewing', '审核中'],
  ];
  for (const [t, st, frag] of cases) {
    const r = classifyPublishText(t + '\n' + baseline, { baselineText: baseline });
    ok(r.state === st && r.matched === frag,
      '带基线时成功文案判定不变：「' + t + '」→ ' + st + ' / ' + frag, r);
  }
  // 基线里就有「已发布」（历史作品列表）时，不能靠它把结果判成功
  const fromBaselineOnly = classifyPublishText(baseline, { baselineText: baseline });
  ok(fromBaselineOnly.state === 'unknown',
    '只命中基线里的「已发布」→ unknown（历史列表不算本次发布证据）', fromBaselineOnly);
}

// 4) 不传 baselineText 时行为与改造前完全一致（旧断言已在上面的 CASES 里全量回归）
{
  const text = '请进行内容声明（必填）\n发布成功';
  const withOut = classifyPublishText(text);
  const withEmpty = classifyPublishText(text, { baselineText: '' });
  ok(withOut.state === 'rejected' && withOut.matched === '必填',
    '不传 baseline 时旧行为不变（静态必填照旧判 rejected）', withOut);
  ok(withEmpty.state === withOut.state && withEmpty.matched === withOut.matched,
    'baselineText 传空字符串等价于不传', withEmpty);
  // 兼容旧调用方式：第二参数传 undefined / 非对象都不该抛错
  let threw = false;
  try {
    classifyPublishText(text, undefined);
    classifyPublishText(text, null);
  } catch (e) {
    threw = true;
  }
  ok(!threw, 'baseline 参数缺省/为 null 时不抛错');
}

/* ---------------- 3) 导出与语法 ---------------- */

console.log('\n[3] lib/publish.js 导出与语法');

ok(typeof runJob === 'function', '导出 runJob');
ok(typeof classifyPublishText === 'function', '导出 classifyPublishText');
ok(
  PARSE_MODE && PARSE_MODE.PREVIEW === 'preview' && PARSE_MODE.FILL === 'fill' && PARSE_MODE.SUBMIT === 'submit',
  'PARSE_MODE 取值未被改动（preview / fill / submit）',
  PARSE_MODE
);

const check = spawnSync(process.execPath, ['--check', PUBLISH], { encoding: 'utf8' });
ok(check.status === 0, 'node --check lib/publish.js 通过', (check.stderr || '').trim().slice(0, 300));

// require 两次应命中缓存、返回同一对象
const again = require(PUBLISH);
ok(again === require(PUBLISH) && again.classifyPublishText === classifyPublishText, '重复 require 返回同一模块实例');

// require 不应拉起浏览器：分发引擎只有显式调用 runJob/browser.open 才会启进程
let sessions = -1;
try {
  sessions = require(path.join(ROOT, 'lib', 'browser.js')).sessions.size;
} catch (e) {
  sessions = -1;
}
ok(sessions === 0, 'require 后没有存活的浏览器会话（无副作用）', sessions);

// 启动任务需要 jobId，不存在的 id 必须走拒绝分支而不是静默跑起来（更不会启浏览器）
(async () => {
  let rejected = false;
  try {
    await runJob('__not_exists__');
  } catch (e) {
    rejected = /任务不存在/.test(String(e && e.message));
  }
  ok(rejected, 'runJob 传入不存在的 jobId 会报「任务不存在」（不会误启浏览器）');

  /* ---------------- 汇总 ---------------- */

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (fail > 0) process.exitCode = 1;
})();
