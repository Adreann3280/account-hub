'use strict';
// Complete store module against disposable directories and injected disk faults.
// No server, account browser, live database or external service is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const file = path.resolve(__dirname, '../lib/store.js');
const source = fs.readFileSync(file, 'utf8');
const realRequire = createRequire(file);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-store-reliability-'));
let fixtureNumber = 0;

function fixture() {
  const dir = path.join(temp, String(++fixtureNumber));
  fs.mkdirSync(dir);
  const dbFile = path.join(dir, 'db.json');
  const timers = new Map(), errors = [], warnings = [], writes = [], paths = new Map();
  let nextTimer = 0, fault = null;
  const disk = new Proxy(fs, { get(target, name) {
    if (name === 'openSync') return (filename, flags, ...args) => {
      const fd = target.openSync(filename, flags, ...args); paths.set(fd, filename); return fd;
    };
    if (name === 'closeSync') return fd => { paths.delete(fd); return target.closeSync(fd); };
    if (name === 'writeFileSync') return (fd, content, ...args) => {
      const filename = paths.get(fd) || fd;
      writes.push(filename);
      if (fault?.operation === 'write' && filename === fault.path) {
        target.writeFileSync(fd, String(content).slice(0, 15), ...args);
        throw Object.assign(Error('fixture: disk full'), { code: 'ENOSPC' });
      }
      return target.writeFileSync(fd, content, ...args);
    };
    if (name === 'renameSync') return (from, to) => {
      if (fault?.operation === 'rename' && to === fault.path) throw Object.assign(Error('fixture: rename denied'), { code: 'EACCES' });
      return target.renameSync(from, to);
    };
    return target[name];
  } });
  function loadModule() {
    const sandbox = {
      module: { exports: {} }, __dirname: path.dirname(file),
      process: { env: { AH_DATA_DIR: dir } },
      require(id) { return id === 'fs' ? disk : realRequire(id); },
      console: { error: (...args) => errors.push(args.join(' ')), warn: (...args) => warnings.push(args.join(' ')) },
      setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
      clearTimeout(id) { timers.delete(id); },
    };
    vm.runInNewContext(source, sandbox, { filename: file });
    return sandbox.module.exports;
  }
  return { dir, dbFile, timers, errors, warnings, writes,
    store: loadModule(), reload: loadModule,
    fail(operation, filename) { fault = { operation, path: filename }; },
    clearFault() { fault = null; },
    tick() { const batch = [...timers.values()]; timers.clear(); batch.forEach(fn => fn()); },
    disk(filename = dbFile) { return JSON.parse(fs.readFileSync(filename, 'utf8')); },
  };
}

function persistenceTests() {
  const f = fixture(), s = f.store;
  s.flush();
  assert.equal(fs.existsSync(f.dbFile), false, 'unloaded flush must not create or overwrite data');
  assert.equal(s.persistenceStatus().loaded, false);
  const a = s.createAccount({ platform: 'fixture', nickname: 'one' });
  s.updateAccount(a.id, { note: 'coalesced' });
  assert.equal(f.timers.size, 1, 'normal saves stay buffered');
  assert.equal(s.persistenceStatus().dirty, true);
  assert.equal(s.persistenceStatus().pending, true);
  s.flush();
  assert.equal(f.timers.size, 0, 'flush cancels the buffered timer');
  assert.equal(s.persistenceStatus().dirty, false);
  assert.ok(s.persistenceStatus().lastSavedAt);
  assert.equal(f.disk().accounts[0].note, 'coalesced');
  assert.ok(f.writes.every(filename => filename !== f.dbFile), 'primary is never opened for direct overwrite');

  s.updateAccount(a.id, { note: 'second' }); f.tick();
  assert.equal(f.disk().accounts[0].note, 'second');
  assert.equal(f.disk(f.dbFile + '.bak').accounts[0].note, 'coalesced', 'backup holds the last valid snapshot');
  const previous = fs.readFileSync(f.dbFile, 'utf8'), backup = fs.readFileSync(f.dbFile + '.bak', 'utf8');
  s.updateAccount(a.id, { note: 'pending after failure' });
  f.fail('write', f.dbFile + '.tmp');
  assert.throws(() => s.flush(), error => error.code === 'ENOSPC');
  assert.equal(fs.readFileSync(f.dbFile, 'utf8'), previous, 'partial staging write cannot truncate primary');
  assert.equal(fs.readFileSync(f.dbFile + '.bak', 'utf8'), backup, 'partial staging write cannot damage backup');
  assert.equal(s.persistenceStatus().dirty, true);
  assert.equal(s.persistenceStatus().lastError.operation, 'flush');
  assert.equal(s.persistenceStatus().lastError.code, 'ENOSPC');
  assert.ok(f.errors.length, 'flush failure is explicitly reported');
  const status = s.persistenceStatus(); status.lastError.message = 'mutated copy';
  assert.notEqual(s.persistenceStatus().lastError.message, status.lastError.message);
  f.clearFault(); s.flush();
  assert.equal(s.persistenceStatus().lastError, null);
  assert.equal(s.persistenceStatus().dirty, false);
  assert.equal(f.disk().accounts[0].note, 'pending after failure');

  const committed = fs.readFileSync(f.dbFile, 'utf8');
  s.updateAccount(a.id, { note: 'buffered failure' });
  f.fail('rename', f.dbFile); f.tick();
  assert.equal(fs.readFileSync(f.dbFile, 'utf8'), committed, 'rename failure leaves primary valid');
  assert.equal(s.persistenceStatus().dirty, true);
  assert.equal(s.persistenceStatus().pending, false);
  assert.equal(s.persistenceStatus().lastError.operation, 'save');
  assert.equal(s.persistenceStatus().lastError.code, 'EACCES');
  assert.equal(f.disk(f.dbFile + '.bak').accounts[0].note, 'pending after failure');
  f.clearFault(); s.flush();
  assert.equal(f.disk().accounts[0].note, 'buffered failure');
  assert.equal(s.persistenceStatus().lastError, null);

  s.updateAccount(a.id, { note: 'backup failure' });
  f.fail('write', f.dbFile + '.bak.tmp');
  const beforeBackupFailure = fs.readFileSync(f.dbFile, 'utf8');
  const oldBackup = fs.readFileSync(f.dbFile + '.bak', 'utf8');
  assert.throws(() => s.flush(), error => error.code === 'ENOSPC');
  assert.equal(fs.readFileSync(f.dbFile, 'utf8'), beforeBackupFailure);
  assert.equal(fs.readFileSync(f.dbFile + '.bak', 'utf8'), oldBackup);
  f.clearFault(); s.flush();
  console.log('PASS store writes: buffered/flush atomic commits, valid backup, disk/rename faults, observable errors and retry.');
}

