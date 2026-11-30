'use strict';
// Real isolated Chromium and a localhost fixture only: no accounts or platform publishing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { findArticleBody, insertArticleImages, verifyArticleImages, prepareArticleBlocks, fillArticleBlocks } = require('../lib/article-images');

const root = path.resolve(__dirname, '..');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-article-images-'));
const files = ['first.png', 'second.png'].map(name => {
  const filename = path.join(temp, name); fs.writeFileSync(filename, png); return { path: filename, name, sizeMB: 0.01 };
});
let base;

function fixture(kind) {
  const framed = kind === 'iframe', chooser = kind === 'chooser', dialog = kind === 'dialog' || kind === 'win-mask';
  const body = '<div class="' + (kind === 'prosemirror' ? 'ProseMirror' : 'ql-editor') + '" data-body contenteditable="true" style="min-height:100px">old draft<img src="/image/old.png" alt="old draft image"></div>';
  const editor = framed ? '<div class="tox-tinymce"><div class="tox-toolbar"><input data-inline type="file" accept="image/*"></div><iframe src="/frame"></iframe></div>'
    : '<div class="article-editor"><div class="ql-toolbar">' + (kind === 'cover-only' ? '' : chooser || dialog ? '<button class="ql-image" title="插入图片">图片</button>' : '<input data-inline type="file" accept="image/*">') + '</div>' +
      (['prosemirror', 'ambiguous'].includes(kind) ? body.replace('class="ql-editor"', 'class="ProseMirror"') : '<div class="ql-container">' + (kind === 'nested-toolbar' ? '<div class="ql-toolbar"><button>加粗</button></div>' : '') + body + '</div>') +
      (kind === 'ambiguous' ? '<div contenteditable="true">另一个正文编辑器</div>' : '') + '</div>';
  return '<!doctype html><meta charset="utf-8"><input data-title placeholder="标题">' +
    '<div class="cover"><label>封面<input data-cover type="file" accept="image/*"></label></div>' + editor +
    '<button data-submit>发布</button><script>' +
    'window.submits=0;window.coverUploads=0;window.uploads=[];document.querySelector("[data-submit]").onclick=()=>window.submits++;' +
    'document.querySelector("[data-cover]").onchange=()=>window.coverUploads++;' +
    'const kind=' + JSON.stringify(kind) + '; const body=()=>kind==="iframe"?document.querySelector("iframe").contentDocument.querySelector("[data-body]"):document.querySelector("[data-body]");' +
    'async function upload(input){ const file=input.files[0];window.uploads.push(file.name);' +
    'const response=await fetch("/upload?name="+encodeURIComponent(file.name),{method:"POST",body:file});const result=await response.json();' +
    'const add=()=>{const img=body().ownerDocument.createElement("img");img.src=kind==="broken"?"/broken.png":result.url;img.alt=file.name;' +
    'if(kind==="prepend")body().prepend(img);else body().append(img);if(kind==="withdrawn")setTimeout(()=>img.remove(),800);};' +
    'if(kind==="dialog"||kind==="win-mask"){window.pendingImage=add;document.querySelector("[data-insert]").disabled=false;if(kind==="win-mask")document.querySelector(".upload-status").textContent="已成功上传 1 张图片";}else add();' +
    'if(kind==="chooser")input.remove();}' +
    'const input=document.querySelector("[data-inline]");if(input)input.onchange=()=>upload(input);' +
    (chooser ? 'document.querySelector(".ql-image").onclick=()=>{const input=document.createElement("input");input.type="file";input.accept="image/*";input.style.display="none";document.querySelector(".ql-toolbar").append(input);input.onchange=()=>upload(input);input.click();};' : '') +
    (dialog ? 'document.querySelector(".ql-image").onclick=()=>{let d=document.querySelector("[role=dialog],.win-mask");if(d)d.remove();d=document.createElement("div");if(kind==="win-mask"){d.className="win-mask";d.innerHTML="<div class=local-upload><p>插入图片</p><input type=file accept=image/*><p class=upload-status>图片上传中</p><div data-insert>确定</div></div>";}else{d.setAttribute("role","dialog");d.innerHTML="<p>插入图片</p><input type=file accept=image/*><button data-insert disabled>插入</button>";}document.body.append(d);const input=d.querySelector("input");input.onchange=()=>upload(input);d.querySelector("[data-insert]").onclick=()=>{if(!window.pendingImage){window.prematureConfirm=(window.prematureConfirm||0)+1;return;}window.pendingImage();window.pendingImage=null;d.remove();};};' : '') +
    '</script>';
}

