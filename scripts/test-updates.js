'use strict';
// Disposable local repositories only: no GitHub, live service, account, or data-directory access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createUpdater, compareVersions, validOrigin, latestTag, unsafePaths, sameDirectory, registerRoutes } = require('../lib/updates');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-updates-'));
const remote = path.join(scratch, 'remote.git');
const source = path.join(scratch, 'source');
const local = path.join(scratch, 'local');
const calls = [];
let installs = 0;
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function identity(cwd) { git(cwd, 'config', 'user.name', 'Update Fixture'); git(cwd, 'config', 'user.email', 'fixture@example.test'); }
function manifest(cwd, version) { fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'update-fixture', version })); }
function release(version, extra) {
  manifest(source, version);
  if (extra) extra();
  git(source, 'add', 'package.json'); git(source, 'commit', '-m', 'Release ' + version);
  git(source, 'tag', '-a', 'v' + version, '-m', 'Version ' + version);
  git(source, 'push', 'origin', 'main', 'refs/tags/v' + version);
}
function updater(options = {}) {
  return createUpdater({
    root: local,
    runGit: async args => {
      calls.push(args.slice());
      // The updater still validates the official origin; only transport goes to our temporary bare repo.
      const rewritten = args.map((arg, index) => arg === 'origin' && ['fetch', 'ls-remote'].includes(args[0]) && index > 0 ? remote : arg);
      return git(local, ...rewritten);
    },
    probePort: async () => false,
    install: async () => { installs++; assert.equal(JSON.parse(fs.readFileSync(path.join(local, 'package.json'))).version, '0.7.0'); },
    ...options,
  });
}
async function rejectsCode(action, code) { await assert.rejects(action, error => error.code === code); }

