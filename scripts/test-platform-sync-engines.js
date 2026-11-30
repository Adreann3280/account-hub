'use strict';
// Reuse the existing fake engine environment; no files or platform accounts.
const assert = require('node:assert/strict');
const { engineFixture } = require('./test-distribute-continuation');
/* 页面桩：和 test-distribute-continuation 的默认桩一致，只补一处真实性 ——
 * 真 Playwright 的 locator.evaluate(fn, arg) 会把参数传给页面函数（文章引擎用它回读标题）。
 * 少这一个参数会让「标题回读」永远为假，引擎在走到 guard 之前就提前退出。 */
function makePage(hooks) {
  const el = {
    tagName: 'TEXTAREA', isContentEditable: false, multiple: true,
    id: '', name: '', className: '', parentElement: null,
    getAttribute: (n) => (n === 'accept' ? 'video/*' : null),
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 200, height: 40 }),
  };
  const loc = {
    first() { return this; }, nth() { return this; }, count: async () => 1, isVisible: async () => true,
    evaluate: async (fn, ...args) => fn(el, ...args),
    fill: async (text) => { el.value = text; },
    setInputFiles: async (file) => { if (hooks.upload) await hooks.upload(null, file); },
    click: async () => { if (hooks.click) return hooks.click(); throw new Error('Test must never click publish'); },
  };
  return { locator: () => loc, url: () => 'https://fixture.invalid/editor', waitForLoadState: async () => {}, waitForTimeout: async () => {},
    frames: () => [{ evaluate: async () => (hooks.pageText ? hooks.pageText() : 'Fixture 上传中 0.1MB/1.0MB') }],
    context: () => ({ newCDPSession: async () => { throw new Error('fixture: no cdp'); } }),
    title: async () => 'Fixture editor', evaluate: async () => (hooks.mainText ? hooks.mainText() : 100), screenshot: async () => {} };
}
(async () => {
  for (const file of ['lib/publish.js', 'lib/publish-image.js', 'lib/publish-article.js']) {
    for (const mode of ['fill', 'submit']) {
      let guardCalls = 0, queueCalls = 0, clicks = 0;
      const hooks = { click: () => { clicks++; }, platformSync: {
        guard: async () => { guardCalls++; return { ok: false, reason: 'Fixture同步身份无法确认，阻止提交' }; },
        runItems: async (job, currentMode, items, execute) => { queueCalls++; assert.equal(currentMode, mode); await execute(items[0]); },
      } };
      hooks.makePage = () => makePage(hooks);
      const f = engineFixture(file, hooks);
      const job = f.create(file + mode, mode); job.nativeSyncEnabled = true;
      await f.run(job.id);
      assert.equal(queueCalls, 1, file + ': native jobs must use the sync execution queue');
      assert.equal(guardCalls, 1, file + ': must inspect the filled page before leaving it ready or submitting');
      assert.equal(clicks, 0, file + ': unknown sync must never click publish');
      assert.equal(job.items[0].status, 'need_confirm'); assert.match(job.items[0].message, /同步身份无法确认/);
    }
    {
      let calls = 0;
      const f = engineFixture(file, { platformSync: { guard: async () => { calls++; }, runItems: async () => { calls++; } } });
      const job = f.create(file + 'preview', 'preview'); job.nativeSyncEnabled = true;
      await f.run(job.id); assert.equal(calls, 0, 'preview must remain non-dispatching and cannot reserve targets');
    }
    console.log('PASS:', file, 'sync queue, filled-page guard, submit prevention and preview isolation');
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
