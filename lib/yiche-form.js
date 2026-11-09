'use strict';
/**
 * 易车号发布页的「*版权」必选项（原创 / 非原创）
 *
 * 2026-11-04 真实账号实测（mp.yiche.com/videos/video，视频传完才渲染表单）：
 *   <div class="el-form-item">
 *     <label class="cover-title"><i>*</i>版权</label>
 *     <div class="i-right">
 *       <label class="el-radio"><span class="el-radio__input">
 *         <input type="radio" class="el-radio__original" value="0"></span>
 *         <span class="el-radio__label">原创</span></label>
 *       <label class="el-radio"><input type="radio" value="2">非原创</label>
 *     </div>
 *   </div>
 *
 * 两个坑：
 *   1. 这一组**没有 .el-radio-group 包裹**（页面上的 .el-radio-group 只有内容声明那一组），
 *      所以只能按"内部含「版权」文案 + 含 radio 的最小容器"定位，不能靠 group 类名。
 *   2. 「原创」和「非原创」是包含关系，`label:has-text("原创")` 会同时命中两个；
 *      必须按 innerText **完全相等**匹配，顺序不能当保证。
 *
 * 默认选「原创」（分发内容基本都是自己拍的；需要标非原创时在该平台配置里改 copyright.option）。
 * 任何一步失败都返回 ok:false + 人话说明，绝不抛出（不能因此让整条任务崩掉）。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OPTIONS = ['原创', '非原创'];

/* ---------------- 页面内执行（自包含） ---------------- */

function pageFindCopyright(args) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const fieldText = norm(args.fieldText || '版权');
  const option = norm(args.option || '原创');
  const labelsOf = (el) => Array.prototype.slice.call(el.querySelectorAll('label'))
    .filter((l) => l.querySelector('input[type="radio"]'));

  const blocks = Array.prototype.slice
    .call(document.querySelectorAll('.el-form-item, li, tr, section, div'))
    .filter((el) => norm(el.innerText).indexOf(fieldText) >= 0 && el.querySelector('input[type="radio"]'));
  if (!blocks.length) return { found: false, reason: 'no-field' };

  // 最短的那个 = 最贴近这一组（父级会把相邻表单项也包进来）
  blocks.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length);
  const scope = blocks[0];
  const labels = labelsOf(scope);
  const hit = labels.filter((l) => norm(l.innerText) === option)[0];
  if (!hit) {
    return { found: false, reason: 'no-option', options: labels.map((l) => norm(l.innerText)).slice(0, 8) };
  }

  const input = hit.querySelector('input[type="radio"]');
  const already = !!(input && input.checked);
  if (!already) {
    // 点 label 里的文字，别直接改 input.checked —— Vue 的 change 绑在 label 的点击链路上
    try { (hit.querySelector('.el-radio__label') || hit).click(); } catch (e) { hit.click(); }
  }
  return { found: true, already: already, picked: norm(hit.innerText), checked: input ? !!input.checked : false };
}

function pageCopyrightState(args) {  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const fieldText = norm(args.fieldText || '版权');
  const option = norm(args.option || '原创');
  const blocks = Array.prototype.slice
    .call(document.querySelectorAll('.el-form-item, li, tr, section, div'))
    .filter((el) => norm(el.innerText).indexOf(fieldText) >= 0 && el.querySelector('input[type="radio"]'));
  if (!blocks.length) return { found: false, checked: false, picked: '' };
  blocks.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length);
  const hit = Array.prototype.slice.call(blocks[0].querySelectorAll('label'))
    .filter((l) => l.querySelector('input[type="radio"]') && norm(l.innerText) === option)[0];
  if (!hit) return { found: false, checked: false, picked: '' };
  const input = hit.querySelector('input[type="radio"]');
  return { found: true, checked: !!(input && input.checked), picked: norm(hit.innerText) };
}

/* ---------------- 页面提示弹窗（会挡住提交按钮） ---------------- */

/*
 * 上传完成后易车会弹一个「亲爱的创作者：…请上传竖版 3:4 封面」的提示，
 * 外面套着 .el-dialog__wrapper + .v-modal 全屏遮罩。
 * 2026-11-04 实测：遮罩期间 elementFromPoint(提交按钮中心) 命中的是 .el-dialog__wrapper，
 * 也就是**点不到提交**（引擎会以"点击失败"退化成人工确认）。
 * 弹窗右下角是「我知道了」（.el-button 内一层 span），点掉后遮罩消失、提交可点。
 * 该提示有「近30天不再提示」勾选，所以正常只会遇到一次；但账号换了电脑/清了缓存就会重现，
 * 顺手点掉比让用户回来点更省事。
 */
function pageDismissTip() {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return false;
    const cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.05;
  };
  const wrappers = Array.prototype.slice.call(document.querySelectorAll('.el-dialog__wrapper, .el-dialog'))
    .filter(visible);
  if (!wrappers.length) return { clicked: false, open: 0 };
  for (const w of wrappers) {
    const btns = Array.prototype.slice.call(w.querySelectorAll('button, .el-button, span, div'))
      .filter((el) => el.childElementCount === 0 && /^(我知道了|知道了)$/.test(norm(el.innerText)));
    const target = btns[0];
    if (!target) continue;
    // 点按钮本体（点里面的 span 有时不触发 el-button 的 click）
    const btn = target.closest('.el-button, button') || target;
    try { btn.click(); } catch (e) { target.click(); }
    return { clicked: true, text: norm(w.innerText).replace(/我知道了|知道了/g, '').slice(0, 16), open: wrappers.length };
  }
  return { clicked: false, open: wrappers.length, texts: wrappers.map((w) => norm(w.innerText).slice(0, 20)) };
}

