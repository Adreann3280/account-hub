'use strict';

// Local rendered fixtures only. Uses an ephemeral browser with network blocked.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { enterPublishPage, routeMatches } = require('../lib/publish-entry');
const { pickVideoCandidates, fillEditorField, waitUploadStarted } = require('../lib/publish');
const { waitForUploadComplete } = require('../lib/video-upload');

// Markup matches the current videoEditor/video-edit-table Vue templates, inspected
// read-only on 2026-11-08. mp-uploader defaults to accept="*/*" for video inputs.
const FORM = `<!doctype html><meta charset="utf-8">
  <nav><span>创作</span><span>管理</span></nav>
  <div class="video-editor-container">
    <div class="upload-before">
      <div class="upload-btn">
        <div class="mp-uploader-container">
          <input type="file" accept="*/*" class="upload-input" style="opacity:0">
          <button>视频上传</button>
        </div>
      </div>
    </div>
    <div class="upload-after" style="display:none">
      <div class="multiple-video-banner"><div class="mp-uploader-container">
        <input type="file" accept="*/*" class="upload-input" multiple>
      </div></div>
      <div class="edit-video-container"><div class="video-edit-table">
        <div class="uploading"><div class="video-info"><span class="status upload">上传27%</span>
          <div class="video-upload-detail"><span>已上传：512KB / 2.00MB</span><span>上传速度：256KB/s</span><span>剩余时间：00:06</span></div>
        </div></div>
        <div class="form">
        <div class="title row"><div class="label">标题</div><div class="content">
          <input type="text" placeholder="请填写标题（5-30个字）" class="text">
        </div></div>
        <div class="sub-title row"><div class="label">双标题</div><div class="content"><input type="text" placeholder="可选填" class="text"></div></div>
        <div class="cover row"><div class="label">封面</div><div class="content">
          <div class="mp-uploader-container cover-border"><input type="file" accept="image/*" class="upload-input"><div>上传封面</div></div>
        </div></div>
        <div class="summary row"><div class="label">简介</div><div class="content">
          <textarea placeholder="精彩的视频简介有益于提升视频的曝光率，最多支持200个字"></textarea>
        </div></div>
        <div class="btns"><button>存草稿</button><button>发布</button></div>
        </div>
      </div></div>
    </div>
  </div>
  <div style="display:none"><span class="status failed">上传失败</span></div>
  <script>
    document.querySelector('.upload-before input').addEventListener('change', () => {
      document.querySelector('.upload-before').style.display = 'none';
      document.querySelector('.upload-after').style.display = 'block';
    });
  </script>`;

async function main() {
  const platform = getPlatform('yidian');
  assert.equal(platform.publish.url, 'https://mp.yidianzixun.com/#/Writing/videoEditor');
  assert.equal(platform.entryWarmup, true, 'home warmup is required before entering the video editor');
  assert.deepEqual(platform.entry.ready, ['创作', '管理']);
  assert.equal(routeMatches('https://mp.yidianzixun.com/#/Home', platform.publish.url), false);
  assert.equal(routeMatches('https://mp.yidianzixun.com/#/Writing/articleEditor', platform.publish.url), false);

  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  try {
    const context = await browser.newContext();
    // All URLs, including the real-looking publishing URL, stay inside this fixture.
    await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: FORM }));
    const page = await context.newPage();
    await page.goto('https://mp.yidianzixun.com/#/Home');
    const entered = await enterPublishPage(page, platform, platform.publish.url, {
      routeTimeoutMs: 500, stableMs: 50, warmTimeoutMs: 100,
    });
    assert.equal(entered.ok, true, JSON.stringify(entered));
    assert.equal(routeMatches(page.url(), platform.publish.url), true);

    const candidates = await pickVideoCandidates(page, platform.publish.selectors.video);
    assert.equal(candidates.length, 1, 'wildcard video input must be eligible and image input excluded');
    assert.equal(await candidates[0].locator.getAttribute('accept'), '*/*');
    assert.equal(await candidates[0].locator.evaluate(el => !!el.closest('.upload-before')), true);
    await candidates[0].locator.setInputFiles({
      name: 'fixture-video.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(2048),
    });
    assert.equal(await page.locator('.upload-before input[type=file]').evaluate(el => el.files[0].name), 'fixture-video.mp4');
    assert.equal(await page.locator('.cover input[type=file]').evaluate(el => el.files.length), 0);

    const started = await waitUploadStarted(page, 'fixture-video.mp4', 500, { hits: [] });
    assert.equal(started.ok, true, JSON.stringify(started));
    const uploadOptions = { statusSelectors: (platform.publish.upload || {}).statusSelectors, timeoutMs: 0 };
    const pending = await waitForUploadComplete(page, uploadOptions);
    assert.equal(pending.state, 'timeout', '上传27% must not confirm completion');
    assert.match(pending.detail, /上传中|27%/);
    await page.locator('.video-edit-table .uploading .status').evaluate(el => {
      el.className = 'status success'; el.textContent = '上传成功';
      el.parentElement.querySelector('.video-upload-detail').remove();
    });
    const completed = await waitForUploadComplete(page, { ...uploadOptions, timeoutMs: 500, stepMs: 1 });
    assert.equal(completed.state, 'ready', JSON.stringify(completed));

    await fillEditorField(page, platform.publish.selectors.title, '一点号视频测试标题', 1500);
    await fillEditorField(page, platform.publish.selectors.desc, '隔离测试的视频简介', 1500);
    assert.equal(await page.locator('.title input').inputValue(), '一点号视频测试标题');
    assert.equal(await page.locator('.sub-title input').inputValue(), '', 'optional alternate title must not receive the main title');
    assert.equal(await page.locator('.summary textarea').inputValue(), '隔离测试的视频简介');
    await page.locator('.video-edit-table .uploading .status').evaluate(el => {
      el.className = 'status failed'; el.textContent = '上传失败';
    });
    assert.equal((await waitForUploadComplete(page, uploadOptions)).state, 'failed');
    await page.locator('.video-edit-table .uploading .status').evaluate(el => {
      el.textContent = '该视频与已添加的视频重复';
    });
    assert.equal((await waitForUploadComplete(page, uploadOptions)).state, 'failed', 'platform failed status must handle custom duplicate-file messages');
    console.log('PASS yidian video: warmup/hash route, wildcard upload input, image exclusion, upload progress/completion/failure, distinct title and summary fields');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
