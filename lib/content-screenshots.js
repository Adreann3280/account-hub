'use strict';
/** Read-only evidence from the owning account's creator backend. Never guesses detail URLs. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { abortable, boundedCleanup, riskResult } = require('./collect-policy');

// Runs in the page: identity must belong to a single bounded work row with numeric metrics.
function inspectWorkRow(identity) {
  const clean = value => String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const visible = el => {
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const title = clean(identity.title);
  const text = clean(document.body?.innerText);
  const dialogs = [...document.querySelectorAll('[role="dialog"],.ant-modal,.el-dialog')].filter(visible);
  const blockingText = dialogs.map(el => clean(el.innerText)).join(' ');
  const smallPage = text.length < 700 ? (title ? text.split(title).join(' ') : text) : '';
  if (/验证码|滑块|安全验证|访问频繁|操作频繁|访问受限|captcha|too many requests/i.test(blockingText + ' ' + smallPage) ||
      [...document.querySelectorAll('iframe[src]')].some(el => visible(el) && /captcha|challenge|verify/i.test(el.src))) {
    return { blocked: 'risk' };
  }
  if (/\/login(?:\.html?)?(?:[/?#]|$)|\/passport(?:[/?#]|$)|\/auth\/page\/login/i.test(location.href) ||
      [...document.querySelectorAll('input[type="password"]')].some(visible) ||
      /扫码登录|请先登录|登录已过期|登录失效|登录后查看|登录后使用|重新登录/.test(blockingText + ' ' + smallPage)) {
    return { blocked: 'login' };
  }
  const strongId = /^[A-Za-z0-9_-]{4,}$/.test(identity.extId || '') && clean(identity.extId) !== title;
  const sameId = value => {
    try { return String(value || '').split(/[^A-Za-z0-9_-]+/).includes(identity.extId) ||
      decodeURIComponent(String(value || '')).split(/[^A-Za-z0-9_-]+/).includes(identity.extId); }
    catch (_) { return false; }
  };
  const hasId = el => strongId && [...el.attributes].some(attr =>
    (/^data-.*(?:id|key)$|^id$|^href$/i.test(attr.name)) && sameId(attr.value));
  const hasTitle = el => title.length >= 2 && !/^\(?无标题\)?$/.test(title) &&
    (clean(el.getAttribute('title')) === title || clean(el.getAttribute('data-title')) === title ||
      (clean(el.textContent) === title && ![...el.children].some(child => clean(child.textContent) === title)));
  const boundary = el => /^(TR|LI|ARTICLE)$/.test(el.tagName) || el.getAttribute('role') === 'row' ||
    /(?:^|[\s_-])(?:card|item|row)(?:[\s_-]|$)/i.test(String(el.className || ''));
  const metricWords = '(?:播放(?:量)?|阅读(?:量)?|曝光(?:量)?|浏览(?:量)?|展现(?:量)?|点赞(?:数|量)?|评论(?:数|量)?|分享(?:数|量)?|收藏(?:数|量)?|互动(?:数|量)?|观看(?:数|量)?|完播(?:率)?|转发(?:数|量)?|收益|views?|likes?)';
  const metricLabel = new RegExp(metricWords, 'i');
  const metricValue = '\\d[\\d,.]*(?:\\s*[万亿kKwW%])?';
  const adjacentMetric = new RegExp(metricWords + '\\s*[:：]?\\s*' + metricValue + '|' + metricValue + '\\s*' + metricWords, 'i');
  const metrics = el => {
    // Table labels usually live in the header. Only a numeric cell below a metric header counts.
    if (el.tagName === 'TR' || el.getAttribute('role') === 'row') {
      const table = el.closest('table,[role="table"],[role="grid"]');
      if (table) {
        const headerRows = [...table.querySelectorAll('thead tr,[role="row"]')].filter(row => row.querySelector('th,[role="columnheader"]'));
        const header = headerRows[headerRows.length - 1] || table.querySelector('tr');
        const headers = header ? [...header.querySelectorAll('th,[role="columnheader"]')] : [];
        const cells = [...el.querySelectorAll(':scope > td,:scope > th,:scope > [role="cell"],:scope > [role="gridcell"]')];
        if (headers.some((heading, i) => metricLabel.test(clean(heading.innerText)) && cells[i] &&
          /^\d[\d,.]*(?:\s*[万亿kKwW%])?(?:次|个|人)?$/.test(clean(cells[i].innerText)))) return true;
      }
    }
    // Strip the exact title before evaluating metrics: a title such as “播放100次” is not data.
    const clone = el.cloneNode(true);
    for (const child of [...clone.querySelectorAll('*')]) {
      if (clean(child.textContent) === title) child.remove();
    }
    const value = clean(clone.textContent);
    return value.length < 5000 && adjacentMetric.test(value);
  };
  const workBoundary = el => /^(TR|ARTICLE)$/.test(el.tagName) || el.getAttribute('role') === 'row' ||
    /(?:work|video|note|article|post|content)[_-](?:card|item|row)|(?:card|item|row)[_-](?:work|video|note|article|post|content)/i.test(String(el.className || ''));
  const workIdentity = el => hasId(el) || hasTitle(el) || !!el.querySelector('h1,h2,h3,h4,[data-title]') ||
    [...el.querySelectorAll('[title],a[href]')].some(child => hasId(child) ||
      (child.hasAttribute('title') && clean(child.getAttribute('title')).length > 1 && !metricLabel.test(clean(child.getAttribute('title')))) ||
      (child.tagName === 'A' && /\/video\/|\/explore\/|\/article\/|[?&](?:id|item_id|aweme_id|note_id|photoId|bvid)=/i.test(child.getAttribute('href') || '')));
  const conflictingId = el => strongId && [el, ...el.querySelectorAll('[data-work-id],[data-note-id],[data-photo-id],[data-aweme-id]')].some(node =>
    [...node.attributes].some(attr => /^(?:data-(?:id|work-id|note-id|photo-id|aweme-id))$/.test(attr.name) &&
      /^[A-Za-z0-9_-]{4,}$/.test(attr.value) && !sameId(attr.value)));
  const idRows = new Set(), titleRows = new Set(), allTitleRows = new Set();
  for (const el of document.querySelectorAll('a,[data-id],[data-key],[data-item-id],[data-note-id],[data-work-id],[data-photo-id],[data-aweme-id],[title],[data-title],h1,h2,h3,h4,p,span,div,td')) {
    if (!visible(el)) continue;
    const idMatch = hasId(el), titleMatch = hasTitle(el);
    if (!idMatch && !titleMatch) continue;
    let row = el;
    for (let depth = 0; row && row !== document.body && depth < 7; depth++, row = row.parentElement) {
      if (!boundary(row)) continue;
      // Never ascend to a whole list that contains multiple work rows.
      const childRows = [...row.querySelectorAll('tr,li,article,[role="row"],div')]
        .filter(child => boundary(child) && metrics(child) && workIdentity(child));
      if (childRows.some(child => child !== el && !child.contains(el))) break;
      if (metrics(row)) {
        if (titleMatch) allTitleRows.add(row);
        if (idMatch || !conflictingId(row)) (idMatch ? idRows : titleRows).add(row);
        break;
      }
      if (workBoundary(row)) break;
    }
  }
  const titleCandidates = [...allTitleRows].filter(el => ![...allTitleRows].some(other => other !== el && el.contains(other)));
  if (!idRows.size && titleCandidates.length > 1) return { ambiguous: true };
  const matches = idRows.size ? [...idRows] : [...titleRows];
  const unique = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
  if (unique.length > 1) return { ambiguous: true };
  if (!unique.length) return { found: false };
  const row = unique[0];
  const marker = 'ah-capture-' + Math.random().toString(36).slice(2);
  document.querySelectorAll('[data-ah-capture]').forEach(el => el.removeAttribute('data-ah-capture'));
  row.setAttribute('data-ah-capture', marker);
  return { found: true, marker, matchedBy: idRows.size ? 'id' : 'title' };
}

function createContentScreenshotCapture(deps = {}) {
  const store = deps.store || require('./store');
  const browser = deps.browser || require('./browser');
  const getPlatform = deps.getPlatform || require('./platforms').getPlatform;
  const adapters = deps.adapters || require('./collect').ADAPTERS;
  const workTimeoutMs = deps.workTimeoutMs || 84000;
  const settleMs = deps.settleMs === undefined ? 4000 : deps.settleMs;
  const delay = (ms, signal) => abortable(new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  }), signal);
  const fail = (error, extra = {}) => ({ ok: false, error, ...extra });

  return async function captureContentScreenshot(content, options = {}) {
    if (!content || !content.id || !content.accountId || !content.platform) return fail('作品缺少所属账号或作品标识');
    if (content.source === 'demo') return fail('示例作品不支持后台截图');
    const account = store.getAccount(content.accountId);
    if (!account || account.platform !== content.platform) return fail('作品所属账号不存在或平台不一致');
    const platform = getPlatform(account.platform), adapter = adapters[account.platform];
    if (!platform || account.platform === 'weibo') return fail('该平台暂未接入可确认作品归属的后台截图入口', { unsupported: true });
    const urls = adapter?.mode === 'page' ? [...(adapter.pageUrls || [adapter.pageUrl])] : [platform.contentUrl];
    // Collection merges article/video lists for these platforms. Their records
    // do not retain a media type, so try only already-declared management lists
    // on the same backend; never derive a work detail or publishing URL.
    if (account.platform === 'dongchedi') {
      for (const probe of adapter?.probes || []) {
        const url = probe.headers?.referer;
        if (/^https:\/\/mp\.dcdapp\.com\/profile_v2\/manage\/content\/(?:article|video)$/.test(url || '') && !urls.includes(url)) urls.push(url);
      }
    }
    if (account.platform === 'toutiao') {
      const url = platform.publish?.imageText?.url;
      if (/^https:\/\/mp\.toutiao\.com\/profile_v4\/manage\/content\/(?:article|video)$/.test(url || '') && !urls.includes(url)) urls.push(url);
    }
    if (!urls.length || urls.some(value => !value || !/^https:\/\//.test(value) || /\/upload(?:[/?#]|$)|\/publish(?:[/?#]|$)|\/create(?:[/?#]|$)/i.test(value))) {
      return fail('该平台尚无可用的作品管理列表入口', { unsupported: true });
    }
    const controller = new AbortController(), signal = controller.signal;
    const externalAbort = () => controller.abort(options.signal.reason || new Error('截图已取消'));
    if (options.signal?.aborted) externalAbort();
    else options.signal?.addEventListener('abort', externalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('后台截图超过时限，已停止；请稍后重试')), workTimeoutMs);
    let opened, cleanupTask, outputPath, risk;
    const cleanup = () => opened && (cleanupTask || (cleanupTask = opened.reused
      ? boundedCleanup(() => opened.page.close())
      : boundedCleanup(() => opened.context.close())));
    const stop = () => { cleanup(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      signal.throwIfAborted();
      const opening = browser.open(account, { headless: true, newPage: true, navigateIfReused: false, signal }).then(async result => {
        opened = result;
        if (signal.aborted) await cleanup();
        return result;
      });
      await abortable(opening, signal);
      signal.throwIfAborted();
      const page = opened.page;
      page.setDefaultTimeout(7000);
      const currentOrigin = () => { try { return new URL(page.url()).origin; } catch (_) { return ''; } };
      const onResponse = response => {
        try {
          const type = response.request().resourceType();
          if (!['document', 'xhr', 'fetch'].includes(type) || new URL(response.url()).origin !== currentOrigin()) return;
          const stopped = riskResult(response.status(), null, '', response.headers()['retry-after']);
          if (stopped) risk = stopped;
          if (response.status() === 401) risk = { needLogin: true, reason: '账号登录已失效，请重新登录后截图' };
        } catch (_) {}
      };
      page.on('response', onResponse);
      const inspect = async () => {
        signal.throwIfAborted();
        if (risk) throw Object.assign(new Error(risk.reason), risk);
        const result = await abortable(page.evaluate(inspectWorkRow, content), signal);
        if (result.blocked) throw Object.assign(new Error(result.blocked === 'login' ? '请在账号窗口完成登录后重试截图' : '平台要求安全验证或限制访问，已停止截图'),
          result.blocked === 'login' ? { needLogin: true } : { riskLimited: true });
        if (result.ambiguous) throw new Error('后台存在多个同名作品，无法唯一确认截图归属');
        return result;
      };
      let matched;
      for (const url of urls) {
        const response = await abortable(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }), signal);
        const navigationRisk = response && riskResult(response.status(), null, '', response.headers()['retry-after']);
        if (navigationRisk) throw Object.assign(new Error(navigationRisk.reason), navigationRisk);
        if (response?.status() === 401) throw Object.assign(new Error('账号登录已失效'), { needLogin: true });
        // Redirects may leave the backend on a public page. Never use that page as evidence.
        const expected = new URL(url), landed = new URL(page.url());
        if (landed.origin !== expected.origin) {
          await inspect();
          throw new Error('平台跳转离开作品管理后台，请打开账号检查登录状态');
        }
        const until = Date.now() + settleMs;
        do {
          matched = await inspect();
          if (matched.found) break;
          await delay(Math.min(400, Math.max(1, until - Date.now())), signal);
        } while (Date.now() < until);
        if (matched?.found) break;

        // Only a clearly labelled content search field may change a read-only list query.
        const search = page.locator('input[placeholder],input[aria-label]').filter({ visible: true });
        for (let i = 0, n = await search.count(); i < n; i++) {
          const input = search.nth(i);
          const label = (await input.getAttribute('placeholder') || '') + ' ' + (await input.getAttribute('aria-label') || '');
          if (!/搜索.{0,6}(作品|标题|内容|笔记|视频)|输入.{0,6}(标题|作品名称|笔记名称)/.test(label)) continue;
          if (!await input.isEnabled()) continue;
          await abortable(input.fill(content.title || ''), signal);
          await abortable(input.press('Enter'), signal);
          await delay(settleMs, signal);
          matched = await inspect();
          break;
        }
        if (matched?.found) break;
        // Bounded virtual-list scroll and exact next-page controls, never arbitrary links.
        for (let step = 0; step < 6; step++) {
          await abortable(page.evaluate(() => {
            const containers = [...document.querySelectorAll('div')].filter(el => el.clientHeight > 160 && el.scrollHeight > el.clientHeight + 100);
            containers.sort((a, b) => b.clientHeight - a.clientHeight);
            if (containers[0]) containers[0].scrollTop += Math.max(500, containers[0].clientHeight * .8);
            window.scrollBy(0, Math.max(500, innerHeight * .8));
          }), signal);
          await delay(Math.min(settleMs, 1000), signal);
          matched = await inspect();
          if (matched.found) break;
          if (step === 2 || step === 5) {
            const next = page.getByRole('button', { name: /^(下一页|下页|Next)$/i });
            if (await next.count() === 1 && await next.isVisible() && await next.isEnabled()) {
              await abortable(next.click(), signal);
              await delay(settleMs, signal);
              matched = await inspect();
              if (matched.found) break;
            }
          }
        }
        if (matched?.found) break;
      }
      if (!matched?.found) return fail('未找到可唯一对应且显示数据指标的后台作品行，请检查作品是否在当前列表或重新采集');
      matched = await inspect();
      if (!matched.found) return fail('后台作品行已变化，未保存截图，请重试');
      await abortable(page.locator('[data-ah-capture="' + matched.marker + '"]').scrollIntoViewIfNeeded(), signal);
      matched = await inspect();
      if (!matched.found) return fail('滚动后作品行已变化，未保存截图，请重试');
      const row = page.locator('[data-ah-capture="' + matched.marker + '"]');
      const directory = path.join(store.DATA_DIR, 'content-screenshots');
      fs.mkdirSync(directory, { recursive: true });
      const filename = crypto.randomUUID() + '.png';
      outputPath = path.join(directory, filename);
      await abortable(row.screenshot({ path: outputPath, timeout: 12000, animations: 'disabled' }), signal);
      signal.throwIfAborted();
      // The file becomes public only when the caller saves this metadata on this content ID.
      return { ok: true, screenshot: { url: '/content-screenshots/' + filename, capturedAt: new Date().toISOString(), backendUrl: (() => { const url = new URL(page.url()); return url.origin + url.pathname + (url.hash && !/[?&=]/.test(url.hash) ? url.hash : ''); })(), kind: 'list-row' } };
    } catch (error) {
      if (outputPath) { try { fs.unlinkSync(outputPath); } catch (_) {} }
      return fail(error.message || '后台截图失败', {
        ...(error.needLogin ? { needLogin: true } : {}),
        ...(error.riskLimited ? { riskLimited: true, retryAt: error.retryAt } : {}),
        ...(signal.aborted ? { cancelled: !!options.signal?.aborted, timedOut: !options.signal?.aborted } : {}),
      });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', externalAbort);
      signal.removeEventListener('abort', stop);
      await cleanup();
    }
  };
}

module.exports = { createContentScreenshotCapture, inspectWorkRow,
  captureContentScreenshot: (...args) => (defaultCapture || (defaultCapture = createContentScreenshotCapture()))(...args) };
let defaultCapture;
