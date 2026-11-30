'use strict';
/**
 * AI 辅助调试接口 + 用户接管录制
 * ============================================================================
 * 这个模块只做两件事，且都不参与发布决策本身：
 *
 *   1. 给外部 AI agent（WorkBuddy / Codex / DeepSeek Harness）一套本地 HTTP/CLI
 *      接口：看清当前页面（snapshot）、按稳定 ref 操作（act）、把人工确认过的
 *      经验写回规则库（learn）。
 *   2. 用户手动接管浏览器时，把他在该账号发布页上的操作原样录下来
 *      （选择器、元素文本、坐标、输入值、文件、按键、跳转、弹窗、逐步截图），
 *      作为把 AI 兜底固化为本地规则的数据集。
 *
 * 安全边界（硬编码，接口参数改不了）：
 *   - 只在 /api 本地来源中间件之后挂载；路由本身再校验 AH_AI_ASSIST_TOKEN。
 *   - act 只允许 click / fill / upload / press / wait / scroll 六种动作。
 *   - 点击文本命中「发布 / 提交 / 立即发布 / 确认发布 / 发表 / publish / submit」
 *     或按钮是 submit 类型时，直接拒绝执行；除非调用方显式 allowPublish:true。
 *   - 绝不写 data/db.json（只读 store.load()，只写 data/ai-assist/**）。
 *
 * 模块级规则接口（供 t9/t10 的发布链兜底，详见 docs/ai-assist.md）：
 *   aiAssist.lookup({ platform, step, action })  -> rule | null
 *   aiAssist.lookupAll({ platform, step, action }) -> rule[]
 *   aiAssist.learn({ platform, step, selector, ref, evidence, note, success })
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const store = require('./store');
const browser = require('./browser');
const { setFilesFromDataTransfer } = require('./file-transfer');
const { getPlatform } = require('./platforms');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.AH_DATA_DIR ? path.resolve(process.env.AH_DATA_DIR) : path.join(ROOT, 'data');
// 测试/多实例时可以单独指定（默认跟随 data 目录）
const ASSIST_DIR = process.env.AH_AI_ASSIST_DIR
  ? path.resolve(process.env.AH_AI_ASSIST_DIR)
  : path.join(DATA_DIR, 'ai-assist');
const SNAP_DIR = path.join(ASSIST_DIR, 'snapshots');
const TRACE_DIR = path.join(ASSIST_DIR, 'traces');
const TAKEOVER_DIR = path.join(ASSIST_DIR, 'takeover');
const LEARNED_FILE = path.join(ASSIST_DIR, 'learned.json');

const SHOT_MIN_MS = 700;        // 录制截图限流：一步最多一张 before + 一张 after
const AFTER_SHOT_DELAY = 320;   // 动作发生后等界面稳定再截
const PERSIST_DEBOUNCE = 400;
const MAX_ACTIONS_PER_CALL = 30;
const MAX_RECORDING_ACTIONS = 5000; // 单个录制最多保留的步数，防止长会话失控
const PUBLISH_GUARD = /(发布|提交|立即发布|确认发布|发表|publish|submit)/i;

/* ============================================================================
 * 小工具
 * ========================================================================== */

function ensureDirs() {
  for (const dir of [ASSIST_DIR, SNAP_DIR, TRACE_DIR, TAKEOVER_DIR]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 只读挂载等极端情况：接口会再报错 */ }
  }
}
ensureDirs();

function nowISO() { return new Date().toISOString(); }

function dateDir(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function stamp(d = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' + pad(d.getMilliseconds(), 3);
}

function safeId(s) { return String(s || '').replace(/[^a-zA-Z0-9_-]/g, ''); }

function clip(s, n) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) : str;
}

