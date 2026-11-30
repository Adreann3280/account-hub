'use strict';
/**
 * 拟人操作层（RPA）：把「一次性灌入文本」改成「像人一样敲」
 *
 * 为什么要有这层（风控审计-2026-11-07.md:172）：正文一直用 keyboard.insertText
 * 一次性灌入，编辑器侧 keydown 计数为 0。真人在 contenteditable 里打 300 字会留下
 * 约 300 次 keydown，机器留 0 次 —— 这个差值本身就是「非人工」的确定性证据；
 * 而且 insertText 走 CDP Input.insertText，与粘贴高度相似，字节系编辑器在
 * beforeinput 里埋点统计输入速率，抖音/小红书后台都有粘贴检测。
 *
 * 做法：CDP Input.dispatchKeyEvent 逐字符派发真按键，产生完整的
 *   keydown → keypress → beforeinput(insertText) → input 事件链；
 * 鼠标同理走 Input.dispatchMouseEvent，并维护一个「当前鼠标位置」，
 * 让轨迹是连续的（不是从 (0,0) 瞬移到目标点）。
 *
 * 实测事实（2026-11-07，系统 Edge + 本地 fixture）：
 *   - 中文/emoji 用 dispatchKeyEvent 的 text 字段能真的插入，keydown 计数与字数 1:1；
 *     emoji 必须按字素（Array.from）拆，否则代理对会被拆成两个半字符。
 *   - 换行**必须按 Enter 键派发**（key:'Enter' + text:'\r'）；把 '\n' 直接塞进 text
 *     会被渲染进程吞掉（实测 20 字只产生 19 次 input，换行消失）。
 *   - 真实输入法（IME）走的是 composition 事件，虚拟键码伪造不出来。页面若在
 *     compositionstart/end 上做埋点，本层与真人仍有差异 —— 这一点无法消除。
 *   所以本模块**必须**带回读校验 + 降级链，绝不假设「按键一定插进去了」。
 *
 * 边界：只接收 page/locator/opts，模块内不读文件、不查平台表（配置由调用方组装），
 * 保证可单测、可给任意平台复用。
 */

/* 页 -> 当前鼠标位置。用 WeakMap 而不是 Map：页面关掉之后句柄要能自动释放，
 * 否则长跑服务里每个关掉的 page 都会在 Map 里留一条。语义与 Map<page,{x,y}> 相同。 */
const mousePos = new WeakMap();
/* 页 -> CDP session。每次 newCDPSession 都会在浏览器进程里多挂一条连接，
 * 逐字符输入时若每次重建，300 字就是 300 条连接。 */
const cdpCache = new WeakMap();
const { setTimeout: motionDelay } = require('node:timers/promises');
const { path: cursorPath } = require('ghost-cursor');

const DEFAULTS = {
  typeDelay: [45, 130],
  thinkEvery: [8, 16],
  thinkPause: [280, 900],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms || 0)));
const rnd = (min, max) => min + Math.random() * (max - min);
const rndInt = (min, max) => Math.round(rnd(min, max));

/** 从 opts 里取一个 [min,max] 区间，容忍只给数字 / 给了反序 */
function rangeOf(value, fallback) {
  const src = Array.isArray(value) ? value : fallback;
  let a = Number(src[0]);
  let b = Number(src[1]);
  if (!Number.isFinite(a)) a = fallback[0];
  if (!Number.isFinite(b)) b = fallback[1];
  return a <= b ? [a, b] : [b, a];
}

/** 取（或建）这个 page 的 CDP session；页面导航后旧 session 可能已失效，重建一次 */
async function cdpFor(page) {
  const cached = cdpCache.get(page);
  if (cached) return cached;
  const session = await page.context().newCDPSession(page);
  cdpCache.set(page, session);
  return session;
}

