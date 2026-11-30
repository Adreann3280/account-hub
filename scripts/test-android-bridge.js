'use strict';

// Offline fixtures only. No ADB process, phone, browser, accounts or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createAndroidBridge, parseDevices, foregroundPackage, parseProfileIdentity,
  parseChannelsOcr, validateSerial, executablePath, mirrorIssue } = require('../lib/android-bridge');

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'account-hub-android-test-'));
const tools = path.join(temporary, 'tools', 'scrcpy', 'scrcpy-win64-test');
fs.mkdirSync(tools, { recursive: true });
const extension = process.platform === 'win32' ? '.exe' : '';
const adb = path.join(tools, 'adb' + extension);
const scrcpy = path.join(tools, 'scrcpy' + extension);
fs.writeFileSync(adb, 'fixture, never executed');
fs.writeFileSync(scrcpy, 'fixture, never executed');

function xml(packageName, nodes) {
  const escape = value => String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return '<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">' + nodes.map((node, index) =>
    '<node package="' + packageName + '" text="' + escape(node.text) + '" content-desc="' + escape(node.desc) + '" resource-id="' + escape(node.id)
      + '" bounds="[20,' + (100 + index * 60) + '][600,' + (140 + index * 60) + ']" />').join('') + '</hierarchy>';
}

const douyinPackage = 'com.ss.android.ugc.aweme';
const ownXml = xml(douyinPackage, [{ text: '星车场', id: 'com.ss.android.ugc.aweme:id/nickname' },
  { text: '抖音号：987654321' }, { text: '编辑资料' }, { text: '作品' }]);
const devicesText = 'List of devices attached\r\n'
  + 'serial001 device product:mondrian model:Test_Phone device:mondrian transport_id:1\r\n'
  + 'serial002 unauthorized usb:2-1 transport_id:2\r\n'
  + 'serial003 offline transport_id:3\r\n'
  + '192.168.0.1:5555 device model:Wireless transport_id:4\r\n';
const emptyChannelsXml = '<?xml version="1.0"?><hierarchy><node package="com.tencent.mm" text="" content-desc="" bounds="[0,0][0,0]" /></hierarchy>';
const channelsOcr = [
  { text: '我 的 视 频 号', left: 56, top: 810, right: 257, bottom: 849 },
  { text: '星 车 场 APP', left: 261, top: 945, right: 483, bottom: 989,
    words: [{ text: '星', left: 261, right: 301 }, { text: '车', left: 306, right: 348 },
      { text: '场', left: 351, right: 392 }, { text: 'APP', left: 396, right: 483 }] },
  { text: '9526 人 关 注', left: 259, top: 1016, right: 459, bottom: 1052 },
  { text: '0 发 表 视 频', left: 192, top: 1152, right: 414, bottom: 1190 },
  { text: '@ 发 起 直 播', left: 668, top: 1148, right: 890, bottom: 1194 },
  { text: '创 作 者 中 心', left: 77, top: 1627, right: 303, bottom: 1670 },
];
const screenshot = Buffer.alloc(24);
Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(screenshot);
screenshot.write('IHDR', 12, 'ascii');
screenshot.writeUInt32BE(1080, 16);
screenshot.writeUInt32BE(2400, 20);

