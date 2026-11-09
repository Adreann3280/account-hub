'use strict';
// Actual frontend in an isolated browser and fixture-only HTTP server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright-core');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-import-ui-'));
process.env.AH_DATA_DIR = isolated;
const { PLATFORMS } = require('../lib/platforms');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const dataUrl = 'data:image/png;base64,' + png.toString('base64');
const documentHtml = '<p>Word 开头</p><img src="' + dataUrl + '"><p>Word 中间</p><img src="' + dataUrl + '"><p>Word 结尾</p>';
const clipboardRtf = '{\\rtf1{\\pict\\pngblip ' + png.toString('hex') + '}}';
const accounts = [{ id: 'import-account', platform: 'toutiao', platformName: '今日头条', nickname: '导入测试', summary: {}, loginState: 'logged_in' }];
const inbox = [{ id: 'layout-inbox', contentType: 'article', status: 'pending', title: '带位置草稿', desc: '前段后段', images: [{ name: 'saved.png', url: '/uploads/saved.png' }], articleBlocks: [{ type: 'text', text: '前段' }, { type: 'image', imageIndex: 0 }, { type: 'text', text: '后段' }], accountIds: [], topics: [] }];
const patches = [], wordFiles = [], materialDrafts = [];
const app = express(); app.use(express.json());
app.post('/api/article/import-word', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
  const form = await new Response(req.body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
  const document = form.get('document'); wordFiles.push(document.name);
  if (/\.doc$/i.test(document.name)) return res.status(415).json({ ok: false, error: '旧版 .doc 暂不支持，请用 Word 另存为 .docx 后导入。' });
  if (document.name === 'large-result.docx') return res.json({ ok: true, html: '<p>合法的Word识别结果</p><!--' + ' '.repeat(25 * 1024 * 1024) + '-->', messages: [] });
  res.json({ ok: true, html: documentHtml, messages: [{ type: 'info', message: '已提取 Word 图片' }] });
});
app.post('/api/inbox', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
  const form = await new Response(req.body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
  const images = form.getAll('images');
  const item = { id: 'material-created-' + (materialDrafts.length + 1), status: 'pending', source: 'material-box',
    contentType: form.get('contentType'), title: form.get('title'), desc: form.get('desc'), topics: [], accountIds: [],
    articleBlocks: JSON.parse(form.get('articleBlocks') || 'null'),
    images: images.map(file => ({ name: file.name, url: '/uploads/' + encodeURIComponent(file.name) })) };
  materialDrafts.push(item); inbox.push(item); res.json({ ok: true, item });
});
app.patch('/api/inbox/:id', (req, res) => { patches.push(req.body); const item = inbox.find(row => row.id === req.params.id); Object.assign(item, req.body); res.json({ ok: true, item }); });
app.get('/uploads/:name', (req, res) => res.type('png').send(png));
app.use('/api', (req, res) => {
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/inbox') return res.json({ ok: true, items: inbox, total: inbox.length });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
  if (req.path === '/wechat-sync') return res.json({ ok: true, sync: { running: false, enabled: false } });
  return res.json({ ok: true, items: [], jobs: [], total: 0, scheduled: 0 });
});
app.use(express.static(path.join(__dirname, '..', 'public')));
(async () => {
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
    await context.route('**/*', route => route.request().url().startsWith(origin + '/') || route.request().url().startsWith('data:') ? route.continue() : route.abort());
    const media = new Map();
    await context.route('**/api/distribute/media', async route => {
      const form = await new Response(route.request().postDataBuffer(), { headers: { 'content-type': route.request().headers()['content-type'] } }).formData();
      const id = String(media.size); media.set(id, form); await route.fulfill({ json: { ok: true, mediaId: id } });
    });
    await context.route('**/api/distribute/preview', async route => {
      const json = (route.request().headers()['content-type'] || '').includes('application/json');
      const body = json ? route.request().postDataJSON() : Object.fromEntries(await new Response(route.request().postDataBuffer(), { headers: { 'content-type': route.request().headers()['content-type'] } }).formData());
      await route.fulfill({ json: { ok: true, contentType: body.contentType, images: [], items: [{ accountId: accounts[0].id, platform: 'toutiao', platformName: '今日头条', title: body.title, desc: body.desc, topics: [], limits: {}, warnings: [], charCount: {} }] } });
    });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.click('[data-view="distribute"]'); await page.check('input[name="distType"][value="article"]');
    await page.fill('#distTitle', '粘贴测试'); await page.check('[data-acc="import-account"]');
    const state = () => page.evaluate(() => {
      const form = buildDistForm(true);
      return { text: form.get('desc'), blocks: JSON.parse(form.get('articleBlocks')), images: form.getAll('images').map(file => ({ name: file.name, type: file.type })), raw: document.querySelector('#distDesc').value };
    });
    const paste = (html, rtf = '', text = '') => page.evaluate(({ html, rtf, text }) => {
      const textarea = document.querySelector(S.distType === 'article' ? '#distArticlePreview' : '#distDesc'); textarea.focus();
      if (S.distType === 'article') {
        const range = document.createRange(); range.selectNodeContents(textarea); range.collapse(false);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      } else textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      const data = new DataTransfer(); data.setData('text/html', html); if (rtf) data.setData('text/rtf', rtf);
      if (text) data.setData('text/plain', text);
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
      textarea.dispatchEvent(event); return event.defaultPrevented;
    }, { html, rtf, text });
    await paste('<p onclick="window.BAD=1">开头</p><img src="' + dataUrl + '" onload="window.BAD=2"><p>中间</p><img src="' + dataUrl + '"><p>结尾</p><script>window.BAD=3</script><style>body{display:none}</style>');
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 2);
    let result = await state();
    assert.deepEqual(result.blocks.map(block => block.type), ['text', 'image', 'text', 'image', 'text']);
    assert.equal(result.text.includes('【图片'), false); assert.equal(await page.evaluate(() => window.BAD), undefined);
    assert.equal(await page.locator('#distArticlePreview img').count(), 2);
    await page.evaluate(() => {
      const root = document.querySelector('#distArticlePreview'), nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = nodes.nextNode())) {
        const index = node.nodeValue.indexOf('中间');
        if (index < 0) continue;
        const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + 2);
        root.focus(); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); return;
      }
      throw new Error('Expected middle article paragraph');
    });
    await page.keyboard.type('改过的中间');
    result = await state(); assert.ok(result.text.includes('改过的中间')); assert.equal(result.images.length, 2);
    await page.click('[data-remove-dist-image="0"]');
    result = await state(); assert.equal(result.images.length, 1); assert.ok(result.text.includes('改过的中间'));
    const preserved = result.raw;
    await paste('<p>不可读取</p><img src="file:///C:/private/missing.png">');
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').classList.contains('error'));
    assert.equal(await page.inputValue('#distDesc'), preserved);
    assert.match(await page.locator('#distArticleImportStatus').innerText(), /file:\/\/\/|\.docx/);
    console.log('PASS: rich paste preserves text/image order, strips active HTML, survives editing/removal, and keeps original input on missing file images.');

    const mixed = await page.evaluate(async ({ url, bytes }) => {
      const file = new File([new Uint8Array(bytes)], 'other.png', { type: 'image/png' });
      const result = await ArticleImport.fromHTML('<img src="' + url + '"><p>段落</p><img src="file:///other.png"><img src="file:///other.png">', { files: [file] });
      return { count: result.images.length, indexes: result.blocks.filter(block => block.type === 'image').map(block => block.imageIndex) };
    }, { url: dataUrl, bytes: [...png] });
    assert.deepEqual(mixed, { count: 3, indexes: [0, 1, 2] });
    const jpeg = await page.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg'));
      Object.defineProperty(navigator.clipboard, 'read', { configurable: true, value: async () => [{ types: ['image/jpeg'], getType: async () => blob }] });
      const result = await ArticleImport.readClipboard(); return { name: result.images[0].name, type: result.images[0].type };
    });
    assert.deepEqual(jpeg, { name: 'clipboard-0.jpg', type: 'image/jpeg' });
    const oversized = await page.evaluate(async () => { try { await ArticleImport.fromHTML('<p>' + '字'.repeat(20001) + '</p>'); return ''; } catch (error) { return error.message; } });
    assert.match(oversized, /20000/);
    console.log('PASS: mixed data/file sources, repeated images, clipboard JPEG extension and text limits.');

    const figure = await page.evaluate(async url => {
      const result = await ArticleImport.fromHTML('<figure><picture><source srcset="ignored"><img src="' + url + '"></picture><figcaption>图片说明</figcaption></figure>');
      return { images: result.images.length, text: result.text };
    }, dataUrl);
    assert.equal(figure.images, 1); assert.match(figure.text, /图片说明/);
    const broken = await page.evaluate(async () => {
      try { await ArticleImport.fromHTML('<img src="data:image/png;base64,iVBORw0KGgo=">'); return ''; }
      catch (error) { return error.message; }
    });
    assert.match(broken, /损坏|无法解码/);
    const stable = await page.evaluate(({ bytes }) => {
      const textarea = document.createElement('textarea'), preview = document.createElement('div'); let files = [];
      const image = new File([new Uint8Array(bytes)], 'stable.png', { type: 'image/png' });
      const editor = ArticleImport.createEditor({ textarea, preview, getFiles: () => files, setFiles: value => { files = value; }, enabled: () => true });
      editor.reset({ blocks: [{ type: 'text', text: '开头' }, { type: 'image', imageIndex: 0 }], files: [image] });
      textarea.value += '【图片 1】'; const a = editor.snapshot(), b = editor.snapshot();
      const stableFiles = a.images[0] === a.images[1] && a.images[0] === b.images[0] && a.images[1] === b.images[1];
      editor.reset({ text: 'x'.repeat(19999), files: [] }); const before = textarea.value;
      let error = ''; try { editor.insert({ text: 'xx', blocks: [{ type: 'text', text: 'xx' }], images: [] }); } catch (e) { error = e.message; }
      const preserved = textarea.value === before; editor.clear();
      return { stableFiles, error, preserved };
    }, { bytes: [...png] });
    assert.equal(stable.stableFiles, true); assert.match(stable.error, /20000/); assert.equal(stable.preserved, true);
    console.log('PASS: figure/picture containers, real image decode, stable repeated-image identity and atomic text limits.');

    const beforeRtf = await page.inputValue('#distDesc');
    assert.equal(await paste('', clipboardRtf, 'RTF正文'), true, 'RTF-only pictures must intercept native paste');
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').textContent.includes('图文位置'));
    assert.equal(await page.inputValue('#distDesc'), beforeRtf);
    await paste('<p>只有文字的HTML</p>', clipboardRtf);
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').textContent.includes('图文位置'));
    assert.equal(await page.inputValue('#distDesc'), beforeRtf);
    console.log('PASS: RTF-only or incomplete HTML cannot silently discard clipboard pictures.');

    await page.evaluate(() => { clearDistMedia(); document.querySelector('#distDesc').value = ''; });
    await paste('<p>RTF 前</p><v:shape><v:imagedata src="file:///word/image001.png"></v:imagedata></v:shape><!--[if !vml]><img src="file:///word/image001.png"><![endif]--><p>RTF 后</p>', clipboardRtf);
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    result = await state(); assert.deepEqual(result.blocks.map(block => block.type), ['text', 'image', 'text']);
    assert.ok(result.text.includes('RTF 前') && result.text.includes('RTF 后'));
    console.log('PASS: Word HTML VML file-path image recovers real PNG bytes from clipboard RTF in the actual paste handler.');

    await page.evaluate(() => { clearDistMedia(); document.querySelector('#distDesc').value = ''; });
    await page.setInputFiles('#distWordFile', { name: 'document.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('fixture document converted by isolated route') });
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 2);
    result = await state(); assert.deepEqual(result.blocks.map(block => block.type), ['text', 'image', 'text', 'image', 'text']);
    assert.match(await page.locator('#distArticleImportStatus').innerText(), /已提取 Word 图片/);
    const beforeDoc = result.raw;
    await page.evaluate(() => handleDroppedFiles([new File(['legacy doc fixture'], 'legacy.doc')]));
    assert.equal(await page.inputValue('#distDesc'), beforeDoc); assert.match(await page.locator('#distArticleImportStatus').innerText(), /另存为.*docx/);
    assert.deepEqual(wordFiles, ['document.docx', 'legacy.doc']);
    await page.evaluate(() => { clearDistMedia(); document.querySelector('#distDesc').value = ''; });
    await page.setInputFiles('#distWordFile', { name: 'large-result.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('large converted HTML fixture') });
    await page.waitForFunction(() => document.querySelector('#distDesc').value.includes('合法的Word识别结果'));
    const cappedPaste = await page.evaluate(async () => {
      try { await ArticleImport.fromHTML('<p>文字</p><!--' + ' '.repeat(25 * 1024 * 1024) + '-->'); return ''; }
      catch (error) { return error.message; }
    });
    assert.match(cappedPaste, /25MB/);
    await page.evaluate(() => {
      clearDistMedia(); document.querySelector('#distDesc').value = '';
      const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File(['dropped Word fixture'], 'dropped.docx'));
      document.querySelector('#distContent').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    });
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 2);
    assert.ok(wordFiles.includes('dropped.docx'));
    console.log('PASS: Word result size is separate from clipboard limits, and native file drop imports ordered text and pictures.');
    const popupEvent = page.waitForEvent('popup'); await page.locator('#distAccounts [data-platform-window="toutiao"]').first().click();
    const popup = await popupEvent; await popup.waitForFunction(() => document.querySelectorAll('#media img').length === 2);
    const ordered = await popup.locator('#media').evaluate(element => [...element.children].map(node => node.tagName === 'FIGURE' ? 'image' : 'text'));
    assert.deepEqual(ordered, ['text', 'image', 'text', 'image', 'text']);
    console.log('PASS: Word file field/import, structured messages, legacy DOC error preservation and inline popup snapshot preview.');

    await page.evaluate(() => { clearDistMedia(); document.querySelector('#distDesc').value = ''; });
    await page.check('input[name="distType"][value="imageText"]');
    await page.fill('#distDesc', '图库文案');
    await paste('<p>粘贴的图文正文</p><img src="' + dataUrl + '"><img src="' + dataUrl + '">');
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 2);
    assert.equal(await page.evaluate(() => S.distType), 'imageText');
    const gallery = await state(); assert.match(gallery.text, /图库文案.*粘贴的图文正文/s); assert.equal(gallery.blocks, null);
    const overflow = await page.evaluate(async () => {
      const before = document.querySelector('#distDesc').value;
      let error = ''; try { await insertArticleImport({ text: '不能部分写入', blocks: [], images: Array(19).fill(new File(['unused'], 'unused.png')) }); }
      catch (e) { error = e.message; }
      return { error, unchanged: document.querySelector('#distDesc').value === before, images: document.querySelector('#distImages').files.length };
    });
    assert.match(overflow.error, /20/); assert.equal(overflow.unchanged, true); assert.equal(overflow.images, 2);
    console.log('PASS: rich paste respects gallery mode and rejects total image overflow before changing existing content.');

    await page.click('[data-view="inbox"]');
    const card = page.locator('[data-id="layout-inbox"]'), field = card.locator('[data-f="desc"]');
    assert.equal(await field.inputValue(), '前段【图片 1】后段');
    await field.fill('修改前段【图片 1】修改后段'); await card.locator('[data-act="save"]').click();
    await page.waitForFunction(() => document.querySelector('[data-id="layout-inbox"] [data-role="msg"]').textContent.includes('已保存'));
    assert.equal(patches[0].desc, '修改前段修改后段');
    assert.deepEqual(patches[0].articleBlocks, [{ type: 'text', text: '修改前段' }, { type: 'image', imageIndex: 0 }, { type: 'text', text: '修改后段' }]);
    await field.fill('错误【图片 99】'); await card.locator('[data-act="save"]').click();
    assert.equal(patches.length, 1); assert.match(await card.locator('[data-role="msg"]').innerText(), /图片标记/);

    await page.setInputFiles('#materialFiles', { name: 'materials.docx', buffer: Buffer.from('materials Word fixture') });
    await page.waitForFunction(() => document.querySelectorAll('.material-selected-row').length === 3 && !document.querySelector('#materialCreate').disabled);
    const selectedBeforeFailure = await page.locator('#materialSelection').innerText();
    await page.setInputFiles('#materialFiles', { name: 'materials-legacy.doc', buffer: Buffer.from('legacy Word fixture') });
    await page.waitForFunction(() => document.querySelector('#materialMessage').classList.contains('is-error'));
    assert.equal(await page.locator('#materialSelection').innerText(), selectedBeforeFailure);
    await page.locator('.material-selected-row').nth(1).locator('button').click();
    await page.click('#materialCreate');
    await page.locator('[data-id="material-created-1"]').waitFor();
    assert.equal(materialDrafts.length, 1); assert.equal(materialDrafts[0].contentType, 'article');
    assert.equal(materialDrafts[0].images.length, 1);
    assert.deepEqual(materialDrafts[0].articleBlocks.filter(block => block.type === 'image'), [{ type: 'image', imageIndex: 0 }]);
    assert.equal(materialDrafts[0].articleBlocks.filter(block => block.type === 'text').map(block => block.text).join(''), materialDrafts[0].desc.replace(/\r\n/g, '\n'));
    console.log('PASS: materials Word import preserves existing selection on failure and remaps ordered image indexes after removal.');
    assert.deepEqual(errors, []);
    console.log('PASS: inbox layout editing saves clean text plus blocks and rejects invalid markers without uncaught errors.');
  } finally {
    if (browser) await browser.close(); await new Promise(resolve => server.close(resolve));
    const target = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(target.startsWith(temporaryRoot) && path.basename(target).startsWith('ah-article-import-ui-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
