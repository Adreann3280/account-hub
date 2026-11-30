'use strict';
/**
 * 星车场直播「公告一键识别」的时间解析回归。
 *
 * 被测代码是 public/xccqc-live.html 里的 inline parseAnnounce，用 /* PARSE-START / PARSE-END *\/ 标记
 * 切出纯函数段后 new Function 求值 —— 与页面跑的是同一份源码，不存在"测试副本漂移"。
 *
 * 覆盖的错例都是 2026-11-12 真实修过的：
 *   1. 全角冒号/数字（中文输入法默认输出）整段识别不出
 *   2. 「11月13号」这类口语写法识别不出
 *   3. 「直播时间：18:00-21:00」+ 上文「素材上传：11月10日」→ 静默拼成 11月10日 18:00（错时间）
 *   4. 「23:00 - 11月14日 02:30」跨日写法 → 退回"开始+2小时"，结束时间凭空错
 *   5. 12 月发次年 1 月公告 → 年份取当年，变成过去时间
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'xccqc-live.html'), 'utf8');
const start = html.indexOf('function parseAnnounce');
const end = html.indexOf('/* PARSE-END */');
assert.ok(start > 0 && end > start, 'xccqc-live.html 里找不到 PARSE 段标记');
const parseAnnounce = new Function(html.slice(start, end) + '\nreturn parseAnnounce;')();

const NOW = new Date();
const CUR = NOW.getFullYear();

/** 断言时间：带年份的用例逐字比对；不带年份的只比对 MM-DDTHH:mm 并检查年份在 {今年, 明年} 里 */
function expectTime(text, startWant, endWant) {
  const r = parseAnnounce(text);
  assert.equal(r.found.time, true, '应该识别出直播时间：' + text);
  assert.equal(r.start, startWant, '开播时间不对：' + text);
  assert.equal(r.end, endWant, '结束时间不对：' + text);
  return r;
}

/* ---------- 1. 基本写法 ---------- */
expectTime('直播主题：A\n直播时间：2026年11月13日 18:00-21:00', '2026-11-13T18:00', '2026-11-13T21:00');
expectTime('直播主题：A\n直播时间：2026-11-13 18:00 至 21:00', '2026-11-13T18:00', '2026-11-13T21:00');
expectTime('直播主题：A\n直播时间：2026.11.13 18:00~21:00', '2026-11-13T18:00', '2026-11-13T21:00');

/* ---------- 2. 全角（中文输入法默认输出，以前整段识别不出） ---------- */
expectTime('直播主题：A\n直播时间：2026年11月13日 18：00-21：00', '2026-11-13T18:00', '2026-11-13T21:00');
expectTime('直播主题：A\n直播时间：２０２６年１１月１３日 １８：００-２１：００', '2026-11-13T18:00', '2026-11-13T21:00');

/* ---------- 3. 「号」而不是「日」 ---------- */
expectTime('直播主题：A\n直播时间：2026年11月13号 18:00-21:00', '2026-11-13T18:00', '2026-11-13T21:00');

/* ---------- 4. 跨日写法：end 的日期必须跟着写 ---------- */
expectTime('直播主题：A\n直播时间：2026年11月13日 23:00 - 11月14日 02:30', '2026-11-13T23:00', '2026-11-14T02:30');
expectTime('直播主题：A\n直播时间：2026年11月13日 23:00-次日01:00', '2026-11-13T23:00', '2026-11-14T01:00');
// 没写次日但要跨零点：时间回绕自动 +1 天
expectTime('直播主题：A\n直播时间：2026年11月13日 23:00-01:00', '2026-11-13T23:00', '2026-11-14T01:00');

/* ---------- 5. 日期和时间分两行写 ---------- */
expectTime('直播主题：A\n直播时间：2026年11月13日\n18:00-21:00', '2026-11-13T18:00', '2026-11-13T21:00');

/* ---------- 6. 备注里的时间不许抢戏 ---------- */
expectTime('直播主题：A\n直播时间：2026年11月13日 18:00-21:00\n备注：请于17:30进场，12月1日复盘',
  '2026-11-13T18:00', '2026-11-13T21:00');

/* ---------- 7. 拉流时间不许被当成直播时间 ---------- */
{
  const r = parseAnnounce('直播主题：A\n拉流时间：2026年11月13日 17:30-17:50\n主路地址：rtmp://a/b');
  assert.equal(r.found.time, false, '只有拉流时间的公告不该填直播时间');
}

/* ---------- 7.1 口径：直播时间只取「正式直播」那一场 ---------- */
// 彩排写在前面也不许抢戏（旧实现按关键词位置选行，会把彩排时间当开播时间）
expectTime([
  '直播主题：A',
  '彩排直播时间：2026年11月12日 15:00-16:00',
  '正式直播时间：2026年11月13日 18:00-21:00',
].join('\n'), '2026-11-13T18:00', '2026-11-13T21:00');

