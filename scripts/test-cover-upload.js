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

// B 站投稿页（2026-11-08 实测）：没有 image 框，只有 .mp4 / .txt / .zip 三个框，
// 而且 .txt / .zip 就长在「封面」区的上下文里
const PAGE_BILI_NO_IMAGE = fixture('bili-no-image', [
  '<div class="video-area"><p>点击上传或将视频拖拽到此区域</p>',
  '<input type="file" accept=".mp4,.flv,.avi" id="v" style="position:absolute;left:-9999px;width:0;height:0"></div>',
  '<div class="cover-content"><p>封面</p><div class="cover-slot"><div class="cover-img"></div></div>',
  '  <div class="uploader-row"><p>上传封面 拖拽图片或点击上传</p>',
  '    <input type="file" accept=".txt" name="buploader" id="txt">',
  '    <input type="file" accept=".zip" name="buploader" id="zip">',
  '  </div>',
  '</div>',
].join(''));

// 字幕框排在图片框前面：谁按"第一个 file 框"取就会取错
const PAGE_IMAGE_AND_TXT = fixture('image-and-txt', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept=".mp4" id="v"></div>',
  '<div class="cover-area"><p>上传封面</p>',
  '<input type="file" accept=".txt" name="buploader" id="txt">',
  '<input type="file" accept="image/png,image/jpeg" name="buploader" id="c">',
  '</div>',
].join(''));

/* 视频号发布页（2026-11 线上问题）：封面有**两个槽位** —— 3:4 竖版（主页卡片）与 4:3 横版，
 * 默认激活的是 4:3。不先点竖槽就传图，竖图会被塞进横槽、平台按 4:3 框裁掉大半，
 * 用户看到的就是"竖版封面被乱裁切"。两个槽各有一个 image input，页签各自带 data-slot。 */
const PAGE_TWO_SLOTS = fixture('two-slots', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<div class="cover-area">',
  '  <p>上传封面</p>',
  '  <div class="cover-tabs">',
  '    <div class="tab horizontal-cover" id="tab-h" data-slot="landscape">4:3 横版</div>',
  '    <div class="tab vertical-cover" id="tab-v" data-slot="portrait">3:4 竖版</div>',
  '  </div>',
  '  <div class="slots">',
  '    <div class="slot-h"><input type="file" accept="image/*" id="ch" data-slot="landscape"></div>',
  '    <div class="slot-v" style="display:none"><input type="file" accept="image/*" id="cv" data-slot="portrait"></div>',
  '  </div>',
  '</div>',
  '<script>',
  // 点竖版页签：把竖槽露出来、把横槽藏起来（真实平台也是"一次只显示一个槽的输入框"）
  'document.getElementById("tab-v").onclick=function(){',
  'document.querySelector(".slot-v").style.display="block";',
  'document.querySelector(".slot-h").style.display="none";',
  // 切槽同时换掉预览图：用来验证"切槽带来的预览变化"不会被误算成"我们的封面传上去了"
  'var b=new Blob(["x"],{type:"image/png"});var im=document.createElement("img");',
  'im.src=URL.createObjectURL(b);document.querySelector(".slot-v").appendChild(im);};',
  'document.getElementById("tab-h").onclick=function(){',
  'document.querySelector(".slot-h").style.display="block";',
  'document.querySelector(".slot-v").style.display="none";};',
  '</script>',
].join(''));

/* 槽位选择器只命中"不该点的东西"：真实页面常见的情况是类名落在包住上传区的容器上，
 * 或者落在说明文字上。这里刻意让"点容器"**真的会切槽**（容器比说明文字小，面积升序会先选它），
 * 这样一旦漏掉"跳过含 file input 的容器"这道闸，用例就会看到"已切到"而不是告警 —— 断言才有区分度。 */
const PAGE_SLOT_NOOP = fixture('slot-noop', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<div class="cover-area"><p>上传封面</p>',
  '  <div class="vertical-cover-wrap" style="width:120px;height:80px"><input type="file" accept="image/*" id="c"></div>',
  '  <div class="vertical-cover-note" style="width:400px;height:200px">竖版封面</div>',
  '  <input type="file" accept="image/*" id="cv" style="display:none">',
  '</div>',
  '<script>',
  // 点容器 = 切槽（只有这样才能验出"容器被误当成页签"）
  'document.querySelector(".vertical-cover-wrap").onclick=function(){',
  'document.getElementById("c").style.display="none";',
  'document.getElementById("cv").style.display="block";};',
  // 点说明文字 = 什么都不会发生
  '</script>',
].join(''));

