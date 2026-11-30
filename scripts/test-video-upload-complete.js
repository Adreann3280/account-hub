'use strict';
// Synthetic pages and in-memory jobs only. Never touches accounts or live APIs.
const assert = require('node:assert/strict');
const { classifyUpload, readUploadSnapshot, waitForUploadComplete } = require('../lib/video-upload');
const { engineFixture } = require('./test-distribute-continuation');
const flush = () => new Promise(resolve => setImmediate(resolve));
const snapshot = (text, progress = []) => ({ text, progress });

async function stateTests() {
  for (const [text, expected] of [
    ['上传中 12%', 'uploading'], ['上传中 100%', 'uploading'],
    ['上传进度：50%', 'uploading'], ['99%', 'uploading'], ['100%', 'ready'],
    ['0.54MB / 1.87MB', 'uploading'], ['512KB/1MB', 'uploading'],
    ['上传完成', 'ready'], ['视频上传成功', 'ready'], ['上传完成，请填写标题', 'ready'],
    ['视频处理完成', 'ready'], ['转码完成', 'ready'],
    ['正在处理文件', 'uploading'],
    ['上传失败', 'failed'], ['上传成功\n上传失败', 'failed'],
    ['上传成功\n上传中', 'uploading'], ['上传成功\n转码中', 'uploading'],
    ['上传成功\n视频处理失败', 'failed'], ['转码发生错误', 'failed'],
    ['上传暂停', 'uploading'], ['上传成功.mp4', 'unknown'],
    ['上传完成后点击确认', 'unknown'], ['温馨提示：如遇上传失败请重试', 'unknown'],
    ['选择文件 fixture.mp4\n发布\n确认', 'unknown'], ['', 'unknown'],
    ['已发出上传请求 https://upload.invalid/chunk', 'unknown'],
  ]) assert.equal(classifyUpload(text).state, expected, text);
  assert.equal(classifyUpload(snapshot('上传完成', [80])).state, 'uploading');
  assert.equal(classifyUpload(snapshot('', [100])).state, 'ready');
  assert.equal(classifyUpload(snapshot('', [100, 20])).state, 'uploading');
  const staleProgress = { text: '', progress: [0], status: 'ready' };
  assert.equal(classifyUpload(staleProgress).state, 'uploading');
  assert.equal(classifyUpload(staleProgress, { statusOverridesProgress: true }).state, 'ready');
  assert.equal(classifyUpload({ ...staleProgress, text: '转码中' }, { statusOverridesProgress: true }).state, 'uploading');
  assert.equal(classifyUpload({ ...staleProgress, text: '上传失败' }, { statusOverridesProgress: true }).state, 'failed');
  assert.equal(classifyUpload({ ...staleProgress, status: 'uploading' }, { statusOverridesProgress: true }).state, 'uploading');
  const stalePage = { frames: () => [{ evaluate: async () => staleProgress }], waitForTimeout: async () => {} };
  assert.equal((await waitForUploadComplete(stalePage, { timeoutMs: 100, stepMs: 1, statusOverridesProgress: true })).state, 'ready');

  let index = 0;
  const sequence = ['上传中 1%', '上传完成', '上传中 99%', '上传完成', '上传完成'];
  const states = [];
  const page = {
    frames: () => [{ evaluate: async () => snapshot(sequence[index]) }],
    waitForTimeout: async () => { index++; },
  };
  const result = await waitForUploadComplete(page, { timeoutMs: 1000, stepMs: 1, onProgress: s => states.push(s.state) });
  assert.equal(result.state, 'ready'); assert.equal(index, 4, 'completion must remain stable across two samples');
  assert.deepEqual(states, ['uploading', 'ready', 'uploading', 'ready', 'ready']);
  const oneFrame = text => ({ frames: () => [{ evaluate: async () => snapshot(text) }], waitForTimeout: async () => {} });
  assert.equal((await waitForUploadComplete(oneFrame('上传中 10%'), { timeoutMs: 0 })).state, 'timeout');
  assert.equal((await waitForUploadComplete(oneFrame('上传失败'), { timeoutMs: 0 })).state, 'failed');
  assert.equal((await waitForUploadComplete(oneFrame('fixture.mp4'), { timeoutMs: 0 })).state, 'timeout');
  assert.equal((await waitForUploadComplete({ isClosed: () => true })).state, 'failed');
  assert.equal((await waitForUploadComplete({ frames: () => [{ evaluate: async () => snapshot('上传中') }], waitForTimeout: async () => { throw new Error('page closed'); } })).state, 'failed');
  assert.equal((await waitForUploadComplete({ frames: () => [{ evaluate: async () => { throw new Error('detached'); } }] }, { timeoutMs: 0 })).state, 'timeout');
  const frames = { frames: () => ['上传完成', '上传中'].map(text => ({ evaluate: async () => snapshot(text) })) };
  assert.equal((await waitForUploadComplete(frames, { timeoutMs: 0 })).state, 'timeout');

  // 快手（2026-11-05）：上传完成后页面没有任何完成文案，只剩「预览封面 / 重新上传」，
  // 预览是 blob: 本地地址。默认**不能**采信（别的平台刚选中文件就有本地预览），
  // 必须由平台配置 publish.upload.previewReady 打开 allowPreview 才认。
  const previewOnly = { text: '预览封面\n重新上传', progress: [], previewVideo: true };
  assert.equal(classifyUpload(previewOnly).state, 'unknown', 'preview 默认不算完成');
  assert.equal(classifyUpload(previewOnly, { allowPreview: true }).state, 'ready');
  assert.equal(classifyUpload({ text: '上传中\n预览封面\n重新上传', previewVideo: true }, { allowPreview: true }).state, 'uploading', '上传中优先');
  assert.equal(classifyUpload({ text: '上传失败', previewVideo: true }, { allowPreview: true }).state, 'failed', '失败优先');
  assert.equal(classifyUpload({ text: '预览封面', previewVideo: false }, { allowPreview: true }).state, 'unknown', '没有预览信号不认');
  const pvPage = { frames: () => [{ evaluate: async () => previewOnly }], waitForTimeout: async () => {} };
  assert.equal((await waitForUploadComplete(pvPage, { timeoutMs: 20 })).state, 'timeout', '不开开关仍是 timeout');
  assert.equal((await waitForUploadComplete(pvPage, { timeoutMs: 500, stepMs: 1, allowPreview: true })).state, 'ready');
  console.log('PASS status: start != completion; progress, processing, pause, errors, stable completion, timeout, closed page, frames, preview-only (快手)');
}

