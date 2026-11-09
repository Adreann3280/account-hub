'use strict';
/**
 * B 站封面弹窗取证（第二轮）：点开封面编辑器后，dump「双比例同步改动」开关的真实 DOM。
 *
 * 为什么单独一个探针：coverSyncBoth 要"点开开关让 16:9 也跟着变"，
 * 但开关的选择器/结构不能猜 —— 猜错会点空一个毫无反应的 div，然后谎报已同步。
 * 这里把弹窗里所有"开关/复选框形状"的节点连 class、role、aria、几何、文本一起打出来。
 *
 * 用法：node scripts/probe-bili-cover-switch.js [accountId]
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
const coverPath = path.join(__dirname, '..', 'data', 'samples', 'cover-16x9.png');
const stamp = Date.now();

const DUMP = () => {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden';
  };
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const cls = (el) => String(el.className || '').slice(0, 90);
  const short = (el) => ({
    tag: el.tagName, cls: cls(el), role: el.getAttribute('role'),
    aria: el.getAttribute('aria-checked') || el.getAttribute('aria-label'),
    text: String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40),
    vis: vis(el), box: box(el),
  });
  const dialogs = [...document.querySelectorAll('[class*="bcc-dialog" i],[class*="cover-editor" i]')].filter(vis);
  const dlg = dialogs[0] || null;
  const root = dlg || document.body;
  const switches = [...root.querySelectorAll('[class*="switch" i],[role="switch"],[class*="checkbox" i],input[type=checkbox],[class*="toggle" i]')]
    .map((el) => ({
      ...short(el),
      inputType: el.tagName === 'INPUT' ? el.type : '',
      innerHTML: el.outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').slice(0, 400),
      parent: el.parentElement ? { cls: cls(el.parentElement), text: String(el.parentElement.innerText || '').replace(/\s+/g, ' ').slice(0, 60) } : null,
      checked: el.tagName === 'INPUT' ? el.checked : (el.getAttribute('aria-checked') || ''),
    }))
    .slice(0, 20);
  const files = [...root.querySelectorAll('input[type=file]')].map((el, i) => ({
    i, accept: el.getAttribute('accept') || '', vis: vis(el), box: box(el),
    ctx: (() => {
      let n = el.parentElement;
      for (let d = 0; d < 4 && n; d += 1, n = n.parentElement) {
        const t = String(n.innerText || '').replace(/\s+/g, ' ').trim();
        if (t) return t.slice(0, 90);
      }
      return '';
    })(),
  }));
  const covers = [...root.querySelectorAll('[class*="cover" i]')].filter(vis).slice(0, 20)
    .map((el) => ({ ...short(el), bg: String(getComputedStyle(el).backgroundImage || '').slice(0, 60) }));
  return {
    dialogCount: dialogs.length,
    dialog: dlg ? { cls: cls(dlg), text: String(dlg.innerText || '').replace(/\s+/g, ' ').slice(0, 300) } : null,
    switches, files, covers,
    bodyHas: ['双比例同步改动', '首页推荐封面', '个人空间封面', '上传封面', '封面制作', '完成']
      .map((w) => w + '=' + (String((dlg || document.body).innerText || '').indexOf(w) >= 0)),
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
    const done = await waitForUploadComplete(page, { timeoutMs: 180000 });
    console.log('上传: ' + done.state + ' / ' + done.detail);

    const slot = page.locator('.cover-content .cover-slot, .cover-slot').first();
    console.log('cover-slot 数 ' + (await slot.count()));
    await slot.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(600);
    await slot.click({ timeout: 8000 }).catch((e) => console.log('click 失败 ' + e.message));
    await page.waitForTimeout(3000);
    console.log('OPEN: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 4000));
    await page.screenshot({ path: path.join(OUT, 'switch-open-' + stamp + '.png') }).catch(() => {});

    const img = page.locator('input[type=file][accept*="image"]').first();
    console.log('图片框数 ' + (await page.locator('input[type=file][accept*="image"]').count()));
    if (await page.locator('input[type=file][accept*="image"]').count()) {
      await img.setInputFiles(coverPath, { timeout: 60000 }).catch((e) => console.log('传封面失败 ' + e.message));
      await page.waitForTimeout(6000);
      console.log('AFTER-UPLOAD: ' + JSON.stringify(await page.frames()[0].evaluate(DUMP)).slice(0, 5000));
      await page.screenshot({ path: path.join(OUT, 'switch-after-' + stamp + '.png') }).catch(() => {});
    }
  } catch (e) {
    console.log('ERROR ' + (e && e.stack || e));
  } finally {
    if (opened && opened.context) await opened.context.close().catch(() => {});
    process.exit(0);
  }
})();
