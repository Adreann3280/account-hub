'use strict';
/**
 * 封面弹窗 / 视频框选择的回归测试（本地伪造页面，不碰账号、不联网）
 *
 * 覆盖 2026-11-04 线上定位到的四类失败：
 *   1) B 站：landing 有 3 个 file 框（隐藏真入口 / 可见装饰框 / .txt 字幕框），
 *      旧逻辑"优先可见"选中装饰框，提交后平台毫无反应 → 视频没传上去却报成功。
 *   2) 头条号：点「上传封面」后的弹窗默认停在「封面截取」，必须先切「本地上传」才有图片框。
 *   3) 知乎：点「选择视频封面」同理，默认停在「选择封面」，要切「本地上传」+「确认选择」。
 *   4) 小红书：封面入口「编辑封面」hover 之后才渲染（hover 前 0×0），点区块标题「设置封面」无效。
 *
 * 跑法：node scripts/test-cover-dialog.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { uploadCover, markVideoInput, waitForReady } = require('../lib/cover-upload');
const { pickVideoCandidates } = require('../lib/publish');
const { getPlatform } = require('../lib/platforms');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-coverdlg-'));
const COVER = path.join(TMP, 'cover-3x4.png');
fs.writeFileSync(COVER, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'));
const VIDEO = path.join(TMP, 'v.mp4');
fs.writeFileSync(VIDEO, Buffer.alloc(1024));

function fixture(name, html) {
  const p = path.join(TMP, name + '.html');
  fs.writeFileSync(p, '<!doctype html><meta charset="utf-8"><style>'
    + '.cover-edit-stack{display:none}.cover:hover .cover-edit-stack{display:block}'
    + '</style><body>' + html + '</body>', 'utf8');
  return 'file:///' + p.replace(/\\/g, '/');
}

/* ---------- 伪造页面 ---------- */

// B 站式：3 个 file 框。#v 隐藏但才是真入口，#decoy 可见但点了没反应，#srt 是字幕
const PAGE_BILI = fixture('bili', [
  '<div class="upload-area"><p>点击上传或将视频拖拽到此区域 上传视频</p>',
  '  <input type="file" id="v" accept=".mp4,.flv,.avi,.mov,.webm" style="display:none"></div>',
  '<div class="tabs">视频投稿 短剧投稿 专栏投稿</div>',
  '<input type="file" name="buploader" id="decoy" multiple accept=".mp4,.flv,.avi,.mov">',
  '<input type="file" name="buploader" id="srt" accept=".txt">',
].join(''));

// 头条式：点「上传封面」→ 弹窗默认「封面截取」，切「本地上传」才有图片框 → 「下一步」→「确定」
const PAGE_TOUTIAO = fixture('toutiao', [
  '<div class="upload-area"><p>点击上传或将文件拖入此区域</p>',
  '  <input type="file" id="v" accept=".mp4,.flv,.mov" style="display:none"></div>',
  '<div class="cover-box"><span>封面</span><div class="trigger-tip" id="openCover">上传封面</div></div>',
  '<div class="Dialog-container" id="cv" style="display:none;width:820px;height:520px">',
  '  <div class="tabs"><span class="tab selected" id="tabCut">封面截取</span><span class="tab" id="tabLocal">本地上传</span></div>',
  '  <div id="pane"><p>解析中</p></div>',
  '  <div class="next" id="next" style="display:none;width:80px;height:36px">下一步</div>',
  '</div>',
  '<script>',
  'var step=0;',
  'document.getElementById("openCover").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("tabLocal").onclick=function(){',
  '  var i=document.createElement("input");i.type="file";i.id="c";i.accept="image/jpg,image/jpeg,image/png";',
  '  i.onchange=function(){document.getElementById("next").style.display="block";};',
  '  var pane=document.getElementById("pane");pane.innerHTML="点击上传或将文件拖入此区域";pane.appendChild(i);};',
  'document.getElementById("next").onclick=function(){',
  '  var d=document.createElement("div");d.className="modal";d.id="crop";',
  '  d.style.cssText="width:600px;height:400px;position:fixed;left:100px;top:60px";',
  '  d.innerHTML=\'<p>裁剪封面</p><span id="ok" style="width:60px;height:28px">确定</span>\';',
  '  document.body.appendChild(d);',
  '  document.getElementById("ok").onclick=function(){d.style.display="none";document.getElementById("cv").style.display="none";document.title="TT_OK";};};',
  '</script>',
].join(''));

