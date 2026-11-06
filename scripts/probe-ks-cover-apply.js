'use strict';
/**
 * 只读诊断：在快手发布页真实走一遍 cover-upload 模块（不点发布），
 * 打印 waitForReady / uploadCover 的判定与最终页面是否有封面预览。
 *
 * 用法：node scripts/probe-ks-cover-apply.js [视频] [封面]
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { enterPublishPage } = require('../lib/publish-entry');
const coverUpload = require('../lib/cover-upload');

const OUT = path.join(__dirname, '..', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const stateOf = page => page.evaluate(() => {
  const vis = el => el && el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const imgs = [...document.querySelectorAll('img')].filter(vis)
    .map(i => ({ src: String(i.src || '').slice(0, 80), w: i.getBoundingClientRect().width, h: i.getBoundingClientRect().height }))
    .filter(i => i.w > 40 && i.h > 40 && /blob:|http|data:/.test(i.src));
  return {
    files: [...document.querySelectorAll('input[type=file]')].map(el => ({
      accept: (el.getAttribute('accept') || '').slice(0, 40), marked: el.hasAttribute('data-ah-video'),
      cover: el.hasAttribute('data-ah-cover-pick'), value: (el.files && el.files.length) ? el.files[0].name : '',
    })),
    dialogs: [...document.querySelectorAll('[class*="dialog"],[class*="modal"],[class*="drawer"]')].filter(vis)
      .map(el => String(el.innerText || '').replace(/\s+/g, ' ').slice(0, 80)),
    imgs,
  };
});

(async () => {
  const pid = 'kuaishou';
  const videoPath = process.argv[2] || path.join(__dirname, '..', 'data', 'samples', 'ks-test.mp4');
  const coverPath = process.argv[3] || path.join(__dirname, '..', 'data', 'samples', 'cover-3x4.png');
  const platform = getPlatform(pid);
  const acc = store.listAccounts().find(a => a.platform === pid);
  if (!platform || !acc) { console.log('无平台或账号'); process.exit(1); }

  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.homeUrl });
    const page = opened.page;
    await sleep(3000);
    await enterPublishPage(page, platform, platform.publish.url);
    await sleep(2500);

    // 用 publish.js 同样的方式挑视频框
    const video = page.locator('input[type=file]').first();
    await video.setInputFiles(videoPath, { timeout: 60000 });
    await sleep(10000);
    console.log('上传后：' + JSON.stringify(await stateOf(page)));

    const ready = await coverUpload.waitForReady(page, 30000, platform);
    console.log('waitForReady: ' + JSON.stringify(ready));

    const before = await page.screenshot({ path: path.join(OUT, 'probe-ks-cover-before.png') }).catch(() => null);
    const res = await coverUpload.uploadCover(page, platform, coverPath, { timeout: 90000, name: 'cover-3x4.png' });
    console.log('uploadCover: ' + JSON.stringify(res));
    await sleep(3000);
    console.log('上传封面后：' + JSON.stringify(await stateOf(page)));
    await page.screenshot({ path: path.join(OUT, 'probe-ks-cover-after.png') }).catch(() => {});
  } catch (e) {
    console.log('ERR ' + String(e && e.message || e).slice(0, 400));
  } finally {
    if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
