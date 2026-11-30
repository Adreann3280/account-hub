'use strict';
// Synthetic media + mocked publishing only. No real accounts, credentials or APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { prepareVideo, classifyProcessingText, readProcessingFrames, waitForProcessing, inspect } = require('../lib/autohome-video');
const { classifyPublishText, dropFileOnPage, fillEditorField, handleDraftDialog } = require('../lib/publish');
const { getPlatform } = require('../lib/platforms');
const { classifyUpload, readUploadSnapshot } = require('../lib/video-upload');
const { uploadCover } = require('../lib/cover-upload');
const { engineFixture } = require('./test-distribute-continuation');

function configTests() {
  const platform = getPlatform('autohome');
  assert.equal(platform.publish.url, 'https://creator.autohome.com.cn/web/publish/video');
  assert.equal(platform.publish.upload.mode, 'drop', 'the official SDK keeps its file input detached');
  assert.equal(platform.publish.upload.statusOverridesProgress, true, 'SDK success overrides the stale numeric meter before separate processing verification');
  assert.ok(platform.publish.upload.target.includes('#browser_0'));
  assert.notEqual(platform.publish.url, platform.publish.imageText.url, 'video must have its own route');
  console.log('PASS config: current creator video route and SDK drag target are used by distribution');
}

async function draftTests() {
  const platform = getPlatform('autohome');
  assert.equal(platform.publish.draftDialog.resumeFirst, true);
  for (const rejectClick of [false, true]) {
    const requested = [], clicked = [];
    const page = {
      evaluate: async () => '你还有上次未发布的视频，是否继续编辑？',
      waitForTimeout: async () => {},
      getByText: (label, options) => {
        requested.push(label);
        assert.equal(options.exact, true);
        return { first: () => ({ count: async () => 1, click: async () => {
          clicked.push(label);
          if (rejectClick) throw new Error('fixture blocked button');
        } }) };
      },
    };
    const note = await handleDraftDialog(page, platform);
    assert.deepEqual(requested, ['继续编辑']);
    assert.deepEqual(clicked, ['继续编辑']);
    assert.match(note, rejectClick ? /需人工处理/ : /已继续编辑/);
  }
  console.log('PASS draft: resume-only flow preserves retained draft; blocked resume requests manual handling');
}

