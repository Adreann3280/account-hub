'use strict';
/**
 * 微博视频发布页的「必选项」填写
 *
 * 2026-11-04 真实账号实测（weibo.com/upload/channel，拖拽上传后展开的编辑表单）：
 *   类型*      原创 / 二创（woo-radio-input 单选，**默认一个都不选**）
 *   内容声明*  自定义下拉（.wbpro-select）→ 选项 + 「确定」，默认「请进行内容声明（必填）」
 *   分类       请选择合适的频道（无 *，非必填）
 * 这三项不填，点「发布」会被平台拦下，所以填完标题正文后要顺手补齐。
 *
 * 只做"补齐"，不动别的字段：
 *   - 类型默认选「原创」（绝大多数分发内容是自己拍的；二创内容请在该平台微调里改）
 *   - 内容声明按 content.declaration 映射，默认「无需声明」→「我的内容无需声明」
 * 任何一步失败都返回 ok:false + 人话说明，绝不抛出（不能因此让整条任务崩掉）。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 内容声明：平台文案与本项目内部选项的映射（平台侧文案以实测为准） */
const DECLARATION_TEXT = {
  无需声明: '我的内容无需声明',
  内容为转载: '内容为转载',
  含有AI生成内容: '含AI生成内容',
  含有虚构演绎内容: '含虚构演绎内容',
  内容为个人观点: '个人观点，仅供参考',
  含有营销信息: '内容含营销信息',
};

/** 在页面里找「内容声明」区块里的下拉触发器，返回它在 .wbpro-select 列表中的下标 */
function findDeclarationTrigger() {
  const blocks = Array.prototype.slice
    .call(document.querySelectorAll('div'))
    .filter((el) => /内容声明/.test(String(el.innerText || '')) && el.querySelector('.wbpro-select'));
  if (!blocks.length) return -1;
  blocks.sort((a, b) => String(a.innerText).length - String(b.innerText).length);
  const trigger = blocks[0].querySelector('.wbpro-select');
  if (!trigger) return -1;
  return Array.prototype.slice.call(document.querySelectorAll('.wbpro-select')).indexOf(trigger);
}

/** 读类型单选的状态 */
function readTypeState() {
  const radios = Array.prototype.slice.call(document.querySelectorAll('.woo-radio-input'));
  const picked = radios.filter((r) => r.checked).length;
  return { total: radios.length, picked, labels: radios.length };
}

/** 内容声明当前文案（用于判断是否已选过） */
function readDeclarationText() {
  const blocks = Array.prototype.slice
    .call(document.querySelectorAll('div'))
    .filter((el) => /内容声明/.test(String(el.innerText || '')) && el.querySelector('.wbpro-select'));
  if (!blocks.length) return '';
  blocks.sort((a, b) => String(a.innerText).length - String(b.innerText).length);
  const trigger = blocks[0].querySelector('.wbpro-select');
  return trigger ? String(trigger.innerText || '').replace(/\s+/g, ' ').trim() : '';
}

/**
 * 补「原创/二创」
 * @returns {Promise<{ok:boolean, detail:string, skipped?:boolean}>}
 */
async function fillType(page, platform) {
  const cfg = (platform.publish && platform.publish.required) || {};
  const want = cfg.typeLabel || '原创';
  const state = await page.evaluate(readTypeState).catch(() => null);
  if (!state || !state.total) return { ok: true, skipped: true, detail: '该页没有类型单选（跳过）' };
  if (state.picked > 0) return { ok: true, detail: '类型已选，无需改动' };

  const label = page.locator('label', { hasText: want }).first();
  if (!(await label.count().catch(() => 0))) {
    return { ok: false, detail: '未找到类型「' + want + '」选项' };
  }
  await label.click({ timeout: 8000 }).catch(() => {});
  for (let i = 0; i < 10; i += 1) {
    await sleep(300);
    const now = await page.evaluate(readTypeState).catch(() => null);
    if (now && now.picked > 0) return { ok: true, detail: '已选类型「' + want + '」' };
  }
  return { ok: false, detail: '点了类型「' + want + '」但状态未生效' };
}

/**
 * 补「内容声明」（自定义下拉：点开 → 选一项 → 确定）
 * @param {import('playwright-core').Page} page
 * @param {object} platform
 * @param {{option?:string}} [opts]
 */
async function fillDeclaration(page, platform, opts = {}) {
  const cfg = (platform.publish && platform.publish.required && platform.publish.required.declaration) || null;
  if (!cfg) return { ok: true, skipped: true, detail: '该平台没有内容声明项（跳过）' };

  const before = await page.evaluate(readDeclarationText).catch(() => '');
  if (!before) return { ok: true, skipped: true, detail: '页面上没有内容声明区（跳过）' };
  if (!/请进行内容声明|请选择/.test(before)) return { ok: true, detail: '内容声明已选（' + before + '）' };

  const wanted = DECLARATION_TEXT[opts.option] || DECLARATION_TEXT['无需声明'];
  const idx = await page.evaluate(findDeclarationTrigger).catch(() => -1);
  if (idx < 0) return { ok: false, detail: '未定位到内容声明下拉' };

  await page.locator('.wbpro-select').nth(idx).click({ timeout: 8000 }).catch(() => {});
  await sleep(900);

  const option = page.getByText(wanted, { exact: true }).first();
  if (!(await option.count().catch(() => 0))) {
    await page.keyboard.press('Escape').catch(() => {});
    return { ok: false, detail: '下拉已展开但没有「' + wanted + '」选项' };
  }
  await option.click({ timeout: 8000 }).catch(() => {});
  await sleep(500);
  // 多选下拉需要点「确定」落地
  const confirm = page.getByText(cfg.confirm || '确定', { exact: true }).first();
  if (await confirm.count().catch(() => 0)) {
    await confirm.click({ timeout: 8000 }).catch(() => {});
  }
  await sleep(700);

  const after = await page.evaluate(readDeclarationText).catch(() => '');
  if (after && !/请进行内容声明|请选择/.test(after)) {
    return { ok: true, detail: '内容声明已选「' + after + '」', picked: after };
  }
  return { ok: false, detail: '选了「' + wanted + '」但下拉仍显示「' + (after || '未知') + '」' };
}

/**
 * 平台钩子：填完标题/正文后补齐必选项
 * @returns {Promise<{ok:boolean, detail:string, items:Array}>}
 */
async function fillRequired(page, platform, content) {
  const items = [];
  const type = await fillType(page, platform).catch((e) => ({ ok: false, detail: '类型填写异常：' + e.message }));
  items.push('类型：' + type.detail);
  const decl = await fillDeclaration(page, platform, {
    option: content && content.declaration,
  }).catch((e) => ({ ok: false, detail: '内容声明填写异常：' + e.message }));
  items.push('内容声明：' + decl.detail);

  const ok = !!type.ok && !!decl.ok;
  return { ok, detail: items.join(' / '), items, type, decl };
}

module.exports = { fillRequired, fillType, fillDeclaration, DECLARATION_TEXT };