function relToRoot(abs) {
  try { return path.relative(ROOT, abs).replace(/\\/g, '/'); } catch (e) { return ''; }
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function rawJobs() {
  try {
    return (store.load() && store.load().jobs) || [];
  } catch (e) {
    return [];
  }
}

/** 最近一条包含该账号的任务（jobs 数组本身新→旧，再按 createdAt 稳一下） */
function jobContextFor(accountId) {
  const jobs = rawJobs().slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  for (const job of jobs) {
    const item = (job.items || []).find((it) => it.accountId === accountId);
    if (!item) continue;
    const steps = Array.isArray(item.steps) ? item.steps : [];
    const lastStep = steps.length ? steps[steps.length - 1] : null;
    return {
      jobId: job.id,
      jobTitle: job.title,
      jobMode: job.mode,
      jobStatus: job.status,
      itemStatus: item.status,
      step: (lastStep && lastStep.name) || item.step || null,
      stepOk: lastStep ? !!lastStep.ok : null,
      message: item.message || '',
      itemAt: item.at || null,
      autoConfirm: item.autoConfirm ? item.autoConfirm.status : null,
    };
  }
  return { jobId: null, step: null };
}

/** 该账号最近一条任务里的素材绝对路径（接管期间替用户把文件交给页面用）。
 *  找不到/文件已删就返回空串，调用方退化成"只记录不代选"。 */
function jobMediaFor(accountId) {
  const jobs = rawJobs().slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const pick = (p) => {
    const s = String(p || '');
    if (!s) return '';
    try { return fs.existsSync(s) ? s : ''; } catch (e) { return ''; }
  };
  for (const job of jobs) {
    const item = (job.items || []).find((it) => it.accountId === accountId);
    if (!item) continue;
    const content = (item && item.content) || job.content || {};
    const covers = content.covers || {};
    const media = {
      video: pick(content.video && content.video.path),
      cover: pick(content.cover && content.cover.path) || pick(covers.portrait) || pick(covers.landscape),
    };
    if (media.video || media.cover) return Object.assign({ platform: item.platform || job.platform || '' }, media);
  }
  return { video: '', cover: '', platform: '' };
}

function traceAppend(accountId, event) {
  try {
    const dir = path.join(TRACE_DIR, dateDir());
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify(Object.assign({ ts: nowISO(), accountId }, event)) + '\n';
    fs.appendFileSync(path.join(dir, safeId(accountId) + '.jsonl'), line, 'utf8');
  } catch (e) {
    // trace 落盘失败不影响调试动作本身
  }
}

/* ============================================================================
 * 页面登记：accountId + pageId <-> Playwright Page
 * ========================================================================== */

const pageRegistry = new Map(); // accountId -> { pages: Map<page, pageId>, ids: Map<pageId, page>, seq }
const refRegistry = new Map();  // `${accountId}::${pageId}` -> { refs: Map, at: number, signature: string }

function registryFor(accountId) {
  if (!pageRegistry.has(accountId)) pageRegistry.set(accountId, { pages: new Map(), ids: new Map(), seq: 0 });
  return pageRegistry.get(accountId);
}

function registerPage(accountId, page) {
  if (!page) return null;
  const reg = registryFor(accountId);
  for (const [known, id] of reg.pages) {
    if (known === page) return id;
    if (known.isClosed && known.isClosed()) { reg.pages.delete(known); reg.ids.delete(id); }
  }
  const id = 'pg_' + (++reg.seq);
  reg.pages.set(page, id);
  reg.ids.set(id, page);
  try {
    page.once('close', () => {
      reg.pages.delete(page);
      reg.ids.delete(id);
      refRegistry.delete(accountId + '::' + id);
    });
  } catch (e) { /* ignore */ }
  return id;
}

function pageIdOf(accountId, page) {
  const reg = pageRegistry.get(accountId);
  if (reg) for (const [p, id] of reg.pages) if (p === page) return id;
  return registerPage(accountId, page);
}

function sessionFor(accountId) {
  const s = browser.sessions.get(accountId);
  if (!s || !s.context) return null;
  return s;
}

function openPages(accountId) {
  const s = sessionFor(accountId);
  if (!s) return [];
  try {
    return s.context.pages().filter((p) => !(p.isClosed && p.isClosed()));
  } catch (e) {
    return [];
  }
}

function platformOf(account) {
  try { return getPlatform(account.platform); } catch (e) { return { key: account.platform, name: account.platform, publish: {} }; }
}

function urlLooksPublishable(platform, url) {
  const u = String(url || '');
  if (!u || /^(about:|chrome:|devtools:|edge:|extension:)/i.test(u)) return false;
  let host = '';
  try { host = new URL(u).hostname; } catch (e) { return false; }
  const urls = [platform && platform.publish && platform.publish.url, platform && platform.homeUrl, platform && platform.loginUrl];
  const hosts = new Set();
  for (const candidate of urls) {
    try { hosts.add(new URL(candidate).hostname); } catch (e) { /* ignore */ }
  }
  const hostOk = hosts.size ? Array.from(hosts).some((h) => host === h || host.endsWith('.' + h.replace(/^www\./, ''))) : true;
  if (!hostOk) return false;
  return /(publish|upload|editor|edit|create|writing|video|article|content|manage|draft)/i.test(u);
}

/** 有没有"正在跑"的步骤：同一账号在任意未结束任务里处于 pending/running，就不该自动录 */
function accountBusy(accountId, jobs) {
  for (const job of jobs) {
    if (!job || ['finished', 'failed', 'cancelled', 'canceled'].includes(job.status)) continue;
    const item = (job.items || []).find((it) => it.accountId === accountId);
    if (item && ['pending', 'queued', 'running', 'scheduled'].includes(item.status)) return true;
  }
  return false;
}

async function listSessions({ all = false } = {}) {
  const accounts = store.listAccounts();
  const jobs = rawJobs().slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const out = [];
  for (const acc of accounts) {
    const running = !!sessionFor(acc.id);
    if (!running && !all) continue;
    const platform = platformOf(acc);
    const pages = [];
    if (running) {
      for (const page of openPages(acc.id)) {
        const pageId = registerPage(acc.id, page);
        let title = '';
        let active = false;
        try { title = await page.title(); } catch (e) { /* ignore */ }
        try { active = (await page.evaluate(() => document.visibilityState)) === 'visible'; } catch (e) { /* ignore */ }
        pages.push({ pageId, url: page.url(), title: clip(title, 200), active });
      }
    }
    const rec = activeRecordingFor(acc.id);
    out.push({
      accountId: acc.id,
      platform: acc.platform,
      platformName: platform.name || acc.platform,
      name: acc.name || acc.nickname || '',
      running,
      pages,
      job: jobContextFor(acc.id),
      takeover: rec ? { recordingId: rec.id, status: rec.status, auto: !!rec.auto } : null,
    });
  }
  return out;
}

/**
 * 选一张页面：显式 pageId 优先；否则优先发布相关页，最后退回任意页。
 */
function resolvePage(accountId, pageId) {
  const reg = registryFor(accountId);
  if (pageId) {
    const page = reg.ids.get(pageId);
    if (page && !(page.isClosed && page.isClosed())) return page;
    return null;
  }
  const pages = openPages(accountId);
  if (!pages.length) return null;
  let best = null;
  for (const p of pages) {
    if (!best) best = p;
    if (p.url && /(publish|upload|editor|writing|create|edit)/i.test(p.url)) { best = p; break; }
  }
  return best;
}

/* ============================================================================
 * 页面侧：元素采集（在浏览器里执行，函数必须自包含）
 * ========================================================================== */

function pageCollect(opts) {
  const cfg = opts || {};
  const MAX_ELEMENTS = cfg.maxElements || 240;
  const MAX_INPUTS = cfg.maxInputs || 120;
  const MAX_BUTTONS = cfg.maxButtons || 120;
  const MAX_DIALOGS = cfg.maxDialogs || 12;
  const MAX_TEXT = cfg.maxText || 12000;

  const cssEscape = (v) => {
    const s = String(v == null ? '' : v);
    try { return window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c); }
    catch (e) { return s.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c); }
  };
  const attrSel = (name, v) => '[' + name + '="' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]';
  const countOf = (sel) => {
    try { return document.querySelectorAll(sel).length; } catch (e) { return -1; }
  };
  const unique = (sel) => !!sel && countOf(sel) === 1;

  const selectorOf = (el) => {
    if (!el || el.nodeType !== 1) return '';
    try {
      if (el.id && unique('#' + cssEscape(el.id))) return '#' + cssEscape(el.id);
      for (const name of ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'name', 'aria-label', 'placeholder', 'title']) {
        const v = el.getAttribute(name);
        if (!v || v.length > 80) continue;
        const sel = el.tagName.toLowerCase() + attrSel(name, v);
        if (unique(sel)) return sel;
      }
      const parts = [];
      let node = el;
      let depth = 0;
      while (node && node.nodeType === 1 && depth < 8) {
        const tag = node.tagName.toLowerCase();
        if (tag === 'html' || tag === 'body') { parts.unshift(tag); break; }
        let part = tag;
        if (node.id && unique('#' + cssEscape(node.id))) { parts.unshift('#' + cssEscape(node.id)); break; }
        const parent = node.parentElement;
        if (parent) {
          const same = Array.prototype.slice.call(parent.children).filter((c) => c.tagName === node.tagName);
          if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
        }
        parts.unshift(part);
        node = node.parentElement;
        depth++;
      }
      return parts.join(' > ');
    } catch (e) { return ''; }
  };

  const visibleOf = (el) => {
    try {
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const cs = window.getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
      if (Number(cs.opacity) === 0) return false;
      return true;
    } catch (e) { return false; }
  };

  const bboxOf = (el) => {
    try {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left), y: Math.round(r.top),
        width: Math.round(r.width), height: Math.round(r.height),
      };
    } catch (e) { return null; }
  };

  const inViewport = (el) => {
    try {
      const r = el.getBoundingClientRect();
      return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    } catch (e) { return false; }
  };

  const textOf = (el) => {
    if (!el) return '';
    try {
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        return String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.value || '');
      }
      return String(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
    } catch (e) { return ''; }
  };

  const roleOf = (el) => {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const type = String(el.type || 'text').toLowerCase();
      if (type === 'file') return 'file';
      if (type === 'password') return 'password';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag;
  };

  const hash = (s) => {
    let h1 = 2166136261;
    let h2 = 5381;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 16777619);
      h2 = (Math.imul(h2, 33) + c) | 0;
    }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  };

  const MASKED = () => '••••••';
  const valueOf = (el, role) => {
    try {
      if (role === 'password') return MASKED();
      if (role === 'file') return '（文件选择）';
      if (el.type === 'checkbox' || el.type === 'radio') return !!el.checked;
      return String(el.value == null ? '' : el.value).slice(0, 500);
    } catch (e) { return ''; }
  };

  const seen = new Set();
  const elements = [];
  const inputs = [];
  const buttons = [];
  const dialogs = [];
  let truncated = false;

  const query = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'textarea', 'select',
    '[contenteditable=""]', '[contenteditable="true"]',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="combobox"]',
    '[role="textbox"]', '[role="switch"]', '[role="dialog"]',
    '[class*="upload" i]', '[class*="cover" i]', 'img', '[style*="background-image"]',
  ].join(', ');

  let nodes = [];
  try { nodes = Array.prototype.slice.call(document.querySelectorAll(query)); } catch (e) { nodes = []; }

  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (seen.has(el)) continue;
    seen.add(el);
    if (elements.length >= MAX_ELEMENTS) { truncated = true; break; }
    const tagName = el.tagName.toLowerCase();
    const inputType = String(el.type || '').toLowerCase();
    // 默认只暴露可见节点：百家号等平台关掉的弹窗仍留在 DOM 里，
    // 隐藏的「确定」按钮会诱导 AI 点错；但隐藏的 file input 必须保留（upload 动作要用）。
    const isFileInput = tagName === 'input' && inputType === 'file';
    const visible = visibleOf(el);
    if (!visible && !cfg.includeHidden && !isFileInput) continue;
    const selector = selectorOf(el);
    if (!selector) continue;
    const role = roleOf(el);
    const text = textOf(el).replace(/\s+/g, ' ').trim().slice(0, 160);
    const ref = 'r' + hash(String(cfg.frameIndex || 0) + '|' + selector + '|' + role).slice(0, 12);
    const item = {
      ref, role, tag: el.tagName.toLowerCase(), text,
      selector, bbox: bboxOf(el), visible, inViewport: inViewport(el),
      disabled: !!el.disabled, frameIndex: cfg.frameIndex || 0,
    };
    if (tagName === 'img' || el.style.backgroundImage) {
      item.src = tagName === 'img' ? el.currentSrc : el.style.backgroundImage;
      item.containers = [];
      for (let node = el, depth = 0; node && depth < 7 && node !== document.body; node = node.parentElement, depth++) {
        item.containers.push({ tag: node.tagName, id: node.id, className: String(node.className), text: node.textContent.slice(0, 80) });
      }
    }
    try { el.setAttribute('data-ah-ref', ref); } catch (e) { /* ignore */ }
    const isInput = ['input', 'textarea', 'select'].includes(item.tag) || el.isContentEditable;
    if (isInput) {
      item.type = el.type || (el.isContentEditable ? 'contenteditable' : '');
      item.name = el.getAttribute('name') || '';
      item.placeholder = el.getAttribute('placeholder') || '';
      item.label = String(el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 120);
      item.value = valueOf(el, role);
      item.checked = !!el.checked;
      item.readonly = !!el.readOnly;
      item.maxLength = el.maxLength > 0 ? el.maxLength : null;
      if (isFileInput) {
        item.accept = el.getAttribute('accept') || '';
        item.containers = [];
        for (let node = el.parentElement, depth = 0; node && depth < 5 && node !== document.body; node = node.parentElement, depth++) {
          item.containers.push({ tag: node.tagName, id: node.id, className: String(node.className), text: node.textContent.slice(0, 120) });
        }
      }
      if (inputs.length < MAX_INPUTS) inputs.push(item);
    }
    if (role === 'button' || role === 'link' || role === 'menuitem' || role === 'tab' || role === 'checkbox' || role === 'radio' || role === 'switch') {
      if (buttons.length < MAX_BUTTONS) {
        buttons.push({
          ref, text, selector, role, tag: item.tag, type: item.type || '',
          disabled: item.disabled, visible, bbox: item.bbox, frameIndex: item.frameIndex,
        });
      }
    }
    if (role === 'dialog' || /(^|\s)(modal|dialog|popup)/i.test(String(el.className || ''))) {
      if (dialogs.length < MAX_DIALOGS && visible) {
        dialogs.push({
          ref, text: text.slice(0, 400), selector, bbox: item.bbox, frameIndex: item.frameIndex,
          buttons: Array.prototype.slice.call(el.querySelectorAll('button, [role="button"]'))
            .filter((b) => visibleOf(b)).slice(0, 12)
            .map((b) => ({ text: textOf(b).replace(/\s+/g, ' ').trim().slice(0, 80), selector: selectorOf(b) })),
        });
      }
    }
    elements.push(item);
  }

  let text = '';
  try { text = document.body ? String(document.body.innerText || '').slice(0, MAX_TEXT) : ''; } catch (e) { text = ''; }

  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scroll: { x: window.scrollX, y: window.scrollY },
    text,
    elements, inputs, buttons, dialogs,
    truncated,
    frameUrl: location.href,
  };
}

/** 采集所有 frame（iframe 里的编辑器也要能被 AI 看到） */
async function collectAllFrames(page, { maxFrames = 12, includeHidden = false } = {}) {
  const frames = page.frames();
  const all = { elements: [], inputs: [], buttons: [], dialogs: [], text: '', frames: [], truncated: false };
  const usedRefs = new Set();
  for (let i = 0; i < frames.length && i < maxFrames; i++) {
    const frame = frames[i];
    let data = null;
    try {
      data = await frame.evaluate(pageCollect, { frameIndex: i, maxElements: 240, maxText: i === 0 ? 12000 : 4000, includeHidden });
    } catch (e) {
      // 跨域 frame 也可能能 evaluate；失败就记一笔继续
      all.frames.push({ index: i, url: frame.url(), name: frame.name(), error: clip(e.message, 200) });
      continue;
    }
    if (!data) continue;
    all.frames.push({ index: i, url: data.url || frame.url(), name: frame.name(), title: data.title || '' });
    const prefix = i === 0 ? '' : 'f' + i + ':';
    for (const key of ['elements', 'inputs', 'buttons', 'dialogs']) {
      for (const item of data[key] || []) {
        const ref = item.ref;
        // 同一元素会同时出现在 elements/inputs/buttons 里：按「列表+ref」去重，否则后两个列表会被整段吞掉
        const dedupeKey = key + '|' + ref + '@' + i;
        if (usedRefs.has(dedupeKey)) continue;
        usedRefs.add(dedupeKey);
        const copy = Object.assign({}, item, { frameIndex: i, frameUrl: data.url || frame.url() });
        if (i > 0) copy.text = clip(prefix + (copy.text || ''), 200);
        all[key].push(copy);
      }
    }
    if (i === 0) {
      all.text = data.text || '';
      all.url = data.url;
      all.title = data.title;
      all.viewport = data.viewport;
      all.scroll = data.scroll;
    }
    if (data.truncated) all.truncated = true;
  }
  return all;
}

function refKey(accountId, pageId) { return accountId + '::' + pageId; }

function buildRefMap(accountId, pageId, collected) {
  // 合并而不是覆盖：页面局部重渲染/滚动后新快照可能暂时看不到某个元素，
  // 但旧 ref 的 selector 仍然有效，AI 不该因为一次 postSnapshot 就丢掉可用 ref。
  const key = refKey(accountId, pageId);
  const prev = refRegistry.get(key);
  const map = new Map(prev ? prev.refs : []);
  for (const el of collected.elements) {
    map.set(el.ref, {
      ref: el.ref,
      selector: el.selector,
      frameIndex: el.frameIndex,
      frameUrl: el.frameUrl,
      role: el.role,
      tag: el.tag,
      text: el.text || '',
      label: el.label || '',
    });
  }
  // 控制内存：历史 ref 最多留 800 个，超出淘汰最早写入的
  if (map.size > 800) {
    let drop = map.size - 800;
    for (const k of map.keys()) { if (drop-- <= 0) break; map.delete(k); }
  }
  const entry = { refs: map, at: Date.now(), signature: collected.elements.length + ':' + collected.elements.slice(0, 5).map((e) => e.ref).join(',') };
  refRegistry.set(key, entry);
  return entry;
}

function writeSnapshotImage(accountId, pageId, page) {
  const dir = path.join(SNAP_DIR, safeId(accountId));
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, safeId(pageId || 'pg') + '-' + stamp() + '.png');
  return page.screenshot({ path: abs, timeout: 20000, fullPage: false })
    .then(() => ({ abs, rel: relToRoot(abs) }))
    .catch(() => null);
}