async function engineTests() {
  for (const platform of ['douyin', 'kuaishou', 'weibo', 'zhihu']) {
    let release, completed = false, clicks = 0, covers = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const f = engineFixture('lib/publish.js', { platform,
      waitForUploadComplete: async () => { await gate; return { state: 'ready', detail: '上传完成' }; },
      coverUpload: {
        waitForReady: async () => { assert.ok(completed); return { ready: true, detail: 'fixture cover ready' }; },
        uploadCover: async () => { assert.ok(completed, 'cover confirmation must wait'); covers++; return { ok: true, verified: true, detail: 'cover confirmed' }; },
      },
      click: async () => { assert.ok(completed, 'publish/confirmation must wait'); clicks++; },
      mainText: () => clicks ? '发布成功' : '上传中',
    });
    const job = f.create('slow-' + platform, 'submit'); job.content.covers = { portrait: { path: 'cover.png', width: 1080, height: 1440 }, landscape: { path: 'cover.png', width: 1920, height: 1080 } };
    const executing = f.run(job.id);
    await flush();
    assert.equal(job.status, 'running'); assert.equal(job.items[0].videoUpload, 'uploading');
    assert.equal(clicks, 0); assert.equal(covers, 0);
    assert.ok(!job.items[0].steps.some(s => ['填写标题', '填写正文', '上传封面', '点击发布'].includes(s.name)));
    completed = true; release(); await executing;
    assert.equal(covers, 1); assert.equal(clicks, 1);
    assert.equal(job.items[0].videoUpload, 'ready'); assert.equal(job.items[0].status, 'success', JSON.stringify(job.items[0]));
    await f.run(job.id); assert.equal(clicks, 1, 'do not duplicate confirmation');
  }
  for (const state of ['failed', 'timeout', 'unknown']) {
    const f = engineFixture('lib/publish.js', {
      waitForUploadComplete: async () => ({ state, detail: 'fixture ' + state }),
      click: async () => { throw new Error('must never confirm an unfinished upload'); },
    });
    const job = f.create('blocked-' + state, 'submit'); await f.run(job.id);
    assert.equal(job.items[0].status, state === 'failed' ? 'failed' : 'need_confirm');
    assert.ok(!job.items[0].steps.some(s => s.name === '点击发布' || s.name === '填写标题'));
    assert.equal(f.closed.length, 0, 'keep page available for recovery');
  }
  const stopped = engineFixture('lib/publish.js', { upload: async () => { throw new Error('fixture upload failed'); },
    waitForUploadComplete: async () => { throw new Error('must not wait without a started upload'); },
  });
  const failed = stopped.create('never-started', 'submit'); await stopped.run(failed.id);
  assert.equal(failed.items[0].status, 'failed');
  assert.ok(!failed.items[0].steps.some(s => s.name === '点击发布' || s.name === '填写标题'));
  const preview = engineFixture('lib/publish.js', { waitForUploadComplete: async () => { throw new Error('preview cannot upload'); } });
  await preview.run(preview.create('preview', 'preview').id);
  console.log('PASS engine: four platforms wait before cover confirmation and publish; failures/unknown/timeout stop; no duplicate submit; preview unchanged');
}

async function pageTests() {
  const { chromium } = require('playwright-core');
  const executablePath = require('../lib/browser').EXEC.path;
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    const read = async html => { await page.setContent(html); return classifyUpload(await page.evaluate(readUploadSnapshot)); };
    assert.equal((await read('<textarea>上传成功</textarea><div contenteditable="true">上传完成</div><div hidden>上传失败</div><div style="opacity:0"><b>上传成功</b></div><button>确认</button>')).state, 'unknown');
    assert.equal((await read('<div role="status">上传成功</div><div style="display:none">上传失败</div>')).state, 'ready');
    assert.equal((await read('<div>资料完整度<span>100%</span><progress value="100" max="100"></progress></div><button>确认</button>')).state, 'unknown');
    assert.equal((await read('<div class="video-upload"><span>100%</span></div>')).state, 'ready');
    assert.equal((await read('<div class="video-upload"><div role="progressbar" aria-valuenow="12"></div></div><button>确认</button>')).state, 'uploading');
    assert.equal((await read('<div class="video-upload"><progress value="100" max="100"></progress></div>')).state, 'ready');
    assert.equal((await read('<div class="video-upload"><progress value="100" max="100"></progress><span>转码中</span></div>')).state, 'uploading');
    assert.equal((await read('<div role="status">上传完成后点击确认</div>')).state, 'unknown');
    assert.equal((await read('<div>上传完成</div><div role="alert">视频解析失败</div>')).state, 'failed');
    console.log('PASS isolated browser: visible upload status/progress only; editor text, hidden content and instructions ignored');
  } finally { await browser.close(); }
}

(async () => { await stateTests(); await engineTests(); await pageTests(); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