async function framesTests() {
  const calls = [];
  const state = { status: 'success', mid: '12345', json: { returncode: 0, result: { status: 0, images: ['https://img.autoimg.cn/frame.jpg'] } } };
  const page = {
    url: () => state.outerUrl || 'https://creator.autohome.com.cn/web/publish/video',
    evaluate: async (fn, args) => vm.runInNewContext('(' + fn.toString() + ')(args)', {
      args, location: new URL(state.innerUrl || page.url()),
      window: { browser_0_: state.primary || { info: { vid: state.mid, file: { name: 'fixture.mp4' } } },
        browser_1_: state.replacement || (state.otherMid ? { info: { vid: state.otherMid } } : null) },
      document: { querySelectorAll: () => [{ getClientRects: () => state.hidden ? [] : [{}], getAttribute: () => state.status }] },
      getComputedStyle: () => ({ visibility: 'visible' }),
      localStorage: { getItem: key => { assert.equal(key, '__CREATRO_OA_TOKEN__'); return 'fixture-local-token'; } },
      AbortController, setTimeout, clearTimeout,
      fetch: async (url, options) => {
        calls.push({ url, options });
        if (state.onFetch) state.onFetch();
        return { ok: state.httpOk !== false, json: async () => state.json };
      },
    }),
  };
  assert.equal((await readProcessingFrames(page)).state, 'ready');
  assert.equal(calls[0].url, '/openapi/content-api/video/frames?mid=12345');
  assert.equal(calls[0].options.credentials, 'include');
  assert.equal(calls[0].options.headers.Authorization, 'fixture-local-token');
  for (const result of [null, { returncode: 401 }, { returncode: 0, result: { status: 2, images: [] } },
    { returncode: 0, result: { status: 0, images: [] } },
    { returncode: 0, result: { status: 0, images: ['blob:local-preview'] } }]) {
    state.json = result;
    assert.equal(await readProcessingFrames(page), null, JSON.stringify(result));
  }
  state.httpOk = false;
  assert.equal(await readProcessingFrames(page), null);
  state.httpOk = true;
  for (const status of ['failure', 'uploading', 'interrupt']) {
    state.status = status;
    const before = calls.length;
    assert.equal((await readProcessingFrames(page)).state, status === 'failure' ? 'failed' : 'processing');
    assert.equal(calls.length, before, 'incomplete/failed upload must not query frame success');
  }
  state.status = 'success';
  state.json = { returncode: 0, result: { status: 0, images: ['https://img.autoimg.cn/frame.jpg'] } };
  state.primary = { info: { vid: '11111', file: { name: 'old.mp4' } } };
  state.replacement = { info: { vid: '22222', file: { name: 'fixture.mp4' } } };
  assert.equal(await readProcessingFrames(page), null, 'unbound different mids remain ambiguous');
  for (const uploaderId of ['#browser_1', '#uploader_1']) {
    assert.equal((await readProcessingFrames(page, 5000, { uploaderId, fileName: 'fixture.mp4' })).state, 'ready');
    assert.equal(calls[calls.length - 1].url, '/openapi/content-api/video/frames?mid=22222');
  }
  const readsBeforeMismatch = calls.length;
  assert.equal(await readProcessingFrames(page, 5000, { uploaderId: '#browser_0', fileName: 'fixture.mp4' }), null);
  assert.equal(await readProcessingFrames(page, 5000, { uploaderId: '#untrusted', fileName: 'fixture.mp4' }), null);
  assert.equal(calls.length, readsBeforeMismatch, 'incorrect target or source filename must not access the API');
  for (const change of [() => { state.status = 'uploading'; },
    () => { state.replacement.info.file = { name: 'new-selection.mp4' }; },
    () => { state.replacement.info.vid = '33333'; }]) {
    state.onFetch = change;
    assert.equal(await readProcessingFrames(page, 5000, { uploaderId: '#browser_1', fileName: 'fixture.mp4' }), null,
      'in-flight selection changes invalidate an old frame response');
    state.status = 'success';
    state.replacement = { info: { vid: '22222', file: { name: 'fixture.mp4' } } };
  }
  delete state.onFetch; delete state.primary; delete state.replacement;
  for (const patch of [{ hidden: true }, { mid: '' }, { otherMid: '67890' },
    { outerUrl: 'https://creator.autohome.com.cn.evil.test/web/publish/video' },
    { outerUrl: 'https://creator.autohome.com.cn/web/publish/long' },
    { innerUrl: 'https://unrelated.example/web/publish/video' }]) {
    Object.assign(state, patch);
    const before = calls.length;
    assert.equal(await readProcessingFrames(page), null);
    assert.equal(calls.length, before, 'unrelated route/hidden state/stale uploader cannot access the API');
    for (const key of Object.keys(patch)) delete state[key];
    state.mid = '12345';
  }
  let apiReads = 0;
  const processingPage = text => ({ url: page.url, evaluate: async () => { apiReads++; return { state: 'ready' }; },
    frames: () => [{ evaluate: async () => text }], waitForTimeout: async () => {} });
  assert.equal((await waitForProcessing(processingPage('转码失败'), { timeoutMs: 1 })).state, 'failed');
  assert.equal((await waitForProcessing(processingPage('转码中'), { timeoutMs: 1 })).state, 'processing');
  assert.equal(apiReads, 0, 'visible errors and processing states take precedence over generated frames');
  assert.equal((await waitForProcessing(processingPage('上传成功'), { timeoutMs: 1 })).state, 'ready');
  console.log('PASS frames: scoped same-origin server frames confirm readiness; failed/pending/auth/empty/local/stale states cannot');
}