/**
 * 页面快照：给 AI 看的"当前屏幕"。
 * 返回的 ref 是稳定选择器的哈希，同一个元素在多次 snapshot 中保持一致。
 */
/**
 * 快照前等页面稳定：SPA 的上传/封面控件往往比 load 事件晚几百毫秒挂载。
 * 先等 domcontentloaded + networkidle（都有短超时，绝不卡死），再采一次；
 * 正文已有内容但输入/按钮完全没挂上时补等一拍。总耗时上限约 4s。
 */
async function settlePageForSnapshot(page, includeHidden = false) {
  const t0 = Date.now();
  try { await page.waitForLoadState('domcontentloaded', { timeout: 3000 }); } catch (e) { /* 老页面可能已经过了这个阶段 */ }
  try { await page.waitForLoadState('networkidle', { timeout: 2000 }); } catch (e) { /* 有轮询请求的页面永远不 idle，忽略 */ }
  await page.waitForTimeout(150);
  let collected = await collectAllFrames(page, { includeHidden });
  let interactive = collected.buttons.filter((b) => b.tag !== 'a').length;
  // 发布/上传页的 file input 常在页面首屏之后才挂载（先渲染侧栏按钮），按 URL 特征单独等一等
  const looksUploadPage = /\/(publish|upload|edit|create|video)/i.test(String(page.url() || ''));
  if (looksUploadPage && !collected.inputs.some((i) => String(i.type || '').toLowerCase() === 'file')) {
    try { await page.waitForSelector('input[type=file]', { state: 'attached', timeout: 3000 }); } catch (e) { /* 该平台可能用点击后再创建 input */ }
    await page.waitForTimeout(120);
    collected = await collectAllFrames(page, { includeHidden });
    interactive = collected.buttons.filter((b) => b.tag !== 'a').length;
  }
  if (!collected.inputs.length && !interactive) {
    // 发布页多为 React 异步挂载：等第一枚可交互控件（含隐藏的 file input）出现后再采，避免快照过早
    try {
      await page.waitForSelector('input[type=file], input:not([type=hidden]), textarea, [contenteditable="true"], button', { state: 'attached', timeout: 2500 });
    } catch (e) { /* 页面确实没有表单控件 */ }
    collected = await collectAllFrames(page, { includeHidden });
    interactive = collected.buttons.filter((b) => b.tag !== 'a').length;
  }
  if (!collected.inputs.length && !interactive && String(collected.text || '').length > 120 && Date.now() - t0 < 6000) {
    await page.waitForTimeout(900);
    collected = await collectAllFrames(page, { includeHidden });
  }
  return collected;
}

async function snapshot({ accountId, pageId, includeHidden = false } = {}) {
  const acc = store.getAccount(accountId);
  if (!acc) return { ok: false, error: '账号不存在', status: 404 };
  if (!sessionFor(accountId)) return { ok: false, error: '该账号浏览器未运行；先调用 POST /api/accounts/:id/open 或让任务停到人工确认', status: 409 };
  const page = resolvePage(accountId, pageId);
  if (!page) return { ok: false, error: pageId ? '页面不存在或已关闭' : '该账号没有可用的页面', status: 404 };
  const pid = pageIdOf(accountId, page);
  const collected = await settlePageForSnapshot(page, includeHidden);
  const refEntry = buildRefMap(accountId, pid, collected);
  const shot = await writeSnapshotImage(accountId, pid, page);
  const ctx = jobContextFor(accountId);
  let article = null;
  const articleRule = require('./platforms').getPlatform(acc.platform)?.publish?.article;
  if (articleRule) {
    const reader = require('./article-images');
    const body = await reader.findArticleBody(page, articleRule.selectors?.body || []).catch(() => null);
    if (body) article = await reader.readArticleContent(body).catch(() => null);
  }
  const result = {
    ok: true,
    accountId,
    platform: acc.platform,
    pageId: pid,
    url: collected.url || page.url(),
    title: collected.title || '',
    screenshotPath: shot ? shot.abs : '',
    screenshotRel: shot ? shot.rel : '',
    screenshotUrl: shot ? '/api/ai-assist/screenshot?path=' + encodeURIComponent(shot.rel) : '',
    text: collected.text || '',
    article,
    scripts: await page.locator('script[src]').evaluateAll(nodes => nodes.map(node => node.src)),
    viewport: collected.viewport || null,
    scroll: collected.scroll || null,
    frames: collected.frames,
    frameCount: collected.frames.length,
    inputs: collected.inputs,
    buttons: collected.buttons,
    dialogs: collected.dialogs,
    elements: includeHidden ? collected.elements : collected.elements.filter((e) => e.visible),
    refCount: refEntry.refs.size,
    truncated: !!collected.truncated,
    jobId: ctx.jobId,
    step: ctx.step,
    itemStatus: ctx.itemStatus || null,
    tookAt: nowISO(),
  };
  traceAppend(accountId, {
    source: 'ai-assist',
    kind: 'snapshot',
    pageId: pid,
    url: result.url,
    title: result.title,
    screenshot: result.screenshotRel,
    elementCount: result.elements.length,
    jobId: ctx.jobId,
    step: ctx.step,
  });
  return result;
}

/* ============================================================================
 * 动作执行
 * ========================================================================== */

const ACTION_TYPES = new Set(['click', 'fill', 'upload', 'press', 'wait', 'scroll', 'hover']);

async function frameByIndex(page, index, expectedUrl) {
  const frames = page.frames();
  if (frames[index] && (!expectedUrl || frames[index].url() === expectedUrl)) return frames[index];
  if (expectedUrl) {
    const found = frames.find((f) => f.url() === expectedUrl);
    if (found) return found;
  }
  return frames[index] || frames[0] || null;
}

async function findRefTarget(page, entry, opts = {}) {
  const frame = await frameByIndex(page, entry.frameIndex, entry.frameUrl);
  if (!frame) return null;
  const locators = [];
  if (entry.ref) locators.push(frame.locator('[data-ah-ref="' + entry.ref.replace(/"/g, '\\"') + '"]'));
  if (entry.selector) locators.push(frame.locator(entry.selector));
  for (const loc of locators) {
    try {
      const count = await loc.count();
      for (let i = 0; i < count; i++) {
        const candidate = loc.nth(i);
        // upload 的目标常是 display:none 的 file input，必须允许隐藏元素
        if (opts.allowHidden || await candidate.isVisible().catch(() => false)) return { frame, locator: candidate, frameIndex: entry.frameIndex };
      }
    } catch (e) { /* 继续试下一个 */ }
  }
  return null;
}

async function findSelectorTarget(page, selector, opts = {}) {
  const frames = page.frames();
  for (let i = 0; i < frames.length; i++) {
    try {
      const loc = frames[i].locator(selector);
      const count = await loc.count();
      for (let j = 0; j < count; j++) {
        const cand = loc.nth(j);
        if (opts.allowHidden || await cand.isVisible().catch(() => false)) return { frame: frames[i], locator: cand, frameIndex: i };
      }
    } catch (e) { /* 非法选择器继续 */ }
  }
  return null;
}

async function resolveTarget(page, action, accountId, pageId, opts = {}) {
  const cacheKey = refKey(accountId, pageId);
  const entry = action.ref ? (refRegistry.get(cacheKey) || { refs: new Map() }).refs.get(action.ref) : null;
  if (action.ref) {
    let target = entry ? await findRefTarget(page, entry, opts) : null;
    if (target) return { target, entry };
    // 服务重启/页面重渲染后旧 ref 可能失效：自动重采一次再试
    const collected = await collectAllFrames(page);
    buildRefMap(accountId, pageId, collected);
    const fresh = (refRegistry.get(cacheKey) || { refs: new Map() }).refs.get(action.ref);
    if (fresh) {
      target = await findRefTarget(page, fresh, opts);
      if (target) return { target, entry: fresh };
    }
    return { error: '找不到 ref：' + action.ref + '（页面可能已变化，请重新 snapshot）' };
  }
  if (action.selector) {
    const target = await findSelectorTarget(page, action.selector, opts);
    if (target) return { target, entry: null };
    return { error: '选择器未命中' + (opts.allowHidden ? '' : '可见') + '元素：' + action.selector };
  }
  return { error: '动作缺少 ref 或 selector' };
}

function guardClick(action, entry, elementInfo, allowPublish) {
  if (allowPublish) return null;
  const info = elementInfo || {};
  const tag = String(info.tag || '').toLowerCase();
  const type = String(info.type || '').toLowerCase();
  const role = String(info.role || '').toLowerCase();
  const texts = [info.text, info.label, entry && entry.text, entry && entry.label, action && action.text].filter(Boolean);
  const hit = texts.find((t) => PUBLISH_GUARD.test(String(t)));
  if (!hit) {
    // 只拦真正可能提交表单的控件：input[type=submit/image]，或属于某个 form 的 submit 按钮。
    // 不在表单里的 <button>（默认 type=submit 但不会提交）按普通按钮处理，否则会误伤 tab/工具按钮。
    const submitLike = (tag === 'input' && (type === 'submit' || type === 'image'))
      || (tag === 'button' && type === 'submit' && !!info.inForm);
    if (submitLike) {
      return '已阻止点击 submit 类型按钮（如需发布，调用方必须显式 allowPublish:true）';
    }
    return null;
  }
  // 只拦「控件自身」命中发布词的情况。body/容器元素的内文天然带着整页文案（例如页面标题「发布视频」），
  // 直接按整段文本拦截会把正常点击（聚焦、展开面板）也误判成点发布。
  const cls = String(info.className || '');
  const controlLike = ['button', 'a', 'input', 'label', 'summary'].includes(tag)
    || /button|link|menuitem|tab|option|switch/.test(role)
    || /(^|[\s_-])(btn|button|submit|publish|primary)([\s_-]|$)/i.test(cls);
  // 非控件元素（标题 span、正文容器）即使文字含「发布视频」也不拦；只拦控件/按钮类
  if (!controlLike) return null;
  return '已阻止点击发布/提交类按钮（文本命中安全规则）：' + clip(String(hit), 80);
}

async function describeTarget(locator) {
  try {
    return await locator.evaluate((el) => {
      const raw = String(el.innerText || '');
      const alt = String(el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || '');
      const picked = raw.trim() ? raw : alt;
      return {
        tag: el.tagName.toLowerCase(),
        type: String(el.type || ''),
        role: String(el.getAttribute('role') || ''),
        className: String(el.className || '').slice(0, 200),
        text: picked.replace(/\s+/g, ' ').trim().slice(0, 160),
        textChars: picked.replace(/\s+/g, ' ').trim().length,
        label: String(el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 120),
        editable: !!el.isContentEditable,
        disabled: !!el.disabled,
        inForm: !!el.form,
      };
    });
  } catch (e) {
    return {};
  }
}

function validateFiles(files) {
  const list = Array.isArray(files) ? files : (files ? [files] : []);
  if (!list.length) return { error: 'upload 动作缺少 files（本地绝对路径数组）' };
  const out = [];
  for (const f of list) {
    const abs = path.resolve(String(f));
    let st = null;
    try { st = fs.statSync(abs); } catch (e) { return { error: '文件不存在：' + abs }; }
    if (!st.isFile()) return { error: '不是文件：' + abs };
    if (st.size > 4 * 1024 * 1024 * 1024) return { error: '文件过大（>4GB）：' + abs };
    out.push(abs);
  }
  return { files: out };
}

async function runOneAction(page, action, ctx) {
  const started = Date.now();
  const type = String(action.type || '').toLowerCase();
  const result = { type, ref: action.ref || null, selector: action.selector || null, ok: false };
  if (!ACTION_TYPES.has(type)) {
    result.error = '不支持的动作类型：' + type + '（白名单：' + Array.from(ACTION_TYPES).join('/') + '）';
    return result;
  }

  if (type === 'wait') {
    const ms = Math.max(1, Math.min(10000, Number(action.value) || 500));
    await page.waitForTimeout(ms);
    result.ok = true;
    result.waitedMs = ms;
    result.durationMs = Date.now() - started;
    return result;
  }

  if (type === 'scroll') {
    const v = action.value;
    if (action.ref || action.selector) {
      const resolved = await resolveTarget(page, action, ctx.accountId, ctx.pageId);
      if (resolved.error) { result.error = resolved.error; return result; }
      result.text = (await describeTarget(resolved.target.locator)).text || '';
      await resolved.target.locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
      result.ok = true;
      result.durationMs = Date.now() - started;
      return result;
    }
    let dx = 0;
    let dy = 0;
    if (v && typeof v === 'object') { dx = Number(v.deltaX || 0) || 0; dy = Number(v.deltaY || 0) || 0; }
    else { dy = Number(v) || 0; }
    dx = Math.max(-5000, Math.min(5000, dx));
    dy = Math.max(-5000, Math.min(5000, dy));
    try {
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      await page.mouse.move(Math.round(vp.width / 2), Math.round(vp.height / 2));
    } catch (e) { /* ignore */ }
    await page.mouse.wheel(dx, dy);
    result.ok = true;
    result.scrolled = { deltaX: dx, deltaY: dy };
    result.durationMs = Date.now() - started;
    return result;
  }

  if (type === 'press') {
    const key = String(action.value || '').trim();
    if (!key) { result.error = 'press 缺少 value（例如 Enter / Control+A）'; return result; }
    if (action.ref || action.selector) {
      const resolved = await resolveTarget(page, action, ctx.accountId, ctx.pageId);
      if (resolved.error) { result.error = resolved.error; return result; }
      await resolved.target.locator.focus({ timeout: 5000 }).catch(() => {});
    }
    await page.keyboard.press(key);
    result.ok = true;
    result.key = key;
    result.durationMs = Date.now() - started;
    return result;
  }

  const resolved = await resolveTarget(page, action, ctx.accountId, ctx.pageId, { allowHidden: type === 'upload' });
  if (resolved.error) { result.error = resolved.error; return result; }
  const locator = resolved.target.locator;
  const entry = resolved.entry;
  const info = await describeTarget(locator);
  result.text = info.text || (entry && entry.text) || '';
  result.tag = info.tag || (entry && entry.tag) || '';
  result.frameIndex = resolved.target.frameIndex;

  if (type === 'click') {
    const blocked = guardClick(action, entry, info, ctx.allowPublish);
    if (blocked) {
      result.blocked = true;
      result.error = blocked;
      return result;
    }
    if (info.disabled) { result.error = '元素处于 disabled 状态'; return result; }
    await locator.click({ timeout: 8000 });
    result.ok = true;
    result.durationMs = Date.now() - started;
    return result;
  }

  if (type === 'hover') {
    // 一点号等平台只有 hover 缩略图才出现「编辑/更换」；hover 不触发点击，不经过发布守卫。
    // 用鼠标坐标移动而不是 locator.hover()：hover 后出现的弹层会盖住原元素，Playwright 的
    // 稳定性/命中检查会一直等到超时（实测 8s），坐标移动既快又符合真实用户行为。
    await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    const box = await locator.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.move(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2));
    } else {
      await locator.hover({ timeout: 5000, force: true });
    }
    result.ok = true;
    result.durationMs = Date.now() - started;
    return result;
  }

  if (type === 'fill') {
    const value = action.value == null ? '' : String(action.value);
    if (value.length > 20000) { result.error = 'value 过长（>20000 字符）'; return result; }
    if (String(info.tag) === 'input' && String(info.type).toLowerCase() === 'file') {
      result.error = '这是文件选择框，请用 upload 动作';
      return result;
    }
    if (info.editable) {
      // contenteditable / Lexical：直接 innerText 赋值会被框架重渲染冲掉，走「聚焦 + 全选 + 键盘插入」
      await locator.click({ timeout: 8000 });
      await page.keyboard.press('Control+A');
      await page.keyboard.insertText(value);
      result.mode = 'keyboard';
    } else {
      await locator.fill(value, { timeout: 8000 });
      result.mode = 'fill';
    }
    result.ok = true;
    result.filled = clip(value, 200);
    result.durationMs = Date.now() - started;
    return result;
  }

  if (type === 'upload') {
    const v = validateFiles(action.files);
    if (v.error) { result.error = v.error; return result; }
    const isFileInput = String(info.tag) === 'input' && String(info.type).toLowerCase() === 'file';
    if (isFileInput) {
      if (action.nativeInput) await locator.setInputFiles(v.files, { timeout: 30000 });
      else await setFilesFromDataTransfer(locator, v.files, { timeout: 30000 });
    } else {
      // 点击按钮 → 拦截文件选择器
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 10000 });
      await locator.click({ timeout: 8000 });
      const chooser = await chooserPromise;
      await setFilesFromDataTransfer(chooser.element(), v.files, { timeout: 30000 });
    }
    result.ok = true;
    result.files = v.files.map((f) => path.basename(f));
    result.durationMs = Date.now() - started;
    return result;
  }

  result.error = '未实现的动作类型：' + type;
  return result;
}