function engine(page, content, mode = 'submit', declarationHook, adaptedDesc) {
  const item = { accountId: 'fixture-account', status: 'pending' };
  const job = { id: 'fixture-job', status: 'pending', mode, content, items: [item] };
  const rule = { url: page.url(), titleMax: 80, descMax: 20000,
    selectors: { title: ['[data-title]'], body: ['[data-body]'], submit: ['[data-submit]'] } };
  const dependencies = {
    path, fs: { mkdirSync() {} }, './store': { DATA_DIR: 'fixture-never-written', getJob: () => job,
      getAccount: () => ({ id: item.accountId, platform: 'fixture' }), listContents: () => [],
      updateJob: (id, patch) => Object.assign(job, patch), updateJobItem: (id, acc, patch) => Object.assign(item, patch), addLog() {} },
    './browser': { open: async () => ({ reused: true, page }), checkLogin: async () => ({ state: 'logged_in' }) },
    './browser-display': { executionMode: () => 'headed' },
    './platforms': { getPlatform: () => ({ id: 'fixture', name: 'Fixture', publish: { article: rule } }) },
    './adapt': { adaptArticle: c => ({ ...c, desc: adaptedDesc === undefined ? c.desc : adaptedDesc, blocked: false, warnings: [], charCount: { title: c.title.length, desc: c.desc.length } }) },
    './publish-entry': { enterPublishPage: async () => ({ ok: true, via: 'local fixture' }) },
    './declaration': { fillDeclaration: async () => { if (declarationHook) await declarationHook(); return { found: false, ok: true, detail: 'fixture' }; } },
    './article-images': { findArticleBody, insertArticleImages, verifyArticleImages, prepareArticleBlocks, fillArticleBlocks },
    './article-word-upload': { usesWordImport: () => false },
    './publish': { waitPublishSettled: async () => ({ state: 'success', matched: '已发布', text: '已发布' }) },
    './publish-receipt': { start: () => ({ stop: async () => {} }), track() {} },
    './publish-common': require('../lib/publish-common'),
    './page-risk': require('../lib/page-risk'), './platform-risk': require('../lib/platform-risk'),
    './dom-marks': { clearMarks: async () => 0, clearMarksInFrame: async () => 0 },
  };
  const sandbox = { module: { exports: {} }, require(id) { assert.ok(id in dependencies, id); return dependencies[id]; } };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'lib/publish-article.js'), 'utf8'), sandbox, { filename: 'lib/publish-article.js' });
  return { job, item, run: () => sandbox.module.exports.runArticleJob(job.id) };
}