// 知乎式：「选择视频封面」→ 弹窗「选择封面/本地上传」→ 传图 → 「确认选择」
const PAGE_ZHIHU = fixture('zhihu', [
  '<div class="upload-area"><p>拖放要上传的视频文件</p>',
  '  <input type="file" id="v" accept=".mp4,.mov,.flv" class="VideoUploadButton-fileInput" style="display:none"></div>',
  '<div class="cover-item"><span>封面</span><div class="VideoUploadForm-imageEditButton" id="pick">选择视频封面</div></div>',
  '<div class="VideoCoverEditor-Modal css-x" id="cv" style="display:none;width:820px;height:580px">',
  '  <div class="tabbar"><span id="tabPick" style="width:60px;height:24px">选择封面</span>',
  '    <span id="tabLocal" style="width:70px;height:24px">本地上传</span></div>',
  '  <div id="pane"><p>00:00 / 00:51</p></div>',
  '  <div class="btns"><span id="okc" class="Button Button--primary" style="width:80px;height:32px">确认选择</span></div>',
  '</div>',
  '<script>',
  'document.getElementById("pick").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("tabLocal").onclick=function(){',
  '  var i=document.createElement("input");i.type="file";i.id="c";i.accept="image/webp,image/jpg,image/png";',
  '  var pane=document.getElementById("pane");pane.innerHTML="选择本地图片";pane.appendChild(i);};',
  'document.getElementById("okc").onclick=function(){document.getElementById("cv").style.display="none";document.title="ZH_OK";};',
  '</script>',
].join(''));

// 小红书式：hover 缩略图才浮出「编辑封面」，点开是「设置封面」弹窗，图片框直接在里面
const PAGE_XHS = fixture('xhs', [
  '<div class="upload-area"><p>拖拽视频到此或点击上传 上传视频</p>',
  '  <input type="file" id="v" class="upload-input" accept=".mp4,.mov,.flv" style="display:none"></div>',
  '<div class="publish-page-content-cover">',
  '  <div class="cover-plugin-preview">',
  '    <div class="cover-plugin-title"><span>设置封面</span></div>',
  '    <div class="cover cover--column">',
  '      <div class="default column" style="width:150px;height:200px;background-image:url(data:image/png;base64,iVBORw0KGgo=)">',
  '        <div class="cover-edit-stack"><div class="cover-edit-entry" id="entry">',
  '          <span class="cover-edit-entry-text">编辑封面</span></div></div>',
  '      </div>',
  '    </div>',
  '  </div>',
  '</div>',
  '<div class="d-modal d-modal-no-footer cover-modal" id="cv" style="display:none;width:900px;height:560px">',
  '  <p>设置封面</p>',
  '  <input type="file" id="c" class="upload-input" accept="image/png, image/jpeg, image/*">',
  '  <span id="done" style="width:60px;height:28px">完成</span>',
  '</div>',
  '<script>',
  'document.getElementById("entry").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("done").onclick=function(){document.getElementById("cv").style.display="none";document.title="XHS_OK";};',
  '</script>',
].join(''));

// 快手式（2026-11-05 实测）：封面没有文字入口，必须点缩略图 →「封面截取」弹窗 →
// 「上传封面」页签 → 出现图片框 → 传图 →「确认」。
// 关键坑：描述区下方还有一个 image/* 框，它不是封面；旧逻辑把封面塞进那个框，页面毫无变化。
const PAGE_KUAISHOU = fixture('kuaishou', [
  '<div class="upload-area"><p>点击上传视频</p>',
  '  <input type="file" id="v" accept="video/*,.mp4,.mov" style="display:none"></div>',
  '<div class="desc-area"><textarea placeholder="作品描述"></textarea>',
  '  <input type="file" id="noise" accept="image/png,image/jpeg"></div>',
  '<div class="cover-editor">',
  '  <div class="cover-editor-label"><span>封面设置</span></div>',
  '  <div class="default-cover" id="thumb" style="width:174px;height:132px;background-image:url(data:image/png;base64,iVBORw0KGgo=)"></div>',
  '</div>',
  '<div class="ant-modal" id="cv" style="display:none;width:820px;height:560px;position:fixed;left:80px;top:40px">',
  '  <p>封面截取</p>',
  '  <div class="tabs"><span id="tabUpload" style="display:inline-block;width:70px;height:24px">上传封面</span></div>',
  '  <div id="pane"><p>拖拽图片到此或点击上传</p></div>',
  '  <span id="okc" style="display:inline-block;width:60px;height:28px">确认</span>',
  '</div>',
  '<script>',
  'document.getElementById("thumb").onclick=function(){document.getElementById("cv").style.display="block";};',
  'document.getElementById("tabUpload").onclick=function(){',
  '  var i=document.createElement("input");i.type="file";i.id="kc";i.accept="image/png,image/jpeg";',
  '  document.getElementById("pane").appendChild(i);};',
  'document.getElementById("okc").onclick=function(){document.getElementById("cv").style.display="none";document.title="KS_OK";};',
  '</script>',
].join(''));

async function withPage(browser, url, fn) {
  const page = await browser.newPage();
  await page.goto(url);
  await page.locator('#v').setInputFiles(VIDEO);
  await markVideoInput(page.locator('#v'));
  try { return await fn(page); } finally { await page.close(); }
}