function recoveryTests() {
  const good = JSON.stringify({ version: 1, accounts: [{ id: 'saved-account' }], jobs: [] });
  const f = fixture();
  fs.writeFileSync(f.dbFile, '{truncated'); fs.writeFileSync(f.dbFile + '.bak', good);
  assert.equal(f.store.listAccounts()[0].id, 'saved-account');
  assert.equal(f.store.persistenceStatus().recoveredFrom, 'db.json.bak');
  assert.equal(f.disk().accounts[0].id, 'saved-account');
  assert.deepEqual(f.disk().accountMerges, [], 'old schemas receive independently allocated missing fields');
  const evidence = fs.readdirSync(f.dir).find(name => name.startsWith('db.json.broken-'));
  assert.equal(fs.readFileSync(path.join(f.dir, evidence), 'utf8'), '{truncated');
  assert.equal(fs.readFileSync(f.dbFile + '.bak', 'utf8'), good, 'restoring cannot replace its valid source with corrupt primary');
  f.store.flush();
  assert.equal(f.reload().listAccounts()[0].id, 'saved-account');

  const missing = fixture(); fs.writeFileSync(missing.dbFile + '.bak', good);
  assert.equal(missing.store.listAccounts()[0].id, 'saved-account', 'missing primary still recovers the backup');
  const staged = fixture(); fs.writeFileSync(staged.dbFile + '.tmp', good);
  assert.equal(staged.store.listAccounts()[0].id, 'saved-account', 'interrupted first commit can recover validated staging data');
  assert.equal(fs.readFileSync(staged.dbFile + '.tmp', 'utf8'), good, 'recovery preserves its sole valid staging source');

  const invalidSchema = fixture();
  fs.writeFileSync(invalidSchema.dbFile, JSON.stringify({ accounts: {}, jobs: [] }));
  fs.writeFileSync(invalidSchema.dbFile + '.bak', good);
  assert.equal(invalidSchema.store.listAccounts()[0].id, 'saved-account');
  for (const corrupt of ['null', '[]', '{}', '{broken', JSON.stringify({ accounts: [], contents: null })]) {
    const bad = fixture(); fs.writeFileSync(bad.dbFile, corrupt); fs.writeFileSync(bad.dbFile + '.bak', '[]');
    assert.throws(() => bad.store.load(), error => error.code === 'STORE_RECOVERY_REQUIRED');
    assert.equal(bad.store.persistenceStatus().loaded, false);
    assert.equal(bad.store.persistenceStatus().lastError.operation, 'load');
    bad.store.flush();
    assert.equal(fs.readFileSync(bad.dbFile, 'utf8'), corrupt, 'unrecoverable original must remain untouched');
    assert.equal(fs.readFileSync(bad.dbFile + '.bak', 'utf8'), '[]');
    assert.equal(bad.writes.length, 0, 'no empty database is saved over damaged data');
  }
  const denied = fixture(); fs.writeFileSync(denied.dbFile, '{broken'); fs.writeFileSync(denied.dbFile + '.bak', good);
  denied.fail('rename', denied.dbFile);
  assert.throws(() => denied.store.load(), error => error.code === 'EACCES');
  assert.equal(fs.readFileSync(denied.dbFile, 'utf8'), '{broken');
  assert.equal(fs.readFileSync(denied.dbFile + '.bak', 'utf8'), good);
  denied.clearFault(); assert.equal(denied.store.listAccounts()[0].id, 'saved-account');
  console.log('PASS store recovery: backup/staging/legacy schema, corrupt evidence, recovery failure and refusal to replace unrecoverable data.');
}

