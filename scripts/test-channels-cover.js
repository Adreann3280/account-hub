'use strict';
/**
 * 视频号封面（「编辑封面」弹窗）回归测试（本地伪造页面，不碰账号、不联网）
 *
 * 背景：2026-11-16 线上视频号每单都卡在「未能切到「竖版」封面槽」→ 整步 need_confirm。
 * 现场实测（data/ai-assist/takeover/…）证明真实形态是：
 *   发布页封面区只有**一个** 3:4 展示位（文案「编辑 个人主页和分享卡片(3:4)」），
 *   点它才弹出「编辑封面」弹窗，弹窗里只有「从视频中选择封面」的关键帧 + 一个「上传封面」瓦片，
 *   **没有任何 3:4 / 4:3 页签**；把图塞进弹窗里的 image input 后主预览会换图、「确认」变可点，
 *   点「确认」后右上弹「封面已更新」、缩略图换图。
 * 反面教训：弹窗没开时对页面上那个隐藏 image input 塞图，会把整页导去 /platform/post/coverEdit，
 * 封面反而丢失 —— 所以这里也把「没弹窗就不许传」写成用例。
 *
 * 跑法：node scripts/test-channels-cover.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { uploadCover } = require('../lib/cover-upload');
const { getPlatform } = require('../lib/platforms');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-ch-cover-'));
const COVER = path.join(TMP, 'cover-3x4.png');
fs.writeFileSync(COVER, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'));
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/* 视频号发布页 + 「编辑封面」弹窗的骨架。
 * opts.entry     有没有封面展示位（文案「编辑 个人主页和分享卡片(3:4)」包着缩略图 <img>）
 * opts.dialog    'normal' 点缩略图弹窗；'none' 点了没反应
 * opts.enable    change 之后「确认」是否变可点（false = 平台不接受这张图）
 * opts.inputInTile  图片 file 框是否藏在「上传封面」瓦片里（false = 落在弹窗别处，走兜底选择器） */
function html(opts) {
  const o = Object.assign({ entry: true, dialog: 'normal', enable: true, inputInTile: true }, opts || {});
  const input = '<input type="file" accept="image/jpeg,image/jpg,image/png" id="c" '
    + 'style="opacity:0;width:1px;height:1px;position:absolute">';
  return [
    '<!doctype html><meta charset="utf-8"><title>视频号助手</title><body style="font-family:sans-serif">',
    '<div id="videoArea"><p>发表视频</p><input type="file" accept="video/mp4,video/*" id="v"></div>',
    o.entry
      ? '<div id="entry" style="width:120px"><img id="thumb" width="74" height="98" src="' + BLANK + '">'
        + '<span>编辑 个人主页和分享卡片(3:4)</span></div>'
      : '',
    '<div id="dlg" style="display:none;position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,.35)">',
    '  <div style="background:#fff;width:520px;margin:80px auto;padding:16px">',
    '    <div>编辑封面</div>',
    '    <img id="preview" width="120" height="160" src="' + BLANK + '">',
    '    <div id="tiles"><div class="tile">从视频中选择封面</div>',
    '      <div class="tile" id="uptile">上传封面' + (o.inputInTile ? input : '') + '</div></div>',
    o.inputInTile ? '' : input,
    '    <div><button id="cancel">取消</button><button id="ok" disabled>确认</button></div>',
    '  </div>',
    '</div>',
    '<div id="toast" style="display:none">封面已更新</div>',
    '<script>',
    'var entry=document.getElementById("entry"),dlg=document.getElementById("dlg"),',
    '    c=document.getElementById("c"),okBtn=document.getElementById("ok"),',
    '    toast=document.getElementById("toast"),thumb=document.getElementById("thumb"),',
    '    preview=document.getElementById("preview");',
    o.dialog === 'none'
      ? 'if(entry)entry.onclick=function(){};'
      : 'if(entry)entry.onclick=function(){dlg.style.display="block";};',
    'c.onchange=function(){var f=c.files&&c.files[0];if(!f)return;preview.src=URL.createObjectURL(f);',
    o.enable ? 'okBtn.disabled=false;' : '',
    '};',
    'document.getElementById("cancel").onclick=function(){dlg.style.display="none";};',
    'okBtn.onclick=function(){dlg.style.display="none";thumb.src=preview.src;toast.style.display="block";};',
    '</script></body>',
  ].join('\n');
}

let seq = 0;
async function prepare(browser, opts) {
  seq += 1;
  const file = path.join(TMP, 'page-' + seq + '.html');
  fs.writeFileSync(file, html(opts), 'utf8');
  const page = await browser.newPage();
  await page.goto('file:///' + file.replace(/\\/g, '/'));
  return page;
}

