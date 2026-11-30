'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { profilePath, inspectEnvironment } = require('../lib/environment');
const { buildFingerprint, alignFingerprint, buildUAData } = require('../lib/fingerprint');
const { buildInjection } = require('../lib/inject');
const base = path.resolve('fixture-profiles');
for (const id of ['../other', 'a/b', 'a\\b', '', '.', '..', 'C:\\other']) assert.throws(() => profilePath(base, id));
assert.equal(path.dirname(profilePath(base, 'acc_one')), base);
const fp = buildFingerprint('fixture-seed'), aligned = alignFingerprint(fp, '154.0.8123.4');
assert.equal(aligned.uaFullVersion, '154.0.8123.4'); assert.match(aligned.ua, /Chrome\/154\.0\.0\.0/);
assert.equal(buildUAData(aligned).fullVersion, aligned.uaFullVersion);
assert.equal(aligned.seed, fp.seed); assert.equal(aligned.canvasNoise, fp.canvasNoise); assert.notEqual(fp.uaFullVersion, aligned.uaFullVersion);
const now = Date.now(), time = new Date(now).toISOString();
const a = { id: 'a', fingerprint: fp, egressIp: '1.2.3.4', egressIpAt: time, egressIpSource: 'direct' };
const b = { ...a, id: 'b' };
let audit = inspectEnvironment(a, [a, b], now);
assert.ok(audit.checks.some(c => c.text.includes('种子'))); assert.ok(audit.checks.some(c => c.text.includes('相同的公网')));
assert.ok(!JSON.stringify(audit).includes(fp.seed), 'report must not disclose raw seeds or credentials');
audit = inspectEnvironment(a, [a, { ...b, egressIpAt: '2020-01-01T00:00:00Z' }], now);
assert.ok(!audit.checks.some(c => c.text.includes('相同的公网')), 'stale IP must not be treated as current evidence');
assert.ok(inspectEnvironment({ ...a, proxy: { server: 'http://fixture:123' } }, [{ ...b, proxy: { server: 'http://fixture:123', password: 'SECRET' } }], now).checks.some(c => c.text.includes('同一代理')));
assert.ok(inspectEnvironment({ ...a, proxy: { server: 'http://alice:SECRET@FIXTURE:80/' } }, [{ ...b, proxy: { server: 'http://fixture' } }], now).checks.some(c => c.text.includes('同一代理')));

// Minimal pixel canvas executes the production injection: no browser or real account involved.
function canvasFixture(seed) {
  class Navigator {} class Screen {} class Plugin {} class PluginArray {} class MimeTypeArray {}
  class Context {
    constructor(canvas) { this.canvas = canvas; }
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
        const i = ((py + y) * this.canvas.width + px + x) * 4;
        data.set(this.canvas.data.subarray(i, i + 4), (py * w + px) * 4);
      }
      return { data, width: w, height: h };
    }
    putImageData(image, x, y) {
      for (let py = 0; py < image.height; py++) for (let px = 0; px < image.width; px++) {
        this.canvas.data.set(image.data.subarray((py * image.width + px) * 4, (py * image.width + px) * 4 + 4), ((py + y) * this.canvas.width + px + x) * 4);
      }
    }
    drawImage(other) { this.canvas.data.set(other.data); }
  }
  class Canvas {
    constructor() { this._w = 4; this._h = 4; this.reset(); this.ctx = new Context(this); }
    reset() { this.data = new Uint8ClampedArray(this._w * this._h * 4).fill(80); }
    get width() { return this._w; } set width(n) { this._w = n; this.reset(); }
    get height() { return this._h; } set height(n) { this._h = n; this.reset(); }
    getContext() { return this.ctx; }
    toDataURL() { return 'data:image/mock;base64,' + Buffer.from(this.data).toString('base64'); }
  }
  const sandbox = { window: {}, Navigator, Screen, Plugin, PluginArray, MimeTypeArray, HTMLCanvasElement: Canvas,
    CanvasRenderingContext2D: Context, navigator: new Navigator(), document: { createElement: () => new Canvas() }, Intl: undefined };
  vm.runInNewContext(buildInjection(buildFingerprint(seed)), sandbox);
  return new Canvas();
}
const canvas = canvasFixture('same'); const original = Buffer.from(canvas.data);
const first = canvas.toDataURL(); assert.equal(canvas.toDataURL(), first);
const pixels = canvas.getContext('2d').getImageData(0, 0, 4, 4).data;
assert.deepEqual(canvas.getContext('2d').getImageData(0, 0, 4, 4).data, pixels);
assert.equal(canvas.toDataURL(), first); assert.deepEqual(Buffer.from(canvas.data), original, 'export/read must not mutate original canvas');
assert.equal(canvasFixture('same').toDataURL(), first); assert.notEqual(canvasFixture('different').toDataURL(), first);
const chunk = canvas.getContext('2d').getImageData(1, 1, 1, 1).data;
assert.deepEqual(Array.from(chunk), Array.from(pixels.subarray(20, 24)), 'partial reads must match same absolute pixel');
console.log('PASS: profile path boundaries, version/UA alignment, credential-free shared environment warnings, stable non-mutating Canvas exports and reads.');

