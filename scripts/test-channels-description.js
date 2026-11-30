'use strict';
// Synthetic editors and in-memory jobs. Uses a fresh browser without account profiles.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { adapt } = require('../lib/adapt');
const { getPlatform } = require('../lib/platforms');
const { composeBody, fillEditorField, readUploadReadyProbe } = require('../lib/publish');
const { engineFixture } = require('./test-distribute-continuation');
const { readEditableText } = require('../lib/publish-common');

async function main() {
  const platform = getPlatform('channels');
  const input = { title: '视频标题', desc: '文案第一行\n文案第二行😀', topics: ['#智慧纯电SUV#智驾#新车', '智驾'] };
  const adapted = adapt(input, 'channels');
  assert.deepEqual(adapted.topics, ['智慧纯电SUV', '智驾', '新车']);
  const text = composeBody(adapted, platform);
  assert.ok(text.endsWith('#智慧纯电SUV #智驾 #新车'));
  const limited = adapt({ ...input, topics: ['#甲#乙#丙'] }, 'channels', { topicMax: 2 });
  assert.deepEqual(limited.topics, ['甲', '乙']);

  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage();
    const requests = [];
    await page.route('**/*', route => { requests.push(route.request().url()); return route.abort(); });
    const mount = async () => {
      await page.setContent('<textarea id="decoy">外层输入框</textarea><div class="wujie_iframe"></div>');
      await page.evaluate(() => {
        const root = document.querySelector('.wujie_iframe').attachShadow({ mode: 'open' });
        root.innerHTML = '<div class="upload">上传中<input type="file" accept="video/*" hidden></div>' +
          '<div class="input-editor" role="textbox" contenteditable>\u200b</div>' +
          '<div class="quick-btns"><button class="finder-tag-wrap btn" type="button">#话题</button></div>';
        const editor = root.querySelector('.input-editor');
        window.topicClicks = 0;
        root.querySelector('button').addEventListener('click', () => {
          window.topicClicks++;
          editor.focus();
          document.execCommand('insertText', false, '#');
        });
      });
    };
    await mount();
    const selectors = platform.publish.selectors.desc;
    const options = { inputMode: platform.publish.descInput };
    assert.equal(await fillEditorField(page, selectors, text, 3000, options), 'channels:topics');
    assert.equal(await page.evaluate(() => window.topicClicks), 3);
    assert.equal(await page.locator('#decoy').inputValue(), '外层输入框');
    await fillEditorField(page, selectors, text, 3000, options);
    assert.equal((await page.locator('.input-editor').innerText()).trim(), text, 'retry replaces all content');
    assert.equal(await page.evaluate(() => window.topicClicks), 6);
    await mount();
    await fillEditorField(page, selectors, text, 3000, options);
    assert.equal(await page.evaluate(() => window.topicClicks), 3, 'recreated shadow editor is located again');
    await fillEditorField(page, selectors, '只有文案\n第二行', 3000, options);
    assert.equal((await page.locator('.input-editor').innerText()).trim(), '只有文案\n第二行');
    assert.equal(await page.evaluate(() => window.topicClicks), 3, 'plain copy does not create topics');

    const paragraphs = '视频标题\n正文包含#配对话题# 和#普通话题\n\n#末尾话题';
    await fillEditorField(page, selectors, paragraphs, 3000, options);
    assert.equal((await readEditableText(page.locator('.input-editor'))).trim(), paragraphs);
    assert.equal((await require('../lib/rpa').readText(page.locator('.input-editor'))).trim(), paragraphs);
    await fillEditorField(page, selectors, paragraphs, 3000, options);
    assert.equal((await readEditableText(page.locator('.input-editor'))).trim(), paragraphs, 'paired hashtags and blank lines survive retry');
    await page.setContent('<div contenteditable="true"></div>');
    await fillEditorField(page, ['[contenteditable]'], paragraphs, 3000);
    assert.equal(await readEditableText(page.locator('[contenteditable]')), paragraphs, 'generic rich editor preserves paragraph breaks');
    await page.locator('[contenteditable]').evaluate(el => {
      el.innerHTML = '<p>第一行</p><p><br></p><p><br></p><p>第四行</p>';
    });
    assert.equal(await readEditableText(page.locator('[contenteditable]')), '第一行\n\n\n第四行', 'multiple intentional blank lines are preserved');

    // Exercise the production upload/fill path with the actual platform configuration.
    const fixturePage = new Proxy(page, { get(target, key) {
      if (key === 'screenshot') return async () => {};
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    for (const delay of ['none', 'editor', 'uploader']) {
      const delayed = delay === 'editor';
      await mount();
      if (delayed) await page.locator('.input-editor').evaluate(el => el.remove());
      if (delay === 'uploader') {
        await page.locator('.upload input').evaluate(el => el.remove());
        await page.evaluate(() => setTimeout(() => {
          const root = document.querySelector('.wujie_iframe').shadowRoot;
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = 'video/*';
          input.hidden = true;
          root.querySelector('.upload').append(input);
        }, 300));
      }
      const fixture = engineFixture('lib/publish.js', {
        platform: 'channels',
        publish: { ...platform.publish, noCover: true },
        makePage: () => fixturePage,
        uploadFiles: async locator => locator.evaluate(el => {
          const transfer = new DataTransfer();
          transfer.items.add(new File(['fixture'], 'fixture.mp4', { type: 'video/mp4' }));
          el.files = transfer.files;
        }),
        waitForUploadComplete: async (current, options) => {
          if (delayed) {
            await mount();
            await options.onProgress({ state: 'unknown', detail: '上传状态待确认' });
          }
          assert.equal((await page.locator('.input-editor').innerText()).trim(), text);
          assert.equal(await page.evaluate(() => window.topicClicks), 3);
          return { state: 'ready', detail: '上传完成' };
        },
      });
      const job = fixture.create('channels-normal-entry-' + delay, 'fill');
      job.content.title = '';
      job.content.desc = text;
      await fixture.run(job.id);
      assert.equal(job.items[0].readyForPublish, true, JSON.stringify(job.items[0]));
      assert.equal(await page.evaluate(() => window.topicClicks), 3, 'verified prefill is reused without duplicate topics');
    }
    await mount();
    await page.locator('.input-editor').evaluate(el => {
      const video = document.createElement('video');
      const container = document.createElement('div');
      container.className = 'capture-video-container';
      video.className = 'video-element';
      container.append(video);
      el.getRootNode().append(container);
      Object.defineProperty(video, 'currentSrc', { configurable: true, value: 'blob:local-preview' });
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });
    });
    const probe = () => readUploadReadyProbe(page, platform.publish.upload.readyProbe);
    assert.equal(await probe(), null, 'local preview cannot confirm upload');
    const video = page.locator('video.video-element');
    await video.evaluate(el => {
      Object.defineProperty(el, 'currentSrc', { configurable: true, value: 'https://fixture.invalid/uploaded.mp4' });
      Object.defineProperty(el, 'readyState', { configurable: true, value: 0 });
    });
    assert.equal(await probe(), null, 'unloaded remote video cannot confirm upload');
    await video.evaluate(el => Object.defineProperty(el, 'readyState', { configurable: true, value: 4 }));
    assert.equal((await probe()).state, 'ready', 'loaded remote video inside shadow root confirms upload');
    const previewFrame = {
      url: () => 'https://channels.weixin.qq.com/micro/content/iframe/post-card.html',
      locator: selector => page.locator(selector),
      evaluate: (...args) => page.evaluate(...args),
    };
    const framedPage = { url: () => 'about:blank', frames: () => [previewFrame] };
    assert.equal((await readUploadReadyProbe(framedPage, platform.publish.upload.readyProbe)).state, 'ready', 'preview iframe is checked separately from the editor document');
    await video.evaluate(el => { el.hidden = true; });
    assert.equal((await probe()).state, 'ready', 'decoded remote capture video confirms upload inside a hidden crop dialog');
    await video.evaluate(el => Object.defineProperty(el, 'error', { configurable: true, value: { code: 4 } }));
    assert.equal(await probe(), null, 'failed remote video cannot confirm upload');
    assert.deepEqual(requests, []);
  } finally {
    await browser.close();
  }

  // The completion detector may keep waiting. Copy must already be present.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fixture = engineFixture('lib/publish.js', {
    platform: 'channels',
    publish: { titleAsText: true, upload: platform.publish.upload },
    waitForUploadComplete: async () => { await gate; return { state: 'timeout', detail: 'completion unknown' }; },
    click: async () => { throw new Error('Unexpected submit'); },
  });
  const job = fixture.create('channels-copy-before-completion', 'submit');
  const run = fixture.run(job.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(job.items[0].steps.some(step => step.name === '上传中填写正文' && step.ok));
  assert.equal(job.items[0].videoUpload, 'uploading');
  release();
  await run;
  assert.equal(job.items[0].status, 'need_confirm');
  assert.ok(!job.items[0].steps.some(step => step.name === '点击发布'));
  console.log('PASS channels description: joined topics, limits, shadow editor, topic button, retry, remount, early copy and incomplete upload');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