async function send(page, method, params) {
  let session = await cdpFor(page);
  try {
    return await session.send(method, params);
  } catch (e) {
    // 导航/重载会让旧 session 失效：重建一次再发，失败才真的抛
    try { await session.detach?.(); } catch (e2) { /* 已失效，忽略 */ }
    cdpCache.delete(page);
    session = await cdpFor(page);
    return session.send(method, params);
  }
}

/** 视口内一个随机起点（真人不会把鼠标停在 (0,0)） */
function randomStart(page) {
  let vp = { width: 1280, height: 800 };
  try { vp = page.viewportSize() || vp; } catch (e) { /* 页面可能已关闭 */ }
  return { x: rndInt(vp.width * 0.15, vp.width * 0.85), y: rndInt(vp.height * 0.15, vp.height * 0.85) };
}

function posOf(page) {
  let p = mousePos.get(page);
  if (!p) {
    p = randomStart(page);
    mousePos.set(page, p);
  }
  return p;
}

/* ---------------- 停顿 ---------------- */

/**
 * 随机停顿。返回实际毫秒数，便于调用方记录「这次停了多久」。
 * @param {import('playwright').Page} page
 * @param {[number,number]|number} [minMax] 区间（默认 120~420ms）；给数字则是固定上限区间 [min*0.6, min]
 */
async function humanPause(page, minMax) {
  let lo;
  let hi;
  if (Array.isArray(minMax)) {
    lo = Number(minMax[0]);
    hi = Number(minMax[1]);
  } else if (Number.isFinite(Number(minMax))) {
    hi = Number(minMax);
    lo = hi * 0.6;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 120; hi = 420; }
  if (lo > hi) { const t = lo; lo = hi; hi = t; }
  const ms = rndInt(Math.max(0, lo), Math.max(0, hi));
  await sleep(ms);
  return ms;
}

/* ---------------- 鼠标 ---------------- */

/** 使用 ghost-cursor 的随机贝塞尔轨迹，并按轨迹时间分配移动间隔。 */
async function humanMove(page, x, y, opts = {}) {
  opts.signal?.throwIfAborted();
  const tx = Math.round(Number(x) || 0);
  const ty = Math.round(Number(y) || 0);
  if (!Number.isFinite(tx) || !Number.isFinite(ty)) throw new Error('鼠标目标坐标无效');
  const viewport = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const clampPoint = point => ({
    x: Math.max(0, Math.min(viewport.width - 1, point.x)),
    y: Math.max(0, Math.min(viewport.height - 1, point.y)),
  });
  const from = clampPoint(posOf(page));
  if (from.x === tx && from.y === ty) {
    await page.mouse.move(tx, ty);
    mousePos.set(page, { x: tx, y: ty });
    return { x: tx, y: ty, mids: 0 };
  }
  const route = cursorPath(from, { x: tx, y: ty }, { useTimestamps: true });
  const gap = rangeOf(opts.moveDelay, [8, 20]);
  const duration = Math.max(0, rnd(...gap)) * Math.max(1, route.length - 1);
  const pathDuration = route.at(-1).timestamp - route[0].timestamp;
  const jitter = Number.isFinite(Number(opts.jitter)) ? Math.abs(Number(opts.jitter)) : 1;
  const started = performance.now();

  for (let i = 0; i < route.length; i += 1) {
    opts.signal?.throwIfAborted();
    const progress = i / Math.max(1, route.length - 1);
    const amplitude = jitter * Math.sin(Math.PI * progress);
    const point = i === route.length - 1 ? { x: tx, y: ty } : clampPoint({
      x: route[i].x + rnd(-amplitude, amplitude),
      y: route[i].y + rnd(-amplitude, amplitude),
    });
    const timeProgress = Number.isFinite(pathDuration) && pathDuration > 0
      ? (route[i].timestamp - route[0].timestamp) / pathDuration : progress;
    const due = duration * timeProgress;
    await motionDelay(Math.max(0, due - (performance.now() - started)), undefined, { signal: opts.signal });
    opts.signal?.throwIfAborted();
    await page.mouse.move(point.x, point.y);
    mousePos.set(page, point);
  }
  return { x: tx, y: ty, mids: Math.max(0, route.length - 2) };
}

