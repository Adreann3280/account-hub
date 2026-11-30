'use strict';
// Disposable localhost test links only. No live service, accounts, credentials,
// browser profiles, Word installation or platform submissions are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const yauzl = require('yauzl');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-word-'));
process.env.AH_DATA_DIR = temp;
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { buildArticleDocx } = require('../lib/article-docx');
const { importWord } = require('../lib/word-import');
const word = require('../lib/article-word-upload');
const articleImages = require('../lib/article-images');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const files = ['first.png', 'second.png'].map(name => {
  const filename = path.join(temp, name); fs.writeFileSync(filename, png); return { path: filename, name };
});
function coverPng(width, height) {
  const crc = bytes => { let n = 0xffffffff; for (const b of bytes) { n ^= b; for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; } return (n ^ 0xffffffff) >>> 0; };
  const chunk = (tag, data) => { const payload = Buffer.concat([Buffer.from(tag), data]), length = Buffer.alloc(4), sum = Buffer.alloc(4); length.writeUInt32BE(data.length); sum.writeUInt32BE(crc(payload)); return Buffer.concat([length, payload, sum]); };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height, 80); for (let i = 0; i < height; i++) rows[i * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const coverFiles = {};
for (const [slot, width, height] of [['main', 960, 720], ['portrait', 960, 1280]]) {
  const name = 'cover-' + slot + '.png', filename = path.join(temp, name); fs.writeFileSync(filename, coverPng(width, height)); coverFiles[slot] = { path: filename, name };
}
// Real GIF/WebP/BMP/AVIF bytes are produced by the same ffmpeg build the
// publisher uses for format conversion, so the fixtures cannot drift from the
// formats the upload layer accepts.
function ffmpegImage(ext, args, width = 120, height = 90) {
  const source = path.join(temp, 'shape-' + ext + '.png');
  fs.writeFileSync(source, coverPng(width, height));
  const filename = path.join(temp, 'format-' + ext + '.' + ext);
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, ...args, filename], { windowsHide: true });
  return { path: filename, name: 'format-' + ext + '.' + ext };
}
const jpegFile = ffmpegImage('jpg', []);
const webpFile = ffmpegImage('webp', ['-c:v', 'libwebp', '-quality', '80']);
const bmpFile = ffmpegImage('bmp', []);
const corruptFile = { path: path.join(temp, 'broken.gif'), name: 'broken.gif' };
fs.writeFileSync(corruptFile.path, Buffer.concat([Buffer.from('GIF89a'), Buffer.from('truncated payload, no image data')]));
function readZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const entries = {};
      zip.on('entry', entry => {
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('end', () => { entries[entry.fileName] = Buffer.concat(chunks); zip.readEntry(); });
          stream.on('error', reject);
        });
      });
      zip.on('end', () => resolve(entries));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}
