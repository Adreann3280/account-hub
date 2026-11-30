'use strict';
// Fresh local browser and temporary image only. No platform or account access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { uploadCover } = require('../lib/cover-upload');

async function main() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-slot-regression-'));
  const file = path.join(temporary, 'portrait.png');
  fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button id="portrait" role="tab" aria-selected="false"
      onclick="this.setAttribute('aria-selected', 'true')">竖版</button>
      <div>封面<input id="cover" type="file" accept="image/*"
      onchange="document.querySelector('#preview').src=window.URL.createObjectURL(this.files[0])">
      <img id="preview" alt="封面预览" width="100" height="130"></div>`);
    const platform = { id: 'local-slot', publish: {
      coverSlots: { portrait: { selectors: ['#portrait'], picks: ['竖版'] } },
      coverPreview: ['#preview'],
    } };
    const result = await uploadCover(page, platform, file, { slot: 'portrait', timeout: 8000 });
    assert.equal(result.ok, true, result.detail);
    assert.ok(result.slotText, 'selected tab must be verified despite a shared input');
    assert.equal(await page.locator('#cover').evaluate(el => el.files.length), 1);

    await page.setContent('<div>封面<input id="cover" type="file" accept="image/*"></div>');
    const missing = await uploadCover(page, platform, file, {
      slot: 'portrait', timeout: 5000, inputSelectors: ['#portrait'],
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.needConfirm, true);
    assert.equal(await page.locator('#cover').evaluate(el => el.files.length), 0,
      'a slot opener passed as inputSelectors must never bypass slot verification');
    await page.setContent('<div class="upload-image"><input id="landscape" type="file" accept="image/*" ' +
      'onchange="document.querySelector(\'#preview\').src=window.URL.createObjectURL(this.files[0])">' +
      '<img id="preview" width="160" height="90"><input id="portrait" type="file" accept="image/*"></div>');
    const yiche = require('../lib/platforms').getPlatform('yiche');
    const horizontal = await uploadCover(page, yiche, file, { slot: 'landscape', timeout: 5000 });
    assert.equal(horizontal.ok, true, horizontal.detail);
    assert.equal(horizontal.verified, true, horizontal.detail);
    assert.equal(await page.locator('#landscape').evaluate(el => el.files.length), 1);
    assert.equal(await page.locator('#portrait').evaluate(el => el.files.length), 0, 'Yiche horizontal cover must not overwrite its portrait slot');
    console.log('PASS shared input selected-state verification and missing-slot upload prevention');
  } finally {
    await browser.close();
    assert.equal(path.dirname(path.resolve(temporary)), path.resolve(os.tmpdir()));
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
