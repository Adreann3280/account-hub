'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseScheduledAt } = require('../lib/schedule-time');
const now = Date.parse('2026-11-03T00:00:00Z');
assert.equal(parseScheduledAt('', now), null);
assert.equal(parseScheduledAt('2026-11-04T09:30', now), '2026-11-04T01:30:00.000Z');
assert.equal(parseScheduledAt('2026-11-04T09:30:00+08:00', now), '2026-11-04T01:30:00.000Z');
assert.equal(parseScheduledAt('2026-11-04T01:30:00Z', now), '2026-11-04T01:30:00.000Z');
for (const invalid of ['2026-02-30T09:00', '2026-11-04T25:00', 'garbage', '2026-11-03T08:00', '2026-11-03T08:00:05', '2026-11-04T01:30+15:00']) assert.throws(() => parseScheduledAt(invalid, now));
const jobs = ['video', 'imageText', 'article'].map(contentType => ({ id: contentType, contentType, status: 'scheduled' }));
jobs.push({ id: 'legacy-article', content: { contentType: 'article' }, status: 'scheduled' });
const calls = [];
const dependencies = { './store': { listDueJobs: () => jobs, updateJob(id, patch) { Object.assign(jobs.find(j => j.id === id), patch); }, addLog() {} },
  './publish': { runJob: async id => calls.push(['video', id]) }, './publish-image': { runImageJob: async id => calls.push(['imageText', id]) },
  './publish-article': { runArticleJob: async id => calls.push(['article', id]) } };
const sandbox = { module: { exports: {} }, console, require(id) { if (!dependencies[id]) throw Error(id); return dependencies[id]; } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/scheduler.js'), 'utf8'), sandbox);
(async () => {
  await sandbox.module.exports.tick();
  assert.deepEqual(calls, [['video', 'video'], ['imageText', 'imageText'], ['article', 'article'], ['article', 'legacy-article']]);
  assert.ok(jobs.every(j => j.status === 'pending'));
  // Execute the actual HTTP handler against a memory-only store; never run its queued runner.
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf("app.post('/api/distribute/run'");
  const end = source.indexOf('\n}));', start) + 6;
  let handler; const created = [], queued = [];
  const context = { app: { post: (_, middleware, fn) => { handler = fn; } }, uploadFields() {}, wrap: fn => fn,
    parseAccountIds: raw => JSON.parse(raw), parseOverrides: () => ({}), parseTopicsInput: () => [],
    // server.js 只截取路由片段，模块级小工具要手动注入
    normalizeDeclaration: (raw) => (raw == null ? '' : String(raw).trim()),
    // 版权归一化：路由新增的 normalizeCopyright（server.js:1534 的真实现）不在片段里，
    // 语义照抄 —— 只有「非原创」保持原样，其余（含空值）都算原创。
    normalizeCopyright: (raw) => (String(raw == null ? '' : raw).trim() === '非原创' ? '非原创' : '原创'),
    platformSync: { checking: () => false, plan: () => ({ covered: [], conflicts: [] }), assertPlan() {} },
    pickFile: () => null, pickFiles: () => [], fileInfo: () => null,
    getPlatform: () => ({ id: 'toutiao', name: '今日头条' }), accountDisplayName: () => '模拟账号',
    CONTENT_TYPE_LABELS: { article: '文章' }, supportsContentType: () => true,
    requestArticleBlocks: () => null,
    // 分步断点：路由里用 publishStages.normalizeBreakAt 做白名单校验，注入真实现（纯逻辑）
    publishStages: require('../lib/publish-stages'),
    /* 路由新增的三项目标语义依赖（executionMode / goal / 平台能力闸）。
     * server.js 里是模块级 require，vm 只截取路由片段拿不到，必须手动注入。
     * 注入真实现而不是桩：这里要验的正是"新参数不影响定时路由"这个行为。 */
    jobStatus: require('../lib/job-status'),
    jobCheckpoint: require('../lib/job-checkpoint'),
    platformCapability: require('../lib/platform-capability'),
    /* 文章封面闸门（工作区里已有的并行改动，依赖 mediaSpec/pickFile 一整条链）。
     * 本用例只验定时解析与执行器路由，封面校验由 test-article-cover-flow.js 覆盖，
     * 这里桩成"没有封面问题"，避免为了跑通一条路由把半个 server.js 都搬进沙箱。 */
    articleCoversForRequest: () => ({}),
    articleCoverErrors: () => [],
    store: { getAccount: () => ({ platform: 'toutiao' }), createJob: data => { const job = { ...data, id: 'fixture-' + created.length }; created.push(job); return job; } },
    require: id => {
      if (id === './lib/schedule-time') return { parseScheduledAt };
      if (id === './lib/browser-display') return require('../lib/browser-display');
      return { runArticleJob() {} };
    },
    runJob() {}, setImmediate: fn => queued.push(fn), console };
  vm.runInNewContext(source.slice(start, end), context);
  async function request(scheduledAt, executionMode) {
    const response = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handler({ body: { accountIds: '["fixture"]', contentType: 'article', title: '测试标题', desc: '测试正文', scheduledAt, executionMode } }, response);
    return response;
  }
  assert.equal((await request('2020-01-01T09:00')).code, 400);
  assert.equal((await request('invalid')).code, 400);
  assert.equal(created.length, 0); assert.equal(queued.length, 0, 'invalid schedule must never start immediately');
  const future = await request('2099-01-01T09:00');
  assert.equal(future.body.scheduledAt, '2099-01-01T01:00:00.000Z');
  assert.equal(created[0].status, 'scheduled'); assert.equal(queued.length, 0);
  assert.equal(created[0].executionMode, 'virtual-display');
  assert.equal((await request('')).code, 200); assert.equal(queued.length, 1);
  assert.equal((await request('2099-01-01T09:00', 'headless')).body.executionMode, 'virtual-display');
  assert.equal((await request('2099-01-01T09:00', 'headed')).body.executionMode, 'headed');
  assert.equal((await request('2099-01-01T09:00', 'invalid')).code, 400);
  console.log('PASS: Beijing-time parsing, invalid/past schedule rejection, correct video/image/article runner routing. No live jobs.');
})().catch(error => { console.error(error); process.exitCode = 1; });
