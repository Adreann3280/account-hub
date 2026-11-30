'use strict';

// Shared by read-only content collection, search and screenshot pagination.
const { setTimeout: delay } = require('node:timers/promises');
const { humanMove, humanHover, humanScroll } = require('./rpa');
const { abortable } = require('./collect-policy');
const random = (min, max) => Math.round(min + Math.random() * (max - min));

async function pause(min, max, signal) {
  signal?.throwIfAborted();
  await delay(random(min, max), undefined, { signal });
}

async function hoverClick(page, locator, options = {}) {
  const { signal, timeout = 5000 } = options;
  signal?.throwIfAborted();
  await humanHover(page, locator, { signal, timeout });
  // Keep Playwright's visibility/overlay checks, including locators in frames.
  await abortable(locator.hover({ timeout }), signal);
  await pause(120, 300, signal);
  signal?.throwIfAborted();
  await abortable(locator.click({ timeout, delay: random(40, 100) }), signal);
}

async function scrollContentPage(page, options = {}) {
  const { signal } = options;
  signal?.throwIfAborted();
  // main/section can own virtual lists; hidden panels and sidebars must not win
  // simply because their scrollHeight is larger than the visible content list.
  const handle = await page.evaluateHandle(() => {
    const candidates = [...document.querySelectorAll('div,main,section,article')].map(el => {
      const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
      const width = Math.min(innerWidth, rect.right) - Math.max(0, rect.left);
      const height = Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
      return { el, area: width * height, visible: width > 80 && height > 100 &&
        style.visibility !== 'hidden' && /(auto|scroll)/.test(style.overflowY) &&
        el.scrollHeight > el.clientHeight + 50 };
    }).filter(item => item.visible);
    candidates.sort((a, b) => b.area - a.area);
    return candidates[0]?.el || document.scrollingElement || document.documentElement;
  });
  try {
    const box = await handle.evaluate(el => {
      const rect = el === document.scrollingElement
        ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight } : el.getBoundingClientRect();
      return { left: Math.max(0, rect.left), top: Math.max(0, rect.top),
        right: Math.min(innerWidth, rect.right), bottom: Math.min(innerHeight, rect.bottom), scrollTop: el.scrollTop };
    });
    await pause(120, 320, signal);
    const x = box.left + (box.right - box.left) * random(30, 70) / 100;
    const y = box.top + (box.bottom - box.top) * random(35, 70) / 100;
    await humanMove(page, x, y, { signal });
    const distance = random(600, 1000);
    await humanScroll(page, distance, { signal, scrollDelay: [60, 150] });
    await pause(180, 360, signal);
    // Some virtual lists only react to their own scrollTop. Use this fallback
    // only when the wheel did not advance the intended, unobstructed container.
    signal?.throwIfAborted();
    await handle.evaluate((el, before) => {
      const hit = document.elementFromPoint(before.x, before.y);
      if (el.isConnected && hit && el.contains(hit) && el.scrollTop === before.scrollTop) {
        el.scrollTop += before.distance;
      }
    }, { scrollTop: box.scrollTop, distance, x, y });
    await pause(120, 240, signal);
  } finally {
    await handle.dispose().catch(() => {});
  }
}

module.exports = { scrollContentPage, hoverClick };
