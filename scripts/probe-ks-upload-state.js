'use strict';
/**
 * 只读诊断（不上传发布、不点发布）：打开快手发布页，塞真实小视频，
 * 逐秒记录「上传完成信号」与封面/描述区结构，用于定位
 * 「视频传上去了但引擎一直停在等待视频上传完成」以及封面/文案填不进去的问题。
 *
 * 用法：node scripts/probe-ks-upload-state.js [视频路径]
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { enterPublishPage } = require('../lib/publish-entry');
const { classifyUpload, readUploadSnapshot } = require('../lib/video-upload');

const OUT = path.join(__dirname, '..', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function snapshotInPage() {
  const vis = el => el && el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const videos = [...document.querySelectorAll('video')].map(v => ({
    src: String(v.currentSrc || v.src || '').slice(0, 120),
    readyState: v.readyState,
    visible: vis(v),
    paused: v.paused,
  }));
  const progresses = [...document.querySelectorAll('progress,[role="progressbar"],[aria-valuenow]')]
    .filter(vis)
    .map(el => ({
      tag: el.tagName,
      now: el.getAttribute('aria-valuenow'),
      max: el.getAttribute('aria-valuemax'),
      cls: String(el.className || '').slice(0, 60),
    }));
  const btns = [...document.querySelectorAll('button,[role="button"],div')]
    .filter(el => vis(el) && /发布|发表/.test(String(el.innerText || '').trim()) && String(el.innerText || '').trim().length <= 8)
    .slice(0, 8)
    .map(el => ({
      tag: el.tagName,
      text: String(el.innerText || '').trim(),
      cls: String(el.className || '').slice(0, 90),
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' || /disabled/.test(String(el.className || '')),
      opacity: getComputedStyle(el).opacity,
      pointerEvents: getComputedStyle(el).pointerEvents,
    }));
  const fileInputs = [...document.querySelectorAll('input[type=file]')].map(el => ({
    accept: el.getAttribute('accept') || '',
    name: el.name || '',
    cls: String(el.className || '').slice(0, 60),
    hidden: !vis(el),
    marked: el.hasAttribute('data-ah-video'),
  }));
  const editables = [...document.querySelectorAll('[contenteditable="true"],textarea')]
    .filter(vis)
    .slice(0, 8)
    .map(el => ({
      tag: el.tagName,
      cls: String(el.className || '').slice(0, 90),
      ph: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '',
      text: String(el.innerText || el.value || '').slice(0, 60),
    }));
  const coverish = [...document.querySelectorAll('[class*="cover" i],[class*="thumb" i],[class*="poster" i]')]
    .filter(vis)
    .slice(0, 10)
    .map(el => ({ tag: el.tagName, cls: String(el.className || '').slice(0, 90), text: String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60) }));
  const statusLines = (document.body ? document.body.innerText : '')
    .split(/[\r\n]+/).map(s => s.trim())
    .filter(s => s && /上传|转码|处理|解析|成功|完成|失败|封面|重新/.test(s))
    .slice(0, 40);
  return { url: location.href, title: document.title, videos, progresses, btns, fileInputs, editables, coverish, statusLines };
}

(async () => {
  const pid = 'kuaishou';
  const videoPath = process.argv[2] || path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4');
  const platform = getPlatform(pid);
  const acc = store.listAccounts().find(a => a.platform === pid);
  if (!platform || !acc) { console.log('无平台或账号'); process.exit(1); }
  console.log('账号：' + acc.id + ' · 视频：' + path.basename(videoPath) + '（' + (fs.statSync(videoPath).size / 1048576).toFixed(1) + 'MB）');

  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.homeUrl });
    const page = opened.page;
    await sleep(3000);
    const route = await enterPublishPage(page, platform, platform.publish.url);
    console.log('进入发布页：' + JSON.stringify(route) + ' → ' + page.url());
    await sleep(3000);

    const before = await page.evaluate(snapshotInPage);
    console.log('BEFORE file inputs: ' + JSON.stringify(before.fileInputs));
    await page.waitForSelector('input[type=file]', { timeout: 20000 }).catch(() => {});

    const cands = await page.$$('input[type=file]');
    let target = null;
    for (const c of cands) {
      const info = await c.evaluate(el => ({ accept: el.getAttribute('accept') || '', cls: String(el.className || '') }));
      if (/video|mp4/i.test(info.accept) || /upload/i.test(info.cls)) target = c;
    }
    if (!target) target = cands[0];
    if (!target) {
      console.log('没有 file 框 · URL=' + page.url() + ' · title=' + await page.title().catch(() => ''));
      console.log('BODY=' + (await page.evaluate(() => document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 400) : '')));
      await page.screenshot({ path: path.join(OUT, 'probe-ks-nofile.png') }).catch(() => {});
      process.exit(1);
    }
    await target.setInputFiles(videoPath, { timeout: 60000 });
    console.log('--- setInputFiles 完成，开始采样 ---');

    for (let i = 1; i <= 40; i += 1) {
      await sleep(2000);
      const snap = await page.evaluate(snapshotInPage);
      // 直接用生产的 readUploadSnapshot：previewVideo 线索就是它算出来的
      const readables = (await Promise.all(page.frames().map(f => f.evaluate(readUploadSnapshot).catch(() => null))))
        .filter(s => s && typeof s.text === 'string');
      const cls = classifyUpload({
        text: readables.map(s => s.text).join('\n'),
        progress: readables.flatMap(s => s.progress || []),
        uploadedVideo: readables.some(s => s.uploadedVideo === true),
        previewVideo: readables.some(s => s.previewVideo === true),
      }, { allowPreview: process.env.KS_PREVIEW_READY === '1' });
      if (i % 5 === 1) console.log('  raw snapshot=' + JSON.stringify(readables.map(s => ({ pv: s.previewVideo, uv: s.uploadedVideo, text: s.text.replace(/\n/g, ' | ').slice(0, 120) }))));
      console.log('t=' + (i * 2) + 's classify=' + JSON.stringify(cls));
      if (i === 3) {
        const diag = await page.evaluate(() => {
          const excluded = 'input,textarea,[contenteditable]:not([contenteditable="false"]),.ql-editor,.ProseMirror,.w-e-text,.w-e-text-container,script,style,[hidden],[aria-hidden="true"]';
          const vis = el => el && !el.closest(excluded) && el.getClientRects().length &&
            getComputedStyle(el).visibility === 'visible' &&
            (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
          const v = document.querySelector('video');
          const controls = 'button,a,label,p,i,em,strong,span,div,[role="button"],[class*="replace" i],[class*="reupload" i],[class*="upload" i]';
          const REPLACE = /^(?:重新上传|更换视频|替换视频|重传|重新选择(?:视频)?)$/;
          const matched = [];
          for (const el of document.querySelectorAll(controls)) {
            if (el.children.length > 1) continue;
            if (!REPLACE.test(String(el.innerText || '').trim())) continue;
            matched.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 40), children: el.children.length, vis: vis(el), text: String(el.innerText || '').trim() });
          }
          return {
            video: v ? {
              src: String(v.currentSrc || v.src).slice(0, 40), readyState: v.readyState,
              rects: v.getClientRects().length, vis: vis(v),
              closestExcluded: !!v.closest(excluded),
              opacity: getComputedStyle(v).opacity,
              parentCls: String((v.parentElement && v.parentElement.className) || '').slice(0, 60),
            } : null,
            matched: matched.slice(0, 8),
            matchedCount: matched.length,
          };
        });
        console.log('DIAG ' + JSON.stringify(diag));
      }
      if (i <= 3 || i % 5 === 0) {
        console.log('  videos=' + JSON.stringify(snap.videos));
        console.log('  progress=' + JSON.stringify(snap.progresses));
        console.log('  editables=' + JSON.stringify(snap.editables));
        console.log('  coverish=' + JSON.stringify(snap.coverish.map(c => c.tag + '.' + c.cls.split(' ')[0] + ':' + c.text)));
        console.log('  status=' + JSON.stringify(snap.statusLines));
        await page.screenshot({ path: path.join(OUT, 'probe-ks-t' + (i * 2) + '.png') }).catch(() => {});
      }
      if (cls.state === 'ready') {
        const final = await page.evaluate(snapshotInPage);
        console.log('READY @' + (i * 2) + 's');
        console.log('  videos=' + JSON.stringify(final.videos));
        console.log('  btns=' + JSON.stringify(final.btns));
        console.log('  editables=' + JSON.stringify(final.editables));
        console.log('  coverish=' + JSON.stringify(final.coverish));
        console.log('  status=' + JSON.stringify(final.statusLines));
        await page.screenshot({ path: path.join(OUT, 'probe-ks-ready.png') }).catch(() => {});
        break;
      }
    }
    await page.screenshot({ path: path.join(OUT, 'probe-ks-final.png') }).catch(() => {});
  } catch (e) {
    console.log('ERR ' + String(e && e.message || e).slice(0, 400));
  } finally {
    if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
