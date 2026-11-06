'use strict';
// Memory-only regression: no real accounts, profiles, uploads, browser, or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const platforms = require('../lib/platforms');
const { parseScheduledAt } = require('../lib/schedule-time');
const xhs = platforms.getPlatform('xiaohongshu');
const accounts = new Map([
  ['red', { id: 'red', platform: 'xiaohongshu' }],
  ['other', { id: 'other', platform: 'toutiao' }],
]);

function source(file) { return fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n'); }
function load(file, dependencies) {
  const sandbox = { module: { exports: {} }, __dirname: path.dirname(path.join(root, file)), console,
    require(id) { if (!(id in dependencies)) throw Error('Unexpected dependency: ' + id); return dependencies[id]; },
    setTimeout() { return { unref() {} }; }, clearTimeout() {} };
  vm.runInNewContext(source(file), sandbox, { filename: file });
  return sandbox.module.exports;
}
function memoryStore(jobs = new Map()) {
  return {
    DATA_DIR: 'fixture-data', getAccount: id => accounts.get(id), getJob: id => jobs.get(id),
    load: () => ({ jobs: [...jobs.values()] }), listContents: () => [],
    listDueJobs: () => [...jobs.values()].filter(job => job.status === 'scheduled'),
    updateJob(id, patch) { Object.assign(jobs.get(id), patch); },
    updateJobItem(id, accountId, patch) { Object.assign(jobs.get(id).items.find(item => item.accountId === accountId), patch); },
    addLog() {}, flush() {},
  };
}

function engineFixture(file) {
  const jobs = new Map();
  const store = memoryStore(jobs);
  const forbiddenCalls = [];
  const forbidden = name => () => { forbiddenCalls.push(name); throw Error('Forbidden external action: ' + name); };
  const engine = load(file, {
    fs: { existsSync: () => false, mkdirSync() {} }, path, './store': store, './platforms': platforms,
    './browser': { open: forbidden('browser.open'), close: forbidden('browser.close'), checkLogin: forbidden('browser.checkLogin') },
    './cover-upload': {}, './publish-entry': { enterPublishPage: forbidden('enterPublishPage') },
    './declaration': { fillDeclaration: forbidden('fillDeclaration') }, './weibo-form': {}, './yiche-form': {},
    './article-images': { findArticleBody: forbidden('findArticleBody'), insertArticleImages: forbidden('insertArticleImages'), verifyArticleImages: forbidden('verifyArticleImages') },
    './video-upload': { waitForUploadComplete: forbidden('upload') },
    './video-upload-queue': { concurrency: 3, enqueue: (_, fn) => fn() },
    '../public/cover-resolve': require('../public/cover-resolve'),
    './adapt': { adaptArticle: forbidden('adaptArticle'), adaptImageText: forbidden('adaptImageText'), adapt: forbidden('adapt') },
    './auto-share': { kick() {} }, './auto-confirm': { kick() {} },
  });
  const run = engine.runJob || engine.runImageJob || engine.runArticleJob;
  const create = (id, mode, status = 'pending') => {
    const job = { id, mode, status, scheduledAt: status === 'scheduled' ? '2020-01-01T00:00:00Z' : null,
      content: { title: '人工审核的标题', desc: '人工审核的正文' },
      // Use mismatching historical metadata: the live account's platform controls the guard.
      items: [{ accountId: 'red', platform: 'toutiao', status: 'pending', autoConfirm: { status: 'pending' } }] };
    jobs.set(id, job); return job;
  };
  return { run, create, store, forbiddenCalls };
}

async function testEngines() {
  for (const file of ['lib/publish.js', 'lib/publish-image.js', 'lib/publish-article.js']) {
    const fixture = engineFixture(file);
    for (const mode of ['preview', 'fill', 'submit']) {
      const job = fixture.create(mode, mode);
      await fixture.run(job.id);
      assert.equal(job.status, 'finished', file + ': completed manual handoff');
      assert.equal(job.items[0].status, 'need_confirm', JSON.stringify(job.items[0]));
      assert.equal(job.items[0].manualPublishing, true);
      assert.equal(job.items[0].autoConfirm, null, 'no automatic confirmation may survive handoff');
      assert.match(job.items[0].message, /人工发布/);
      assert.deepEqual(fixture.forbiddenCalls, [], 'manual policy must run before any browser or editor action');
    }
    const scheduled = fixture.create('old-schedule', 'submit', 'scheduled');
    const scheduler = load('lib/scheduler.js', { './store': fixture.store });
    const result = await scheduler.tick({ runner: fixture.run });
    assert.equal(result.picked, 1);
    assert.equal(result.ok, 1);
    assert.equal(scheduled.items[0].status, 'need_confirm');
    assert.equal(scheduled.items[0].manualPublishing, true);
    assert.equal((await scheduler.tick({ runner: fixture.run })).picked, 0, 'old schedules cannot repeat');
    assert.deepEqual(fixture.forbiddenCalls, []);
    console.log('PASS:', file, 'preview/fill/submit and old scheduled task stop before browser access');
  }
}

const server = source('server.js');
function serverFunction(name) {
  const start = server.indexOf('function ' + name + '(');
  const end = server.indexOf('\n}\n', start) + 2;
  assert.ok(start >= 0 && end > start, 'Missing server helper: ' + name);
  return server.slice(start, end);
}
const policySource = ['manualPublishingTargets', 'rejectManualPublishing', 'discardUploads'].map(serverFunction).join('\n');

function apiFixture(route) {
  const jobs = new Map(), created = [], queued = [], discarded = [];
  const store = memoryStore(jobs);
  store.createJob = data => { const job = { ...data, id: 'created-' + created.length }; created.push(job); jobs.set(job.id, job); return job; };
  let handler, validationCalls = 0;
  const start = server.indexOf("app.post('" + route + "'");
  const end = server.indexOf('\n}));', start) + 6;
  assert.ok(start >= 0 && end > start);
  const media = () => ({ video: null, cover: null, covers: {}, route: {}, rows: [], errors: [], warnings: [] });
  vm.runInNewContext(policySource + '\n' + server.slice(start, end), {
    app: { post: (...args) => { handler = args.at(-1); } }, uploadFields() {}, previewUploads() {}, wrap: fn => fn,
    store, getPlatform: platforms.getPlatform, accountDisplayName: account => account.id,
    platformSync: { checking: () => false, plan: () => ({ covered: [], conflicts: [] }), assertPlan() {} },
    // Isolate the manual-publishing guard; content capability has its own suite.
    CONTENT_TYPE_LABELS: platforms.CONTENT_TYPE_LABELS, supportsContentType: () => true,
    requestArticleBlocks: () => null,
    parseAccountIds: raw => JSON.parse(raw), parseOverrides: () => ({}), parseTopicsInput: () => [],
    pickFile() { validationCalls++; return null; }, pickFiles: (req, field) => req.files?.[field] || [], fileInfo: () => null,
    validateMediaForAccounts: () => { validationCalls++; return media(); },
    adaptForPreview: content => ({ ...content, blocked: false, supported: true, warnings: [], charCount: { title: content.title.length, desc: content.desc.length } }),
    coverResolve: {}, mediaSpec: {},
    fs: { unlinkSync: name => discarded.push(name) }, console,
    runJob() { throw Error('HTTP test must not execute queued publishing'); },
    setImmediate: fn => queued.push(fn),
    require(id) {
      if (id === './lib/schedule-time') return { parseScheduledAt };
      if (['./lib/publish-image', './lib/publish-article'].includes(id)) return {};
      throw Error('Unexpected HTTP dependency: ' + id);
    },
  }, { filename: 'server.js:' + route });
  const request = async (body = {}, files) => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
    await handler({ body, files, params: { id: 'old-job' } }, res);
    return res;
  };
  return { jobs, created, queued, discarded, request, validationCalls: () => validationCalls };
}

