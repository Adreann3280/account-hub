'use strict';

// Real frontend, disposable browser storage and a fixture-only server. Never opens account windows.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-editor-ui-'));
process.env.AH_DATA_DIR = isolated;
const { PLATFORMS } = require('../lib/platforms');
const { parseArticleBlocks } = require('../lib/article-layout');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const dataUrl = 'data:image/png;base64,' + png.toString('base64');
const accounts = [{ id: 'editor-fixture', platform: 'toutiao', platformName: '今日头条', nickname: '编辑器测试', summary: {}, loginState: 'logged_in' }];
const app = express();
app.use(express.json());
const writes = [];
app.post('/api/article/import-word', express.raw({ type: () => true, limit: '25mb' }), (req, res) => {
  writes.push(req.path);
  res.json({ ok: true, html: '<h2>Word 标题</h2><p><strong>Word 加粗</strong>与<u>Word 下划线</u></p>', messages: [] });
});
app.use('/api', (req, res) => {
  if (req.method === 'POST' && req.path === '/tencent-sync/close') return res.json({ ok: true });
  if (req.method === 'POST' && req.path === '/distribute/sync-plan') {
    const ids = req.body.accountIds || [];
    return res.json({ ok: true, plan: { requestedAccountIds: ids, directAccountIds: ids, covered: [], unknown: [], unselectedSyncTargets: [] } });
  }
  if (req.method !== 'GET') {
    writes.push(req.originalUrl);
    return res.status(400).json({ ok: false, error: 'This fixture does not publish or change accounts.' });
  }
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { running: false, enabled: false } });
  res.json({ ok: true, items: [], jobs: [], accounts: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
    await context.addInitScript(({ origin }) => {
      if (location.origin !== origin || location.pathname !== '/') return;
      localStorage.setItem('ah_dist_draft_v1', JSON.stringify({
        type: 'article', title: '上次的标题', desc: '上次的正文', topics: '上次的话题',
        articleBlocks: [{ type: 'text', text: '上次的正文', html: '<p><strong>上次的正文</strong></p>' }],
        overrides: { toutiao: { title: '上次的平台标题', desc: '上次的平台正文' } },
      }));
      localStorage.setItem('fixture-other-preference', 'keep');
    }, { origin });
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') || route.request().url().startsWith('data:') ? route.continue() : route.abort());
    const uploadedMedia = new Map();
    const requestForm = request => new Response(request.postDataBuffer(), { headers: { 'content-type': request.headers()['content-type'] } }).formData();
    await context.route('**/api/distribute/media', async route => {
      const form = await requestForm(route.request()), mediaId = 'fixture-media-' + uploadedMedia.size;
      uploadedMedia.set(mediaId, form);
      await route.fulfill({ json: { ok: true, mediaId } });
    });
    await context.route('**/api/distribute/preview', async route => {
      const json = (route.request().headers()['content-type'] || '').includes('application/json');
      const body = json ? route.request().postDataJSON() : Object.fromEntries(await requestForm(route.request()));
      await route.fulfill({ json: { ok: true, contentType: body.contentType, images: [], mediaErrors: [], items: [{ accountId: accounts[0].id, platform: 'toutiao', platformName: '今日头条', title: body.title, desc: body.desc, topics: [], blocked: false, limits: {}, warnings: [], charCount: {} }] } });
    });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    assert.deepEqual(await page.evaluate(() => ({
      title: document.querySelector('#distTitle').value,
      desc: document.querySelector('#distDesc').value,
      topics: document.querySelector('#distTopics').value,
      article: document.querySelector('#distArticlePreview').textContent,
      overrides: S.distOverrides,
      draft: localStorage.getItem('ah_dist_draft_v1'),
      preference: localStorage.getItem('fixture-other-preference'),
    })), { title: '', desc: '', topics: '', article: '', overrides: {}, draft: null, preference: 'keep' });
    console.log('PASS: legacy distribution text and per-platform overrides are cleared on entry.');
    await page.check('input[name="distType"][value="article"]');
    await page.fill('#distTitle', '合并图文编辑测试');
    assert.equal(await page.locator('#distDesc').isVisible(), false, 'article mode has a single visible body editor');
    assert.equal(await page.locator('#distArticlePreview').getAttribute('contenteditable'), 'true');
    assert.equal(await page.locator('#distArticleFormatTools').isVisible(), true);

    const state = () => page.evaluate(() => {
      const form = buildDistForm(true);
      return { text: form.get('desc'), blocks: JSON.parse(form.get('articleBlocks') || 'null'), images: form.getAll('images').map(file => file.name) };
    });
    const htmlOf = result => result.blocks.filter(block => block.type === 'text').map(block => block.html || '').join('');
    const validateServer = result => {
      const parsed = parseArticleBlocks(result.blocks, result.images.map(name => ({ name })), result.text);
      assert.equal(parsed.filter(block => block.type === 'text').map(block => block.text).join(''), result.text);
      return parsed;
    };
    const paste = (html, text = '') => page.evaluate(({ html, text }) => {
      const field = S.distType === 'article' ? document.querySelector('#distArticlePreview') : document.querySelector('#distDesc');
      field.focus();
      const data = new DataTransfer();
      if (html) data.setData('text/html', html);
      if (text) data.setData('text/plain', text);
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
      field.dispatchEvent(event);
      return event.defaultPrevented;
    }, { html, text });
    const selectText = (text, collapse = false) => page.evaluate(({ text, collapse }) => {
      const editor = document.querySelector('#distArticlePreview');
      editor.focus();
      const nodes = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = nodes.nextNode())) {
        const index = node.nodeValue.indexOf(text);
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index); range.setEnd(node, index + text.length);
        if (collapse) range.collapse(false);
        const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        return true;
      }
      throw new Error('Could not select editor text: ' + text);
    }, { text, collapse });
    const atEnd = () => page.evaluate(() => {
      const editor = document.querySelector('#distArticlePreview'); editor.focus();
      const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    });

    await paste('<h2>文章标题</h2><p style="text-align:center;color:rgb(42,84,110);position:fixed" onclick="window.BAD=1"><strong>加粗内容</strong>和<u>下划线内容</u></p><ul><li>列表一</li><li>列表二</li></ul><img src="' + dataUrl + '" onload="window.BAD=2"><p>图片后的正文保留</p><script>window.BAD=3</script><iframe src="https://invalid.example"></iframe><p><a href="javascript:window.BAD=4">安全链接文字</a></p>');
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    let result = await state(), rich = htmlOf(result);
    validateServer(result);
    assert.match(rich, /<(strong|b)\b[^>]*>加粗内容/);
    assert.match(rich, /<u\b[^>]*>下划线内容/);
    assert.match(rich, /<h2\b/); assert.match(rich, /<ul\b/);
    assert.match(rich, /text-align:\s*center/i);
    assert.ok(result.text.indexOf('加粗内容') < result.text.indexOf('图片后的正文保留'));
    assert.equal(result.blocks.filter(block => block.type === 'image').length, 1);
    assert.equal(await page.locator('#distArticlePreview img').count(), 1);
    assert.equal(await page.evaluate(() => window.BAD), undefined);
    assert.ok(!/onload|onclick|javascript:|<script|<iframe|position:\s*fixed/i.test(rich), 'import strips active markup and layout escape styles');
    assert.equal(result.text.includes('【图片'), false);
    console.log('PASS: one visible article editor preserves safe formatting and inline picture order.');

    await selectText('加粗内容', true);
    await page.keyboard.type('新增');
    result = await state(); rich = htmlOf(result);
    validateServer(result);
    assert.match(result.text, /加粗内容新增/);
    assert.match(rich, /<(strong|b)\b[^>]*>加粗内容新增/);
    assert.match(rich, /<u\b[^>]*>下划线内容/);
    await selectText('正文保留');
    await page.locator('[data-article-command="bold"]').click();
    await page.locator('[data-article-command="underline"]').click();
    const applied = await page.evaluate(() => {
      const editor = document.querySelector('#distArticlePreview');
      const nodes = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT); let node;
      while ((node = nodes.nextNode())) if (node.nodeValue.includes('正文保留')) {
        const style = getComputedStyle(node.parentElement);
        let underlined = false;
        for (let parent = node.parentElement; parent && parent !== editor; parent = parent.parentElement) {
          if (getComputedStyle(parent).textDecorationLine.includes('underline')) underlined = true;
        }
        return { bold: Number(style.fontWeight) >= 600, underlined };
      }
      return null;
    });
    assert.deepEqual(applied, { bold: true, underlined: true }, 'toolbar keeps selected text when focus moves to its buttons');
    result = await state(); rich = htmlOf(result);
    assert.match(rich, /正文保留/); assert.match(rich, /<(?:u|span)[^>]*(?:>|underline)/);

    await selectText('正文保留');
    await paste('<em>替换正文</em>');
    await page.waitForFunction(() => buildDistForm(true).get('desc').includes('替换正文'));
    result = await state();
    validateServer(result);
    assert.ok(!result.text.includes('正文保留'));
    assert.match(result.text, /图片后的替换正文/);
    assert.match(htmlOf(result), /<(em|i)\b[^>]*>替换正文/);
    assert.match(htmlOf(result), /加粗内容新增/);
    assert.equal(result.images.length, 1);
    console.log('PASS: real typing and toolbar edits retain formatting; rich paste replaces only the selection.');

    const beforeFailure = JSON.stringify(await state());
    await atEnd();
    await paste('<p>不可读图片</p><img src="file:///C:/missing/never-read.png">');
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').classList.contains('error'));
    assert.equal(JSON.stringify(await state()), beforeFailure, 'failed image resolution preserves text, styles and files atomically');
    await page.locator('[data-remove-dist-image="0"]').click();
    result = await state();
    assert.equal(result.images.length, 0); assert.equal(result.blocks.some(block => block.type === 'image'), false);
    assert.match(htmlOf(result), /加粗内容新增/);
    assert.match(htmlOf(result), /<u\b[^>]*>下划线内容/);
    console.log('PASS: failed paste is atomic and removing a picture preserves article text styles.');

    // Fixture Word route feeds real import handlers, without touching the local service.
    await atEnd();
    await page.setInputFiles('#distWordFile', { name: 'format.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('fixture-only document') });
    await page.waitForFunction(() => buildDistForm(true).get('desc').includes('Word 下划线'));
    result = await state();
    assert.match(htmlOf(result), /<(strong|b)\b[^>]*>Word 加粗/);
    assert.match(htmlOf(result), /<u\b[^>]*>Word 下划线/);
    validateServer(result);
    assert.equal(await page.evaluate(() => localStorage.getItem('ah_dist_draft_v1')), null);
    console.log('PASS: Word import retains bold and underline in the current article.');

    await page.check('[data-acc="editor-fixture"]');
    const popupEvent = page.waitForEvent('popup');
    await page.locator('#distAccounts [data-platform-window="toutiao"]').first().click();
    const popup = await popupEvent;
    popup.on('pageerror', error => errors.push(error.message));
    await popup.waitForFunction(() => document.querySelector('#media').textContent.includes('Word 下划线'));
    assert.equal(await popup.locator('#media strong, #media b').filter({ hasText: 'Word 加粗' }).count(), 1);
    assert.equal(await popup.locator('#media u').filter({ hasText: 'Word 下划线' }).count(), 1);
    await popup.close();
    console.log('PASS: platform popup renders the same rich article; backend layout validation accepts browser text and HTML.');

    const shots = path.join(__dirname, '..', 'shots'); fs.mkdirSync(shots, { recursive: true });
    await page.locator('#distArticlePreviewWrap').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, 'article-editor-ui.png') });
    await page.setViewportSize({ width: 820, height: 930 });
    await page.locator('#distArticlePreviewWrap').scrollIntoViewIfNeeded();
    const bounds = await page.locator('#distArticlePreviewWrap').boundingBox();
    const contentBounds = await page.locator('#distContent').boundingBox();
    await page.screenshot({ path: path.join(shots, 'article-editor-narrow.png') });
    assert.ok(bounds.width > 180 && bounds.width <= contentBounds.width && bounds.x >= contentBounds.x && bounds.x + bounds.width <= contentBounds.x + contentBounds.width + 1, 'editor fits the narrow desktop workspace: ' + JSON.stringify({ bounds, contentBounds }));

    await page.setViewportSize({ width: 1440, height: 1050 });
    await page.check('input[name="distType"][value="imageText"]');
    assert.equal(await page.locator('#distDesc').isVisible(), true);
    assert.equal(await page.locator('#distArticlePreviewWrap').isVisible(), false);
    await page.fill('#distDesc', '图文文案');
    await paste('<p><strong>图文粘贴文字</strong></p><img src="' + dataUrl + '">');
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    assert.equal(await page.evaluate(() => S.distType), 'imageText');
    assert.match(await page.inputValue('#distDesc'), /图文文案.*图文粘贴文字/s);
    assert.equal((await state()).blocks, null);
    await page.fill('#distTopics', '本次话题');
    assert.equal(await page.evaluate(() => localStorage.getItem('ah_dist_draft_v1')), null, 'editing title, body and topics creates no persistent draft');
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    assert.deepEqual(await page.evaluate(() => ({
      title: document.querySelector('#distTitle').value,
      desc: document.querySelector('#distDesc').value,
      topics: document.querySelector('#distTopics').value,
      draft: localStorage.getItem('ah_dist_draft_v1'),
      preference: localStorage.getItem('fixture-other-preference'),
    })), { title: '', desc: '', topics: '', draft: null, preference: 'keep' });
    await page.check('input[name="distType"][value="article"]');
    assert.equal(await page.locator('#distArticlePreview').innerText(), '');
    assert.deepEqual((await state()).blocks, []);
    await page.fill('#distTitle', '本次文章标题');
    await paste('<p><strong>本次文章正文</strong></p>');
    await page.waitForFunction(() => buildDistForm(true).get('desc').includes('本次文章正文'));
    assert.equal(await page.evaluate(() => localStorage.getItem('ah_dist_draft_v1')), null);
    const reopened = await context.newPage();
    reopened.on('pageerror', error => errors.push(error.message));
    await reopened.goto(origin, { waitUntil: 'networkidle' });
    await reopened.click('[data-view="distribute"]');
    assert.equal(await reopened.inputValue('#distTitle'), '');
    assert.equal(await reopened.inputValue('#distDesc'), '');
    assert.equal(await reopened.inputValue('#distTopics'), '');
    await reopened.close();
    await page.reload({ waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]');
    await page.check('input[name="distType"][value="article"]');
    assert.equal(await page.inputValue('#distTitle'), '');
    assert.equal(await page.locator('#distArticlePreview').innerText(), '');
    assert.deepEqual((await state()).blocks, []);
    console.log('PASS: reload starts with empty title, body, topics and rich article; unrelated preferences survive.');
    assert.deepEqual(writes, ['/api/article/import-word'], 'test makes no account changes or publishing requests');
    assert.deepEqual(errors, []);
    console.log('PASS: narrow desktop editor and unchanged gallery editing; no account or publishing calls.');
    console.log('Screenshots: ' + path.join(shots, 'article-editor-ui.png') + ', ' + path.join(shots, 'article-editor-narrow.png'));
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    const target = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(target.startsWith(temporaryRoot) && path.basename(target).startsWith('ah-article-editor-ui-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
