'use strict';
/**
 * B 站封面区取证：上传视频 → 定位封面区 → hover/点击封面缩略图 → dump 弹窗与图片输入框。
 * 只观察，不提交、不发布。
 *
 * 用法：node scripts/probe-bili-cover.js [accountId]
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
      if (t) return t.slice(0, 90);
    }
    return '';
  };
  const files = [...document.querySelectorAll('input[type=file]')].map((el, i) => ({
    i, accept: el.getAttribute('accept') || '', visible: vis(el), ctx: ctxOf(el, 4),
  }));
  const coverSection = [...document.querySelectorAll('div')].filter((el) => {
    const t = String(el.innerText || '').replace(/\s+/g, ' ').trim();
    return /^\*?\s*封面/.test(t) && el.getBoundingClientRect().height > 40 && el.getBoundingClientRect().height < 700;
  }).slice(0, 3).map((el) => ({
    cls: String(el.className || '').slice(0, 80),
    text: String(el.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
    html: el.outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').slice(0, 1200),
  }));
  const imgs = [...document.querySelectorAll('img')].filter(vis).slice(0, 20).map((el) => ({
    cls: String(el.className || '').slice(0, 60),
    src: String(el.src || '').slice(0, 80),
    w: Math.round(el.getBoundingClientRect().width),
    h: Math.round(el.getBoundingClientRect().height),
    ctx: ctxOf(el, 3),
  }));
  const dialogs = [...document.querySelectorAll('[class*="modal" i],[class*="dialog" i],[class*="bcc-dialog" i],[role="dialog"]')]
    .filter(vis).slice(0, 4).map((el) => ({
      cls: String(el.className || '').slice(0, 90),
      text: String(el.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
    }));
  return { files, coverSection, imgs, dialogs };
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
    console.log('上传: ' + done.state + ' / ' + done.detail);

    // 滚到封面区
    const section = page.locator('div.section-title-container.section-title').filter({ hasText: '封面' }).first();
    console.log('封面标题节点数 ' + (await section.count()));
    await section.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(OUT, 'cover-before-' + stamp + '.png') }).catch(() => {});
    console.log('BEFORE: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 1800));

    // hover 封面区（缩略图在标题下方）
    const box = await section.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.move(box.x + 40, box.y + 120).catch(() => {});
      await page.waitForTimeout(1500);
      await page.mouse.move(box.x + 60, box.y + 140, { steps: 6 }).catch(() => {});
      await page.waitForTimeout(1500);
    }
    console.log('AFTER-HOVER: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 1800));
    await page.screenshot({ path: path.join(OUT, 'cover-hover-' + stamp + '.png') }).catch(() => {});

    // 点封面缩略图（封面图是封面区里最大的 img）
    const target = await page.frames()[0].evaluate(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 40 && r.height > 40 && cs.display !== 'none' && cs.visibility !== 'hidden';
      };
      const imgs = [...document.querySelectorAll('img')].filter(vis)
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
      const top = imgs[0];
      if (!top) return null;
      return { x: Math.round(top.r.x + top.r.width / 2), y: Math.round(top.r.y + top.r.height / 2), w: Math.round(top.r.width), h: Math.round(top.r.height), cls: String(top.el.className || '') };
    });
    console.log('最大封面图: ' + JSON.stringify(target));
    if (target) {
      await page.mouse.click(target.x, target.y).catch(() => {});
      await page.waitForTimeout(2500);
      console.log('AFTER-CLICK: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 2500));
      await page.screenshot({ path: path.join(OUT, 'cover-click-' + stamp + '.png') }).catch(() => {});
    }
    const html = await page.frames()[0].evaluate(() => String(document.body.innerText || ''));
    fs.writeFileSync(path.join(OUT, 'cover-' + stamp + '.txt'), html, 'utf8');
  } catch (e) {
    console.log('ERROR ' + (e && e.stack || e));
  } finally {
    if (opened && opened.context) await opened.context.close().catch(() => {});
    process.exit(0);
  }
})();
