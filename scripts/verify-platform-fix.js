'use strict';
/**
 * 线上回归：对 4 个平台真实走一遍"传视频 → 等表单 → 传封面"，只填不发。
 *
 * 用法：node scripts/verify-platform-fix.js [platformId ...]
 * 说明：不上传成功就不填表、不点发布；结束时关闭浏览器。
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const coverUpload = require('../lib/cover-upload');
const { pickVideoCandidates, waitUploadStarted } = require('../lib/publish');

const VIDEO = path.join(__dirname, '..', 'data', 'uploads', '1793683137207-ef15bf0c.mp4'); // 720x1280
const COVER = path.join(__dirname, '..', 'data', 'uploads', '1793286574149-408c5c20.png'); // 1080x1440
const OUT = path.join(__dirname, '..', 'data', 'verify');
fs.mkdirSync(OUT, { recursive: true });

async function waitEditor(page, platform, timeoutMs) {
  const sel = platform.publish.selectors || {};
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const t = await page.locator(sel.title && sel.title[0] ? sel.title[0] : 'input').count().catch(() => 0);
    const d = await page.locator('div[contenteditable="true"], textarea').count().catch(() => 0);
    if (t > 0 || d > 0) return { ready: true, ms: Date.now() - t0 };
    await page.waitForTimeout(1500);
  }
  return { ready: false, ms: Date.now() - t0 };
}

/** 用平台选择器逐个试标题框，报告命中情况 */
async function checkTitle(page, platform) {
  const list = platform.publish.selectors.title || [];
  const rows = [];
  for (const sel of list) {
    let n = 0;
    let visible = 0;
    try {
      const loc = page.locator(sel);
      n = await loc.count();
      for (let i = 0; i < n; i += 1) if (await loc.nth(i).isVisible().catch(() => false)) visible += 1;
    } catch (e) { n = -1; }
    rows.push({ sel, count: n, visible });
  }
  const hit = rows.find((r) => r.visible > 0) || null;
  return { rows, hit };
}

(async () => {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['xiaohongshu', 'toutiao', 'zhihu', 'bilibili'];
  const summary = [];
  for (const pid of ids) {
    const platform = getPlatform(pid);
    const acc = store.listAccounts().find((a) => a.platform === pid);
    console.log('\n================ ' + pid + ' (' + acc.id + ') ================');
    const record = { platform: pid, video: '', cover: '', title: '' };
    let opened = null;
    try {
      opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
      const page = opened.page;
      await page.waitForTimeout(5000);

      /* 1) 视频 */
      const cands = await pickVideoCandidates(page, platform.publish.selectors.video);
      console.log('视频候选 ' + cands.length + ' 个：' + cands.map((c) => c.selector + '#' + c.score).join(' , '));
      let uploaded = false;
      for (const c of cands) {
        const info = c.info || {};
        process.stdout.write('  试 ' + c.selector + '（' + (info.ctx || '').slice(0, 30) + '）... ');
        try {
          await c.locator.setInputFiles(VIDEO, { timeout: 60000 });
        } catch (e) { console.log('提交失败 ' + String(e.message).slice(0, 50)); continue; }
        const started = await waitUploadStarted(page, path.basename(VIDEO), 15000);
        console.log(started.ok ? '开始上传（' + started.evidence + '）' : '平台无反应');
        if (started.ok) { uploaded = true; await coverUpload.markVideoInput(c.locator); break; }
      }
      record.video = uploaded ? 'OK' : 'FAIL';
      if (!uploaded) {
        console.log('  !! 视频未能上传，跳过后续');
        summary.push(record);
        continue;
      }

      /* 2) 等表单 + 标题选择器 */
      const ed = await waitEditor(page, platform, 60000);
      console.log('编辑区：' + (ed.ready ? '已就绪（' + Math.round(ed.ms / 1000) + 's）' : '60s 未出现'));
      const tt = await checkTitle(page, platform);
      console.log('标题选择器命中：' + tt.rows.map((r) => r.sel + ' → ' + r.visible + '/' + r.count).join(' ; '));
      record.title = tt.hit ? 'OK ' + tt.hit.sel : 'FAIL';
      if (tt.hit) {
        const loc = page.locator(tt.hit.sel).first();
        await loc.fill('星车场 · 自动化回归标题').catch(() => {});
        const v = await loc.inputValue().catch(() => '');
        console.log('  实际写入：' + (v ? '「' + v + '」' : '（空）'));
        record.title += v ? ' 写入OK' : ' 写入FAIL';
      }

      /* 3) 封面（与 publish.js 同序：先等封面区就绪，再传） */
      const ready = await coverUpload.waitForReady(page, 45000, platform);
      console.log('封面区：' + (ready.ready ? '就绪' : '未就绪') + ' · ' + ready.detail);
      const cov = await coverUpload.uploadCover(page, platform, COVER, { timeout: 90000 });
      console.log('封面：' + (cov.ok ? 'OK' : 'FAIL') + ' · ' + cov.detail);
      record.cover = (cov.ok ? 'OK' : 'FAIL') + (cov.verified ? ' 已验证' : ' 未验证') + ' · ' + cov.detail.slice(0, 120);

      await page.screenshot({ path: path.join(OUT, pid + '.png') }).catch(() => {});
    } catch (e) {
      console.log('ERR ' + String(e.message || e).slice(0, 160));
      record.video = record.video || 'ERR';
    } finally {
      if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
      summary.push(record);
    }
  }
  console.log('\n========== 汇总 ==========');
  for (const r of summary) {
    console.log(r.platform.padEnd(12) + ' video=' + r.video + ' | title=' + r.title + ' | cover=' + r.cover);
  }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  process.exit(0);
})();