const blocks = [
  { type: 'text', text: '第一段正文\n', html: '<p style="text-indent:21pt;font-size:10.5pt"><strong>第一段</strong><u>正文</u></p>' },
  { type: 'image', imageIndex: 1 }, { type: 'text', text: '中间的段落\n' },
  { type: 'image', imageIndex: 0 }, { type: 'text', text: '最后一段正文', html: '<p>最后一段<em>正文</em></p>' },
];
const content = { title: 'Word上传完整流程', desc: blocks.filter(b => b.type === 'text').map(b => b.text).join(''), images: files, articleBlocks: blocks };
let base;
function fixture(kind) {
  const missing = kind === 'missing', menu = kind === 'menu' || kind === 'drawer' || kind === 'notice', chooser = kind === 'chooser', icon = kind === 'icon';
  const input = '<input data-word type="file" accept="application/pdf,.doc,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" style="display:none">';
  const toolbar = icon ? '<div class="syl-editor-toolbar"><div class="syl-toolbar-tool doc-import"><button data-open><svg width="24" height="24"></svg></button></div></div>' :
    kind === 'drawer' || kind === 'notice' ? '<div class="edui-for-bjhInsertionDrawer"><div class="FeEditorApp-fixture-entry" data-menu>插入</div></div><div data-open hidden>导入文档</div>' :
    '<div class="editor-toolbar" role="toolbar">' + (missing ? '' : menu ? '<button data-menu>导入</button><button data-open hidden>导入文档</button>' : '<button data-open aria-label="文档导入">文档导入</button>') + '</div>';
  return '<!doctype html><meta charset="utf-8"><input data-title placeholder="标题">' +
    toolbar +
    (!missing && !menu && !chooser && !icon ? input : '') +
    '<div data-body class="ProseMirror" contenteditable="true" style="min-height:60px">old draft</div>' +
    (kind === 'empty-cover' ? '<section class="article-cover"><div class="article-cover-images" style="width:180px;height:100px;border:1px solid"><span>+</span></div></section>' :
    '<section class="item-box article-cover"><label class="item-title">封面图</label><div class="article-cover-main article-cover-images cover-box"><span>封面图</span><div class="el-upload">建议尺寸：630*420<input data-cover="main" type="file" accept="image/*"></div><div class="article-cover-img-wrap"><img data-preview="main"></div></div></section>') +
    '<section class="item-box article-cover"><label class="item-title">竖版封面图</label><div class="article-cover-portrait cover-box"><span>竖版封面图</span><div class="el-upload">建议图片比例为3:4<input data-cover="portrait" type="file" accept="image/*"></div><img data-preview="portrait"></div></section>' +
    (kind === 'notice' ? '<div data-notice style="position:fixed;inset:0;z-index:1000;background:white"><h2>恭喜您加入新功能内测</h2><p>会自动添加有驾专属标识</p><button onclick="this.parentElement.remove()">好的</button></div>' : '') +
    (kind === 'notice' ? '<button onclick="window.events.push(\'scheduled\')">定时发布</button>' : '') +
    '<button data-submit>' + (kind === 'confirm' ? '预览并发布' : '发布') + '</button><script>' +
    'window.events=[];window.submits=0;window.wordUploads=0;window.coverUploads=[];' +
    'const kind=' + JSON.stringify(kind) + '; async function imported(input){window.wordUploads++;window.events.push("word");const r=await fetch("/import?kind="+kind,{method:"POST",body:input.files[0]});const d=await r.json();if(kind==="insert")document.querySelector("[data-body]").insertAdjacentHTML("beforeend",d.html);else document.querySelector("[data-body]").innerHTML=d.html;' +
    'if(kind==="reorder"){const body=document.querySelector("[data-body]");for(const img of [...body.querySelectorAll("img")])body.append(img);}' +
    'if(kind==="late"){setTimeout(()=>document.querySelector("[data-body] img")?.remove(),10);}' +
    'document.querySelector("[data-title]").value="Word filename title";if(kind==="title-missing")document.querySelector("[data-title]").remove();}' +
    'function bind(input){input.onchange=()=>imported(input);}' +
    'if(document.querySelector("[data-word]"))bind(document.querySelector("[data-word]"));' +
    'const open=document.querySelector("[data-open]");if(open)open.onclick=()=>{const d=document.createElement("div");d.className="el-dialog";d.setAttribute("role","dialog");d.innerHTML="<p>文档导入，支持.docx</p>"+' + JSON.stringify(input) + ';document.body.append(d);const i=d.querySelector("input");bind(i);if(kind==="chooser")i.click();};' +
    'const menu=document.querySelector("[data-menu]");if(menu)menu.onclick=()=>setTimeout(()=>document.querySelector("[data-open]").hidden=false,kind==="drawer"?250:0);' +
    'for(const input of document.querySelectorAll("[data-cover]"))input.onchange=async()=>{const slot=input.dataset.cover;window.events.push("cover-"+slot);window.coverUploads.push(slot);await fetch("/cover?slot="+slot,{method:"POST",body:input.files[0]});if(kind==="yiche-cover")for(const node of [...input.parentElement.childNodes])if(node.nodeType===3)node.remove();if(kind!=="unverified-cover")document.querySelector("[data-preview="+slot+"]").src="/image/cover-"+slot+".png?name="+encodeURIComponent(input.files[0].name);};' +
    'if(kind==="empty-cover")document.querySelector(".article-cover-images").onclick=()=>{if(document.querySelector(".upload-image-panel"))return;const panel=document.createElement("div");panel.className="upload-image-panel";panel.innerHTML=`<div class="btn-upload-handle"><input type="file" accept="image/*"></div>`;document.body.append(panel);panel.querySelector("input").onchange=async()=>{window.events.push("cover-main");window.coverUploads.push("main");const input=panel.querySelector("input");await fetch("/cover?slot=main",{method:"POST",body:input.files[0]});document.querySelector(".article-cover-images").innerHTML=`<div class="article-cover-img-wrap"><img src="/image/cover-main.png"></div>`;panel.remove();};};' +
    'document.querySelector("[data-submit]").onclick=()=>{const button=document.querySelector("[data-submit]");if(kind==="confirm"&&button.textContent!=="确认发布"){button.textContent="确认发布";return;}window.events.push("submit");window.submits++;};' +
    '</script>';
}
function engine(realPage, platform, mode, withCovers = true, declarationHook) {
  const page = new Proxy(realPage, { get(target, name) {
    if (name === 'screenshot' || name === 'waitForLoadState') return async () => {};
    if (name === 'waitForTimeout') return ms => target.waitForTimeout(Math.min(ms, 20));
    const value = target[name]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const item = { accountId: 'fixture', status: 'pending' };
  const covers = coverFiles;
  const job = { id: 'fixture-job', status: 'pending', mode, executionMode: 'headed', contentType: 'article',
    content: { ...content, articleCovers: { [platform]: withCovers ? covers : {} } }, items: [item] };
  const rule = { url: page.url(), titleMax: 80, descMax: 20000, wordImport: { timeoutMs: 1200 }, articleCoverTimeoutMs: 2000,
    selectors: { title: ['[data-title]'], body: ['[data-body]'], submit: platform === 'baijiahao'
      ? require('../lib/platforms').getPlatform('baijiahao').publish.article.selectors.submit : ['[data-submit]'] } };
  const dependencies = {
    './store': { getJob: () => job, getAccount: () => ({ id: 'fixture', platform }), listContents: () => [],
      updateJob: (id, patch) => Object.assign(job, patch), updateJobItem: (id, acc, patch) => Object.assign(item, patch), addLog() {} },
    './browser': { open: async () => ({ page, reused: true }), checkLogin: async () => ({ state: 'logged_in' }) },
    './browser-display': require('../lib/browser-display'),
    './platforms': { getPlatform: () => ({ id: platform, name: platform, publish: { article: rule } }) },
    './adapt': { adaptArticle: c => ({ ...c, blocked: false, warnings: [], charCount: { title: c.title.length, desc: c.desc.length } }) },
    './publish-entry': { enterPublishPage: async () => ({ ok: true, via: 'localhost test link' }) },
    './article-images': articleImages, './article-word-upload': word,
    '../public/article-cover': require('../public/article-cover'),
    './declaration': { fillDeclaration: async () => { if (declarationHook) await declarationHook(); return { found: false, ok: true, detail: 'fixture' }; } },
    './publish': { waitPublishSettled: async () => ({ state: 'success', matched: '已发布', text: '已发布' }) },
    './publish-receipt': { start: () => ({ stop: async () => {} }), track() {} },
    './publish-common': require('../lib/publish-common'), './page-risk': require('../lib/page-risk'), './platform-risk': require('../lib/platform-risk'),
    './dom-marks': { clearMarks: async () => 0 },
  };
  const sandbox = { module: { exports: {} }, require(id) { assert.ok(id in dependencies, id); return dependencies[id]; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'lib/publish-article.js'), 'utf8'), sandbox, { filename: 'lib/publish-article.js' });
  return { job, item, run: () => sandbox.module.exports.runArticleJob(job.id) };
}
(async () => {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/import') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      try {
        const imported = await importWord(Buffer.concat(chunks));
        let i = 0; const html = imported.html.replace(/src="data:image\/[^;]+;base64,[^"]+"/g, () => 'src="' + base + '/image/word-' + (++i) + '.png"');
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ html }));
      } catch (error) { res.statusCode = 422; res.end(JSON.stringify({ error: error.message })); }
    } else if (url.pathname === '/cover') { for await (const chunk of req) {} res.end('{}'); }
    else if (url.pathname.startsWith('/image/')) {
      const cover = Object.values(coverFiles).find(file => path.basename(file.path) === path.basename(url.pathname));
      res.setHeader('content-type', 'image/png');
      res.end(cover ? fs.readFileSync(cover.path) : png);
    }
    else { res.setHeader('content-type', 'text/html'); res.end(fixture(url.searchParams.get('kind') || 'direct')); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    const docx = buildArticleDocx(content, content), imported = await importWord(docx.buffer, { filename: docx.name });
    assert.equal(docx.buffer.readUInt16LE(12), 0x21, 'DOCX ZIP entries use a valid DOS calendar date');
    assert.match(imported.html, /<strong>\u3000\u3000第一段<\/strong>/); assert.match(imported.html, /<u>正文<\/u>/); assert.match(imported.html, /<em>正文<\/em>/);
    assert.equal((imported.html.match(/\u3000/g) || []).length, 2, 'only the indented paragraph gets leading typographic space');
    assert.ok(imported.html.indexOf('second.png') < imported.html.indexOf('中间的段落'));
    assert.ok(imported.html.indexOf('中间的段落') < imported.html.indexOf('first.png'));
    assert.throws(() => buildArticleDocx({ ...content, desc: 'stale' }), /正文|布局/);
    assert.throws(() => buildArticleDocx({ ...content, images: [files[0], { path: path.join(temp, 'absent.png') }] }), /ENOENT/);
    // The upload layer accepts GIF/WebP/BMP/AVIF body images, so DOCX building
    // must transcode them to one PNG frame instead of failing the publish.
    const convertedContent = {
      title: '格式转换测试', desc: '格式转换第一段\n格式转换第二段\n', images: [jpegFile, webpFile, bmpFile],
      articleBlocks: [
        { type: 'text', text: '格式转换第一段\n' }, { type: 'image', imageIndex: 0 },
        { type: 'text', text: '格式转换第二段\n' }, { type: 'image', imageIndex: 1 }, { type: 'image', imageIndex: 2 },
      ],
    };
    const converted = buildArticleDocx(convertedContent, convertedContent);
    const entries = await readZip(converted.buffer);
    const media = Object.keys(entries).filter(name => name.startsWith('word/media/')).sort();
    assert.deepEqual(media, ['word/media/image-1.jpg', 'word/media/image-2.png', 'word/media/image-3.png']);
    assert.ok(entries['word/media/image-1.jpg'].equals(fs.readFileSync(jpegFile.path)), 'JPEG input keeps its original bytes (no recompression)');
    for (const name of ['word/media/image-2.png', 'word/media/image-3.png']) {
      const pngBytes = entries[name];
      assert.equal(pngBytes.subarray(1, 4).toString('latin1'), 'PNG', name + ' must be a real PNG');
      assert.deepEqual([pngBytes.readUInt32BE(16), pngBytes.readUInt32BE(20)], [120, 90], name + ' must keep the source size');
    }
    const typesXml = entries['[Content_Types].xml'].toString('utf8');
    assert.match(typesXml, /Extension="png"/); assert.match(typesXml, /Extension="jpg"/);
    assert.doesNotMatch(typesXml, /webp|bmp|gif|avif/i);
    const convertedImport = await importWord(converted.buffer, { filename: converted.name });
    assert.equal((convertedImport.html.match(/<img /g) || []).length, 3, 're-import yields one image block per source picture');
    assert.ok(convertedImport.html.indexOf('格式转换第一段') < convertedImport.html.indexOf('<img'));
    assert.ok(convertedImport.html.indexOf('<img') < convertedImport.html.indexOf('格式转换第二段'));
    let conversionError;
    try {
      buildArticleDocx({ title: '损坏图片', desc: '损坏图片', images: [corruptFile],
        articleBlocks: [{ type: 'text', text: '损坏图片' }, { type: 'image', imageIndex: 0 }] });
    } catch (error) { conversionError = error; }
    assert.ok(conversionError, 'a corrupt image must throw instead of yielding an empty document');
    assert.equal(conversionError.message, '第 1 张图片转换失败，请改用 PNG/JPG 图片或删除该图片后重试');
    assert.ok(!conversionError.message.includes(temp), 'the error must not leak a local file path');
    assert.doesNotMatch(conversionError.message, /ffmpeg|spawn|ENOENT|Invalid|Error/i);
    console.log('PASS: generated self-contained DOCX round-trips through strict importer with text, rich marks, both images in original positions; stale/missing files rejected.');
    console.log('PASS: WebP/BMP body images are transcoded to PNG media (JPEG kept byte-for-byte), the DOCX re-imports with 3 image blocks, and corrupt bytes raise a per-position Chinese error.');
    browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
    const context = await browser.newContext();
    await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
    for (const [platform, kind] of [['zhihu', 'menu'], ['toutiao', 'direct'], ['toutiao', 'icon'], ['toutiao', 'empty-cover'], ['toutiao', 'confirm'], ['baijiahao', 'chooser'], ['baijiahao', 'drawer'], ['baijiahao', 'notice'], ['yiche', 'insert'], ['yiche', 'yiche-cover'], ['autohome', 'direct'], ['sohu', 'direct'], ['yidian', 'direct']]) {
      const page = await context.newPage(), errors = []; page.on('pageerror', error => errors.push(error.message));
      await page.goto(base + '/test/' + platform + '?kind=' + kind);
      const test = engine(page, platform, 'submit'); await test.run();
      assert.equal(test.item.status, 'success', JSON.stringify({ platform, item: test.item, error: test.job.error }));
      const events = await page.evaluate(() => window.events);
      const expected = ['word', 'cover-main', ...(['yiche', 'autohome'].includes(platform) ? ['cover-portrait'] : []), 'submit'];
      assert.deepEqual(events, expected, platform);
      assert.equal(await page.inputValue('[data-title]'), content.title, 'imported filename must not overwrite chosen title');
      assert.deepEqual(await page.locator('[data-body] img').evaluateAll(imgs => imgs.map(img => img.alt)), ['second.png', 'first.png']);
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS: ' + platform + ' test link imports real DOCX, confirms title/body/image order, uploads its independent cover slots, then submits.');
    }
    for (const scenario of [
      { kind: 'missing', mode: 'submit', status: 'need_confirm', words: 0, covers: 0 },
      { kind: 'reorder', mode: 'submit', status: 'need_confirm', words: 1, covers: 0 },
      { kind: 'late', mode: 'submit', status: 'need_confirm', words: 1, covers: 0 },
      { kind: 'direct', mode: 'submit', status: 'need_confirm', words: 1, covers: 0, withCovers: false },
      { kind: 'direct', mode: 'fill', status: 'need_confirm', words: 1, covers: 1 },
      { kind: 'direct', mode: 'preview', status: 'need_confirm', words: 0, covers: 0 },
      { kind: 'title-missing', mode: 'submit', status: 'need_confirm', words: 1, covers: 0 },
      { kind: 'unverified-cover', mode: 'submit', status: 'need_confirm', words: 1, covers: 1 },
    ]) {
      const page = await context.newPage(); await page.goto(base + '/test/blocked?kind=' + scenario.kind);
      const test = engine(page, 'toutiao', scenario.mode, scenario.withCovers !== false); await test.run();
      assert.equal(test.item.status, scenario.status, JSON.stringify(test.item));
      if (!page.isClosed()) {
        assert.equal(await page.evaluate(() => window.wordUploads), scenario.words);
        assert.equal(await page.evaluate(() => window.coverUploads.length), scenario.covers);
        assert.equal(await page.evaluate(() => window.submits), 0);
        if (!scenario.words) assert.equal(await page.locator('[data-body]').innerText(), 'old draft');
        await page.close();
      } else assert.equal(scenario.mode, 'preview');
    }
    const latePage = await context.newPage(); await latePage.goto(base + '/test/late?kind=direct');
    const late = engine(latePage, 'toutiao', 'submit', true, async () => { await latePage.locator('[data-body] img').first().evaluate(img => img.remove()); });
    await late.run(); assert.equal(late.item.status, 'failed'); assert.equal(await latePage.evaluate(() => window.submits), 0); await latePage.close();
    console.log('PASS: missing Word entry, reordered import, missing covers and late picture loss all block publishing; fill stops before publish and preview uploads nothing.');
    console.log('Test links: ' + base + '/test/{zhihu,toutiao,baijiahao,yiche,autohome} (disposable server).');
  } finally {
    if (browser) await browser.close(); await new Promise(resolve => server.close(resolve));
    const absolute = path.resolve(temp); assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-article-word-')); fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
