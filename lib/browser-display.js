'use strict';
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);

function displayError(code, message) {
  return Object.assign(new Error(message), { code, status: 409 });
}

async function list() {
  if (process.platform !== 'win32') {
    throw displayError('VIRTUAL_DISPLAY_UNAVAILABLE', '虚拟屏幕浏览器需要 Windows 和 Virtual Display Driver');
  }
  const executable = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const { stdout } = await execute(executable, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(__dirname, '../scripts/browser-displays.ps1')], { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 });
  const displays = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
  if (!Array.isArray(displays)) throw displayError('VIRTUAL_DISPLAY_UNAVAILABLE', '无法读取 Windows 显示器列表');
  return displays;
}

function select(displays, kind = 'virtual') {
  const display = kind === 'primary'
    ? displays.find(item => item.primary)
    : displays.find(item => item.virtual);
  if (!display) {
    throw displayError('VIRTUAL_DISPLAY_UNAVAILABLE', kind === 'primary'
      ? '未检测到可用主屏幕'
      : '未检测到已启用的 Virtual Display Driver 扩展屏幕，请安装驱动并在 Windows 显示设置中启用扩展显示');
  }
  const area = display.workArea;
  if (!area || ![area.left, area.top, area.width, area.height].every(Number.isFinite) || area.width < 320 || area.height < 240) {
    throw displayError('VIRTUAL_DISPLAY_UNAVAILABLE', '目标显示器的工作区域无效');
  }
  return display;
}

async function target(kind = 'virtual') {
  return select(await list(), kind);
}

function launchArgs(display) {
  const area = display.workArea;
  return [`--window-position=${area.left},${area.top}`, `--window-size=${area.width},${area.height}`];
}

function boundsUsable(area) {
  return !!area && [area.left, area.top, area.width, area.height].every(Number.isFinite) &&
    area.width >= 320 && area.height >= 240;
}

// Move one existing window onto an arbitrary rectangle of the desktop. Both the
// virtual display and the three-panel layout need this, so the CDP dance lives
// here once. Crossing monitors can trigger an asynchronous Windows DPI resize:
// reapply the target bounds after it and verify what Windows actually applied.
async function setBounds(context, page, area) {
  if (!boundsUsable(area)) throw displayError('VIRTUAL_DISPLAY_PLACEMENT_FAILED', '目标窗口区域无效');
  const cdp = await context.newCDPSession(page);
  try {
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    for (let attempt = 0; attempt < 3; attempt++) {
      await cdp.send('Browser.setWindowBounds', {
        windowId, bounds: { left: area.left, top: area.top, width: area.width, height: area.height },
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId });
      if (bounds && bounds.left >= area.left - 16 && bounds.top >= area.top - 16 &&
          bounds.left + bounds.width <= area.left + area.width + 16 &&
          bounds.top + bounds.height <= area.top + area.height + 16) return bounds;
    }
    throw displayError('VIRTUAL_DISPLAY_PLACEMENT_FAILED', '浏览器窗口未能放入目标显示器，请检查显示器布局');
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function place(context, page, display) {
  await setBounds(context, page, display.workArea);
  page.accountHubDisplay = { kind: display.virtual ? 'virtual' : 'primary', deviceName: display.deviceName };
  return page.accountHubDisplay;
}

// Resolve the Page object behind a target created by Target.createTarget.
async function waitForTarget(context, targetId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const page of context.pages()) {
      if (page.isClosed()) continue;
      const session = await context.newCDPSession(page).catch(() => null);
      if (!session) continue;
      try {
        const { targetInfo } = await session.send('Target.getTargetInfo');
        if (targetInfo.targetId === targetId) return page;
      } finally { await session.detach().catch(() => {}); }
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return null;
}

// A background read may share an account context with a manual editor. Give
// that read its own native window so moving it does not move the editor.
async function newWindow(context, display) {
  const anchor = context.pages().find(page => !page.isClosed());
  if (!anchor) throw displayError('VIRTUAL_DISPLAY_PLACEMENT_FAILED', '账号浏览器还没有可用窗口');
  const cdp = await context.newCDPSession(anchor);
  let targetId;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', {
      url: 'about:blank', newWindow: true, background: true, ...display.workArea,
    }));
    const page = await waitForTarget(context, targetId);
    if (!page) throw displayError('VIRTUAL_DISPLAY_PLACEMENT_FAILED', '虚拟屏幕浏览器窗口启动超时');
    return page;
  } catch (error) {
    if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    throw error;
  } finally { await cdp.detach().catch(() => {}); }
}

// One more native top-level window inside the account's own browser, optionally
// placed on a given rectangle and navigated straight to a URL. The window keeps
// the account's login cookies, which is the whole point for creator backends.
// background defaults to false: these windows are opened because a human just
// clicked something, so they must come to the front instead of hiding behind the
// console. Background reads keep passing background: true explicitly.
async function openWindow(context, { url, bounds, background = false } = {}) {
  const anchor = context.pages().find(page => !page.isClosed());
  if (!anchor) throw displayError('WINDOW_OPEN_FAILED', '账号浏览器还没有可用窗口');
  const area = boundsUsable(bounds) ? bounds : null;
  const cdp = await context.newCDPSession(anchor);
  let targetId;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', {
      url: 'about:blank', newWindow: true, background: background !== false, ...(area ? { ...area } : {}),
    }));
    const page = await waitForTarget(context, targetId);
    if (!page) throw displayError('WINDOW_OPEN_FAILED', '浏览器窗口创建超时，请重试');
    // The rectangle passed to createTarget is only a hint under per-monitor DPI.
    // Window already exists at this point, so a failed reshape is not fatal.
    if (area) await setBounds(context, page, area).catch(error => console.error('[browser-display]', error.message));
    if (url) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    return page;
  } catch (error) {
    if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    throw error;
  } finally { await cdp.detach().catch(() => {}); }
}

function executionMode(value) {
  if (value === 'headless') return 'virtual-display';
  return value || 'virtual-display';
}

module.exports = { list, select, target, launchArgs, setBounds, place, newWindow, openWindow, executionMode };