/**
 * 在元素框内随机落点，刻意避开正中 40%×40% 的矩形。
 * 真人点按钮几乎不会正好点几何中心；机器每次 centre 点击是最明显的特征。
 */
function pickPoint(box, avoidCenter = 0.4) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const hw = (box.width * avoidCenter) / 2;
  const hh = (box.height * avoidCenter) / 2;
  const inside = (p) => Math.abs(p.x - cx) <= hw && Math.abs(p.y - cy) <= hh;
  for (let i = 0; i < 3; i += 1) {
    const p = {
      x: box.x + 1 + Math.random() * Math.max(1, box.width - 2),
      y: box.y + 1 + Math.random() * Math.max(1, box.height - 2),
    };
    if (!inside(p)) return { x: Math.round(p.x), y: Math.round(p.y) };
  }
  // 3 次都中中心（元素很窄时可能）：强制推到框内 15%~30% 的偏置位置，仍在元素内
  const dx = box.width * (0.15 + Math.random() * 0.15);
  const dy = box.height * (0.15 + Math.random() * 0.15);
  return {
    x: Math.round(cx + (Math.random() < 0.5 ? -dx : dx)),
    y: Math.round(cy + (Math.random() < 0.5 ? -dy : dy)),
  };
}

function labelOf(locator) {
  try {
    const s = typeof locator.toString === 'function' ? locator.toString() : '';
    return s && s !== '[object Object]' ? s : String((locator && locator._selector) || '未知选择器');
  } catch (e) {
    return '未知选择器';
  }
}

/** 取元素框；不可见/尺寸为 0 时抛错，错误信息带上选择器（否则排查时只有一行 "boundingBox null"） */
async function boxOf(locator, label) {
  let box = null;
  try {
    box = await locator.boundingBox();
  } catch (e) {
    throw new Error('元素不可见或已脱离文档：' + label + '（' + String(e.message || e).slice(0, 80) + '）');
  }
  if (!box || box.width < 2 || box.height < 2) {
    throw new Error('元素不可见或尺寸为 0：' + label + '（' + (box ? box.width + '×' + Math.round(box.height) : 'null') + '）');
  }
  return box;
}

/** 完成曲线移动后，由 Playwright 校验元素状态并执行一次点击。 */
async function humanClick(page, locator, opts = {}) {
  opts.signal?.throwIfAborted();
  const label = labelOf(locator);
  const timeout = opts.timeout || 15000;
  await locator.click({ trial: true, timeout, signal: opts.signal });
  opts.signal?.throwIfAborted();
  const box = await boxOf(locator, label);
  const candidate = pickPoint(box, opts.avoidCenter == null ? 0.4 : opts.avoidCenter);
  const padding = await locator.evaluate(el => ({
    left: el.clientLeft || 0, top: el.clientTop || 0,
    width: el.clientWidth || el.getBoundingClientRect().width,
    height: el.clientHeight || el.getBoundingClientRect().height,
  }));
  const position = {
    x: Math.max(0, Math.min(padding.width - 1, candidate.x - box.x - padding.left)),
    y: Math.max(0, Math.min(padding.height - 1, candidate.y - box.y - padding.top)),
  };
  const point = { x: box.x + padding.left + position.x, y: box.y + padding.top + position.y };
  await humanMove(page, point.x, point.y, opts);
  await motionDelay(rndInt(...rangeOf(opts.pressDelay, [40, 120])), undefined, { signal: opts.signal });
  opts.signal?.throwIfAborted();
  await opts.beforeClick?.();
  await locator.click({ timeout, position, delay: rndInt(35, 95), signal: opts.signal });
  return { x: point.x, y: point.y, box };
}