async function stateTests() {
  for (const [text, state] of [
    ['上传成功', 'unknown'], ['转码中', 'processing'], ['上传中 100%', 'processing'],
    ['转码完成', 'ready'], ['视频解析成功', 'ready'],
    ['转码失败', 'failed'], ['转码错误，请重新上传', 'failed'],
    ['转码发生错误', 'failed'],
    ['视频处理失败', 'failed'], ['视频文件损坏', 'failed'],
    ['转码完成\n转码失败', 'failed'], ['转码完成\n转码中', 'processing'],
    ['温馨提示：如遇转码失败请重试\n转码完成', 'ready'],
    ['转码完成后请填写标题', 'unknown'],
  ]) assert.equal(classifyProcessingText(text).state, state, text);
  assert.equal(classifyPublishText('提交成功\n转码失败').state, 'rejected');
  assert.equal(classifyPublishText('视频解析失败').state, 'rejected');
  let index = 0;
  const texts = ['转码中', '视频解析完成'];
  const page = { frames: () => [{ evaluate: async () => texts[Math.min(index++, texts.length - 1)] }], waitForTimeout: async () => {} };
  assert.equal((await waitForProcessing(page, { timeoutMs: 100, stepMs: 1 })).state, 'ready');
  assert.equal((await waitForProcessing({ frames: () => [{ evaluate: async () => '上传成功' }], waitForTimeout: async () => {} }, { timeoutMs: 1 })).state, 'unknown');
  assert.throws(() => inspect({ streams: [], format: { duration: 1 } }), /有效视频/);
  for (const transfer of ['smpte2084', 'arib-std-b67']) assert.throws(() => inspect({ streams: [{ codec_type: 'video', width: 1280, height: 720, color_transfer: transfer }], format: { duration: 1 } }), /HDR/);
  console.log('PASS status: upload start is not transcode completion; errors win; pending/unknown never succeed; HDR blocked');
}

async function engineTests() {
  for (const mode of ['fill', 'submit']) {
    for (const state of ['failed', 'processing', 'unknown']) {
      let prepared = 0, uploads = 0;
      const f = engineFixture('lib/publish.js', {
        platform: 'autohome', upload: async (_, file) => { uploads++; assert.equal(file, 'compatible.mp4'); },
        autohomeVideo: {
          prepareVideo: async () => { prepared++; return { path: 'compatible.mp4', name: 'compatible.mp4', sizeMB: 1, width: 1280, height: 720 }; },
          waitForProcessing: async () => ({ state, detail: 'fixture ' + state }),
        },
      });
      const job = f.create(mode + state, mode);
      await f.run(job.id);
      assert.equal(prepared, 1); assert.equal(uploads, 1);
      assert.equal(job.content.video.path, 'fixture.mp4', 'shared original must remain unchanged');
      assert.equal(job.items[0].status, state === 'failed' ? 'failed' : 'need_confirm');
      assert.equal(job.items[0].videoProcessing, state);
      assert.ok(!job.items[0].steps.some(s => s.name === '点击发布'), 'must stop before publish');
    }
  }
  const rejected = engineFixture('lib/publish.js', { platform: 'autohome', autohomeVideo: {
    prepareVideo: async () => { throw new Error('fixture corrupt video'); },
  } });
  const corrupt = rejected.create('corrupt', 'submit'); await rejected.run(corrupt.id);
  assert.equal(corrupt.items[0].status, 'failed'); assert.equal(rejected.opened.length, 0, 'preflight fails before opening an account');
  const preview = engineFixture('lib/publish.js', { platform: 'autohome' });
  const previewJob = preview.create('preview', 'preview'); await preview.run(previewJob.id);
  assert.equal(previewJob.items[0].status, 'need_confirm', 'preview must not encode or upload');
  const ready = engineFixture('lib/publish.js', { platform: 'autohome', autohomeVideo: {
    prepareVideo: async () => ({ path: 'compatible.mp4', name: 'compatible.mp4' }),
    waitForProcessing: async () => ({ state: 'ready', detail: '转码完成' }),
  } });
  const fill = ready.create('ready', 'fill'); await ready.run(fill.id);
  assert.match(fill.items[0].message, /已上传并填好/);
  let clicks = 0;
  const submit = engineFixture('lib/publish.js', { platform: 'autohome', click: async () => { clicks++; },
    mainText: () => clicks ? '发布成功' : '转码完成', autohomeVideo: {
      prepareVideo: async () => ({ path: 'compatible.mp4', name: 'compatible.mp4' }),
      waitForProcessing: async () => ({ state: 'ready', detail: '转码完成' }),
    } });
  const sent = submit.create('sent', 'submit'); await submit.run(sent.id);
  assert.equal(clicks, 1); assert.equal(sent.items[0].status, 'success', JSON.stringify(sent.items[0]));
  await submit.run(sent.id); assert.equal(clicks, 1, 'confirmed submission must never repeat');
  console.log('PASS engine: preflight failure before account open; failed/pending/unknown block submission; preview unchanged; ready fill');
}

