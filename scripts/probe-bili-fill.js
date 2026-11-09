'use strict';
/**
 * B 站投稿页全链路取证（不上传发布）：上传视频 → 等完成 → 填标题/简介 → 传封面 → 截图。
 * 只验证"填得进去/封面生效"，**绝不点立即投稿**。
 *
 * 用法：node scripts/probe-bili-fill.js [accountId] [videoPath]
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const coverUpload = require('../lib/cover-upload');
const { getPlatform } = require('../lib/platforms');
const { waitForUploadComplete } = require('../lib/video-upload');

const OUT = path.join(__dirname, '..', 'data', 'probe-bili');
fs.mkdirSync(OUT, { recursive: true });

const accId = process.argv[2] || 'acc_44d865f93f86';
const videoPath = process.argv[3] || path.join(__dirname, '..', 'data', 'samples', 'test-vertical.mp4');
const coverPath = path.join(__dirname, '..', 'data', 'samples', 'cover-16x9.png');
const stamp = Date.now();

async function dumpCoverArea(page) {
  return page.frames()[0].evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden';
    };
    const hits = [];
    for (const el of document.querySelectorAll('div,span,button,p,label,img,a')) {
      const t = String(el.innerText || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 20) continue;
      if (!/封面/.test(t)) continue;
      if (!vis(el)) continue;
      const cls = String(el.className || '').slice(0, 70);
      hits.push({ tag: el.tagName.toLowerCase(), text: t, cls, kids: el.children.length });
    }
    const imgs = [...document.querySelectorAll('input[type=file]')].map((el) => ({
      accept: el.getAttribute('accept') || '',
      visible: vis(el),
      cls: String(el.className || '').slice(0, 50),
    }));
    return { hits: hits.slice(0, 25), files: imgs };
  });
}

(async () => {
  const platform = getPlatform('bilibili');
  const acc = store.getAccount(accId);
  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
    const page = opened.page;
    await page.waitForTimeout(8000);
    console.log('URL: ' + page.url());

    const input = page.locator('input[type=file][accept*=".mp4"]').first();
    await input.setInputFiles(videoPath, { timeout: 60000 });
    console.log('已提交视频，等待上传完成…');
    const done = await waitForUploadComplete(page, { timeoutMs: 180000 });
    console.log('上传判定: ' + done.state + ' · ' + done.detail + '（' + Math.round((done.ms || 0) / 1000) + 's）');

    // 标题
    const title = '探针标题测试 B站填写';
    const t = page.locator('input[placeholder*="稿件标题"]').first();
    await t.click({ timeout: 10000 }).catch(() => {});
    await t.fill(title).catch((e) => console.log('标题 fill 失败 ' + e.message));
    console.log('标题写入后 value = ' + JSON.stringify(await t.inputValue().catch(() => '?')));

    // 简介（Quill 编辑器）
    const desc = '探针简介：验证 B 站简介能否写入。\n第二行测试。';
    const ed = page.locator('div.ql-editor[contenteditable="true"]').first();
    const edCount = await ed.count();
    console.log('ql-editor 数量 ' + edCount);
    if (edCount) {
      await ed.click().catch(() => {});
      await page.keyboard.type(desc, { delay: 12 }).catch((e) => console.log('简介键入失败 ' + e.message));
      console.log('简介 innerText = ' + JSON.stringify((await ed.innerText().catch(() => '?')).slice(0, 80)));
    }

    // 封面
    console.log('封面区结构: ' + JSON.stringify(await dumpCoverArea(page)).slice(0, 900));
    const cover = await coverUpload.uploadCover(page, platform, coverPath, { name: 'cover-16x9.png', timeout: 90000 });
    console.log('封面结果: ' + JSON.stringify(cover));
    await page.waitForTimeout(1500);
    console.log('封面区结构(后): ' + JSON.stringify(await dumpCoverArea(page)).slice(0, 900));

    // 分区/标签现状
    const words = await page.frames()[0].evaluate(() => {
      const txt = String(document.body.innerText || '');
      const pick = ['分区', '标签', '创作声明', '立即投稿', '更多设置', '上传完成'];
      return pick.map((w) => w + '=' + (txt.indexOf(w) >= 0));
    });
    console.log('页面关键词: ' + words.join(' '));

    await page.screenshot({ path: path.join(OUT, 'fill-' + stamp + '.png') }).catch(() => {});
    const full = await page.frames()[0].evaluate(() => String(document.body.innerText || ''));
    fs.writeFileSync(path.join(OUT, 'fill-' + stamp + '.txt'), full, 'utf8');
    console.log('截图/文本已保存 fill-' + stamp);
  } catch (e) {
    console.log('ERROR ' + (e && e.stack || e));
  } finally {
    if (opened && opened.context) await opened.context.close().catch(() => {});
    process.exit(0);
  }
})();