/** 悬停：分两步移动到元素内随机点（一步到位像瞬移），然后停 80~200ms */
async function humanHover(page, locator, opts = {}) {
  opts.signal?.throwIfAborted();
  const label = labelOf(locator);
  await locator.scrollIntoViewIfNeeded({ timeout: opts.timeout || 15000 }).catch(() => {});
  const box = await boxOf(locator, label);
  const target = {
    x: Math.round(box.x + 1 + Math.random() * Math.max(1, box.width - 2)),
    y: Math.round(box.y + 1 + Math.random() * Math.max(1, box.height - 2)),
  };
  const from = posOf(page);
  const mid = { x: Math.round(from.x + (target.x - from.x) * rnd(0.4, 0.7)), y: Math.round(from.y + (target.y - from.y) * rnd(0.4, 0.7)) };
  await humanMove(page, mid.x, mid.y, opts);
  await motionDelay(rndInt(...rangeOf(opts.moveDelay, [25, 70])), undefined, { signal: opts.signal });
  await humanMove(page, target.x, target.y, opts);
  await motionDelay(rndInt(...rangeOf(opts.hoverPause, [80, 200])), undefined, { signal: opts.signal });
  return target;
}

/**
 * 拟人滚动：把 dy 拆成 4~6 步，每步间隔 60~180ms。
 * 一次性 wheel(dy) 的 deltaY 是固定整数，滚动曲线完全可预测。
 * @returns {Promise<{steps:number, total:number}>} 实际派发的步数与总位移
 */
async function humanScroll(page, dy, opts = {}) {
  opts.signal?.throwIfAborted();
  const total = Number(dy) || 0;
  if (!total) return { steps: 0, total: 0 };
  const steps = 4 + Math.floor(Math.random() * 3); // 4~6
  const pos = posOf(page);
  let vp = { width: 1280, height: 800 };
  try { vp = page.viewportSize() || vp; } catch (e) { /* 忽略 */ }
  const x = Math.min(Math.max(1, pos.x), Math.max(1, vp.width - 2));
  const y = Math.min(Math.max(1, pos.y), Math.max(1, vp.height - 2));
  let left = total;
  for (let i = 0; i < steps; i += 1) {
    opts.signal?.throwIfAborted();
    const last = i === steps - 1;
    // 每步不等量：真人滚轮是「几下大、几下小」，均分是最容易被拟合的曲线
    let stepDelta = last ? left : Math.round(total / steps * rnd(0.7, 1.3));
    if (!last && Math.abs(stepDelta) > Math.abs(left)) stepDelta = left;
    left -= stepDelta;
    await send(page, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX: 0, deltaY: stepDelta, button: 'none', buttons: 0,
    });
    if (last) break;
    await motionDelay(rndInt(...rangeOf(opts.scrollDelay, [60, 180])), undefined, { signal: opts.signal });
  }
  return { steps, total };
}

/* ---------------- 文本 ---------------- */

/** Read logical editor lines using the same reader as the publish verifier. */
async function readText(locator) {
  return require('./publish-common').readEditableText(locator);
}

/** 比较口径与 lib/publish.js 的回读校验一致：统一换行、不换行空格、首尾空白 */
function normalize(value) {
  return String(value == null ? '' : value).replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trim();
}

/**
 * 页面内 keydown 计数器：只加监听器、不碰 DOM 文本（改文本才是"买通"，计数不是）。
 *
 * 每次都重新绑定，而不是靠"已绑定"标记跳过 —— document.write / setContent /
 * SPA 重建之后，旧监听器可能已经不在当前文档上了，但标记还留在 window 上，
 * 于是"标记说已绑定、实际没人听"，计数永远 0（第一版就踩了这个坑）。
 */
async function keyCounter(page, mode) {
  try {
    return await page.evaluate((m) => {
      if (!window.__ahRpaKeys) window.__ahRpaKeys = { keydown: 0 };
      if (m === 'reset') {
        window.__ahRpaKeys.keydown = 0;
        if (window.__ahRpaKeysHandler) {
          try { window.removeEventListener('keydown', window.__ahRpaKeysHandler, true); } catch (e) { /* 忽略 */ }
        }
        window.__ahRpaKeysHandler = () => { window.__ahRpaKeys.keydown += 1; };
        window.addEventListener('keydown', window.__ahRpaKeysHandler, true);
      }
      return window.__ahRpaKeys.keydown;
    }, mode || 'reset');
  } catch (e) {
    return 0;
  }
}

