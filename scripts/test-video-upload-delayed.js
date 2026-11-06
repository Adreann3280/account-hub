'use strict';
// In-memory engine + fresh blank browser pages only. No accounts, profiles or publishing APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright-core');
const { readUploadSnapshot, classifyUpload } = require('../lib/video-upload');
const { waitForEditor, fillEditorField } = require('../lib/publish');
const { engineFixture } = require('./test-distribute-continuation');
const publish = { selectors: { title: ['.title'], desc: ['.desc'], video: ['input[type=file]'], submit: ['button'] } };
const editor = '<input class="title" style="display:none"><input class="title" readonly><input class="title" id="title"><div class="desc" contenteditable="true" id="desc"></div>';
const status = text => '<div class="video-upload" role="status">' + text + '</div>';

async function snapshotTests(page) {
  const read = async html => { await page.setContent(html); return classifyUpload(await page.evaluate(readUploadSnapshot)); };
  assert.equal((await read(status('<span>上传</span><span>成功</span>'))).state, 'ready');
  assert.equal((await read(status('<span>99</span><span>%</span>'))).state, 'uploading');
  assert.equal((await read(status('<span>100</span><span>%</span>'))).state, 'ready');
  assert.equal((await read(status('<span>上传成功</span><span>100%</span>'))).state, 'ready');
  assert.equal((await read(status('<span>上传完成</span><span>100</span><span>%</span>'))).state, 'ready');
  assert.equal((await read(status('<span>已上传</span><span>80%</span>'))).state, 'uploading');
  assert.equal((await read(status('<span>上传</span><span>成功</span><span>80</span><span>%</span>'))).state, 'uploading');
  assert.equal((await read(status('<span>上传完成</span><span>后点击确认</span>'))).state, 'unknown');
  assert.equal((await read(status('<span>上传</span><br><span>成功</span>'))).state, 'unknown');
  assert.equal((await read(status('<span>上传</span><button>成功</button>'))).state, 'unknown');
  assert.equal((await read('<div data-video-upload-state="done">视频预览</div>')).state, 'ready');
  assert.equal((await read('<button data-video-upload-state="done">确认</button>')).state, 'unknown');
  assert.equal((await read('<div data-state="success">资料已完善</div>')).state, 'unknown');
  assert.equal((await read('<div data-video-upload-state="done">视频预览</div>' + status('转码中'))).state, 'uploading');
  assert.equal((await read('<div data-video-upload-state="done">视频预览</div>' + status('上传失败'))).state, 'failed');
  assert.equal((await read('<div class="video-upload"><video src="blob:fixture"></video><button>重新上传</button></div>')).state, 'unknown');
  console.log('PASS snapshot: split status/progress, persistent upload state, pending/error precedence, no button/local-preview false completion');
}

async function editorTests(page) {
  await page.setContent(editor);
  await page.locator('#desc').evaluate(el => el.contentEditable = 'false');
  let waited = false;
  const delayed = {
    locator: s => page.locator(s),
    async waitForTimeout() { waited = true; await page.locator('#desc').evaluate(el => el.contentEditable = 'true'); },
  };
  assert.equal((await waitForEditor(delayed, { publish }, 1000)).ready, true);
  assert.equal(waited, true, 'title alone cannot make an uneditable description ready');
  const noDesc = { publish: { ...publish, noDesc: true } };
  await page.locator('#desc').evaluate(el => el.remove());
  assert.equal((await waitForEditor(page, noDesc, 0)).ready, true, 'platform without a description needs title only');
  await fillEditorField(page, ['.title'], '延迟上传标题', 2000);
  assert.equal(await page.locator('#title').inputValue(), '延迟上传标题', 'skip hidden and readonly first matches');
  await page.setContent('<div class="desc" contenteditable="true" id="desc">旧稿</div>');
  assert.equal((await waitForEditor(page, { publish: { ...publish, titleAsText: true } }, 0)).ready, true,
    'title-in-body platform needs description only');
  await page.evaluate(() => {
    document.querySelector('#desc').addEventListener('input', () => {
      document.querySelector('#desc').outerHTML = '<div class="desc" contenteditable="true" id="desc"></div>';
    }, { once: true });
  });
  await fillEditorField(page, ['.desc'], '新的发布文案', 3000);
  assert.equal(await page.locator('#desc').innerText(), '新的发布文案', 'refill after completion remount; no duplicate body');
  console.log('PASS editor: require every editable field, hidden/readonly candidates, no-description platform, remount recovery, exact values');
}

async function longUploadEngineTest(page) {
  // Fast virtual time reproduces a twelve-minute upload without a real file.
  let now = 0, samples = 0, fills = 0, earlyFill = false;
  const sandbox = { module: { exports: {} }, Date: { now: () => now } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/video-upload.js'), 'utf8'), sandbox);
  await page.setContent(status('<span>上传中</span><span>1</span><span>%</span>') + editor + '<input type="file" accept="video/*">');
  // Frames return actual DOM snapshots; only the clock and file chooser are mocked.
  const fixturePage = new Proxy(page, { get(target, key) {
    if (key === 'locator') return selector => decorate(target.locator(selector));
    if (key === 'waitForTimeout') return async ms => {
      if (samples < 12) {
        now += 60000; samples++;
        if (samples === 12) await target.setContent('<div data-video-upload-state="done">视频预览</div>' + editor);
      } else {
        now += ms;
      }
    };
    if (key === 'screenshot') return async () => {};
    if (key === 'title') return async () => '视频发布';
    if (key === 'url') return () => 'https://fixture.invalid/publish/video';
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  function decorate(locator) {
    return new Proxy(locator, { get(target, key) {
      if (key === 'first' || key === 'nth') return (...args) => decorate(target[key](...args));
      if (key === 'setInputFiles') return async () => {};
      if (key === 'fill') return async (...args) => { earlyFill ||= samples < 12; fills++; return target.fill(...args); };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  }
  const fixture = engineFixture('lib/publish.js', {
    makePage: () => fixturePage, publish,
    waitForUploadComplete: (p, options) => sandbox.module.exports.waitForUploadComplete(p, options),
    click: async () => { throw new Error('fill must never publish'); },
  });
  const job = fixture.create('twelve-minute-upload', 'fill');
  await fixture.run(job.id);
  assert.equal(job.items[0].videoUpload, 'ready', JSON.stringify(job.items[0]));
  assert.equal(job.items[0].status, 'need_confirm');
  assert.equal(await page.locator('#title').inputValue(), job.content.title);
  assert.equal(await page.locator('#desc').innerText(), job.content.desc);
  assert.equal(fills, 2); assert.equal(earlyFill, false);
  assert.ok(now >= 12 * 60000, 'long upload simulated');
  assert.equal(fixture.closed.length, 0, 'retain confirmation page');
  assert.ok(!job.items[0].steps.some(s => s.name === '点击发布'));
  console.log('PASS engine: twelve-minute upload to persistent preview fills exact title/body automatically, without submission');
}

(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage();
    const requests = [];
    await page.route('**/*', route => { requests.push(route.request().url()); return route.abort(); });
    await snapshotTests(page);
    await editorTests(page);
    await longUploadEngineTest(page);
    assert.deepEqual(requests, [], 'isolated tests must never request platform APIs');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
