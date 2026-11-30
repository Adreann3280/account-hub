'use strict';
/**
 * 「发布后自动核验」回归测试（纯本地，不启浏览器、不碰真实数据）
 *
 * 要证明的事：
 *   1) 匹配规则只认唯一命中：旧作品、时间窗外、已被别的条目占用、多条候选，一律不算
 *   2) 只有 submit 模式 + 点过发布 + 有标题，才会被登记为待核验（fill/preview 永不自动确认）
 *   3) 核验命中就自动收口成 success（source=auto），作品链接一并回填，任务级状态跟着收敛
 *   4) 没命中只退避重试，绝不误标成功；到上限转为 exhausted 交回人工
 *
 * 用法： node scripts/test-auto-confirm.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.AH_DATA_DIR) {
  process.env.AH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-auto-confirm-'));
}

const store = require('../lib/store');
const auto = require('../lib/auto-confirm');

let pass = 0;
const ok = (msg) => { pass += 1; console.log('PASS ' + pass + ': ' + msg); };

const acc = store.createAccount({ platform: 'douyin', nickname: '', platformProfile: null });
const submittedAt = new Date().toISOString();
const post = { extId: 'new-post', title: '自动核验测试作品', publishedAt: submittedAt };

function makeJob(opts = {}) {
  return store.createJob({
    mode: opts.mode || 'submit',
    status: opts.status || 'finished',
    contentType: 'video',
    content: { title: opts.title || '自动核验测试作品' },
    items: [{
      accountId: acc.id,
      platform: 'douyin',
      accountName: '测试号',
      status: opts.itemStatus || 'need_confirm',
    }],
  });
}

function stateOf(item) {
  return Object.assign({}, item.autoConfirm);
}

(async () => {
  /* ---------- 1) 纯匹配规则 ---------- */
  const sample = { submittedAt, expectedTexts: ['自动核验测试作品'], knownExtIds: ['old-post'] };
  assert.equal(auto.matchContent([{ ...post, extId: 'old-post' }], sample), null);
  assert.equal(auto.matchContent([{ ...post, publishedAt: new Date(Date.now() - 3600000).toISOString() }], sample), null);
  assert.equal(auto.matchContent([post, { ...post, extId: 'another' }], sample), null);
  assert.equal(auto.matchContent([post], sample, new Set(['new-post'])), null);
  assert.equal(auto.matchContent([post], sample).extId, 'new-post');
  assert.equal(auto.matchContent([{ ...post, title: '完全不同的标题' }], sample), null);
  ok('只认唯一命中：旧作品 / 时间窗外 / 多候选 / 已被占用 / 标题不符 全部排除');

  // 平台会截断长标题：>=20 字的标题允许前 20 字前缀相等
  const longTitle = '这是一个非常非常长的标题用于测试平台截断行为是否被正确识别';
  assert.equal(auto.titleMatches(longTitle.slice(0, 20) + '…', [longTitle]), true);
  assert.equal(auto.titleMatches('短标题', ['短标题']), true);
  assert.equal(auto.titleMatches('短', ['短标题']), false);
  ok('长标题按前 20 字前缀核对；短标题必须全等');

  /* ---------- 2) 登记规则 ---------- */
  const filler = makeJob({ mode: 'fill' });
  assert.equal(auto.register(filler, filler.items[0], { submittedAt, expectedTexts: ['自动核验测试作品'] }), false);
  const previewer = makeJob({ mode: 'preview' });
  assert.equal(auto.register(previewer, previewer.items[0], { submittedAt, expectedTexts: ['自动核验测试作品'] }), false);
  const noTitle = makeJob({ title: '' });
  assert.equal(auto.register(noTitle, noTitle.items[0], { submittedAt, expectedTexts: [] }), false);
  const job = makeJob();
  assert.equal(auto.register(job, job.items[0], { submittedAt, expectedTexts: ['自动核验测试作品'], knownExtIds: ['old-post'] }), true);
  assert.equal(job.items[0].autoConfirm.status, 'pending');
  assert.deepEqual(job.items[0].autoConfirm.knownExtIds, ['old-post']);
  ok('只有 submit + 有标题才登记；fill/preview 永不自动确认');

  /* ---------- 3) 命中即自动收口 ---------- */
  job.items[0].autoConfirm.nextAttemptAt = 0;
  let looks = 0;
  await auto.tick({ lookup: async () => { looks += 1; return { content: { ...post, shareUrl: 'https://v.douyin.com/test' } }; } });
  assert.equal(looks, 1);
  assert.equal(job.items[0].status, 'success');
  assert.equal(job.items[0].confirmSource, 'auto');
  assert.equal(job.items[0].publishedExtId, 'new-post');
  assert.equal(job.items[0].shareUrl, 'https://v.douyin.com/test');
  assert.equal(job.items[0].autoConfirm.status, 'pending', '状态未明示公开时继续后台跟踪');
  /* 作品列表里出现这条记录、但平台没给状态字段 —— 只能证明"平台收下了"，
   * 证明不了"公开可见"。所以结论是 submitted + 一句如实的话，不是"已发布"。
   * 这条断言是被改的语义本身：旧实现在这里硬写 platformStatus:'success'，
   * 前端会把它显示成「已发布」，而实际可能还在审核。 */
  assert.equal(job.items[0].platformStatus, 'submitted');
  assert.equal(job.items[0].executionStatus, 'completed');
  assert.match(job.items[0].message, /已提交，作品状态未明示公开/);
  assert.equal(job.items[0].message.includes('已发布'), false, '没有公开可见证据时不许出现「已发布」');
  assert.equal(store.getJob(job.id).status, 'finished');
  ok('作品列表命中即自动确认为成功，链接回填，任务状态收敛为已结束');

  // 已成功的条目不会再被处理
  await auto.tick({ lookup: async () => { looks += 1; return { content: post }; } });
  assert.equal(looks, 1);
  ok('已收口的条目不会重复核验');

  /* ---------- 4) 未命中：退避重试，不误标 ---------- */
  const miss = makeJob({ title: '还没出现的作品' });
  auto.register(miss, miss.items[0], { submittedAt, expectedTexts: ['还没出现的作品'] });
  miss.items[0].autoConfirm.nextAttemptAt = 0;
  await auto.tick({ lookup: async () => ({ content: null }) });
  assert.equal(miss.items[0].status, 'need_confirm');
  assert.equal(miss.items[0].autoConfirm.status, 'pending');
  assert.equal(miss.items[0].autoConfirm.attempts, 1);
  assert.ok(miss.items[0].autoConfirm.nextAttemptAt > Date.now());
  assert.match(miss.items[0].autoConfirm.error, /还没出现/);
  ok('未命中不改变条目状态，只累加次数并退避');

  // 到上限转 exhausted，把决定权交回人工
  const dead = makeJob({ title: '一直查不到的作品' });
  auto.register(dead, dead.items[0], { submittedAt, expectedTexts: ['一直查不到的作品'] });
  dead.items[0].autoConfirm.nextAttemptAt = 0;
  dead.items[0].autoConfirm.attempts = 6; // 下一次就是第 7 次（上限）
  await auto.tick({ lookup: async () => ({ content: null }) });
  assert.equal(dead.items[0].status, 'need_confirm');
  assert.equal(dead.items[0].autoConfirm.status, 'exhausted');
  assert.equal(dead.items[0].autoConfirm.nextAttemptAt, null);
  ok('达到重试上限后转为 exhausted，保留待确认交回人工');

  /* ---------- 5) 平台不支持采集：一次就放弃 ---------- */
  const unsupported = makeJob({ title: '无法核验的作品' });
  auto.register(unsupported, unsupported.items[0], { submittedAt, expectedTexts: ['无法核验的作品'] });
  unsupported.items[0].autoConfirm.nextAttemptAt = 0;
  await auto.tick({ lookup: async () => { throw Object.assign(new Error('该平台尚未接入作品采集，无法自动核验'), { permanent: true }); } });
  assert.equal(unsupported.items[0].autoConfirm.status, 'exhausted');
  assert.equal(unsupported.items[0].status, 'need_confirm');
  ok('平台没有采集适配器时一次即放弃，不制造无意义的轮询');

  /* ---------- 6) 分发进行中不动浏览器 ---------- */
  const busyJob = makeJob({ title: '分发中的作品' });
  auto.register(busyJob, busyJob.items[0], { submittedAt, expectedTexts: ['分发中的作品'] });
  busyJob.items[0].autoConfirm.nextAttemptAt = 0;
  busyJob.status = 'running';
  let ran = 0;
  await auto.tick({ lookup: async () => { ran += 1; return { content: post }; } });
  assert.equal(ran, 0);
  busyJob.status = 'finished';
  ok('有任务正在执行时整轮跳过，不和执行器抢同一个账号 profile');

  console.log('\n全部通过：' + pass + ' 项');
  store.flush();
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
