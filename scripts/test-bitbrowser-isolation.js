'use strict';
// All browser, Local API, egress and persistence operations are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const root = path.resolve(__dirname, '..');
let accounts = [];
let remoteIp = '8.8.4.4';
let directIp = '1.1.1.1';
let apiFailure = false;
let nativeLaunches = 0;
let connections = 0;
let remoteCloses = 0;
let apiClosesFail = false;
let cdpCloses = 0;
let proxyAttachments = 0;
let injections = 0;
let runningRemotely = false;
let openFailure = false;
const navigations = [];
const detail = { id: 'profile_a', name: '测试环境', proxyType: 'http', proxyMethod: 2,
  host: 'proxy.test', port: 8080, proxyPassword: 'SECRET', browserFingerPrint: { webRTC: '2' } };
const store = {
  listAccounts: () => accounts.slice(), getAccount: id => accounts.find(a => a.id === id),
  updateAccount(id, patch) { return Object.assign(this.getAccount(id), patch); }, flush() {},
};
const bitbrowser = {
  async detail() { if (apiFailure) throw Object.assign(Error('API unavailable'), { code: 'BITBROWSER_UNREACHABLE' }); return { ...detail }; },
  validateProfile(profile) {
    if (profile.proxyType === 'noproxy') throw Object.assign(Error('proxy required'), { code: 'BITBROWSER_PROXY_REQUIRED' });
    return profile;
  },
  async request() { return runningRemotely ? { profile_a: 321 } : {}; },
  async open(id, options) {
    assert.equal(id, 'profile_a');
    assert.ok(options.args.includes('--proxy-bypass-list=<-loopback>'));
    if (openFailure) throw Object.assign(Error('launch timed out'), { code: 'BITBROWSER_TIMEOUT' });
    return { ws: 'ws://127.0.0.1:54346/devtools/browser/fixture' };
  },
  async close() { if (apiClosesFail) throw Error('API unavailable'); remoteCloses++; },
};
function load(relative, overrides) {
  const module = { exports: {} };
  const sandbox = { module, URL, console, process, AbortSignal, Buffer,
    require: id => Object.hasOwn(overrides, id) ? overrides[id] : require(id.startsWith('.') ? path.resolve(root, 'lib', id) : id) };
  vm.runInNewContext(fs.readFileSync(path.join(root, relative), 'utf8'), sandbox, { filename: relative });
  return module.exports;
}
const isolation = load('lib/bitbrowser-isolation.js', { './store': store, './bitbrowser': bitbrowser,
  './ip': { probeEgressIp: async () => ({ ok: true, ip: directIp }) } });
