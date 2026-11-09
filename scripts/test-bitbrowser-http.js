'use strict';
// Real AccountHub HTTP routes, disposable synthetic accounts and a fake Local API.
// No account browser is opened and no platform or publication endpoint is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { buildFingerprint } = require('../lib/fingerprint');

async function freePort() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  let timer;
  try {
    await Promise.race([exited, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Isolated AccountHub server did not exit')), 10000);
    })]);
  } finally { clearTimeout(timer); }
}

async function main() {
  const root = path.resolve(__dirname, '..');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-bitbrowser-http-'));
  const dbFile = path.join(temporary, 'db.json');
  const synthetic = (id, platform = 'douyin') => ({ id, platform, nickname: id, group: '合成测试账号',
    fingerprint: buildFingerprint(id), loginState: 'logged_in', dataSource: 'none', createdAt: new Date().toISOString() });
  fs.writeFileSync(dbFile, JSON.stringify({ version: 1, accounts: [synthetic('fixture_a'), synthetic('fixture_b'), synthetic('fixture_xccqc', 'xccqc')],
    contents: [], metrics: [], logs: [], jobs: [], inbox: [], ipLabels: {} }));
  fs.writeFileSync(path.join(temporary, 'account-watch.json'), JSON.stringify({ enabled: false }));
  fs.writeFileSync(path.join(temporary, 'wechat-sync.json'), JSON.stringify({ enabled: false, workDir: temporary, accountRoot: '', sourceId: '' }));

  const token = 'PRIVATE_HTTP_API_TOKEN';
  const profile = id => ({ id, name: '隔离测试环境 ' + id, seq: 1, proxyType: 'http', proxyMethod: 2, host: 'proxy.fixture.test', port: 8080,
    proxyUserName: 'PRIVATE_HTTP_PROXY_USER', proxyPassword: 'PRIVATE_HTTP_PROXY_PASSWORD', cookie: 'PRIVATE_HTTP_COOKIE',
    browserFingerPrint: { webRTC: '2' } });
  const calls = [];
  let pids = {};
  const fake = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push({ path: req.url, headers: req.headers, body });
    res.setHeader('content-type', 'application/json');
    if (req.headers['x-api-key'] !== token) {
      res.writeHead(401); res.end(JSON.stringify({ success: false, msg: 'PRIVATE_HTTP_API_TOKEN' })); return;
    }
    if (req.url === '/browser/open' || req.url === '/browser/close') {
      res.writeHead(500); res.end(JSON.stringify({ success: false, msg: 'Test must never open or close an account browser' })); return;
    }
    let data = null;
    if (req.url === '/browser/list') data = { list: [profile('profile_a'), profile('profile_b')], totalNum: 2 };
    if (req.url === '/browser/detail') data = { ...profile(body.id), ...(body.id === 'profile_direct' ? { proxyType: 'noproxy' } : {}) };
    if (req.url === '/browser/pids/alive') data = pids;
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  const apiUrl = 'http://127.0.0.1:' + fake.address().port;
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let child;
  let logs = '';
  let spawnError;
  const request = async (route, method = 'GET', body) => {
    const response = await fetch(base + route, { method, signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json', origin: base },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    assert.ok(!text.includes('PRIVATE_HTTP_'), 'HTTP response must never expose BitBrowser API tokens, proxy credentials or cookies');
    return { status: response.status, body: JSON.parse(text) };
  };
  const launch = async () => {
    spawnError = undefined;
    child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
      env: { ...process.env, AH_DATA_DIR: temporary, AH_PORT: String(port), AH_NO_SEED: '1', YICHEN_VAULT_DIR: path.join(temporary, 'vault') },
      stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', value => { logs += value; });
    child.stderr.on('data', value => { logs += value; });
    child.on('error', failure => { spawnError = failure; });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError || child.exitCode !== null) throw spawnError || Error('Isolated server stopped unexpectedly');
      try { if ((await request('/api/meta')).status === 200) return; } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Isolated server failed to become ready');
  };

  try {
    await launch();
    const defaults = await request('/api/bitbrowser/settings');
    assert.equal(defaults.status, 200); assert.equal(defaults.body.tokenConfigured, false);
    const invalid = await request('/api/bitbrowser/settings', 'POST', { apiUrl: 'http://example.com' });
    assert.ok(invalid.status >= 400); assert.equal(invalid.body.code, 'BITBROWSER_INVALID_URL');
    const saved = await request('/api/bitbrowser/settings', 'POST', { apiUrl, token });
    assert.equal(saved.status, 200); assert.equal(saved.body.apiUrl, apiUrl); assert.equal(saved.body.tokenConfigured, true);
    assert.equal((await request('/api/bitbrowser/settings', 'POST', { apiUrl, token: '' })).status, 200);
    assert.equal((await request('/api/bitbrowser/health', 'POST', {})).status, 200);
    assert.equal(calls.at(-1).headers['x-api-key'], token, 'blank token preserves the saved value');
    const profiles = await request('/api/bitbrowser/profiles?page=0&pageSize=25&name=fixture');
    assert.equal(profiles.status, 200); assert.equal(profiles.body.total, 2);
    assert.equal(profiles.body.list[0].id, 'profile_a');
    assert.deepEqual(calls.at(-1).body, { page: 0, pageSize: 25, name: 'fixture' });

    const bound = await request('/api/accounts/fixture_a/bitbrowser', 'POST', { profileId: 'profile_a' });
    assert.equal(bound.status, 200); assert.equal(bound.body.account.browserBinding.profileId, 'profile_a');
    assert.equal(bound.body.account.loginState, 'unknown'); assert.equal(bound.body.account.networkIsolation, null);
    assert.equal(bound.body.account.egressIp, null, 'binding alone must not report a verified exit IP');
    const duplicate = await request('/api/accounts/fixture_b/bitbrowser', 'POST', { profileId: 'profile_a' });
    assert.equal(duplicate.status, 409); assert.equal(duplicate.body.code, 'BITBROWSER_PROFILE_IN_USE');
    const created = await request('/api/accounts', 'POST', { platform: 'douyin', group: '合成测试账号',
      browserBinding: { provider: 'bitbrowser', profileId: 'profile_b' } });
    assert.equal(created.status, 200); assert.equal(created.body.account.browserBinding.profileId, 'profile_b');
    const createdId = created.body.account.id;
    const duplicateCreate = await request('/api/accounts', 'POST', { platform: 'douyin',
      browserBinding: { provider: 'bitbrowser', profileId: 'profile_b' } });
    assert.equal(duplicateCreate.status, 409); assert.equal(duplicateCreate.body.code, 'BITBROWSER_PROFILE_IN_USE');

    for (const patch of [{ proxy: { server: 'http://other.test:8080' } }, { egressIp: '8.8.8.8' },
      { regenerateFingerprint: true }, { overrides: { locale: 'en-US' } }]) {
      assert.equal((await request('/api/accounts/fixture_a', 'PATCH', patch)).status, 409);
    }
    assert.equal((await request('/api/accounts/fixture_a', 'PATCH', { note: '可编辑的测试备注' })).status, 200);
    const invalidProxy = await request('/api/accounts/fixture_b/bitbrowser', 'POST', { profileId: 'profile_direct' });
    assert.ok(invalidProxy.status >= 400); assert.equal(invalidProxy.body.code, 'BITBROWSER_PROXY_REQUIRED');
    pids = { profile_running: 12345 };
    const running = await request('/api/accounts/fixture_b/bitbrowser', 'POST', { profileId: 'profile_running' });
    assert.equal(running.status, 409); assert.equal(running.body.code, 'BITBROWSER_PROFILE_RUNNING');
    pids = [];
    const malformed = await request('/api/accounts/fixture_b/bitbrowser', 'POST', { profileId: 'profile_malformed' });
    assert.ok(malformed.status >= 400); assert.equal(malformed.body.code, 'BITBROWSER_INVALID_RESPONSE');
    pids = {};
    assert.equal((await request('/api/accounts/fixture_xccqc/bitbrowser', 'POST', { profileId: 'profile_xccqc' })).status, 400);
    assert.equal((await request('/api/accounts', 'POST', { platform: 'xccqc', browserBinding: { provider: 'bitbrowser', profileId: 'profile_xccqc' } })).status, 400);
    assert.equal((await request('/api/accounts/missing/bitbrowser', 'POST', { profileId: 'profile_missing' })).status, 404);

    const unbound = await request('/api/accounts/fixture_a/bitbrowser', 'DELETE');
    assert.equal(unbound.status, 200); assert.equal(unbound.body.account.browserBinding, null); assert.equal(unbound.body.account.networkIsolation, null);
    assert.equal((await request('/api/accounts/fixture_b/bitbrowser', 'POST', { profileId: 'profile_a' })).status, 200, 'unbinding releases a profile for another account');
    await stop(child);
    await launch();
    assert.equal((await request('/api/accounts/' + createdId)).body.account.browserBinding.profileId, 'profile_b');
    assert.equal((await request('/api/accounts/fixture_b')).body.account.browserBinding.profileId, 'profile_a');
    assert.equal((await request('/api/bitbrowser/settings')).body.tokenConfigured, true);
    assert.equal((await request('/api/bitbrowser/health', 'POST', {})).status, 200);

    assert.ok(calls.every(call => !['/browser/open', '/browser/close'].includes(call.path)), 'route tests never launch an account browser');
    assert.ok(!logs.includes('PRIVATE_HTTP_'), 'server logs must not contain remote credentials');
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    assert.equal(db.accounts.length, 4); assert.equal(db.jobs.length, 0); assert.equal(db.contents.length, 0);
    fake.closeAllConnections();
    await new Promise(resolve => fake.close(resolve));
    const unavailable = await request('/api/bitbrowser/health', 'POST', {});
    assert.ok(unavailable.status >= 400); assert.equal(unavailable.body.code, 'BITBROWSER_UNREACHABLE');
    console.log('PASS: isolated BitBrowser HTTP settings/health/list/binding/create/unbind/persistence, duplicate and nonbrowser guards, credential filtering and unavailable API errors; no browser or publisher runs.');
  } finally {
    await stop(child);
    fake.closeAllConnections();
    if (fake.listening) await new Promise(resolve => fake.close(resolve));
    const absolute = path.resolve(temporary);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-bitbrowser-http-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
}

main().catch(failure => { console.error(failure); process.exitCode = 1; });