async function pageTests() {
  const { chromium } = require('playwright-core');
  const executablePath = require('../lib/browser').EXEC.path;
  const browser = await chromium.launch({ executablePath, headless: true });
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-autohome-drop-'));
  try {
    const page = await browser.newPage();
    // SDK-shaped drag target, with no attached file input. Only a local DOM drop
    // handler receives this synthetic file, and no platform/network is involved.
    await page.setContent('<div id="uploader_0"><div id="browser_0" style="width:400px;height:150px">点击上传或将视频拖入此区域</div></div>');
    await page.evaluate(() => { document.getElementById('browser_0').ondragover = e => e.preventDefault();
      document.getElementById('browser_0').ondrop = e => { e.preventDefault(); document.body.dataset.file = e.dataTransfer.files[0].name; }; });
    const file = path.join(uploadDir, 'fixture.mp4');
    fs.writeFileSync(file, 'synthetic drop payload');
    assert.equal(await page.locator('input[type=file]').count(), 0);
    const platform = getPlatform('autohome');
    assert.equal((await dropFileOnPage(page, platform.publish.upload.target, file)).ok, true);
    assert.equal(await page.evaluate(() => document.body.dataset.file), 'fixture.mp4');
    await page.setContent('<input id="title" placeholder="（必填）合适的标题能帮你获得更多流量哦~"><textarea id="summary" placeholder="（必填）快来简单描述下你的作品吧~"></textarea>');
    await fillEditorField(page, platform.publish.selectors.title, '隔离测试视频标题');
    await fillEditorField(page, platform.publish.selectors.desc, '隔离测试视频简介');
    assert.equal(await page.locator('#title').inputValue(), '隔离测试视频标题');
    assert.equal(await page.locator('#summary').inputValue(), '隔离测试视频简介');
    const selectors = platform.publish.upload.statusSelectors;
    for (const [html, expected] of [
      ['<div class="comps_uploadProgress__r8kTw" data-uploadstatus="success"></div>', 'ready'],
      ['<div style="display:none"><div class="comps_uploadProgress__r8kTw" data-uploadstatus="success"></div></div>', 'unknown'],
      ['<div class="comps_uploadProgress__r8kTw" data-uploadstatus="failure"></div>', 'failed'],
      ['<div class="comps_uploadProgress__r8kTw" data-uploadstatus="uploading"></div>', 'uploading'],
      ['<div class="comps_uploadProgress__r8kTw" data-uploadstatus="interrupt"></div>', 'uploading'],
      ['<div class="comps_uploadProgress__r8kTw" data-uploadstatus="success"></div><div class="comps_uploadProgress__r8kTw" data-uploadstatus="failure"></div>', 'failed'],
      ['<div class="comps_uploadProgress__r8kTw" data-uploadstatus="success"></div><div class="comps_uploadProgress__r8kTw" data-uploadstatus="uploading"></div>', 'uploading'],
      ['<div data-uploadstatus="success"></div>', 'unknown'],
    ]) {
      await page.setContent(html);
      assert.equal(classifyUpload(await page.evaluate(readUploadSnapshot, selectors)).state, expected, html);
    }
    // Local blank page only; no persistent browser context, account, or network.
    await page.setContent('<input value="转码完成"><textarea>转码完成</textarea><div contenteditable="true">转码完成</div><div style="display:none">转码失败</div><div>上传成功</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'unknown', 'editor contents and hidden errors cannot prove readiness');
    await page.setContent('<div style="display:none">转码失败</div><div role="status">视频转码完成</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'ready');
    await page.setContent('<div>转码完成后请继续填写</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'unknown', 'instructions are not a result');
    await page.setContent('<div>转码完成</div><div role="alert">转码发生错误，请重新上传</div>');
    assert.equal((await waitForProcessing(page, { timeoutMs: 1 })).state, 'failed');
    console.log('PASS isolated page: only visible status counts; authored text, instructions and hidden errors excluded');
  } finally {
    await browser.close();
    assert.ok(path.resolve(uploadDir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
}

async function coverTests() {
  const { chromium } = require('playwright-core');
  const { EXEC } = require('../lib/browser');
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-autohome-cover-'));
  const platform = getPlatform('autohome');
  const files = { '16:9': path.join(dir, 'landscape.png'), '3:4': path.join(dir, 'portrait.png') };
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const editorOrigin = 'https://posterdesign.autohome.com.cn';

  async function fixture({ empty = false, editorRatio, wrongCard = false, legacy = false } = {}) {
    const page = await browser.newPage();
    const card = (field, ratio, title, hasThumb) => `<div class="ant-form-item-row" data-ratio="${ratio}">
      <label for="${field}" title="${title}">${title}</label>
      ${hasThumb ? '<img alt="cropped"><button class="LeftInUploadImage_upload_button__fixture">替换</button>'
        : '<button class="PureComps_plus__fixture">+</button>'}
      </div>`;
    const creator = `<!doctype html><meta charset="utf-8"><style>img {height:96px} iframe {width:440px;height:240px}</style>
      ${legacy ? '' : card('imgVerticalUrl', '3:4', '封面3:4', true)}
      ${card('coverImageUrl', '16:9', legacy ? '封面设置' : '封面16:9', !empty)}
      <label>PC 焦点图<input id="focus" type="file" accept=".jpg,.png"></label>
      <script>
        window.uploads = []; window.commits = [];
        function paint(row, name) {
          let img = row.querySelector('img');
          if (!img) { img = document.createElement('img'); img.alt = 'cropped'; row.append(img); }
          const [w,h] = row.dataset.ratio.split(':').map(n => Number(n)*10);
          img.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+ w +'" height="'+ h +'"><text y="10">' + name + '</text></svg>');
        }
        for (const row of document.querySelectorAll('.ant-form-item-row')) {
          if (row.querySelector('img')) paint(row, 'original');
          row.querySelector('button').onclick = () => {
            const iframe = document.createElement('iframe'); iframe.name = 'mofangIframe';
            iframe.src = '${editorOrigin}/home?ratio=' + (${JSON.stringify(editorRatio || '')} || row.dataset.ratio);
            const receive = ({ source, data }) => {
              if (source !== iframe.contentWindow) return;
              if (data.kind === 'selected') window.uploads.push([row.dataset.ratio, data.name]);
              if (data.kind !== 'finish') return;
              window.removeEventListener('message', receive); iframe.remove();
              window.commits.push(row.dataset.ratio);
              const target = ${wrongCard} ? document.querySelector('[data-ratio="3:4"]') : row;
              setTimeout(() => paint(target, data.name), 150);
            };
            window.addEventListener('message', receive); document.body.append(iframe);
          };
        }
      </script>`;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'creator.autohome.com.cn') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: creator });
      if (url.origin !== editorOrigin) return route.abort();
      const ratio = url.searchParams.get('ratio');
      const editor = `<!doctype html><meta charset="utf-8"><div>封面预览(${ratio})</div><img alt="封面图">
        <div class="el-upload"><button class="video-frame__upload">替换图片</button><input type="file" accept="image/*" hidden></div>
        <button class="btn-done">完成制作</button><script>
        const preview = document.querySelector('img');
        let name;
        document.querySelector('input').onchange = e => {
          name = e.target.files[0].name;
          parent.postMessage({kind:'selected', name}, '*');
          const [w,h] = ${JSON.stringify(ratio)}.split(':').map(n => Number(n)*10);
          setTimeout(() => { preview.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+ w +'" height="'+ h +'"/>'); }, 150);
        };
        document.querySelector('.btn-done').onclick = () => parent.postMessage({kind:'finish', name: preview.complete && preview.naturalWidth ? name : 'stale'}, '*');
        </script>`;
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: editor });
    });
    await page.goto('https://creator.autohome.com.cn/web/publish/video');
    return page;
  }

  const src = (page, ratio) => page.locator('[data-ratio="' + ratio + '"] img').getAttribute('src');
  const upload = (page, slot, timeout = 5000) => uploadCover(page, platform,
    files[slot === 'portrait' ? '3:4' : '16:9'], { slot, timeout });
  try {
    for (const file of Object.values(files)) fs.writeFileSync(file, pixel);
    const dual = await fixture();
    const portraitBefore = await src(dual, '3:4');
    const horizontal = await upload(dual, 'landscape');
    assert.equal(horizontal.verified, true, horizontal.detail);
    const landscapeAfter = await src(dual, '16:9');
    assert.match(landscapeAfter, /landscape\.png/);
    assert.equal(await src(dual, '3:4'), portraitBefore);
    const vertical = await upload(dual, 'portrait');
    assert.equal(vertical.verified, true, vertical.detail);
    assert.match(await src(dual, '3:4'), /portrait\.png/);
    assert.equal(await src(dual, '16:9'), landscapeAfter);
    assert.deepEqual(await dual.evaluate(() => window.uploads), [['16:9', 'landscape.png'], ['3:4', 'portrait.png']]);
    assert.equal(await dual.locator('#focus').inputValue(), '');
    await dual.close();

    const empty = await fixture({ empty: true, legacy: true });
    const legacy = await upload(empty, 'landscape');
    assert.equal(legacy.verified, true, legacy.detail);
    assert.match(await src(empty, '16:9'), /landscape\.png/);
    await empty.close();

    const mismatched = await fixture({ editorRatio: '3:4' });
    const mismatch = await upload(mismatched, 'landscape', 3000);
    assert.equal(mismatch.ok, false, mismatch.detail);
    assert.equal(mismatch.needConfirm, true);
    assert.match(mismatch.detail, /未显示 16:9 预览/);
    assert.deepEqual(await mismatched.evaluate(() => window.uploads), []);
    await mismatched.close();

    const wrong = await fixture({ wrongCard: true });
    const rejected = await upload(wrong, 'landscape', 2200);
    assert.equal(rejected.ok, true, rejected.detail);
    assert.equal(rejected.verified, false);
    assert.equal(rejected.needConfirm, true);
    assert.match(rejected.detail, /缩略图未更新/);
    assert.match(await src(wrong, '3:4'), /landscape\.png/);
    assert.match(await src(wrong, '16:9'), /original/);
    await wrong.close();
    console.log('PASS cover: independent cards, empty cover, wrong editor ratio blocked, changes to the other card rejected');
  } finally {
    await browser.close();
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function mediaTests() {
  const ffmpeg = process.env.AH_FFMPEG_PATH || require('ffmpeg-static');
  const ffprobe = process.env.AH_FFPROBE_PATH || require('ffprobe-static').path;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-autohome-video-'));
  const cache = path.join(dir, 'cache');
  const exec = args => execFileSync(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', ...args], { windowsHide: true, timeout: 60000 });
  const probe = file => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' }));
  const checksum = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  try {
    const source = path.join(dir, '源视频 带空格.mov');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1:sample_rate=44100',
      '-c:v', 'libx265', '-threads', '2', '-x265-params', 'log-level=error:pools=1', '-pix_fmt', 'yuv420p10le', '-c:a', 'pcm_s16le', source]);
    const before = checksum(source);
    const [a, b] = await Promise.all([prepareVideo(source, cache), prepareVideo(source, cache)]);
    assert.equal(a.path, b.path, 'concurrent accounts share one preparation');
    const info = probe(a.path), v = info.streams.find(s => s.codec_type === 'video'), audio = info.streams.find(s => s.codec_type === 'audio');
    assert.equal(v.codec_name, 'h264'); assert.equal(v.pix_fmt, 'yuv420p'); assert.equal(v.avg_frame_rate, '30/1');
    assert.equal(audio.codec_name, 'aac'); assert.equal(audio.sample_rate, '48000'); assert.equal(audio.channels, 2);
    assert.equal(v.width, 640); assert.equal(v.height, 360); assert.equal(checksum(source), before);
    const bytes = fs.readFileSync(a.path);
    assert.ok(bytes.indexOf(Buffer.from('moov')) < bytes.indexOf(Buffer.from('mdat')), 'faststart index before media');
    assert.equal((await prepareVideo(source, cache)).reused, true);
    fs.writeFileSync(a.path, 'corrupt cached output');
    assert.equal((await prepareVideo(source, cache)).reused, false, 'bad cache must be rebuilt');
    const portrait = path.join(dir, 'portrait.mp4');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=60:duration=0.5', '-c:v', 'libx264', '-threads', '2', portrait]);
    const p = await prepareVideo(portrait, cache);
    assert.equal(p.width, 540); assert.equal(p.height, 960);
    assert.equal(probe(p.path).streams.filter(s => s.codec_type === 'audio').length, 0, 'silent input needs no fake audio');
    const rotated = path.join(dir, 'rotated.mp4');
    exec(['-display_rotation:v:0', '90', '-i', portrait, '-c', 'copy', rotated]);
    const rotatedResult = await prepareVideo(rotated, cache);
    assert.equal(rotatedResult.width, 960); assert.equal(rotatedResult.height, 540, 'phone rotation must be baked correctly');
    const uhd = path.join(dir, 'uhd.mp4');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=10:duration=0.3', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', uhd]);
    const scaled = await prepareVideo(uhd, cache);
    assert.equal(scaled.width, 1920); assert.equal(scaled.height, 1080);
    const hdr = path.join(dir, 'hdr.mp4');
    exec(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:duration=0.3', '-c:v', 'libx264', '-threads', '2', '-color_trc', 'smpte2084', hdr]);
    await assert.rejects(prepareVideo(hdr, cache), /HDR/);
    const corrupt = path.join(dir, 'broken.mp4'); fs.writeFileSync(corrupt, 'not a movie');
    await assert.rejects(prepareVideo(corrupt, cache), /解码|转换失败/);
    // Keep a valid moov but destroy media packets: header-only probing would accept it.
    const damaged = path.join(dir, 'damaged.mp4'); const copy = fs.readFileSync(p.path);
    const mdat = copy.indexOf(Buffer.from('mdat')); copy.fill(0xff, mdat + 4, copy.length); fs.writeFileSync(damaged, copy);
    await assert.rejects(prepareVideo(damaged, cache), /解码|转换失败|复检/);
    assert.ok(!fs.readdirSync(cache).some(name => name.includes('.partial.')), 'failed conversion cleans partial files');
    const oldPath = process.env.AH_FFMPEG_PATH; process.env.AH_FFMPEG_PATH = path.join(dir, 'missing.exe');
    try { await assert.rejects(prepareVideo(source, cache), /缺少视频预检工具/); }
    finally { if (oldPath === undefined) delete process.env.AH_FFMPEG_PATH; else process.env.AH_FFMPEG_PATH = oldPath; }
    console.log('PASS media: real HEVC 10bit + PCM → H.264/AAC, CFR, faststart, portrait/silent, original preserved, dedup/cache repair, HDR/corruption/missing tools blocked');
  } finally {
    // dir is generated by mkdtemp, and all generated assets stay inside it.
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => { configTests(); await draftTests(); await framesTests(); await stateTests(); await engineTests(); await pageTests(); await coverTests(); await mediaTests(); })()
  .catch(e => { console.error(e); process.exitCode = 1; });
