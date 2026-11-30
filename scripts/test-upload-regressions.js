'use strict';
// In-memory engines only. No account profiles, platform requests or real files.
const assert = require('node:assert/strict');
const { engineFixture } = require('./test-distribute-continuation');
const resolve = require('../public/cover-resolve');

async function main() {
  const landscape = { path: 'landscape.png', width: 1920, height: 1080 };
  assert.equal(resolve.resolve({ landscape }, 'channels', {}).cover, null);
  const missing = engineFixture('lib/publish.js', { platform: 'channels' });
  const missingJob = missing.create('missing-cover', 'fill');
  missingJob.content.covers = { landscape };
  await missing.run(missingJob.id);
  assert.equal(missing.opened.length, 0, 'missing orientation must stop before opening an account');
  assert.equal(missingJob.items[0].readyForPublish, false);

  /* 微博：封面框跟视频画幅走。竖屏视频缺竖版封面时，同样在开窗口前停住 ——
   * 不能把横版封面交给平台的裁剪框去裁两侧（2026-11-10 job_78a164ebc615 的 bug）。 */
  const weiboMissing = engineFixture('lib/publish.js', { platform: 'weibo' });
  const weiboMissingJob = weiboMissing.create('weibo-vertical-missing-portrait', 'fill');
  weiboMissingJob.content.video = { width: 1080, height: 1920 };
  weiboMissingJob.content.covers = { landscape };
  await weiboMissing.run(weiboMissingJob.id);
  assert.equal(weiboMissing.opened.length, 0, 'weibo vertical video must stop before opening when only a landscape cover is set');
  assert.match(weiboMissingJob.items[0].message, /缺少竖版封面/);

  let weiboUploaded = '';
  const weiboOk = engineFixture('lib/publish.js', {
    platform: 'weibo',
    coverUpload: {
      waitForReady: async () => ({ ready: true }),
      uploadCover: async (page, platform, coverPath) => { weiboUploaded = coverPath; return { ok: true, verified: true, detail: 'fixture cover verified' }; },
    },
  });
  const weiboOkJob = weiboOk.create('weibo-vertical-portrait', 'fill');
  // 保留夹具的 video.path（视频上传要用），只补这次视频的宽高
  weiboOkJob.content.video = Object.assign({}, weiboOkJob.content.video, { width: 1080, height: 1920 });
  weiboOkJob.content.covers = { portrait: { path: 'cover-3x4.png', width: 1080, height: 1440 }, landscape };
  await weiboOk.run(weiboOkJob.id);
  assert.equal(weiboUploaded, 'cover-3x4.png', 'weibo vertical video must upload the portrait cover, not the landscape one');
  assert.equal(weiboOkJob.items[0].readyForPublish, true);
  const mandatoryCover = engineFixture('lib/publish.js', { publish: { required: { cover: true } }, validation: true });
  const mandatoryCoverJob = mandatoryCover.create('mandatory-cover', 'submit');
  await mandatoryCover.run(mandatoryCoverJob.id);
  assert.equal(mandatoryCover.opened.length, 0, 'missing mandatory cover is detected before opening an account');
  assert.equal(mandatoryCoverJob.items[0].validation.status, 'fail');
  let tipsClosed = false;
  const coverAfterTips = engineFixture('lib/publish.js', {
    platform: 'yiche',
    yicheForm: { dismissTips: async () => { tipsClosed = true; return { ok: true, detail: 'fixture tip closed' }; } },
    coverUpload: {
      waitForReady: async () => { assert.equal(tipsClosed, true); return { ready: true }; },
      uploadCover: async () => ({ ok: true, verified: true, detail: 'fixture cover verified' }),
    },
  });
  const coverAfterTipsJob = coverAfterTips.create('cover-after-form-tip', 'fill');
  coverAfterTipsJob.content.cover = landscape;
  await coverAfterTips.run(coverAfterTipsJob.id);
  assert.equal(coverAfterTipsJob.items[0].readyForPublish, true);

  const unverified = engineFixture('lib/publish.js', {
    coverUpload: {
      waitForReady: async () => ({ ready: true }),
      uploadCover: async () => ({ ok: true, verified: false, detail: 'file selected only' }),
    },
  });
  const coverJob = unverified.create('unverified-cover', 'fill');
  coverJob.content.covers = { landscape };
  await unverified.run(coverJob.id);
  assert.equal(coverJob.items[0].readyForPublish, false);
  assert.match(coverJob.items[0].message, /指定封面未核验成功/);

  const complete = engineFixture('lib/publish.js');
  const completeJob = complete.create('ready', 'fill');
  await complete.run(completeJob.id);
  assert.equal(completeJob.items[0].readyForPublish, true);
  assert.ok(completeJob.items[0].heartbeatAt);

  let editorClosed = false;
  const failedCopy = engineFixture('lib/publish.js', {
    validation: true,
    isClosed: () => editorClosed,
    fill: async text => {
      if (text === 'Fixture body') {
        editorClosed = true;
        throw new Error('fixture editor removed during copy');
      }
    },
  });
  const failedCopyJob = failedCopy.create('failed-copy-report', 'submit');
  await failedCopy.run(failedCopyJob.id);
  assert.equal(failedCopyJob.items[0].readyForPublish, false);
  assert.equal(failedCopyJob.items[0].validation.status, 'fail', 'copy failure cannot produce a passing report');
  assert.ok(failedCopyJob.items[0].validation.requiredMissing.some(check => check.key === 'desc'));

  const incomplete = engineFixture('lib/publish.js', {
    validation: true,
    waitForUploadComplete: async () => ({ state: 'timeout', detail: 'fixture upload unknown' }),
  });
  const incompleteJob = incomplete.create('incomplete-report', 'submit');
  await incomplete.run(incompleteJob.id);
  assert.equal(incompleteJob.items[0].validation.status, 'pending');
  assert.ok(incompleteJob.items[0].validation.requiredMissing.some(check => check.key === 'desc'));

  let clicks = 0;
  const submit = engineFixture('lib/publish.js', {
    validation: true,
    click: async () => { clicks++; throw new Error('fixture intercepted submit'); },
  });
  const submitJob = submit.create('preflight-before-submit-result', 'submit');
  submitJob.schemaVersion = 2;
  submitJob.goal = 'submit';
  await submit.run(submitJob.id);
  assert.equal(clicks, 1, 'preflight must not wait for a future submit result');
  assert.equal(submitJob.items[0].validation.status, 'pending', 'missing submit result cannot be reported as passing');

  // Force a fatal first account and then recover the environment. Same-platform
  // pending accounts pause, while independent platform accounts still execute.
  let isolation, batch;
  isolation = engineFixture('lib/publish.js', {
    beforeOpen: async account => {
      if (account.id === 'first') throw new Error('Target page, context or browser has been closed');
    },
    platformSync: {
      guard: async () => ({ ok: true }),
      runItems: async (job, mode, items, execute) => {
        for (const item of items) await execute(item);
      },
    },
  });
  batch = isolation.create('isolation', 'fill');
  batch.nativeSyncEnabled = true;
  batch.items = [
    { accountId: 'first', platform: 'one', status: 'pending' },
    { accountId: 'same', platform: 'one', status: 'pending' },
    { accountId: 'other', platform: 'two', status: 'pending' },
  ];
  await isolation.run(batch.id);
  assert.equal(batch.items[1].status, 'skipped');
  assert.equal(batch.items[2].readyForPublish, true, 'independent platform must continue');
  console.log('PASS upload regressions: missing orientation, unverified cover, ready state, heartbeat and fault isolation');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
