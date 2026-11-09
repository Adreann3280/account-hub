'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ocr = require('../lib/phone-ocr');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-phone-ocr-'));
const image = path.join(folder, "识别 test '$safe.png");
fs.writeFileSync(image, 'mock image for child-process tests');

(async () => {
  const calls = [];
  const options = { platform: 'win32', execFile(executable, args, config, callback) {
    calls.push({ executable, args, config });
    callback(null, JSON.stringify({ ok: true, available: true, languages: ['zh-Hans-CN'],
      language: 'zh-Hans-CN', maxImageDimension: 10000,
      lines: [{ text: '星 车 场 APP', left: 261, top: 945, right: 483, bottom: 989,
        words: [{ text: 'APP', left: 396, top: 950, right: 483, bottom: 986 }] }] }));
  } };

  const status = await ocr.status(options);
  assert.equal(status.available, true);
  assert.deepEqual(status.languages, ['zh-Hans-CN']);
  assert.equal(status.maxImageDimension, 10000);
  assert.equal(calls[0].config.env.AH_PHONE_OCR_STATUS, '1');

  const lines = await ocr.recognizeImage(image, options);
  assert.equal(lines[0].text, '星 车 场 APP', 'preserve OCR spaces for the identity parser');
  assert.deepEqual([lines[0].left, lines[0].top, lines[0].right, lines[0].bottom], [261, 945, 483, 989]);
  assert.equal(lines[0].words[0].text, 'APP', 'preserve words and positions for careful name reconstruction');
  assert.equal(calls[1].config.env.AH_PHONE_OCR_IMAGE, image, 'pass image paths as child environment values');
  assert.ok(!calls[1].args.some(argument => argument.includes(image)), 'never interpolate image names as PowerShell source');
  assert.ok(!calls[1].args.includes('-ExecutionPolicy'), 'leave Windows script policy intact');
  assert.equal(calls[1].config.windowsHide, true);

  await assert.rejects(ocr.recognizeImage('relative.png', options), { code: 'PHONE_OCR_INVALID_IMAGE' });
  await assert.rejects(ocr.recognizeImage(path.join(folder, 'missing.png'), options), { code: 'PHONE_OCR_INVALID_IMAGE' });
  const unavailable = await ocr.status({ platform: 'linux' });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.code, 'PHONE_OCR_UNAVAILABLE');

  await assert.rejects(ocr.recognizeImage(image, { platform: 'win32', execFile(_exe, _args, _config, callback) {
    callback(Error('process failure'), JSON.stringify({ ok: false, code: 'PHONE_OCR_FAILED', error: '本机识别失败' }));
  } }), { code: 'PHONE_OCR_FAILED', message: '本机识别失败' });
  await assert.rejects(ocr.recognizeImage(image, { platform: 'win32', execFile(_exe, _args, _config, callback) {
    callback(null, 'invalid output');
  } }), { code: 'PHONE_OCR_FAILED' });
  await assert.rejects(ocr.recognizeImage(image, { platform: 'win32', execFile(_exe, _args, _config, callback) {
    callback(null, JSON.stringify({ ok: true }));
  } }), { code: 'PHONE_OCR_FAILED' });

  const large = path.join(folder, 'large.png');
  fs.writeFileSync(large, '');
  fs.truncateSync(large, 32 * 1024 * 1024 + 1);
  await assert.rejects(ocr.recognizeImage(large, options), { code: 'PHONE_OCR_INVALID_IMAGE' });
  console.log('test-phone-ocr: 19 isolated assertions passed, no phone or screenshot retained');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});