async function testRunApi() {
  const fixture = apiFixture('/api/distribute/run');
  for (const mode of ['preview', 'fill', 'submit', 'auto', 'confirm', '自动提交', '待确认']) {
    for (const contentType of ['video', 'imageText', 'article']) {
      for (const accountIds of [['red'], ['other', 'red']]) {
        const response = await fixture.request({ accountIds: JSON.stringify(accountIds), contentType, mode,
          title: '本地标题', desc: '本地正文', scheduledAt: '2099-01-01T09:00' });
        assert.equal(response.code, 422, mode + '/' + contentType + '/' + accountIds);
        assert.equal(response.body.code, 'MANUAL_PUBLISH_REQUIRED');
        assert.equal(response.body.manualTargets.length, 1);
        assert.equal(response.body.manualTargets[0].accountId, 'red');
        assert.match(response.body.error, /人工发布/);
      }
    }
  }
  assert.equal(fixture.validationCalls(), 0, 'policy rejection precedes media and schedule validation');
  assert.equal(fixture.created.length, 0, 'even mixed account requests must not create partial jobs');
  assert.equal(fixture.queued.length, 0);
  await fixture.request({ accountIds: '["red"]' }, { images: [{ path: 'fixture-upload.png', imageResize: { originalPath: 'fixture-original.png' } }] });
  assert.deepEqual(fixture.discarded, ['fixture-upload.png', 'fixture-original.png'], 'rejected request cleans its own uploads');
  const other = await fixture.request({ accountIds: '["other"]', contentType: 'article', mode: 'submit', title: '标题', desc: '正文' });
  assert.equal(other.code, 200, 'other platforms retain existing dispatch');
  assert.equal(fixture.created.length, 1);
  assert.equal(fixture.queued.length, 1);
  console.log('PASS: run API blocks every execution mode, alias, content type, future schedule and mixed request before enqueuing');
}