function contextFixture() {
  const context = new EventEmitter();
  const pages = [];
  context.pages = () => pages;
  context.newPage = async () => {
    const page = {
      async goto(url) { navigations.push(url); return { ok: () => true }; },
      locator: () => ({ innerText: async () => JSON.stringify({ ip: remoteIp }) }),
      async close() { pages.splice(pages.indexOf(page), 1); }, async bringToFront() {},
      waitForTimeout: async () => {},
    };
    pages.push(page); context.emit('page', page); return page;
  };
  return context;
}
const browser = load('lib/browser.js', { './store': store, './bitbrowser': bitbrowser, './bitbrowser-isolation': isolation,
  './inject': { buildInjection() { injections++; return ''; } },
  './bitbrowser-request': { async attachProxyRequests() { proxyAttachments++; return async () => {}; } },
  'playwright-core': { chromium: {
    async launchPersistentContext() { nativeLaunches++; throw Error('native browser must never launch'); },
    async connectOverCDP() {
      connections++;
      const connection = new EventEmitter();
      connection.contexts = () => [contextFixture()];
      connection.close = async () => connection.emit('disconnected');
      connection.newBrowserCDPSession = async () => ({ send: async method => { assert.equal(method, 'Browser.close'); cdpCloses++; } });
      return connection;
    },
  } },
});
function account(id = 'acc_a', profileId = 'profile_a') {
  return { id, platform: 'douyin', fingerprint: { seed: id }, browserBinding: {
    provider: 'bitbrowser', profileId, proxyType: 'http', proxyHost: 'proxy.test', proxyPort: 8080,
  } };
}
async function main() {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.16.0.1', '169.254.1.1', '100.64.0.1', '999.1.1.1', '::1', 'fe80::1', 'fc00::1']) assert.equal(isolation.publicIp(ip), '');
  assert.equal(isolation.publicIp('::ffff:8.8.8.8'), '8.8.8.8');
  assert.equal(isolation.publicIp('2001:4860:0000::8888'), '2001:4860::8888');
  const acc = account(); accounts = [acc];
  assert.equal((await isolation.prepareBinding('profile_a', acc.id)).proxyHost, 'proxy.test');
  accounts.push(account('acc_b'));
  await assert.rejects(isolation.prepareBinding('profile_a', acc.id), /已绑定其他/);
  accounts.pop();
  runningRemotely = true;
  await assert.rejects(browser.open(acc), /已在运行/);
  runningRemotely = false;
  const results = await Promise.all([browser.open(acc, { url: 'https://platform.test/' }), browser.open(acc, { navigateIfReused: false })]);
  assert.equal(results[0].reused, false); assert.equal(results[1].reused, true);
  assert.equal(connections, 1); assert.equal(proxyAttachments, 1);
  assert.equal(acc.networkIsolation.status, 'verified'); assert.equal(acc.egressIpSource, 'bitbrowser');
  assert.ok(navigations.indexOf('https://api.ipify.org?format=json') < navigations.indexOf('https://platform.test/'));
  assert.equal(browser.sessionInfo(acc.id).provider, 'bitbrowser');
  apiFailure = true;
  await assert.rejects(browser.open(acc), /API unavailable/);
  assert.equal(browser.isRunning(acc.id), false); assert.equal(acc.networkIsolation.status, 'failed');
  apiFailure = false;
  remoteIp = '8.8.8.8';
  await assert.rejects(browser.open(acc), /出口 IP 已改变/);
  assert.equal(acc.networkIsolation.ip, '8.8.4.4', 'failed checks retain the IP reservation');
  acc.networkIsolation = null;
  accounts.push({ id: 'peer', egressIp: remoteIp, egressIpSource: 'proxy' });
  await assert.rejects(browser.open(acc), /出口 IP 与其他账号重复/);
  accounts.pop();
  remoteIp = directIp;
  await assert.rejects(browser.open(acc), /与本机直连 IP 相同/);
  remoteIp = '8.8.4.4';
  detail.proxyType = 'noproxy';
  await assert.rejects(browser.open(acc), /proxy required/);
  detail.proxyType = 'http';
  detail.host = 'changed.test';
  await assert.rejects(browser.open(acc), /代理配置已改变/);
  detail.host = 'proxy.test';
  openFailure = true;
  const previousCloses = remoteCloses;
  await assert.rejects(browser.open(acc), /launch timed out/);
  assert.equal(remoteCloses, previousCloses + 1, 'uncertain launch outcomes must be closed');
  openFailure = false;
  apiClosesFail = true;
  remoteIp = directIp;
  await assert.rejects(browser.open(acc), /与本机直连 IP 相同/);
  assert.equal(cdpCloses, 1, 'unregistered sessions also need emergency process close');
  remoteIp = '8.8.4.4';
  apiClosesFail = false;
  await browser.open(acc);
  apiClosesFail = true;
  await browser.close(acc.id);
  assert.equal(cdpCloses, 2, 'Local API failure must still close the connected browser');
  assert.equal(browser.isRunning(acc.id), false);
  assert.equal(nativeLaunches, 0); assert.equal(injections, 0);
  assert.ok(remoteCloses > 0);

  // Legacy accounts remain mergeable, while identity refreshes preserve the
  // explicit browser choice of each bound account.
  process.env.AH_DATA_DIR = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ah-bitbrowser-merge-'));
  const persisted = require('../lib/store');
  const legacy = persisted.createAccount({ platform: 'douyin' });
  const bound = persisted.createAccount({ platform: 'douyin', browserBinding: acc.browserBinding });
  persisted.updateAccount(legacy.id, { platformProfile: { id: 'same-user' } });
  persisted.updateAccount(bound.id, { platformProfile: { id: 'same-user' } });
  assert.equal(persisted.mergeDuplicateAccounts(bound.id).merged, false);
  const otherLegacy = persisted.createAccount({ platform: 'douyin' });
  persisted.updateAccount(otherLegacy.id, { platformProfile: { id: 'same-user' } });
  assert.equal(persisted.mergeDuplicateAccounts(otherLegacy.id).merged, true);
  assert.ok(persisted.getAccount(bound.id)?.browserBinding);
  persisted.flush();
  console.log('PASS: BitBrowser binding, CDP launch/reuse, actual browser egress, direct/duplicate/drift rejection, fail-closed cleanup and no native fallback or fingerprint overwrite.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
