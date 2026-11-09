'use strict';
// All dependencies are mocked. Never opens account profiles or calls live publishing APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
function load(file, dependencies, extra = {}) {
  const sandbox = { module: { exports: {} }, __dirname: path.dirname(path.join(root, file)), console,
    require(id) { if (!(id in dependencies)) throw new Error('Unexpected dependency: ' + id); return dependencies[id]; },
    setTimeout: fn => { queueMicrotask(fn); return 1; }, ...extra };
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
  return sandbox.module.exports;
}
function engineFixture(file, hooks = {}) {
  const jobs = new Map(), opened = [], closed = [];
  let fail = false, gate = null;
  const makePage = accountId => {
   if (hooks.makePage) return hooks.makePage(accountId);
   const el = {
    tagName: 'TEXTAREA', isContentEditable: false, multiple: true,
    id: '', name: '', className: '', parentElement: null,
    getAttribute: n => (n === 'accept' ? 'video/*' : null),
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 40 }),
   };
   const loc = {
    first() { return this; }, nth() { return this; }, count: async () => 1, isVisible: async () => true,
    evaluate: async fn => fn(el),
    fill: async text => { el.value = text; }, setInputFiles: async file => { if (hooks.upload) await hooks.upload(accountId, file); },
    click: async () => { if (hooks.click) return hooks.click(); throw new Error('Test must never click publish'); },
   };
   return { locator: () => loc, url: () => 'https://fixture.invalid/editor', waitForLoadState: async () => {}, waitForTimeout: async () => {},
    // 上传判据会扫页面文案：给一句"上传中"，让 waitUploadStarted 立刻成立（不靠计时器）
    frames: () => [{ evaluate: async () => hooks.pageText ? hooks.pageText() : 'Fixture 上传中 0.1MB/1.0MB' }],
    context: () => ({ newCDPSession: async () => { throw new Error('fixture: no cdp'); } }),
    title: async () => 'Fixture editor', evaluate: async () => hooks.mainText ? hooks.mainText() : 100, screenshot: async () => {} };
  };
  const browser = {
    async open(acc, options) {
      opened.push(options);
      if (gate) await gate;
      return { reused: opened.length > 1, page: makePage(acc.id) };
    },
    checkLogin: async () => { if (fail) throw new Error('Fixture page closed'); return { state: 'logged_in' }; },
    close: async id => { closed.push(id); return true; },
  };
  const rule = { url: 'https://fixture.invalid/editor', titleMax: 80, descMax: 2000,
    selectors: { title: ['title'], desc: ['body'], body: ['body'], video: ['file'], images: ['file'], submit: ['submit'] } };
  const platform = { id: hooks.platform || 'fixture', name: 'Fixture', publish: { ...rule, ...hooks.publish, imageText: rule, article: rule } };
  const store = { DATA_DIR: 'fixture', getJob: id => jobs.get(id), getAccount: id => ({ id, platform: 'fixture' }), listContents: () => [],
    updateJob: (id, patch) => Object.assign(jobs.get(id), patch),
    updateJobItem(id, accountId, patch) {
      const item = jobs.get(id).items.find(i => i.accountId === accountId);
      Object.assign(item, patch);
      if (hooks.updateItem) hooks.updateItem(id, accountId, patch);
      // 真实现返回被改的条目（找不到则 null）；桩返回 undefined 会让 updateItemOrWarn 误报告警
      return item || null;
    }, addLog() {}, flush() {} };
  const adapt = c => ({ ...c, blocked: false, warnings: [], topics: [], charCount: { title: c.title.length, desc: c.desc.length }, images: { count: 1 } });
  const engine = load(file, { fs: { existsSync: () => true, mkdirSync() {} }, path, './store': store, './browser': browser,
    './cover-upload': { markVideoInput: async () => {}, ...hooks.coverUpload },
    './cover-derive': { deriveCover: async source => ({ path: source, derived: false, reason: 'fixture cover' }) },
    './publish-entry': { enterPublishPage: async () => ({ ok: true, via: 'fixture' }), routeMatches: () => true },
    './declaration': { fillDeclaration: async () => ({ found: false, ok: true, detail: 'fixture' }) },
    './article-images': { findArticleBody: async page => page.locator('body'),
      insertArticleImages: async (page, body, images) => ({ ok: true, inserted: images.length, detail: 'fixture body images inserted' }),
      verifyArticleImages: async () => ({ ok: true, detail: 'fixture body images verified' }) },
    // 平台必选项钩子（微博类型/内容声明）；本用例的平台不是微博，钩子不会命中
    './weibo-form': { fillRequired: async () => ({ ok: true, detail: 'fixture' }) },
    './yiche-form': { fillRequired: async () => ({ ok: true, detail: 'fixture' }) },
    './autohome-video': hooks.autohomeVideo || {},
    './video-upload': { waitForUploadComplete: hooks.waitForUploadComplete || (async () => ({ state: 'ready', detail: '上传完成' })) },
    './video-upload-queue': { concurrency: 3, enqueue: require('../lib/video-upload-queue').createUploadQueue(3) },
    // 页面临时标记清理：引擎出口会调，桩里返回 0 即可
    './dom-marks': { clearMarks: async () => 0, clearMarksInFrame: async () => 0 },
    // 跨链风控冷却：用真实现（纯内存 Map，无外部依赖），保证闸门逻辑被覆盖到
    './platform-risk': require('../lib/platform-risk'),
    // 页面风控词表：用真实现，保证三条发布链用的是同一套判定
    './page-risk': require('../lib/page-risk'),
    // 三引擎共用的叶子函数（shortText / pickSelector / shotPath 等），用真实现
    './publish-common': require('../lib/publish-common'),
    // 分步断点：引擎里是延迟 require 的，这里必须给出真实现（纯逻辑，无外部依赖）。
    // 不传 breakAt 时它只往 stageTrace 记一行，本用例的断言（fill/preview/失败恢复）与它无关。
    './publish-stages': require('../lib/publish-stages'),
    // 封面分槽规则：引擎按平台方向解析 covers，和前端/服务端共用同一份纯函数
    '../public/cover-resolve': require('../public/cover-resolve'),
    // 封面本地预裁（按平台展示位比例）：夹具不做文件 IO，一律当"裁不出来"，引擎会走原图软失败分支
    './platforms': { getPlatform: () => platform }, './adapt': { adapt, adaptImageText: adapt, adaptArticle: adapt },
    './auto-share': { kick() {}, enqueue() {} },
    './platform-sync': hooks.platformSync,
    // 发布后自动核验：这个用例只跑 fill/preview，不该触发登记
    './auto-confirm': { register() { return false; }, canVerify() { return false; }, kick() {} } });
  const run = engine.runJob || engine.runImageJob || engine.runArticleJob;
  const create = (id, mode) => {
    // nativeSyncEnabled 显式 false：这些用例验证的是并发路径（Promise.allSettled + 槽位）。
    // 生产默认已改为 true（串行），要测并发必须显式关掉。
    const job = { id, mode, status: 'pending', nativeSyncEnabled: false, items: [{ accountId: 'fixture-account', status: 'pending' }],
      content: { title: 'Fixture title', desc: 'Fixture body', video: { path: 'fixture.mp4' }, images: [{ path: 'fixture.png' }] } };
    jobs.set(id, job); return job;
  };
  return { run, create, opened, closed, setFail: value => { fail = value; }, setGate: value => { gate = value; } };
}
async function engineTests() {
  for (const file of ['lib/publish.js', 'lib/publish-image.js', 'lib/publish-article.js']) {
    const f = engineFixture(file);
    const first = f.create('first', 'fill');
    await f.run(first.id);
    assert.equal(first.status, 'finished', file);
    assert.equal(first.items[0].status, 'need_confirm', JSON.stringify(first.items[0]));
    assert.equal(f.opened[0].headless, false, 'fill must be visible');
    assert.equal(f.opened[0].newPage, true);
    assert.equal(f.closed.length, 0, 'fill editor must stay open');
    assert.ok(first.items[0].steps.some(s => s.name === '保留窗口'));
    const next = f.create('next', 'fill');
    await f.run(next.id);
    assert.equal(next.status, 'finished', 'next task must execute');
    assert.equal(next.items[0].status, 'need_confirm');
    assert.equal(f.closed.length, 0, 'reused context must stay open');
    f.setFail(true);
    const failed = f.create('failed', 'fill');
    await f.run(failed.id);
    assert.equal(failed.items[0].status, 'failed');
    assert.equal(f.closed.length, 0, 'failed fill retains manual recovery window');

    const p = engineFixture(file), preview = p.create('preview', 'preview');
    await p.run(preview.id);
    assert.equal(p.opened[0].headless, true);
    assert.equal(p.closed.length, 1, 'own preview browser can close');

    const d = engineFixture(file), duplicate = d.create('duplicate', 'fill');
    let release;
    d.setGate(new Promise(resolve => { release = resolve; }));
    const executing = d.run(duplicate.id);
    assert.equal(duplicate.status, 'running');
    assert.equal((await d.run(duplicate.id)).ok, false, 'duplicate run must be refused');
    release(); await executing;
    assert.equal(d.opened.length, 1);
    console.log('PASS engine:', file, '(fill, next task, failed recovery, preview, duplicate guard)');
  }
}
async function browserTests() {
  const b = load('lib/browser.js', { fs: { existsSync: () => false }, path, os: require('node:os'),
    'playwright-core': { chromium: {} }, './inject': {}, './fingerprint': {}, './platforms': {}, './authlike': {}, './store': {},
    './human-pacing': require('../lib/human-pacing'), './page-risk': require('../lib/page-risk'), './platform-risk': require('../lib/platform-risk') }, { process: { env: {} } });
  let originalNavigations = 0, newNavigations = 0, newPages = 0;
  const original = { bringToFront: async () => {}, goto: async () => { originalNavigations++; } };
  const context = { pages: () => [original], newPage: async () => { newPages++; return { bringToFront: async () => {}, goto: async () => { newNavigations++; } }; } };
  b.sessions.set('a', { context, headless: false });
  const result = await b.open({ id: 'a' }, { headless: false, newPage: true, url: 'https://fixture.invalid/next' });
  assert.equal(result.reused, true); assert.equal(newPages, 1); assert.equal(newNavigations, 1); assert.equal(originalNavigations, 0);
  await b.open({ id: 'a' }, { url: 'https://fixture.invalid/normal' });
  assert.equal(originalNavigations, 1, 'normal account open retains existing behavior');
  console.log('PASS browser: preserve previous confirmation tab');
}
function frontendFixture() {
  const raw = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8').replace(/\r\n/g, '\n');
  const names = ['autoPendingItems', 'isJobDone', 'isDistJobRunning', 'startDistPoll', 'stopDistPoll'];
  const source = names.map(name => {
    const start = raw.indexOf('function ' + name + '(');
    const end = raw.indexOf('\n}\n', start) + 2;
    assert.ok(start >= 0 && end > start); return raw.slice(start, end);
  }).join('\n');
  const tasks = new Map(), messages = [], states = [];
  let timer = 0, responder;
  const S = { distPollSeq: 0, distPollTimer: null, distJob: null, distJobId: null };
  const c = vm.createContext({ S, AbortSignal, api: (...args) => responder(...args),
    setTimeout: fn => { tasks.set(++timer, fn); return timer; }, clearTimeout: id => tasks.delete(id),
    syncShotsFromJob() {}, renderDistJob: job => states.push(job.status), renderDistPreview() {},
    toast: msg => messages.push(msg), loadDistHistory() {} });
  vm.runInContext(source, c);
  return { c, S, tasks, messages, states, respond: fn => { responder = fn; }, async next() {
    const task = tasks.entries().next().value; assert.ok(task, 'poll should retry'); tasks.delete(task[0]); await task[1]();
  } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
async function frontendTests() {
  const f = frontendFixture();
  assert.equal(f.c.isJobDone({ status: 'failed', items: [{ status: 'pending' }] }), true);
  assert.equal(f.c.isJobDone({ status: 'running', items: [{ status: 'need_confirm' }] }), false, 'wait until runner cleanup is finished');
  f.S.distJob = { status: 'scheduled', items: [{ status: 'pending' }] };
  assert.equal(f.c.isDistJobRunning(), false, 'scheduled history must not lock form');
  let calls = 0;
  f.respond(async () => {
    calls++;
    if (calls === 1) throw new Error('Temporary disconnect');
    return { job: { id: 'one', status: calls === 2 ? 'running' : 'finished', items: [{ status: 'need_confirm' }] } };
  });
  f.S.distJob = { status: 'pending' };
  f.c.startDistPoll('one'); await flush();
  assert.equal(f.tasks.size, 1);
  await f.next(); assert.equal(f.c.isDistJobRunning(), true);
  await f.next(); assert.equal(f.c.isDistJobRunning(), false); assert.equal(f.tasks.size, 0);
  assert.deepEqual(f.states, ['running', 'finished']);
  assert.equal(f.messages.filter(m => m.includes('重连')).length, 1);

  let release;
  f.respond(() => new Promise(resolve => { release = resolve; }));
  f.c.startDistPoll('old');
  f.respond(async () => ({ job: { id: 'new', status: 'finished', items: [] } }));
  f.c.startDistPoll('new'); await flush();
  release({ job: { id: 'old', status: 'running', items: [] } }); await flush();
  assert.equal(f.S.distJob.id, 'new'); assert.equal(f.tasks.size, 0, 'stale response must not resume obsolete poll');
  console.log('PASS frontend: transient failure recovery, terminal unlock, scheduled task, stale response');
}
async function retryTests() {
  const raw = fs.readFileSync(path.join(root, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = raw.indexOf("app.post('/api/jobs/:id/retry'");
  const source = raw.slice(start, raw.indexOf('\n}));', start) + 6);
  let handler, job, ran = 0;
  vm.runInNewContext(source, { app: { post: (_, fn) => { handler = fn; } }, wrap: fn => fn,
    getPlatform: () => null,
    store: { getAccount: () => ({ platform: 'fixture' }), getJob: () => job, updateJob: (_, patch) => Object.assign(job, patch),
      updateJobItem: (_, id, patch) => Object.assign(job.items.find(i => i.accountId === id), patch) },
    runJob: async () => { ran++; }, setImmediate: fn => fn(), console });
  async function request(accountId) {
    const response = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handler({ params: { id: 'j' }, body: accountId ? { accountId } : {} }, response); return response;
  }
  job = { id: 'j', status: 'running', items: [{ accountId: 'a', status: 'failed' }] };
  assert.equal((await request()).code, 409); assert.equal(job.items[0].status, 'failed');
  job = { id: 'j', status: 'finished', items: ['success', 'need_confirm', 'failed', 'skipped'].map(status => ({ accountId: status, status })) };
  assert.equal((await request('success')).code, 400);
  assert.equal((await request('need_confirm')).code, 400);
  const result = await request(); assert.equal(result.body.count, 2); assert.equal(ran, 1);
  assert.equal(job.items[0].status, 'success'); assert.equal(job.items[1].status, 'need_confirm');
  assert.equal((await request()).code, 409, 'double retry must not reset executing queue');
  console.log('PASS retry API: active task refusal and confirmed/pending-confirmation preservation');
}
async function previewTests() {
  const child = { closed: false, location: { origin: 'http://fixture.invalid' }, focus() {} };
  const S = { distBusy: false, distJob: null, distJobId: null, distAccountIds: ['a'], distType: 'article' };
  let title = 'First article';
  const submissions = [];
  const c = vm.createContext({ S, FormData, URL, location: child.location,
    window: { screenX: 0, outerWidth: 1200, screenY: 0, open: () => child, addEventListener() {} },
    setInterval() {}, activeAccounts: () => [{ id: 'a', platform: 'fixture' }], platformOf: () => ({ name: 'Fixture' }),
    isJobDone: job => job.status === 'finished', isDistJobRunning: () => S.distJob && S.distJob.status === 'pending',
    distGuardReasons: () => [], syncDistGuard() {}, startDistPoll() {}, toast() {},
    buildDistForm: () => { const form = new FormData(); form.set('title', title); return form; },
    apiForm: async (url, form) => {
      if (url.endsWith('/preview')) return { items: [{ accountId: 'a', platform: 'fixture', title: form.get('title') }] };
      submissions.push(form.get('title')); return { jobId: 'job-' + submissions.length };
    } });
  vm.runInContext(fs.readFileSync(path.join(root, 'public/platform-window.js'), 'utf8'), c);
  c.openPlatformWindow('fixture'); await c.reloadDistributionPreview(child);
  await c.sendDistributionPreview(child);
  assert.equal(c.getDistributionPreview(child).canPrepareNext, false);
  await c.prepareNextDistributionPreview(child);
  assert.equal(c.getDistributionPreview(child).sent, true, 'running task must remain locked');
  S.distJob = { id: 'job-1', status: 'finished', items: [] };
  c.updateDistributionPreviewJob(S.distJob);
  assert.equal(c.getDistributionPreview(child).canPrepareNext, true);
  title = 'Second article'; await c.prepareNextDistributionPreview(child);
  assert.equal(c.getDistributionPreview(child).sent, false);
  assert.equal(c.getDistributionPreview(child).items[0].title, title);
  await c.sendDistributionPreview(child);
  assert.deepEqual(submissions, ['First article', 'Second article']);
  console.log('PASS platform preview: completed task can prepare and send next content');
}
module.exports = { engineFixture };
if (require.main === module) (async () => { await engineTests(); await browserTests(); await frontendTests(); await retryTests(); await previewTests(); })()
  .catch(e => { console.error(e); process.exitCode = 1; });
