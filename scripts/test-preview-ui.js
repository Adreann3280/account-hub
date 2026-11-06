'use strict';
// Real preview orchestration, mocked transport/DOM: no accounts or HTTP service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('let distPreviewSeq = 0;');
const end = source.indexOf('/* ---- 执行与轮询 ---- */', start);
const elements = new Map();
const video = new File([Buffer.alloc(1024 * 1024)], 'fixture.mp4', { type: 'video/mp4' });
let title = 'first', selected = video, uploads = 0, requests = [], uploadRelease;
const messages = [];
const reply = text => ({ items: [], mediaErrors: [], media: {}, title: text });
const sandbox = {
  File, FormData, AbortController, console,
  S: { distType: 'video', distAccountIds: ['fixture'], videoMeta: { width: 1080 } },
  $: selector => {
    if (!elements.has(selector)) elements.set(selector, { files: [video], innerHTML: '', disabled: false, textContent: '' });
    return elements.get(selector);
  },
  buildDistForm() { const f = new FormData(); f.append('video', selected); f.append('title', title); return f; },
  async apiForm(url, form) {
    assert.equal(url, '/api/distribute/media'); uploads++;
    const upload = uploads;
    assert.equal(form.get('video').size, selected.size);
    const gate = uploadRelease;
    if (gate) await new Promise((resolve, reject) => { gate.resolve = resolve; gate.reject = reject; });
    return { mediaId: 'fixture-' + upload };
  },
  api(url, options) {
    const body = JSON.parse(options.body);
    assert.equal(url, '/api/distribute/preview');
    assert.ok(body.mediaId); assert.equal('video' in body, false);
    return new Promise((resolve, reject) => requests.push({ body, resolve, reject, signal: options.signal }));
  },
  renderDistPreview() {}, toast: text => messages.push(text), esc: String,
};
vm.runInNewContext(source.slice(start, end), sandbox);
const settle = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  const first = sandbox.previewDistribute(true); await settle();
  requests[0].resolve(reply('first')); await first;
  title = 'second'; const second = sandbox.previewDistribute(true); await settle();
  title = 'third'; const third = sandbox.previewDistribute(true); await settle();
  requests[2].resolve(reply('third')); await third;
  requests[1].resolve(reply('second')); await second;
  assert.equal(uploads, 1, 'text-only changes reuse the uploaded media');
  assert.equal(sandbox.S.distPreview.title, 'third', 'late response must not overwrite latest preview');
  selected = new File(['replacement'], 'new.mp4');
  title = 'new'; const changed = sandbox.previewDistribute(true); await settle();
  requests[3].resolve(reply('new')); await changed;
  assert.equal(uploads, 2, 'different File identity requires one new probe');
  console.log('PASS: media uploaded once across text changes, JSON previews, changed media invalidates cache, late responses ignored.');

  // Both previews wait on a single upload; only the latest text may send JSON afterwards.
  selected = new File(['shared upload'], 'shared.mp4'); uploadRelease = {};
  let before = requests.length;
  title = 'waiting-old'; const waitingOld = sandbox.previewDistribute(true); await settle();
  title = 'waiting-new'; const waitingNew = sandbox.previewDistribute(true); await settle();
  assert.equal(uploads, 3, 'in-flight uploads are shared across text edits');
  assert.equal(requests.length, before, 'JSON waits for the descriptor ID');
  uploadRelease.resolve(); uploadRelease = null; await settle();
  assert.equal(requests.length, before + 1, 'stale text never sends a JSON request after upload');
  assert.equal(requests[before].body.title, 'waiting-new');
  requests[before].resolve(reply('waiting-new')); await Promise.all([waitingOld, waitingNew]);
  assert.equal(sandbox.S.distPreview.title, 'waiting-new');
  console.log('PASS: overlapping text edits share an in-flight upload and only preview the latest snapshot.');

  // Expiry represents an evicted descriptor or a restarted service. Re-probe once.
  const expired = Object.assign(new Error('expired fixture cache'), { payload: { code: 'PREVIEW_MEDIA_EXPIRED' } });
  before = requests.length;
  title = 'after-restart'; const restarted = sandbox.previewDistribute(true); await settle();
  const oldId = requests[before].body.mediaId;
  requests[before].reject(expired); await settle();
  assert.equal(uploads, 4, 'expired descriptors trigger exactly one new media upload');
  assert.notEqual(requests[before + 1].body.mediaId, oldId);
  requests[before + 1].resolve(reply('after-restart')); await restarted;
  assert.equal(sandbox.S.distPreview.title, 'after-restart');
  before = requests.length;
  const reusable = sandbox.previewDistribute(true); await settle();
  requests[before].resolve(reply('cache-reused')); await reusable;
  assert.equal(uploads, 4, 'the recovered descriptor is reused by subsequent previews');
  console.log('PASS: cache expiry/service restart re-probes once and reuses the recovered media ID.');

  // Editing to an incomplete form invalidates pending work without launching another preview.
  before = requests.length;
  const obsolete = sandbox.previewDistribute(true); await settle();
  sandbox.invalidateDistPreview();
  assert.equal(requests[before].signal.aborted, true);
  requests[before].resolve(reply('obsolete')); await obsolete;
  assert.equal(sandbox.S.distPreview.title, 'cache-reused');
  assert.equal(elements.get('#btnDistPreview').disabled, false);
  console.log('PASS: invalidation aborts pending JSON work and ignores its late result.');

  // A failed probe must not poison future attempts, and superseded probe failures stay quiet.
  selected = new File(['retry upload'], 'retry.mp4'); uploadRelease = {};
  const failureMessages = messages.length;
  const failingOld = sandbox.previewDistribute(true); await settle();
  const failingLatest = sandbox.previewDistribute(true); await settle();
  uploadRelease.reject(new Error('fixture probe failed')); uploadRelease = null;
  await Promise.all([failingOld, failingLatest]);
  assert.equal(messages.length, failureMessages + 1, 'only the current failed preview reports an error');
  before = requests.length;
  const retry = sandbox.previewDistribute(true); await settle();
  requests[before].resolve(reply('retry-success')); await retry;
  assert.equal(uploads, 6, 'a failed upload can be retried with the same File object');
  assert.equal(sandbox.S.distPreview.title, 'retry-success');
  console.log('PASS: failed shared uploads report one current error and can be retried.');
})().catch(error => { console.error(error); process.exitCode = 1; });