/**
 * 执行一组动作：逐步跑，任何一步失败/被拦就停（避免后续动作误伤页面）。
 * dryRun=true 时只解析目标、报告会做什么，不产生任何点击/输入。
 */
async function act({ accountId, pageId, actions, dryRun = false, allowPublish = false, record = false, postSnapshot = true } = {}) {
  const acc = store.getAccount(accountId);
  if (!acc) return { ok: false, error: '账号不存在', status: 404 };
  if (!sessionFor(accountId)) return { ok: false, error: '该账号浏览器未运行', status: 409 };
  const list = Array.isArray(actions) ? actions.slice(0, MAX_ACTIONS_PER_CALL) : [];
  if (!list.length) return { ok: false, error: 'actions 不能为空', status: 400 };
  const page = resolvePage(accountId, pageId);
  if (!page) return { ok: false, error: '页面不存在或已关闭', status: 404 };
  const pid = pageIdOf(accountId, page);
  const ctx = { accountId, pageId: pid, allowPublish: !!allowPublish };
  const results = [];

  // 默认暂停接管录制，避免把 AI 调试动作混进用户操作数据集；record:true 用于自测/人工配合
  const pausedRecording = record ? null : pauseRecordingFor(accountId, 'act');
  try {
    for (let i = 0; i < list.length; i++) {
      const action = list[i] || {};
      if (dryRun) {
        const type = String(action.type || '').toLowerCase();
        const plan = { index: i, type, ref: action.ref || null, selector: action.selector || null, ok: false, dryRun: true };
        if (!ACTION_TYPES.has(type)) plan.error = '不支持的动作类型：' + type;
        else if (type === 'wait' || type === 'scroll' || type === 'press') {
          plan.ok = true;
          plan.would = type === 'wait' ? '等待 ' + (Number(action.value) || 500) + 'ms'
            : type === 'scroll' ? '滚动 ' + JSON.stringify(action.value || 0)
              : '按键 ' + action.value;
          if ((type === 'scroll' || type === 'press') && (action.ref || action.selector)) {
            const resolved = await resolveTarget(page, action, accountId, pid);
            if (resolved.error) { plan.ok = false; plan.error = resolved.error; }
            else plan.resolved = { frameIndex: resolved.target.frameIndex, text: (await describeTarget(resolved.target.locator)).text };
          }
        } else {
          const resolved = await resolveTarget(page, action, accountId, pid);
          if (resolved.error) plan.error = resolved.error;
          else {
            const info = await describeTarget(resolved.target.locator);
            plan.resolved = { frameIndex: resolved.target.frameIndex, tag: info.tag, text: info.text };
            const blocked = type === 'click' ? guardClick(action, resolved.entry, info, allowPublish) : null;
            if (blocked) { plan.blocked = true; plan.error = blocked; }
            else plan.ok = true;
          }
        }
        results.push(plan);
        if (!plan.ok) break;
        continue;
      }

      const r = await runOneAction(page, action, ctx);
      r.index = i;
      results.push(r);
      traceAppend(accountId, {
        source: 'ai-assist',
        kind: 'act',
        pageId: pid,
        index: i,
        action: { type: action.type, ref: action.ref || null, selector: action.selector || null, value: clip(action.value, 200), files: action.files || null },
        ok: r.ok,
        blocked: !!r.blocked,
        text: r.text || '',
        url: page.url(),
        jobId: jobContextFor(accountId).jobId,
      });
      if (!r.ok) break;
      // 动作间留一点人味/稳定时间
      await page.waitForTimeout(120);
    }
  } finally {
    if (pausedRecording) resumeRecording(pausedRecording);
  }

  const ok = results.length > 0 && results.every((r) => r.ok);
  let post = null;
  if (!dryRun && postSnapshot) {
    await page.waitForTimeout(300);
    post = await snapshot({ accountId, pageId: pid });
  }
  const failed = results.find((r) => !r.ok);
  return {
    ok,
    dryRun: !!dryRun,
    accountId,
    pageId: pid,
    url: page.url(),
    results,
    ...(failed ? { error: failed.error, blocked: !!failed.blocked } : {}),
    ...(post && post.ok ? { postSnapshot: post } : {}),
    tookAt: nowISO(),
  };
}

/* ============================================================================
 * learned.json：规则库（t9/t10 从这里取本地兜底规则）
 * ========================================================================== */

let learnedCache = { mtimeMs: 0, data: null };

function emptyLearned() { return { version: 1, updatedAt: null, rules: [] }; }

function loadLearned() {
  try {
    const st = fs.statSync(LEARNED_FILE);
    if (learnedCache.data && learnedCache.mtimeMs === st.mtimeMs) return learnedCache.data;
    const raw = JSON.parse(fs.readFileSync(LEARNED_FILE, 'utf8'));
    const data = { version: 1, updatedAt: raw.updatedAt || null, rules: Array.isArray(raw.rules) ? raw.rules : [] };
    learnedCache = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch (e) {
    return emptyLearned();
  }
}

function saveLearned(data) {
  ensureDirs();
  const payload = Object.assign({}, data, { version: 1, updatedAt: nowISO() });
  const tmp = LEARNED_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, LEARNED_FILE);
  try { learnedCache = { mtimeMs: fs.statSync(LEARNED_FILE).mtimeMs, data: payload }; } catch (e) { learnedCache = { mtimeMs: 0, data: payload }; }
  return payload;
}

function ruleId(platform, step, selector) {
  const crypto = require('crypto');
  return 'lr_' + crypto.createHash('sha1').update(String(platform) + '|' + String(step) + '|' + String(selector)).digest('hex').slice(0, 12);
}