async function launchTests() {
  let launches = 0, outside = false, alias = false, failProxy = false;
  const launchOptions = [];
  const pages = [{ addInitScript: async () => {}, bringToFront: async () => {}, goto: async () => {} }];
  const handlers = {};
  const context = { pages: () => pages, addInitScript: async () => {}, on: (event, fn) => { handlers[event] = fn; },
    newCDPSession: async () => ({ send: async () => {} }), close: async () => handlers.close?.() };
  const fakeFs = { existsSync: () => true, mkdirSync() {}, realpathSync: p => p === base ? p : outside ? path.resolve('outside', 'foreign') : alias ? path.join(base, 'another_account') : p };
  const dependencies = { fs: fakeFs, path, os: require('node:os'), './store': { PROFILES_DIR: base },
    './task-control': require('../lib/task-control'),
    './fingerprint': { buildUAData, alignFingerprint, readBrowserVersion: async () => '154.0.8123.4' },
    './inject': { buildInjection: () => '' }, './environment': { profilePath }, './platforms': require('../lib/platforms'), './authlike': {},
    './human-pacing': require('../lib/human-pacing'),
    'playwright-core': { chromium: { async launchPersistentContext(dir, options) {
      launches++; launchOptions.push(options); assert.equal(dir, profilePath(base, 'acc_test'));
      assert.match(options.userAgent, /Chrome\/154\./);
      if (failProxy) { assert.equal(options.proxy.server, 'http://proxy.invalid:123'); throw Error('proxy unavailable'); }
      await new Promise(resolve => setImmediate(resolve)); return context;
    } } } };
  const sandbox = { module: { exports: {} }, require: id => { if (!(id in dependencies)) throw Error(id); return dependencies[id]; },
    process: { env: { AH_CHROME_PATH: 'fixture.exe' } }, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/browser.js'), 'utf8'), sandbox);
  const browser = sandbox.module.exports, account = { id: 'acc_test', fingerprint: fp };
  const opening = browser.open(account); assert.equal(browser.isOpening(account.id), true);
  const results = await Promise.all([opening, browser.open(account)]);
  assert.equal(launches, 1); assert.equal(results[0].reused, false); assert.equal(results[1].reused, true);
  assert.equal(browser.isOpening(account.id), false);
  assert.equal(browser.sessions.get(account.id).fingerprint.uaFullVersion, '154.0.8123.4');
  await assert.rejects(browser.open(account, { extra: { userDataDir: 'other' } }), /禁止覆盖/);
  await browser.close(account.id);
  await assert.rejects(browser.open({ ...account, id: '../foreign' }), /目录标识/);
  outside = true; await assert.rejects(browser.open(account), /跨目录链接/); outside = false;
  alias = true; await assert.rejects(browser.open(account), /跨目录链接/); alias = false;
  failProxy = true; await assert.rejects(browser.open({ ...account, proxy: { server: 'http://proxy.invalid:123' } }), /proxy unavailable/);
  assert.equal(launches, 2, 'proxy failures must not retry via direct connection');
  assert.equal(browser.isRunning(account.id), false); assert.equal(browser.isOpening(account.id), false);
  failProxy = false;
  await browser.open({ ...account, platform: 'qctt' });
  assert.ok(launchOptions.at(-1).args.includes('--no-proxy-server'), 'qctt direct accounts bypass the inherited Windows system proxy');
  await browser.close(account.id);
  await browser.open({ ...account, platform: 'qctt', proxy: { server: 'http://proxy.invalid:123' } });
  assert.ok(!launchOptions.at(-1).args.includes('--no-proxy-server'), 'qctt honors an explicitly configured account proxy');
  assert.equal(launchOptions.at(-1).proxy.server, 'http://proxy.invalid:123');
  await browser.close(account.id);
  await browser.open({ ...account, platform: 'autohome' });
  assert.ok(!launchOptions.at(-1).args.includes('--no-proxy-server'), 'other platforms keep their existing network routing');
  await browser.close(account.id);
  console.log('PASS: concurrent opens reuse one environment; path/launch guards, runtime version and proxy failure without direct fallback.');
}

function routeTests() {
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const accounts = [{ id: 'a', fingerprint: fp }, { id: 'b', fingerprint: buildFingerprint('occupied') }];
  let running = false, opening = false, updates = 0;
  const routes = {};
  const sandbox = { app: { post: (url, fn) => { routes.post = fn; }, patch: (url, fn) => { routes.patch = fn; } },
    getPlatform: () => ({}), buildFingerprint, require, Object, wrap: fn => fn,
    browser: { isRunning: () => running, isOpening: () => opening },
    store: { getAccount: () => accounts[0], listAccounts: () => accounts, updateAccount: (_, patch) => { updates++; return patch; } },
    decorate: x => x };
  vm.runInNewContext(source.slice(source.indexOf("app.post('/api/accounts',"), source.indexOf('/* ---------------- 专有平台')), sandbox);
  function invoke(route, body) {
    const res = { code: 200, status(n) { this.code = n; return this; }, json(value) { this.value = value; return this; } };
    routes[route]({ params: { id: 'a' }, body }, res); return res;
  }
  assert.equal(invoke('post', { platform: 'fixture', seed: 'occupied' }).code, 409);
  assert.equal(invoke('post', { platform: 'fixture', overrides: { seed: 'occupied' } }).code, 400);
  assert.equal(invoke('patch', { overrides: { seed: 'occupied' } }).code, 400);
  assert.equal(invoke('patch', { regenerateFingerprint: true, seed: ' occupied ' }).code, 409);
  running = true; assert.equal(invoke('patch', { proxy: null }).code, 409); running = false;
  opening = true; assert.equal(invoke('patch', { regenerateFingerprint: true }).code, 409); opening = false;
  assert.equal(updates, 0, 'rejected config must not write the store');
  console.log('PASS: seed duplicates/override bypass rejected; running or opening environments cannot be reconfigured.');
}
launchTests().then(routeTests).catch(error => { console.error(error); process.exitCode = 1; });
