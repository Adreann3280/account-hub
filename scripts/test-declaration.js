'use strict';
/**
 * 「必选声明」自动勾选 回归测试（本地伪造页面 + 真 headless 浏览器，不碰账号、不联网）
 *
 * 覆盖 2026-11-04 的问题：搜狐号三个发布页底部都有
 *   创作声明 → *必选声明（无需声明 / 含有虚构演绎内容 / …）
 * 默认一个都不选，引擎只填标题正文，用户每次都得自己回来点一下才能发布。
 *
 * 重点验证：
 *   1) 能点中「无需声明」，且 Vue 的 checked 真的回写
 *   2) 同页还有「引用声明」组且选项文案相同 → 不能点错组
 *   3) 重复执行是幂等的（already=true，不再点）
 *   4) 页面没有这个区块 → found=false（不阻断发布）
 *   5) 平台没配 declaration → skipped
 *
 * 跑法：node scripts/test-declaration.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { fillDeclaration } = require('../lib/declaration');
const { getPlatform } = require('../lib/platforms');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-decl-'));

function radio(label, value, checked) {
  return '<label class="el-radio info-radio-label"><span class="el-radio__input">' +
    '<input type="radio" class="el-radio__original" value="' + value + '"' + (checked ? ' checked' : '') + '>' +
    '</span><span class="el-radio__label">' + label + '</span></label>';
}

// 复刻搜狐号结构：#info-source-signature 里两组单选，文案刻意撞车
const PAGE = [
  '<section id="info-source-signature"><div class="statement-row">',
  '<span class="statement-title">创作声明</span>',
  '<div class="option-item" id="required-block">',
  '  <span class="label-name"><span class="required-mark">*</span>必选声明</span>',
  '  <div role="radiogroup" class="el-radio-group info-radio">',
  radio('无需声明', 0) + radio('含有虚构演绎内容', 1) + radio('含有AI生成内容', 2),
  '  </div>',
  '</div>',
  '<div class="option-item" id="ref-block">',
  '  <span class="label-name">引用声明</span>',
  '  <div role="radiogroup" class="el-radio-group">',
  radio('无需声明', 0) + radio('有引用', 1),
  '  </div>',
  '</div>',
  '</div></section>',
  // 假的 Vue：只给被点的那个 input 置 checked，并记录点了几次
  '<script>',
  'window.__clicks=0;',
  'document.querySelectorAll("label.el-radio").forEach(function(l){',
  '  l.addEventListener("click", function(){',
  '    window.__clicks++;',
  '    var grp=l.closest(".el-radio-group");',
  '    grp.querySelectorAll("input[type=radio]").forEach(function(i){i.checked=false;});',
  '    var i=l.querySelector("input[type=radio]"); if(i) i.checked=true;',
  '  });',
  '});',
  '</script>',
].join('');

const PAGE_NO_DECL = '<div><p>上传视频</p><input type="file" accept="video/*"></div>';

function fixture(name, html) {
  const p = path.join(TMP, name + '.html');
  fs.writeFileSync(p, '<!doctype html><meta charset="utf-8"><body>' + html + '</body>', 'utf8');
  return 'file:///' + p.replace(/\\/g, '/');
}

const sohu = getPlatform('sohu');
const plain = { id: 'nosuch', name: '无声明平台' };

(async () => {
  if (!EXEC) {
    console.error('未找到 Chromium/Edge，无法跑浏览器用例');
    process.exitCode = 1;
    return;
  }
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  try {
    section('[1] 结构复刻页 → 勾中「必选声明」里的「无需声明」，且不碰「引用声明」组');
    {
      const page = await browser.newPage();
      await page.goto(fixture('ok', PAGE));
      const r = await fillDeclaration(page, sohu, { option: '无需声明', timeoutMs: 3000 });
      ok(r.ok === true && r.found === true, '返回 ok：' + r.detail);
      ok(r.picked === '无需声明', '勾的是「无需声明」');
      const st = await page.evaluate(() => ({
        required: document.querySelector('#required-block input[value="0"]').checked,
        ref: document.querySelector('#ref-block input[value="0"]').checked,
        clicks: window.__clicks,
      }));
      ok(st.required === true, '「必选声明」组的值真的被选中（Vue 状态已回写）');
      ok(st.ref === false, '「引用声明」组没有被误选');
      ok(st.clicks >= 1, '确实点到了（clicks=' + st.clicks + '，label 会透传一次给 input，属正常）');

      // 幂等：已经选中时不能再点
      const before = await page.evaluate(() => window.__clicks);
      const r2 = await fillDeclaration(page, sohu, { option: '无需声明', timeoutMs: 3000 });
      const after = await page.evaluate(() => window.__clicks);
      ok(r2.ok === true, '重复执行仍返回 ok：' + r2.detail);
      ok(after === before, '已选中时不重复点击（' + before + ' → ' + after + '）');
      ok(/已是/.test(r2.detail), '文案说明本来就是选中状态：' + r2.detail);
      await page.close();
    }

    section('[1b] 内容没设置 declaration → 绝不替用户勾，返回 needsChoice 供发布链阻断');
    {
      const page = await browser.newPage();
      await page.goto(fixture('nodecl2', PAGE));
      const r = await fillDeclaration(page, sohu, { timeoutMs: 1500 });
      ok(r.ok === false && r.needsChoice === true, '返回 needsChoice：' + r.detail);
      ok(r.found === true, 'found=true，调用方会把它算进「未填完整」');
      const clicks = await page.evaluate(() => window.__clicks);
      ok(clicks === 0, '一个单选框都没点（clicks=' + clicks + '）');
      // 非法值同样不能回落成任何默认项
      const r2 = await fillDeclaration(page, sohu, { option: '随便什么', timeoutMs: 800 });
      ok(r2.needsChoice === true, '非法选项也不勾：' + r2.detail);
      const clicks2 = await page.evaluate(() => window.__clicks);
      ok(clicks2 === 0, '非法值下仍然零点击（clicks=' + clicks2 + '）');
      await page.close();
    }

    section('[2] 页面没有「创作声明」区块 → found=false，不阻断');
    {
      const page = await browser.newPage();
      await page.goto(fixture('nodecl', PAGE_NO_DECL));
      const r = await fillDeclaration(page, sohu, { option: '无需声明', timeoutMs: 1000 });
      ok(r.found === false && r.ok === false, '判定为"没有这一项"：' + r.detail);
      await page.close();
    }

    section('[3] 平台未配置 declaration → 直接跳过');
    {
      const page = await browser.newPage();
      await page.goto(fixture('ok2', PAGE));
      const r = await fillDeclaration(page, plain, { timeoutMs: 1000 });
      ok(r.skipped === true && r.ok === true, '跳过且不算失败：' + r.detail);
      await page.close();
    }

    section('[4] 平台配置锁：搜狐号必须有必选声明配置，且不携带默认勾选项');
    {
      ok(!!(sohu.publish && sohu.publish.declaration), 'sohu.publish.declaration 已配置');
      ok(sohu.publish.declaration.container === '#info-source-signature', '容器是 #info-source-signature');
      // 关键回归：模块级与平台级都不得再有「默认勾哪个」的兜底，否则等于替用户做虚假声明
      const { PLATFORM_DEFAULTS } = require('../lib/declaration');
      ok(!PLATFORM_DEFAULTS.sohu || PLATFORM_DEFAULTS.sohu.option === undefined,
        'PLATFORM_DEFAULTS 不再带 option 默认值');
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