/* 最阴的一条：页面上**只有一个** image input，点在"说明文字"上只是把隐藏的封面区显示出来。
 * 平台弹窗渲染慢时就是这种形态（切槽前那个 input 已在 DOM 但 display:none，宽高 0×0）。
 * 如果用"样式/几何变了"来判切槽成功，这里会谎报「已切到」—— 其实一个槽都没切。 */
const PAGE_SLOT_REVEAL = fixture('slot-reveal', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<div class="cover-area">',
  '  <div class="vertical-cover-tab">3:4 竖版</div>',
  '  <div id="holder" style="display:none"><p>上传封面</p><input type="file" accept="image/*" id="c"></div>',
  '</div>',
  '<script>',
  'document.querySelector(".vertical-cover-tab").onclick=function(){',
  'document.getElementById("holder").style.display="block";};',
  '</script>',
].join(''));

/* 抖音形态：封面页签在**弹窗里**，弹窗没开时页签根本不存在（点「更换封面」后才渲染）。
 * 默认激活的是竖封面，所以只在"打开前先选一次槽"的实现在这里必然点空 ——
 * 必须靠"封面入口被点开之后再试一次"，否则横版图会被塞进竖槽。 */
const PAGE_SLOT_IN_DIALOG = fixture('slot-in-dialog', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  /* 说明文字只写「封面」不写「上传封面」：入口文案扫描会按词序优先，
   * 写「上传封面」的话它会先点到这个静态 <p>（点了没反应），弹窗永远开不出来 ——
   * 那是入口匹配的老行为，不在本次改动范围内，这里只把夹具写成真实站点的样子。 */
  '<div class="cover-area"><p>封面</p><button id="btn">更换封面</button><div id="dlg"></div></div>',
  '<script>',
  'document.getElementById("btn").onclick=function(){',
  'var d=document.getElementById("dlg");',
  'd.innerHTML = "<div class=\\"cover-tab\\" id=\\"tab-p\\">设置竖封面</div>"',
  ' + "<div class=\\"cover-tab\\" id=\\"tab-l\\">设置横封面</div>"',
  ' + "<input type=\\"file\\" accept=\\"image/*\\" id=\\"cp\\">"',
  ' + "<input type=\\"file\\" accept=\\"image/*\\" id=\\"cl\\" style=\\"display:none\\">";',
  'document.getElementById("tab-p").onclick=function(){',
  'document.getElementById("cp").style.display="block";',
  'document.getElementById("cl").style.display="none";};',
  'document.getElementById("tab-l").onclick=function(){',
  'document.getElementById("cl").style.display="block";',
  'document.getElementById("cp").style.display="none";};',
  '};',
  '</script>',
].join(''));

/* M1：封面区**先**渲染出默认槽的可用 image 框，页签晚 600ms 才挂上来。
 * 此时"找入口"的 for 循环条件 !usable(scan) 一开始就不成立，循环体一次都不执行 ——
 * 只有"扫完之后再补一次选槽"才能轮到页签。 */
const PAGE_SLOT_LATE_TABS = fixture('slot-late-tabs', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<div class="cover-area"><p>封面</p>',
  '  <div id="tabs"></div>',
  '  <input type="file" accept="image/*" id="cp">',
  '  <input type="file" accept="image/*" id="cl" style="display:none">',
  '</div>',
  '<script>',
  'setTimeout(function(){',
  'document.getElementById("tabs").innerHTML =',
  '  "<div class=\\"cover-tab\\" id=\\"tab-p\\">设置竖封面</div>'
  + '<div class=\\"cover-tab\\" id=\\"tab-l\\">设置横封面</div>";',
  'document.getElementById("tab-l").onclick=function(){',
  'document.getElementById("cl").style.display="block";',
  'document.getElementById("cp").style.display="none";};',
  'document.getElementById("tab-p").onclick=function(){',
  'document.getElementById("cp").style.display="block";',
  'document.getElementById("cl").style.display="none";};',
  '}, 600);',
  '</script>',
].join(''));

/* M4：点页签之后要 1.2s 才真的换框，而且页签点一次就消失（真实站点切过去后页签常被替换）。
 * 固定等 700ms 的实现会判"已点但没变化"，再也没机会重判 → 横版图落回竖槽。 */
