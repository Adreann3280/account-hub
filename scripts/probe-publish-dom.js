'use strict';
/**
 * 只读探测：打开各平台发布页，把真实 DOM 结构 dump 出来。
 * 不上传、不填写、不提交。用于定位"标题/封面/视频为什么导入失败"。
 *
 * 用法：node scripts/probe-publish-dom.js [platformId...]
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

const OUT = path.join(__dirname, '..', 'data', 'probe-dom');
fs.mkdirSync(OUT, { recursive: true });

async function dumpFrame(frame, idx) {
  let info = null;
  try {
    info = await frame.evaluate(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 2 && r.height > 2 && cs.display !== 'none' && cs.visibility !== 'hidden';
      };
      const ctxOf = (el, depth) => {
        let node = el.parentElement;
        for (let d = 0; d < (depth || 5) && node; d += 1, node = node.parentElement) {
          const t = String(node.innerText || '').replace(/\s+/g, ' ').trim();
          if (t) return t.slice(0, 160);
        }
        return '';
      };
      const files = Array.prototype.slice.call(document.querySelectorAll('input[type=file]')).map((el) => ({
        accept: el.getAttribute('accept') || '',
        multiple: !!el.multiple,
        id: el.id || '',
        cls: String(el.className || '').slice(0, 80),
        visible: vis(el),
        hiddenByAncestor: (() => {
          let anc = el.parentElement;
          for (let d = 0; d < 8 && anc; d += 1, anc = anc.parentElement) {
            const cs = getComputedStyle(anc);
            if (cs.display === 'none' || cs.visibility === 'hidden') return true;
          }
          return false;
        })(),
        ctx: ctxOf(el, 4),
      }));
      const inputs = Array.prototype.slice.call(
        document.querySelectorAll('input:not([type=file]),textarea,[contenteditable="true"]')
      ).filter((el) => vis(el)).slice(0, 40).map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || '',
        placeholder: el.getAttribute('placeholder') || '',
        cls: String(el.className || '').slice(0, 80),
        editable: !!el.isContentEditable,
        maxlength: el.getAttribute('maxlength') || '',
        ctx: ctxOf(el, 3),
      }));
      const bodyText = String(document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 600);
      const coverWords = ['上传封面', '更换封面', '编辑封面', '设置封面', '选择封面', '修改封面'].filter(
        (w) => (document.body ? document.body.innerText.indexOf(w) >= 0 : false)
      );
      return { files, inputs, bodyText, coverWords, iframes: document.querySelectorAll('iframe').length };
    });
  } catch (e) {
    return { url: frame.url(), error: String(e.message || e).slice(0, 120) };
  }
  info.url = frame.url();
  info.idx = idx;
  return info;
}

(async () => {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['xiaohongshu', 'toutiao', 'zhihu', 'bilibili'];
  const db = store.load ? store.load() : null;
  for (const pid of ids) {
    const platform = getPlatform(pid);
    if (!platform) { console.log('未知平台 ' + pid); continue; }
    const acc = store.listAccounts().find((a) => a.platform === pid);
    if (!acc) { console.log(pid + ' 无账号'); continue; }
    console.log('\n================ ' + pid + ' / ' + acc.nickname + ' ================');
    let opened = null;
    try {
      opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
      const page = opened.page;
      await page.waitForTimeout(6000);
      try { await page.waitForLoadState('networkidle', { timeout: 12000 }); } catch (e) {}
      await page.waitForTimeout(2000);
      console.log('URL: ' + page.url());
      console.log('TITLE: ' + (await page.title().catch(() => '')));
      const frames = page.frames();
      console.log('FRAMES: ' + frames.length);
      const all = [];
      for (let i = 0; i < frames.length; i += 1) {
        const d = await dumpFrame(frames[i], i);
        all.push(d);
        console.log('--- frame#' + i + ' ' + String(d.url || '').slice(0, 120) + (d.error ? ' ERR=' + d.error : ''));
        if (d.error) continue;
        console.log('    iframes=' + d.iframes + ' coverWords=' + JSON.stringify(d.coverWords));
        console.log('    files=' + JSON.stringify(d.files, null, 0));
        console.log('    inputs=' + JSON.stringify(d.inputs, null, 0));
        console.log('    text=' + String(d.bodyText || '').slice(0, 400));
      }
      fs.writeFileSync(path.join(OUT, pid + '.json'), JSON.stringify(all, null, 2), 'utf8');
      fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });
      await page.screenshot({ path: path.join(OUT, 'shots', pid + '.png') }).catch(() => {});
    } catch (e) {
      console.log('ERR ' + String(e.message || e).slice(0, 200));
    } finally {
      if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
    }
  }
  process.exit(0);
})();
