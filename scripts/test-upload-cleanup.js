'use strict';
// Only generated temporary files. Never loads the real store or browser.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createUploadCleanup, collectUploadReferences } = require('../lib/upload-cleanup');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-upload-cleanup-'));
const clock = Date.now() + 30 * 86400000;
let sequence = 0;
function fixture() {
  const dir = path.join(tmp, 'case-' + ++sequence), upload = path.join(dir, 'uploads');
  fs.mkdirSync(upload, { recursive: true });
  const db = { inbox: [], jobs: [], logs: [] };
  let busy = false;
  const store = { DATA_DIR: dir, load: () => db };
  const gc = createUploadCleanup({ store, now: () => clock, isBusy: () => busy, startupDelayMs: 5 });
  let n = 0;
  function file(content, ageMinutes = 30, name) {
    const p = path.join(upload, name || `1793869513387-${(++n).toString(16).padStart(8, '0')}.mp4`);
    fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content);
    fs.utimesSync(p, new Date(clock - ageMinutes * 60000), new Date(clock - ageMinutes * 60000));
    return p;
  }
  return { dir, upload, db, store, gc, file, busy: value => { busy = value; } };
}
(async () => {
  const f = fixture();
  const retained = f.file('same-bytes', 40), duplicate = f.file('same-bytes', 30), referencedDuplicate = f.file('same-bytes', 20);
  const recent = f.file('same-bytes', 2), distinct = f.file('different!', 30), expired = f.file('expired', 1500);
  const uniqueRecent = f.file('unique', 30), manual = f.file('manual', 2000, 'my-original.mp4');
  const resizedOriginal = f.file('original', 2000), cover = f.file('cover', 2000), portrait = f.file('portrait', 2000);
  const shot = f.file('screenshot', 2000, 'job_1234/acc_5678.png');
  f.db.inbox.push({ status: 'discarded', video: { path: retained.replace(/\//g, '\\') },
    cover: { url: '/uploads/' + path.basename(cover), imageResize: { originalPath: resizedOriginal } } });
  f.db.jobs.push({ status: 'scheduled', content: { video: { path: referencedDuplicate }, covers: { portrait: { path: portrait } } }, items: [{ screenshot: 'data/uploads/job_1234/acc_5678.png' }] });
  f.db.logs.push({ detail: '现场截图 data/uploads/job_1234/acc_5678.png' });
  assert.equal(collectUploadReferences(f.db, f.upload).size, 6);
  const plan = await f.gc.run({ dryRun: true });
  assert.equal(plan.deletedFiles, 0); assert.equal(plan.candidateFiles, 2); assert.ok(fs.existsSync(duplicate));
  const result = await f.gc.run();
  assert.equal(result.deletedFiles, 2); assert.equal(result.duplicateFiles, 1); assert.equal(result.orphanFiles, 1);
  assert.ok(!fs.existsSync(duplicate)); assert.ok(!fs.existsSync(expired));
  for (const p of [retained, referencedDuplicate, recent, distinct, uniqueRecent, manual, resizedOriginal, cover, portrait, shot]) assert.ok(fs.existsSync(p), p);
  assert.equal((await f.gc.run()).deletedFiles, 0, 'repeat is idempotent');
  assert.equal((await f.gc.status()).totals.deletedFiles, 2);
  f.gc.configure({ enabled: false });
  const reloaded = createUploadCleanup({ store: f.store, now: () => clock });
  assert.equal((await reloaded.status()).enabled, false, 'switch is persisted');
  assert.throws(() => reloaded.configure({ enabled: 'true' }), /布尔值/);

  const noRefs = fixture(), a = noRefs.file('identical', 50), b = noRefs.file('identical', 30);
  assert.equal((await noRefs.gc.run()).deletedFiles, 1); assert.ok(!fs.existsSync(a)); assert.ok(fs.existsSync(b), 'keep latest when no copies are referenced');
  const old = fixture(); old.file('identical', 2000); old.file('identical', 1900);
  assert.equal((await old.gc.run()).deletedFiles, 2, 'fully orphaned old groups expire');

  const busy = fixture(), blocked = busy.file('old', 1500); busy.busy(true);
  assert.equal((await busy.gc.run()).skipped, true); assert.ok(fs.existsSync(blocked));
  const failClosed = fixture(), safe = failClosed.file('safe', 1500);
  failClosed.store.load = () => { throw Error('database unavailable'); };
  assert.equal((await failClosed.gc.run()).skipped, true); assert.ok(fs.existsSync(safe));

  const live = fixture(), newlyReferenced = live.file('new-ref', 1500);
  let loads = 0;
  live.store.load = () => { if (++loads >= 3) live.db.inbox = [{ video: { path: newlyReferenced } }]; return live.db; };
  assert.equal((await live.gc.run()).deletedFiles, 0, 'last-moment references are checked'); assert.ok(fs.existsSync(newlyReferenced));

  const boundary = fixture(), external = path.join(tmp, 'external'); fs.mkdirSync(external); fs.writeFileSync(path.join(external, 'keep.mp4'), 'outside');
  fs.symlinkSync(external, path.join(boundary.upload, 'job_abcd'), 'junction');
  assert.equal((await boundary.gc.run()).deletedFiles, 0); assert.ok(fs.existsSync(path.join(external, 'keep.mp4')));
  const hard = boundary.file('hard-link', 1500), hardAlias = path.join(external, 'hard-copy.mp4'); fs.linkSync(hard, hardAlias);
  assert.equal((await boundary.gc.run()).deletedFiles, 0); assert.ok(fs.existsSync(hard));
  assert.equal(collectUploadReferences({ path: '/uploads/../../outside.mp4' }, boundary.upload).size, 0);

  const linkedRoot = fixture(); fs.rmdirSync(linkedRoot.upload); fs.symlinkSync(external, linkedRoot.upload, 'junction');
  assert.equal((await linkedRoot.gc.run()).skipped, true, 'linked upload root fails closed');
  const corrupt = fixture(); fs.writeFileSync(path.join(corrupt.dir, 'upload-cleanup.json'), '{broken');
  const disabled = createUploadCleanup({ store: corrupt.store, now: () => clock });
  assert.equal((await disabled.status()).enabled, false);

  const guarded = fixture(); guarded.file('guard-one', 2000); guarded.file('guard-two', 2000);
  const realUnlink = fs.unlinkSync;
  let guardedAttempts = 0;
  fs.unlinkSync = filename => {
    if (path.dirname(filename) === guarded.upload) { guardedAttempts++; throw Error('[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED]'); }
    return realUnlink(filename);
  };
  try {
    const blocked = await guarded.gc.run();
    assert.equal(blocked.skipped, true); assert.equal(guardedAttempts, 1, 'stop immediately on deletion protection');
    assert.equal((await guarded.gc.status()).enabled, false, 'do not retry protected deletion automatically');
  } finally { fs.unlinkSync = realUnlink; }

  console.log('PASS: full-store references/originals/cover variants/history, SHA-256 duplicates, keep referenced/latest copies, retention and recent-file grace, dry run, idempotency, live recheck, busy/database failure, strict directory/junction/hardlink boundaries, switch persistence. Only temporary fixtures used.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  // These are fresh test fixtures in an absolute verified temporary directory.
  const absolute = path.resolve(tmp), parent = path.resolve(os.tmpdir());
  if (path.dirname(absolute) === parent && path.basename(absolute).startsWith('ah-upload-cleanup-')) fs.rmSync(absolute, { recursive: true, force: true });
});