async function main() {
  const longDirectory = path.join(scratch, 'Long Directory Fixture');
  const differentDirectory = path.join(scratch, 'Different Directory Fixture');
  fs.mkdirSync(longDirectory); fs.mkdirSync(differentDirectory);
  assert.equal(sameDirectory(longDirectory, longDirectory + path.sep + '.'), true);
  assert.equal(sameDirectory(longDirectory, differentDirectory), false, 'distinct directories must never compare equal');
  if (process.platform === 'win32') {
    assert.equal(sameDirectory(longDirectory, longDirectory.replace(/\\/g, '/')), true);
    // Read a short alias only for a generated fixture; no shell filesystem mutations.
    const shortDirectory = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${longDirectory}") do @echo %~sI`], {
      encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true,
    }).trim();
    assert.equal(sameDirectory(longDirectory, shortDirectory), true, 'Windows long and 8.3 paths must identify the same directory');
    assert.equal(sameDirectory(longDirectory, fs.realpathSync.native(longDirectory)), true);
  }
  console.log('ok - filesystem root identity accepts path aliases and rejects different directories');
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3', '2.0.0'), -1);
  assert.throws(() => compareVersions('01.2.3', '1.0.0'));
  const sha = 'a'.repeat(40);
  const tag = latestTag(`${sha}\trefs/tags/v0.9.0\n${sha}\trefs/tags/v0.10.0\n${sha}\trefs/tags/v9.0.0-rc.1\n${sha}\trefs/tags/v01.0.0\n${sha}\trefs/tags/v99.0.0^{}`);
  assert.equal(tag.version, '0.10.0');
  assert.equal(validOrigin('https://github.com/Adreann3280/account-hub.git'), true);
  assert.equal(validOrigin('git@github.com:Adreann3280/account-hub.git'), true);
  for (const url of ['https://github.com/Adreann3280/account-hub.evil', 'https://github.com.evil/Adreann3280/account-hub',
    'https://secret@github.com/Adreann3280/account-hub', 'file:///tmp/account-hub', 'https://github.com/other/account-hub']) assert.equal(validOrigin(url), false);
  for (const filename of ['data', 'profiles', 'data/accounts.json', 'profiles/cookie', '.env', '.env.production', 'keys/token.pem']) assert.equal(unsafePaths(filename + '\0'), true);
  assert.equal(unsafePaths('lib/profile.js\0.env.example\0public/index.html\0'), false);
  console.log('ok - stable semantic versions, origin validation and private path guards');

  git(scratch, 'init', '--bare', '--initial-branch=main', remote);
  fs.mkdirSync(source); git(source, 'init', '--initial-branch=main'); identity(source);
  manifest(source, '0.6.2');
  fs.writeFileSync(path.join(source, '.gitignore'), 'data/\n');
  git(source, 'add', '.'); git(source, 'commit', '-m', 'Initial fixture'); git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-u', 'origin', 'main');
  git(scratch, 'clone', remote, local); identity(local);
  git(local, 'remote', 'set-url', 'origin', 'https://github.com/Adreann3280/account-hub.git');
  fs.mkdirSync(path.join(local, 'data'));
  const privateFile = path.join(local, 'data', 'credentials.json');
  fs.writeFileSync(privateFile, 'SYNTHETIC_PRIVATE_DATA');
  release('0.7.0');

  const instance = updater();
  assert.equal(instance.info().checkedAt, null);
  assert.equal(calls.length, 0, 'reading local version must not start Git or network');
  const checked = await instance.check();
  assert.equal(checked.currentVersion, '0.6.2'); assert.equal(checked.latestVersion, '0.7.0');
  assert.equal(checked.updateAvailable, true); assert.ok(checked.checkedAt);
  assert.equal(instance.info().checkedAt, checked.checkedAt);
  assert.ok(checked.releaseUrl.endsWith('/v0.7.0'));
  const nested = path.join(local, 'subfolder');
  fs.mkdirSync(nested);
  await rejectsCode(() => updater({ root: nested, currentVersion: '0.6.2' }).check(), 'UPDATE_ROOT_INVALID');
  fs.rmdirSync(nested);
  console.log('ok - local-only info and private-repository stable version check');

  const start = git(local, 'rev-parse', 'HEAD');
  await rejectsCode(() => updater({ probePort: async () => true }).apply(), 'UPDATE_SERVICE_RUNNING');
  fs.writeFileSync(path.join(local, 'personal-notes.txt'), 'uncommitted');
  await rejectsCode(() => updater().apply(), 'UPDATE_WORKTREE_DIRTY');
  fs.unlinkSync(path.join(local, 'personal-notes.txt'));
  git(local, 'checkout', '--detach');
  await rejectsCode(() => updater().apply(), 'UPDATE_BRANCH_INVALID');
  git(local, 'checkout', 'main');
  git(local, 'remote', 'set-url', 'origin', 'https://github.com/other/account-hub.git');
  await rejectsCode(() => updater().check(), 'UPDATE_ORIGIN_INVALID');
  git(local, 'remote', 'set-url', 'origin', 'https://github.com/Adreann3280/account-hub.git');
  assert.equal(git(local, 'rev-parse', 'HEAD'), start);
  console.log('ok - running service, untracked edits, detached HEAD and foreign origin refuse updates');

  git(local, 'checkout', '-b', 'local-change');
  fs.writeFileSync(path.join(local, 'local-code.js'), 'local commit');
  git(local, 'add', 'local-code.js'); git(local, 'commit', '-m', 'Divergent local development');
  git(local, 'branch', '-f', 'main', 'HEAD'); git(local, 'checkout', 'main');
  await rejectsCode(() => updater().apply(), 'UPDATE_NOT_FAST_FORWARD');
  assert.equal(fs.readFileSync(path.join(local, 'local-code.js'), 'utf8'), 'local commit');
  git(local, 'checkout', 'local-change'); git(local, 'branch', '-f', 'main', start); git(local, 'checkout', 'main');
  console.log('ok - divergent local commits remain intact');

  let serviceChecks = 0;
  await rejectsCode(() => updater({ probePort: async port => port === 5178 && ++serviceChecks > 1 }).apply(), 'UPDATE_SERVICE_RUNNING');
  assert.equal(git(local, 'rev-parse', 'HEAD'), start, 'a service starting during preflight must prevent changing code');

  const applied = await instance.apply();
  assert.equal(applied.updated, true); assert.equal(applied.installedVersion, '0.7.0'); assert.equal(installs, 1);
  assert.equal(git(local, 'rev-parse', 'HEAD'), git(source, 'rev-parse', 'HEAD'));
  assert.equal(fs.readFileSync(privateFile, 'utf8'), 'SYNTHETIC_PRIVATE_DATA');
  assert.equal(await updater().apply().then(value => value.updated), false);
  assert.equal(installs, 1, 'same/older releases must not reinstall or downgrade');
  assert.equal((await updater({ currentVersion: '0.8.0' }).check()).updateAvailable, false);
  console.log('ok - annotated release fast-forwards, installs dependencies, preserves ignored data and refuses downgrades');

  release('0.8.0');
  await rejectsCode(() => updater({ install: async () => { throw Error('fixture npm failure'); } }).apply(), 'UPDATE_DEPENDENCIES_FAILED');
  assert.equal(JSON.parse(fs.readFileSync(path.join(local, 'package.json'))).version, '0.8.0');
  assert.equal(fs.readFileSync(privateFile, 'utf8'), 'SYNTHETIC_PRIVATE_DATA');
  console.log('ok - dependency-install failure reports recovery after code advanced without rolling back data');

  const cleanHead = git(local, 'rev-parse', 'HEAD');
  release('0.9.0', () => {
    fs.mkdirSync(path.join(source, 'data'));
    fs.writeFileSync(path.join(source, 'data', 'private.txt'), 'SYNTHETIC');
    git(source, 'add', '-f', 'data/private.txt');
  });
  await rejectsCode(() => updater().apply(), 'UPDATE_UNSAFE_RELEASE');
  assert.equal(git(local, 'rev-parse', 'HEAD'), cleanHead);
  assert.equal(fs.readFileSync(privateFile, 'utf8'), 'SYNTHETIC_PRIVATE_DATA');
  assert.equal(fs.existsSync(path.join(local, '.git', 'account-hub-update.lock')), false);
  console.log('ok - private data in a release blocks checkout and update locks are released');

  const express = require('express');
  const app = express();
  const wrap = handler => (req, res) => Promise.resolve(handler(req, res)).catch(error =>
    res.status(error.status || 500).json({ ok: false, error: error.message, code: error.code }));
  registerRoutes(app, wrap, updater({ currentVersion: '0.7.0' }));
  const server = await new Promise(resolve => { const service = app.listen(0, '127.0.0.1', () => resolve(service)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const before = calls.length;
    const localResponse = await fetch(base + '/api/system/version');
    assert.equal(localResponse.status, 200); assert.equal(localResponse.headers.get('cache-control'), 'no-store');
    const localStatus = await localResponse.json();
    assert.equal(localStatus.currentVersion, '0.7.0'); assert.equal(localStatus.latestVersion, null);
    assert.equal(calls.length, before, 'HTTP version GET must not run Git or network');
    const checkedResponse = await fetch(base + '/api/system/updates/check', { method: 'POST' });
    assert.equal(checkedResponse.status, 200); assert.equal(checkedResponse.headers.get('cache-control'), 'no-store');
    const remoteStatus = await checkedResponse.json();
    assert.equal(remoteStatus.latestVersion, '0.9.0'); assert.equal(remoteStatus.updateAvailable, true);
    git(local, 'remote', 'set-url', 'origin', 'https://github.com/other/account-hub.git');
    const failedResponse = await fetch(base + '/api/system/updates/check', { method: 'POST' });
    assert.equal(failedResponse.status, 409);
    assert.equal((await failedResponse.json()).code, 'UPDATE_ORIGIN_INVALID');
    console.log('ok - real HTTP route version/check contracts, no-store caching, no-network GET and wrapped errors');
  } finally {
    git(local, 'remote', 'set-url', 'origin', 'https://github.com/Adreann3280/account-hub.git');
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
main().then(() => console.log('test-updates: all checks passed')).catch(error => {
  console.error(error); process.exitCode = 1;
}).finally(() => {
  const resolved = path.resolve(scratch);
  const tempRoot = path.resolve(os.tmpdir()) + path.sep;
  if (resolved.startsWith(tempRoot) && path.basename(resolved).startsWith('ah-updates-')) fs.rmSync(resolved, { recursive: true, force: true });
});
