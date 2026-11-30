'use strict';
/* 批次台「拖成独立窗口」真浏览器冒烟：隔离服务 5198 + 真 Chromium。
   覆盖：⧉ 按钮开独立窗、独立窗渲染同一批次、操作台侧收起、
        独立窗开着时启动器只换焦点不再开一份、↩ 收回内嵌小窗、
        拖动标题栏把指针甩出视口（手势判定 + 被拦截时的提示）。
   跑法（先起服务；用 5198 是为了不和 manual-batch-ui-smoke.js 的 5199 打架）：
     set AH_PORT=5198 & set AH_DATA_DIR=%TEMP%\ah-batch-detached & set AH_NO_SEED=1 & node server.js
     node scripts/manual-batch-detached-smoke.js
*/
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { EXEC } = require('../lib/browser');

const BASE = process.env.AH_UI_BASE || 'http://127.0.0.1:5198';
const OUT = path.join(__dirname, '..', 'artifacts');
const TITLE = '脱出冒烟批次 ' + Date.now().toString().slice(-6);

const checks = [];
const check = (name, ok, extra) => {
  checks.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : ''));
};

(async () => {
  if (!EXEC || !EXEC.path) throw new Error('没有可用的 Chromium');
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: EXEC.path, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);

  // ---- 准备一个批次（内嵌小窗里建）
  await page.click('#btnBatchLauncher');
  await page.waitForSelector('#batchWindow:not(.hidden)', { timeout: 5000 });
  await page.fill('#batchNewTitle', TITLE);
  await page.click('#batchNewBtn');
  await page.waitForFunction((t) => {
    const item = document.querySelector('.batch-item');
    return item && item.textContent.includes(t);
  }, TITLE, { timeout: 8000 });
  check('内嵌小窗里建好批次', true);

  // ---- ⧉ 按钮：真点击（有用户手势，window.open 才不被拦）
  const [popup] = await Promise.all([
    page.waitForEvent('popup', { timeout: 8000 }),
    page.click('#batchDetach'),
  ]);
  await popup.waitForLoadState('domcontentloaded');
  await popup.waitForSelector('#batchWindow', { timeout: 8000 });
  await popup.waitForTimeout(900);
  popup.on('pageerror', (error) => errors.push('popup pageerror: ' + error.message));
  popup.on('console', (msg) => { if (msg.type() === 'error') errors.push('popup console: ' + msg.text()); });

  check('弹出的是 /batch.html', /\/batch\.html$/.test(popup.url()), popup.url());
  check('独立窗里 #batchWindow 可见', await popup.isVisible('#batchWindow'));
  check('根节点带 detached', await popup.evaluate(() => document.querySelector('#batchWindow').classList.contains('detached')));
  check('body 是 batch-standalone', await popup.evaluate(() => document.body.classList.contains('batch-standalone')));
  check('脚本已接管（window.BatchWindow）', await popup.evaluate(() => typeof window.BatchWindow === 'object' && !!window.BatchWindow));
  check('⧉ 在独立窗里隐藏', !(await popup.isVisible('#batchDetach')));
  check('收起按钮在独立窗里隐藏', !(await popup.isVisible('#batchMin')));
  check('缩放手柄在独立窗里隐藏', !(await popup.isVisible('#batchResize')));
  check('↩ 在独立窗里可见', await popup.isVisible('#batchReturn'));
  check('标题栏不再是拖动手柄', (await popup.evaluate(() => getComputedStyle(document.querySelector('#batchHead')).cursor)) === 'default');

  const shownTitle = await popup.inputValue('#batchTitle').catch(() => '');
  check('独立窗沿用同一个批次', shownTitle === TITLE, 'title=' + JSON.stringify(shownTitle));
  const popupItems = await popup.locator('.batch-item').count();
  check('独立窗渲染了批次清单', popupItems >= 1, popupItems + ' 条');
  check('独立窗标题带批次名', (await popup.title()).includes(TITLE), await popup.title());

  // ---- 操作台侧：内嵌小窗收起 + 落了标记
  check('内嵌小窗已收起', await page.evaluate(() => document.querySelector('#batchWindow').classList.contains('hidden')));
  check('localStorage 标记已写', await page.evaluate(() => !!localStorage.getItem('ah.batchDetached.v1')));

  // ---- 独立窗开着时再点顶部「批次台」：只换焦点，不许开出第二份编辑器
  await page.click('#btnBatchLauncher');
  await page.waitForTimeout(900);
  check('启动器不会开出第二份内嵌小窗', await page.evaluate(() => document.querySelector('#batchWindow').classList.contains('hidden')));
  check('独立窗仍然活着', !popup.isClosed());

  // ---- ↩ 收回：独立窗自己关，操作台重新展开内嵌小窗
  await Promise.all([popup.waitForEvent('close', { timeout: 8000 }), popup.click('#batchReturn')]);
  await page.waitForSelector('#batchWindow:not(.hidden)', { timeout: 8000 });
  await page.waitForTimeout(500);
  check('↩ 后内嵌小窗重新展开', await page.isVisible('#batchWindow'));
  check('收回后清掉标记', await page.evaluate(() => !localStorage.getItem('ah.batchDetached.v1')));
  const backTitle = await page.inputValue('#batchTitle').catch(() => '');
  check('收回后仍是同一个批次', backTitle === TITLE, 'title=' + JSON.stringify(backTitle));

  // ---- 拖动标题栏甩出视口：桩掉 window.open，验证手势判定与拦截提示
  const boxBefore = await page.locator('#batchWindow').boundingBox();
  await page.evaluate(() => {
    window.__openCalls = [];
    window.__realOpen = window.open;
    window.open = (...args) => { window.__openCalls.push(args); return null; };
  });
  const drag = await page.evaluate(() => {
    const head = document.querySelector('#batchHead');
    const hint = () => {
      const el = document.querySelector('.batch-detach-hint');
      return el ? { hidden: el.classList.contains('hidden'), armed: el.classList.contains('armed'), text: el.textContent } : null;
    };
    const fire = (type, x, y) => head.dispatchEvent(new PointerEvent(type, {
      pointerId: 91, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
      buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y,
    }));
    fire('pointerdown', 500, 40);
    fire('pointermove', 520, 200);
    const inside = hint();
    fire('pointermove', -40, 200);
    const outside = hint();
    fire('pointerup', -40, 200);
    return { inside, outside, calls: window.__openCalls.slice() };
  });
  check('拖动时提示药丸出现', !!drag.inside && drag.inside.hidden === false, drag.inside && drag.inside.text);
  check('甩出视口后变 armed', !!drag.outside && drag.outside.armed === true, drag.outside && drag.outside.text);
  check('松手后触发 /batch.html', drag.calls.length === 1 && drag.calls[0][0] === '/batch.html', JSON.stringify(drag.calls));
  check('松手后提示药丸收起', await page.evaluate(() => {
    const el = document.querySelector('.batch-detach-hint');
    return !el || el.classList.contains('hidden');
  }));
  await page.waitForTimeout(200);
  check('被拦截时给出可执行提示', await page.evaluate(() => {
    const toasts = Array.from(document.querySelectorAll('.toast'));
    return toasts.some((el) => /弹出窗口/.test(el.textContent));
  }));
  const boxAfter = await page.locator('#batchWindow').boundingBox();
  check('被拦截后小窗退回原位（不会卡在视口边上）',
    Math.abs(boxAfter.x - boxBefore.x) <= 2 && Math.abs(boxAfter.y - boxBefore.y) <= 2,
    JSON.stringify({ before: boxBefore, after: boxAfter }));
  await page.evaluate(() => { window.open = window.__realOpen; delete window.__realOpen; });

  // ---- 直接打开 /batch.html（用户手输地址那种）：也要能渲染
  const direct = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  direct.on('pageerror', (error) => errors.push('direct pageerror: ' + error.message));
  await direct.goto(BASE + '/batch.html', { waitUntil: 'domcontentloaded' });
  await direct.waitForTimeout(900);
  check('直接打开 /batch.html 也能用', (await direct.isVisible('#batchWindow'))
    && (await direct.evaluate(() => typeof window.BatchWindow === 'object')));
  check('直接打开的页面也有清单', (await direct.locator('.batch-item').count()) >= 1);
  await direct.screenshot({ path: path.join(OUT, 'batch-detached-direct.png') });
  await direct.close();

  await popup.screenshot({ path: path.join(OUT, 'batch-detached.png') }).catch(() => {});
  await page.screenshot({ path: path.join(OUT, 'batch-inline-after-return.png') });

  // ---- 清理：只删本次建的那个批次（别碰服务里其它数据）
  const created = await page.evaluate(async (title) => {
    const data = await (await fetch('/api/batches')).json();
    const hit = (data.batches || []).filter((b) => b.title === title).map((b) => b.id);
    for (const id of hit) await fetch('/api/batches/' + id, { method: 'DELETE' });
    return hit.length;
  }, TITLE);
  check('清理测试批次', created === 1, created + ' 个');

  await browser.close();
  const failed = checks.filter((item) => !item.ok);
  console.log('\n==== ' + (checks.length - failed.length) + '/' + checks.length + ' 项通过 ====');
  if (errors.length) console.log('页面错误:\n' + errors.join('\n'));
  if (failed.length || errors.length) process.exitCode = 1;
})().catch((error) => {
  console.error('SMOKE ERROR', error);
  process.exitCode = 1;
});
