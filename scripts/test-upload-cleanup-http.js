'use strict';
// Complete HTTP server against generated fixtures, no real accounts or media.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

(async () => {
  const root = path.resolve(__dirname, '..');
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-upload-http-'));
  const upload = path.join(isolated, 'uploads'); fs.mkdirSync(upload);
  const shared = path.join(upload, '1793869513387-aabbccdd.mp4'); fs.writeFileSync(shared, 'shared-fixture-video');
  fs.writeFileSync(path.join(isolated, 'db.json'), JSON.stringify({ version: 1, accounts: [], contents: [], metrics: [], logs: [],
    inbox: [{ id: 'fixture-inbox', video: { path: shared, url: '/uploads/' + path.basename(shared) } }],
    jobs: [{ id: 'fixture-job', status: 'finished', content: { video: { path: shared } }, items: [] }] }));
  fs.writeFileSync(path.join(isolated, 'wechat-sync.json'), JSON.stringify({ enabled: false, workDir: isolated, accountRoot: '', sourceId: '' }));
  const port = await new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: isolated, AH_PORT: String(port), AH_NO_SEED: '1', YICHEN_VAULT_DIR: path.join(isolated, 'vault') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', b => { logs += b; }); child.stderr.on('data', b => { logs += b; });
  const base = 'http://127.0.0.1:' + port;
  const files = () => fs.readdirSync(upload).sort();
  const json = async (url, method = 'GET', body) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, value: await r.json() };
  };
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('Fixture server stopped: ' + logs);
      try { if ((await json('/api/storage/cleanup')).status === 200) { ready = true; break; } } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);
    assert.equal((await json('/api/storage/cleanup')).value.policy.duplicateGraceMinutes, 10);
    assert.equal((await json('/api/storage/cleanup', 'PATCH', { enabled: false })).value.enabled, false);
    assert.equal((await json('/api/storage/cleanup', 'PATCH', { enabled: 'no' })).status, 400);
    const before = files();
    const preview = (accounts = true) => {
      const form = new FormData();
      form.append('contentType', 'article'); form.append('desc', 'local fixture article');
      form.append('accountIds', JSON.stringify(accounts ? ['fixture-missing-account'] : []));
      form.append('video', new Blob([Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex')], { type: 'video/mp4' }), 'preview.mp4');
      return fetch(base + '/api/distribute/preview', { method: 'POST', body: form });
    };
    assert.equal((await preview()).status, 200);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(files(), before, 'successful preview leaves no uploaded copy');
    assert.equal((await preview(false)).status, 400);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(files(), before, 'invalid preview leaves no uploaded copy either');
    const form = new FormData();
    form.append('sourceMsgId', 'new-fixture'); form.append('source', 'material-box'); form.append('title', 'fixture');
    form.append('contentType', 'video'); form.append('video', new Blob([Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex')], { type: 'video/mp4' }), 'draft.mp4');
    const r = await fetch(base + '/api/inbox', { method: 'POST', body: form }), received = await r.json();
    assert.equal(r.status, 200); assert.equal(received.ok, true); assert.ok(fs.existsSync(received.item.video.path));
    assert.equal(files().length, before.length + 1, 'normal draft retains its file');
    assert.equal((await json('/api/inbox/fixture-inbox', 'DELETE')).status, 200);
    assert.ok(fs.existsSync(shared), 'deleting a draft cannot delete task-owned media');
    const plan = await json('/api/storage/cleanup/plan', 'POST', {});
    assert.equal(plan.value.plan.candidateFiles, 0); assert.equal(plan.value.plan.deletedFiles, 0);
    const cleaned = await json('/api/storage/cleanup/run', 'POST', {});
    assert.equal(cleaned.value.lastRun.deletedFiles, 0); assert.equal(cleaned.value.running, false);
    assert.equal(cleaned.value.usage.referencedFiles, 2);
    assert.ok(fs.existsSync(shared)); assert.ok(fs.existsSync(received.item.video.path));
    assert.equal((await json('/api/storage/cleanup', 'PATCH', { enabled: true })).value.enabled, true);
    console.log('PASS HTTP: real multipart previews clean success/error copies; normal drafts persist; shared task files survive inbox deletion; storage switch/status/dry plan/manual run endpoints. Disposable server/data only.');
  } finally {
    if (child.exitCode === null) { const closed = once(child, 'exit'); child.kill(); await closed; }
    const absolute = path.resolve(isolated);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-upload-http-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
