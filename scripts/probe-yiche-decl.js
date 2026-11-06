'use strict';
/**
 * 易车：探查发布页的「是否原创」「内容声明」控件结构。
 * 视频页的表单要等视频传上去才渲染，所以先按引擎同款通道上传一个真实小视频，再 dump。
 * 用法：node scripts/probe-yiche-decl.js [video|image|article]
 * 环境变量：AH_ACC_ID 指定账号，AH_PROBE_VIDEO 指定视频，AH_NO_UPLOAD=1 跳过上传
 */
const path = require('path');
const fs = require('fs');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { pickVideoCandidates, waitUploadStarted, watchUploadRequests } = require('../lib/publish');

const kind = process.argv[2] || 'video';
const OUT = path.join(__dirname, '..', 'data', 'probe-yiche');
fs.mkdirSync(OUT, { recursive: true });

const DUMP = () => {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const words = ['原创', '声明', '转载', 'AI', '虚构', '来源', '首发', '类型'];
  const seen = new Set();
  const hits = [];
  for (const el of document.querySelectorAll('*')) {
    if (el.childElementCount > 0) continue;
    const t = norm(el.textContent);
    if (!t || t.length > 24) continue;
    if (!words.some((w) => t.indexOf(w) >= 0)) continue;
    const key = el.tagName + '|' + el.className + '|' + t;
    if (seen.has(key)) continue;
    seen.add(key);
    const r = el.getBoundingClientRect();
    hits.push({
      tag: el.tagName, cls: String(el.className).slice(0, 90), text: t,
      visible: r.width > 0 && r.height > 0,
      // 往上三层看父级，方便判断分组结构
      parents: (() => {
        const out = []; let p = el.parentElement; let i = 0;
        while (p && i < 3) { out.push(p.tagName + '.' + String(p.className).slice(0, 50)); p = p.parentElement; i += 1; }
        return out;
      })(),
    });
    if (hits.length > 60) break;
  }
  const radios = Array.prototype.slice.call(document.querySelectorAll('input[type=radio]')).map((el) => {
    const lab = el.closest('label') || el.parentElement;
    const r = el.getBoundingClientRect();
    return {
      name: el.name, value: el.value, checked: el.checked,
      cls: String(el.className).slice(0, 60),
      labelText: norm(lab ? lab.innerText : '').slice(0, 30),
      labelCls: String(lab ? lab.className : '').slice(0, 60),
      visible: r.width > 0 && r.height > 0,
      parentHtml: (el.parentElement ? el.parentElement.outerHTML : '').slice(0, 300),
    };
  });
  const selects = Array.prototype.slice.call(document.querySelectorAll('select, [class*=select], [class*=Select], [class*=dropdown], [class*=Dropdown], [role=combobox]')).map((el) => {
    const r = el.getBoundingClientRect();
    return { tag: el.tagName, cls: String(el.className).slice(0, 90), text: norm(el.innerText).slice(0, 60), visible: r.width > 0 && r.height > 0 };
  }).filter((x) => x.visible).slice(0, 30);
  return { hits, radios, selects };
};

(async () => {
  const platform = getPlatform('yiche');
  const all = store.listAccounts().filter((a) => a.platform === 'yiche');
  const acc = process.env.AH_ACC_ID ? all.find((a) => a.id === process.env.AH_ACC_ID) : all[all.length - 1];
  const url = kind === 'video' ? platform.publish.url
    : kind === 'image' ? platform.publish.imageText.url
      : platform.publish.article.url;
  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url });
    const page = opened.page;
    await page.waitForTimeout(6000);
    console.log('URL:', page.url());

    if (kind === 'video' && process.env.AH_NO_UPLOAD !== '1') {
      const video = process.env.AH_PROBE_VIDEO || 'C:/Users/79869/Downloads/broll_01_kid_alone_classroom.mp4';
      const probe = watchUploadRequests(page);
      const cands = await pickVideoCandidates(page, platform.publish.selectors.video);
      console.log('video candidates:', cands.length);
      for (const cand of cands) {
        await cand.locator.setInputFiles(video, { timeout: 60000 }).catch((e) => console.log('setInputFiles err', e.message.slice(0, 100)));
        const started = await waitUploadStarted(page, path.basename(video), 20000, probe);
        console.log('upload started:', started.ok, started.evidence);
        if (started.ok) break;
      }
      probe.stop();
      // 等平台解析完视频、把表单挂出来
      for (let i = 0; i < 12; i += 1) {
        await page.waitForTimeout(5000);
        const has = await page.evaluate(() => /原创|声明/.test(document.body.innerText));
        console.log('  t+' + ((i + 1) * 5) + 's form?', has);
        if (has) break;
      }
    }

    console.log('--- BODY TEXT ---\n' + (await page.evaluate(() => document.body.innerText.replace(/\n{2,}/g, '\n').slice(0, 3000))));
    const dump = await page.evaluate(DUMP);
    console.log('--- KEYWORD HITS ---\n' + JSON.stringify(dump.hits, null, 1));
    console.log('--- RADIOS ---\n' + JSON.stringify(dump.radios, null, 1));
    console.log('--- SELECTS ---\n' + JSON.stringify(dump.selects, null, 1));

    const shot = path.join(OUT, 'yiche-' + kind + '.png');
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    console.log('shot:', shot);
  } catch (e) {
    console.log('ERR ' + String(e.message || e).slice(0, 400));
  } finally {
    if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
