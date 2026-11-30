'use strict';

// Disposable browser and local HTML only; never opens an account profile.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');
const { scrollContentPage, hoverClick } = require('../lib/content-interaction');
const { humanMove, humanScroll } = require('../lib/rpa');
const { collectViaPage, searchViaPage } = require('../lib/collect');
const { setTimeout: delay } = require('node:timers/promises');

const html = `<!doctype html><meta charset="utf-8"><style>
body { margin: 0; overflow: hidden; }
main { margin: 20px 220px; width: 700px; height: 450px; overflow: auto; }
aside { position: absolute; width: 120px; height: 400px; overflow: auto; }
#hidden { display: none; height: 500px; overflow: auto; }
</style><aside><div style="height:30000px"></div></aside>
<div id="hidden"><div style="height:50000px"></div></div>
<main><div style="height:12000px">作品列表</div></main>
<input placeholder="搜索作品"><button>搜索</button>
<script>
window.events = [];
for (const type of ['mousemove', 'wheel', 'mouseover', 'mousedown', 'click']) {
  document.addEventListener(type, e => events.push({ type, t: performance.now(),
    x:e.clientX, y:e.clientY, dy:e.deltaY, tag:e.target.tagName, trusted:e.isTrusted }), true);
}
</script>`;

(async () => {
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await ctx.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
    const page = await ctx.newPage();
    await page.goto('https://fixture.invalid/');
    const gaps = [], distances = [];
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => { events.length = 0; });
      const start = await page.evaluate(() => performance.now());
      await scrollContentPage(page);
      const state = await page.evaluate(() => ({ events, main: document.querySelector('main').scrollTop,
        sidebar: document.querySelector('aside').scrollTop, root: document.scrollingElement.scrollTop }));
      const wheels = state.events.filter(e => e.type === 'wheel');
      const moves = state.events.filter(e => e.type === 'mousemove');
      assert.ok(wheels.length >= 4 && wheels.length <= 6, 'wheel is split into 4–6 real events');
      assert.ok(moves.length >= 3 && moves[0].t < wheels[0].t, 'a mouse path precedes scrolling');
      assert.ok(new Set(moves.map(e => e.x + ',' + e.y)).size >= 3, 'mouse traverses intermediate points');
      assert.ok(wheels.every(e => e.trusted && e.x > 220 && e.x < 920 && e.y > 20 && e.y < 470));
      const distance = wheels.reduce((sum, e) => sum + e.dy, 0);
      assert.ok(distance >= 600 && distance <= 1000);
      distances.push(distance);
      gaps.push(...wheels.slice(1).map((e, n) => Math.round(e.t - wheels[n].t)));
      assert.ok(moves[0].t - start >= 100, 'a pause precedes the mouse path');
      assert.ok(state.main > 0); assert.equal(state.sidebar, 0); assert.equal(state.root, 0);
    }
    assert.ok(new Set(distances).size > 1, 'scroll distance varies');
    assert.ok(new Set(gaps).size > 1, 'wheel delays vary');

    await page.evaluate(() => { events.length = 0; });
    await hoverClick(page, page.getByRole('button', { name: '搜索', exact: true }));
    const clickEvents = await page.evaluate(() => events.filter(e => e.tag === 'BUTTON'));
    const over = clickEvents.find(e => e.type === 'mouseover');
    const down = clickEvents.find(e => e.type === 'mousedown');
    assert.ok(over && down && down.t - over.t >= 100, 'hover and dwell precede mousedown');
    assert.equal(clickEvents.filter(e => e.type === 'click').length, 1, 'one click only');

    await page.setContent('<iframe srcdoc="<button onclick=\'this.textContent=&quot;done&quot;\'>frame</button>"></iframe>');
    const framed = page.frameLocator('iframe').getByRole('button');
    await hoverClick(page, framed);
    assert.equal(await framed.textContent(), 'done', 'hover/click supports iframe controls');

    // Stop midway through a movement/wheel burst: no trailing input after abort.
    for (const operation of ['move', 'scroll']) {
      const controller = new AbortController(), sent = [];
      const fake = { viewportSize: () => ({ width: 1000, height: 800 }),
        context: () => ({ newCDPSession: async () => ({ send: async (_method, event) => {
          sent.push(event); controller.abort(new Error('cancel fixture'));
        } }) }) };
      const run = operation === 'move'
        ? humanMove(fake, 500, 400, { signal: controller.signal })
        : humanScroll(fake, 900, { signal: controller.signal });
      await assert.rejects(run);
      await delay(180); assert.equal(sent.length, 1, 'cancelled motion must not continue');
    }
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(scrollContentPage(page, { signal: cancelled.signal }));
    await assert.rejects(hoverClick(page, framed, { signal: cancelled.signal }));

    // Collect real local page responses while virtual-list scrolling loads page 2.
    const fixtureCtx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await fixtureCtx.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/list') return route.fulfill({ json: { items: [{ extId: '2', title: '目标作品', stats: { views: 23 } }] } });
      return route.fulfill({ contentType: 'text/html', body: html + `<script>
      let loaded = false;
      document.querySelector('main').onscroll = () => { if (!loaded) { loaded = true; fetch('/list'); } };
      document.querySelector('button').onclick = () => fetch('/list');
      </script>` });
    });
    // Skip only the collector's old fixed settling waits, keeping real motion waits.
    fixtureCtx.on('page', p => { p.waitForTimeout = () => delay(20); });
    const adapter = { pageUrl: 'https://fixture.invalid/', match: /\/list$/, parse: json => json.items,
      validate: json => Array.isArray(json.items), listOf: json => json.items };
    const collected = await collectViaPage(fixtureCtx, adapter, undefined, undefined,
      { stopWhen: items => items.length > 0 });
    assert.equal(collected.items[0]?.stats.views, 23, 'collection still reads page 2 response');
    const search = await searchViaPage({}, { ...adapter, searchBox: 'input' }, fixtureCtx, '目标', { limit: 1 });
    assert.equal(search.boxUsed, true); assert.equal(search.hits[0]?.stats.views, 23);
    await fixtureCtx.close(); await ctx.close();
    console.log('PASS content interaction: mouse paths, random pauses, segmented wheel, visible main container, hover before click, iframe, cancellation, collection and search. No live accounts or network.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
