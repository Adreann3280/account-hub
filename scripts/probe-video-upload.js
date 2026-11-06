'use strict';
/**
 * 只读+上传诊断：给指定平台的发布页塞真实视频，逐秒记录页面文本变化。
 * 只上传，**绝不点击发布**。
 *
 * 用法：node scripts/probe-video-upload.js weibo [视频路径]
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

const OUT = path.join(__dirname, '..', 'data', 'probe-video');
fs.mkdirSync(OUT, { recursive: true });

const textOf = async (page) => {
  let t = '';
  for (const frame of page.frames()) {
    try {
      const x = await frame.evaluate(() => (document.body ? document.body.innerText : ''));
      if (x) t += ' ' + x;
    } catch (e) {}
  }
  return t.replace(/\s+/g, ' ').trim();
};

(async () => {
  const pid = process.argv[2] || 'weibo';
  const videoPath = process.argv[3] || path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4');
  const platform = getPlatform(pid);
  const acc = store.listAccounts().find((a) => a.platform === pid);
  if (!platform || !acc) { console.log('无平台或账号'); process.exit(1); }
  console.log('视频：' + videoPath + '（' + (fs.statSync(videoPath).size / 1048576).toFixed(1) + 'MB）');

  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
    const page = opened.page;
    await page.waitForTimeout(7000);
    console.log('URL: ' + page.url());
    console.log('TITLE: ' + (await page.title().catch(() => '')));

    const inputs = await page.locator('input[type=file]').count();
    console.log('file inputs: ' + inputs);
    for (let i = 0; i < inputs; i += 1) {
      const info = await page.locator('input[type=file]').nth(i).evaluate((el) => ({
        accept: el.getAttribute('accept') || '',
        multiple: !!el.multiple,
        name: el.name || '',
        id: el.id || '',
        cls: String(el.className || ''),
      }));
      console.log('  #' + i + ' ' + JSON.stringify(info));
    }

    const before = await textOf(page);
    console.log('BEFORE: ' + before.slice(0, 300));

    const target = page.locator('input[type=file]').first();
    await target.setInputFiles(videoPath, { timeout: 60000 });
    console.log('--- setInputFiles done, 开始逐秒采样 ---');
    for (let s = 1; s <= 45; s += 1) {
      await page.waitForTimeout(1000);
      const t = await textOf(page);
      const changed = t !== before;
      if (s <= 12 || s % 5 === 0 || changed) {
        console.log('t=' + s + 's ' + (changed ? '[CHANGED] ' : '[same] ') + t.slice(0, 260));
      }
      if (s === 3 || s === 15 || s === 45) {
        await page.screenshot({ path: path.join(OUT, pid + '-t' + s + '.png') }).catch(() => {});
      }
    }
    await page.screenshot({ path: path.join(OUT, pid + '-final.png') }).catch(() => {});
    console.log('FINAL URL: ' + page.url());
  } catch (e) {
    console.log('ERR ' + String(e.message || e).slice(0, 300));
  } finally {
    if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