(async () => {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/upload') {
      for await (const chunk of req) {}
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ url: base + '/image/' + encodeURIComponent(url.searchParams.get('name')) }));
    } else if (url.pathname.startsWith('/image/')) { res.setHeader('Content-Type', 'image/png'); res.end(png); }
    else if (url.pathname === '/frame') { res.setHeader('Content-Type', 'text/html'); res.end('<body data-body contenteditable="true" style="min-height:100px">old draft<img src="/image/old.png" alt="old draft image"></body>'); }
    else if (url.pathname === '/broken.png') { res.statusCode = 404; res.end(); }
    else { res.setHeader('Content-Type', 'text/html'); res.end(fixture(url.searchParams.get('kind') || 'quill')); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    assert.ok(EXEC, 'A local Chromium/Edge executable is required');
    browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
    const context = await browser.newContext();
    async function open(kind) {
      const page = await context.newPage(); await page.goto(base + '/?kind=' + kind);
      if (kind === 'iframe') await page.frameLocator('iframe').locator('[data-body]').waitFor();
      return page;
    }
    for (const kind of ['quill', 'nested-toolbar', 'prosemirror', 'iframe', 'chooser', 'dialog', 'win-mask']) {
      const page = await open(kind), body = await findArticleBody(page, ['[data-body]']);
      await body.fill('正文文字在前');
      const result = await insertArticleImages(page, body, files, { timeoutMs: 3000 });
      assert.equal(result.ok, true, kind + ': ' + result.detail); assert.equal(result.inserted, 2);
      assert.deepEqual(await body.locator('img').evaluateAll(imgs => imgs.map(img => img.alt)), files.map(file => file.name));
      assert.ok((await body.textContent()).startsWith('正文文字在前'));
      assert.equal(await page.evaluate(() => window.coverUploads), 0);
      assert.equal(await page.evaluate(() => window.submits), 0);
      if (kind === 'win-mask') assert.equal(await page.evaluate(() => window.prematureConfirm || 0), 0, 'wait for the uploader before confirming');
      assert.equal(await page.locator('[data-ah-article-target]').count(), 0);
      await page.close();
    }
    console.log('PASS: real file uploads append ordered images after text in Quill, ProseMirror, iframe, native chooser and image dialog; cover picker untouched');
    {
      const page = await open('prosemirror'), body = await findArticleBody(page, ['[data-body]']);
      const blocks = [{ type: 'text', text: '原稿正文' }, { type: 'image', imageIndex: 0 }];
      const plan = prepareArticleBlocks(blocks, [files[0]], '原稿正文', '原稿正文');
      const result = await fillArticleBlocks(page, body, plan, [files[0]]);
      assert.equal(result.ok, true);
      await body.evaluate(el => {
        const hidden = document.createElement('div'); hidden.style.display = 'none';
        hidden.append(el.querySelector('img').cloneNode()); el.prepend(hidden);
        el.insertAdjacentHTML('beforeend', '<div class="editor-image-menu">编辑搜图</div><span class="bjh-image-func-wrapper">编辑搜图</span><component-cursor>\u200b</component-cursor><div class="operation-wrapper">编辑</div>');
      });
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, true, 'hidden image templates and platform tools do not change the article');
      await body.evaluate(el => {
        const image = [...el.querySelectorAll('img')].find(img => img.getClientRects().length);
        const wrapper = document.createElement('div'); wrapper.className = 'ql-image-container';
        image.replaceWith(wrapper); wrapper.append(image);
        wrapper.insertAdjacentHTML('beforeend', '<span class="img-desc" data-desc="">点击添加图片描述（最多60个字）</span><span class="img-edit">编辑</span>');
      });
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, true, 'Sohu image controls are excluded from article text');
      await body.locator('.img-desc').evaluate(el => { el.dataset.desc = '用户图注'; el.textContent = '用户图注'; });
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, false, 'real image captions remain part of article text');
      await body.locator('.img-desc').evaluate(el => { el.dataset.desc = ''; el.textContent = '点击添加图片描述（最多60个字）'; });
      await body.evaluate(el => el.insertAdjacentHTML('beforeend', '<div class="editor-image"><div class="editor-embedBlock"><input placeholder="请输入图片描述" value=""><span>0/50</span></div></div>'));
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, true, 'Autohome caption counters are excluded from article text');
      await body.locator('input[placeholder="请输入图片描述"]').fill('用户输入的图注');
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, false, 'Autohome user captions are compared');
      await body.locator('input[placeholder="请输入图片描述"]').fill('');
      await body.evaluate(el => el.insertAdjacentHTML('beforeend', '<p>编辑搜图</p>'));
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, false, 'real article text remains part of the comparison');
      await page.close();
    }
    for (const kind of ['cover-only', 'broken', 'prepend', 'ambiguous']) {
      const page = await open(kind), body = await findArticleBody(page, ['[data-body]']); await body.fill('正文');
      const result = await insertArticleImages(page, body, files, { timeoutMs: 500 });
      assert.equal(result.ok, false, kind + ': must fail closed');
      assert.equal(await page.evaluate(() => window.coverUploads), 0);
      assert.equal(await page.evaluate(() => window.submits), 0);
      if (kind === 'ambiguous') assert.equal(await page.evaluate(() => window.uploads.length), 0, 'ambiguous toolbars must not upload into another editor');
      await page.close();
    }
    console.log('PASS: cover-only picker, broken uploads and reordered insertion cannot report success');

    const articleBlocks = [{ type: 'text', text: '第一段正文\n\n' }, { type: 'image', imageIndex: 1 },
      { type: 'text', text: '\n中间段正文\n' }, { type: 'image', imageIndex: 0 }, { type: 'text', text: '\n末尾正文' }];
    const originalDesc = articleBlocks.filter(block => block.type === 'text').map(block => block.text).join('');
    const adaptedDesc = originalDesc + '\n\n#末尾话题';
    const plan = prepareArticleBlocks(articleBlocks, files, originalDesc, adaptedDesc);
    assert.equal(plan.ok, true);
    for (const kind of ['quill', 'prosemirror', 'iframe', 'chooser']) {
      const page = await open(kind), body = await findArticleBody(page, ['[data-body]']);
      const result = await fillArticleBlocks(page, body, plan, files, { timeoutMs: 3000 });
      assert.equal(result.ok, true, kind + ': ' + result.detail);
      assert.deepEqual(await body.locator('img').evaluateAll(imgs => imgs.map(img => img.alt)), ['second.png', 'first.png']);
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, true);
      assert.match(await body.textContent(), /末尾正文[\s\n]*#末尾话题$/);
      await body.evaluate(el => { for (const img of Array.from(el.querySelectorAll('img'))) el.append(img); });
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, false, 'moving ordered images to the end must fail even when their sequence/load is unchanged');
      assert.equal(await page.evaluate(() => window.coverUploads), 0);
      await page.close();
    }
    assert.equal(prepareArticleBlocks(articleBlocks, files, originalDesc, originalDesc.slice(0, 4)).ok, false, 'body truncation cannot relocate imported images');
    assert.equal(prepareArticleBlocks(articleBlocks, files, 'edited body', adaptedDesc).ok, false, 'stale layout cannot silently override edited text');
    assert.equal(prepareArticleBlocks(articleBlocks.slice(0, 3), files, originalDesc, adaptedDesc).ok, false, 'layout must contain every image exactly once');
    console.log('PASS: imported text-image-text-image-text layout and appended topics survive rich editors/iframe; image-index mapping honored; late relocation, truncation and stale/incomplete layout rejected');

    const richBlocks = [{ type: 'text', text: '加粗下划线斜体删除线',
      html: '<p><strong>加粗</strong><u>下划线</u><em>斜体</em><s>删除线</s></p>' }];
    for (const kind of ['quill', 'iframe']) {
      const page = await open(kind), body = await findArticleBody(page, ['[data-body]']);
      const richPlan = prepareArticleBlocks(richBlocks, [], richBlocks[0].text, richBlocks[0].text);
      const result = await fillArticleBlocks(page, body, richPlan, []);
      assert.equal(result.ok, true, kind + ': ' + result.detail);
      assert.equal((await verifyArticleImages(body, [], result.layout)).ok, true);
      assert.equal(await body.locator('strong,b').count() > 0, true);
      assert.equal(await body.locator('u').count(), 1);
      await body.evaluate(el => { const underlined = el.querySelector('u'); underlined.replaceWith(...underlined.childNodes); });
      assert.equal((await verifyArticleImages(body, [], result.layout)).ok, false, 'stripped underline must fail format verification');
      await page.close();
    }
    console.log('PASS: formatted text-only articles retain bold/underline/italic/strike in rich editors and iframe; stripped formatting fails verification');
    {
      const page = await open('quill'), body = await findArticleBody(page, ['[data-body]']);
      const text = '首段有缩进\n末段无缩进';
      const blocks = [{ type: 'text', text, html: '<div style="text-indent:2em"><p><strong>首段有缩进</strong></p><p style="text-indent:0">末段无缩进</p></div>' }];
      const result = await fillArticleBlocks(page, body, prepareArticleBlocks(blocks, [], text, text), []);
      assert.equal(result.ok, true, result.detail);
      assert.match(await body.textContent(), /^\u3000\u3000首段有缩进/);
      assert.equal(result.layout.indentation, '\u3000\u3000首段有缩进末段无缩进');
      await body.evaluate(el => {
        const start = el.querySelector('strong,b').firstChild;
        start.data = start.data.replace(/^[\u3000\u2002]+/, '');
      });
      const lost = await verifyArticleImages(body, [], result.layout);
      assert.equal(lost.ok, false);
      assert.match(lost.detail, /首行缩进未完整保留/);
      await page.close();
    }
    {
      const page = await open('prosemirror'), body = await findArticleBody(page, ['[data-body]']);
      const blocks = [richBlocks[0], { type: 'image', imageIndex: 0 },
        { type: 'text', text: '末段', html: '<p style="text-align:center"><span style="text-decoration:underline;font-weight:700">末段</span></p>' }];
      const text = richBlocks[0].text + '末段';
      const plan = prepareArticleBlocks(blocks, [files[0]], text, text + '\n#话题');
      const result = await fillArticleBlocks(page, body, plan, [files[0]], { timeoutMs: 3000 });
      assert.equal(result.ok, true, result.detail);
      assert.equal((await verifyArticleImages(body, result.snapshot, result.layout)).ok, true);
      assert.equal(await body.locator('img').count(), 1);
      await page.close();
    }
    console.log('PASS: rich format spans and centered paragraphs retain marks around an uploaded inline image and appended topic');

    for (const test of [
      { kind: 'prosemirror', images: files, mode: 'submit', status: 'success', submits: 1 },
      { kind: 'iframe', images: files, mode: 'fill', status: 'need_confirm', submits: 0 },
      { kind: 'cover-only', images: files, mode: 'submit', status: 'failed', submits: 0 },
      { kind: 'quill', images: [{ path: path.join(temp, 'missing.png') }], mode: 'submit', status: 'failed', submits: 0 },
      { kind: 'cover-only', images: [], mode: 'submit', status: 'success', submits: 1 },
      { kind: 'prosemirror', images: files, mode: 'preview', status: 'need_confirm', submits: 0 },
      { kind: 'withdrawn', images: [files[0]], mode: 'submit', status: 'failed', submits: 0 },
      { kind: 'withdrawn', images: [files[0]], mode: 'fill', status: 'failed', submits: 0 },
    ]) {
      const realPage = await open(test.kind);
      const page = new Proxy(realPage, { get(target, name) {
        if (name === 'screenshot' || name === 'waitForLoadState') return async () => {};
        if (name === 'waitForTimeout') return ms => target.waitForTimeout(Math.min(ms, 20));
        const value = target[name]; return typeof value === 'function' ? value.bind(target) : value;
      } });
      const f = engine(page, { title: '本地文章标题', desc: '本地正文，不连接真实账号', images: test.images }, test.mode,
        test.kind === 'withdrawn' ? () => realPage.waitForTimeout(850) : null);
      await f.run();
      assert.equal(f.item.status, test.status, JSON.stringify(f.item));
      /* 预览模式引擎会主动关掉本次标签页（产品行为：不留死页），关掉之后就读不到页面状态了。
         这不是失败，所以页面已关闭时只校验「没提交」；只有 preview 允许在断言前关页。 */
      if (realPage.isClosed()) {
        assert.equal(test.mode, 'preview', 'only preview may close the page before assertions');
        assert.equal(test.submits, 0, 'preview never submits');
        continue;
      }
      assert.equal(await realPage.evaluate(() => window.submits), test.submits);
      assert.equal(await realPage.evaluate(() => window.coverUploads), 0);
      if (test.kind === 'withdrawn') {
        assert.equal(f.item.articleImages.ok, false, 'late withdrawal invalidates the upload result');
        assert.equal(await realPage.evaluate(() => window.uploads.length), 1, 'image was really uploaded before being withdrawn');
        assert.equal(await realPage.locator('[data-body] img').count(), 0);
        assert.match(f.item.message, /移除.*已阻止提交/);
      }
      const body = await findArticleBody(realPage, ['[data-body]']);
      if (test.mode === 'preview') {
        assert.equal(await realPage.evaluate(() => window.uploads.length), 0, 'preview never uploads');
        assert.match(await body.textContent(), /old draft/, 'preview does not alter the draft');
      } else {
        assert.doesNotMatch(await body.textContent(), /old draft/, 'restored draft text must be replaced');
        assert.equal(await body.locator('img[alt="old draft image"]').count(), 0, 'restored draft images must be removed before new insertion');
        if (test.images.length && test.status !== 'failed') {
          assert.equal(f.item.articleImages.inserted, 2);
          assert.deepEqual(await body.locator('img').evaluateAll(imgs => imgs.map(img => img.alt)), files.map(file => file.name));
        }
      }
      await realPage.close();
    }
    console.log('PASS: actual article engine inserts images before submit; late 800ms withdrawal blocks submit and fill; missing images/unsupported upload block submit; text-only path and preview preserved');

    for (const test of [
      { kind: 'prosemirror', mode: 'submit', desc: originalDesc, adapted: adaptedDesc, status: 'success', submits: 1 },
      { kind: 'iframe', mode: 'fill', desc: originalDesc, adapted: adaptedDesc, status: 'need_confirm', submits: 0 },
      { kind: 'quill', mode: 'submit', desc: originalDesc, adapted: originalDesc.slice(0, 4), status: 'failed', submits: 0, noUploads: true },
      { kind: 'quill', mode: 'submit', desc: 'edited', adapted: 'edited', status: 'failed', submits: 0, noUploads: true },
      { kind: 'quill', mode: 'submit', desc: originalDesc, adapted: adaptedDesc, status: 'failed', submits: 0, relocate: true },
    ]) {
      const realPage = await open(test.kind);
      const page = new Proxy(realPage, { get(target, name) {
        if (name === 'screenshot' || name === 'waitForLoadState') return async () => {};
        if (name === 'waitForTimeout') return ms => target.waitForTimeout(Math.min(ms, 20));
        const value = target[name]; return typeof value === 'function' ? value.bind(target) : value;
      } });
      const declarationHook = test.relocate ? async () => {
        const body = await findArticleBody(realPage, ['[data-body]']);
        await body.evaluate(el => { for (const img of Array.from(el.querySelectorAll('img'))) el.append(img); });
      } : null;
      const f = engine(page, { title: '导入图文标题', desc: test.desc, images: files, articleBlocks }, test.mode, declarationHook, test.adapted);
      await f.run();
      assert.equal(f.item.status, test.status, JSON.stringify(f.item));
      assert.equal(await realPage.evaluate(() => window.submits), test.submits);
      if (test.noUploads) assert.equal(await realPage.evaluate(() => window.uploads.length), 0);
      if (test.relocate) assert.equal(f.item.articleImages.ok, false);
      if (test.status !== 'failed') {
        const body = await findArticleBody(realPage, ['[data-body]']);
        assert.equal((await verifyArticleImages(body, await body.locator('img').evaluateAll(imgs => imgs.map(img => img.getAttribute('src'))), plan.layout)).ok, true);
      }
      await realPage.close();
    }
    console.log('PASS: article engine preserves imported positions in submit/fill; stale/truncated layout and later image relocation all block submission');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    const resolved = path.resolve(temp);
    assert.equal(path.dirname(resolved).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(resolved).startsWith('ah-article-images-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
