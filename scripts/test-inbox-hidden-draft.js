'use strict';

// Run the actual inbox code against in-memory DOM/HTTP fixtures. No live data or accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/inbox.js'), 'utf8').replace(/\r\n/g, '\n');
const boot = "  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);\n  else boot();";
assert.ok(source.includes(boot), 'inbox bootstrap must be replaced before evaluating the isolated fixture');
const fixtureSource = source.replace(boot, '  window.fixture = { S, draftOf, stageMany, saveItem };');
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const item = (id, extra = {}) => ({
  id, title: '原始标题', desc: '原始文案', topics: ['原始话题'], accountIds: ['old-account'],
  contentType: 'article', status: 'pending', updatedAt: '2026-11-06T00:00:00Z', ...extra,
});
const draft = (extra = {}) => ({ title: '修改后的标题', desc: '修改后的文案', topics: ['新话题'], accountIds: ['new-account'], ...extra });

function fixture(rows, options = {}) {
  const requests = [], staged = [];
  const saved = new Map(rows.map(row => [row.id, plain(row)]));
  const window = { DistPrefill: { stage: async payload => { staged.push(plain(payload)); return { ok: true, count: payload.length }; } } };
  vm.runInNewContext(fixtureSource, {
    window,
    document: { querySelector: () => null, querySelectorAll: () => options.cards || [] },
    fetch: async (url, request) => {
      assert.equal(request.method, 'PATCH', 'staging must only save inbox drafts, never publish');
      assert.match(url, /^\/api\/inbox\/[^/]+$/);
      const patch = JSON.parse(request.body);
      requests.push({ url, patch });
      if (options.beforeResponse) await options.beforeResponse(requests.length, patch);
      if (options.fail) return { ok: false, status: 500, json: async () => ({ ok: false, error: '模拟保存失败' }) };
      const id = url.split('/').pop();
      const next = Object.assign(saved.get(id), patch);
      return { ok: true, json: async () => ({ ok: true, item: plain(next) }) };
    },
  });
  const f = window.fixture;
  f.S.items = rows;
  rows.forEach(row => f.S.picked.add(row.id));
  return { ...f, requests, staged, saved };
}

async function main() {
  {
    // Search removes selected cards from the DOM, but their cached edits still take precedence.
    const row = item('hidden', { accountIds: [] });
    const f = fixture([row]);
    const edited = draft();
    f.S.drafts.set(row.id, edited);
    await f.stageMany([row]);
    assert.deepEqual(f.requests[0].patch, { ...edited, status: 'editing' });
    assert.deepEqual(f.staged[0][0], { ...row, ...edited, status: 'editing' });
    assert.equal(f.S.drafts.has(row.id), false, 'success clears the exact saved hidden draft');
    assert.equal(f.S.picked.has(row.id), false);
    console.log('PASS hidden selected draft retains edited title, text, topics and accounts when staged.');
  }
  {
    const row = item('visible');
    const values = { title: '  页面最新标题  ', desc: '页面最新文案', topics: '新话题，第二项' };
    const card = {
      dataset: { id: row.id },
      querySelector: selector => ({ value: values[selector.match(/data-f="([^"]+)"/)[1]] }),
      querySelectorAll: () => [{ checked: true, dataset: { acc: 'visible-account' } }],
    };
    const f = fixture([row], { cards: [card] });
    f.S.drafts.set(row.id, draft({ title: '旧缓存' }));
    await f.stageMany([row]);
    assert.deepEqual(f.requests[0].patch, { title: '页面最新标题', desc: values.desc, topics: ['新话题', '第二项'], accountIds: ['visible-account'], status: 'editing' });
    assert.equal(f.S.drafts.has(row.id), false, 'visible card still supplies its latest fields');
    console.log('PASS visible card fields take precedence over cached and persisted values.');
  }
  {
    const row = item('deselected');
    const f = fixture([row]);
    f.S.drafts.set(row.id, draft({ accountIds: [] }));
    await assert.rejects(f.stageMany([row]), /还没勾选分发账号/);
    assert.equal(f.requests.length, 0);
    assert.equal(f.staged.length, 0);
    assert.equal(f.S.drafts.has(row.id), true);
    console.log('PASS hidden account deselection blocks staging instead of restoring old targets.');
  }
  {
    const row = item('failed');
    const f = fixture([row], { fail: true });
    const edited = draft();
    f.S.drafts.set(row.id, edited);
    await assert.rejects(f.stageMany([row]), /模拟保存失败/);
    assert.equal(f.S.drafts.get(row.id), edited);
    assert.equal(f.S.picked.has(row.id), true);
    assert.equal(f.staged.length, 0);
    console.log('PASS failed saves preserve cached edits and selection without staging.');
  }
  {
    const row = item('in-flight');
    const started = deferred(), release = deferred();
    const f = fixture([row], { beforeResponse: async () => { started.resolve(); await release.promise; } });
    const submitted = draft();
    f.S.drafts.set(row.id, submitted);
    const saving = f.saveItem(null, row, submitted);
    await started.promise;
    const newer = draft({ desc: '请求期间继续输入的文案' });
    f.S.drafts.set(row.id, newer);
    release.resolve();
    await saving;
    assert.equal(f.S.drafts.get(row.id), newer);
    assert.equal(row.desc, submitted.desc, 'server snapshot tracks what was saved, not the newer unsaved version');
    console.log('PASS edits made while a save is in flight remain unsaved in the cache.');
  }
  for (const initiallyDirty of [true, false]) {
    const first = item('first'), later = item('later');
    const started = deferred(), release = deferred();
    const f = fixture([first, later], { beforeResponse: async n => { if (n === 1) { started.resolve(); await release.promise; } } });
    const submitted = initiallyDirty ? draft() : { title: later.title, desc: later.desc, topics: later.topics, accountIds: later.accountIds };
    if (initiallyDirty) f.S.drafts.set(later.id, submitted);
    const staging = f.stageMany([first, later]);
    await started.promise;
    const newer = draft({ title: '前一条保存期间输入的更新版本' });
    f.S.drafts.set(later.id, newer);
    release.resolve();
    await staging;
    assert.equal(f.S.drafts.get(later.id), newer, 'queued saves must not discard edits created before their request starts');
    assert.deepEqual(f.requests[1].patch, { ...submitted, status: 'editing' });
    assert.equal(f.staged[0][1].title, submitted.title);
    console.log('PASS queued ' + (initiallyDirty ? 'dirty' : 'clean') + ' row preserves newer edits while staging the clicked snapshot.');
  }
  {
    const row = item('fallback');
    const f = fixture([row]);
    const snapshot = f.draftOf(row, null);
    assert.deepEqual(plain(snapshot), { title: row.title, desc: row.desc, topics: row.topics, accountIds: row.accountIds });
    snapshot.topics.push('只改快照');
    snapshot.accountIds.push('snapshot-only');
    assert.equal(row.topics.length, 1);
    assert.equal(row.accountIds.length, 1);
    console.log('PASS unchanged hidden rows still use an independent persisted snapshot.');
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
