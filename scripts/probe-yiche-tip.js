'use strict';
/**
 * 易车：上传后「提示弹窗」是否会挡住提交按钮；点掉「我知道了」是否可行。
 * 用法：node scripts/probe-yiche-tip.js
 */
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { pickVideoCandidates, waitUploadStarted, watchUploadRequests } = require('../lib/publish');

(async () => {
  const platform = getPlatform('yiche');
  const all = store.listAccounts().filter((a) => a.platform === 'yiche');
  const acc = process.env.AH_ACC_ID ? all.find((a) => a.id === process.env.AH_ACC_ID) : all[all.length - 1];
  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
    const page = opened.page;
    await page.waitForTimeout(6000);
    const video = 'C:/Users/79869/Downloads/broll_01_kid_alone_classroom.mp4';
    const probe = watchUploadRequests(page);
    for (const cand of await pickVideoCandidates(page, platform.publish.selectors.video)) {
      await cand.locator.setInputFiles(video, { timeout: 60000 }).catch(() => {});
      if ((await waitUploadStarted(page, path.basename(video), 20000, probe)).ok) break;
    }
    probe.stop();
    for (let i = 0; i < 12; i += 1) {
      await page.waitForTimeout(3000);
      if (await page.evaluate(() => /版权/.test(document.body.innerText))) break;
    }

    const hitTest = () => page.evaluate(() => {
      const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
      const btn = Array.prototype.slice.call(document.querySelectorAll('button'))
        .filter((b) => /提交|发布/.test(norm(b.innerText)))[0];
      if (!btn) return { btn: null };
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      const top = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
      const tip = Array.prototype.slice.call(document.querySelectorAll('button, .el-button, span, div'))
        .filter((el) => el.childElementCount === 0 && norm(el.innerText) === '我知道了')[0];
      return {
        btn: norm(btn.innerText),
        topTag: top ? top.tagName : null,
        topCls: top ? String(top.className).slice(0, 80) : null,
        topText: top ? norm(top.innerText).slice(0, 40) : null,
        blocked: !!(top && btn !== top && !btn.contains(top) && !top.contains(btn)),
        hasTip: !!tip,
        tipCls: tip ? String(tip.className).slice(0, 60) : null,
        tipParentCls: tip && tip.parentElement ? String(tip.parentElement.className).slice(0, 60) : null,
        masks: Array.prototype.slice.call(document.querySelectorAll('.el-dialog__wrapper, .v-modal, [class*=mask], [class*=modal]'))
          .filter((el) => { const rr = el.getBoundingClientRect(); return rr.width > 100 && rr.height > 100; })
          .map((el) => String(el.className).slice(0, 80)).slice(0, 6),
      };
    });

    console.log('BEFORE:', JSON.stringify(await hitTest(), null, 1));
    await page.evaluate(() => {
      const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
      const tip = Array.prototype.slice.call(document.querySelectorAll('button, .el-button, span, div'))
        .filter((el) => el.childElementCount === 0 && norm(el.innerText) === '我知道了')[0];
      if (tip) tip.click();
    });
    await page.waitForTimeout(1500);
    console.log('AFTER :', JSON.stringify(await hitTest(), null, 1));
    await page.screenshot({ path: path.join(__dirname, '..', 'data', 'probe-yiche', 'yiche-tip.png'), fullPage: true }).catch(() => {});
  } catch (e) {
    console.log('ERR ' + String((e && e.message) || e).slice(0, 300));
  } finally {
    if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
