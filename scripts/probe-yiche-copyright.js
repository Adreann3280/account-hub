'use strict';
/**
 * 易车：验证「版权（原创/非原创）」「添加内容声明」两组单选的 DOM 结构与点击效果。
 * 用法：node scripts/probe-yiche-copyright.js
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
      const started = await waitUploadStarted(page, path.basename(video), 20000, probe);
      if (started.ok) break;
    }
    probe.stop();
    for (let i = 0; i < 12; i += 1) {
      await page.waitForTimeout(3000);
      if (await page.evaluate(() => /内容声明/.test(document.body.innerText))) break;
    }

    const dom = await page.evaluate(() => {
      const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
      const items = Array.prototype.slice.call(document.querySelectorAll('.el-form-item, .el-radio-group, div'));
      const owner = items.filter((el) => norm(el.innerText).indexOf('版权') >= 0 && el.querySelector('input[type=radio]'));
      owner.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length);
      const best = owner[0];
      const group = best ? best.closest('.el-radio-group') : null;
      return {
        bestCls: best ? best.className : null,
        bestText: best ? norm(best.innerText).slice(0, 80) : null,
        bestHtml: best ? best.outerHTML.slice(0, 1400) : null,
        groupCls: group ? group.className : null,
        groupHtml: group ? group.outerHTML.slice(0, 900) : null,
        allGroupCls: Array.prototype.slice.call(document.querySelectorAll('.el-radio-group')).map((g) => g.className),
        formItems: Array.prototype.slice.call(document.querySelectorAll('.el-form-item')).map((el) => norm(el.innerText).slice(0, 40)).slice(0, 40),
      };
    });
    console.log('BEST CLS:', dom.bestCls);
    console.log('BEST TEXT:', dom.bestText);
    console.log('BEST HTML:\n' + dom.bestHtml);
    console.log('GROUP CLS:', dom.groupCls);
    console.log('GROUP HTML:\n' + dom.groupHtml);
    console.log('ALL GROUPS:', JSON.stringify(dom.allGroupCls));
    console.log('FORM ITEMS:', JSON.stringify(dom.formItems));

    // 点「原创」与「内容无需标注」，验证状态
    const clickByText = async (scopeSel, text) => page.evaluate(({ scopeSel, text }) => {
      const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
      const scope = scopeSel ? document.querySelector(scopeSel) : document.body;
      if (!scope) return 'no-scope';
      const labels = Array.prototype.slice.call(scope.querySelectorAll('label.el-radio, label'));
      const hit = labels.filter((l) => norm(l.innerText) === norm(text))[0];
      if (!hit) return 'no-label';
      (hit.querySelector('.el-radio__label') || hit).click();
      return 'clicked';
    }, { scopeSel, text });
    console.log('click 原创:', await clickByText('', '原创'));
    await page.waitForTimeout(600);
    console.log('click 内容无需标注:', await clickByText('.content-statement-radio-group', '内容无需标注'));
    await page.waitForTimeout(800);

    const state = await page.evaluate(() => Array.prototype.slice.call(document.querySelectorAll('input[type=radio]')).map((el) => {
      const lab = el.closest('label');
      return { t: String(lab ? lab.innerText : '').replace(/\s+/g, ' ').trim(), v: el.value, c: el.checked };
    }));
    console.log('STATE:', JSON.stringify(state, null, 1));
    await page.screenshot({ path: path.join(__dirname, '..', 'data', 'probe-yiche', 'yiche-clicked.png'), fullPage: true }).catch(() => {});
  } catch (e) {
    console.log('ERR ' + String(e.message || e).slice(0, 300));
  } finally {
    if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
