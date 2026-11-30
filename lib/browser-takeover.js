'use strict';

// Snapshot recovery supports historical headless sessions. Current virtual
// display sessions retain their live page and move directly to the main display.
async function snapshot(page) {
  const frames = [];
  for (const frame of page.frames()) {
    frames.push(await frame.evaluate(() => {
      const fields = [];
      const css = el => {
        if (el === document.body) return 'body';
        if (el.id) return '#' + CSS.escape(el.id);
        const parts = [];
        for (let node = el; node && node !== document.body; node = node.parentElement) {
          const siblings = [...node.parentElement.children].filter(e => e.tagName === node.tagName);
          parts.unshift(node.tagName.toLowerCase() + ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')');
        }
        return 'body > ' + parts.join(' > ');
      };
      for (const el of document.querySelectorAll('textarea,[contenteditable="true"],input[placeholder*="标题"],input[placeholder*="文案"]')) {
        if (!el.getClientRects().length || el.matches('[type="password"],[type="file"]') || el.parentElement?.closest('[contenteditable="true"]')) continue;
        const rich = el.isContentEditable, value = rich ? el.innerHTML : el.value;
        if (value && value.length <= 2 * 1024 * 1024) fields.push({ selector: css(el), rich, value });
      }
      return { url: location.href, fields, storage: Object.fromEntries(Object.entries(sessionStorage)) };
    }));
  }
  return { url: page.url(), frames };
}

