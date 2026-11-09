'use strict';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { parseArticleBlocks } = require('./article-layout');

const EDITORS = '.ql-container,.tox-tinymce,.mce-tinymce,.edui-editor,.editor-container,.article-editor,.rich-editor,.RichText,.DraftEditor-root,.ProseMirror';
const TOOLBARS = '.ql-toolbar,.tox-toolbar,.mce-toolbar,.edui-toolbar,[role="toolbar"],.editor-toolbar,.toolbar';
const TRIGGERS = 'button.ql-image,.edui-for-insertimage,[data-command="image"],[data-command="insertimage"],[data-mce-command="mceImage"],[title*="图片"],[aria-label*="图片"],[title*="image" i],[aria-label*="image" i]';

function frames(page) { return typeof page.frames === 'function' ? page.frames() : [page]; }

async function findArticleBody(page, selectors = []) {
  for (const selector of selectors.concat(['body[contenteditable="true"]'])) {
    for (const frame of frames(page)) {
      const all = frame.locator(selector);
      for (let i = 0, count = await all.count(); i < count; i++) {
        const loc = all.nth(i);
        if (await loc.isVisible().catch(() => false)) return loc;
      }
    }
  }
  return null;
}

// The scope travels to a parent toolbar when the body lives in an iframe.
async function markEditor(page, body, token) {
  await body.evaluate((el, value) => el.setAttribute('data-ah-article-target', value), token);
  for (const frame of frames(page)) {
    if (await frame.locator('[data-ah-article-target="' + token + '"]').count()) {
      if (typeof frame.frameElement === 'function' && frame !== page.mainFrame()) {
        const iframe = await frame.frameElement();
        await iframe.evaluate((el, value) => el.setAttribute('data-ah-article-target', value), token);
        await iframe.dispose();
      }
      break;
    }
  }
}

async function related(loc, token, { trigger = false, allowDialog = false } = {}) {
  return loc.evaluate((el, args) => {
    const bad = /封面|头像|背景|cover|thumbnail|poster|avatar|banner|video|视频/i;
    const target = el.ownerDocument.querySelector('[data-ah-article-target="' + args.token + '"]');
    let root = target && (target.closest(args.editors) || target.parentElement);
    const hasOtherEditor = container => Array.from(container.querySelectorAll('[contenteditable="true"],iframe'))
      .some(editor => editor !== target && !target.contains(editor) && !editor.contains(target));
    // ProseMirror/Quill commonly put the toolbar next to the editable node or
    // its container. Accept only their immediate, unambiguous editor wrapper.
    if (root && root.parentElement && !root.parentElement.matches('body,html,form') &&
        root.parentElement.querySelector(args.toolbars) &&
        !hasOtherEditor(root.parentElement)) root = root.parentElement;
    if (root && (root.matches('body,html,form') || hasOtherEditor(root))) root = null;
    const label = node => [node.id, node.className, node.getAttribute('name'), node.getAttribute('title'), node.getAttribute('aria-label')].join(' ');
    let node = el;
    while (node && node !== root && node !== el.ownerDocument.body) {
      if (bad.test(label(node))) return false;
      if (node.tagName === 'LABEL' && bad.test(node.textContent || '')) return false;
      node = node.parentElement;
    }
    if (bad.test(label(el))) return false;
    const dialog = el.closest('[role="dialog"],.el-dialog,.modal,.edui-dialog');
    const inDialog = args.allowDialog && dialog && dialog.getClientRects().length &&
      /图片|图像|image|插图/i.test(dialog.textContent || '') && !bad.test(dialog.textContent || '');
    if (!inDialog && (!root || !root.contains(el))) return false;
    if (args.trigger) return !!el.closest(args.toolbars) && !bad.test(el.textContent || '');
    const accept = (el.getAttribute('accept') || '').toLowerCase();
    if (/video|audio/.test(accept)) return false;
    return /image|\.(?:png|jpe?g|gif|webp|bmp|avif)/.test(accept) ||
      /image|picture|图片|插图/i.test(label(el) + ' ' + (el.closest(args.toolbars) ? 'image' : ''));
  }, { token, trigger, allowDialog, editors: EDITORS, toolbars: TOOLBARS }).catch(() => false);
}

