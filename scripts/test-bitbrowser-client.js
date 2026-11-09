'use strict';
// A disposable data directory and fake Local API keep real accounts untouched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-hub-bitbrowser-client-'));
process.env.AH_DATA_DIR = fixtureDir;
const bitbrowser = require('../lib/bitbrowser');
const settingsFile = path.join(fixtureDir, 'bitbrowser-settings.json');
const validProfile = { id: 'profile_one', name: '独立账号环境', seq: 1, proxyMethod: 2, proxyType: 'socks5',
  host: 'proxy.example.test', port: 1080, proxyUserName: 'private-user', proxyPassword: 'PRIVATE_PROXY_PASSWORD',
  cookie: 'PRIVATE_COOKIE', browserFingerPrint: { webRTC: '2' } };

async function main() {
  assert.deepEqual(bitbrowser.getSettings(), { apiUrl: 'http://127.0.0.1:54345', tokenConfigured: false });
  assert.equal(fs.existsSync(settingsFile), false, 'reading defaults must not write settings');
  for (const apiUrl of ['http://192.168.1.2:54345', 'https://example.com', 'file:///private',
    'http://user:password@127.0.0.1:54345', 'http://127.0.0.1:54345/mcp', 'http://127.0.0.1?token=private']) {
    assert.throws(() => bitbrowser.saveSettings({ apiUrl }), { code: 'BITBROWSER_INVALID_URL' });
  }
  assert.throws(() => bitbrowser.saveSettings({ token: 'invalid\r\nheader' }), { code: 'BITBROWSER_INVALID_TOKEN' });
  assert.deepEqual(bitbrowser.validateProfile(validProfile), { id: 'profile_one', name: '独立账号环境', seq: 1,
    proxyType: 'socks5', host: 'proxy.example.test', port: 1080 });
  assert.equal(bitbrowser.validateProfile({ ...validProfile, host: '[::1]', port: '8080', browserFingerPrint: { webRTC: 0 } }).port, 8080);
  for (const patch of [{ proxyMethod: 3 }, { proxyType: 'noproxy' }, { proxyType: 'system' },
    { isGlobalProxyInfo: true }, { isGlobalProxyInfo: 'true' }, { host: 'user:secret@proxy.test' }, { host: '' },
    { host: 'http://proxy.test' }, { host: 'proxy.test/private' }, { port: 0 }, { port: 65536 }, { port: 1.5 },
    { browserFingerPrint: { webRTC: '1' } }, { browserFingerPrint: {} }]) {
    assert.throws(() => bitbrowser.validateProfile({ ...validProfile, ...patch }));
  }

  let responseMode = 'success';
  let pids = {};
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, method: req.method, headers: req.headers, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json');
    if (responseMode === 'timeout') return;
    if (responseMode === 'http-failure') { res.writeHead(503); res.end('PRIVATE_PROXY_PASSWORD'); return; }
    if (responseMode === 'auth-failure') { res.writeHead(401); res.end('PRIVATE_TOKEN'); return; }
    if (responseMode === 'bad-json') { res.end('invalid PRIVATE_COOKIE'); return; }
    if (responseMode === 'api-failure') { res.end(JSON.stringify({ success: false, msg: 'PRIVATE_PROXY_PASSWORD PRIVATE_COOKIE' })); return; }
    if (responseMode === 'api-auth-failure') { res.end(JSON.stringify({ success: false, msg: 'invalid token PRIVATE_TOKEN' })); return; }
    if (responseMode === 'bad-detail') { res.end(JSON.stringify({ success: true, data: { id: 'different_profile' } })); return; }
    const data = req.url === '/browser/pids/alive' ? pids
      : req.url === '/browser/list' ? { list: [validProfile], totalNum: 203 }
      : req.url === '/browser/detail' ? validProfile
        : req.url === '/browser/open' ? { ws: 'ws://127.0.0.1:43210/devtools/browser/fixture', http: '127.0.0.1:43210', coreVersion: '142', cookie: 'PRIVATE_COOKIE' }
          : null;
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  try {
    const publicSettings = bitbrowser.saveSettings({ apiUrl, token: 'PRIVATE_TOKEN' });
    assert.deepEqual(publicSettings, { apiUrl, tokenConfigured: true });
    assert.ok(!JSON.stringify(publicSettings).includes('PRIVATE_TOKEN'));
    bitbrowser.saveSettings({ token: '' });
    bitbrowser.saveSettings({ apiUrl });
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).token, 'PRIVATE_TOKEN');
    assert.deepEqual(await bitbrowser.health(), { ok: true });
    assert.equal(calls.at(-1).headers['x-api-key'], 'PRIVATE_TOKEN');
    assert.equal(calls.at(-1).method, 'POST');
    const profiles = await bitbrowser.listProfiles({ page: 2, pageSize: 50, name: '账号' });
    assert.equal(profiles.total, 203);
    assert.equal(profiles.list[0].id, 'profile_one');
    assert.ok(!JSON.stringify(profiles).includes('PRIVATE_'));
    assert.deepEqual(calls.at(-1).body, { page: 2, pageSize: 50, name: '账号' });
    await assert.rejects(bitbrowser.listProfiles({ pageSize: 101 }), { code: 'BITBROWSER_INVALID_PAGE' });
    assert.equal((await bitbrowser.detail('profile_one')).proxyPassword, 'PRIVATE_PROXY_PASSWORD', 'raw detail stays inside the backend');
    await assert.rejects(bitbrowser.detail('../invalid'), { code: 'BITBROWSER_INVALID_PROFILE' });
    const opened = await bitbrowser.open('profile_one', { args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
    assert.equal(opened.http, '127.0.0.1:43210');
    assert.ok(!JSON.stringify(opened).includes('PRIVATE_'));
    assert.deepEqual(calls.at(-1).body, { id: 'profile_one', extractIp: false,
      ignoreDefaultUrls: true, newPageUrl: 'about:blank', queue: true,
      args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
    await bitbrowser.close('profile_one');
    assert.equal(calls.at(-1).path, '/browser/close');
    assert.deepEqual(await bitbrowser.request('/browser/pids/alive', { ids: ['profile_one'] }), {});
    pids = { profile_one: 23001 };
    assert.deepEqual(await bitbrowser.request('/browser/pids/alive', { ids: ['profile_one'] }), { profile_one: 23001 });
    pids = { profile_one: 0 };
    assert.deepEqual(await bitbrowser.request('/browser/pids/alive', { ids: ['profile_one'] }), { profile_one: 0 });
    for (const invalidPids of [null, [], 'running', 100, { profile_one: '23001' }, { profile_one: -1 }, { profile_one: 1.5 }, { profile_one: null }]) {
      pids = invalidPids;
      await assert.rejects(bitbrowser.request('/browser/pids/alive', { ids: ['profile_one'] }), { code: 'BITBROWSER_INVALID_RESPONSE' });
    }
    await assert.rejects(bitbrowser.request('/browser/delete', {}), { code: 'BITBROWSER_INVALID_PATH' });

    for (const [mode, code] of [['http-failure', 'BITBROWSER_HTTP_FAILED'], ['auth-failure', 'BITBROWSER_AUTH_FAILED'],
      ['bad-json', 'BITBROWSER_INVALID_RESPONSE'], ['api-failure', 'BITBROWSER_API_FAILED'], ['api-auth-failure', 'BITBROWSER_AUTH_FAILED']]) {
      responseMode = mode;
      await assert.rejects(bitbrowser.health(), failure => {
        assert.equal(failure.code, code);
        assert.ok(!failure.message.includes('PRIVATE_'), 'remote errors must not expose credentials');
        return true;
      });
    }
    responseMode = 'bad-detail';
    await assert.rejects(bitbrowser.detail('profile_one'), { code: 'BITBROWSER_INVALID_RESPONSE' });
    responseMode = 'timeout';
    await assert.rejects(bitbrowser.health({ timeoutMs: 20 }), { code: 'BITBROWSER_TIMEOUT' });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(bitbrowser.health({ signal: controller.signal }), { name: 'AbortError' });
    fs.writeFileSync(settingsFile, '{invalid');
    await assert.rejects(bitbrowser.health(), { code: 'BITBROWSER_SETTINGS_READ_FAILED' });
    assert.throws(() => bitbrowser.saveSettings({ token: 'new-token' }), { code: 'BITBROWSER_SETTINGS_READ_FAILED' });
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{invalid', 'broken settings must remain available for recovery');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  console.log('PASS: BitBrowser local settings, credential-safe REST adapter, fixed proxy/WebRTC requirements, API failures and cancellation.');
}

main().catch(failure => { console.error(failure); process.exitCode = 1; }).finally(() => {
  // The resolved target is the directory created by this test under os.tmpdir().
  if (path.dirname(fixtureDir) === path.resolve(os.tmpdir()) && path.basename(fixtureDir).startsWith('account-hub-bitbrowser-client-')) {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
