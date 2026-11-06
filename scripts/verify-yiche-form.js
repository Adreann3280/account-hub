'use strict';
/**
 * 易车「*版权 / *添加内容声明」真机演练（真实账号 + 真实上传，绝不点提交）
 * 校验的是引擎真正会调的两个模块：lib/yiche-form.js 的 fillRequired、lib/declaration.js 的 fillDeclaration。
 *
 * 用法：node scripts/verify-yiche-form.js
 * 环境变量：AH_ACC_ID 指定账号（默认取最后一个易车账号）、AH_PROBE_VIDEO 指定视频
 * 注意：该账号的浏览器窗口如果正开着，profile 会被锁 → 先关掉那个窗口，或换一个账号。
 */
const path = require('path');
const fs = require('fs');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');
const { fillRequired } = require('../lib/yiche-form');
const { fillDeclaration } = require('../lib/declaration');
const { pickVideoCandidates, waitUploadStarted, watchUploadRequests } = require('../lib/publish');

const OUT = path.join(__dirname, '..', 'data', 'probe-yiche');
fs.mkdirSync(OUT, { recursive: true });

const readState = () => Array.prototype.slice.call(document.querySelectorAll('input[type=radio]')).map((el) => {
  const lab = el.closest('label');
  return { text: String(lab ? lab.innerText : '').replace(/\s+/g, '').trim(), value: el.value, checked: el.checked };
});

(async () => {
  const platform = getPlatform('yiche');
  const all = store.listAccounts().filter((a) => a.platform === 'yiche');
  const acc = process.env.AH_ACC_ID ? all.find((a) => a.id === process.env.AH_ACC_ID) : all[all.length - 1];
  if (!acc) { console.log('没有易车账号，跳过真机演练'); process.exit(0); }
  let opened = null;
  try {
    opened = await browser.open(acc, { headless: true, newPage: true, url: platform.publish.url });
    const page = opened.page;
    await page.waitForTimeout(6000);
    console.log('账号:', acc.id, '｜URL:', page.url());

    const video = process.env.AH_PROBE_VIDEO || 'C:/Users/79869/Downloads/broll_01_kid_alone_classroom.mp4';
    const probe = watchUploadRequests(page);
    let uploaded = false;
    for (const cand of await pickVideoCandidates(page, platform.publish.selectors.video)) {
      await cand.locator.setInputFiles(video, { timeout: 60000 }).catch((e) => console.log('  setInputFiles:', e.message.slice(0, 80)));
      const started = await waitUploadStarted(page, path.basename(video), 20000, probe);
      if (started.ok) { uploaded = true; break; }
    }
    probe.stop();
    console.log('视频上传:', uploaded ? '已开始接收' : '未开始（表单可能不出现）');
    for (let i = 0; i < 12; i += 1) {
      await page.waitForTimeout(3000);
      if (await page.evaluate(() => /版权/.test(document.body.innerText))) break;
    }
    console.log('表单前状态:', JSON.stringify((await page.evaluate(readState)).filter((r) => r.checked)));

    const copy = await fillRequired(page, platform, {});
    console.log('fillRequired →', copy.ok ? 'OK' : 'FAIL', '|', copy.detail);
    const decl = await fillDeclaration(page, platform, { timeoutMs: 8000 });
    console.log('fillDeclaration →', decl.ok ? 'OK' : 'FAIL', '|', decl.detail);

    const after = await page.evaluate(readState);
    console.log('表单后状态:', JSON.stringify(after.filter((r) => r.checked)));
    const hasOriginal = after.some((r) => r.text === '原创' && r.checked);
    const hasDecl = after.some((r) => r.text === '内容无需标注' && r.checked);

    // 幂等：再跑一遍不应该再点
    const copy2 = await fillRequired(page, platform, {});
    const decl2 = await fillDeclaration(page, platform, { timeoutMs: 3000 });
    console.log('幂等 fillRequired →', copy2.detail);
    console.log('幂等 fillDeclaration →', decl2.detail);

    const shot = path.join(OUT, 'yiche-form-filled.png');
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    console.log('截图:', shot);
    console.log(copy.ok && decl.ok && hasOriginal && hasDecl ? 'PASS: 版权与内容声明均已自动勾选' : 'FAIL: 仍有必选项没填上');
  } catch (e) {
    console.log('ERR ' + String((e && e.message) || e).slice(0, 300));
  } finally {
    if (opened && !opened.reused) await browser.close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