async function restore(page, saved) {
  let restored = 0, skipped = 0;
  await page.addInitScript(frames => {
    for (const f of frames) if (f.url === location.href) {
      for (const [key, value] of Object.entries(f.storage)) sessionStorage.setItem(key, value);
    }
  }, saved.frames);
  await page.goto(saved.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // Editors often mount after the document's DOMContentLoaded event.
  for (const f of saved.frames) for (const field of f.fields) {
    let target = null;
    const deadline = Date.now() + 5000;
    do {
      const frame = page.frames().find(frame => frame.url() === f.url);
      if (frame) {
        const loc = frame.locator(field.selector);
        if (await loc.count().catch(() => 0) === 1 && await loc.isVisible().catch(() => false)) target = loc;
      }
      if (!target) await page.waitForTimeout(200);
    } while (!target && Date.now() < deadline);
    if (!target) { skipped++; continue; }
    const current = await target.evaluate(el => el.isContentEditable ? el.innerHTML : el.value);
    // Prefer the platform's saved draft over an old in-memory snapshot.
    if (current === field.value) continue;
    const empty = await target.evaluate(el => el.isContentEditable ? !el.textContent.trim() && !el.querySelector('img,video') : !el.value);
    if (!empty) { skipped++; continue; }
    if (field.rich) {
      const { ARTICLE_HTML_OPTIONS } = require('./article-format');
      const html = require('sanitize-html')(field.value, { ...ARTICLE_HTML_OPTIONS,
        allowedTags: [...ARTICLE_HTML_OPTIONS.allowedTags, 'img'],
        allowedAttributes: { ...ARTICLE_HTML_OPTIONS.allowedAttributes, img: ['src', 'alt', 'width', 'height'] },
        allowedSchemesByTag: { img: ['http', 'https'] } });
      if (/<img\b[^>]*src\s*=\s*["']?(?:blob:|data:)/i.test(field.value)) skipped++;
      const ok = await target.evaluate((el, html) => {
        el.focus();
        const range = document.createRange(); range.selectNodeContents(el);
        const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
        return document.execCommand('insertHTML', false, html);
      }, html);
      if (ok) restored++; else skipped++;
    } else { await target.fill(field.value); restored++; }
  }
  return { restored, skipped };
}

function createService({ browser, store, getPlatform, control = require('./task-control') }) {
  const busy = new Set();
  async function takeover(jobId, accountId) {
    const job = store.getJob(jobId), item = job?.items?.find(i => i.accountId === accountId);
    if (!item) throw Object.assign(new Error('任务或账号条目不存在'), { status: 404 });
    const acc = store.getAccount(accountId);
    if (!acc) throw Object.assign(new Error('账号已删除'), { status: 404 });
    const platform = getPlatform(acc.platform);
    if (platform?.engine === 'xccqc-api') throw Object.assign(new Error('该平台通过接口发布，没有浏览器窗口可接管'), { status: 409 });
    if (busy.has(accountId)) throw Object.assign(new Error('正在打开接管窗口，请稍候'), { status: 409 });
    const other = (store.load().jobs || []).find(j => (j.id !== jobId) && j.items?.some(i => i.accountId === accountId && i.status === 'running'));
    if (other) throw Object.assign(new Error('该账号正在执行另一项任务，请从那项任务接管'), { status: 409 });
    busy.add(accountId);
    let held = false;
    try {
      control.hold(jobId, accountId); held = true;
      const current = browser.sessions.get(accountId);
      // 登录态探针页（lib/login-ui.js）不是用户的工作页面：接管时既不该把它调到前台，
      // 也不该把它当成"用户的页面"快照恢复。
      const pages = current?.context.pages().filter(p => !p.isClosed() && !p.accountHubProbe) || [];
      const tagged = [...pages].reverse().find(p => p.accountHubTask?.jobId === jobId);
      const selected = tagged || pages.find(p => !p.accountHubTask && /^https?:/.test(p.url()));
      if (current && !current.headless && selected && control.supportsInPlace(current.context)) {
        mark({ detail: '正在停止自动操作并将当前窗口调到前台', actualMode: 'headed' }, 'opening');
        await control.quiesce(accountId);
        await selected.mouse.up().catch(() => {});
        await browser.showPage(accountId, selected);
        current.context.on('close', () => control.release(jobId, accountId));
        const result = { ok: true, actualMode: 'headed', windowPlacement: selected.accountHubDisplay, reused: true, preserved: true, restored: 0, skipped: 0,
          detail: '当前窗口已调到前台，上传和编辑状态已保留，自动操作已停止，由你继续处理' };
        mark(result); return result;
      }
      // Stop automatic writes before snapshotting; closing the old context
      // aborts its outstanding Playwright actions. Cancelled scopes cannot open
      // or close a replacement browser or overwrite the manual result later.
      mark({ detail: '正在停止自动操作并打开可见浏览器', actualMode: item.actualMode || '' }, 'opening');
      if (pages.length > 12) throw Object.assign(new Error('该账号页面过多，请先关闭不需要的后台页面后接管'), { status: 409 });
      const saved = [];
      for (const page of pages) if (/^https?:/.test(page.url())) saved.push({ page, state: await snapshot(page) });
      // Session cookies are not persisted by Chromium on a normal restart.
      // Keep them in memory only and restore into this same account's context.
      const cookies = current ? await current.context.cookies() : [];
      if (current) await browser.close(accountId, { force: true });
      const fallback = job.contentType === 'article' ? platform?.publish?.article?.url : platform?.publish?.url;
      const opened = await browser.open(acc, { headless: false, manualAccess: true, bringToFront: true });
      if (cookies.length) await opened.context.addCookies(cookies);
      let target = opened.page, restored = 0, skipped = 0;
      if (saved.length) {
        for (let i = 0; i < saved.length; i++) {
          const page = i ? await opened.context.newPage() : opened.page;
          try { const r = await restore(page, saved[i].state); restored += r.restored; skipped += r.skipped; }
          catch (_) { skipped++; }
          if (saved[i].page === selected) target = page;
        }
      }
      if (!selected || !saved.length) {
        if (saved.length) target = await opened.context.newPage();
        await target.goto(fallback || platform.homeUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      target.accountHubTask = { jobId, accountId };
      await target.bringToFront();
      opened.context.on('close', () => control.release(jobId, accountId));
      const detail = (saved.length ? '已切换为可见窗口，登录环境和页面地址已保留' : '原后台页面已回收，已打开该账号的发布页') +
        (restored ? '；已恢复 ' + restored + ' 处编辑内容' : '') +
        (skipped ? '；有 ' + skipped + ' 处内容需人工核对' : '') + '。请核对内容和上传状态后继续操作';
      const result = { ok: true, actualMode: 'headed', windowPlacement: target.accountHubDisplay, reused: false, restored, skipped, detail };
      mark(result); return result;
    } catch (error) {
      if (held) {
        control.release(jobId, accountId);
        store.updateJobItem(jobId, accountId, { ...(['success', 'skipped'].includes(item.status) ? {} : {
          status: 'need_confirm', executionStatus: 'blocked', message: '接管未完成：' + error.message }),
          manualTakeover: { state: 'error', at: new Date().toISOString(), error: error.message } });
      }
      throw error;
    } finally { busy.delete(accountId); }
    function mark(result, state = 'active') {
      const settled = ['success', 'skipped'].includes(item.status);
      store.updateJobItem(jobId, accountId, { ...(settled ? {} : { status: 'need_confirm', executionStatus: 'blocked', message: result.detail }),
        actualMode: result.actualMode, windowPlacement: result.windowPlacement,
        manualTakeover: { state, at: new Date().toISOString(), detail: result.detail } });
      store.flush?.();
    }
  }
  return { takeover };
}
module.exports = { createService, snapshot, restore };