/** 派发单个字符的真按键：普通字符走 keyDown(text)，换行走 Enter */
async function pressChar(page, ch) {
  if (ch === '\n' || ch === '\r') {
    // 实测：把 '\n' 放进 keyDown.text 会被吞掉，必须按 Enter 键 + text:'\r'
    await send(page, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r',
      windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
    await send(page, 'Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
    return;
  }
  await send(page, 'Input.dispatchKeyEvent', {
    type: 'keyDown', text: ch, unmodifiedText: ch, key: ch, windowsVirtualKeyCode: 0,
  });
  await send(page, 'Input.dispatchKeyEvent', {
    type: 'keyUp', key: ch, windowsVirtualKeyCode: 0,
  });
}

/** 标点/空格/换行后额外停顿：人打字在这些位置会有自然的节奏差 */
const RHYTHM_RE = /[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]—…~!]/;

/** 清空字段：先 Ctrl+A 再 Backspace，都是真按键；失败才退回 Playwright 的 fill('') */
async function clearField(page, locator) {
  const before = await readText(locator).catch(() => '');
  if (!normalize(before)) return 'already-empty';
  try {
    await send(page, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2,
    });
    await send(page, 'Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2,
    });
    await sleep(rndInt(40, 110));
    await send(page, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
    });
    await send(page, 'Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
    });
    await sleep(rndInt(60, 140));
    if (!normalize(await readText(locator).catch(() => ''))) return 'select-all';
  } catch (e) { /* 落到下面的兜底 */ }
  // 兜底：清空不是我们要隐藏的动作（要隐藏的是「写入」），这里允许用 fill
  await locator.fill('', { timeout: 5000 }).catch(() => {});
  return 'fill-empty';
}

/**
 * 拟人输入（本模块核心）。
 *
 * 三级降级（中文输入法无法伪造虚拟键码，必须假设 LV1 可能失败）：
 *   LV1 keydown        — CDP 逐字符真按键，事件链最完整（keydown/keypress/beforeinput/input）
 *   LV2 char-insert    — 回读不一致时清空，改用逐字符 keyboard.insertText(ch)：
 *                        仍是 insertText 通道，但每次只 1 个字符、频率拟人，
 *                        beforeinput 次数与真人一致（差异只剩「粒度」而不是「批次」）
 *   LV3 bulk-insert    — 仍不一致则整段 insertText(text)，等价改动前行为，保证不退化
 *
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} locator 目标输入框（input / textarea / contenteditable）
 * @param {string} text 要写入的文本
 * @param {object} [opts] typeDelay/thinkEvery/thinkPause/forceMode（'keydown'|'char-insert'|'bulk-insert'）
 * @returns {Promise<{mode:string, chars:number, elapsed:number, keydowns:number, cleared:string}>}
 */