async function findInput(page, token, allowDialog = false) {
  const candidates = [];
  for (const frame of frames(page)) {
    const all = frame.locator('input[type="file"]');
    for (let i = 0, count = await all.count(); i < count; i++) {
      const loc = all.nth(i);
      if (await related(loc, token, { allowDialog })) candidates.push(loc);
    }
  }
  // An ambiguous input can be a cover picker. Never silently choose the first.
  return candidates.length === 1 ? candidates[0] : null;
}

async function findTrigger(page, token) {
  for (const frame of frames(page)) {
    const all = frame.locator(TRIGGERS);
    for (let i = 0, count = await all.count(); i < count; i++) {
      const loc = all.nth(i);
      if (await loc.isVisible().catch(() => false) && await related(loc, token, { trigger: true })) return loc;
    }
  }
  return null;
}

async function bodyImages(body) {
  return body.evaluate(el => Array.from(el.querySelectorAll('img')).map(img => ({
    src: img.getAttribute('src') || '', ready: img.complete && img.naturalWidth > 0,
  })));
}

async function verifyArticleImages(body, snapshot, layout) {
  try {
    const current = await bodyImages(body);
    let ok = Array.isArray(snapshot) && (snapshot.length > 0 || !!layout) && current.length === snapshot.length &&
      snapshot.every((src, i) => current[i].src === src && current[i].ready && !/^(?:blob:|data:)/i.test(src));
    if (ok && layout) {
      const actual = await body.evaluate(el => {
        let text = ''; const prefixes = [], formatting = [];
        const marks = node => {
          let flags = 0;
          const style = el.ownerDocument.defaultView.getComputedStyle(node.parentElement);
          if (style.fontWeight === 'bold' || Number(style.fontWeight) >= 600) flags |= 1;
          if (/italic|oblique/.test(style.fontStyle)) flags |= 4;
          for (let parent = node.parentElement; parent && el.contains(parent); parent = parent.parentElement) {
            const line = el.ownerDocument.defaultView.getComputedStyle(parent).textDecorationLine;
            if (line.includes('underline')) flags |= 2;
            if (line.includes('line-through')) flags |= 8;
          }
          return flags;
        };
        function visit(node) {
          if (node.nodeType === 3) {
            const value = node.textContent.replace(/\s/g, '');
            if (value) formatting.push({ start: text.length, end: text.length + value.length, flags: marks(node) });
            text += value; return;
          }
          if (node.nodeType !== 1 || node.matches('button,script,style,[aria-hidden="true"],.ql-ui')) return;
          if (node.tagName === 'IMG') { prefixes.push(text); return; }
          for (const child of node.childNodes) visit(child);
        }
        for (const child of el.childNodes) visit(child);
        return { text, prefixes, formatting };
      });
      ok = actual.text === layout.text && actual.prefixes.length === layout.prefixes.length &&
        actual.prefixes.every((prefix, i) => prefix === layout.prefixes[i]);
      if (ok && Array.isArray(layout.formatting)) {
        ok = layout.formatting.every(expected => actual.formatting
          .filter(run => run.end > expected.start && run.start < expected.end)
          .every(run => (run.flags & expected.flags) === expected.flags));
      }
    }
    return { ok, actualCount: current.length, detail: ok ? '正文图片数量、顺序及加载状态复核通过' :
      '正文图片或文字格式在上传后被移除、替换、重排、偏离原文位置或加载失败，请在平台内检查并补齐图文；已阻止提交' };
  } catch (error) {
    return { ok: false, actualCount: 0, detail: '无法复核正文图片：' + String(error.message || error).slice(0, 120) + '；已阻止提交' };
  }
}