function learn({ platform, step, selector, ref, evidence, note, success = true } = {}) {
  const p = String(platform || '').trim();
  const s = String(step || '').trim();
  const sel = String(selector || '').trim();
  if (!p || !s || !sel) return { ok: false, error: 'platform / step / selector 都是必填', status: 400 };
  if (sel.length > 2000) return { ok: false, error: 'selector 过长', status: 400 };
  const data = loadLearned();
  const id = ruleId(p, s, sel);
  let rule = data.rules.find((r) => r.id === id);
  const at = nowISO();
  if (!rule) {
    rule = {
      id, platform: p, step: s, selector: sel, ref: ref ? String(ref) : '',
      evidence: evidence ? clip(String(evidence), 2000) : '',
      note: note ? clip(String(note), 1000) : '',
      success: success !== false,
      successCount: success === false ? 0 : 1,
      failCount: success === false ? 1 : 0,
      createdAt: at, updatedAt: at,
    };
    data.rules.push(rule);
  } else {
    if (success === false) rule.failCount = (rule.failCount || 0) + 1;
    else { rule.successCount = (rule.successCount || 0) + 1; rule.success = true; }
    if (ref) rule.ref = String(ref);
    if (evidence) rule.evidence = clip(String(evidence), 2000);
    if (note) rule.note = clip(String(note), 1000);
    rule.updatedAt = at;
  }
  saveLearned(data);
  traceAppend('learned', { source: 'ai-assist', kind: 'learn', platform: p, step: s, selector: sel, success: success !== false, ruleId: id });
  return { ok: true, rule, total: data.rules.length };
}

function matchRules({ platform, step, action } = {}) {
  const p = String(platform || '').trim().toLowerCase();
  const keys = [step, action].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean);
  return loadLearned().rules
    .filter((r) => (r.successCount || 0) > 0)
    .filter((r) => !p || String(r.platform).toLowerCase() === p)
    .filter((r) => !keys.length || keys.some((k) => String(r.step).toLowerCase() === k || String(r.step).toLowerCase().includes(k) || k.includes(String(r.step).toLowerCase())))
    .sort((a, b) => (b.successCount || 0) - (a.successCount || 0) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** t9/t10 用：取一条最可信的本地规则；没有就返回 null（发布链继续走原有选择器） */
function lookup(query) {
  const rules = matchRules(query || {});
  return rules.length ? rules[0] : null;
}

/** 取所有匹配规则（可按优先级逐个尝试） */
function lookupAll(query) {
  return matchRules(query || {});
}

/* ============================================================================
 * 接管录制（重点）
 * ========================================================================== */

const recordings = new Map(); // recordingId -> recording
const AUTO_HISTORY = new Map(); // accountId -> need_confirm 签名，避免同一断点反复自动开录
let autoTimer = null;
let monitorRunning = false;
let autoEnabled = String(process.env.AH_AI_TAKEOVER || '1') !== '0';

function recordingId() {
  return 'rec_' + stamp() + '_' + Math.random().toString(36).slice(2, 7);
}

function activeRecordingFor(accountId) {
  for (const rec of recordings.values()) {
    if (rec.accountId === accountId && rec.status === 'recording') return rec;
  }
  return null;
}

/* ---------- 页面侧录制器（安装一次，之后靠 __ahRecord 绑定回传事件） ---------- */

function pageRecorderMain() {
  if (window.__AH_RECORDER_INSTALLED__) return;
  window.__AH_RECORDER_INSTALLED__ = true;

  const cssEscape = (v) => {
    const s = String(v == null ? '' : v);
    try { return window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c); }
    catch (e) { return s.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c); }
  };
  const attrSel = (name, v) => '[' + name + '="' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]';
  const countOf = (sel) => { try { return document.querySelectorAll(sel).length; } catch (e) { return -1; } };
  const unique = (sel) => !!sel && countOf(sel) === 1;

  const selectorOf = (el) => {
    if (!el || el.nodeType !== 1) return '';
    try {
      if (el.id && unique('#' + cssEscape(el.id))) return '#' + cssEscape(el.id);
      for (const name of ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'name', 'aria-label', 'placeholder', 'title']) {
        const v = el.getAttribute(name);
        if (!v || v.length > 80) continue;
        const sel = el.tagName.toLowerCase() + attrSel(name, v);
        if (unique(sel)) return sel;
      }
      const parts = [];
      let node = el;
      let depth = 0;
      while (node && node.nodeType === 1 && depth < 8) {
        const tag = node.tagName.toLowerCase();
        if (tag === 'html' || tag === 'body') { parts.unshift(tag); break; }
        let part = tag;
        if (node.id && unique('#' + cssEscape(node.id))) { parts.unshift('#' + cssEscape(node.id)); break; }
        const parent = node.parentElement;
        if (parent) {
          const same = Array.prototype.slice.call(parent.children).filter((c) => c.tagName === node.tagName);
          if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
        }
        parts.unshift(part);
        node = node.parentElement;
        depth++;
      }
      return parts.join(' > ');
    } catch (e) { return ''; }
  };

  const textOf = (el) => {
    try {
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        return String(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').slice(0, 160);
      }
      return String(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    } catch (e) { return ''; }
  };

  const bboxOf = (el) => {
    try {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    } catch (e) { return null; }
  };

  const describe = (el) => {
    if (!el || el.nodeType !== 1) return { selector: '', text: '', tag: '', role: '', bbox: null };
    const tag = el.tagName.toLowerCase();
    const type = String(el.type || '').toLowerCase();
    return {
      selector: selectorOf(el),
      text: textOf(el),
      tag,
      role: String(el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : el.isContentEditable ? 'textbox' : tag)),
      bbox: bboxOf(el),
      inputType: type,
      name: String(el.getAttribute('name') || ''),
      placeholder: String(el.getAttribute('placeholder') || ''),
      href: tag === 'a' ? String(el.getAttribute('href') || '').slice(0, 500) : '',
    };
  };

  const send = (event) => {
    try {
      const cfg = window.__AH_RECORDER_CFG__ || {};
      // 绑定名兜底：exposeFunction 注册在 window.__ahRecord 上，CFG 可能尚未注入（录制器先于 start 安装）
      const fn = window[cfg.binding || '__ahRecord'];
      if (typeof fn !== 'function') return;
      event.href = location.href;
      event.frameUrl = location.href;
      event.title = document.title;
      event.ahTs = Date.now();
      fn(JSON.stringify(event));
    } catch (e) { /* 录制绝不能影响页面 */ }
  };

  const MASK = '••••••';
  const safeValue = (el) => {
    try {
      const type = String(el.type || '').toLowerCase();
      if (type === 'password') return MASK;
      if (type === 'file') return '（文件选择）';
      if (type === 'checkbox' || type === 'radio') return !!el.checked;
      return String(el.value == null ? '' : el.value).slice(0, 1000);
    } catch (e) { return ''; }
  };

  const targetOf = (e) => {
    try {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
      return (path && path[0]) || e.target;
    } catch (err) { return e.target; }
  };

  // 1) 按下：作为"动作前"截图时机
  document.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    const el = targetOf(e);
    const info = describe(el);
    send(Object.assign({ eventType: 'step-begin', sourceEvent: 'pointerdown' }, info));
  }, true);

  // 2) 点击
  document.addEventListener('click', (e) => {
    const el = targetOf(e);
    const info = describe(el);
    send(Object.assign({ eventType: 'click', sourceEvent: 'click', trusted: !!e.isTrusted, detail: e.detail || 1 }, info));
  }, true);

  // 3) 文件选择：记录文件名（值不是页面内容）
  document.addEventListener('change', (e) => {
    const el = targetOf(e);
    if (!el || el.nodeType !== 1) return;
    if (String(el.type || '').toLowerCase() === 'file') {
      let files = [];
      try { files = Array.prototype.slice.call(el.files || []).map((f) => ({ name: f.name, size: f.size, type: f.type || '' })); } catch (err) { files = []; }
      send(Object.assign({ eventType: 'file', sourceEvent: 'change', files, trusted: !!e.isTrusted }, describe(el)));
      return;
    }
    const info = describe(el);
    send(Object.assign({ eventType: 'change', sourceEvent: 'change', value: safeValue(el), trusted: !!e.isTrusted }, info));
  }, true);

  // 4) 文本输入：按元素防抖，只记最终值；密码掩码
  const inputTimers = new WeakMap();
  document.addEventListener('input', (e) => {
    const el = targetOf(e);
    if (!el || el.nodeType !== 1) return;
    if (String(el.type || '').toLowerCase() === 'file') return;
    let prev = inputTimers.get(el);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      inputTimers.delete(el);
      send(Object.assign({ eventType: 'input', sourceEvent: 'input', value: safeValue(el), trusted: !!e.isTrusted }, describe(el)));
    }, 450);
    inputTimers.set(el, timer);
  }, true);

  // 5) 按键：只录组合键与功能键，不录普通字符（字符已由 input 事件记录，避免二次泄露）
  const SPECIAL_KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space']);
  document.addEventListener('keydown', (e) => {
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    const key = String(e.key || '');
    if (!mods.length && !SPECIAL_KEYS.has(key)) return;
    const combo = (mods.length ? mods.join('+') + '+' : '') + key;
    send(Object.assign({ eventType: 'press', sourceEvent: 'keydown', key: combo, trusted: !!e.isTrusted }, describe(targetOf(e))));
  }, true);

  // 6) 页面跳转：history patch + popstate/hashchange
  try {
    const wrapHistory = (name) => {
      const orig = history[name];
      if (typeof orig !== 'function' || orig.__ahWrapped) return;
      const wrapped = function () {
        const ret = orig.apply(this, arguments);
        send({ eventType: 'navigate', sourceEvent: name, value: location.href, trusted: false });
        return ret;
      };
      wrapped.__ahWrapped = true;
      history[name] = wrapped;
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
  } catch (e) { /* ignore */ }
  window.addEventListener('popstate', () => send({ eventType: 'navigate', sourceEvent: 'popstate', value: location.href }));
  window.addEventListener('hashchange', () => send({ eventType: 'navigate', sourceEvent: 'hashchange', value: location.href }));
  document.addEventListener('submit', (e) => {
    const form = e.target;
    send({ eventType: 'submit', sourceEvent: 'submit', value: '', selector: selectorOf(form), text: textOf(form).slice(0, 100), trusted: !!e.isTrusted });
  }, true);
}

const RECORDER_BINDING = '__ahRecord';

