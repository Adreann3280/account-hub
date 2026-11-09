'use strict';
/**
 * B 站封面弹窗取证：点 .cover-slot 打开封面编辑器，dump 弹窗里的图片输入框。
 * 用法：node scripts/probe-bili-cover2.js [accountId]
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { waitForUploadComplete } = require('../lib/video-upload');

const OUT = path.join(__dirname, '..', 'data', 'probe-bili');
fs.mkdirSync(OUT, { recursive: true });
const accId = process.argv[2] || 'acc_44d865f93f86';
const videoPath = path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4');
const stamp = Date.now();

const DUMP = () => {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden';
  };
  const ctxOf = (el, d) => {
    let n = el.parentElement;
    for (let i = 0; i < (d || 3) && n; i += 1, n = n.parentElement) {
      const t = String(n.innerText || '').replace(/\s+/g, ' ').trim();
      if (t) return t.slice(0, 100);
    }
    return '';
  };
  const files = [...document.querySelectorAll('input[type=file]')].map((el, i) => ({
    i, accept: el.getAttribute('accept') || '', visible: vis(el),
    w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height),
    cls: String(el.className || '').slice(0, 50), ctx: ctxOf(el, 4),
  }));
  const dialogs = [...document.querySelectorAll('[class*="bcc-dialog" i],[class*="modal" i],[class*="dialog" i],[class*="cover-crop" i],[class*="cover-editor" i]')]
    .map((el) => ({ cls: String(el.className || '').slice(0, 100), visible: vis(el), text: String(el.innerText || '').replace(/\s+/g, ' ').slice(0, 180) }))
    .slice(0, 8);
  const words = ['本地上传', '上传封面', '上传图片', '选择图片', '完成', '确定', '使用封面', '取消', '裁剪'];
  return { files, dialogs, words: words.map((w) => w + '=' + (String(document.body.innerText || '').indexOf(w) >= 0)) };
};

(async () => {
  const platform = getPlatform('bilibili');
  const acc = store.getAccount(accId);
  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
    const page = opened.page;
    await page.waitForTimeout(8000);
    await page.locator('input[type=file][accept*=".mp4"]').first().setInputFiles(videoPath, { timeout: 60000 });
    const done = await waitForUploadComplete(page, { timeoutMs: 120000 });
    console.log('上传: ' + done.state);

    const slot = page.locator('.cover-content .cover-slot, .cover-slot').first();
    console.log('cover-slot 数 ' + (await slot.count()));
    await slot.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(800);
    await slot.hover().catch(() => {});
    await page.waitForTimeout(1200);
    console.log('HOVER: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 1200));
    await page.screenshot({ path: path.join(OUT, 'slot-hover-' + stamp + '.png') }).catch(() => {});

    await slot.click({ timeout: 8000 }).catch((e) => console.log('click 失败 ' + e.message));
    await page.waitForTimeout(3000);
    console.log('CLICK: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 2500));
    await page.screenshot({ path: path.join(OUT, 'slot-click-' + stamp + '.png') }).catch(() => {});

    // 如果出现 file 框，试着塞封面图
    const imgInputs = await page.locator('input[type=file]').count();
    console.log('点击后 file 框总数 ' + imgInputs);
    const img = page.locator('input[type=file][accept*="image"], input[type=file][accept*=".png"], input[type=file][accept*=".jpg"]');
    console.log('图片框数 ' + (await img.count()));
    if (await img.count()) {
      const coverPath = path.join(__dirname, '..', 'data', 'samples', 'cover-16x9.png');
      await img.first().setInputFiles(coverPath, { timeout: 60000 }).catch((e) => console.log('传封面失败 ' + e.message));
      await page.waitForTimeout(4000);
      console.log('AFTER-UPLOAD: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 2000));
      await page.screenshot({ path: path.join(OUT, 'slot-upload-' + stamp + '.png') }).catch(() => {});
    }
    const html = await page.frames()[0].evaluate(() => String(document.body.innerText || ''));
    fs.writeFileSync(path.join(OUT, 'slot-' + stamp + '.txt'), html, 'utf8');
  } catch (e) {
    console.log('ERROR ' + (e && e.stack || e));
  } finally {
    if (opened && opened.context) await opened.context.close().catch(() => {});
    process.exit(0);
  }
})();