const dialogOpen = (page) => page.evaluate(() => {
  const dlg = document.getElementById('dlg');
  return !!dlg && dlg.style.display !== 'none';
});

(async () => {
  if (!EXEC) {
    console.error('未找到 Chromium/Edge，无法跑浏览器用例');
    process.exitCode = 1;
    return;
  }
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  const platform = getPlatform('channels');

  try {
    // ---------------------------------------------------------------- [1]
    section('[1] 视频号正常形态：点缩略图 → 弹窗 → 传图 → 确认 → 封面已更新');
    {
      const page = await prepare(browser, {});
      const before = await page.evaluate(() => document.getElementById('thumb').src);
      const r = await uploadCover(page, platform, COVER, { timeout: 30000 });
      ok(r.ok === true, '整体成功：' + r.detail);
      ok(r.verified === true, '拿到生效证据（提示或换图）：verified=' + r.verified);
      ok(r.needConfirm === false, '没有降级成人工确认');
      ok(/视频号「编辑封面」弹窗/.test(r.method), '走的是视频号专用路径（method=' + r.method + '）');
      ok(await page.evaluate(() => document.getElementById('toast').style.display === 'block'),
        '页面出现「封面已更新」提示');
      const after = await page.evaluate(() => document.getElementById('thumb').src);
      ok(!!after && after !== before, '封面缩略图换成了新图');
      ok(!(await dialogOpen(page)), '弹窗已关闭');
      const marks = await page.evaluate(() => ['data-ah-ch-thumb', 'data-ah-ch-input', 'data-ah-ch-ok']
        .reduce((n, a) => n + document.querySelectorAll('[' + a + ']').length, 0));
      ok(marks === 0, '工具标记已清理（反指纹）');
      await page.close();
    }

    // ---------------------------------------------------------------- [2]
    section('[2] 「确认」一直灰着（平台不接受这张图）→ 不许假成功，取消弹窗并交人工');
    {
      const page = await prepare(browser, { enable: false });
      const r = await uploadCover(page, platform, COVER, { timeout: 40000 });
      ok(r.ok === false, '整体不算成功：' + r.detail);
      ok(r.needConfirm === true, '降级为人工确认');
      ok(/不可点/.test(r.needConfirmReason), '原因说明是「确认不可点」：' + r.needConfirmReason);
      ok(!(await dialogOpen(page)), '已点「取消」把弹窗收起来（不留半截状态）');
      await page.close();
    }

    // ---------------------------------------------------------------- [3]
    section('[3] 没有封面展示位（封面区还没挂载）→ 直接交人工，不乱塞文件');
    {
      const page = await prepare(browser, { entry: false });
      const r = await uploadCover(page, platform, COVER, { timeout: 15000 });
      ok(r.ok === false, '不算成功');
      ok(r.needConfirm === true && /没找到视频号封面入口/.test(r.needConfirmReason),
        '原因：' + r.needConfirmReason);
      const files = await page.evaluate(() => document.getElementById('c').files.length);
      ok(files === 0, '没有往任何 file 框里塞文件（files=' + files + '）');
      await page.close();
    }

    // ---------------------------------------------------------------- [4]
    section('[4] 点缩略图弹不出「编辑封面」→ 不许退化成"直接给页面上那个隐藏框塞图"');
    {
      const page = await prepare(browser, { dialog: 'none' });
      const r = await uploadCover(page, platform, COVER, { timeout: 30000 });
      ok(r.ok === false, '不算成功');
      ok(r.needConfirm === true && /没有弹出/.test(r.needConfirmReason), '原因：' + r.needConfirmReason);
      const files = await page.evaluate(() => document.getElementById('c').files.length);
      ok(files === 0, '没有塞文件（弹窗没开时塞图会把页面导去 coverEdit，线上踩过）');
      await page.close();
    }

    // ---------------------------------------------------------------- [5]
    section('[5] 图片框不在「上传封面」瓦片里（落在弹窗别处）→ 兜底选择器仍能找到');
    {
      const page = await prepare(browser, { inputInTile: false });
      const r = await uploadCover(page, platform, COVER, { timeout: 30000 });
      ok(r.ok === true, '整体成功：' + r.detail);
      ok(r.verified === true, '拿到生效证据');
      const files = await page.evaluate(() => document.getElementById('c').files.length);
      ok(files === 1, '弹窗里的图片框收到了文件（files=' + files + '）');
      await page.close();
    }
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
