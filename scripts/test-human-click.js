'use strict';
// Disposable browser and local DOM fixtures. Publishing tests never use live accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const rpa = require('../lib/rpa');
const { clickElement } = require('../lib/publish-common');
const { clickPublishMenu } = require('../lib/publish-entry');
const control = require('../lib/task-control');
const output = process.env.AH_TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ah-human-click-'));
fs.mkdirSync(output, { recursive: true });

(async () => {
  const browser = await chromium.launch({ executablePath: require('../lib/browser').EXEC.path, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 650 } });
    await page.setContent(`<style>body{margin:0}button{position:absolute;left:470px;top:270px;width:220px;height:90px;border:8px solid #175bcb}</style>
      <button id="target">Local action</button><button id="disabled" disabled style="top:400px">Disabled</button>
      <script>window.moves=[];window.clicks=[];
      document.addEventListener('mousemove', e=>moves.push({x:e.clientX,y:e.clientY}));
      document.addEventListener('click', e=>clicks.push({id:e.target.id,x:e.clientX,y:e.clientY,trusted:e.isTrusted}));</script>`);
    const target = page.locator('#target');
    const result = await clickElement(page, target, { pressDelay: [0, 0] });
    const first = await page.evaluate(() => ({ moves, clicks }));
    assert.equal(first.clicks.length, 1, 'trial and movement must not submit the action');
    assert.equal(first.clicks[0].id, 'target');
    assert.equal(first.clicks[0].trusted, true);
    assert.ok(Math.abs(first.clicks[0].x - result.x) <= 1 && Math.abs(first.clicks[0].y - result.y) <= 1,
      'border/padding coordinates align with the planned destination');
    assert.ok(first.moves.length > 8, 'the normal click entry point emits a sampled curve');
    assert.ok(first.moves.every(p => p.x >= 0 && p.y >= 0 && p.x < 900 && p.y < 650));
    fs.writeFileSync(path.join(output, 'mouse-path.json'), JSON.stringify(first, null, 2));
    await rpa.humanMove(page, 0, 0, { moveDelay: [0, 0] });
    const stationary = await rpa.humanMove(page, 0, 0, { moveDelay: [0, 0] });
    assert.equal(stationary.mids, 0, 'a stationary cursor avoids a zero-length timestamp curve');

    const blocked = await browser.newPage({ viewport: { width: 900, height: 650 } });
    await blocked.setContent('<button id="target">Covered</button><div style="position:fixed;inset:0;background:white"></div>');
    await assert.rejects(rpa.humanClick(blocked, blocked.locator('#target'), { timeout: 200 }));
    await assert.rejects(rpa.humanClick(page, page.locator('#disabled'), { timeout: 200 }));
    assert.equal(await page.evaluate(() => clicks.length), 1);

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(rpa.humanClick(page, target, { signal: aborted.signal }));
    const midFlight = new AbortController();
    const originalMove = page.mouse.move.bind(page.mouse);
    let moves = 0;
    page.mouse.move = async (...args) => {
      await originalMove(...args);
      if (++moves === 3) midFlight.abort();
    };
    await assert.rejects(rpa.humanClick(page, target, { signal: midFlight.signal }));
    assert.equal(await page.evaluate(() => clicks.length), 1, 'aborting a trajectory cannot click');
    page.mouse.move = originalMove;

    moves = 0;
    page.mouse.move = async (...args) => {
      await originalMove(...args);
      if (++moves === 3) control.hold('fixture-job', 'fixture-account');
    };
    await control.run('fixture-job', 'fixture-account', async () => {
      await assert.rejects(clickElement(page, target, { moveDelay: [0, 0], pressDelay: [0, 0] }), /人工接管/);
    });
    page.mouse.move = originalMove;
    control.release('fixture-job', 'fixture-account');
    assert.equal(await page.evaluate(() => clicks.length), 1, 'takeover before the final click prevents submission');

    const nested = await browser.newPage({ viewport: { width: 900, height: 650 } });
    await nested.setContent('<iframe style="position:absolute;left:200px;top:130px;width:350px;height:250px" srcdoc="<button style=\'margin:60px;border:5px solid red\'>Frame action</button><script>window.hits=0;document.querySelector(\'button\').onclick=()=>hits++</script>"></iframe><div id="host"></div>');
    const frame = nested.frames()[1];
    await frame.waitForSelector('button');
    await clickElement(nested, frame.locator('button'), { moveDelay: [0, 0], pressDelay: [0, 0] });
    assert.equal(await frame.evaluate(() => hits), 1);
    await nested.evaluate(() => {
      const root = document.querySelector('#host').attachShadow({ mode: 'open' });
      root.innerHTML = '<button style="position:absolute;left:650px;top:500px">Shadow action</button>';
      window.shadowHits = 0; root.querySelector('button').onclick = () => shadowHits++;
    });
    await clickElement(nested, nested.locator('#host button'), { moveDelay: [0, 0], pressDelay: [0, 0] });
    assert.equal(await nested.evaluate(() => shadowHits), 1);
    const nativeContext = await browser.newContext({ viewport: null });
    const nativePage = await nativeContext.newPage();
    await nativePage.setContent('<button style="margin:60px" onclick="window.hits=(window.hits||0)+1">Native viewport</button>');
    await clickElement(nativePage, nativePage.locator('button'), { moveDelay: [0, 0], pressDelay: [0, 0] });
    assert.equal(await nativePage.evaluate(() => hits), 1, 'window-sized contexts use their actual viewport');
    await nativeContext.close();

    // A local URL supplies an origin for the normal SPA publish-menu helper.
    await page.route('http://fixture.local/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<button style="margin:100px" onclick="history.pushState({}, \'\', \'/editor\')">发表视频</button>' }));
    await page.goto('http://fixture.local/home');
    const via = await clickPublishMenu(page, 'http://fixture.local/editor', { entry: { menu: ['发表视频'] } });
    assert.equal(via, '发表视频');
    assert.equal(new URL(page.url()).pathname, '/editor');

    // Native click can remove the target or navigate. The adapter must finish after that action.
    await page.setContent('<button onclick="this.remove()">Remove target</button>');
    await clickElement(page, page.locator('button'), { moveDelay: [0, 0], pressDelay: [0, 0] });
    assert.equal(await page.locator('button').count(), 0);
    console.log('PASS human click: ghost-cursor trajectories, one native click, borders, disabled/covered elements, abort/takeover, iframe/shadow DOM, publish-menu routing and disappearing targets. Output ' + output);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
