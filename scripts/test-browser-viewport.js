'use strict';
// Real window resizing and wheel input against local HTML only. Uses disposable profiles.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-browser-viewport-'));
process.env.AH_DATA_DIR = dataDir;
const browser = require('../lib/browser');
const { buildFingerprint } = require('../lib/fingerprint');
const launch = chromium.launchPersistentContext.bind(chromium);
const launches = [];
chromium.launchPersistentContext = (dir, options) => {
  launches.push(options);
  // Test real headed behavior without placing a test window over the user's work.
  return launch(dir, { ...options, args: options.args.filter(arg => arg !== '--start-maximized')
    .concat('--window-position=-16000,-16000') });
};

const html = `<!doctype html><meta charset="utf-8"><title>Local confirmation editor</title>
<style>*{box-sizing:border-box}html,body{margin:0;height:100%;font:16px Arial}
body{height:100vh;overflow:hidden;display:flex;flex-direction:column}
header{flex:none;height:80px;padding:24px;background:#eef3ff}
main{flex:1;min-height:0;overflow:auto;padding:24px}section{height:2400px}</style>
<header>Local confirmation editor</header><main><input value="Draft remains unchanged">
<section>Scrollable editor</section><button id="confirm" onclick="this.textContent='Checked'">Confirm locally</button></main>`;
const url = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
const fp = buildFingerprint('viewport-fixture', { screen: { width: 2560, height: 1440, dpr: 1.25, label: 'fixture' } });
const dimensions = page => page.evaluate(() => ({ width: innerWidth, height: innerHeight, outerWidth, outerHeight,
  dpr: devicePixelRatio, screenWidth: screen.width, scale: visualViewport.scale }));

async function main() {
  const { context, page } = await browser.open({ id: 'viewport_headed', fingerprint: fp }, { headless: false, url });
  assert.equal(page.viewportSize(), null, 'manual confirmation must use the actual window');
  assert.ok(launches[0].args.includes('--start-maximized'));
  assert.equal(launches[0].deviceScaleFactor, undefined);
  assert.equal(launches[0].screen, undefined);
  const cdp = await context.newCDPSession(page);
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  const resize = async (width, height) => {
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: -16000, top: -16000, width, height } });
    await page.waitForFunction(expected => Math.abs(outerWidth - expected.width) < 5 &&
      Math.abs(outerHeight - expected.height) < 5 && innerWidth <= outerWidth &&
      innerWidth > expected.width - 80 && innerHeight > expected.height - 200 && innerHeight <= outerHeight,
    { width, height });
    return dimensions(page);
  };
  const small = await resize(1000, 760);
  const large = await resize(1300, 940);
  assert.ok(large.width > small.width + 200 && large.height > small.height + 100,
    'page layout must follow window resizing in both dimensions: ' + JSON.stringify({ small, large }));
  assert.equal(large.scale, 1);
  // Isolated world reads native getters without the production init script.
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'native-screen-check' });
  const { result } = await cdp.send('Runtime.evaluate', { contextId: executionContextId,
    expression: '({dpr:devicePixelRatio,width:screen.width})', returnByValue: true });
  assert.ok(Math.abs(large.dpr - result.value.dpr) < 0.001, 'visible page uses the system DPI');
  assert.equal(large.screenWidth, result.value.width, 'visible page reports the actual monitor');
  console.log('PASS: real window resize, system DPI and unscaled viewport', JSON.stringify({ small, large }));

  await page.mouse.move(300, 200);
  await page.mouse.wheel(0, 700);
  await page.waitForFunction(() => document.querySelector('main').scrollTop > 100);
  await page.locator('#confirm').scrollIntoViewIfNeeded();
  const button = await page.locator('#confirm').boundingBox();
  assert.ok(button.y + button.height <= large.height, 'bottom controls are reachable inside the real viewport');
  await page.click('#confirm');
  assert.equal(await page.locator('#confirm').innerText(), 'Checked');
  assert.equal(await page.locator('input').inputValue(), 'Draft remains unchanged');
  const next = await browser.open({ id: 'viewport_headed', fingerprint: fp }, { headless: false, newPage: true, url });
  assert.equal(next.reused, true);
  assert.equal(next.page.viewportSize(), null);
  assert.equal(await page.locator('#confirm').innerText(), 'Checked', 'previous confirmation tab stays intact');
  assert.ok(Math.abs((await dimensions(next.page)).dpr - result.value.dpr) < 0.001);
  await next.page.close();
  console.log('PASS: wheel scrolling, bottom controls, preserved draft and reused confirmation tabs');

  const background = await browser.open({ id: 'viewport_headless', fingerprint: fp }, { headless: true, url });
  assert.equal(background.page.viewportSize(), null);
  const fixed = await dimensions(background.page);
  assert.equal(fixed.screenWidth, (await require('../lib/browser-display').target()).bounds.width);
  assert.equal(launches[1].deviceScaleFactor, undefined);
  assert.equal(launches[1].headless, false);
  assert.equal(background.windowPlacement.kind, 'virtual');
  console.log('PASS: background preview uses the virtual display and its native viewport');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await browser.closeAll();
  chromium.launchPersistentContext = launch;
  if (path.dirname(dataDir) === path.resolve(os.tmpdir()) && path.basename(dataDir).startsWith('ah-browser-viewport-')) {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