const PAGE_SLOT_SLOW_SWITCH = fixture('slot-slow-switch', [
  '<div class="video-area"><p>上传视频</p><input type="file" accept="video/*" id="v"></div>',
  '<div class="cover-area"><p>封面</p>',
  '  <div class="cover-tab" id="tab-p">设置竖封面</div>',
  '  <div class="cover-tab" id="tab-l">设置横封面</div>',
  '  <input type="file" accept="image/*" id="cp">',
  '  <input type="file" accept="image/*" id="cl" style="display:none">',
  '</div>',
  '<script>',
  'document.getElementById("tab-l").onclick=function(){',
  // 点一次即消失：慢渲染的场景下，"再点一次"这条后路不存在
  'this.style.display="none";',
  'setTimeout(function(){',
  'document.getElementById("cl").style.display="block";',
  'document.getElementById("cp").style.display="none";}, 1200);};',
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
  /* 视频号 2026-11-16 起在 lib/platforms.js 里改成「只有一个 3:4 展示位 + 编辑封面弹窗」，
   * 走 lib/cover-upload.js 里专门的 uploadChannelsCover（见 scripts/test-channels-cover.js），
   * 不再经过通用多槽引擎。这里用一份"保留旧多槽配置"的合成平台，继续覆盖通用切槽逻辑。 */
  const TWO_SLOT = Object.assign({}, getPlatform('channels'), {
    id: 'synth-two-slot',
    name: '多槽合成平台',
    publish: Object.assign({}, getPlatform('channels').publish, {
      coverSingleEntry: false,
      coverSlots: {
        portrait: { ratio: '3:4', selectors: ['[class*="vertical-cover"]'], picks: ['3:4', '竖版'] },
        landscape: { selectors: ['[class*="horizontal-cover"]'], picks: ['4:3', '横版'] },
      },
    }),
  });

  try {
    // ---------------------------------------------------------------- [1]
    section('[1] 视频框 + 封面框共存 → 只动封面框');
    {
      const page = await prepare(browser, PAGE_BOTH, true);
      /* data-ah-video 是 uploadCover 入口打的临时锚点，出口的 clearMarks 会把它清掉（反指纹是产品要求）。
       * 所以先拿元素句柄锁住视频框，不能等上传结束再按属性回查 —— 那时属性已经没了。 */
      const videoHandle = await page.locator('[data-ah-video]').first().elementHandle();
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      ok(r.ok === true, '整体成功');
      ok(/accept=image/.test(r.selector), '选中的是图片框（' + r.selector + '）');
      ok(r.verified === false && r.needConfirm, '仅文件选中时保留人工核验（' + r.detail + '）');
      const videoFiles = await videoHandle.evaluate((el) => (el.files && el.files[0] ? el.files[0].name : ''));
      ok(videoFiles === 'v.mp4', '视频框仍只持有原视频（' + videoFiles + '），没被封面覆盖');
      ok((await page.locator('[data-ah-video]').count()) === 0, '上传结束后工具标记已清理（反指纹）');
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
      ok(r.verified === false && r.needConfirm, '没有预览变化时需要人工核验');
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
    // ---------------------------------------------------------------- [8]
    section('[8] accept=".txt" / ".zip" 的框（B 站字幕/压缩包）不得被当成封面框');
    {
      /* 现场复刻：B 站投稿页上传前有 3 个 file 框 —— 隐藏的 mp4 真入口、
       * accept=".txt" 的字幕导入框、accept=".zip" 框，**没有** image 框。
       * 老逻辑按"上下文含封面 + 可见"给字幕框凑到 12 分（正好等于门槛），
       * 于是 png 被塞进字幕框、平台毫无反应，函数却报「直接命中」成功。 */
      const page = await prepare(browser, PAGE_BILI_NO_IMAGE, true);
      const r = await uploadCover(page, platform, COVER, { timeout: 8000 });
      ok(r.ok === false, '判定为失败，不谎报成功（' + r.detail + '）');
      ok(/没有封面输入框|只有视频输入框|都不是图片框/.test(r.detail), '说明里讲清页面没有图片框：' + r.detail.slice(0, 60));
      ok(!/\.txt|\.zip/.test(r.selector), '没有把字幕/压缩包框当成封面框（selector=' + (r.selector || '空') + '）');
      const files = await page.evaluate(() => ({
        txt: document.querySelector('#txt').files.length,
        zip: document.querySelector('#zip').files.length,
        v: document.querySelector('#v').files.length,
      }));
      ok(files.txt === 0 && files.zip === 0, '字幕框/压缩包框都没被塞文件（txt=' + files.txt + ', zip=' + files.zip + '）');
      await page.close();
    }

    // ---------------------------------------------------------------- [9]
    section('[9] 图片框与字幕框共存 → 只认图片框');
    {
      const page = await prepare(browser, PAGE_IMAGE_AND_TXT, true);
      // 页面里第一个 file 框是字幕框，图片框在后面：按顺序取就会取错
      const r = await uploadCover(page, platform, COVER, { timeout: 20000 });
      ok(r.ok === true, '成功：' + r.detail);
      ok(/accept=image/.test(r.selector), '选中的是图片框（' + r.selector + '）');
      const files = await page.evaluate(() => ({
        txt: document.querySelector('#txt').files.length,
        img: document.querySelector('#c').files.length,
      }));
      ok(files.txt === 0, '字幕框仍为空（没被封面污染）');
      ok(files.img === 1, '图片框收到了封面');
      await page.close();
    }
    // ---------------------------------------------------------------- [10]
    section('[10] 两个封面槽（4:3 横 / 3:4 竖）→ slot:portrait 必须点竖槽、塞进竖槽的 input');
    {
      const page = await prepare(browser, PAGE_TWO_SLOTS, true);
      const r = await uploadCover(page, TWO_SLOT, COVER, { timeout: 25000, slot: 'portrait' });
      ok(r.ok === true, '整体成功：' + r.detail);
      ok(r.slotText.length > 0, '返回了切到的槽位（slotText=' + r.slotText + '）');
      ok(/已点「.+」并观察到封面框切换/.test(r.detail), 'detail 里写明点了哪个槽并观察到切换：' + r.detail);
      // 竖槽的文案是「3:4 竖版」，说明点到的是竖版页签而不是横版
      ok(/3:4/.test(r.slotText), '切到的是竖版那个页签（' + r.slotText + '）');
      const files = await page.evaluate(() => ({
        portrait: document.querySelector('#cv').files.length,
        landscape: document.querySelector('#ch').files.length,
        video: document.querySelector('#v').files.length,
      }));
      ok(files.portrait === 1, '文件塞进了竖槽的 input（portrait=' + files.portrait + '）');
      ok(files.landscape === 0, '横槽的 input 没有被污染（landscape=' + files.landscape + '）');
      ok(files.video === 1, '视频框仍只有原视频（video=' + files.video + '）');
      /* 切槽本身会新增一张 blob 预览。生效依据必须来自"输入框收到文件"，
       * 而不是"页面多了张预览图" —— 否则切槽那一下的预览变化会被当成封面已上传。 */
      ok(/输入框已收到文件/.test(r.detail), '生效依据是输入框收到文件，不是切槽带来的预览变化：' + r.detail);
      await page.close();
    }

    // ---------------------------------------------------------------- [11]
    section('[11] 槽位选择器只命中"不该点的元素"（容器/说明文字）→ 不许报「已切到」');
    {
      const page = await prepare(browser, PAGE_SLOT_NOOP, true);
      const r = await uploadCover(page, TWO_SLOT, COVER, { timeout: 20000, slot: 'portrait' });
      ok(r.ok === false && r.needConfirm, '目标槽无法核验时停止上传：' + r.detail);
      ok(r.slotText === '', '没有凭空写"已切到"（slotText 为空）');
      ok(/⚠ 已点「.+」但封面框没有变化/.test(r.detail), 'detail 如实写明点了但没变化：' + r.detail);
      /* 容器不能被当成页签点：这个 fixture 里"点容器"会真的切槽（#c 藏起、#cv 露出），
       * 所以这条能真正验出"跳过含 file input 的容器"那道闸 —— 闸没了这里就会变成已切槽。 */
      const switched = await page.evaluate(() => document.getElementById('cv').style.display !== 'none');
      ok(switched === false, '没有去点"包着上传框的容器"（否则这里会是已切槽）');
      const coverFiles = await page.evaluate(() => document.querySelector('#c').files.length);
      ok(coverFiles === 0, '未向未确认槽位提交文件（' + coverFiles + '）');
      await page.close();
    }

    // ---------------------------------------------------------------- [12]
    section('[12] 点一下只是"把封面区显示出来"→ 不算切槽成功（隐藏→可见会改宽高，不能拿来当证据）');
    {
      const page = await prepare(browser, PAGE_SLOT_REVEAL, true);
      const r = await uploadCover(page, TWO_SLOT, COVER, { timeout: 20000, slot: 'portrait' });
      ok(r.ok === false && r.needConfirm, '未确认切槽时停止上传：' + r.detail);
      ok(r.slotText === '', '没有谎报"已切到"（页面上只有一个 input，不可能切槽）');
      ok(/⚠ 已点「.+」但封面框没有变化/.test(r.detail), 'detail 写成告警：' + r.detail);
      // 封面区确实被显示出来了，说明点击发生了，只是不能算"切槽"
      const shown = await page.evaluate(() => document.getElementById('holder').style.display !== 'none');
      ok(shown === true, '点击确实生效（封面区已显示），只是不该被当成切槽');
      await page.close();
    }

    // ---------------------------------------------------------------- [13]
    section('[13] 页签在弹窗里（点「更换封面」后才渲染）→ 必须最终点到横槽、塞进横槽 input');
    {
      /* 抖音形态。第一次选槽发生在弹窗打开之前，页签还不存在 → 必然点空；
       * 只有"封面入口被点开之后再试一次"才能点中。 */
      const page = await prepare(browser, PAGE_SLOT_IN_DIALOG, true);
      const r = await uploadCover(page, getPlatform('douyin'), COVER, { timeout: 30000, slot: 'landscape' });
      ok(r.ok === true, '整体成功：' + r.detail);
      ok(/横/.test(r.slotText), '最后点到的是横封面页签（slotText=' + r.slotText + '）');
      ok(/已点「.+」并观察到封面框切换/.test(r.detail), 'detail 写明点了哪个槽：' + r.detail);
      const files = await page.evaluate(() => ({
        landscape: document.getElementById('cl').files.length,
        portrait: document.getElementById('cp').files.length,
      }));
      ok(files.landscape === 1, '文件塞进了横槽的 input（landscape=' + files.landscape + '）');
      ok(files.portrait === 0, '竖槽的 input 没被污染（portrait=' + files.portrait + '）');
      await page.close();
    }

    // ---------------------------------------------------------------- [14]
    section('[14] 配了槽位但页面上找不到槽 → 停止上传并请求人工核验');
    {
      // PAGE_BOTH 只有一个普通封面区，没有 [class*=vertical-cover]
      const page = await prepare(browser, PAGE_BOTH, true);
      const r = await uploadCover(page, TWO_SLOT, COVER, { timeout: 20000, slot: 'portrait' });
      ok(r.ok === false && r.needConfirm, '缺少目标槽位时停止上传（' + r.detail + '）');
      ok(r.slotText === '', '没有假装切到了槽（slotText 为空）');
      ok(/⚠ 未能切到「竖版」封面槽/.test(r.detail), 'detail 里给出软失败提示：' + r.detail);
      const coverFiles = await page.evaluate(() => {
        const el = document.querySelector('#c');
        return el.files && el.files[0] ? el.files[0].name : '';
      });
      ok(coverFiles === '', '未向未确认槽位提交封面（' + coverFiles + '）');
      await page.close();
    }
    // ---------------------------------------------------------------- [15]
    section('[15] 封面框先就绪、页签晚 600ms 才渲染 → 仍必须点横槽（循环体一次都不跑的情形）');
    {
      const page = await prepare(browser, PAGE_SLOT_LATE_TABS, true);
      const r = await uploadCover(page, getPlatform('douyin'), COVER, { timeout: 30000, slot: 'landscape' });
      ok(r.ok === true, '整体成功：' + r.detail);
      ok(/横/.test(r.slotText), '点到了横封面页签（slotText=' + r.slotText + '）');
      const files = await page.evaluate(() => ({
        landscape: document.getElementById('cl').files.length,
        portrait: document.getElementById('cp').files.length,
      }));
      ok(files.landscape === 1, '文件塞进了横槽的 input（landscape=' + files.landscape + '）');
      ok(files.portrait === 0, '竖槽的 input 没被污染（portrait=' + files.portrait + '）');
      await page.close();
    }

    // ---------------------------------------------------------------- [16]
    section('[16] 页签点完 1.2s 才换框（且页签点一次就消失）→ 不许判"没变化"');
    {
      const page = await prepare(browser, PAGE_SLOT_SLOW_SWITCH, true);
      const r = await uploadCover(page, getPlatform('douyin'), COVER, { timeout: 30000, slot: 'landscape' });
      ok(r.ok === true, '整体成功：' + r.detail);
      ok(/横/.test(r.slotText), '慢切换最终仍被判为观察到切换（slotText=' + r.slotText + '）');
      const files = await page.evaluate(() => ({
        landscape: document.getElementById('cl').files.length,
        portrait: document.getElementById('cp').files.length,
      }));
      ok(files.landscape === 1, '文件塞进了横槽的 input（landscape=' + files.landscape + '）');
      ok(files.portrait === 0, '竖槽的 input 没被污染（portrait=' + files.portrait + '）');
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