function prepareArticleBlocks(blocks, images, desc, adaptedDesc) {
  const invalid = detail => ({ ok: false, detail: detail + '；已阻止提交，请检查或重新导入图文' });
  let result;
  try { result = parseArticleBlocks(blocks, images, desc); }
  catch (error) { return invalid(error.message); }
  if (!result || !result.length) return invalid('文章图文结构为空');
  const original = String(desc || '').replace(/\r\n?/g, '\n').trim();
  const adapted = String(adaptedDesc || '').replace(/\r\n?/g, '\n').trim();
  if (!adapted.startsWith(original)) return invalid('平台正文限制导致原文截断或改写，无法可靠保留图片位置');
  for (const block of result) if (block.type === 'text') { block.text = block.text.trimStart(); if (block.text) break; }
  for (const block of result.slice().reverse()) if (block.type === 'text') { block.text = block.text.trimEnd(); if (block.text) break; }
  if (adapted.length > original.length) result.push({ type: 'text', text: adapted.slice(original.length) });
  let text = ''; const prefixes = [];
  for (const block of result) {
    if (block.type === 'text') text += block.text;
    else prefixes.push(text.replace(/\s/g, ''));
  }
  return { ok: true, blocks: result, text, layout: { text: text.replace(/\s/g, ''), prefixes } };
}

async function fillArticleBlocks(page, body, plan, images, options = {}) {
  let inserted = 0, snapshot = [];
  try {
    if (!body) return { ok: false, inserted, detail: '未找到可写入图文的正文编辑器；已阻止提交' };
    const rich = plan.blocks.some(block => block.type === 'text' && block.html);
    if ((images.length || rich) && !await body.evaluate(el => el.isContentEditable)) {
      return { ok: false, inserted, detail: '当前正文不是富文本编辑器，无法保留文章格式及配图位置；已阻止提交' };
    }
    const layout = { ...plan.layout };
    if (rich) layout.formatting = await body.evaluate((el, blocks) => {
      let position = 0; const runs = [];
      function visit(node, inherited = 0) {
        if (node.nodeType === 3) {
          const length = node.textContent.replace(/\s/g, '').length;
          if (length && inherited) runs.push({ start: position, end: position + length, flags: inherited });
          position += length; return;
        }
        let flags = inherited;
        if (node.nodeType === 1) {
          if (/^(?:B|STRONG|H[1-6])$/.test(node.tagName)) flags |= 1;
          if (node.tagName === 'U') flags |= 2;
          if (/^(?:I|EM)$/.test(node.tagName)) flags |= 4;
          if (/^(?:S|STRIKE|DEL)$/.test(node.tagName)) flags |= 8;
          const style = node.style;
          if (style.fontWeight) flags = /bold/.test(style.fontWeight) || Number(style.fontWeight) >= 600 ? flags | 1 : flags & ~1;
          if (style.fontStyle) flags = /italic|oblique/.test(style.fontStyle) ? flags | 4 : flags & ~4;
          if (/underline/.test(style.textDecoration + ' ' + style.textDecorationLine)) flags |= 2;
          if (/line-through/.test(style.textDecoration + ' ' + style.textDecorationLine)) flags |= 8;
        }
        for (const child of node.childNodes) visit(child, flags);
      }
      for (const block of blocks) if (block.type === 'text') {
        if (block.html) {
          const template = el.ownerDocument.createElement('template'); template.innerHTML = block.html;
          visit(template.content);
        } else position += block.text.replace(/\s/g, '').length;
      }
      return runs;
    }, plan.blocks);
    await body.fill('');
    if (!images.length && !rich) await body.fill(plan.text);
    else for (const block of plan.blocks) {
      if (block.type === 'text') {
        if (block.html) {
          await moveToEnd(body);
          const applied = await body.evaluate((el, html) => el.ownerDocument.execCommand('insertHTML', false, html), block.html);
          if (!applied) return { ok: false, inserted, detail: '平台编辑器未接受文章格式，请在平台内检查；已阻止提交' };
        } else if (block.text) { await moveToEnd(body); await body.page().keyboard.insertText(block.text); }
      } else {
        const uploaded = await insertArticleImages(page, body, [images[block.imageIndex]], options);
        if (!uploaded.ok) return { ...uploaded, inserted, detail: '保留图文顺序失败：' + uploaded.detail };
        inserted++; snapshot = uploaded.snapshot;
      }
    }
    const verified = await verifyArticleImages(body, snapshot, layout);
    if (!verified.ok) return { ...verified, inserted };
    return { ok: true, inserted, snapshot, layout,
      detail: (rich ? '已保留文章格式并按原文位置写入正文' : '已按原文位置写入正文') + '，插入、加载 ' + inserted + ' 张图片' };
  } catch (error) {
    return { ok: false, inserted, detail: '保留图文顺序失败：' + String(error.message || error).slice(0, 160) + '；已阻止提交' };
  }
}

