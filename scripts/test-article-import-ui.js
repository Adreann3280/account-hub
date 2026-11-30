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
// 1×1 baseline JPEG（真实 JPEG 字节，用来构造「声明 png、字节 jpeg」）
const jpegBytes = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==', 'base64');
const dataUrl = 'data:image/png;base64,' + png.toString('base64');
const documentHtml = '<p>Word 开头</p><img src="' + dataUrl + '"><p>Word 中间</p><img src="' + dataUrl + '"><p>Word 结尾</p>';
const clipboardRtf = '{\\rtf1{\\pict\\pngblip ' + png.toString('hex') + '}}';
const accounts = [{ id: 'import-account', platform: 'toutiao', platformName: '今日头条', nickname: '导入测试', summary: {}, loginState: 'logged_in' }];
const wordFiles = [];
const app = express(); app.use(express.json());
app.post('/api/article/import-word', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
  const form = await new Response(req.body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
  const document = form.get('document'); wordFiles.push(document.name);
  if (/\.doc$/i.test(document.name)) return res.status(415).json({ ok: false, error: '旧版 .doc 暂不支持，请用 Word 另存为 .docx 后导入。' });
  if (document.name === 'large-result.docx') return res.json({ ok: true, html: '<p>合法的Word识别结果</p><!--' + ' '.repeat(25 * 1024 * 1024) + '-->', messages: [] });
  res.json({ ok: true, html: documentHtml, messages: [{ type: 'info', message: '已提取 Word 图片' }] });
});
app.get('/uploads/:name', (req, res) => res.type('png').send(png));
// 声明为 png、内容其实是 SVG：模拟外链返回的「非图片」。
app.get('/not-an-image.png', (req, res) => res.type('png').send(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')));
app.use('/api', (req, res) => {
  if (req.path === '/meta') return res.json({ ok: true, platforms: PLATFORMS, engine: null });
  if (req.path === '/accounts') return res.json({ ok: true, accounts });
  if (req.path === '/analytics') return res.json({ ok: true, totals: {}, series: [], platforms: [], top: [], days: 30 });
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
    const paste = (html, rtf = '', text = '', files = []) => page.evaluate(({ html, rtf, text, files }) => {
      const textarea = document.querySelector(S.distType === 'article' ? '#distArticlePreview' : '#distDesc'); textarea.focus();
      if (S.distType === 'article') {
        const range = document.createRange(); range.selectNodeContents(textarea); range.collapse(false);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      } else textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      const data = new DataTransfer(); data.setData('text/html', html); if (rtf) data.setData('text/rtf', rtf);
      if (text) data.setData('text/plain', text);
      // File 无法跨进程传，测试侧只传字节/名字/声明类型，在页面内重建剪贴板附件。
      for (const spec of files) data.items.add(new File([new Uint8Array(spec.bytes)], spec.name, { type: spec.type }));
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
      textarea.dispatchEvent(event); return event.defaultPrevented;
    }, { html, rtf, text, files });
    // app.js 的素材清空函数在素材模型重构后已移除（生产代码不再调用），
    // 这里按 HEAD 版 clearDistMedia 的同一套公开状态复位，避免依赖已删除的内部函数名。
    const resetDistMedia = () => page.evaluate(() => {
      S.mediaSeq += 1; // 让还在跑的旧探测结果作废
      coverPickSeq += 1;
      for (const selector of ['#distVideo', '#distCoverPortrait', '#distCoverLandscape', '#distImages']) {
        const field = document.querySelector(selector);
        if (field) { try { field.value = ''; } catch (_) {} }
      }
      distImageFiles = [];
      distArticleModeDraft = null;
      distArticleEditor?.clear();
      refreshDistImagesPreview();
      document.querySelector('#distVideoName').textContent = '';
      document.querySelector('#distImagesName').textContent = '';
      refreshDistMediaPreview('video');
      COVER_SLOTS.forEach(slot => refreshDistMediaPreview(slot));
      S.videoMeta = null;
      S.coverMeta = null;
      S.coversMeta = { portrait: null, landscape: null };
      S.coverRoute = {};
      S.mediaCheck = null;
      S.mediaRejected = null;
      renderCoverPanel();
      renderMediaReport();
      document.querySelector('#distDesc').value = '';
    });
    const clearNotice = () => page.evaluate(() => {
      const status = document.querySelector('#distArticleImportStatus');
      status.textContent = ''; status.classList.remove('error');
    });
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

    await resetDistMedia();
    await paste('<p>RTF 前</p><v:shape><v:imagedata src="file:///word/image001.png"></v:imagedata></v:shape><!--[if !vml]><img src="file:///word/image001.png"><![endif]--><p>RTF 后</p>', clipboardRtf);
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    result = await state(); assert.deepEqual(result.blocks.map(block => block.type), ['text', 'image', 'text']);
    assert.ok(result.text.includes('RTF 前') && result.text.includes('RTF 后'));
    console.log('PASS: Word HTML VML file-path image recovers real PNG bytes from clipboard RTF in the actual paste handler.');

    await resetDistMedia();
    await page.evaluate(({ rtf }) => {
      const preview = document.querySelector('#distArticlePreview'); preview.focus();
      const data = new DataTransfer();
      data.setData('text/html', '<p>大剪贴板正文</p><img src="file:///word/image001.png">');
      data.setData('text/rtf', rtf.slice(0, -1) + ' '.repeat(26 * 1024 * 1024) + '}');
      preview.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    }, { rtf: clipboardRtf });
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1, { timeout: 60000 });
    assert.match(await page.inputValue('#distDesc'), /大剪贴板正文/);
    const beforeOversize = await page.inputValue('#distDesc');
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/html', '<p>不能覆盖原正文</p>');
      data.setData('text/rtf', ' '.repeat(100 * 1024 * 1024 + 1));
      document.querySelector('#distArticlePreview').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    });
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').textContent.includes('100MB'));
    assert.equal(await page.inputValue('#distDesc'), beforeOversize);
    assert.equal(await page.locator('#distImages').evaluate(el => el.files.length), 1);
    console.log('PASS: actual paste handler accepts 26MB Word RTF and preserves existing text/images above 100MB.');

    await resetDistMedia();
    await page.setInputFiles('#distWordFile', { name: 'document.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('fixture document converted by isolated route') });
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 2);
    result = await state(); assert.deepEqual(result.blocks.map(block => block.type), ['text', 'image', 'text', 'image', 'text']);
    assert.match(await page.locator('#distArticleImportStatus').innerText(), /已提取 Word 图片/);
    const beforeDoc = result.raw;
    await page.evaluate(() => handleDroppedFiles([new File(['legacy doc fixture'], 'legacy.doc')]));
    assert.equal(await page.inputValue('#distDesc'), beforeDoc); assert.match(await page.locator('#distArticleImportStatus').innerText(), /另存为.*docx/);
    assert.deepEqual(wordFiles, ['document.docx', 'legacy.doc']);
    await resetDistMedia();
    await page.setInputFiles('#distWordFile', { name: 'large-result.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('large converted HTML fixture') });
    await page.waitForFunction(() => document.querySelector('#distDesc').value.includes('合法的Word识别结果'));
    const largePaste = await page.evaluate(async () => {
      return (await ArticleImport.fromHTML('<p>大图文正文</p><!--' + ' '.repeat(26 * 1024 * 1024) + '-->')).text;
    });
    assert.match(largePaste, /大图文正文/);
    const cappedPaste = await page.evaluate(async () => {
      try { await ArticleImport.fromHTML(' '.repeat(100 * 1024 * 1024 + 1)); return ''; }
      catch (error) { return error.message; }
    });
    assert.match(cappedPaste, /100MB/);
    await resetDistMedia();
    await page.evaluate(() => {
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

    // 声明 image/png、字节其实是 JPEG：文件名与 type 都必须按真实内容归一化。
    await resetDistMedia();
    await paste('<p>JPEG 冒名 PNG</p><img src="data:image/png;base64,' + jpegBytes.toString('base64') + '">');
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    result = await state();
    assert.match(result.images[0].name, /\.jpg$/);
    assert.equal(result.images[0].type, 'image/jpeg');
    assert.match(result.text, /JPEG 冒名 PNG/);
    console.log('PASS: JPEG bytes declared as image/png are normalized to .jpg / image/jpeg in the submitted form.');

    // 反向：声明 image/jpeg、字节其实是 PNG。
    await resetDistMedia();
    await paste('<p>PNG 冒名 JPEG</p><img src="data:image/jpeg;base64,' + png.toString('base64') + '">');
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    result = await state();
    assert.match(result.images[0].name, /\.png$/);
    assert.equal(result.images[0].type, 'image/png');
    console.log('PASS: PNG bytes declared as image/jpeg are normalized to .png / image/png in the submitted form.');

    // 非图片字节：中文格式错误必须到用户眼前，且不能泄漏 article-image-* 内部文件名。
    await resetDistMedia();
    await clearNotice();
    await paste('<p>SVG 冒充 PNG</p><img src="data:image/png;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64') + '">');
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').textContent.includes('不是有效的'));
    const invalidNotice = await page.locator('#distArticleImportStatus').innerText();
    assert.match(invalidNotice, /图片「第 1 张」的内容不是有效的 PNG、JPG、GIF、WebP、BMP 或 AVIF 图片/);
    assert.equal(invalidNotice.includes('article-image-'), false);
    assert.equal(await page.locator('#distImages').evaluate(el => el.files.length), 0);
    assert.equal(await page.inputValue('#distDesc'), '');
    console.log('PASS: non-image bytes declared as image/png fail with a Chinese message that hides internal file names.');

    // 外链图片：URL 后缀与响应字节不一致时以字节为准改名（CDN 协商返回别的格式的真实场景）。
    await resetDistMedia();
    await paste('<p>外链</p><img src="' + origin + '/uploads/cdn-photo.jpg">');
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    result = await state();
    assert.equal(result.images[0].name, 'cdn-photo.png');
    assert.equal(result.images[0].type, 'image/png');

    // 外链返回的不是图片：格式错误文案必须透出，不能被「跨域/登录限制」的兜底文案盖掉。
    await resetDistMedia();
    await clearNotice();
    await paste('<p>坏外链</p><img src="' + origin + '/not-an-image.png">');
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').textContent.includes('不是有效的'));
    const externalNotice = await page.locator('#distArticleImportStatus').innerText();
    assert.match(externalNotice, /图片「第 1 张」的内容不是有效的/);
    assert.equal(externalNotice.includes('无法读取图文中的图片'), false);
    assert.equal(externalNotice.includes('article-image-'), false);
    console.log('PASS: external URL images are re-extensioned from real bytes, and format errors are not masked by the cross-origin fallback.');

    // 直接核对魔数判定表与服务端一致。
    const sniffed = await page.evaluate(() => {
      const ascii = text => [...text].map(char => char.charCodeAt(0));
      const sniff = bytes => ArticleImport.sniffImage(new Uint8Array(bytes));
      return {
        png: sniff([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        jpg: sniff([0xff, 0xd8, 0xff, 0xe0]),
        gif: sniff(ascii('GIF87a')),
        bmp: sniff(ascii('BM1234')),
        webp: sniff([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP')]),
        avif: sniff([0, 0, 0, 24, ...ascii('ftyp'), ...ascii('avif'), 0, 0, 0, 0]),
        svg: sniff(ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
        truncated: sniff([0x89, 0x50])
      };
    });
    assert.deepEqual(sniffed, { png: 'png', jpg: 'jpg', gif: 'gif', bmp: 'bmp', webp: 'webp', avif: 'avif', svg: null, truncated: null });
    console.log('PASS: ArticleImport.sniffImage follows the server magic table and rejects SVG/truncated bytes.');

    // 纯文本 + 附件的剪贴板（没有 <img> 可定位）：附件同样按真实字节归一化，文件名不能被声明类型带偏。
    await resetDistMedia();
    await clearNotice();
    await paste('', '', '纯文本剪贴板', [{ bytes: Array.from(jpegBytes), name: 'mislabeled.png', type: 'image/png' }]);
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    result = await state();
    assert.deepEqual(result.images, [{ name: 'mislabeled.jpg', type: 'image/jpeg' }]);
    assert.deepEqual(result.blocks.map(block => block.type), ['text', 'image']);
    assert.match(result.text, /纯文本剪贴板/);
    console.log('PASS: clipboard files without <img> are normalized from real bytes (mislabeled.png becomes mislabeled.jpg).');

    // HTML 里没有 <img>、但剪贴板带了图片附件：fromHTML 的兜底追加同样按字节归一化。
    await resetDistMedia();
    await paste('<p>只有文字的 HTML</p>', '', '', [{ bytes: Array.from(jpegBytes), name: 'screenshot.png', type: 'image/png' }]);
    await page.waitForFunction(() => document.querySelector('#distImages').files.length === 1);
    result = await state();
    assert.deepEqual(result.images, [{ name: 'screenshot.jpg', type: 'image/jpeg' }]);
    assert.deepEqual(result.blocks.map(block => block.type), ['text', 'image']);
    assert.match(result.text, /只有文字的 HTML/);
    console.log('PASS: HTML without <img> appends clipboard attachments through the same byte sniffing fallback.');

    // 附件字节不是图片：必须报同一条中文格式错误，不能静默丢弃，也不能泄漏内部文件名。
    await resetDistMedia();
    await clearNotice();
    await paste('', '', '坏附件', [{ bytes: Array.from(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), name: 'broken.png', type: 'image/png' }]);
    await page.waitForFunction(() => document.querySelector('#distArticleImportStatus').textContent.includes('不是有效的'));
    const fileNotice = await page.locator('#distArticleImportStatus').innerText();
    assert.match(fileNotice, /图片「第 1 张」的内容不是有效的 PNG、JPG、GIF、WebP、BMP 或 AVIF 图片/);
    assert.equal(fileNotice.includes('article-image-'), false);
    assert.equal(await page.inputValue('#distDesc'), '');
    assert.equal(await page.locator('#distImages').evaluate(el => el.files.length), 0);
    console.log('PASS: clipboard files whose bytes are not images fail with the Chinese format error instead of being dropped silently.');

    await resetDistMedia();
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

    assert.deepEqual(errors, []);
    console.log('PASS: article import from Word/clipboard keeps text-image order and stays free of uncaught errors.');
  } finally {
    if (browser) await browser.close(); await new Promise(resolve => server.close(resolve));
    const target = path.resolve(isolated), temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
    assert.ok(target.startsWith(temporaryRoot) && path.basename(target).startsWith('ah-article-import-ui-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
