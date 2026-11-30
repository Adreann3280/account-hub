'use strict';
// Local fixture only. Uses a disposable profile and the installed virtual display.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const display = require('../lib/browser-display');

const physical = { primary: true, virtual: false, deviceName: 'physical',
  workArea: { left: 0, top: 0, width: 1920, height: 1040 } };
const virtual = { primary: false, virtual: true, deviceName: 'virtual',
  workArea: { left: -1920, top: 0, width: 1920, height: 1040 } };
assert.equal(display.select([physical, virtual]), virtual);
assert.equal(display.select([physical, virtual], 'primary'), physical);
assert.throws(() => display.select([physical, { ...physical, primary: false }]), { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
assert.equal(display.select([{ ...virtual, primary: true }]).virtual, true);
assert.equal(display.executionMode('headless'), 'virtual-display');
assert.equal(display.executionMode(''), 'virtual-display');
assert.equal(display.executionMode('headed'), 'headed');
assert.ok(display.launchArgs(virtual).includes('--window-position=-1920,0'));
console.log('PASS: virtual-adapter selection, primary lookup, negative coordinates and legacy mode mapping');

if (process.argv.includes('--unit')) process.exit(0);
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-display-'));
process.env.AH_DATA_DIR = directory;
process.env.AH_NO_SEED = '1';
const browser = require('../lib/browser');
const lease = require('../lib/account-lease');
const { chromium } = require('playwright-core');
const originalLaunch = chromium.launchPersistentContext.bind(chromium);
const launches = [];
chromium.launchPersistentContext = (profile, options) => {
  launches.push(options);
  return originalLaunch(profile, options);
};
const fixture = '<!doctype html><title>AccountHub virtual display verification</title>' +
  '<style>body{font:20px Arial;padding:36px;background:#edf3ff}input{font:inherit;padding:12px}</style>' +
  '<h1>AccountHub virtual display verification</h1><input id="draft" value="Local fixture draft">' +
  '<p>Disposable browser profile. Local fixture only.</p>';
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(fixture);
});

async function bounds(context, page) {
  const cdp = await context.newCDPSession(page);
  try { return await cdp.send('Browser.getWindowForTarget'); }
  finally { await cdp.detach(); }
}

(async () => {
  const target = await display.target();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const account = { id: 'acc_virtual_fixture', fingerprint: require('../lib/fingerprint').buildFingerprint('virtual-fixture') };
  const opened = await browser.openStrict(account, { background: true, owner: 'fixture', url });
  lease.release(opened.lease);
  assert.equal(opened.actualMode, 'headed');
  assert.equal(opened.windowPlacement.kind, 'virtual');
  assert.equal(browser.sessionInfo(account.id).headless, false);
  assert.equal(browser.sessionInfo(account.id).background, true);
  assert.equal(launches[0].headless, false);
  assert.equal(launches[0].viewport, null);
  assert.equal(launches[0].deviceScaleFactor, undefined);
  const initial = await bounds(opened.context, opened.page);
  assert.equal(initial.bounds.left, target.workArea.left);
  await opened.page.fill('#draft', 'Unsaved fixture editor');
  await opened.context.addCookies([{ name: 'fixture-session', value: 'local-only', url }]);
  console.log('PASS: real headed launch on Virtual Display Driver', JSON.stringify(initial.bounds));

  const popupPromise = opened.context.waitForEvent('page');
  await opened.page.evaluate(() => window.open('/popup', 'fixture-popup', 'width=600,height=500'));
  const popup = await popupPromise;
  for (let attempt = 0; attempt < 80 && !popup.accountHubDisplay; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(popup.accountHubDisplay?.kind, 'virtual');
  assert.equal((await bounds(opened.context, popup)).bounds.left, target.workArea.left);
  await popup.close();
  console.log('PASS: popup windows follow their opener onto the virtual display');

  const manual = await browser.open(account, { headless: false, navigateIfReused: false });
  assert.equal(manual.context, opened.context);
  assert.equal(manual.page, opened.page);
  assert.equal(browser.sessionInfo(account.id).background, false);
  assert.equal(await manual.page.inputValue('#draft'), 'Unsaved fixture editor');
  const primary = await bounds(manual.context, manual.page);
  assert.notEqual(primary.windowId, undefined);
  assert.equal(primary.bounds.left, (await display.target('primary')).workArea.left);
  await assert.rejects(browser.openStrict(account, { background: true, owner: 'blocked', waitMs: 0 }), { code: 'HEADED_SESSION_ACTIVE' });
  assert.equal(lease.isBusy(account.id), false, 'rejected strict launch releases its lease');

  const background = await browser.open(account, { headless: true, newPage: true, navigateIfReused: false, url });
  const side = await bounds(background.context, background.page);
  assert.equal(background.context, manual.context);
  assert.notEqual(side.windowId, primary.windowId, 'background read owns a separate native window');
  assert.equal(side.bounds.left, target.workArea.left);
  assert.deepEqual((await bounds(manual.context, manual.page)).bounds, primary.bounds, 'manual editor stays on the main display');
  assert.equal(await manual.page.inputValue('#draft'), 'Unsaved fixture editor');
  assert.ok((await manual.context.cookies(url)).some(cookie => cookie.name === 'fixture-session'));
  assert.equal(launches.length, 1, 'display changes reuse the existing account profile');
  await background.page.close();
  console.log('PASS: primary-display handoff preserves editor and session; legacy background reads use a separate virtual window');

  const before = launches.length;
  const realTarget = display.target;
  display.target = async () => { throw Object.assign(Error('fixture display disconnected'), { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' }); };
  try {
    await assert.rejects(browser.open({ ...account, id: 'acc_missing_display' }, { headless: true }), { code: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    assert.equal(launches.length, before, 'missing display fails before launching a browser');
  } finally { display.target = realTarget; }
  console.log('PASS: missing virtual display is reported before launch');

  await browser.close(account.id);
  const reopened = await browser.open(account, { headless: false, url });
  assert.equal(reopened.windowPlacement.kind, 'primary');
  const nativeScreen = await reopened.page.evaluate(() => ({ left: screen.availLeft, top: screen.availTop }));
  assert.equal(nativeScreen.left, 0, 'manual cold start uses the primary display');
  assert.equal(nativeScreen.top, 0);
  const strictManual = await browser.openStrict(account, { executionMode: 'headed', owner: 'manual-fixture' });
  assert.equal(strictManual.reused, true);
  assert.equal(strictManual.windowPlacement.kind, 'primary');
  lease.release(strictManual.lease);
  console.log('PASS: manual cold start opens on the primary display');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await browser.closeAll();
  chromium.launchPersistentContext = originalLaunch;
  await new Promise(resolve => server.close(resolve));
  assert.equal(path.dirname(directory).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(directory).startsWith('ah-display-'));
  fs.rmSync(directory, { recursive: true, force: true });
});