function retentionTests() {
  const { store: s } = fixture();
  const protectedJobs = ['pending', 'queued', 'running', 'scheduled', 'future-state'].map(status => s.createJob({ status }));
  protectedJobs.push(s.createJob({ status: 'finished', items: [{ status: 'need_confirm' }] }));
  protectedJobs.push(s.createJob({ status: 'finished', items: [{ status: 'success', shareLink: { status: 'pending' } }] }));
  protectedJobs.push(s.createJob({ status: 'finished', items: [{ status: 'success', shareLink: { status: 'retrying' } }] }));
  protectedJobs.push(s.createJob({ status: 'failed', items: [{ status: 'failed', autoConfirm: { status: 'pending' } }] }));
  const history = Array.from({ length: 125 }, (_, i) => s.createJob({ status: i % 2 ? 'finished' : 'failed', title: String(i) }));
  for (const job of protectedJobs) assert.equal(s.getJob(job.id)?.id, job.id, 'unfinished work must survive the history cap');
  assert.equal(s.getJob(history[0].id), null, 'old completed records are pruned');
  assert.equal(s.getJob(history[124].id)?.id, history[124].id);
  assert.equal(s.load().jobs.length, 100 + protectedJobs.length, 'only completed history consumes the 100-record budget');
  for (let i = 0; i < 110; i++) s.createJob({ status: 'scheduled' });
  assert.equal(s.countScheduled(), 111, 'more than 100 scheduled jobs are retained');
  assert.ok(s.listDueJobs(new Date('2100-01-01')).length === 0, 'missing schedule dates do not become due');
  s.flush();
  console.log('PASS store retention: active/confirmation/background jobs are preserved; only finished history is capped at 100.');
}

function dateTests() {
  const { store: s } = fixture();
  const dates = {
    before: '2026-11-04T15:59:59.999Z', start: '2026-11-04T16:00:00.000Z',
    early: '2026-11-04T16:30:00.000Z', end: '2026-11-05T15:59:59.999Z', next: '2026-11-05T16:00:00.000Z',
    wrongDay: '2026-11-05T23:30:00.000Z', plus: '2026-11-05T23:59:59.999+08:00',
    minus: '2026-11-04T12:00:00-04:00', local: '2026-11-05T00:00:00', localSpace: '2026-11-05 23:59:59.999',
    dateOnly: '2026-11-05', invalid: 'unknown',
  };
  s.load().contents = Object.entries(dates).map(([id, publishedAt]) => ({ id, publishedAt }));
  const ids = query => Array.from(s.listContents(query), row => row.id).sort();
  assert.deepEqual(ids({ from: '2026-11-05', to: '2026-11-05' }),
    ['start', 'early', 'end', 'plus', 'minus', 'local', 'localSpace', 'dateOnly'].sort());
  assert.deepEqual(ids({ from: '2026-11-05' }), Object.keys(dates).filter(id => !['before', 'invalid'].includes(id)).sort());
  assert.deepEqual(ids({ to: '2026-11-05' }), Object.keys(dates).filter(id => !['next', 'wrongDay', 'invalid'].includes(id)).sort());
  assert.equal(ids({}).length, Object.keys(dates).length, 'all-time view retains unknown publication dates');
  assert.equal(ids({ from: '2026-02-30', to: 'invalid' }).length, Object.keys(dates).length, 'invalid filter dates are ignored as in the frontend');
  const realTZ = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/Los_Angeles']) {
      process.env.TZ = tz;
      assert.deepEqual(ids({ from: '2026-11-05', to: '2026-11-05' }), ['start', 'early', 'end', 'plus', 'minus', 'local', 'localSpace', 'dateOnly'].sort());
    }
  } finally { if (realTZ === undefined) delete process.env.TZ; else process.env.TZ = realTZ; }
  s.load().contents = [{ id: 'later', publishedAt: '2026-11-05T01:00:00Z' }, { id: 'earlier', publishedAt: '2026-11-05T08:30:00+08:00' }];
  assert.deepEqual(Array.from(s.listContents(), row => row.id), ['later', 'earlier'], 'mixed offsets sort by the actual instant');
  s.flush();
  console.log('PASS store dates: Beijing midnight boundaries, final millisecond, UTC/offset/legacy timestamps and host-TZ independence.');
}

try {
  persistenceTests(); recoveryTests(); retentionTests(); dateTests();
} finally {
  const absolute = path.resolve(temp);
  assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(absolute).startsWith('ah-store-reliability-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
