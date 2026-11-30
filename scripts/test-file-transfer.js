'use strict';
// Browser-level File/DataTransfer delivery on local synthetic pages only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright-core');
const { setFilesFromDataTransfer, dropFilesFromDataTransfer } = require('../lib/file-transfer');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-file-transfer-'));
process.env.AH_DATA_DIR = temporary;

(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage();
    const payload = Buffer.alloc(2 * 1024 * 1024 + 37);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const file = path.join(temporary, '视频样片.mp4');
    fs.writeFileSync(file, payload);
    await page.setContent('<input id="video" type="file" accept="video/*" hidden><input id="images" type="file" multiple><input id="single" type="file"><input id="disabled" type="file" disabled><div id="drop">上传</div><div id="shadow"></div><iframe sandbox="allow-scripts" srcdoc=\'<input id="nested" type="file">\'></iframe>');
    await page.evaluate(() => {
      window.events = [];
      const input = document.querySelector('#video');
      for (const type of ['input', 'change']) input.addEventListener(type, event => {
        window.events.push({ type, name: event.target.files[0].name, trusted: event.isTrusted });
      });
      document.querySelector('#shadow').attachShadow({ mode: 'open' }).innerHTML = '<input id="shadow-file" type="file">';
      window.dragEvents = [];
      for (const type of ['dragenter', 'dragover', 'drop']) document.querySelector('#drop').addEventListener(type, event => {
        event.preventDefault();
        window.dragEvents.push({ type, names: [...event.dataTransfer.files].map(file => file.name) });
      });
    });
    const result = await setFilesFromDataTransfer(page.locator('#video'), file);
    assert.equal(result.method, 'file-data-transfer');
    assert.equal(result.files[0].size, payload.length);
    assert.equal(result.files[0].type, 'video/mp4');
    const received = Buffer.from(await page.locator('#video').evaluate(async input => [...new Uint8Array(await input.files[0].arrayBuffer())]));
    assert.equal(createHash('sha256').update(received).digest('hex'), createHash('sha256').update(payload).digest('hex'));
    assert.deepEqual(await page.evaluate(() => window.events), [
      { type: 'input', name: '视频样片.mp4', trusted: false }, { type: 'change', name: '视频样片.mp4', trusted: false },
    ]);
    const files = [ { name: 'first.png', mimeType: 'image/png', buffer: Buffer.from('first') },
      { name: 'second.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('second') } ];
    await setFilesFromDataTransfer(page.locator('#images'), files);
    assert.deepEqual(await page.locator('#images').evaluate(input => [...input.files].map(file => file.name)), ['first.png', 'second.docx']);
    await assert.rejects(setFilesFromDataTransfer(page.locator('#single'), files), /多文件/);
    await assert.rejects(setFilesFromDataTransfer(page.locator('#disabled'), file), /禁用/);
    await assert.rejects(setFilesFromDataTransfer(page.locator('#drop'), file), /文件上传控件/);
    await assert.rejects(setFilesFromDataTransfer(page.locator('#images'), [files[0], path.join(temporary, 'missing.png')]));
    assert.deepEqual(await page.locator('#images').evaluate(input => [...input.files].map(file => file.name)), ['first.png', 'second.docx'], 'partial preparation leaves original selection intact');
    await setFilesFromDataTransfer(page.locator('#shadow-file'), files[0]);
    const frame = page.frames()[1];
    await frame.waitForSelector('#nested');
    await setFilesFromDataTransfer(frame.locator('#nested'), files[1]);
    assert.equal(await frame.locator('#nested').evaluate(input => input.files[0] instanceof File), true);
    await dropFilesFromDataTransfer(page.locator('#drop'), files);
    assert.deepEqual(await page.evaluate(() => window.dragEvents.map(event => event.type)), ['dragenter', 'dragover', 'drop']);
    assert.deepEqual(await page.evaluate(() => window.dragEvents.at(-1).names), ['first.png', 'second.docx']);
    assert.equal(await page.evaluate(() => Object.keys(window).some(key => /ah.*transfer/i.test(key))), false);
    await page.setContent('<title>视频发布</title><input id="video" type="file" accept="video/*"><input id="title"><textarea id="desc"></textarea><button id="submit">发布</button><div id="status"></div>');
    await page.evaluate(() => {
      window.uploadEvents = 0;
      document.querySelector('#video').addEventListener('change', event => {
        window.uploadEvents++;
        document.querySelector('#status').textContent = '上传完成 ' + event.target.files[0].name;
      });
    });
    const { engineFixture } = require('./test-distribute-continuation');
    const engine = engineFixture('lib/publish.js', {
      makePage: () => page, uploadFiles: setFilesFromDataTransfer,
      publish: { noCover: true, selectors: { video: ['#video'], title: ['#title'], desc: ['#desc'], submit: ['#submit'] } },
    });
    const job = engine.create('file-transfer-entry', 'fill');
    job.content.video = { path: file, name: path.basename(file) };
    await engine.run(job.id);
    assert.equal(job.items[0].readyForPublish, true, JSON.stringify(job.items[0]));
    assert.equal(await page.evaluate(() => window.uploadEvents), 1);
    assert.equal(await page.inputValue('#title'), 'Fixture title');
    assert.equal(await page.inputValue('#desc'), 'Fixture body');
    console.log('PASS File/DataTransfer: multi-chunk byte identity, names/MIME, events, batch ordering, atomic failure, hidden/disabled inputs, iframe, shadow root and DOM drop');
    console.log('PASS normal video engine entry: File/DataTransfer delivers once, then verifies and fills title/body');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