// 普通「直播时间」与「正式直播时间」并存 → 正式优先
expectTime([
  '直播主题：A',
  '直播时间：2026年11月12日 10:00-11:00',
  '正式直播时间：2026年11月13日 18:00-21:00',
].join('\n'), '2026-11-13T18:00', '2026-11-13T21:00');

// 联排 / 预演 / 测试 同样属于非正式场次
for (const label of ['联排', '预演', '测试直播', '备播']) {
  const r = parseAnnounce('直播主题：A\n' + label + '时间：2026年11月12日 15:00-16:00\n正式直播时间：2026年11月13日 18:00-21:00');
  assert.equal(r.start, '2026-11-13T18:00', label + '时间不许被当成开播时间');
}

// 只剩非正式场次：不填，并且说明原因（不许拿彩排时间冒充正式直播）
{
  const r = parseAnnounce('直播主题：A\n彩排直播时间：2026年11月12日 15:00-16:00');
  assert.equal(r.found.time, false, '只有彩排时间时不该填开播时间');
  assert.equal(r.start, '');
  assert.match(r.timeNote, /非正式场次/);
}

// 非正式场次节的值行本身不含「彩排」二字，也要按节整体剔除
{
  const r = parseAnnounce([
    '直播主题：A',
    '彩排安排：2026年11月12日 15:00-16:00',
    '直播时间：18:00-21:00',
  ].join('\n'));
  assert.equal(r.found.time, false, '彩排节的日期不许被当作直播日期兜底');
  assert.match(r.timeNote, /没找到日期/);
}

/* ---------- 8. 只有时间没日期：宁可空着，也不许拿素材日期顶上 ---------- */
{
  const r = parseAnnounce('直播主题：A\n素材上传：2026年11月10日\n直播时间：18:00-21:00');
  assert.equal(r.found.time, false, '日期不在直播时间节里时不许猜（以前会填成 11月10日 18:00）');
  assert.match(r.timeNote, /没找到日期/);
  assert.equal(r.start, '');
}

/* ---------- 9. 全文只有一个合理日期时，允许兜底并提示 ---------- */
{
  const r = parseAnnounce('直播主题：2026年11月13日 AUDI DAY\n直播时间：18:00-21:00');
  assert.equal(r.start, '2026-11-13T18:00');
  assert.match(r.timeNote, /请核对/);
}

/* ---------- 10. 日期不唯一：不猜，明确要求手填 ---------- */
{
  const r = parseAnnounce('直播主题：A\n直播时间：18:00-21:00\n\n第一天：2026年11月12日\n第二天：2026年11月13日');
  assert.equal(r.found.time, false);
  assert.match(r.timeNote, /无法确定直播日期/);
}

/* ---------- 11. 年份：不带年时不能识别成过去 ---------- */
{
  const r = parseAnnounce('直播主题：A\n直播时间：11月13日 18:00-21:00');
  assert.equal(r.found.time, true);
  const year = Number(r.start.slice(0, 4));
  assert.ok(year === CUR || year === CUR + 1, '年份应为今年或明年，实际 ' + year);
  assert.equal(r.start.slice(4), '-11-13T18:00');
}

/* ---------- 12. 其它字段不受影响（回归非时间字段） ---------- */
{
  const r = parseAnnounce([
    '直播主题：魏牌二代蓝山全球首秀',
    '直播简介：第一行',
    '第二行',
    '直播时间：2026年11月13日 18:00-21:00',
    '拉流时间：2026年11月13日 17:30-17:50',
    '主路地址：rtmp://push.example.com/live/main',
    '备路地址：rtmp://push.example.com/live/backup',
    '直播素材：https://pan.baidu.com/s/abc 提取码：x1y2',
  ].join('\n'));
  assert.equal(r.title, '魏牌二代蓝山全球首秀');
  assert.equal(r.desc, '第一行\n第二行');
  assert.equal(r.pushUrl, 'rtmp://push.example.com/live/main');
  assert.equal(r.backupUrl, 'rtmp://push.example.com/live/backup');
  assert.equal(r.panCode, 'x1y2');
  assert.equal(r.start, '2026-11-13T18:00');
}

// 正式场次只给了开始时间，保留原有两小时默认时长，不能拿备注中的时间范围来拼。
expectTime('正式直播时间：2026年11月13日 18:30\n备注：工作人员提前到场\n17:00-18:00',
  '2026-11-13T18:30', '2026-11-13T20:30');

// 备用拉流标签不得抢占主路，正式直播时间后的网盘链接也不是流地址。
{
  const r = parseAnnounce('正式直播时间：2026年11月13日 18:30 https://pan.baidu.com/s/test\n备用拉流地址：rtmp://a/b');
  assert.equal(r.pushUrl, '');
  assert.equal(r.backupUrl, 'rtmp://a/b');
}

console.log('test-xccqc-announce: 公告时间识别全部通过');
