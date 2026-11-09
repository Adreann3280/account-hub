'use strict';
/**
 * B 站投稿页上传取证：塞一个真实视频，逐秒记录页面状态文本 + 完成后 dump 表单结构。
 * 只上传，**绝不点击发布、绝不填表**。
 *
 * 用法：node scripts/probe-bili-upload.js [accountId] [videoPath]
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

const OUT = path.join(__dirname, '..', 'data', 'probe-bili');
fs.mkdirSync(OUT, { recursive: true });

const accId = process.argv[2] || 'acc_44d865f93f86';
const videoPath = process.argv[3] || path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4');

const KEY = /上传|转码|封面|标题|简介|分区|标签|进度|%|失败|错误|完成|成功|重新上传|更换/;

async function snapshot(page) {
  const out = { url: page.url(), text: '', hits: [], progress: [] };
  for (const frame of page.frames()) {
    try {
      const info = await frame.evaluate(() => {
        const vis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden';
        };
        const lines = String(document.body ? document.body.innerText : '')
          .split(/\n+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
        const progress = [];
        for (const el of document.querySelectorAll('progress,[role="progressbar"],[aria-valuenow]')) {
          if (!vis(el)) continue;
          const v = Number(el.tagName === 'PROGRESS' ? el.value : el.getAttribute('aria-valuenow'));
          const m = Number(el.tagName === 'PROGRESS' ? el.max : el.getAttribute('aria-valuemax') || 100);
          if (m > 0) progress.push(Math.round((v / m) * 100));
        }
        return { lines, progress };
      });
      if (info.lines && info.lines.length) out.text += info.lines.join('\n') + '\n';
      out.progress.push(...info.progress);
    } catch (e) { /* frame detached */ }
  }
  out.hits = out.text.split('\n').filter((l) => KEY.test(l)).slice(0, 40);
  return out;
}

async function dumpForm(page) {
  return page.frames().length ? page.frames()[0].evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden';
    };
    const ctxOf = (el, d) => {
      let n = el.parentElement;
      for (let i = 0; i < (d || 4) && n; i += 1, n = n.parentElement) {
        const t = String(n.innerText || '').replace(/\s+/g, ' ').trim();
        if (t) return t.slice(0, 120);
      }
      return '';
    };
    const files = [...document.querySelectorAll('input[type=file]')].map((el, i) => ({
      i,
      accept: el.getAttribute('accept') || '',
      name: el.name || '',
      cls: String(el.className || '').slice(0, 60),
      visible: vis(el),
      ctx: ctxOf(el, 4),
    }));
    const fields = [...document.querySelectorAll('input:not([type=file]),textarea,[contenteditable="true"]')]
      .filter(vis).slice(0, 40).map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || '',
        ph: el.getAttribute('placeholder') || '',
        cls: String(el.className || '').slice(0, 60),
        editable: !!el.isContentEditable,
        maxlength: el.getAttribute('maxlength') || '',
        ctx: ctxOf(el, 3),
      }));
    const words = ['上传封面', '更换封面', '编辑封面', '添加封面', '设置封面', '上传完成', '上传成功',
      '转码', '更多设置', '立即投稿', '发布', '选择分区', '添加标签', '简介'];
    const present = words.filter((w) => String(document.body.innerText || '').indexOf(w) >= 0);
    return { files, fields, present, bodyLen: String(document.body.innerText || '').length };
  }) : null;
}

(async () => {
  const platform = getPlatform('bilibili');
  const acc = store.getAccount(accId);
  if (!acc) { console.log('账号不存在 ' + accId); process.exit(2); }
  console.log('账号 ' + accId + ' / 视频 ' + videoPath + '（' + (fs.statSync(videoPath).size / 1048576).toFixed(2) + 'MB）');

  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
    const page = opened.page;
    await page.waitForTimeout(8000);
    console.log('URL: ' + page.url());
    console.log('TITLE: ' + (await page.title().catch(() => '')));

    const files = await page.locator('input[type=file]').count();
    console.log('file inputs: ' + files);
    for (let i = 0; i < files; i += 1) {
      const info = await page.locator('input[type=file]').nth(i).evaluate((el) => ({
        accept: el.getAttribute('accept') || '',
        name: el.name || '',
        id: el.id || '',
        cls: String(el.className || '').slice(0, 60),
        rect: (() => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })(),
      }));
      console.log('  #' + i + ' ' + JSON.stringify(info));
    }
    console.log('BEFORE: ' + (await snapshot(page)).hits.join(' | ').slice(0, 400));

    // 选第一个 accept 含视频扩展名的框（B 站 #0 才是真入口）
    const cands = page.locator('input[type=file][accept*=".mp4"], input[type=file][accept*=video]');
    const n = await cands.count();
    console.log('video candidates: ' + n);
    if (!n) { console.log('没有视频输入框，结束'); return; }
    await cands.first().setInputFiles(videoPath, { timeout: 60000 }).catch((e) => console.log('setInputFiles 失败 ' + e.message));

    const t0 = Date.now();
    const logPath = path.join(OUT, 'timeline-' + Date.now() + '.log');
    const lines = [];
    let lastSig = '';
    let readyAt = 0;
    while (Date.now() - t0 < 180000) {
      await page.waitForTimeout(2000);
      const snap = await snapshot(page);
      const sig = snap.hits.join(' | ');
      if (sig !== lastSig) {
        lastSig = sig;
        const rec = '[' + Math.round((Date.now() - t0) / 1000) + 's] ' + sig;
        lines.push(rec);
        console.log(rec.slice(0, 500));
      }
      if (/上传完成|上传成功|视频已就绪|转码完成|转码成功|100%/.test(snap.text)) {
        readyAt = Date.now();
        // 完成信号出现后再观察 12 秒，看页面是否自动切到编辑表单
        await page.waitForTimeout(12000);
        const after = await snapshot(page);
        lines.push('[+12s] ' + after.hits.join(' | '));
        console.log('[+12s] ' + after.hits.join(' | ').slice(0, 500));
        break;
      }
    }
    fs.writeFileSync(logPath, lines.join('\n'), 'utf8');
    console.log('时间线已写入 ' + logPath + '（readyAt=' + (readyAt ? 'yes' : 'no') + '）');

    const form = await dumpForm(page);
    const formPath = path.join(OUT, 'form-' + Date.now() + '.json');
    fs.writeFileSync(formPath, JSON.stringify(form, null, 1), 'utf8');
    console.log('表单结构已写入 ' + formPath);
    console.log('present: ' + (form && form.present || []).join(','));

    await page.screenshot({ path: path.join(OUT, 'state-' + Date.now() + '.png'), fullPage: false }).catch(() => {});
  } catch (e) {
    console.log('ERROR ' + (e && e.stack || e));
  } finally {
    if (opened && opened.context) await opened.context.close().catch(() => {});
    process.exit(0);
  }
})();