function fixture(options = {}) {
  const calls = [], children = [], ocrCalls = [];
  let focusReads = 0, pushes = 0, kills = 0;
  let currentPackage = options.currentPackage || douyinPackage;
  const bridge = createAndroidBridge({ root: temporary, env: {}, delay: async () => {},
    recognizeImage: async filename => {
      ocrCalls.push(filename);
      assert.ok(fs.existsSync(filename));
      assert.ok(fs.readFileSync(filename).equals(options.screenshot || screenshot));
      if (options.ocrError) throw Error('mock OCR unavailable');
      return options.ocrLines || channelsOcr;
    },
    execFile: (file, args, settings, callback) => {
      calls.push({ file, args, settings });
      assert.equal(file, adb);
      assert.equal(settings.windowsHide, true);
      assert.equal(settings.shell, undefined);
      // 荣耀等厂商 GUID 的 ADB 接口在 Windows 上只有 libusb 后端能看到。
      if (process.platform === 'win32' && process.env.AH_ADB_LIBUSB !== '0') assert.equal(settings.env.ADB_LIBUSB, '1');
      let stdout = '';
      if (args[0] === 'kill-server') { kills++; return setImmediate(() => callback(null, '', '')); }
      if (args[0] === 'devices') stdout = kills > 0 && options.devicesAfterKill !== undefined
        ? options.devicesAfterKill : (options.devicesText !== undefined ? options.devicesText : devicesText);
      else if (args.includes('dumpsys') && args.includes('power')) stdout = 'mWakefulness=' + (options.sleeping ? 'Asleep' : 'Awake');
      else if (args.includes('dumpsys')) {
        focusReads++;
        const changed = options.switchApp && focusReads > 1 || options.switchAfterRead && focusReads >= options.switchAfterRead;
        const pkg = changed ? 'com.android.settings' : currentPackage;
        stdout = '  mCurrentFocus=Window{4abb u0 ' + pkg + '/.MainActivity}';
      } else if (args.includes('cat')) stdout = options.xml || ownXml;
      else if (args.includes('screencap')) {
        assert.equal(settings.encoding, null);
        assert.equal(settings.maxBuffer, 12 * 1024 * 1024);
        stdout = options.screenshot || screenshot;
      }
      else if (args.includes('push')) {
        pushes++;
        if (options.failPush === pushes) return setImmediate(() => callback(Object.assign(Error('fixture failed'), { code: 1 }), '', 'device offline'));
      } else if (args.includes('resolve-activity')) {
        stdout = options.appMissing ? 'No activity found' : options.resolvedComponent || 'priority=0 preferredOrder=0\n' + args.at(-1) + '/.MainActivity';
      } else if (args.includes('start') && args.includes('am')) {
        if (!options.launchBlocked) currentPackage = args[args.indexOf('-n') + 1].replace(/^'|'$/g, '').split('/')[0];
        stdout = options.launchError || 'Status: ok\nLaunchState: HOT';
      }
      setImmediate(() => callback(null, stdout, ''));
    },
    spawn: (file, args, settings) => {
      assert.equal(file, scrcpy);
      assert.equal(settings.env.ADB, adb);
      if (process.platform === 'win32' && process.env.AH_ADB_LIBUSB !== '0') assert.equal(settings.env.ADB_LIBUSB, '1');
      assert.equal(settings.shell, undefined);
      assert.equal(settings.windowsHide, true);
      const child = new EventEmitter();
      child.pid = 100 + children.length;
      child.stderr = new EventEmitter();
      child.kill = () => { child.killed = true; child.emit('exit', 0); return true; };
      children.push({ child, args });
      setImmediate(() => {
        if (options.mirrorError) child.stderr.emit('data', Buffer.from(options.mirrorError));
        child.emit('spawn');
      });
      return child;
    },
  });
  return { bridge, calls, children, ocrCalls };
}

