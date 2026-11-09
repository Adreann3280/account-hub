'use strict';
/**
 * 定位 B 站「双比例同步改动」开关为什么匹配不上：
 * 把弹窗里所有含"双比例"的节点连同可见性/尺寸/子节点数一起打出来。
 * 用法：node scripts/probe-bili-sync-switch.js [accountId]
 */
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { waitForUploadComplete } = require('../lib/video-upload');

const accId = process.argv[2] || 'acc_44d865f93f86';
const videoPath = path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4');

const SCAN = () => {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.1;
  };
  const out = [];
  for (const el of document.querySelectorAll('*')) {
    const t = String(el.textContent || '').replace(/\s+/g, '');
    if (t.indexOf('双比例') < 0) continue;
    if (el.children.length > 0) continue; // 只看叶子：容器的 textContent 是整页文本
    const r = el.getBoundingClientRect();
    out.push({
      tag: el.tagName.toLowerCase(),
      cls: String(el.className || '').slice(0, 60),
      text: t.slice(0, 40),
      vis: vis(el),
      box: [Math.round(r.width), Math.round(r.height)],
      opacity: getComputedStyle(el).opacity,
      display: getComputedStyle(el).display,
      inDialog: !!el.closest('[class*="dialog"]'),
    });
  }
  return {
    total: out.length,
    out: out.slice(0, 20),
    dialogs: [...document.querySelectorAll('[class*="dialog"]')].map((d) => {
      const r = d.getBoundingClientRect();
      return { cls: String(d.className || '').slice(0, 70), w: Math.round(r.width), h: Math.round(r.height), vis: vis(d) };
    }).slice(0, 6),
  };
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
    console.log('上传: ' + (await waitForUploadComplete(page, { timeoutMs: 120000 })).state);
    const slot = page.locator('.cover-content .cover-slot, .cover-slot').first();
    await slot.scrollIntoViewIfNeeded().catch(() => {});
    await slot.click({ timeout: 8000 }).catch((e) => console.log('click 失败 ' + e.message));
    for (const wait of [900, 2500, 5000]) {
      await page.waitForTimeout(wait);
      console.log('--- after +' + wait + 'ms: ' + JSON.stringify(await page.frames()[0].evaluate(SCAN)).slice(0, 1600));
    }
  } catch (e) {
    console.log('ERROR ' + (e && e.stack || e));
  } finally {
    if (opened && opened.context) await opened.context.close().catch(() => {});
    process.exit(0);
  }
})();
