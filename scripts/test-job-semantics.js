'use strict';
/**
 * 「后台无头上传 + 自校验」语义回归（纯本地，不启浏览器、不碰真实数据）
 *
 * 这套改造把原来一个 `success` 承担的六种含义拆成了三个维度
 * （executionStatus / stage / platformStatus），最容易出的事不是崩溃，
 * 而是**有人图省事把某个维度又合并回去** —— 于是「审核中」重新显示成「已发布」。
 * 这个用例就是把这些语义钉住的钉子。要证明的事：
 *
 *   1) goal 词表：fill→upload、submit→submit；旧任务不会被当成新语义
 *   2) 平台状态：页面说「发布成功」只能算 submitted，作品公开可见才是 published
 *   3) 检查点：点过发布但结果不明 → 只许回查；平台已拒 → 禁止重发
 *   4) 校验报告：必需项缺失不能算通过；unverified 不等于 pass
 *   5) 脱敏：报告里不得出现 cookie / token / 长串登录态
 *   6) 账号租约：同账号串行、同 owner 重入不自锁、换持有者代次递增、TTL 会让位
 *   7) 严格无头：有头会话在跑时请求无头必须报错，不能"复用后仍显示无头"
 *   8) 平台能力表：没有草稿入口的平台不许标成支持；结构不支持的能力不能被验收记录翻成通过
 *
 * 用法： node scripts/test-job-semantics.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.AH_DATA_DIR) {
  process.env.AH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-job-semantics-'));
}

const status = require('../lib/job-status');
const validation = require('../lib/job-validation');
const checkpoint = require('../lib/job-checkpoint');
const lease = require('../lib/account-lease');
const capability = require('../lib/platform-capability');

let pass = 0;
const ok = (msg) => { pass += 1; console.log('PASS ' + pass + ': ' + msg); };

(async () => {
  /* ---------- 1) goal 词表 ---------- */
  assert.equal(status.normalizeGoal('preview'), 'preview');
  assert.equal(status.normalizeGoal('fill'), 'upload');
  assert.equal(status.normalizeGoal('confirm'), 'upload');
  assert.equal(status.normalizeGoal('submit'), 'submit');
  assert.equal(status.normalizeGoal('auto'), 'submit');
  assert.equal(status.normalizeGoal('胡说'), '');
  assert.equal(status.goalSubmits('upload'), false);
  assert.equal(status.goalSubmits('submit'), true);
  assert.equal(status.modeForGoal('upload'), 'fill', 'upload 在引擎里仍走 fill 分支，只是收口不同');
  // 旧任务没有 schemaVersion：绝不能因为它是 fill 就自动收口成"已完成"
  assert.equal(status.isGoalJob({ mode: 'fill' }), false);
  assert.equal(status.isGoalJob({ schemaVersion: 2, goal: 'upload' }), true);
  assert.equal(status.goalOf({ mode: 'fill' }), '', '旧任务不返回新 goal，执行行为保持原样');
  assert.equal(status.effectiveGoal({ mode: 'fill' }), 'upload', '展示口径可以折算');
  ok('goal 词表与新旧任务判定：旧 fill 任务不会被当成"已保存/已发布"');

  /* ---------- 2) 平台状态不许被抬升 ---------- */
  assert.equal(status.normalizePlatformStatus('success'), 'submitted',
    '旧数据的 success 可能只是页面文案，读成 published 就是误报');
  assert.equal(status.normalizePlatformStatus('published'), 'published');
  assert.equal(status.normalizePlatformStatus('乱写'), 'none');

  const reviewing = status.describeItem({ executionStatus: 'completed', platformStatus: 'reviewing' });
  assert.equal(reviewing.label, '提交完成 · 审核中');
  assert.equal(reviewing.label.includes('已发布'), false);
  const published = status.describeItem({ executionStatus: 'completed', platformStatus: 'published' });
  assert.equal(published.label, '已发布');
  const editorReady = status.describeItem({ executionStatus: 'completed', platformStatus: 'editor_ready' });
  assert.equal(editorReady.label, '已填好未提交');
  assert.match(editorReady.detail, /未持久化为平台草稿/, 'editor_ready 必须说清它不等于草稿');
  const unknown = status.describeItem({ executionStatus: 'blocked', platformStatus: 'submit_unknown' });
  assert.equal(unknown.label, '结果未明');
  assert.equal(unknown.tone, 'bad');

  assert.equal(status.platformWroteOut('reviewing'), true);
  assert.equal(status.platformWroteOut('submit_unknown'), true);
  assert.equal(status.platformWroteOut('editor_ready'), false, '填好但没提交 = 没写出去，可以安全重跑');
  ok('平台状态分层：审核中/已填好/结果未明 各有独立文案，不会被合并成"已发布"');

  /* ---------- 3) 检查点决策 ---------- */
  const job = { id: 'j1', goal: 'submit', mode: 'submit' };
  assert.equal(checkpoint.decideResume(job, { accountId: 'a1', status: 'running', platformStatus: 'none' }).action, 'retry');
  assert.equal(
    checkpoint.decideResume(job, {
      accountId: 'a1', status: 'need_confirm', platformStatus: 'submit_unknown',
      checkpoint: { submissionAttemptedAt: new Date().toISOString(), attempt: 1 },
    }).action,
    'recheck',
    '点过发布但结果不明 → 只能回查',
  );
  assert.equal(
    checkpoint.decideResume(job, { accountId: 'a1', status: 'failed', platformStatus: 'rejected' }).action,
    'forbid',
    '平台已拒 → 重发同一条大概率仍被拒',
  );
  assert.equal(
    checkpoint.decideResume(job, {
      accountId: 'a1', status: 'running', platformStatus: 'published', checkpoint: { platformContentId: 'x' },
    }).action,
    'done',
  );
  assert.equal(
    checkpoint.decideResume(job, { accountId: 'a1', status: 'success', platformStatus: 'success' }).action,
    'recheck',
    '旧数据记为成功但没有平台记录标识 → 仍需回查，不能直接当完成',
  );
  const resume = checkpoint.decideResume(job, {
    accountId: 'a1', status: 'failed', platformStatus: 'none', checkpoint: { lastVerifiedStage: 'cover' },
  });
  assert.equal(resume.action, 'resume');
  assert.equal(resume.fromStage, 'cover');

  // 代次：旧工作进程的回报不能覆盖新执行
  assert.equal(checkpoint.isStaleReport({ checkpoint: { generation: 3 } }, 2), true);
  assert.equal(checkpoint.isStaleReport({ checkpoint: { generation: 3 } }, 4), false);

  // 退避必须单调不减，否则"等审核"会退化成密集轮询
  const backoff = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => checkpoint.nextBackoffMs(n));
  for (let i = 1; i < backoff.length; i += 1) assert.ok(backoff[i] >= backoff[i - 1], '退避不得回退');
  assert.ok(backoff[0] >= 5000 && backoff[backoff.length - 1] <= 15 * 60 * 1000);
  ok('检查点决策：提交不明只回查、平台已拒禁止重发、旧成功缺证据仍回查、代次可丢弃陈旧回报');

  /* ---------- 4) 校验报告结论 ---------- */
  const r1 = validation.createReport({ jobId: 'j1', accountId: 'a1' });
  r1.pass('title', { label: '标题' });
  r1.pass('body', { label: '正文' });
  assert.equal(r1.summarize().verdict, 'pass');

  const r2 = validation.createReport({});
  r2.pass('title', { label: '标题' });
  r2.unverified('imgIdentity', { label: '图片身份', detail: '平台重编码，无映射证据' });
  assert.equal(r2.summarize().verdict, 'unverified', '没有证据 ≠ 通过');
  assert.match(r2.summarize().note, /图片身份/);

  const r3 = validation.createReport({});
  r3.pass('title', { label: '标题' });
  r3.pending('draftPersistence', { label: '草稿持久化' });
  assert.equal(r3.summarize().verdict, 'pending');

  const r4 = validation.createReport({});
  r4.fail('cover.landscape', { label: '横版封面' });
  assert.equal(r4.summarize().verdict, 'fail');
  assert.equal(r4.summarize().requiredMissing.length, 1);

  // 非必需项失败不阻断
  const r5 = validation.createReport({});
  r5.pass('title', { label: '标题' });
  r5.fail('images.order', { label: '图片顺序', required: false });
  assert.equal(r5.summarize().verdict, 'pass', '非必需项不该让整条任务卡住');

  // 同 key 覆盖：草稿项先 pending 后 pass（重开读回成功后就是这样）
  const r6 = validation.createReport({});
  r6.pending('draftPersistence', { label: '草稿持久化' });
  assert.equal(r6.summarize().verdict, 'pending');
  r6.pass('draftPersistence', { label: '草稿持久化' });
  assert.equal(r6.checks.length, 1, '同 key 必须覆盖，不能追加成两项');
  assert.equal(r6.summarize().verdict, 'pass', '覆盖后结论要跟着最后的结果走');
  // 反向：先 pass 后 fail 必须变 fail（不能让先到的那次一直占着）
  const r7 = validation.createReport({});
  r7.pass('cover.landscape', { label: '横版封面' });
  r7.fail('cover.landscape', { label: '横版封面' });
  assert.equal(r7.summarize().verdict, 'fail');
  ok('校验结论：必需项缺失不算通过、unverified 不算通过、非必需项不阻断、同 key 覆盖');

  /* ---------- 5) 报告脱敏 ---------- */
  assert.equal(validation.sanitizeUrl('https://x.com/p?access_token=SECRET&sig=abc&id=7'),
    'https://x.com/p?access_token=***&sig=***&id=7');
  assert.equal(validation.sanitizeUrl('https://x.com/p?id=7'), 'https://x.com/p?id=7');
  assert.match(validation.sanitizeText('Cookie: SESSION=abcdefgh'), /Cookie: \*\*\*/);
  assert.match(validation.sanitizeText('Authorization: Bearer abcdefghijklmn'), /authorization: \*\*\*/i);
  assert.match(validation.sanitizeText('proxy_password=hunter2'), /proxy_password=\*\*\*/);
  assert.equal(validation.sanitizeText('x'.repeat(200)).length <= 400, true, '超长文本必须截断');

  const secretReport = validation.createReport({ jobId: 'j' }).toJSON();
  assert.equal(JSON.stringify(secretReport).includes('SECRET'), false);

  const tainted = validation.redact({
    headers: { cookie: 'a=b', authorization: 'Bearer zzz' },
    url: 'https://x.com/a?token=leak',
    nested: { password: 'p@ss' },
  });
  assert.equal(tainted.headers.cookie, '***');
  assert.equal(tainted.headers.authorization, '***');
  assert.equal(tainted.nested.password, '***');
  assert.equal(JSON.stringify(tainted).includes('leak'), false);
  ok('报告脱敏：token/cookie/authorization/代理密码/长串登录态都不会进报告');

  /* ---------- 6) 账号租约 ---------- */
  lease._reset();
  const l1 = await lease.acquire('accA', { owner: 'job1' });
  assert.equal(l1.generation, 1);
  const l1b = await lease.acquire('accA', { owner: 'job1' });
  assert.equal(l1b.id, l1.id, '同 owner 重入必须复用同一把租约');
  assert.equal(l1b.generation, 1, '重入不递增代次');

  await assert.rejects(
    () => lease.acquire('accA', { owner: 'job2', waitMs: 120 }),
    (e) => e.code === 'LEASE_TIMEOUT' || e.code === 'LEASE_HELD',
  );
  lease.release(l1);
  const l2 = await lease.acquire('accA', { owner: 'job2' });
  assert.equal(l2.generation, 2, '换持有者必须递增代次');
  lease.release(l2);

  // 嵌套：内层退出不能把外层还在用的租约放掉
  await lease.withLease('accB', { owner: 'outer' }, async () => {
    await lease.withLease('accB', { owner: 'outer' }, async () => {});
    assert.equal(lease.isBusy('accB'), true, '内层退出后外层仍然持有');
  });
  assert.equal(lease.isBusy('accB'), false, '最外层退出才释放');

  // TTL 让位：进程崩溃 / 忘记 release 不能永久占死账号
  // 注：clampTtl 的下限是 1 秒，这里用下限值验证，别写成 300ms 又等 500ms 假通过
  await lease.acquire('accC', { owner: 'crashed', ttlMs: 1000 });
  assert.equal(lease.isBusy('accC'), true);
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(lease.isBusy('accC'), false, 'TTL 到期必须自动让位');

  // 等待队列先到先得
  const holder = await lease.acquire('accD', { owner: 'holder', ttlMs: 3000 });
  const w1 = lease.acquire('accD', { owner: 'w1', waitMs: 3000 });
  const w2 = lease.acquire('accD', { owner: 'w2', waitMs: 3000 });
  await new Promise((r) => setTimeout(r, 20));
  lease.release(holder);
  const g1 = await w1;
  assert.equal(g1.owner, 'w1');
  lease.release(g1);
  const g2 = await w2;
  assert.equal(g2.owner, 'w2');
  lease.release(g2);
  lease._reset();
  ok('账号租约：同账号串行、同 owner 重入不自锁、代次递增、TTL 让位、等待队列先到先得');

  /* ---------- 7) 严格无头不许静默降级 ---------- */
  const browser = require('../lib/browser');
  // 注入一个"有头会话正在跑"的假 session：openStrict 必须在启动浏览器之前就拒绝
  browser.sessions.set('acc-headed', {
    context: { pages: () => [{}, {}] },
    headless: false,
    startedAt: Date.now(),
    lastUsedAt: Date.now(),
  });
  await assert.rejects(
    () => browser.openStrict({ id: 'acc-headed', platform: 'douyin' }, { headless: true, owner: 'bg:1', waitMs: 0 }),
    (e) => e.code === 'HEADED_SESSION_ACTIVE',
    '有头会话在跑时请求无头，必须报错而不是复用后仍宣称无头',
  );
  browser.sessions.delete('acc-headed');

  const display = require('../lib/browser-display');
  const realTarget = display.target;
  display.target = async () => { throw Object.assign(Error('fixture display unavailable'), { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' }); };
  try {
    await assert.rejects(
      () => browser.openStrict({ id: 'acc-unavailable', platform: 'douyin' }, { background: true }),
      (e) => e.code === 'VIRTUAL_DISPLAY_UNAVAILABLE',
    );
    assert.equal(lease.isBusy('acc-unavailable'), false);
  } finally { display.target = realTarget; }
  lease._reset();
  ok('虚拟屏幕任务：人工窗口占用及显示器不可用均明确返回，并释放账号租约');

  /* ---------- 8) 平台能力表 ---------- */
  const rows = capability.table();
  assert.ok(rows.length > 20, '能力表应覆盖已声明的平台×内容类型组合');

  for (const row of rows) {
    assert.equal(row.capabilities.saveDraft, 'unsupported',
      row.platform + ' 被标成支持草稿，但当前没有任何平台实现保存草稿');
  }
  // 页面作品列表与接口列表都接入了查询，在线实测状态仍需分别记录。
  assert.equal(capability.of('sohu', 'video').capabilities.statusLookup, 'unverified');
  assert.equal(capability.of('kuaishou', 'video').capabilities.statusLookup, 'unverified');
  assert.equal(capability.of('douyin', 'video').capabilities.statusLookup, 'unverified');
  // 走 API 的平台不计入无头浏览器上传
  assert.equal(capability.of('xccqc', 'video').capabilities.headlessUpload, 'unsupported');
  // 不支持的内容类型整体不可用
  const badType = capability.of('channels', 'article');
  assert.equal(badType.supported, false);

  // 结构上不支持的能力，不能被一条写错的验收记录翻成"通过"
  const before = capability.of('douyin', 'video');
  assert.equal(before.capabilities.saveDraft, 'unsupported');
  const after = capability.record('douyin', 'video', {
    saveDraft: { state: 'pass', version: 'test', note: '手滑' },
  });
  assert.equal(after.capabilities.saveDraft, 'unsupported', '结构判定优先于验收记录');
  assert.match(after.notes.saveDraft || '', /以结构判定为准/);

  // 真实验收能把 unverified 提升成 pass
  const upgraded = capability.record('douyin', 'video', {
    headlessUpload: { state: 'pass', version: 'test-fixture', at: '2026-11-10T00:00:00.000Z' },
  });
  assert.equal(upgraded.capabilities.headlessUpload, 'pass');
  assert.equal(upgraded.acceptedAt.headlessUpload, '2026-11-10T00:00:00.000Z');
  capability.record('douyin', 'video', { headlessUpload: { state: 'unverified' } });
  ok('平台能力表：无草稿入口不许标支持、结构不支持不能被验收记录翻案、真验收可提升状态');

  /* ---------- 9) 后续修补：几条"看起来已完成、其实不确定"的漏洞 ---------- */
  // 9.1 意图已 settled 但平台状态为空 → 只能回查
  const settledNoFact = checkpoint.decideResume(job, {
    accountId: 'a1', status: 'success', platformStatus: 'none',
    checkpoint: { submissionAttemptedAt: new Date().toISOString(), submissionSettledAt: new Date().toISOString() },
  });
  assert.equal(settledNoFact.action, 'recheck',
    'settled 了却没记下平台说了什么，既不能 resume 也不能 retry');

  // 9.2 平台事实优先于执行状态：人工确认过的 submit_unknown 仍要显示"结果未明"
  const fakeDone = status.describeItem({ executionStatus: 'completed', platformStatus: 'submit_unknown' });
  assert.equal(fakeDone.label, '结果未明');
  const fakeRejected = status.describeItem({ executionStatus: 'completed', platformStatus: 'rejected' });
  assert.equal(fakeRejected.label, '未通过');

  // 9.3 内容库不许把 submitted 记成 published
  assert.equal(status.publicationStatusOf('published'), 'published');
  assert.equal(status.publicationStatusOf('reviewing'), 'reviewing');
  assert.equal(status.publicationStatusOf('submitted'), 'uploaded', '页面文案不能升级成已发布作品');
  assert.equal(status.publicationStatusOf('scheduled'), 'uploaded');
  assert.equal(status.publicationStatusOf('submit_unknown'), 'uploaded');
  assert.equal(status.publicationStatusOf('success'), 'uploaded', '旧值 success 也不算已发布');
  assert.equal(status.publicationStatusOf('rejected'), 'failed');

  // 9.4 必需项写 skip 不算通过
  const rSkip = validation.createReport({});
  rSkip.pass('title', { label: '标题' });
  rSkip.skip('body', { label: '正文', required: true });
  assert.equal(rSkip.summarize().verdict, 'unverified', '必需项 skip 等于没查，不能算满分通过');

  // 9.5 脱敏覆盖各平台真实 cookie 名与文本内嵌 URL
  const leaks = [
    ['SESSDATA=8f3a2b1c9d; bili_jct=9a8b7c6d5e', /SESSDATA=\*\*\*/],
    ['ct0=abc123def', /ct0=\*\*\*/],
    ['sessionid=998877665544332211aa', /sessionid=\*\*\*/],
    ['x-auth-token: 1234567890abcdef', /x-auth-token: \*\*\*/],
    ['proxy=http://user:p@ssw0rd@127.0.0.1:8080', /\*\*\*:\*\*\*@/],
    ['{"password":"hunter2"}', /"password":"\*\*\*"/],
    ['详见 https://x.com/a?token=SECRETVALUE&id=1', /token=\*\*\*/],
  ];
  for (const [input, expect] of leaks) {
    const out = validation.sanitizeText(input);
    assert.match(out, expect, '未脱敏：' + input + ' → ' + out);
  }
  assert.equal(validation.sanitizeText('详见 https://x.com/a?token=SECRETVALUE&id=1').includes('SECRETVALUE'), false);
  assert.equal(validation.sanitizeText('普通文本').indexOf('*') < 0, true, '不该误伤普通文本');
  ok('修补项：settled 无事实只回查、平台事实优先、submitted 不算已发布、必需项 skip 不算过、cookie 名与内嵌 URL 全脱敏');

  console.log('\n全部通过：' + pass + ' 项');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
