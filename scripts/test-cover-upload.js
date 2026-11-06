'use strict';
/**
 * 封面自动上传 回归测试（本地伪造页面，不碰账号、不联网）
 *
 * 背景：线上日志里 3 个平台显示「已提交 … via input[type=file]（启发式）」，
 * 实际是把封面图提交进了**视频上传框**；另有 4 个平台直接「未找到封面输入框」。
 * 本脚本用本地 HTML 复刻这几类页面，验证 lib/cover-upload.js：
 *   1) 视频框 + 封面框共存 → 必须选中封面框，绝不碰视频框
 *   2) 封面框藏在「上传封面」按钮后面 → 点开后能传
 *   3) 页面只有视频框 → 必须失败，不能假成功
 *   4) 空 accept 的框在"视频"上下文里 → 不能当封面
 *   5) 封面在弹窗里，传完要点「确定」→ 自动点掉，且不挡后续填表
 *
 * 跑法：node scripts/test-cover-upload.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { uploadCover, markVideoInput, waitForReady } = require('../lib/cover-upload');
const { getPlatform } = require('../lib/platforms');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-cover-'));
// 1x1 PNG
const COVER = path.join(TMP, 'cover-3x4.png');
fs.writeFileSync(COVER, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'));
// 假视频文件（不会真上传，只是占位，确保视频框被标记）
const VIDEO = path.join(TMP, 'v.mp4');
fs.writeFileSync(VIDEO, Buffer.alloc(1024));

function fixture(name, html) {
  const p = path.join(TMP, name + '.html');
  fs.writeFileSync(p, '<!doctype html><meta charset="utf-8"><body>' + html + '</body>', 'utf8');
  return 'file:///' + p.replace(/\\/g, '/');
}

const PAGE_BOTH = fixture('both', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/mp4,video/*" id="v"></div>',
  '<div class="cover-area"><p>上传封面</p><input type="file" accept="image/*" id="c"></div>',
].join(''));

const PAGE_TRIGGER = fixture('trigger', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<div class="cover-area"><p>当前封面</p><button id="btn">更换封面</button><div id="slot"></div></div>',
  '<script>document.getElementById("btn").onclick=function(){',
  'var i=document.createElement("input");i.type="file";i.accept="image/*";i.id="c";',
  'document.getElementById("slot").appendChild(i);};</script>',
].join(''));

const PAGE_VIDEO_ONLY = fixture('videoonly', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
].join(''));

const PAGE_AMBIGUOUS = fixture('ambiguous', [
  '<div class="video-area"><p>上传视频</p><input type="file" id="v"></div>',
  '<div class="cover-area"><p>上传封面</p><input type="file" id="c"></div>',
].join(''));

const PAGE_MODAL = fixture('modal', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<button id="btn">编辑封面</button>',
  '<div id="dlg" class="modal" style="display:none;width:520px;height:320px">',
  '  <p>设置封面</p><input type="file" accept="image/*" id="c">',
  '  <button id="okbtn">确定</button>',
  '</div>',
  '<script>document.getElementById("btn").onclick=function(){',
  'document.getElementById("dlg").style.display="block";};',
  'document.getElementById("okbtn").onclick=function(){',
  'document.getElementById("dlg").style.display="none";document.title="CONFIRMED";};</script>',
].join(''));

// 搜狐号上传管理器（2026-11-04 线上踩坑）：确认按钮是 <p>、被挤到视口下方、
// 上传完成 1.2s 后才渲染，而且 DOM 里还有一份 0×0 的隐藏副本
const PAGE_SOHU = fixture('sohu', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<button id="btn">上传图片</button>',
  '<div id="wrap" class="el-dialog__wrapper select-dialog" style="display:none;position:fixed;left:0;top:0;width:100%;height:100%">',
  '  <div class="el-dialog" style="width:824px;height:1200px;background:#fff;margin:100px auto;position:relative">',
  '    <p>最多可选择1张封面图</p>',
  '    <input type="file" accept="image/jpg,image/png" id="c" style="position:absolute;left:-9999px;width:1px;height:1px">',
  // 0×0 的隐藏副本先出现在 DOM 里：点它什么都不该发生
  '    <div style="display:none"><p id="ghost" onclick="window.__ghost=1">确定</p></div>',
  '    <div class="bottom-buttons" style="position:absolute;bottom:20px;left:40px">',
  '      <p id="ok" class="button positive-button" style="display:none"',
  '         onclick="document.getElementById(\'wrap\').style.display=\'none\';document.title=\'SOHU_OK\'">确定</p>',
  '      <p id="cancel" class="negative-button button">取消</p>',
  '    </div>',
  '  </div>',
  '</div>',
  '<script>',
  'document.getElementById("btn").onclick=function(){document.getElementById("wrap").style.display="block";};',
  // 图片上传完成之后，「确定」才渲染出来 —— 上传后立刻点一次必然点空
  'document.getElementById("c").onchange=function(){setTimeout(function(){',
  'document.getElementById("ok").style.display="block";},1200);};',
  '</script>',
].join(''));

async function prepare(browser, url, withVideo) {
  const page = await browser.newPage();
  await page.goto(url);
  if (withVideo) {
    // 页面里视频框统一是第一个 file 输入框
    await page.locator('input[type=file]').first().setInputFiles(VIDEO);
    // 模拟：视频框被打标记（publish.js 里上传视频后就会这么做）
    const vid = await page.evaluate(() => {
      const el = document.querySelector('input[type=file]');
      el.setAttribute('data-ah-video', '1');
      return true;
    });
    ok(vid, '视频框已打上 data-ah-video 标记');
  }
  return page;
}

(async () => {
  if (!EXEC) {
    console.error('未找到 Chromium/Edge，无法跑浏览器用例');
    process.exitCode = 1;
    return;
  }
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  const platform = getPlatform('xiaohongshu');

  try {
    // ---------------------------------------------------------------- [1]
    section('[1] 视频框 + 封面框共存 → 只动封面框');
    {
      const page = await prepare(browser, PAGE_BOTH, true);
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      ok(r.ok === true, '整体成功');
      ok(/accept=image/.test(r.selector), '选中的是图片框（' + r.selector + '）');
      ok(r.verified === true, '校验到封面确实生效（' + r.detail + '）');
      const videoFiles = await page.evaluate(() => {
        const el = document.querySelector('[data-ah-video]');
        return el.files && el.files[0] ? el.files[0].name : '';
      });
      ok(videoFiles === 'v.mp4', '视频框仍只持有原视频（' + videoFiles + '），没被封面覆盖');
      const coverFiles = await page.evaluate(() => {
        const el = document.querySelector('#c');
        return el.files && el.files[0] ? el.files[0].name : '';
      });
      ok(coverFiles === 'cover-3x4.png', '封面框收到了封面文件（' + coverFiles + '）');
      await page.close();
    }

    // ---------------------------------------------------------------- [2]
    section('[2] 封面框藏在「更换封面」按钮后面 → 自动点开再传');
    {
      const page = await prepare(browser, PAGE_TRIGGER, true);
      // 2026-11-04 语义更新：入口（「更换封面」）已经出现就算"就绪"，
      // 因为真正传图前必须先点它；以前只认"图片框已存在"，会把"入口在、框在隐藏弹窗里"
      // 误判成没就绪，白等 30s 再走同一条路。
      const ready = await waitForReady(page, 2000, getPlatform('xiaohongshu'));
      ok(ready.ready === true, '封面入口已出现即判就绪：' + ready.detail);
      const r = await uploadCover(page, platform, COVER, { timeout: 25000 });
      ok(r.ok === true, '点入口后上传成功：' + r.detail);
      ok(/更换封面/.test(r.method), '方式记录为点「更换封面」：' + r.method);
      ok(r.verified === true, '校验到封面生效');
      await page.close();
    }

    // ---------------------------------------------------------------- [3]
    section('[3] 只有视频框 → 必须失败，不许假成功');
    {
      const page = await prepare(browser, PAGE_VIDEO_ONLY, true);
      const r = await uploadCover(page, platform, COVER, { timeout: 8000 });
      ok(r.ok === false, '判定为失败（' + r.detail + '）');
      ok(/视频输入框|媒体输入框|文件输入框/.test(r.detail), '失败原因说明页面只有视频框');
      const videoFiles = await page.evaluate(() => {
        const el = document.querySelector('input[type=file]');
        return el.files && el.files[0] ? el.files[0].name : '';
      });
      ok(videoFiles === 'v.mp4', '视频框没有被塞入封面图（' + videoFiles + '）');
      await page.close();
    }

    // ---------------------------------------------------------------- [4]
    section('[4] 空 accept 时靠上下文区分：视频区不选、封面区选');
    {
      const page = await prepare(browser, PAGE_AMBIGUOUS, true);
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      ok(r.ok === true, '成功');
      const coverFiles = await page.evaluate(() => {
        const el = document.querySelector('#c');
        return el.files && el.files[0] ? el.files[0].name : '';
      });
      ok(coverFiles === 'cover-3x4.png', '选中的是 #c（封面区），不是 #v');
      const videoFiles = await page.evaluate(() => {
        const el = document.querySelector('#v');
        return el.files && el.files[0] ? el.files[0].name : '';
      });
      ok(videoFiles === 'v.mp4', '视频框未被污染');
      await page.close();
    }

    // ---------------------------------------------------------------- [5]
    section('[5] 封面在弹窗里 → 传完自动点「确定」，弹窗不能挡住后续填表');
    {
      const page = await prepare(browser, PAGE_MODAL, true);
      const r = await uploadCover(page, platform, COVER, { timeout: 25000 });
      ok(r.ok === true, '成功：' + r.detail);
      ok(/已点「确定」应用/.test(r.detail), '记录里包含已点确认按钮');
      const confirmed = await page.title();
      ok(confirmed === 'CONFIRMED', '「确定」按钮确实被点到（title=' + confirmed + '）');
      const closed = await page.evaluate(() => document.getElementById('dlg').style.display === 'none');
      ok(closed === true, '弹窗已关闭');
      // 弹窗关掉后标题框必须可写
      await page.evaluate(() => {
        const t = document.createElement('input');
        t.id = 'title';
        document.body.appendChild(t);
      });
      await page.locator('#title').fill('标题可写', { timeout: 3000 });
      const v = await page.locator('#title').inputValue();
      ok(v === '标题可写', '弹窗关闭后页面可继续操作');
      await page.close();
    }

    // ---------------------------------------------------------------- [6]
    section('[6] 搜狐号上传管理器：<p>确认按钮 + 视口下方 + 延迟渲染 + 0×0 副本');
    {
      const page = await prepare(browser, PAGE_SOHU, true);
      const r = await uploadCover(page, platform, COVER, { timeout: 25000 });
      ok(r.ok === true, '成功：' + r.detail);
      ok(/已点「确定」应用/.test(r.detail), '记录里包含已点确认按钮');
      const t = await page.title();
      ok(t === 'SOHU_OK', '点到的是真正的「确定」（title=' + t + '）');
      const ghost = await page.evaluate(() => window.__ghost || 0);
      ok(!ghost, '没有误点 0×0 的隐藏副本');
      const closed = await page.evaluate(() => document.getElementById('wrap').style.display === 'none');
      ok(closed === true, '弹窗已关闭（不再挡住标题正文）');
      ok(r.verified === true, '校验到封面生效且弹窗已关');
      await page.close();
    }

    // ---------------------------------------------------------------- [7]
    section('[7] 封面文件缺失/为空 → 明确失败，不误报');
    {
      const page = await browser.newPage();
      await page.goto(PAGE_BOTH);
      const r1 = await uploadCover(page, platform, '', { timeout: 3000 });
      ok(r1.ok === false && /没有封面/.test(r1.detail), '空路径：' + r1.detail);
      const r2 = await uploadCover(page, platform, path.join(TMP, 'nope.png'), { timeout: 3000 });
      ok(r2.ok === false && /不存在/.test(r2.detail), '文件不存在：' + r2.detail);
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