function parseJsonQuiet(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

async function ensureRecorderInstalled(page) {
  if (!page.__ahRecorderReady) {
    try { await page.exposeFunction(RECORDER_BINDING, (raw) => onRecordEvent(page, raw)); } catch (e) { /* 已暴露过 */ }
    page.__ahRecorderReady = true;
  }
  try { await page.addInitScript(pageRecorderMain); } catch (e) { /* ignore */ }
  try { await page.evaluate(pageRecorderMain); } catch (e) { /* 当前文档也装一份 */ }
}

function isRecordableUrl(rec, url) {
  const u = String(url || '');
  if (!u || /^(about:|chrome:|devtools:|edge:|extension:)/i.test(u)) return false;
  if (rec.startUrls.has(u)) return true;
  let host = '';
  try { host = new URL(u).hostname; } catch (e) { return false; }
  const sameStartHost = rec.startHosts.has(host);
  const okPlatformHost = Array.from(rec.platformHosts).some((h) => host === h || host.endsWith('.' + h.replace(/^www\./, '')));
  if (!sameStartHost && !okPlatformHost) return false;
  // 同 host 也要是发布相关路径：避免用户从发布页点回创作中心首页后把首页操作也录进去
  return /(publish|upload|editor|edit|create|writing|video|article|content|manage|draft)/i.test(u);
}

function platformHostsFor(acc) {
  const p = platformOf(acc);
  const urls = [p.publish && p.publish.url, p.homeUrl, p.loginUrl, p.contentUrl].filter(Boolean);
  const hosts = new Set();
  for (const u of urls) { try { hosts.add(new URL(u).hostname); } catch (e) { /* ignore */ } }
  return hosts;
}

function platformKey(acc) { return String(acc.platform || ''); }

function schedulePersist(rec) {
  if (rec.persistTimer) return;
  rec.persistTimer = setTimeout(() => {
    rec.persistTimer = null;
    persistRecording(rec);
  }, PERSIST_DEBOUNCE);
}

function persistRecording(rec) {
  try {
    fs.mkdirSync(rec.dir, { recursive: true });
    const payload = {
      id: rec.id, accountId: rec.accountId, platform: rec.platform, name: rec.name,
      note: rec.note, auto: !!rec.auto, status: rec.status,
      startedAt: rec.startedAt, stoppedAt: rec.stoppedAt || null,
      stopReason: rec.stopReason || '',
      pageIds: Array.from(rec.pageIds), pages: Array.from(rec.pageUrls),
      actionCount: rec.actions.length,
      counts: countActions(rec.actions),
      screenshots: rec.screenshots,
      actions: rec.actions,
      suggestions: rec.suggestions || [],
    };
    fs.writeFileSync(path.join(rec.dir, 'recording.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } catch (e) { /* 落盘失败不中断录制 */ }
}

function countActions(actions) {
  const counts = {};
  for (const a of actions) counts[a.type] = (counts[a.type] || 0) + 1;
  return counts;
}

function pushRecordingAction(rec, action) {
  if (rec.actions.length >= MAX_RECORDING_ACTIONS) {
    rec.truncated = true;
    return null;
  }
  rec.seq++;
  action.seq = rec.seq;
  action.ts = nowISO();
  action.elapsedMs = Date.now() - rec.startedAtMs;
  action.pageUrl = action.pageUrl || (rec.page && rec.page.url());
  action.jobId = rec.jobId;
  action.step = rec.step;
  rec.actions.push(action);
  schedulePersist(rec);
  traceAppend(rec.accountId, {
    source: 'takeover',
    kind: 'action',
    recordingId: rec.id,
    pageId: rec.pageId,
    action,
    jobId: rec.jobId,
    step: rec.step,
  });
  return action;
}

async function takeShot(rec, action, phase) {
  if (!rec || rec.status !== 'recording' || !rec.page || rec.page.isClosed()) return null;
  const now = Date.now();
  if (now - rec.lastShotAt < SHOT_MIN_MS) return rec.lastShot || null;
  rec.lastShotAt = now;
  const name = String(action && action.seq != null ? action.seq : 'x').padStart(4, '0') + '-' + phase + '-' + stamp() + '.png';
  const abs = path.join(rec.dir, 'shots', name);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    await rec.page.screenshot({ path: abs, timeout: 10000, fullPage: false });
    const item = { file: 'shots/' + name, abs, rel: relToRoot(abs), phase, at: nowISO(), seq: action ? action.seq : null };
    rec.screenshots.push(item);
    rec.lastShot = item;
    return item;
  } catch (e) {
    return null;
  }
}

async function onRecordEvent(page, raw) {
  const rec = page.__ahActiveRecording;
  if (!rec || rec.status !== 'recording' || rec.paused) return;
  if (!page || page.isClosed()) return;
  const ev = typeof raw === 'string' ? parseJsonQuiet(raw) : raw;
  if (!ev || !ev.eventType) return;
  // 顶层页面/新标签页才做 URL 白名单判断；iframe 内的事件属于当前发布页的一部分
  // （汽车之家封面编辑器是跨域 iframe posterdesign.autohome.com.cn），不能按顶层 URL 过滤掉。
  const eventHref = ev.href || page.url();
  if (eventHref === page.url() && !isRecordableUrl(rec, page.url())) return;
  const eventType = String(ev.eventType);
  const pageUrl = eventHref;

  if (eventType === 'step-begin') {
    // 先记住"动作前"截图，等真正的 click/input 到来时挂上去
    const shot = await takeShot(rec, null, 'before');
    if (shot) rec.pendingShot = shot;
    return;
  }

  const base = {
    type: eventType,
    selector: ev.selector || '',
    text: clip(ev.text || '', 200),
    tag: ev.tag || '',
    role: ev.role || '',
    bbox: ev.bbox || null,
    inputType: ev.inputType || '',
    name: ev.name || '',
    placeholder: ev.placeholder || '',
    frameUrl: ev.frameUrl || pageUrl,
    trusted: ev.trusted !== false,
    pageUrl,
  };
  if (eventType === 'click') {
    if (rec.lastAction && rec.lastAction.type === 'click' && rec.lastAction.selector === base.selector && Date.now() - rec.lastActionAt < 250) return;
    base.type = 'click';
    base.clickCount = ev.detail || 1;
    const act = pushRecordingAction(rec, base);
    if (!act) return;
    act.shotBefore = rec.pendingShot ? rec.pendingShot.rel : null;
    rec.pendingShot = null;
    rec.lastAction = act;
    rec.lastActionAt = Date.now();
    setTimeout(async () => {
      const shot = await takeShot(rec, act, 'after');
      if (shot) act.shotAfter = shot.rel;
      schedulePersist(rec);
    }, AFTER_SHOT_DELAY);
    return;
  }
  if (eventType === 'input' || eventType === 'change') {
    const value = ev.value;
    if (rec.lastAction && rec.lastAction.type === 'input' && rec.lastAction.selector === base.selector && Date.now() - rec.lastActionAt < 1200) {
      rec.lastAction.value = value;
      rec.lastActionAt = Date.now();
      return;
    }
    base.type = 'input';
    base.value = value;
    if (base.inputType === 'password') base.value = '••••••';
    const act = pushRecordingAction(rec, base);
    if (!act) return;
    act.shotBefore = rec.pendingShot ? rec.pendingShot.rel : null;
    rec.pendingShot = null;
    rec.lastAction = act;
    rec.lastActionAt = Date.now();
    setTimeout(async () => {
      const shot = await takeShot(rec, act, 'after');
      if (shot) act.shotAfter = shot.rel;
      schedulePersist(rec);
    }, AFTER_SHOT_DELAY);
    return;
  }
  if (eventType === 'file') {
    base.type = 'upload';
    base.files = (ev.files || []).map((f) => ({ name: f.name, size: f.size, type: f.type }));
    const act = pushRecordingAction(rec, base);
    if (act) {
      act.shotBefore = rec.pendingShot ? rec.pendingShot.rel : null;
      rec.pendingShot = null;
    }
    return;
  }
  if (eventType === 'press') {
    base.type = 'press';
    base.key = ev.key || '';
    pushRecordingAction(rec, base);
    return;
  }
  if (eventType === 'navigate') {
    if (rec.lastAction && rec.lastAction.type === 'navigate' && rec.lastAction.value === ev.value) return;
    base.type = 'navigate';
    base.value = ev.value || pageUrl;
    const act = pushRecordingAction(rec, base);
    if (act) {
      setTimeout(async () => {
        const shot = await takeShot(rec, act, 'after');
        if (shot) act.shotAfter = shot.rel;
        schedulePersist(rec);
      }, AFTER_SHOT_DELAY + 300);
    }
    return;
  }
  if (eventType === 'submit') {
    base.type = 'submit';
    pushRecordingAction(rec, base);
    return;
  }
}

async function attachPageToRecording(rec, page) {
  if (!page || page.isClosed()) return false;
  if (rec.attachedPages.has(page)) return true;
  if (!isRecordableUrl(rec, page.url()) && page !== rec.page) return false;
  rec.attachedPages.add(page);
  const pid = pageIdOf(rec.accountId, page);
  rec.pageIds.add(pid);
  rec.pageUrls.add(page.url());
  try {
    await ensureRecorderInstalled(page);
    page.__ahActiveRecording = rec;
  } catch (e) { /* ignore */ }

  const onChooser = async (chooser) => {
    if (rec.status !== 'recording' || rec.paused) return;
    let names = [];
    try { names = (chooser.files ? chooser.files() : []).map((f) => path.basename(f)); } catch (e) { names = []; }
    /* 接管期间文件必须由我们交给页面。
     * Playwright 一旦接管 file 选择器，原生文件对话框根本不会出现在屏幕上（虚拟屏更看不到），
     * 用户点「上传封面」只会看到页面毫无反应 —— 2026-11-16 视频号/抖音实测：
     * 录制里全是「点封面缩略图 → 点隐藏 input → filechooser files=[]」的重复点击，一次都没成。
     * 这里按 input 的 accept 从当前任务的素材里挑一个替他交上去，并把"代选"记进数据集，
     * 后面的 learned 规则就按"哪个 selector + 哪类文件"来生成。
     * AH_AI_TAKEOVER_FILES=0 关掉代选，退回只记录。 */
    const autoFiles = String(process.env.AH_AI_TAKEOVER_FILES || '1') !== '0';
    let filled = null;
    let skipReason = '';
    if (autoFiles) {
      try {
        const el = chooser.element ? chooser.element() : null;
        const accept = el ? String((await el.getAttribute('accept').catch(() => '')) || '').toLowerCase() : '';
        const wantImage = /image|jpe?g|png|webp|gif/.test(accept);
        const wantVideo = /video|mp4|mov|avi/.test(accept);
        const media = jobMediaFor(rec.accountId);
        let want = '';
        if (wantImage && !wantVideo) want = 'cover';
        else if (wantVideo && !wantImage) want = 'video';
        else {
          // accept 写成 image/video 都收（或者没写）：页面上已经有视频时按封面处理，
          // 否则当视频上传 —— 这正是人工接管时两种点击的形态差异
          const hasVideo = await page.evaluate(() => [...document.querySelectorAll('video')]
            .some((v) => v.getClientRects().length && !v.error)).catch(() => false);
          want = hasVideo && media.cover ? 'cover' : (media.video ? 'video' : 'cover');
        }
        let file = media[want];
        /* 视频号封面只认 3:4（2026-11-16 实测：把 1080×1920 的 9:16 原图选进去，
           弹窗预览不变、「确认」一直灰着；换成按 3:4 预裁的派生图后立刻生效）。
           所以接管代选封面时，视频号优先给派生图，派生失败才退回原图。 */
        if (file && want === 'cover' && media.platform === 'channels') {
          try {
            const coverDerive = require('./cover-derive');
            const derived = await coverDerive.deriveCover(file, '3:4');
            if (derived && derived.path && fs.existsSync(derived.path)) file = derived.path;
          } catch (e) { /* 派生失败用原图 */ }
        }
        if (!file) skipReason = '当前任务里没有可用的' + (want === 'cover' ? '封面图' : '视频文件');
        else {
          await chooser.setFiles([file]);
          filled = { kind: want, file: relToRoot(file) };
        }
      } catch (e) {
        skipReason = '代选文件失败：' + clip(e.message, 120);
      }
    } else {
      skipReason = 'AH_AI_TAKEOVER_FILES=0';
    }
    const act = pushRecordingAction(rec, {
      type: 'filechooser', selector: '', text: '文件选择器', files: names.map((name) => ({ name })),
      autoFilled: !!filled,
      filledKind: filled ? filled.kind : '',
      filledFile: filled ? filled.file : '',
      skipReason: filled ? '' : skipReason,
      pageUrl: page.url(),
    });
    if (act) {
      const shot = await takeShot(rec, act, 'after');
      if (shot) act.shotAfter = shot.rel;
    }
  };
  const onDialog = async (dialog) => {
    if (rec.status !== 'recording') return;
    let handled = 'accept';
    try {
      if (dialog.type() === 'confirm' || dialog.type() === 'prompt') { handled = 'dismiss'; await dialog.dismiss(); }
      else { handled = 'accept'; await dialog.accept(); }
    } catch (e) { handled = 'error'; }
    pushRecordingAction(rec, {
      type: 'dialog', selector: '', text: clip(dialog.message(), 300), dialogType: dialog.type(), handled,
      pageUrl: page.url(),
    });
  };
  const onFrameNav = (frame) => {
    if (rec.status !== 'recording' || rec.paused) return;
    if (frame !== page.mainFrame()) return;
    if (!isRecordableUrl(rec, frame.url())) return;
    if (rec.lastAction && rec.lastAction.type === 'navigate' && rec.lastAction.value === frame.url()) return;
    const act = pushRecordingAction(rec, { type: 'navigate', selector: '', text: '', value: frame.url(), pageUrl: frame.url(), via: 'framenavigated' });
    if (act) {
      setTimeout(async () => {
        const shot = await takeShot(rec, act, 'after');
        if (shot) act.shotAfter = shot.rel;
        schedulePersist(rec);
      }, AFTER_SHOT_DELAY + 300);
    }
  };
  const onPopup = async (popup) => {
    if (rec.status !== 'recording') return;
    try {
      await popup.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      await attachPageToRecording(rec, popup);
    } catch (e) { /* ignore */ }
  };
  const onPageClose = () => {
    rec.attachedPages.delete(page);
    if (page.__ahActiveRecording === rec) page.__ahActiveRecording = null;
  };
  const listeners = [
    [page, 'filechooser', onChooser], [page, 'dialog', onDialog],
    [page, 'framenavigated', onFrameNav], [page, 'popup', onPopup], [page, 'close', onPageClose],
  ];
  for (const [target, event, fn] of listeners) {
    try { target.on(event, fn); rec.listeners.push([target, event, fn]); } catch (e) { /* ignore */ }
  }
  return true;
}

async function startTakeover({ accountId, note = '', auto = false, pageId = null, _page = null, _forceUrl = false } = {}) {
  const acc = store.getAccount(accountId);
  if (!acc) return { ok: false, error: '账号不存在', status: 404 };
  if (activeRecordingFor(accountId)) {
    const active = activeRecordingFor(accountId);
    return { ok: false, error: '该账号已有录制进行中：' + active.id, recordingId: active.id, status: 409 };
  }
  let page = _page || resolvePage(accountId, pageId);
  if (!page) return { ok: false, error: '该账号浏览器未运行或没有可用页面（先打开账号）', status: 409 };
  if (page.isClosed && page.isClosed()) return { ok: false, error: '页面已关闭', status: 409 };

  const platform = platformOf(acc);
  const id = recordingId();
  const dir = path.join(TAKEOVER_DIR, dateDir(), safeId(accountId) + '-' + id);
  fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
  const ctx = jobContextFor(accountId);
  const rec = {
    id, accountId, platform: platformKey(acc), name: acc.name || acc.nickname || '',
    note: clip(note, 500), auto: !!auto,
    startedAt: nowISO(), startedAtMs: Date.now(), stoppedAt: null,
    status: 'recording', dir, page, pageId: pageIdOf(accountId, page),
    pageIds: new Set(), pageUrls: new Set([page.url()]),
    platformHosts: platformHostsFor(acc), startUrls: new Set([page.url()]), startHosts: new Set(),
    actions: [], screenshots: [], listeners: [], attachedPages: new Set(), seq: 0,
    lastShotAt: 0, lastShot: null, pendingShot: null, paused: false, truncated: false,
    jobId: ctx.jobId, step: ctx.step, suggestions: [],
    timers: new Set(),
  };
  try { rec.startHosts.add(new URL(page.url()).hostname); } catch (e) { /* ignore */ }
  recordings.set(id, rec);
  await attachPageToRecording(rec, page);
  // 同一账号上下文里后出现的页面也要能被接住（但不录无关标签页）
  const session = sessionFor(accountId);
  if (session && session.context) {
    const onPage = async (p) => {
      if (rec.status !== 'recording') return;
      try { await attachPageToRecording(rec, p); } catch (e) { /* ignore */ }
    };
    try { session.context.on('page', onPage); rec.listeners.push([session.context, 'page', onPage]); } catch (e) { /* ignore */ }
  }
  persistRecording(rec);
  traceAppend(accountId, {
    source: 'takeover', kind: 'start', recordingId: id, auto: !!auto, note: rec.note,
    pageId: rec.pageId, url: page.url(), jobId: rec.jobId, step: rec.step,
  });
  return {
    ok: true, recordingId: id, accountId, platform: rec.platform, auto: !!auto,
    pageId: rec.pageId, url: page.url(), startedAt: rec.startedAt,
    jobId: rec.jobId, step: rec.step,
    hint: '录制中：在平台窗口里正常操作即可。停止后调用 /takeover/:id 或 /takeover/stop 导出动作序列、截图与选择器建议。',
  };
}

function pauseRecordingFor(accountId, reason) {
  const rec = activeRecordingFor(accountId);
  if (!rec) return null;
  rec.paused = true;
  rec.pauseReason = reason || 'automation';
  rec.pauseUntil = Date.now() + 1500;
  traceAppend(accountId, { source: 'takeover', kind: 'pause', recordingId: rec.id, reason: rec.pauseReason });
  return rec;
}

function resumeRecording(rec) {
  if (!rec) return;
  // 动作结束后不能立刻恢复：input 事件有 450ms 防抖，立刻恢复会把自动化刚输入的值
  // 在防抖回调里记成“用户操作”。pauseUntil 留出的静默窗口覆盖这个尾巴。
  const delay = Math.max(0, (rec.pauseUntil || 0) - Date.now());
  if (delay > 0) {
    const timer = setTimeout(() => { rec.timers.delete(timer); resumeRecording(rec); }, delay);
    rec.timers.add(timer);
    return;
  }
  rec.paused = false;
  rec.pauseReason = '';
  rec.pauseUntil = 0;
  rec.lastAction = null;
  traceAppend(rec.accountId, { source: 'takeover', kind: 'resume', recordingId: rec.id });
}

function buildSuggestions(rec) {
  const bySelector = new Map();
  for (const a of rec.actions) {
    if (!a.selector) continue;
    // body/html 上的 press/click 只是聚焦空白处，没有选择器价值，不作为规则候选
    if (a.selector === 'body' || a.selector === 'html') continue;
    if (!['click', 'input', 'upload', 'filechooser', 'press'].includes(a.type)) continue;
    const key = a.type + '|' + a.selector;
    if (!bySelector.has(key)) {
      bySelector.set(key, {
        type: a.type, selector: a.selector, ref: a.ref || null,
        text: a.text || '', value: a.type === 'input' ? '' : undefined,
        hits: 0, firstAt: a.ts, lastAt: a.ts, pageUrl: a.pageUrl,
        frameUrl: a.frameUrl, bbox: a.bbox, inputType: a.inputType || '',
      });
    }
    const s = bySelector.get(key);
    s.hits++;
    s.lastAt = a.ts;
    if (a.text && !s.text) s.text = a.text;
  }
  const out = [];
  for (const s of bySelector.values()) {
    const { step, label } = stepFor(s);
    out.push(Object.assign({}, s, {
      step, label,
      confidence: Math.min(1, 0.35 + s.hits * 0.15),
      learnPayload: {
        platform: rec.platform,
        step,
        selector: s.selector,
        ref: s.ref || '',
        evidence: '接管录制 ' + rec.id + '：' + s.type + ' ' + (s.text || s.selector) + '（命中 ' + s.hits + ' 次）',
        note: '用户手动接管时验证过的选择器，建议优先于硬编码选择器',
        success: true,
      },
    }));
  }
  out.sort((a, b) => b.hits - a.hits || String(a.lastAt).localeCompare(String(b.lastAt)));
  return out.slice(0, 50);
}

function stepFor(suggestion) {
  const t = String((suggestion.text || '') + ' ' + (suggestion.selector || '') + ' ' + (suggestion.inputType || ''));
  if (/封面|cover|poster|缩略图/i.test(t)) return { step: 'cover', label: '封面' };
  if (/标题|title/i.test(t)) return { step: 'title', label: '标题' };
  if (/简介|描述|文案|正文|摘要|desc|description|content/i.test(t)) return { step: 'description', label: '描述/正文' };
  if (/上传|upload|选择文件|视频文件|添加视频/i.test(t)) return { step: 'upload', label: '上传' };
  if (/发布|提交|publish|submit/i.test(t)) return { step: 'publish', label: '发布' };
  if (/话题|tag|topic/i.test(t)) return { step: 'topic', label: '话题' };
  if (/声明|原创|declaration/i.test(t)) return { step: 'declaration', label: '声明' };
  return { step: suggestion.type === 'input' ? 'input' : 'click', label: suggestion.text ? clip(suggestion.text, 20) : suggestion.type };
}

function stopTakeover({ recordingId, reason = 'manual' } = {}) {
  const rec = recordings.get(String(recordingId || ''));
  if (!rec) {
    // 支持用 accountId 停掉该账号正在进行的录制
    const byAccount = activeRecordingFor(recordingId);
    if (byAccount) return stopTakeover({ recordingId: byAccount.id, reason });
    return { ok: false, error: '录制不存在：' + recordingId, status: 404 };
  }
  if (rec.status !== 'recording') return { ok: true, alreadyStopped: true, recording: summarizeRecording(rec) };
  rec.status = 'stopped';
  rec.stoppedAt = nowISO();
  rec.stopReason = reason;
  rec.paused = false;
  for (const [target, event, fn] of rec.listeners) {
    try { target.off(event, fn); } catch (e) { /* ignore */ }
  }
  rec.listeners = [];
  for (const page of rec.attachedPages) {
    try { if (page.__ahActiveRecording === rec) page.__ahActiveRecording = null; } catch (e) { /* ignore */ }
  }
  rec.attachedPages.clear();
  if (rec.page) { try { if (rec.page.__ahActiveRecording === rec) rec.page.__ahActiveRecording = null; } catch (e) { /* ignore */ } }
  for (const t of rec.timers) clearTimeout(t);
  rec.timers.clear();
  rec.suggestions = buildSuggestions(rec);
  persistRecording(rec);
  traceAppend(rec.accountId, {
    source: 'takeover', kind: 'stop', recordingId: rec.id, reason: rec.stopReason,
    actionCount: rec.actions.length, screenshotCount: rec.screenshots.length,
    jobId: rec.jobId, step: rec.step,
  });
  return { ok: true, recording: summarizeRecording(rec) };
}

function summarizeRecording(rec) {
  return {
    ok: true,
    recordingId: rec.id,
    accountId: rec.accountId,
    platform: rec.platform,
    name: rec.name,
    note: rec.note,
    auto: !!rec.auto,
    status: rec.status,
    startedAt: rec.startedAt,
    stoppedAt: rec.stoppedAt,
    stopReason: rec.stopReason || '',
    durationMs: (rec.stoppedAt ? Date.parse(rec.stoppedAt) : Date.now()) - rec.startedAtMs,
    pageIds: Array.from(rec.pageIds),
    pages: Array.from(rec.pageUrls),
    actionCount: rec.actions.length,
    counts: countActions(rec.actions),
    truncated: !!rec.truncated,
    screenshots: rec.screenshots,
    screenshotCount: rec.screenshots.length,
    actions: rec.actions,
    suggestions: rec.suggestions || buildSuggestions(rec),
    learnPayloads: (rec.suggestions || buildSuggestions(rec)).map((s) => s.learnPayload),
    dir: relToRoot(rec.dir),
    jobId: rec.jobId,
    step: rec.step,
  };
}

function listTakeovers({ limit = 50 } = {}) {
  const seen = new Set();
  const out = [];
  for (const rec of recordings.values()) {
    seen.add(rec.id);
    out.push(topSummary(rec));
  }
  // 磁盘上的历史录制（服务重启后仍可查）
  try {
    const root = TAKEOVER_DIR;
    const days = fs.readdirSync(root).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
    for (const day of days) {
      const dayDir = path.join(root, day);
      for (const name of fs.readdirSync(dayDir)) {
        const file = path.join(dayDir, name, 'recording.json');
        if (!fs.existsSync(file)) continue;
        try {
          const data = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (!data || !data.id || seen.has(data.id)) continue;
          seen.add(data.id);
          out.push(topSummary(data));
        } catch (e) { /* ignore broken file */ }
      }
      if (out.length >= limit) break;
    }
  } catch (e) { /* ignore */ }
  out.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  return out.slice(0, limit);
}

function topSummary(rec) {
  return {
    recordingId: rec.id, accountId: rec.accountId, platform: rec.platform,
    note: rec.note, auto: !!rec.auto, status: rec.status,
    startedAt: rec.startedAt, stoppedAt: rec.stoppedAt || null,
    actionCount: rec.actionCount != null ? rec.actionCount : (rec.actions || []).length,
    screenshotCount: rec.screenshotCount != null ? rec.screenshotCount : (rec.screenshots || []).length,
    dir: rec.dir ? (path.isAbsolute(rec.dir) ? relToRoot(rec.dir) : rec.dir) : '',
  };
}

function getTakeover(id) {
  const rec = recordings.get(String(id || ''));
  if (rec) return summarizeRecording(rec);
  try {
    const days = fs.readdirSync(TAKEOVER_DIR).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
    for (const day of days) {
      for (const name of fs.readdirSync(path.join(TAKEOVER_DIR, day))) {
        const file = path.join(TAKEOVER_DIR, day, name, 'recording.json');
        if (!fs.existsSync(file)) continue;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data && data.id === id) {
          return Object.assign({ ok: true, screenshots: [], actions: [], suggestions: [], learnPayloads: [] }, data, {
            screenshotCount: (data.screenshots || []).length,
            actionCount: (data.actions || []).length,
          });
        }
      }
    }
  } catch (e) { /* ignore */ }
  return null;
}

/* ============================================================================
 * 自动模式：任务停在 need_confirm 且没有自动步骤在跑 → 自动开录
 * ========================================================================== */

function ensureAutoMonitor() {
  if (!autoEnabled || autoTimer) return;
  autoTimer = setInterval(() => { monitorTick().catch(() => {}); }, 8000);
  if (autoTimer.unref) autoTimer.unref();
}

async function monitorTick() {
  if (!autoEnabled || monitorRunning) return;
  monitorRunning = true;
  try {
  const jobs = rawJobs().slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  // 1) 自动停止：need_confirm 已解除 / 账号已换任务 / 浏览器已关闭 → 收尾导出
  for (const rec of Array.from(recordings.values())) {
    if (rec.status !== 'recording' || !rec.auto) continue;
    if (!sessionFor(rec.accountId)) { stopTakeover({ recordingId: rec.id, reason: 'auto: 浏览器已关闭' }); continue; }
    const ctx = jobContextFor(rec.accountId);
    if (!ctx.jobId) { stopTakeover({ recordingId: rec.id, reason: 'auto: 任务记录消失' }); continue; }
    if (ctx.jobId !== rec.jobId) { stopTakeover({ recordingId: rec.id, reason: 'auto: 账号已开始新任务' }); continue; }
    if (ctx.itemStatus && ctx.itemStatus !== 'need_confirm') {
      stopTakeover({ recordingId: rec.id, reason: 'auto: 人工确认已完成（' + ctx.itemStatus + '）' });
    }
  }
  // 2) 自动开始：账号有运行中的浏览器 + 最新条目 need_confirm + 没有正在执行的步骤
  for (const acc of store.listAccounts()) {
    if (!sessionFor(acc.id)) continue;
    if (activeRecordingFor(acc.id)) continue;
    const ctx = jobContextFor(acc.id);
    if (!ctx.jobId || ctx.itemStatus !== 'need_confirm') continue;
    if (ctx.autoConfirm === 'pending') continue; // 后台核验还在跑，别抢
    if (accountBusy(acc.id, jobs)) continue;
    const signature = ctx.jobId + ':' + (ctx.itemAt || '') + ':' + (ctx.message || '');
    if (AUTO_HISTORY.get(acc.id) === signature) continue;
    const page = resolvePage(acc.id);
    if (!page) continue;
    try {
      const r = await startTakeover({ accountId: acc.id, note: '自动：任务停在人工确认（' + (ctx.message || ctx.step || '') + '）', auto: true, pageId: pageIdOf(acc.id, page) });
      if (r.ok) AUTO_HISTORY.set(acc.id, signature);
      else AUTO_HISTORY.set(acc.id, signature); // 失败也记下，避免每 8s 重试吵人
    } catch (e) { /* ignore */ }
  }
  } finally {
    monitorRunning = false;
  }
}

/* ============================================================================
 * HTTP 路由
 * ========================================================================== */

function tokenOk(req) {
  const expected = process.env.AH_AI_ASSIST_TOKEN || '';
  if (!expected) return true;
  const got = req.get('x-ai-assist-token') || (req.query && req.query.token) || (req.body && req.body.token) || '';
  return String(got) === String(expected);
}

function jsonError(res, status, message) {
  return res.status(status).json({ ok: false, error: message });
}

/**
 * 挂载 /api/ai-assist/*。server.js 只允许在 404 兜底之前追加一行调用。
 */
function registerRoutes(app, wrap) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (tokenOk(req)) return next();
    return jsonError(res, 401, 'AI 调试接口需要 token（请求头 x-ai-assist-token，值来自环境变量 AH_AI_ASSIST_TOKEN）');
  });

  router.get('/health', (req, res) => {
    res.json({
      ok: true, enabled: true, tokenRequired: !!process.env.AH_AI_ASSIST_TOKEN,
      autoTakeover: autoEnabled, dataDir: ASSIST_DIR, learnedRules: loadLearned().rules.length,
      actions: Array.from(ACTION_TYPES),
    });
  });

  router.get('/sessions', wrap(async (req, res) => {
    const sessions = await listSessions({ all: String(req.query.all || '') === '1' });
    res.json({ ok: true, sessions, count: sessions.length });
  }));

  router.get('/snapshot', wrap(async (req, res) => {
    const accountId = String(req.query.accountId || '');
    if (!accountId) return jsonError(res, 400, '缺少 accountId');
    const r = await snapshot({ accountId, pageId: req.query.pageId ? String(req.query.pageId) : null, includeHidden: String(req.query.includeHidden || '') === '1' });
    if (!r.ok) return jsonError(res, r.status || 400, r.error);
    res.json(r);
  }));

  router.get('/screenshot', (req, res) => {
    const p = String(req.query.path || '');
    if (!p) return jsonError(res, 400, '缺少 path');
    const abs = path.isAbsolute(p) ? p : path.join(ROOT, p);
    if (!isInside(ASSIST_DIR, abs)) return jsonError(res, 403, '只能读取 data/ai-assist 下的截图');
    if (!fs.existsSync(abs)) return jsonError(res, 404, '截图不存在');
    res.sendFile(abs);
  });

  router.post('/act', wrap(async (req, res) => {
    const body = req.body || {};
    const accountId = String(body.accountId || '');
    if (!accountId) return jsonError(res, 400, '缺少 accountId');
    const r = await act({
      accountId, pageId: body.pageId ? String(body.pageId) : null,
      actions: body.actions, dryRun: !!body.dryRun, allowPublish: !!body.allowPublish,
      record: !!body.record,
      postSnapshot: body.postSnapshot !== false,
    });
    if (!r.ok && r.status) return jsonError(res, r.status, r.error);
    res.json(r);
  }));

  router.post('/learn', (req, res) => {
    const body = req.body || {};
    const r = learn(body);
    if (!r.ok) return jsonError(res, r.status || 400, r.error);
    res.json(r);
  });

  router.get('/learned', (req, res) => {
    const platform = String(req.query.platform || '').trim().toLowerCase();
    const step = String(req.query.step || '').trim().toLowerCase();
    const rules = loadLearned().rules
      .filter((r) => !platform || String(r.platform).toLowerCase() === platform)
      .filter((r) => !step || String(r.step).toLowerCase() === step)
      .sort((a, b) => (b.successCount || 0) - (a.successCount || 0) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    res.json({ ok: true, rules, total: rules.length });
  });

  router.post('/takeover/start', wrap(async (req, res) => {
    const body = req.body || {};
    const accountId = String(body.accountId || '');
    if (!accountId) return jsonError(res, 400, '缺少 accountId');
    const r = await startTakeover({ accountId, note: body.note ? String(body.note) : '', pageId: body.pageId ? String(body.pageId) : null });
    if (!r.ok) return jsonError(res, r.status || 400, r.error);
    res.json(r);
  }));

  router.post('/takeover/stop', (req, res) => {
    const body = req.body || {};
    const r = stopTakeover({ recordingId: body.recordingId ? String(body.recordingId) : '', reason: body.reason ? String(body.reason) : 'manual' });
    if (!r.ok) return jsonError(res, r.status || 400, r.error);
    res.json(r);
  });

  router.get('/takeover', (req, res) => {
    const list = listTakeovers({ limit: Math.max(1, Math.min(200, Number(req.query.limit) || 50)) });
    res.json({ ok: true, recordings: list, total: list.length });
  });

  router.get('/takeover/:id', (req, res) => {
    const r = getTakeover(req.params.id);
    if (!r) return jsonError(res, 404, '录制不存在：' + req.params.id);
    res.json(Object.assign({ id: r.recordingId || r.id }, r));
  });

  app.use('/api/ai-assist', router);
  ensureAutoMonitor();
  return router;
}

/* ============================================================================
 * 导出
 * ========================================================================== */

module.exports = {
  // HTTP
  registerRoutes,
  // 调试
  listSessions,
  snapshot,
  act,
  // 规则
  learn,
  loadLearned,
  lookup,
  lookupAll,
  // 录制
  startTakeover,
  stopTakeover,
  listTakeovers,
  getTakeover,
  ensureAutoMonitor,
  // 常量/诊断
  ASSIST_DIR,
  SNAP_DIR,
  TRACE_DIR,
  TAKEOVER_DIR,
  LEARNED_FILE,
  traceAppend,
  _internal: {
    pageCollect, collectAllFrames, pageRecorderMain, attachPageToRecording,
    recordings, monitorTick, countActions, buildSuggestions, guardClick,
  },
};