async function humanType(page, locator, text, opts = {}) {
  const started = Date.now();
  const target = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const chars = Array.from(target); // 按字素拆：Array.from 才不会被 emoji 代理对拆坏
  const typeDelay = rangeOf(opts.typeDelay, DEFAULTS.typeDelay);
  const thinkEvery = rangeOf(opts.thinkEvery, DEFAULTS.thinkEvery);
  const thinkPause = rangeOf(opts.thinkPause, DEFAULTS.thinkPause);
  const forceMode = opts.forceMode || '';

  await keyCounter(page, 'reset');

  // 先看一眼再点：hover → 停 200~500ms → 点进去
  try {
    await humanHover(page, locator, opts);
    await sleep(rndInt(200, 500));
  } catch (e) {
    // 元素可能被浮层挡住/尺寸为 0：hover 失败不致命，后面 click 或 fill 还有机会
  }
  try {
    await humanClick(page, locator, opts);
  } catch (e) {
    try { await locator.click({ timeout: 5000 }); } catch (e2) { await locator.focus({ timeout: 5000 }).catch(() => {}); }
  }
  await sleep(rndInt(80, 220));

  const cleared = await clearField(page, locator);
  const base = { chars: chars.length, cleared };

  /* ---- LV1：逐字符 CDP 真按键 ---- */
  if (forceMode !== 'char-insert' && forceMode !== 'bulk-insert') {
    let nextThink = rndInt(thinkEvery[0], thinkEvery[1]);
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      await pressChar(page, ch);
      await sleep(rndInt(...typeDelay));
      if (RHYTHM_RE.test(ch)) await sleep(rndInt(90, 260));
      if (i + 1 >= nextThink) {
        await sleep(rndInt(...thinkPause));
        nextThink = i + 1 + rndInt(thinkEvery[0], thinkEvery[1]);
      }
    }
    await sleep(rndInt(180, 420)); // 打完到回读之间留一点渲染时间
    const actual = normalize(await readText(locator).catch(() => ''));
    const keydowns = await keyCounter(page, 'read');
    if (actual === normalize(target)) {
      return Object.assign({ mode: 'keydown', elapsed: Date.now() - started, keydowns }, base);
    }
    // 有差值才降级：差值里含「没插进去」和「多插了」两种，都算不一致
    base.keydownDiff = shortDiff(target, actual);
  }

  /* ---- LV2：逐字符 insertText（保持同样的随机间隔） ---- */
  if (forceMode !== 'bulk-insert') {
    await clearField(page, locator);
    await sleep(rndInt(120, 260));
    let nextThink = rndInt(thinkEvery[0], thinkEvery[1]);
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      try {
        await page.keyboard.insertText(ch);
      } catch (e) { /* 单字符失败不该中断整段 */ }
      await sleep(rndInt(...typeDelay));
      if (RHYTHM_RE.test(ch)) await sleep(rndInt(90, 260));
      if (i + 1 >= nextThink) {
        await sleep(rndInt(...thinkPause));
        nextThink = i + 1 + rndInt(thinkEvery[0], thinkEvery[1]);
      }
    }
    await sleep(rndInt(180, 420));
    const actual = normalize(await readText(locator).catch(() => ''));
    const keydowns = await keyCounter(page, 'read');
    if (actual === normalize(target)) {
      return Object.assign({ mode: 'char-insert', elapsed: Date.now() - started, keydowns }, base);
    }
    base.insertDiff = shortDiff(target, actual);
  }

  /* ---- LV3：整段 insertText（等价改动前行为，保底不退化） ---- */
  await clearField(page, locator);
  await sleep(rndInt(100, 200));
  await page.keyboard.insertText(target);
  await sleep(rndInt(200, 400));
  const actual = normalize(await readText(locator).catch(() => ''));
  return Object.assign({
    mode: 'bulk-insert',
    elapsed: Date.now() - started,
    keydowns: await keyCounter(page, 'read'),
    verified: actual === normalize(target),
  }, base);
}

/** 差异摘要：只用于日志，别把整段正文打进 steps */
function shortDiff(expect, actual) {
  const e = normalize(expect);
  const a = normalize(actual);
  let i = 0;
  while (i < e.length && i < a.length && e[i] === a[i]) i += 1;
  return '第 ' + (i + 1) + ' 字起不一致（期望 ' + JSON.stringify(e.slice(i, i + 8)) + ' / 实际 ' + JSON.stringify(a.slice(i, i + 8)) + '，长度 ' + e.length + ' vs ' + a.length + '）';
}

module.exports = {
  humanPause,
  humanMove,
  humanClick,
  humanHover,
  humanScroll,
  humanType,
  readText,
  /* 供测试与排障使用的内部工具（不参与平台流程） */
  _internals: { pickPoint, normalize, rangeOf, pressChar },
};