(async () => {
  if (!EXEC) { console.error('未找到 Chromium/Edge，无法跑浏览器用例'); process.exitCode = 1; return; }
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  try {
    // ------------------------------------------------------------------ [1]
    section('[1] B 站式 3 个 file 框：必须选中隐藏的真入口，排除可见装饰框与 .txt');
    await withPage(browser, PAGE_BILI, async (page) => {
      const platform = getPlatform('bilibili');
      const cands = await pickVideoCandidates(page, platform.publish.selectors.video);
      ok(cands.length >= 1, '有候选（' + cands.length + ' 个）');
      const idOk = await cands[0].locator.evaluate((el) => el.id);
      ok(idOk === 'v', '首选是隐藏真入口 #v（实际 #' + idOk + '）');
      const ids = [];
      for (const c of cands) ids.push(await c.locator.evaluate((el) => el.id));
      ok(ids.indexOf('srt') < 0, '.txt 字幕框不在候选里（' + ids.join(',') + '）');
    });

    // ------------------------------------------------------------------ [2]
    section('[2] 头条式：点「上传封面」→ 切「本地上传」→ 传图 → 下一步 → 确定');
    await withPage(browser, PAGE_TOUTIAO, async (page) => {
      const r = await uploadCover(page, getPlatform('toutiao'), COVER, { timeout: 25000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(/本地上传/.test(r.method), '记录里写明切了「本地上传」：' + r.method);
      const files = await page.evaluate(() => {
        const el = document.getElementById('c');
        return el && el.files[0] ? el.files[0].name : '';
      });
      ok(/cover-3x4/.test(files), '图片框收到了封面（' + files + '）');
      const t = await page.title();
      ok(t === 'TT_OK', '「下一步」「确定」都点到了（title=' + t + '）');
      const vFiles = await page.evaluate(() => document.getElementById('v').files[0].name);
      ok(vFiles === 'v.mp4', '视频框没被污染（' + vFiles + '）');
    });

    // ------------------------------------------------------------------ [3]
    section('[3] 知乎式：「选择视频封面」→「本地上传」→ 传图 →「确认选择」');
    await withPage(browser, PAGE_ZHIHU, async (page) => {
      const r = await uploadCover(page, getPlatform('zhihu'), COVER, { timeout: 25000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      const t = await page.title();
      ok(t === 'ZH_OK', '「确认选择」点到了（title=' + t + '）');
    });

    // ------------------------------------------------------------------ [4]
    section('[4] 小红书式：hover 缩略图 →「编辑封面」→ 弹窗传图 →「完成」');
    await withPage(browser, PAGE_XHS, async (page) => {
      const hidden = await page.evaluate(() => document.getElementById('entry').getBoundingClientRect().width);
      ok(hidden === 0, '入口 hover 前尺寸为 0（复现真实现场）');
      const r = await uploadCover(page, getPlatform('xiaohongshu'), COVER, { timeout: 30000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(/编辑封面/.test(r.method), '走的是 hover 后点「编辑封面」：' + r.method);
      const t = await page.title();
      ok(t === 'XHS_OK', '「完成」点到了（title=' + t + '）');
      const files = await page.evaluate(() => {
        const el = document.getElementById('c');
        return el && el.files[0] ? el.files[0].name : '';
      });
      ok(/cover-3x4/.test(files), '图片框收到封面（' + files + '）');
    });

    // ------------------------------------------------------------------ [5]
    section('[5] 快手式：点缩略图 →「上传封面」→ 弹窗内传图 →「确认」，且不能塞描述区的图片框');
    await withPage(browser, PAGE_KUAISHOU, async (page) => {
      const platform = getPlatform('kuaishou');
      const ready = await waitForReady(page, 8000, platform);
      ok(ready.ready === true && /缩略图/.test(ready.detail), '就绪判定走缩略图：' + ready.detail);
      const r = await uploadCover(page, platform, COVER, { timeout: 30000 });
      ok(r.ok === true, '上传成功：' + r.detail);
      ok(/缩略图/.test(r.method), '方式记录了点封面缩略图：' + r.method);
      const inside = await page.evaluate(() => {
        const el = document.getElementById('kc');
        return el && el.files[0] ? el.files[0].name : '';
      });
      ok(/cover-3x4/.test(inside), '弹窗里的图片框收到封面（' + inside + '）');
      const noise = await page.evaluate(() => {
        const el = document.getElementById('noise');
        return el && el.files.length ? el.files[0].name : '';
      });
      ok(noise === '', '描述区的图片框没被塞文件（' + (noise || '空') + '）');
      const t = await page.title();
      ok(t === 'KS_OK', '「确认」点到了（title=' + t + '）');
    });
  } finally {
    await browser.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail) process.exitCode = 1;
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
