'use strict';
// Local pages, temporary media and virtual clocks. No live platform/account access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright-core');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-rpa-locators-'));
process.env.AH_DATA_DIR = temporary;
const { pickVideoCandidates, dropFileOnPage, waitForForm } = require('../lib/publish');
const { pickSelector, probeForm, setFilesFromDataTransfer } = require('../lib/publish-common');
const { classifyUpload, readUploadSnapshot, waitForUploadComplete } = require('../lib/video-upload');
const { PLATFORMS } = require('../lib/platforms');
const { findArticleBody } = require('../lib/article-images');

async function progressTests() {
  async function run(sequence) {
    let now = 0;
    let index = 0;
    const sandbox = { module: { exports: {} }, Date: { now: () => now } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/video-upload.js'), 'utf8'), sandbox);
    const page = {
      frames: () => [{ evaluate: async () => sequence[Math.min(index, sequence.length - 1)] }],
      waitForTimeout: async ms => { now += ms; index++; },
    };
    return sandbox.module.exports.waitForUploadComplete(page, { timeoutMs: 20, stepMs: 1, latchProgress: true });
  }
  const progress = value => ({ text: '', progress: [value] });
  const unknown = { text: '', progress: [] };
  assert.equal((await run([unknown])).state, 'timeout', 'retry exhaustion never becomes completion');
  assert.equal((await run([progress(96), unknown])).state, 'timeout', '96% cannot complete');
  assert.equal((await run([progress(100), unknown])).state, 'ready', 'retain a real transient 100%');
  assert.equal((await run([progress(100), { text: '上传失败', progress: [] }])).state, 'failed');
  assert.equal((await run([progress(100), { text: '转码中', progress: [] }, unknown])).state, 'timeout',
    'processing invalidates historical completion');
  assert.equal((await run([progress(100), progress(20), unknown])).state, 'timeout',
    'a restarted upload must not reuse the old completion');
  assert.equal(classifyUpload({ text: '上传失败', status: 'ready' }).state, 'failed');
  assert.equal(classifyUpload({ text: '转码中', status: 'ready' }).state, 'uploading');
  assert.equal(classifyUpload({ text: '', status: 'ready', progress: [35] }).state, 'uploading');
  const frames = ['ready', 'failed'].map(status => ({ evaluate: async () => ({ text: '', status, progress: [] }) }));
  assert.equal((await waitForUploadComplete({ frames: () => frames }, { timeoutMs: 0 })).state, 'failed',
    'a completed main frame cannot mask an iframe failure');
  console.log('PASS completion: incomplete/failed/processing/reset states and transient 100%');
}

async function locatorTests() {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage();
    const videoFile = path.join(temporary, 'fixture.mp4');
    fs.writeFileSync(videoFile, 'isolated fixture');
    await page.setContent(`<div>上传视频<input name="media" type="file" accept="video/*" hidden>
      <input name="media" type="file" accept="video/*" hidden></div>
      <input name="cover" type="file"><input name="subtitle" type="file">
      <input type="file" accept="image/*"><input type="file" accept="video/*" disabled>
      <div class="shadow-host"></div><div class="shadow-host"></div>
      <iframe sandbox="allow-scripts" srcdoc='<input name="media" type="file" accept="video/*"><input id="article-title">'></iframe>`);
    await page.evaluate(() => {
      for (const host of document.querySelectorAll('.shadow-host')) {
        host.attachShadow({ mode: 'open' }).innerHTML = '<input name="media" type="file" accept="video/*">';
      }
    });
    const child = page.frames().find(frame => frame !== page.mainFrame());
    await child.waitForSelector('input[type=file]');
    const candidates = await pickVideoCandidates(page, ['input[name="media"]', 'input[type=file]']);
    assert.equal(candidates.length, 5, 'distinct identical inputs survive; repeated selectors dedup; cover/subtitle/disabled excluded');
    for (let i = 0; i < candidates.length; i++) {
      await candidates[i].locator.evaluate((el, index) => { el.dataset.fixtureIndex = String(index); }, i);
    }
    assert.equal(await page.locator('[data-fixture-index]').count(), 4, 'main frame and shadow candidates');
    assert.equal(await child.locator('[data-fixture-index]').count(), 1, 'child frame candidate');
    // Use the returned locator itself for native file delivery in each DOM scope.
    for (const candidate of candidates) {
      await setFilesFromDataTransfer(candidate.locator, videoFile);
      assert.equal(await candidate.locator.evaluate(el => el.files[0].name), 'fixture.mp4');
    }
    const title = await pickSelector(page, ['#article-title'], { editable: true });
    assert.ok(title, 'article fields in a child frame can be located');
    await title.fill('隔离文章标题');
    assert.equal(await child.locator('#article-title').inputValue(), '隔离文章标题');
    await page.setContent('<iframe srcdoc=\'<input type="file" accept="video/*"><input id="title">\'></iframe>');
    await page.frames()[1].waitForSelector('#title');
    const form = await probeForm(page, { title: ['#title'] });
    assert.equal(form.files, 1, 'normal form detection includes iframe file inputs');
    assert.equal(form.titleCount, 1);
    const ready = await waitForForm(page, { publish: { selectors: { title: ['#title'] } } }, 100);
    assert.ok(ready.total > 0 && ready.counts.files === 1, 'normal upload entry recognizes the nested form');

    const missing = await dropFileOnPage(page, ['#missing-upload'], videoFile);
    assert.equal(missing.ok, false);
    await page.setContent('<div class="drop" hidden></div><div class="drop" style="width:200px;height:80px">上传视频</div>');
    await page.evaluate(() => {
      window.dropEvents = [];
      for (const type of ['dragenter', 'dragover', 'drop']) document.addEventListener(type, event => {
        window.dropEvents.push({ type, names: [...event.dataTransfer.files].map(file => file.name) });
      });
    });
    const result = await dropFileOnPage(page, ['.drop'], videoFile);
    assert.equal(result.ok, true, result.detail);
    const events = await page.evaluate(() => window.dropEvents);
    assert.deepEqual(events.map(row => row.type), ['dragenter', 'dragover', 'drop']);
    assert.deepEqual(events.at(-1).names, ['fixture.mp4']);
    assert.equal((await page.locator('.drop').nth(1).boundingBox()).x + 100, result.at.x);
    assert.equal((await dropFileOnPage(page, ['.drop'], path.join(temporary, 'missing.mp4'))).ok, false);
    assert.equal(await page.evaluate(() => window.dropEvents.length), 3, 'read failure cannot dispatch a partial drop');
    console.log('PASS locators: identical inputs, shadow roots, isolated iframe, safe native delivery and targeted drag');

    const input = '<input data-target type="file" accept="video/*" hidden>';
    const videoFixtures = {
      douyin: '<div class="semi-tabs-content semi-tabs-content-top"><div class="semi-tabs-pane-active semi-tabs-pane">' + input + '</div><div hidden>' + input + '</div></div>',
      xiaohongshu: '<input class="upload-input" data-target type="file" accept="video/*">',
      channels: '<div class="wujie_iframe"></div>',
      kuaishou: '<div id="joyride-wrapper">' + input + '</div>',
      bilibili: '<div class="bcc-upload-wrapper">' + input + '</div>',
      zhihu: '<input class="VideoUploadButton-fileInput" data-target type="file" accept="video/*">',
      toutiao: '<div class="byte-upload xigua-upload-video-trigger upload-video-trigger-card no-tip">' + input + '</div>',
      baijiahao: '<div class="video-main-container"><input data-target type="file" accept=".mp4,.mov" hidden></div>',
      sohu: '<div class="container-section video-first"><input name="video" data-target type="file" accept="video/*"></div>',
      yiche: '<input id="fileUpload" data-target type="file" accept="video/*">',
      dongchedi: '<input data-target type="file" accept=".mp4">',
      yidian: '<div class="upload-before"><input class="upload-input" data-target type="file" accept="video/*"></div>',
    };
    const browserPlatforms = PLATFORMS.filter(platform => platform.contentTypes.includes('video') && platform.engine !== 'xccqc-api');
    for (const platform of browserPlatforms) {
      if (platform.publish.upload?.mode === 'drop') {
        const id = platform.id === 'weibo' ? 'area_video_button_upload_fixture' : 'browser_0';
        await page.setContent('<div hidden id="unused-drop"></div><div id="' + id + '" style="width:200px;height:80px">上传视频</div>');
        await page.evaluate(() => document.addEventListener('drop', event => { window.droppedOn = event.target.id; }));
        assert.equal((await dropFileOnPage(page, platform.publish.upload.target, videoFile)).ok, true, platform.id);
        assert.equal(await page.evaluate(() => window.droppedOn), id, platform.id);
        continue;
      }
      assert.ok(videoFixtures[platform.id], 'every browser video platform has a locator fixture: ' + platform.id);
      await page.setContent('<div>点击上传视频<input data-decoy type="file" accept="video/*"></div>' + videoFixtures[platform.id]);
      if (platform.id === 'channels') await page.evaluate(() => {
        document.querySelector('.wujie_iframe').attachShadow({ mode: 'open' }).innerHTML = '<div class="upload"><input data-target type="file" accept="video/*" hidden></div>';
      });
      const candidates = await pickVideoCandidates(page, platform.publish.selectors.video);
      assert.ok(candidates.length, platform.id);
      assert.equal(await candidates[0].locator.getAttribute('data-target'), '', 'platform component precedes generic inputs: ' + platform.id);
      await setFilesFromDataTransfer(candidates[0].locator, videoFile);
      assert.equal(await candidates[0].locator.evaluate(el => el.files[0].name), 'fixture.mp4');
      assert.equal(await page.locator('[data-decoy]').evaluate(el => el.files.length), 0, platform.id);
    }
    await page.setContent('<div hidden><input type="file" accept="video/*"></div><div aria-hidden="true"><input type="file" accept="video/*"></div><div><input data-target type="file" accept="video/*" hidden></div>');
    assert.equal((await pickVideoCandidates(page, ['input[type=file]'])).length, 1, 'inactive containers are excluded while a native hidden input stays usable');
    await page.setContent('<div class="container-section video-first"><div class="upload-area">上传视频' +
      '<label style="display:none"><input name="video" type="file" accept="video/mp4"></label></div>' +
      '<input id="decoy" type="file" accept="video/mp4"></div>');
    const sohu = PLATFORMS.find(platform => platform.id === 'sohu');
    const sohuInputs = await pickVideoCandidates(page, sohu.publish.selectors.video);
    assert.equal(await sohuInputs[0].locator.getAttribute('name'), 'video', 'hidden upload proxy precedes the inert sibling input');
    await setFilesFromDataTransfer(sohuInputs[0].locator, videoFile);
    assert.equal(await page.locator('#decoy').evaluate(el => el.files.length), 0);
    await page.setContent('<button>取消发布</button><button>发布视频</button>');
    const zhihu = PLATFORMS.find(platform => platform.id === 'zhihu');
    const publishButton = await pickSelector(page, zhihu.publish.selectors.submit);
    assert.equal(await publishButton.innerText(), '发布视频', 'publish selector cannot choose the cancel button');
    await page.setContent('<div id="container-section-1"><div>频道分类 汽车 <button id="category">请选择</button></div></div>' +
      '<button id="newcar" hidden>汽车体验</button>');
    await page.evaluate(() => {
      document.querySelector('#category').onclick = () => { document.querySelector('#newcar').hidden = false; };
      document.querySelector('#newcar').onclick = () => { document.querySelector('#category').textContent = '汽车体验'; document.querySelector('#newcar').hidden = true; };
    });
    const category = await require('../lib/sohu').fillRequired(page, null, {});
    assert.equal(category.ok, true, category.detail);
    console.log('PASS platform matrix: all ' + browserPlatforms.length + ' browser video platforms locate their own component or drop zone before generic controls.');

    const articleFixtures = {
      zhihu: '<div class="DraftEditor-root"><div data-target class="public-DraftEditor-content" contenteditable="true">正文</div></div>',
      toutiao: '<div class="syl-editor"><div data-target class="ProseMirror" contenteditable="true">正文</div></div>',
      baijiahao: '<iframe srcdoc=\'<body data-target class="view" contenteditable="true">正文</body>\'></iframe>',
      sohu: '<div id="editor"><div data-target class="ql-editor" contenteditable="true">正文</div></div>',
      yiche: '<div class="yc-quill-editor"><div data-target class="ql-editor" contenteditable="true">正文</div></div>',
      autohome: '<div data-target class="editor-input" contenteditable="true">正文</div>',
      yidian: '<div data-target class="ql-editor" contenteditable="true">正文</div>',
    };
    // 只验证浏览器文章链的平台；星车场这类 API 平台没有也要不到选择器
    const articlePlatforms = PLATFORMS.filter(platform => platform.contentTypes.includes('article') && platform.engine !== 'xccqc-api');
    for (const platform of articlePlatforms) {
      assert.ok(articleFixtures[platform.id], platform.id);
      await page.setContent('<div class="ql-editor">只读预览</div><div class="article-title" contenteditable="true">标题</div>' + articleFixtures[platform.id]);
      if (platform.id === 'baijiahao') await page.frames()[1].waitForSelector('body[contenteditable]');
      const body = await findArticleBody(page, platform.publish.article.selectors.body);
      assert.ok(body, platform.id);
      assert.equal(await body.getAttribute('data-target'), '', platform.id);
    }
    await page.setContent('<div class="ql-editor" contenteditable="true">第一篇</div><div class="ql-editor" contenteditable="true">第二篇</div>');
    assert.equal(await findArticleBody(page, ['.ql-editor']), null, 'ambiguous bodies cannot silently select a different article');
    console.log('PASS article matrix: all ' + articlePlatforms.length + ' article platforms locate an editable body, including UEditor iframes; preview/title/ambiguous bodies are excluded.');
    for (const platform of ['sohu', 'yiche', 'autohome']) {
      await page.setContent('<iframe></iframe>');
      const frame = page.frames()[1];
      await frame.setContent(articleFixtures[platform]);
      const article = { title: '本次文章', desc: '本次正文', images: [] };
      const result = await require('../lib/article-word-upload').importWordArticle(page, platform,
        PLATFORMS.find(row => row.id === platform).publish.article, article, article);
      assert.equal(result.ok, true, platform + ': ' + result.detail);
      assert.equal(result.method, 'local-rpa');
      assert.equal(await frame.locator('[data-target]').innerText(), article.desc);
    }
    console.log('PASS article entry: local file/event article flows locate the body and controls inside the same iframe.');
    await page.setContent('<iframe></iframe><iframe></iframe>');
    for (const frame of page.frames().slice(1)) await frame.setContent(articleFixtures.yiche);
    const ambiguous = await require('../lib/article-word-upload').importWordArticle(page, 'yiche',
      PLATFORMS.find(row => row.id === 'yiche').publish.article, { desc: '新正文', images: [] }, { desc: '新正文' });
    assert.equal(ambiguous.code, 'ARTICLE_EDITOR_AMBIGUOUS');
    assert.equal(ambiguous.attempted, false);
    for (const frame of page.frames().slice(1)) assert.equal(await frame.locator('[data-target]').innerText(), '正文');

    await page.setContent('<div class="wujie_iframe"></div>');
    await page.evaluate(() => {
      const root = document.querySelector('.wujie_iframe').attachShadow({ mode: 'open' });
      root.innerHTML = '<div class="upload"><progress max="100" value="25"></progress><span>上传中</span></div><div contenteditable="true">上传成功</div><div aria-hidden="true">上传失败</div>';
    });
    assert.equal(classifyUpload(await page.evaluate(readUploadSnapshot)).state, 'uploading');
    await page.locator('.wujie_iframe .upload').evaluate(el => { el.innerHTML = '<span>上传成功</span>'; });
    assert.equal((await waitForUploadComplete(page, { timeoutMs: 1000, stepMs: 1 })).state, 'ready');
    await page.locator('.wujie_iframe .upload').evaluate(el => { el.innerHTML = '<span data-upload-failed>上传失败</span>'; });
    assert.equal((await waitForUploadComplete(page, { timeoutMs: 0 })).state, 'failed');
    await page.locator('.wujie_iframe').evaluate(el => { el.setAttribute('aria-hidden', 'true'); });
    assert.equal(classifyUpload(await page.evaluate(readUploadSnapshot)).state, 'unknown');
    console.log('PASS shadow status: upload progress, stable completion and failure are read inside the same shadow tree; editor text and hidden hosts stay excluded.');
  } finally { await browser.close(); }
}

(async () => { await progressTests(); await locatorTests(); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