async function main() {
  assert.equal(executablePath('adb', '', {}, temporary), adb, 'nested official portable folder discovered');
  assert.equal(executablePath('scrcpy', '', {}, temporary), scrcpy);
  assert.equal(executablePath('adb', path.join(temporary, 'missing.exe'), {}, temporary), '', 'invalid explicit path does not silently fall back');
  for (const invalid of ['', '-s', 'abc;whoami', 'abc xyz', '../phone', '192.168.0.1:5555']) {
    assert.throws(() => validateSerial(invalid), { code: 'ANDROID_INVALID_SERIAL' });
  }
  const devices = parseDevices(devicesText);
  assert.equal(devices.length, 4);
  assert.equal(devices[0].model, 'Test Phone');
  assert.equal(devices[1].state, 'unauthorized');
  assert.equal(devices[2].connected, false);
  assert.equal(devices[3].usb, false);
  assert.equal(foregroundPackage('mCurrentFocus=Window{ab u0 com.xingin.xhs/.HomeActivity}'), 'com.xingin.xhs');
  assert.equal(foregroundPackage('background com.xingin.xhs/.HomeActivity'), '', 'background packages ignored');

  const own = parseProfileIdentity(douyinPackage, ownXml);
  assert.equal(own.name, '星车场');
  assert.equal(own.platformUid, '987654321');
  assert.equal(own.identityKind, 'display-id');
  assert.equal(own.confidence, 'high');
  assert.equal(own.needsProfile, false);
  const actualLayout = '<?xml version="1.0"?><hierarchy rotation="0">'
    + '<node package="com.ss.android.ugc.aweme" text="" content-desc="用户头像" resource-id="pkg:id/lks" bounds="[42,243][315,516]" />'
    + '<node package="com.ss.android.ugc.aweme" text="" content-desc="用户头像" resource-id="pkg:id/em7" bounds="[42,243][315,516]" />'
    + '<node package="com.ss.android.ugc.aweme" text="轩轩是个老司机" content-desc="轩轩是个老司机" resource-id="pkg:id/tk+" bounds="[357,274][763,352]" />'
    + '<node package="com.ss.android.ugc.aweme" text="99+" content-desc="切换账号，用户名有99+条未读消息" resource-id="pkg:id/sxv" bounds="[765,288][844,341]" />'
    + '<node package="com.ss.android.ugc.aweme" text="抖音号：45510418292" resource-id="pkg:id/504" bounds="[357,358][682,400]" />'
    + '<node package="com.ss.android.ugc.aweme" text="编辑主页" resource-id="pkg:id/whh" bounds="[829,624][985,676]" />'
    + '</hierarchy>';
  assert.equal(parseProfileIdentity(douyinPackage, actualLayout).name, '轩轩是个老司机', 'live obfuscated nickname is aligned above ID despite unread badge');
  const geometryAmbiguous = actualLayout.replace('<node package="com.ss.android.ugc.aweme" text="99+"',
    '<node package="com.ss.android.ugc.aweme" text="另一个名称" bounds="[357,274][763,352]" /><node package="com.ss.android.ugc.aweme" text="99+"');
  assert.equal(parseProfileIdentity(douyinPackage, geometryAmbiguous).confidence, 'none', 'equally close aligned different names stay ambiguous');
  assert.equal(parseProfileIdentity(douyinPackage, xml(douyinPackage, [{ text: '推荐作者', id: 'pkg:id/nickname' },
    { text: '抖音号：12345' }, { text: '关注' }])).needsProfile, true, 'another author page is not a signed-in identity');
  assert.equal(parseProfileIdentity(douyinPackage, xml(douyinPackage, [{ text: '编辑资料' },
    { text: '推荐作者', id: 'pkg:id/nickname' }])).confidence, 'none', 'own ID is required');
  const ambiguous = xml(douyinPackage, [{ text: '甲', id: 'pkg:id/nickname' }, { text: '乙', id: 'pkg:id/nickname' },
    { text: '抖音号：1234' }, { text: '编辑资料' }]);
  assert.equal(parseProfileIdentity(douyinPackage, ambiguous).confidence, 'none', 'ambiguous names rejected');
  assert.equal(parseProfileIdentity(douyinPackage, '<!DOCTYPE hierarchy [<!ENTITY name "untrusted">]>' + ownXml).confidence, 'none');
  assert.equal(parseProfileIdentity('com.tencent.mm', xml('com.tencent.mm', [{ text: '星车场', id: 'pkg:id/nickname' },
    { text: '编辑资料' }, { text: '微信号：wechat-id' }])).confidence, 'none', 'ordinary WeChat profile is not Channels');
  const channels = parseProfileIdentity('com.tencent.mm', xml('com.tencent.mm', [{ text: '我的视频号' },
    { text: '星车场', id: 'pkg:id/nickname' }, { text: '创作者中心' }, { text: '编辑' }]));
  assert.equal(channels.platform, 'channels');
  assert.equal(channels.name, '星车场');
  assert.equal(channels.identityKind, 'name');
  const ocrIdentity = parseChannelsOcr(channelsOcr);
  assert.equal(ocrIdentity.name, '星车场APP', 'actual Windows OCR word geometry reconstructs tightly spaced Chinese nickname');
  assert.equal(ocrIdentity.confidence, 'high');
  assert.equal(ocrIdentity.recognitionMethod, 'screen-ocr');
  assert.equal(parseChannelsOcr(channelsOcr.filter(line => !line.text.includes('创 作'))).confidence, 'none', 'all creator-management anchors are required');
  assert.equal(parseChannelsOcr(channelsOcr.filter(line => !line.text.includes('我 的'))).confidence, 'none', 'feed and public profiles cannot supply a self anchor');
  assert.equal(parseChannelsOcr([...channelsOcr, { text: '另一昵称', left: 260, top: 900, right: 440, bottom: 940 }]).confidence, 'none', 'multiple aligned nickname candidates are rejected');
  assert.equal(parseChannelsOcr(channelsOcr.map(line => line.text === '星 车 场 APP' ? { ...line, left: 800, right: 1000 } : line)).confidence, 'none', 'name must align to follower count');
  for (const [packageName, label, platform] of [['com.xingin.xhs', '小红书号', 'xiaohongshu'],
    ['com.smile.gifmaker', '快手号', 'kuaishou']]) {
    const identity = parseProfileIdentity(packageName, xml(packageName, [{ text: '测试作者' },
      { text: label + '：abcd1234' }, { text: '编辑资料' }]));
    assert.equal(identity.platform, platform);
    assert.equal(identity.name, '测试作者', 'obfuscated profile accepts only adjacent name and own-ID field');
  }
  const kuaishouPackage = 'com.smile.gifmaker';
  const kuaishouIncomplete = [{ text: '轩轩是个老司机' }, { text: '快手号：5772178981' },
    { text: '完善资料 40%', desc: '编辑资料' }, { text: '我的访客' }, { text: '私密' }, { text: '收藏' }];
  const incompleteIdentity = parseProfileIdentity(kuaishouPackage, xml(kuaishouPackage, kuaishouIncomplete));
  assert.equal(incompleteIdentity.name, '轩轩是个老司机', 'Kuaishou edit description is retained beside its completion text');
  assert.equal(incompleteIdentity.platformUid, '5772178981');
  assert.equal(incompleteIdentity.identityKind, 'display-id');
  const actualKuaishou = '<?xml version="1.0"?><hierarchy rotation="0">'
    + '<node package="com.smile.gifmaker" text="轩轩是个老司机" resource-id="com.smile.gifmaker:id/user_name_tv" bounds="[50,549][456,627]" />'
    + '<node package="com.smile.gifmaker" text="勋章" bounds="[521,570][603,610]" />'
    + '<node package="com.smile.gifmaker" text="" content-desc="切换账号" bounds="[628,570][700,610]" />'
    + '<node package="com.smile.gifmaker" text="快手号：5772178981" bounds="[50,632][343,674]" />'
    + '<node package="com.smile.gifmaker" text="完善资料 40%" content-desc="编辑资料" resource-id="com.smile.gifmaker:id/profile_settings_button" bounds="[50,1017][533,1111]" />'
    + '</hierarchy>';
  assert.equal(parseProfileIdentity(kuaishouPackage, actualKuaishou).name, '轩轩是个老司机', 'live Kuaishou badges are excluded by account-ID alignment');
  assert.equal(parseProfileIdentity(kuaishouPackage, xml(kuaishouPackage,
    kuaishouIncomplete.map(({ text }) => ({ text })))).confidence, 'none', 'completion prompt and private labels alone cannot identify another author as self');
  assert.equal(parseProfileIdentity(kuaishouPackage, xml(kuaishouPackage,
    kuaishouIncomplete.filter(node => !node.text.startsWith('快手号')))).confidence, 'none', 'completion profile still requires own account ID');
  assert.equal(parseProfileIdentity(douyinPackage, xml(douyinPackage,
    kuaishouIncomplete.map(({ text }) => ({ text: text.startsWith('快手号') ? '抖音号：5772178981' : text })))).confidence, 'none', 'completion wording alone does not become an edit marker on another platform');

  const f = fixture();
  const status = await f.bridge.status();
  assert.equal(status.adbAvailable, true);
  assert.equal(status.devices.length, 4);
  assert.equal(status.platforms.length, 4);
  assert.ok(status.platforms.find(platform => platform.id === 'channels').profileGuide.includes('创作者中心'));
  const [first, second] = await Promise.all([f.bridge.startMirror('serial001'), f.bridge.startMirror('serial001')]);
  assert.equal(first.pid, second.pid);
  assert.equal(f.children.length, 1, 'concurrent starts share one serial-scoped mirror');
  assert.deepEqual(f.children[0].args.slice(0, 2), ['--serial', 'serial001']);
  assert.ok(f.children[0].args.includes('AccountHub · Test Phone'));
  assert.ok(f.children[0].args.includes('--stay-awake'), 'USB mirror keeps phone awake during operation');
  assert.equal((await f.bridge.listDevices())[0].mirroring, true);
  assert.equal((await f.bridge.listDevices())[0].mirrorWarning, '');
  assert.equal(mirrorIssue('INFO: Device: Test phone'), null, 'routine logs do not become warnings');
  f.children[0].child.stderr.emit('data', Buffer.from('java.lang.SecurityException: Injecting to another application requires INJECT_'));
  f.children[0].child.stderr.emit('data', Buffer.from('EVENTS permission\n<node text="private phone text"/>'));
  const warned = (await f.bridge.listDevices())[0];
  assert.equal(warned.mirrorDiagnostic, 'SCRCPY_INPUT_PERMISSION_DENIED');
  assert.ok(warned.mirrorWarning.includes('拒绝'));
  assert.ok(!JSON.stringify(warned).includes('private phone text'), 'raw stderr and UI text are never returned');
  assert.equal((await f.bridge.startMirror('serial001')).mirrorDiagnostic, 'SCRCPY_INPUT_PERMISSION_DENIED', 'existing mirrors retain input failure warnings');
  f.children[0].child.stderr.emit('data', Buffer.from('ERROR: Could not read control packet'));
  assert.equal((await f.bridge.listDevices())[0].mirrorDiagnostic, 'SCRCPY_CONTROL_DISCONNECTED', 'last technical error replaces earlier warning');
  const warningAtStart = fixture({ mirrorError: 'ERROR: Could not inject event' });
  assert.equal((await warningAtStart.bridge.startMirror('serial001')).mirrorDiagnostic, 'SCRCPY_INPUT_FAILED');
  await warningAtStart.bridge.close();
  await assert.rejects(f.bridge.startMirror('serial002'), { code: 'ANDROID_DEVICE_UNAUTHORIZED' });
  await assert.rejects(f.bridge.startMirror('serial003'), { code: 'ANDROID_DEVICE_OFFLINE' });
  await f.bridge.stopMirror('serial001');
  assert.equal(f.children[0].child.killed, true);
  const inspected = await f.bridge.inspectAccount('serial001');
  assert.equal(inspected.name, '星车场');
  assert.equal(inspected.serial, 'serial001');
  assert.ok(inspected.observedAt);
  assert.equal(Object.hasOwn(inspected, 'xml'), false, 'raw UI is not returned');
  const sleeping = fixture({ sleeping: true });
  assert.equal((await sleeping.bridge.inspectAccount('serial001')).needsUnlock, true, 'sleeping phone requests unlock');
  assert.equal(sleeping.ocrCalls.length, 0, 'sleeping phone skips screen recognition');
  assert.ok(f.calls.some(call => call.args.includes('rm')), 'own temporary phone XML cleaned up');
  const switched = await fixture({ switchApp: true }).bridge.inspectAccount('serial001');
  assert.equal(switched.confidence, 'none', 'app switches invalidate identity');
  const hiddenChannels = fixture({ currentPackage: 'com.tencent.mm', xml: emptyChannelsXml });
  const capturedIdentity = await hiddenChannels.bridge.inspectAccount('serial001');
  assert.equal(capturedIdentity.name, '星车场APP');
  assert.equal(capturedIdentity.recognitionMethod, 'screen-ocr');
  assert.equal(hiddenChannels.ocrCalls.length, 1);
  assert.ok(hiddenChannels.ocrCalls.every(filename => !fs.existsSync(filename) && !fs.existsSync(path.dirname(filename))), 'temporary host screenshots and directories are removed');
  assert.equal(Object.hasOwn(capturedIdentity, 'lines'), false);
  assert.equal(Object.hasOwn(capturedIdentity, 'screenshot'), false);
  const ordinaryWechat = fixture({ currentPackage: 'com.tencent.mm', xml: emptyChannelsXml,
    ocrLines: [{ text: '微信号：test', left: 100, top: 100, right: 400, bottom: 140 }] });
  assert.equal((await ordinaryWechat.bridge.inspectAccount('serial001')).confidence, 'none', 'ordinary WeChat OCR declines');
  const ocrFailure = fixture({ currentPackage: 'com.tencent.mm', xml: emptyChannelsXml, ocrError: true });
  assert.equal((await ocrFailure.bridge.inspectAccount('serial001')).confidence, 'none');
  assert.ok(ocrFailure.ocrCalls.every(filename => !fs.existsSync(filename)), 'OCR failures still remove screenshot');
  const ocrSwitched = fixture({ currentPackage: 'com.tencent.mm', xml: emptyChannelsXml, switchAfterRead: 4 });
  assert.equal((await ocrSwitched.bridge.inspectAccount('serial001')).confidence, 'none', 'foreground app switches during OCR invalidate its result');
  assert.ok(ocrSwitched.ocrCalls.every(filename => !fs.existsSync(filename)));
  const readableWechat = fixture({ currentPackage: 'com.tencent.mm', xml: xml('com.tencent.mm', [{ text: '微信' }]) });
  assert.equal((await readableWechat.bridge.inspectAccount('serial001')).confidence, 'none');
  assert.equal(readableWechat.ocrCalls.length, 0, 'readable hierarchies do not trigger OCR');
  const emptyDouyin = fixture({ xml: xml(douyinPackage, []) });
  await emptyDouyin.bridge.inspectAccount('serial001');
  assert.equal(emptyDouyin.ocrCalls.length, 0, 'other platform empty hierarchies never trigger OCR');
  const invalidScreenshot = fixture({ currentPackage: 'com.tencent.mm', xml: emptyChannelsXml, screenshot: Buffer.from('not a PNG') });
  assert.equal((await invalidScreenshot.bridge.inspectAccount('serial001')).confidence, 'none');
  assert.equal(invalidScreenshot.ocrCalls.length, 0, 'invalid binary output cannot reach OCR');
  await f.bridge.openApp('serial001', 'xiaohongshu');
  const resolveCall = f.calls.find(call => call.args.includes('resolve-activity'));
  assert.deepEqual(resolveCall.args, ['-s', 'serial001', 'shell', 'cmd', 'package', 'resolve-activity', '--brief',
    '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', 'com.xingin.xhs']);
  const launchCall = f.calls.find(call => call.args.includes('am') && call.args.includes('start'));
  assert.deepEqual(launchCall.args, ['-s', 'serial001', 'shell', 'am', 'start', '-W', '-n', "'com.xingin.xhs/.MainActivity'",
    '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '--activity-reorder-to-front']);
  assert.equal(f.calls.some(call => call.args.includes('monkey')), false, 'launches an explicit resolved activity without random events');
  await assert.rejects(f.bridge.openApp('serial001', 'com.bad.app;rm'), { code: 'ANDROID_INVALID_PLATFORM' });
  await assert.rejects(fixture({ appMissing: true }).bridge.openApp('serial001', 'douyin'), { code: 'ANDROID_APP_MISSING' });
  for (const component of ['com.bad.app/.MainActivity', 'com.xingin.xhs/.MainActivity;whoami',
    'com.xingin.xhs/.MainActivity\ncom.xingin.xhs/.DifferentActivity']) {
    const invalidLauncher = fixture({ resolvedComponent: component });
    await assert.rejects(invalidLauncher.bridge.openApp('serial001', 'xiaohongshu'), { code: 'ANDROID_APP_MISSING' });
    assert.equal(invalidLauncher.calls.some(call => call.args.includes('am') && call.args.includes('start')), false);
  }
  const nestedClass = fixture({ resolvedComponent: 'com.xingin.xhs/com.xingin.xhs.Launcher$Alias' });
  await nestedClass.bridge.openApp('serial001', 'xiaohongshu');
  assert.ok(nestedClass.calls.some(call => call.args.includes("'com.xingin.xhs/com.xingin.xhs.Launcher$Alias'")), 'nested activity class is quoted in remote shell');
  await assert.rejects(fixture({ launchBlocked: true }).bridge.openApp('serial001', 'xiaohongshu'), { code: 'ANDROID_APP_LAUNCH_FAILED' });
  await assert.rejects(fixture({ launchError: 'Error: Activity class does not exist' }).bridge.openApp('serial001', 'xiaohongshu'), { code: 'ANDROID_APP_LAUNCH_FAILED' });

  const video = path.join(temporary, 'video.mp4'), image = path.join(temporary, 'cover.jpg');
  fs.writeFileSync(video, 'test video data');
  fs.writeFileSync(image, 'test image data');
  const files = [{ path: video, remoteName: 'AH_revision_video.mp4' }, { path: image, remoteName: 'AH_revision_cover.jpg' }];
  const pushed = await f.bridge.pushFiles('serial001', files);
  assert.equal(pushed.files[0].remotePath, '/sdcard/Movies/AccountHub/AH_revision_video.mp4');
  assert.equal(pushed.files[1].remotePath, '/sdcard/Pictures/AccountHub/AH_revision_cover.jpg');
  assert.ok(f.calls.filter(call => call.args.includes('push')).every(call => call.args[1] === 'serial001'));
  await assert.rejects(f.bridge.pushFiles('serial001', [{ path: video, remoteName: '../unsafe.mp4' }]), { code: 'ANDROID_INVALID_REMOTE_NAME' });
  await assert.rejects(f.bridge.pushFiles('serial001', [files[0], files[0]]), { code: 'ANDROID_DUPLICATE_FILES' });
  const partial = fixture({ failPush: 2 });
  await assert.rejects(partial.bridge.pushFiles('serial001', files), error => error.transferredFiles.length === 1
    && error.transferredFiles[0].name === 'AH_revision_video.mp4', 'partial transfers stay explicit for safe retry');
  const recovering = fixture({ devicesText: '', devicesAfterKill: devicesText });
  assert.equal((await recovering.bridge.status()).devices.length, 0, 'stale shared adb server lists no devices');
  assert.equal(recovering.calls.some(call => call.args[0] === 'kill-server'), false, 'ordinary polling never restarts adb');
  const recovered = await recovering.bridge.status({ recover: true });
  assert.equal(recovered.devices.length, 4, 'explicit refresh restarts adb server and re-enumerates devices');
  assert.ok(recovering.calls.some(call => call.args[0] === 'kill-server'), 'explicit refresh kills the stale shared adb server');
  assert.equal(recovering.calls.filter(call => call.args[0] === 'devices').length, 3, 'refresh re-runs the device enumeration once');
  await f.bridge.close();
  console.log('test-android-bridge: USB discovery, self identity, scrcpy and transfer fixtures passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(temporary, { recursive: true, force: true });
});