async function testRetryApi() {
  for (const status of ['failed', 'skipped']) {
    const fixture = apiFixture('/api/jobs/:id/retry');
    const job = { id: 'old-job', status: 'finished', contentType: 'article',
      items: [{ accountId: 'red', platform: 'toutiao', status }, { accountId: 'other', status: 'failed' }] };
    fixture.jobs.set(job.id, job);
    for (const body of [{ accountId: 'red' }, {}]) {
      const response = await fixture.request(body);
      assert.equal(response.code, 422);
      assert.equal(response.body.code, 'MANUAL_PUBLISH_REQUIRED');
      assert.equal(job.items[0].status, status, 'rejected retry must not reset manual item');
      assert.equal(job.items[1].status, 'failed', 'mixed retry must not enqueue other accounts partially');
      assert.equal(job.status, 'finished');
      assert.equal(fixture.queued.length, 0);
    }
    const other = await fixture.request({ accountId: 'other' });
    assert.equal(other.code, 200);
    assert.equal(job.items[1].status, 'pending');
    assert.equal(fixture.queued.length, 1);
  }
  console.log('PASS: retry API blocks old failed/skipped manual items while allowing an explicitly selected other account');
}

async function testLocalPreview() {
  const fixture = apiFixture('/api/distribute/preview');
  for (const contentType of ['video', 'imageText', 'article']) {
    const response = await fixture.request({ accountIds: '["red","other"]', contentType, title: '本地标题', desc: '本地正文' });
    assert.equal(response.code, 200);
    assert.equal(response.body.items.length, 2);
    const [manual, other] = response.body.items;
    assert.equal(manual.manualPublishing, true);
    assert.equal(manual.publishingNotice, xhs.publishingNotice);
    assert.equal(manual.title, '本地标题');
    assert.ok(manual.warnings.some(warning => /人工发布/.test(warning.message)));
    assert.equal(other.manualPublishing, false);
  }
  assert.equal(fixture.created.length, 0);
  assert.equal(fixture.queued.length, 0);
  console.log('PASS: local previews retain materials and expose manual-publishing guidance without scheduling a task');
}

async function testAutoConfirm() {
  const jobs = new Map();
  const store = memoryStore(jobs);
  let collectorLoads = 0, lookups = 0;
  const auto = load('lib/auto-confirm.js', { './store': store, './platforms': platforms,
    './job-finalize': { confirmItem() { throw Error('Manual platform must never be automatically confirmed'); } },
    './auto-share': { isBusy: () => false },
    './collect': { get ADAPTERS() { collectorLoads++; return { toutiao: { probes: [{}] } }; } },
  });
  const submittedAt = new Date().toISOString();
  const makeJob = (id, accountId, future) => {
    const job = { id, status: 'finished', mode: 'submit', items: [{ accountId, platform: 'xiaohongshu', status: 'need_confirm',
      autoConfirm: { status: 'pending', attempts: 0, submittedAt, expectedTexts: ['本地标题'], nextAttemptAt: future ? Date.now() + 3600000 : 0 } }] };
    jobs.set(id, job); return job;
  };
  const job = makeJob('pending-manual', 'red');
  assert.equal(auto.register(job, job.items[0], { submittedAt, expectedTexts: ['标题'] }), false);
  assert.equal(auto.canVerify('xiaohongshu'), false);
  assert.equal(collectorLoads, 0, 'manual capability check must not load a collector');
  const future = makeJob('future-manual', 'red', true);
  const removed = makeJob('deleted-account', 'removed');
  await auto.tick({ lookup: async () => { lookups++; throw Error('Manual platform must never look up remote posts'); } });
  for (const item of [job.items[0], future.items[0], removed.items[0]]) {
    assert.equal(item.status, 'need_confirm');
    assert.equal(item.autoConfirm.status, 'manual');
    assert.equal(item.autoConfirm.nextAttemptAt, null);
    assert.equal(item.autoConfirm.attempts, 0);
  }
  assert.equal(lookups, 0);
  assert.equal(auto.pendingCount(job), 0);
  assert.equal(auto.canVerify('toutiao'), true, 'other platform verification stays available');
  assert.equal(collectorLoads, 1);
  console.log('PASS: existing/future automatic confirmations stop without lookup, including deleted accounts with manual metadata');
}