function pageTipsOpen() {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  return Array.prototype.slice.call(document.querySelectorAll('.v-modal, .el-dialog__wrapper')).some((el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 100 || r.height < 100) return false;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    return Array.prototype.slice.call(el.querySelectorAll('button, .el-button, span'))
      .some((b) => b.childElementCount === 0 && /^我知道了$/.test(norm(b.innerText)));
  });
}

/**
 * 关掉挡在提交按钮前的说明弹窗（没有就跳过，绝不抛错）
 * @returns {Promise<{ok:boolean, skipped?:boolean, detail:string}>}
 */
async function dismissTips(page) {
  let open = false;
  try { open = await page.evaluate(pageTipsOpen); } catch (e) { return { ok: true, skipped: true, detail: '弹窗探测失败，已跳过' }; }
  if (!open) return { ok: true, skipped: true, detail: '没有遮挡弹窗' };
  for (let i = 0; i < 4; i += 1) {
    let r = { clicked: false };
    try { r = await page.evaluate(pageDismissTip); } catch (e) { /* 忽略 */ }
    await sleep(700);
    let still = false;
    try { still = await page.evaluate(pageTipsOpen); } catch (e) { still = false; }
    if (!still) {
      return { ok: true, detail: '已关闭页面提示' + (r.text ? '「' + r.text + '…」' : '') };
    }
    if (!r.clicked && i >= 1) break;
  }
  return { ok: false, detail: '页面提示弹窗关不掉（会挡住提交按钮），需要人工确认' };
}

/* ---------------- 主流程 ---------------- */

function configOf(platform, opts) {
  const base = (platform && platform.publish && platform.publish.required && platform.publish.required.copyright) || null;
  if (!base) return null;
  /*
   * ⚠ 不再回落「原创」。
   * 「原创」是著作权层面的主动陈述，工具替用户默认勾上等于虚假声明；
   * 而且易车这组单选的选项文案是「原创 / 非原创」，用包含匹配会把
   * 「非原创」误判成「原创」，风险更高。所以只有内容里显式给了合法值才勾。
   */
  const want = opts && opts.option;
  const ok = want && OPTIONS.indexOf(String(want)) >= 0;
  return { fieldText: base.label || '版权', option: ok ? String(want) : '', explicit: !!ok };
}

/**
 * 勾选「版权：原创 / 非原创」
 * @param {import('playwright-core').Page} page
 * @param {object} platform
 * @param {{option?:string, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, found?:boolean, skipped?:boolean, picked?:string, detail:string}>}
 */
async function fillCopyright(page, platform, opts) {
  const o = opts || {};
  const cfg = configOf(platform, o);
  if (!cfg) return { ok: true, skipped: true, detail: '该平台没有版权选项（跳过）' };

  /* 内容没显式指定版权类型 → 不替用户勾。found 置 true 让它算进「未填完整」 */
  if (!cfg.explicit) {
    return {
      ok: false,
      found: true,
      skipped: false,
      needsChoice: true,
      detail: '内容未设置版权类型（原创 / 非原创），已跳过自动勾选，请人工选择后发布',
    };
  }

  const frames = typeof page.frames === 'function' ? page.frames() : [page];
  const pick = async () => {
    for (const f of frames) {
      let r = null;
      try { r = await f.evaluate(pageFindCopyright, cfg); } catch (e) { continue; }
      if (r && r.found) return { hit: r, frame: f };
    }
    return null;
  };

  let found = await pick();
  if (!found) {
    // 视频页表单要等视频解析完才挂出来，给一个短轮询窗口
    const deadline = Date.now() + Math.max(0, o.timeoutMs == null ? 8000 : o.timeoutMs);
    while (!found && Date.now() < deadline) {
      await sleep(800);
      found = await pick();
    }
  }
  if (!found) {
    return {
      ok: false,
      found: false,
      detail: '未找到「' + cfg.fieldText + '」选项（该页可能没有这一项，或页面结构变了）',
    };
  }

  // 点完等 Vue 回写 checked
  let checked = !!found.hit.checked;
  for (let i = 0; i < 8 && !checked; i += 1) {
    await sleep(300);
    try {
      const s = await found.frame.evaluate(pageCopyrightState, cfg);
      checked = !!(s && s.checked);
    } catch (e) { /* 忽略 */ }
  }

  return {
    ok: checked,
    found: true,
    picked: found.hit.picked,
    detail: !checked
      ? '点了「' + found.hit.picked + '」但状态未生效（需要人工确认）'
      : found.hit.already
        ? '已是「' + found.hit.picked + '」，无需改动'
        : '已选「' + found.hit.picked + '」',
  };
}

/**
 * 平台钩子：填完标题/正文后补齐必选项（版权；内容声明走 lib/declaration.js）
 * @returns {Promise<{ok:boolean, detail:string, items:Array}>}
 */
async function fillRequired(page, platform, content) {
  const items = [];
  // 先点掉说明弹窗：遮罩在的时候连版权单选都点不动（实测 2026-11-04）
  const tip = await dismissTips(page).catch(() => ({ ok: true, skipped: true, detail: '弹窗处理异常，已跳过' }));
  if (!tip.skipped) items.push('页面提示：' + tip.detail);
  const copy = await fillCopyright(page, platform, {
    option: content && (content.copyright || content.original),
  }).catch((e) => ({ ok: false, detail: '版权填写异常：' + String((e && e.message) || e).slice(0, 100) }));
  items.push('版权：' + copy.detail);
  return { ok: !!copy.ok && !!tip.ok, detail: items.join(' / '), items, copyright: copy, tip };
}

module.exports = { fillRequired, fillCopyright, dismissTips, OPTIONS };
