'use strict';
// Reuse the existing fake engine environment; no files or platform accounts.
const assert = require('node:assert/strict');
const { engineFixture } = require('./test-distribute-continuation');
(async () => {
  for (const file of ['lib/publish.js', 'lib/publish-image.js', 'lib/publish-article.js']) {
    for (const mode of ['fill', 'submit']) {
      let guardCalls = 0, queueCalls = 0, clicks = 0;
      const f = engineFixture(file, { click: () => { clicks++; }, platformSync: {
        guard: async () => { guardCalls++; return { ok: false, reason: 'Fixture同步身份无法确认，阻止提交' }; },
        runItems: async (job, currentMode, items, execute) => { queueCalls++; assert.equal(currentMode, mode); await execute(items[0]); },
      } });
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