async function testFrontendGuards() {
  const app = source('public/app.js');
  const policyStart = app.indexOf('const MANUAL_PUBLISHING_NOTICE =');
  const policy = app.slice(policyStart, app.indexOf('const DIST_STATUS =', policyStart));
  const appFunction = name => {
    let start = app.indexOf('function ' + name + '(');
    if (app.slice(start - 6, start) === 'async ') start -= 6;
    const end = app.indexOf('\n}\n', start) + 2;
    assert.ok(start >= 0 && end > start);
    return app.slice(start, end);
  };
  const child = { closed: false, location: { origin: 'http://fixture.invalid' }, focus() {} };
  const S = { distBusy: false, distAccountIds: ['red'], distType: 'article', distMode: 'submit' };
  const toasts = [], apiCalls = [];
  let scheduledAt = '';
  const context = vm.createContext({ S, FormData, URL, location: child.location,
    distArticleEditor: null, distArticleImportBusy: false, distSyncController: null,
    window: { screenX: 0, outerWidth: 1200, screenY: 0, open: () => child, addEventListener() {} }, setInterval() {},
    activeAccounts: () => [...accounts.values()],
    // Intentionally stale metadata from a server awaiting restart: the frontend still protects Xiaohongshu.
    platformOf: id => ({ id, name: id === 'xiaohongshu' ? '小红书' : '今日头条' }),
    $: () => ({ value: '用户核对后的文案' }), SchedulePicker: { getError: () => '', format: value => value },
    isDistJobRunning: () => false, isJobDone: () => true, syncDistGuard() {},
    toast: message => toasts.push(message),
    buildDistForm: () => { const form = new FormData(); form.set('title', '本地标题'); form.set('scheduledAt', scheduledAt); return form; },
    apiForm: async (url, form) => {
      apiCalls.push(url);
      assert.equal(url, '/api/distribute/preview', 'manual frontend must never call execution API');
      return { items: [{ accountId: 'red', platform: 'xiaohongshu', title: form.get('title'), blocked: false }] };
    },
  });
  vm.runInContext(policy + '\n' + appFunction('distGuardReasons') + '\n' + appFunction('runDistribute'), context);
  for (const mode of ['preview', 'fill', 'submit']) {
    S.distMode = mode;
    assert.equal(context.distGuardReasons().length, 0, 'local preview remains available');
    assert.ok(context.distGuardReasons(true).some(reason => /人工发布/.test(reason)));
    await context.runDistribute();
  }
  S.distAccountIds.push('other');
  await context.runDistribute();
  assert.equal(apiCalls.length, 0);
  assert.equal(toasts.length, 4);
  vm.runInContext(source('public/platform-window.js'), context);
  context.openPlatformWindow('xiaohongshu');
  for (const schedule of ['', '2099-01-01T01:00:00Z']) {
    scheduledAt = schedule;
    await context.reloadDistributionPreview(child);
    const preview = context.getDistributionPreview(child);
    assert.equal(preview.items[0].title, '本地标题');
    assert.equal(preview.manualPublishing, true);
    assert.ok(preview.reasons.some(reason => /人工发布/.test(reason)));
    await context.sendDistributionPreview(child);
    assert.equal(context.getDistributionPreview(child).sent, false);
    assert.equal(context.getDistributionPreview(child).uncertain, false);
  }
  assert.deepEqual(apiCalls, ['/api/distribute/preview', '/api/distribute/preview']);
  console.log('PASS: main and platform-preview entry points block automatic/immediate/scheduled dispatch with stale server metadata');
}

(async () => {
  assert.equal(xhs.publishingMode, 'manual');
  assert.match(xhs.publishingNotice, /人工发布/);
  for (const flag of ['autoPublish', 'autoFill', 'autoInteract']) assert.equal(xhs.capabilities[flag], false);
  assert.ok(xhs.publish.url && xhs.publish.imageText.url, 'local adaptation rules stay available');
  await testEngines();
  await testRunApi();
  await testRetryApi();
  await testLocalPreview();
  await testAutoConfirm();
  await testFrontendGuards();
  console.log('All manual-publishing regressions passed. No live account access.');
})().catch(error => { console.error(error); process.exitCode = 1; });
