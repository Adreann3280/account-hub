'use strict';
/**
 * 易车「*版权 / *添加内容声明」自动填写回归测试（本地伪造页面 + 真 headless 浏览器，不碰账号、不联网）
 *
 * 覆盖 2026-11-04 的问题：易车视频发布页上传完视频后，表单里有
 *   *版权        原创 / 非原创        （两组 label 直接躺在 .el-form-item 里，没有 .el-radio-group）
 *   *添加内容声明 内容无需标注 / 含AI生成内容 / …（.el-radio-group.content-statement-radio-group）
 * 两组都默认一个都不选，引擎以前完全没碰它们 → 用户每次都要人工回来点，点「提交」还会被拦。
 *
 * 重点验证：
 *   1) 「原创」能点中，且不会误点「非原创」（文案是包含关系）
 *   2) 幂等：已选中时不再点
 *   3) 内容声明按 optionMap 映射到平台文案（内容无需标注 / 含AI生成内容）
 *   4) 没有版权区的页面 → found=false（不阻断）
 *   5) 平台没配 required.copyright → skipped
 *
 * 跑法：node scripts/test-yiche-form.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { fillCopyright, fillRequired, dismissTips } = require('../lib/yiche-form');
const { fillDeclaration } = require('../lib/declaration');
const { getPlatform } = require('../lib/platforms');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-yiche-'));

function radio(label, value, checked) {
  return '<label role="radio" class="el-radio"><span class="el-radio__input">' +
    '<input type="radio" class="el-radio__original" value="' + value + '"' + (checked ? ' checked' : '') + '></span>' +
    '<span class="el-radio__label">' + label + '</span></label>';
}

// 复刻 mp.yiche.com/videos/video 传完视频后的表单片段
const PAGE = [
  '<div class="el-form">',
  // 版权：没有 .el-radio-group，前面还有别的表单项做干扰
  '<div class="el-form-item"><div class="el-form-item__content">',
  '<label class="cover-title"><i>*</i>版权</label>',
  '<div class="i-right">' + radio('原创', 0) + radio('非原创', 2) + '</div>',
  '</div></div>',
  // 同意转发：默认选「是」，引擎不该动它
  '<div class="el-form-item"><div class="el-form-item__content">',
  '<label class="cover-title">同意转发</label>',
  '<div class="i-right">' + radio('是', 1, true) + radio('否', 0) + '</div>',
  '</div></div>',
  // 内容声明
  '<div class="el-form-item"><div class="el-form-item__content">',
  '<label class="cover-title"><i>*</i>添加内容声明</label>',
  '<div role="radiogroup" class="el-radio-group content-statement-radio-group">',
  radio('内容无需标注', 0) + radio('含AI生成内容', 1) + radio('含虚构演绎内容', 2) +
  radio('内容含营销信息', 3) + radio('个人观点，仅供参考', 5) + radio('内容为转载', 4),
  '</div></div></div>',
  '</div>',
  // 假的 Vue：点哪个 label，就把"同一个分组"里的 radio 全清掉再选中自己
  '<script>',
  'window.__clicks=0;',
  'document.querySelectorAll("label.el-radio").forEach(function(l){',
  '  l.addEventListener("click", function(){',
  '    window.__clicks++;',
  '    var grp=l.closest(".el-radio-group") || l.closest(".i-right");',
  '    grp.querySelectorAll("input[type=radio]").forEach(function(i){i.checked=false;});',
  '    var i=l.querySelector("input[type=radio]"); if(i) i.checked=true;',
  '  });',
  '});',
  '</script>',
].join('');

const PAGE_NO_COPY = '<div><input placeholder="视频标题"><input type="file" accept="video/*"></div>';

// 上传完视频后的说明弹窗：.el-dialog__wrapper + .v-modal 全屏遮罩挡住「提交」
const PAGE_TIP = [
  '<div class="el-form"><div class="el-form-item"><label class="cover-title">版权</label>',
  '<div class="i-right">' + radio('原创', 0) + radio('非原创', 2) + '</div></div>',
  '<button id="submit" style="position:absolute;left:20px;bottom:20px">提交</button></div>',
  '<div class="el-dialog__wrapper" style="position:fixed;inset:0;z-index:99;background:rgba(0,0,0,.5)">',
  '<div class="el-dialog" style="width:320px;margin:120px auto;background:#fff;padding:20px">',
  '<p>亲爱的创作者：请上传竖版 3:4 封面图</p>',
  '<button class="el-button btn-sty el-button--primary" id="tip-ok"><span>我知道了</span></button>',
  '</div></div>',
  '<script>document.getElementById("tip-ok").addEventListener("click",function(){',
  '  document.querySelector(".el-dialog__wrapper").remove();',
  '  window.__tipClosed=1; });</script>',
].join('');

function fixture(name, html) {
  const p = path.join(TMP, name + '.html');
  fs.writeFileSync(p, '<!doctype html><meta charset="utf-8"><body>' + html + '</body>', 'utf8');
  return 'file:///' + p.replace(/\\/g, '/');
}

const yiche = getPlatform('yiche');
const plain = { id: 'nosuch', name: '无必选项平台' };

const state = (page) => page.evaluate(() => ({
  clicks: window.__clicks,
  picked: Array.prototype.slice.call(document.querySelectorAll('input[type=radio]'))
    .filter((i) => i.checked)
    .map((i) => String((i.closest('label') || {}).innerText || '').replace(/\s+/g, '').trim()),
}));

(async () => {
  if (!EXEC) {
    console.error('未找到 Chromium/Edge，无法跑浏览器用例');
    process.exitCode = 1;
    return;
  }
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  try {
    section('[1] 版权：点中「原创」，不误点「非原创」');
    {
      const page = await browser.newPage();
      await page.goto(fixture('ok', PAGE));
      const r = await fillCopyright(page, yiche, { option: '原创', timeoutMs: 2000 });
      ok(r.ok === true && r.found === true, '返回 ok：' + r.detail);
      ok(r.picked === '原创', '勾的是「原创」（picked=' + r.picked + '）');
      const st = await state(page);
      ok(st.picked.indexOf('原创') >= 0, '「原创」的 checked 真的回写');
      ok(st.picked.indexOf('非原创') < 0, '「非原创」没被误选');
      ok(st.picked.indexOf('是') >= 0, '「同意转发」保持默认，没被改动');
      ok(st.picked.indexOf('内容无需标注') < 0, '版权模块不越界去点内容声明');

      const before = (await state(page)).clicks;
      const r2 = await fillCopyright(page, yiche, { option: '原创', timeoutMs: 2000 });
      const after = (await state(page)).clicks;
      ok(r2.ok === true && /已是/.test(r2.detail), '幂等：' + r2.detail);
      ok(after === before, '已选中时不重复点击（' + before + ' → ' + after + '）');
      await page.close();
    }

    section('[1b] 内容没设置版权类型 → 不勾任何一项，返回 needsChoice');
    {
      const page = await browser.newPage();
      await page.goto(fixture('okb', PAGE));
      const r = await fillCopyright(page, yiche, { timeoutMs: 800 });
      ok(r.ok === false && r.needsChoice === true, '返回 needsChoice：' + r.detail);
      const st = await state(page);
      ok(st.picked.indexOf('原创') < 0, '没有替用户勾「原创」');
      const r2 = await fillCopyright(page, yiche, { option: '不存在的值', timeoutMs: 800 });
      ok(r2.needsChoice === true, '非法值同样不勾：' + r2.detail);
      await page.close();
    }

    section('[2] 内容声明：optionMap 把内部选项名映射成易车文案');
    {
      const page = await browser.newPage();
      await page.goto(fixture('ok2', PAGE));
      const r = await fillDeclaration(page, yiche, { option: '无需声明', timeoutMs: 2000 });
      ok(r.ok === true && r.found === true, 'optionMap 映射后填写成功：' + r.detail);
      ok(r.picked === '内容无需标注', '勾的是「内容无需标注」（picked=' + r.picked + '）');
      let st = await state(page);
      ok(st.picked.indexOf('内容无需标注') >= 0, 'checked 已回写');
      ok(st.picked.indexOf('原创') < 0, '没有顺手去点版权组');

      const page2 = await browser.newPage();
      await page2.goto(fixture('ok3', PAGE));
      const r2 = await fillDeclaration(page2, yiche, { option: '含有AI生成内容', timeoutMs: 2000 });
      ok(r2.ok === true && r2.picked === '含AI生成内容', '「含有AI生成内容」映射到「含AI生成内容」：' + r2.detail);
      await page2.close();
      await page.close();
    }

    section('[3] 版权 + 声明一起走 fillRequired');
    {
      const page = await browser.newPage();
      await page.goto(fixture('ok4', PAGE));
      const r = await fillRequired(page, yiche, { copyright: '原创' });
      ok(r.ok === true, 'fillRequired 返回 ok：' + r.detail);
      const r2 = await fillDeclaration(page, yiche, { option: '无需声明', timeoutMs: 2000 });
      ok(r2.ok === true, '随后声明也填上：' + r2.detail);
      const st = await state(page);
      ok(st.picked.indexOf('原创') >= 0 && st.picked.indexOf('内容无需标注') >= 0,
        '两组都已选中：' + JSON.stringify(st.picked));
      await page.close();
    }

    section('[4] 页面没有版权区 → found=false，不阻断');
    {
      const page = await browser.newPage();
      await page.goto(fixture('nocopy', PAGE_NO_COPY));
      const r = await fillCopyright(page, yiche, { option: '原创', timeoutMs: 800 });
      ok(r.found === false && r.ok === false, '判定为"没有这一项"：' + r.detail);
      ok(/未找到/.test(r.detail), '说明了原因');
      await page.close();
    }

    section('[5] 平台未配置 → 跳过');
    {
      const page = await browser.newPage();
      await page.goto(fixture('ok5', PAGE));
      const r = await fillCopyright(page, plain, { timeoutMs: 800 });
      ok(r.skipped === true && r.ok === true, '跳过且不算失败：' + r.detail);
      const d = await fillDeclaration(page, plain, { timeoutMs: 800 });
      ok(d.skipped === true && d.ok === true, '声明同样跳过：' + d.detail);
      await page.close();
    }

    section('[6] 配置锁：易车必须带上版权与内容声明');
    {
      const cfg = yiche.publish || {};
      ok(!!(cfg.required && cfg.required.copyright), 'publish.required.copyright 已配置');
      ok(cfg.required.copyright.option === undefined, '版权不再带默认值（不再替用户默认「原创」）');
      ok(!!cfg.declaration, 'publish.declaration 已配置');
      ok(cfg.declaration.container === '.content-statement-radio-group', '声明容器是 .content-statement-radio-group');
      ok(cfg.declaration.optionMap && cfg.declaration.optionMap['含有AI生成内容'] === '含AI生成内容',
        'optionMap 覆盖内部选项名到平台文案');
    }

    section('[7] 说明弹窗挡住提交 → 自动点掉「我知道了」');
    {
      const page = await browser.newPage();
      await page.goto(fixture('tip', PAGE_TIP));
      const blocked = await page.evaluate(() => {
        const btn = document.querySelector('#submit');
        const r = btn.getBoundingClientRect();
        const top = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
        return !!(top && top !== btn && !btn.contains(top));
      });
      ok(blocked === true, '夹具：提交按钮一开始确实被遮罩挡住');

      const r = await fillRequired(page, yiche, { copyright: '原创' });
      ok(r.ok === true, 'fillRequired 成功：' + r.detail);
      ok(/已关闭页面提示/.test(r.detail), '详情里说明关掉了提示');
      const after = await page.evaluate(() => {
        const btn = document.querySelector('#submit');
        const rr = btn.getBoundingClientRect();
        const top = document.elementFromPoint(Math.round(rr.x + rr.width / 2), Math.round(rr.y + rr.height / 2));
        return { closed: window.__tipClosed === 1, clickable: !!(top && (top === btn || btn.contains(top))) };
      });
      ok(after.closed === true, '弹窗已被点掉');
      ok(after.clickable === true, '提交按钮恢复可点');

      const again = await dismissTips(page);
      ok(again.skipped === true, '没有弹窗时直接跳过：' + again.detail);
      await page.close();
    }
  } finally {
    await browser.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
