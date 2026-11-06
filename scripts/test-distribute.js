'use strict';
/**
 * 一键分发链路集成测试（不会真正发布任何内容）
 *
 *  1. 平台识别        POST /api/accounts/detect
 *  2. 内容适配预览    POST /api/distribute/preview
 *  3. 任务执行(preview 模式) POST /api/distribute/run → GET /api/jobs/:id 轮询
 *
 * 用法： node scripts/test-distribute.js [accountId]
 */
const fs = require('fs');
const path = require('path');

// 绝不默认打生产实例：5178 是用户正在使用的服务，此脚本会读真实账号、往真实库建任务。
// 必须显式给 AH_BASE（与 test-csv-options.js 的守卫保持一致，宁可拒绝也不误伤）。
const BASE = process.env.AH_BASE || '';
if (!BASE) {
  throw new Error('Set AH_BASE to a disposable instance; refusing to target the production port 5178');
}
const SAMPLES = path.join(__dirname, '..', 'data', 'samples');

let pass = 0;
let fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) {
    pass++;
    console.log('  ✓ ' + msg);
  } else {
    fail++;
    console.log('  ✗ ' + msg + (extra ? '  → ' + JSON.stringify(extra) : ''));
  }
};

async function jget(p) {
  const r = await fetch(BASE + p);
  return r.json();
}

async function jpost(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return r.json();
}

function fileBlob(name) {
  const p = path.join(SAMPLES, name);
  const buf = fs.readFileSync(p);
  return new Blob([buf]);
}

(async () => {
  console.log('\n[0] 服务与账号');
  const accRes = await jget('/api/accounts');
  const accounts = (accRes.accounts || []).filter((a) => a.platform);
  ok(accounts.length > 0, `账号数 ${accounts.length}`);
  let target = process.argv[2] ? accounts.find((a) => a.id === process.argv[2]) : accounts[0];
  ok(!!target, `目标账号：${target ? target.nickname + ' / ' + target.platform : '无'}`);
  if (!target) return finish();

  console.log('\n[1] 平台识别');
  for (const [text, expect] of [
    ['小红书：Lulu穿搭笔记', 'xiaohongshu'],
    ['抖音 小鹿的日常', 'douyin'],
    ['https://v.douyin.com/iRxAbcd/', 'douyin'],
    ['随便一个名字', null],
  ]) {
    const r = await jpost('/api/accounts/detect', { text });
    ok(r.ok && r.platform === expect, `「${text}」→ ${r.platform || '未识别'}${r.name ? ' / ' + r.name : ''}`);
  }

  console.log('\n[2] 内容适配预览');
  const fd = new FormData();
  fd.append('video', fileBlob('test-vertical.mp4'), 'test-vertical.mp4');
  fd.append('cover', fileBlob('cover-3x4.png'), 'cover-3x4.png');
  fd.append('title', '实习生管36个账号是什么体验');
  fd.append('desc', '三个人的小团队，一天要发 40 条内容。自动化之后我终于能按时下班了。');
  fd.append('topics', '自媒体,矩阵运营,效率工具');
  fd.append('accountIds', JSON.stringify(accounts.map((a) => a.id)));
  const prev = await (await fetch(BASE + '/api/distribute/preview', { method: 'POST', body: fd })).json();
  ok(prev.ok === true, '预览接口返回 ok');
  ok(Array.isArray(prev.items) && prev.items.length === accounts.length, `返回 ${prev.items && prev.items.length} 个平台适配结果`);
  for (const it of prev.items || []) {
    const w = (it.warnings || []).map((x) => x.level).join(',');
    console.log(
      `    · ${it.platformName.padEnd(6)} 标题${String(it.charCount && it.charCount.title).padStart(3)}/${(it.title || '').length} 字` +
        ` | 正文${String(it.charCount && it.charCount.desc).padStart(4)} 字 | 封面 ${it.cover && it.cover.ratio}` +
        ` | ${it.blocked ? '将跳过' : '可分发'}${w ? ' | ' + w : ''}`
    );
  }
  ok((prev.items || []).every((i) => i.title !== undefined && i.desc !== undefined), '每项都含适配后的标题与正文');

  /* 目标账号要换成"素材规格真的能过"的那个：
   * 样例封面是 3:4，微博只收 16:9 / 1:1，用微博当目标会被 422 拦在门外。
   * 这不是流水线的问题，是样例素材与平台规格不匹配，所以按实际校验结果挑一个能跑的。 */
  const runnable = (prev.items || []).find((it) => !(it.mediaErrors || []).length && !it.blocked);
  if (runnable && runnable.accountId !== target.id) {
    console.log(`    · 目标账号改为 ${runnable.platformName}（样例素材对 ${target.platform} 规格不符）`);
    target = accounts.find((a) => a.id === runnable.accountId) || target;
  }

  console.log('\n[3] 任务执行（preview 模式，不发布）');
  const fd2 = new FormData();
  fd2.append('video', fileBlob('test-vertical.mp4'), 'test-vertical.mp4');
  fd2.append('cover', fileBlob('cover-3x4.png'), 'cover-3x4.png');
  fd2.append('title', '实习生管36个账号是什么体验');
  fd2.append('desc', '集成测试内容，不会真正发布。');
  fd2.append('topics', '测试');
  fd2.append('accountIds', JSON.stringify([target.id]));
  fd2.append('mode', 'preview');
  const run = await (await fetch(BASE + '/api/distribute/run', { method: 'POST', body: fd2 })).json();
  ok(run.ok && !!run.jobId, `任务已创建：${run.jobId}`);

  let job = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const r = await jget('/api/jobs/' + run.jobId);
    job = r.job;
    if (job && job.status === 'finished') break;
  }
  ok(job && job.status === 'finished', `任务状态：${job && job.status}`);
  const item = job && job.items && job.items[0];
  ok(!!item, '任务含目标平台条目');
  if (item) {
    ok(['need_confirm', 'success', 'failed', 'skipped'].includes(item.status), `条目状态：${item.status}`);
    ok(Array.isArray(item.steps) && item.steps.length > 0, `记录 ${item.steps && item.steps.length} 个步骤`);
    (item.steps || []).forEach((s) => console.log(`      ${s.ok ? '✓' : '✗'} ${s.name}：${s.detail || ''}`));
    console.log('      说明：' + item.message);
    if (item.screenshot) {
      const sp = path.join(__dirname, '..', item.screenshot);
      ok(fs.existsSync(sp), '已生成截图 ' + item.screenshot);
    }
  }

  console.log('\n[4] 任务历史');
  const list = await jget('/api/jobs');
  ok(Array.isArray(list.jobs) && list.jobs.length > 0, `历史任务 ${list.jobs && list.jobs.length} 条`);
  if (list.jobs && list.jobs[0]) {
    const c = list.jobs[0].counts;
    ok(c && typeof c.total === 'number', `计数：总${c && c.total} 成功${c && c.success} 待确认${c && c.need_confirm} 失败${c && c.failed}`);
  }

  finish();
})().catch((e) => {
  console.error('集成测试异常：', e.message);
  process.exitCode = 1;
});

function finish() {
  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
  if (fail) process.exitCode = 1;
}