async function moveToEnd(body) {
  await body.evaluate(el => {
    el.focus();
    const range = el.ownerDocument.createRange(); range.selectNodeContents(el); range.collapse(false);
    const selection = el.ownerDocument.defaultView.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
}

async function confirmImageDialog(input) {
  const dialog = input.locator('xpath=ancestor::*[@role="dialog" or contains(concat(" ", normalize-space(@class), " "), " el-dialog ") or contains(concat(" ", normalize-space(@class), " "), " modal ") or contains(concat(" ", normalize-space(@class), " "), " edui-dialog ")][1]');
  if (!await dialog.count() || !await dialog.isVisible().catch(() => false)) return;
  const buttons = dialog.getByRole('button', { name: /^(?:插入(?:图片)?|确定|确认|完成)$/ });
  if (await buttons.count() === 1) await buttons.click({ timeout: 15000 });
}

async function insertArticleImages(page, body, images, options = {}) {
  const files = Array.isArray(images) ? images : [];
  if (!files.length) return { ok: true, inserted: 0, detail: '无正文图片' };
  if (files.length > 20) return { ok: false, inserted: 0, detail: '正文图片最多 20 张，已阻止提交' };
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || !fs.existsSync(file.path) || !fs.statSync(file.path).isFile()) {
      return { ok: false, inserted: 0, detail: '正文图片不存在或已被清理：' + String(file && (file.name || file.path) || '未知图片') };
    }
  }
  if (!body || !await body.evaluate(el => el.isContentEditable).catch(() => false)) {
    return { ok: false, inserted: 0, detail: '当前正文不是可插图的富文本编辑器，请在平台内手动补图；已阻止提交' };
  }
  const token = randomUUID(), timeoutMs = options.timeoutMs || 45000;
  let inserted = 0;
  try {
    await markEditor(page, body, token);
    for (const file of files) {
      await moveToEnd(body);
      const before = await bodyImages(body);
      let input = await findInput(page, token);
      if (input) await input.setInputFiles(file.path, { timeout: 30000 });
      else {
        const trigger = await findTrigger(page, token);
        if (!trigger) return { ok: false, inserted, detail: '未找到正文插图入口（封面上传框不会用于正文），请在平台内手动补图；已阻止提交' };
        const chooserTask = page.waitForEvent('filechooser', { timeout: 1500 }).catch(() => null);
        await trigger.click({ timeout: 5000 });
        const chooser = await chooserTask;
        if (chooser) await chooser.setFiles(file.path, { timeout: 30000 });
        else {
          input = await findInput(page, token, true);
          if (!input) return { ok: false, inserted, detail: '图片工具栏已打开，但未找到明确的正文图片上传框；已阻止提交' };
          await input.setInputFiles(file.path, { timeout: 30000 });
        }
      }
      if (input) await confirmImageDialog(input);
      const started = Date.now();
      let ready = false;
      while (Date.now() - started < timeoutMs) {
        const current = await bodyImages(body);
        const added = current.slice(before.length);
        if (current.length > before.length && before.every((img, i) => current[i].src === img.src) &&
            added.length && added.every(img => img.ready && img.src && !/^(?:blob:|data:)/i.test(img.src))) {
          ready = true; break;
        }
        await page.waitForTimeout(250);
      }
      if (!ready) return { ok: false, inserted, detail: '第 ' + (inserted + 1) + ' 张正文图片未确认上传完成或未插入正文，请检查平台编辑器；已阻止提交' };
      inserted++;
    }
    return { ok: true, inserted, snapshot: (await bodyImages(body)).map(img => img.src),
      detail: '已按所选顺序在正文末尾插入并确认加载 ' + inserted + ' 张图片' };
  } catch (error) {
    return { ok: false, inserted, detail: '正文插图失败：' + String(error.message || error).slice(0, 180) + '；已阻止提交' };
  } finally {
    for (const frame of frames(page)) {
      await frame.locator('[data-ah-article-target="' + token + '"]').evaluateAll(elements => elements.forEach(el => el.removeAttribute('data-ah-article-target'))).catch(() => {});
    }
  }
}

module.exports = { findArticleBody, insertArticleImages, verifyArticleImages, prepareArticleBlocks, fillArticleBlocks };
