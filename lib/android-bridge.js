'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { DOMParser } = require('@xmldom/xmldom');
// 素材扩展名白名单与上传校验同源：应用层能收的格式，推到手机也必须能收（否则只在这里失败）
const uploadSafety = require('./upload-safety');

const ROOT = path.resolve(__dirname, '..');
const PLATFORMS = [
  { id: 'douyin', name: '抖音', packageName: 'com.ss.android.ugc.aweme',
    packages: ['com.ss.android.ugc.aweme', 'com.ss.android.ugc.aweme.lite'], idLabel: '抖音号',
    profileGuide: '抖音 → 我，停留在显示昵称、抖音号和编辑主页的本人主页' },
  { id: 'xiaohongshu', name: '小红书', packageName: 'com.xingin.xhs',
    packages: ['com.xingin.xhs'], idLabel: '小红书号',
    profileGuide: '小红书 → 我，停留在显示昵称、小红书号和编辑资料的本人主页' },
  { id: 'channels', name: '视频号', packageName: 'com.tencent.mm',
    packages: ['com.tencent.mm'], idLabel: '视频号',
    profileGuide: '微信 → 发现 → 视频号 → 右上角个人入口，停留在含「我的视频号」卡片和「创作者中心」的页面' },
  { id: 'kuaishou', name: '快手', packageName: 'com.smile.gifmaker',
    packages: ['com.smile.gifmaker', 'com.kuaishou.nebula'], idLabel: '快手号',
    profileGuide: '快手 → 我，停留在显示昵称、快手号和编辑资料或完善资料的本人主页' },
];
/**
 * 直接引用 upload-safety 的 Set：这里曾是一份更窄的手抄白名单（缺 .flv/.wmv/.ts/.mts/.m2ts/.jfif），
 * 结果合法上传的素材只在「推到手机」这一步失败。不要再另抄一份。
 */
const IMAGE_EXTENSIONS = uploadSafety.IMAGES;
const VIDEO_EXTENSIONS = uploadSafety.VIDEOS;

function failure(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function validateSerial(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw failure('请选择有效的 USB 手机序列号', 'ANDROID_INVALID_SERIAL');
  }
  return value;
}

function parseDevices(output) {
  return String(output || '').split(/\r?\n/).flatMap(line => {
    const match = /^([^\s]+)\s+(device|offline|unauthorized|recovery|sideload|bootloader|no permissions)(?:\s+(.*))?$/.exec(line.trim());
    if (!match) return [];
    const details = {};
    for (const part of (match[3] || '').split(/\s+/)) {
      const separator = part.indexOf(':');
      if (separator > 0) details[part.slice(0, separator)] = part.slice(separator + 1);
    }
    return [{ serial: match[1], state: match[2], model: (details.model || '').replace(/_/g, ' '),
      product: details.product || '', device: details.device || '', transportId: details.transport_id || '',
      usb: !match[1].includes(':') && !/^emulator-|_adb-tls-connect\./.test(match[1]),
      connected: match[2] === 'device' }];
  });
}

function foregroundPackage(output) {
  const lines = String(output || '').split(/\r?\n/);
  for (const marker of ['mCurrentFocus', 'topResumedActivity', 'mResumedActivity', 'mFocusedApp']) {
    const line = lines.find(value => value.includes(marker) && /[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+/.test(value));
    const match = line && /\b([A-Za-z][A-Za-z0-9_.]+)\/[A-Za-z0-9_.$]+/.exec(line);
    if (match) return match[1];
  }
  return '';
}

function profileNodes(xml, packageName) {
  if (typeof xml !== 'string' || xml.length > 4 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) return [];
  const start = xml.indexOf('<?xml');
  const raw = start >= 0 ? xml.slice(start) : xml;
  let invalid = false;
  let document;
  try {
    document = new DOMParser({ errorHandler: {
      warning() { invalid = true; }, error() { invalid = true; }, fatalError() { invalid = true; },
    } }).parseFromString(raw, 'text/xml');
  } catch (_) { return []; }
  if (invalid || document.documentElement?.nodeName !== 'hierarchy') return [];
  return Array.from(document.getElementsByTagName('node')).flatMap(element => {
    if (element.getAttribute('visible-to-user') === 'false') return [];
    const owner = element.getAttribute('package');
    if (owner && owner !== packageName) return [];
    const description = (element.getAttribute('content-desc') || '').trim().replace(/\s+/g, ' ');
    const text = (element.getAttribute('text') || element.getAttribute('content-desc') || '').trim().replace(/\s+/g, ' ');
    if (!text || text.length > 250) return [];
    const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(element.getAttribute('bounds'));
    return [{ text, description: description.length <= 250 ? description : '', resourceId: element.getAttribute('resource-id') || '',
      left: bounds ? Number(bounds[1]) : null, top: bounds ? Number(bounds[2]) : null,
      right: bounds ? Number(bounds[3]) : null, bottom: bounds ? Number(bounds[4]) : null }];
  });
}

function validName(text) {
  return typeof text === 'string' && text.length > 0 && text.length <= 60
    && !/^(?:编辑.*|.*号[：:]?.*|IP属地.*|我的|我|关注|粉丝|获赞.*|收藏.*|作品.*|动态.*|朋友|首页|推荐|消息|直播|视频|设置|创作者中心|个人主页|分享主页|男|女|\d.*)$/.test(text)
    && !/[\r\n]/.test(text);
}

/** Read only a page which proves it belongs to the signed-in app user. */
function parseProfileIdentity(packageName, xml) {
  const platform = PLATFORMS.find(item => item.packages.includes(packageName));
  const unknown = { platform: platform?.id || '', packageName, name: '', platformUid: '',
    identityKind: '', confidence: 'none', needsProfile: true };
  if (!platform) return { ...unknown, reason: '请在手机打开抖音、小红书、视频号或快手的本人主页' };
  const nodes = profileNodes(xml, packageName);
  const texts = nodes.flatMap(node => [node.text, node.description].filter(Boolean));
  const ownEditor = texts.some(text => /^(?:编辑资料|编辑主页|编辑个人资料|编辑个人信息|修改资料)$/.test(text));
  const ownChannels = platform.id === 'channels' && texts.some(text => /^(?:我的视频号|创作者中心)$/.test(text))
    && texts.some(text => /^(?:编辑|编辑资料|编辑个人信息|我的视频号)$/.test(text));
  if (!ownEditor && !ownChannels) {
    return { ...unknown, reason: '请进入本人主页，页面需显示编辑资料等本人账号标识' };
  }
  if (platform.id === 'channels' && !texts.some(text => /视频号|创作者中心/.test(text))) {
    return { ...unknown, reason: '请打开微信里的本人视频号主页' };
  }
  const idPattern = new RegExp('^' + platform.idLabel + '[：:]\\s*([A-Za-z0-9_.-]{1,80})(?:\\s|$)');
  const identifiers = nodes.flatMap((node, index) => {
    const match = idPattern.exec(node.text);
    return match ? [{ index, value: match[1] }] : [];
  });
  if (new Set(identifiers.map(item => item.value)).size > 1) return { ...unknown, reason: '页面存在多个账号标识，请关闭弹层后重试' };
  if (platform.id !== 'channels' && !identifiers.length) {
    return { ...unknown, reason: '本人主页未显示' + platform.idLabel + '，请展开账号资料后重试' };
  }
  const identifier = identifiers[0];
  const idNode = identifier && nodes[identifier.index];
  const nameNodes = nodes.filter(node => /(?:^|\/)(?:nickname|nick_name|user_name|user_nickname|profile_name|profile_nickname|tv_name|tv_nickname)$/i.test(node.resourceId)
    && validName(node.text) && (!idNode || node.top === null || idNode.top === null || node.top <= idNode.top));
  const names = [...new Set(nameNodes.map(node => node.text))];
  let name = names.length === 1 ? names[0] : '';
  if (!name && !names.length && identifier) {
    // Obfuscated builds insert unread-count badges between the nickname and ID
    // in XML order. Use the aligned field directly above the own-ID row instead.
    const candidates = nodes.slice(0, identifier.index).filter(node => validName(node.text)
      && node.left !== null && idNode.left !== null && node.top !== null && idNode.top !== null
      && Math.abs(node.left - idNode.left) <= 80 && node.right > idNode.left + 30
      && node.bottom <= idNode.top + 20 && idNode.top - node.bottom <= 220);
    if (candidates.length) {
      const nearestGap = Math.min(...candidates.map(node => Math.abs(idNode.top - node.bottom)));
      const nearestNames = [...new Set(candidates.filter(node => Math.abs(idNode.top - node.bottom) === nearestGap).map(node => node.text))];
      if (nearestNames.length === 1) name = nearestNames[0];
    }
  }
  if (!name) return { ...unknown, reason: '无法唯一确认本人昵称，请停留在本人主页后重新识别' };
  return { ...unknown, name, platformUid: identifier?.value || '',
    identityKind: identifier ? 'display-id' : 'name', confidence: 'high', needsProfile: false, reason: '' };
}

function ocrName(line) {
  if (!Array.isArray(line.words) || !line.words.length) return line.text;
  const words = line.words.filter(word => word && typeof word.text === 'string' && word.text.trim()
    && Number.isFinite(word.left) && Number.isFinite(word.right) && word.right > word.left
    && word.left >= line.left - 2 && word.right <= line.right + 2).sort((a, b) => a.left - b.left);
  if (words.length !== line.words.length) return '';
  let text = '', previous = null;
  for (const word of words) {
    if (previous && word.left - previous.right > Math.max(8, (line.bottom - line.top) * 0.3)) text += ' ';
    text += word.text.trim();
    previous = word;
  }
  return text;
}

/** Channels can hide its native hierarchy. Accept OCR only on its own creator card. */
function parseChannelsOcr(input) {
  const unknown = { platform: 'channels', packageName: 'com.tencent.mm', name: '', platformUid: '',
    identityKind: '', confidence: 'none', needsProfile: true, recognitionMethod: 'screen-ocr',
    reason: '请停留在显示我的视频号、发表视频和创作者中心的本人管理页面' };
  if (!Array.isArray(input) || input.length > 500) return unknown;
  const lines = input.filter(line => line && typeof line.text === 'string' && line.text.trim().length <= 120
    && [line.left, line.top, line.right, line.bottom].every(Number.isFinite)
    && line.left >= 0 && line.top >= 0 && line.right > line.left && line.bottom > line.top
    && line.right <= 16384 && line.bottom <= 16384)
    .map(line => ({ ...line, text: line.text.trim().replace(/\s+/g, ' '), compact: line.text.replace(/\s/g, '') }));
  const anchor = text => lines.filter(line => line.compact === text);
  const mine = anchor('我的视频号'), creator = anchor('创作者中心');
  // Windows OCR can read the two action icons as one leading 0 or @.
  const publish = lines.filter(line => /^(?:0|@)?发表视频$/.test(line.compact));
  const live = lines.filter(line => /^(?:0|@)?发起直播$/.test(line.compact));
  const followers = lines.filter(line => /^\d[\d,.]*(?:万|亿)?人关注$/.test(line.compact));
  if ([mine, publish, live, creator, followers].some(matches => matches.length !== 1)) return unknown;
  const title = mine[0], count = followers[0], post = publish[0], broadcast = live[0], center = creator[0];
  if (title.bottom >= count.top || count.bottom >= Math.min(post.top, broadcast.top)
    || center.top <= Math.max(post.bottom, broadcast.bottom)) return unknown;
  const lineHeight = count.bottom - count.top;
  const candidates = lines.filter(line => line.top >= title.bottom && line.bottom < count.top
    && count.top - line.bottom <= lineHeight * 4
    && Math.abs(line.left - count.left) <= Math.max(20, lineHeight * 1.5)
    && validName(line.text));
  const names = [...new Set(candidates.map(ocrName).filter(validName))];
  if (names.length !== 1) return { ...unknown, reason: '屏幕识别未能唯一确认视频号昵称，请展开本人管理页面后重试' };
  return { ...unknown, name: names[0], identityKind: 'name', confidence: 'high', needsProfile: false, reason: '' };
}

function executablePath(name, configured, env = process.env, root = ROOT) {
  const fileName = process.platform === 'win32' ? name + '.exe' : name;
  const explicit = configured || env[name === 'adb' ? 'AH_ADB_PATH' : 'AH_SCRCPY_PATH'];
  if (explicit) return path.isAbsolute(explicit) && fs.existsSync(explicit) && fs.statSync(explicit).isFile() ? explicit : '';
  const folders = [path.join(root, 'tools', 'scrcpy'), path.join(root, 'tools', 'platform-tools')];
  if (env.LOCALAPPDATA) folders.push(path.join(env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools'));
  for (const folder of folders.slice()) {
    try {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory() && /^scrcpy[-\w.]*$/i.test(entry.name)) folders.push(path.join(folder, entry.name));
      }
    } catch (_) {}
  }
  folders.push(...String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean));
  for (const folder of folders) {
    const candidate = path.join(folder.replace(/^"|"$/g, ''), fileName);
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch (_) {}
  }
  return '';
}

function mirrorIssue(stderr) {
  if (/INJECT_EVENTS|injecting to another application requires|SecurityException|permission denied.*(?:input|uhid)/i.test(stderr)) {
    return { warning: '手机拒绝了投屏控制输入，请在手机上完成操作并检查输入控制授权。', diagnostic: 'SCRCPY_INPUT_PERMISSION_DENIED' };
  }
  if (/could not inject|failed to inject|could not write to uhid|could not open.*uhid/i.test(stderr)) {
    return { warning: '投屏控制输入失败，请在手机上完成操作并检查连接。', diagnostic: 'SCRCPY_INPUT_FAILED' };
  }
  if (/could not read (?:packet|control)|controller.*(?:error|failed)|device disconnected|connection reset|connection closed/i.test(stderr)) {
    return { warning: '手机投屏控制连接已中断，请检查 USB 连接后重新打开投屏。', diagnostic: 'SCRCPY_CONTROL_DISCONNECTED' };
  }
  return null;
}

function createAndroidBridge(options = {}) {
  const execute = options.execFile || childProcess.execFile;
  const spawn = options.spawn || childProcess.spawn;
  const delay = options.delay || (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  const mirrors = new Map();
  const starting = new Map();
  const mirrorIssues = new Map();
  let lastRecoveryAt = 0;
  const paths = () => ({ adbPath: executablePath('adb', options.adbPath, options.env, options.root),
    scrcpyPath: executablePath('scrcpy', options.scrcpyPath, options.env, options.root) });

  /* 2026-11-09：荣耀 MagicOS 这类手机在 Windows 上把 ADB 接口注册成厂商自己的
   * DeviceInterfaceGUID，adb 默认的 WinUSB 后端按 ANDROID_USB_CLASS_ID(F72FE0D4…)
   * 枚举不到它 —— 设备管理器里 ADB Interface 正常、adb devices 却为空。
   * ADB_LIBUSB=1 改用 libusb 后端即可识别；需要用默认后端的场景可设
   * AH_ADB_LIBUSB=0 显式关掉。 */
  function adbEnvironment() {
    const env = { ...process.env, ...(options.adbEnv || {}) };
    const forced = process.env.AH_ADB_LIBUSB;
    if (forced === '0' || forced === '1') env.ADB_LIBUSB = forced;
    else if (env.ADB_LIBUSB === undefined && process.platform === 'win32') env.ADB_LIBUSB = '1';
    return env;
  }

  function run(args, timeout = 15000, binary = false) {
    const adbPath = paths().adbPath;
    if (!adbPath) return Promise.reject(failure('未找到 ADB，请配置 adb.exe 路径', 'ANDROID_ADB_MISSING', 503));
    return new Promise((resolve, reject) => execute(adbPath, args, {
      windowsHide: true, timeout, maxBuffer: (binary ? 12 : 4) * 1024 * 1024, encoding: binary ? null : 'utf8',
      env: adbEnvironment(),
    }, (error, stdout, stderr) => {
      if (!error) return resolve(binary ? Buffer.from(stdout || '') : String(stdout || ''));
      const message = /unauthorized/i.test(stderr || '') ? '请在手机确认 USB 调试授权'
        : /offline|device .*not found|no devices|disconnected/i.test(stderr || '') ? '手机已断开或处于离线状态，请重新连接 USB'
          : error.killed ? '读取手机超时，请解锁手机并重试' : '手机命令执行失败，请检查 USB 连接和调试授权';
      reject(failure(message, 'ANDROID_COMMAND_FAILED', 503));
    }));
  }

  async function listDevices() {
    return parseDevices(await run(['devices', '-l'])).map(device => ({ ...device, mirroring: mirrors.has(device.serial),
      mirrorWarning: mirrorIssues.get(device.serial)?.warning || '',
      mirrorDiagnostic: mirrorIssues.get(device.serial)?.diagnostic || '' }));
  }

  async function requireDevice(serial) {
    validateSerial(serial);
    const device = (await listDevices()).find(item => item.serial === serial);
    if (!device || !device.usb) throw failure('未找到这台 USB 手机，请重新连接', 'ANDROID_DEVICE_MISSING', 409);
    if (device.state === 'unauthorized') throw failure('请解锁手机并确认 USB 调试授权', 'ANDROID_DEVICE_UNAUTHORIZED', 409);
    if (!device.connected) throw failure('手机处于离线状态，请重新连接 USB', 'ANDROID_DEVICE_OFFLINE', 409);
    return device;
  }

  async function status(options = {}) {
    const tools = paths();
    let devices = [], error = '';
    if (tools.adbPath) {
      try { devices = await listDevices(); } catch (problem) { error = problem.message; }
      /* 「刷新设备」时如果一台手机都看不到，可能是共享的 adb server 由别的客户端用
       * 默认后端启动，或 libusb 热插拔在休眠/重插后丢了设备 —— 只重启 adb server
       * （同一 server 再枚举一次）就能恢复。投屏进行中不重启，避免把 scrcpy 的连接断开。 */
      const recoverable = options.recover === true && !error && !devices.length && !mirrors.size && !starting.size;
      if (recoverable && Date.now() - lastRecoveryAt > 10000) {
        lastRecoveryAt = Date.now();
        try { await run(['kill-server'], 15000); } catch (_) {}
        await delay(300);
        try { devices = await listDevices(); error = ''; } catch (problem) { error = problem.message; }
      }
    }
    return { ...tools, adbAvailable: !!tools.adbPath, scrcpyAvailable: !!tools.scrcpyPath, devices, error,
      platforms: PLATFORMS.map(({ id, name, packageName, profileGuide }) => ({ id, name, packageName, profileGuide })) };
  }

  async function startMirror(serial) {
    validateSerial(serial);
    if (starting.has(serial)) return starting.get(serial);
    const pending = (async () => {
      const device = await requireDevice(serial);
      const existing = mirrors.get(serial);
      if (existing) return { serial, running: true, pid: existing.pid,
        mirrorWarning: mirrorIssues.get(serial)?.warning || '', mirrorDiagnostic: mirrorIssues.get(serial)?.diagnostic || '' };
      const tools = paths();
      if (!tools.scrcpyPath) throw failure('未找到 scrcpy，请配置 scrcpy.exe 路径', 'ANDROID_SCRCPY_MISSING', 503);
      const child = spawn(tools.scrcpyPath, ['--serial', serial, '--window-title', 'AccountHub · ' + (device.model || serial),
        '--window-height=1100', '--window-x=40', '--window-y=60', '--stay-awake'], {
        cwd: path.dirname(tools.scrcpyPath), env: { ...adbEnvironment(), ADB: tools.adbPath },
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stopped = false;
      let stderrTail = '';
      mirrorIssues.delete(serial);
      child.stderr?.on('data', chunk => {
        // Keep only a small transient tail for split technical messages. Persist
        // fixed diagnostic codes, never arbitrary process output or phone UI text.
        stderrTail = (stderrTail + String(chunk)).slice(-2048);
        const issue = mirrorIssue(stderrTail);
        if (issue) {
          if (!mirrorIssues.has(serial) && mirrorIssues.size >= 64) mirrorIssues.delete(mirrorIssues.keys().next().value);
          mirrorIssues.set(serial, issue);
          stderrTail = '';
        }
      });
      child.on('exit', () => { stopped = true; if (mirrors.get(serial) === child) mirrors.delete(serial); });
      child.on('error', () => { stopped = true; if (mirrors.get(serial) === child) mirrors.delete(serial); });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', () => reject(failure('scrcpy 启动失败，请检查工具路径', 'ANDROID_MIRROR_START_FAILED', 503)));
      });
      mirrors.set(serial, child);
      await delay(250);
      if (stopped) { mirrors.delete(serial); throw failure('scrcpy 已退出，请确认手机已解锁并授权调试', 'ANDROID_MIRROR_START_FAILED', 409); }
      return { serial, running: true, pid: child.pid,
        mirrorWarning: mirrorIssues.get(serial)?.warning || '', mirrorDiagnostic: mirrorIssues.get(serial)?.diagnostic || '' };
    })();
    starting.set(serial, pending);
    try { return await pending; } finally { starting.delete(serial); }
  }

  async function stopMirror(serial) {
    validateSerial(serial);
    if (starting.has(serial)) await starting.get(serial).catch(() => {});
    const child = mirrors.get(serial);
    if (child) {
      if (!child.kill()) throw failure('投屏窗口尚未关闭，请关闭窗口后重试', 'ANDROID_MIRROR_STOP_FAILED', 409);
      mirrors.delete(serial);
    }
    return { serial, running: false };
  }

  async function readForeground(serial) {
    let packageName = foregroundPackage(await run(['-s', serial, 'shell', 'dumpsys', 'window', 'windows']));
    if (!packageName) packageName = foregroundPackage(await run(['-s', serial, 'shell', 'dumpsys', 'activity', 'activities']));
    return packageName;
  }

  async function inspectChannelsOcr(serial) {
    const unknown = parseChannelsOcr([]);
    if (await readForeground(serial) !== 'com.tencent.mm') return { ...unknown, reason: '读取期间手机切换了应用，请停留在本人视频号管理页面后重试' };
    const png = await run(['-s', serial, 'exec-out', 'screencap', '-p'], 15000, true);
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (png.length < 24 || png.length > 12 * 1024 * 1024 || !png.subarray(0, 8).equals(signature)
      || png.toString('ascii', 12, 16) !== 'IHDR') return { ...unknown, reason: '无法取得有效的视频号屏幕，请解锁手机后重试' };
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    if (!width || !height || width > 10000 || height > 10000 || width * height > 32 * 1024 * 1024) {
      return { ...unknown, reason: '手机屏幕尺寸超出本地识别范围' };
    }
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'account-hub-phone-ocr-'));
    const filename = path.join(folder, 'screen.png');
    let result;
    try {
      fs.writeFileSync(filename, png, { flag: 'wx', mode: 0o600 });
      const recognizeImage = options.recognizeImage || require('./phone-ocr').recognizeImage;
      result = parseChannelsOcr(await recognizeImage(filename));
    } catch (_) {
      result = { ...unknown, reason: '本机屏幕文字识别暂不可用，请停留在本人视频号管理页面后重试' };
    } finally {
      try { fs.unlinkSync(filename); } catch (_) {}
      try { fs.rmdirSync(folder); } catch (_) {}
    }
    if (await readForeground(serial) !== 'com.tencent.mm') {
      return { ...unknown, reason: '读取期间手机切换了应用，请停留在本人视频号管理页面后重试' };
    }
    return result;
  }

  async function inspectAccount(serial) {
    await requireDevice(serial);
    const power = await run(['-s', serial, 'shell', 'dumpsys', 'power']).catch(() => '');
    if (/mWakefulness=(?:Asleep|Dozing|Dreaming)\b/.test(power)) {
      return { serial, platform: '', packageName: '', name: '', platformUid: '', identityKind: '',
        confidence: 'none', needsProfile: true, needsUnlock: true,
        reason: '手机屏幕已休眠，请唤醒并解锁后识别本人账号', observedAt: new Date().toISOString() };
    }
    const packageName = await readForeground(serial);
    const observedAt = new Date().toISOString();
    if (!PLATFORMS.some(platform => platform.packages.includes(packageName))) {
      return { serial, ...parseProfileIdentity(packageName, ''), observedAt };
    }
    const temporary = '/data/local/tmp/accounthub-ui-' + crypto.randomBytes(8).toString('hex') + '.xml';
    let xml;
    try {
      await run(['-s', serial, 'shell', 'uiautomator', 'dump', '--compressed', temporary], 25000);
      xml = await run(['-s', serial, 'exec-out', 'cat', temporary]);
    } finally {
      await run(['-s', serial, 'shell', 'rm', '-f', temporary]).catch(() => {});
    }
    if (packageName !== await readForeground(serial)) {
      return { serial, ...parseProfileIdentity(packageName, ''), observedAt,
        reason: '读取期间手机切换了应用，请停留在本人主页后重试' };
    }
    if (packageName === 'com.tencent.mm' && !profileNodes(xml, packageName).length) {
      return { serial, ...await inspectChannelsOcr(serial), observedAt: new Date().toISOString() };
    }
    return { serial, ...parseProfileIdentity(packageName, xml), observedAt };
  }

  async function pushFiles(serial, files) {
    await requireDevice(serial);
    if (!Array.isArray(files) || !files.length || files.length > 50) throw failure('请选择 1 至 50 个手机素材', 'ANDROID_INVALID_FILES');
    const plan = files.map(file => {
      if (!file || typeof file.path !== 'string' || !path.isAbsolute(file.path)) throw failure('素材路径必须是已校验的本地绝对路径', 'ANDROID_INVALID_FILE');
      const stat = fs.statSync(file.path);
      if (!stat.isFile() || stat.size === 0) throw failure('素材文件不存在或内容为空', 'ANDROID_INVALID_FILE');
      const extension = path.extname(file.path).toLowerCase();
      const video = VIDEO_EXTENSIONS.has(extension);
      if (!video && !IMAGE_EXTENSIONS.has(extension)) throw failure('手机仅接收视频和图片素材', 'ANDROID_INVALID_FILE_TYPE');
      const name = file.remoteName || file.name || 'AH_' + crypto.randomBytes(8).toString('hex') + extension;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,139}$/.test(name) || path.extname(name).toLowerCase() !== extension) {
        throw failure('手机素材文件名须为安全的英文名称，并保留原扩展名', 'ANDROID_INVALID_REMOTE_NAME');
      }
      return { path: file.path, name, size: stat.size,
        remotePath: (video ? '/sdcard/Movies/AccountHub/' : '/sdcard/Pictures/AccountHub/') + name };
    });
    if (new Set(plan.map(file => file.remotePath)).size !== plan.length) throw failure('手机素材文件名重复', 'ANDROID_DUPLICATE_FILES');
    const result = [], warnings = [];
    try {
      await run(['-s', serial, 'shell', 'mkdir', '-p', '/sdcard/Movies/AccountHub', '/sdcard/Pictures/AccountHub']);
      for (const file of plan) {
        await run(['-s', serial, 'push', file.path, file.remotePath], 10 * 60 * 1000);
        result.push({ name: file.name, remotePath: file.remotePath, size: file.size });
        try {
          const output = await run(['-s', serial, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file://' + file.remotePath]);
          if (/SecurityException|Permission Denial|Exception occurred/i.test(output)) warnings.push(file.name + ' 已传入，请在手机相册刷新后选择');
        } catch (_) { warnings.push(file.name + ' 已传入，请在手机相册刷新后选择'); }
      }
    } catch (error) {
      error.transferredFiles = result;
      throw error;
    }
    return { serial, files: result, warnings };
  }

  async function openApp(serial, platformId) {
    await requireDevice(serial);
    const platform = PLATFORMS.find(item => item.id === platformId);
    if (!platform) throw failure('暂不支持该手机平台', 'ANDROID_INVALID_PLATFORM');
    const resolved = await run(['-s', serial, 'shell', 'cmd', 'package', 'resolve-activity', '--brief',
      '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', platform.packageName]);
    const components = resolved.split(/\r?\n/).map(line => line.trim()).filter(line => {
      const match = /^([A-Za-z][A-Za-z0-9_.]+)\/(\.?[A-Za-z_$][A-Za-z0-9_.$]*)$/.exec(line);
      return match && match[1] === platform.packageName;
    });
    if (new Set(components).size !== 1) {
      throw failure('未找到' + platform.name + '的应用入口，请确认手机已安装该 App', 'ANDROID_APP_MISSING', 409);
    }
    const component = components[0];
    // ADB shell joins arguments on the phone. Quote the validated component so
    // an Android nested-class '$' remains literal in the remote shell.
    const output = await run(['-s', serial, 'shell', 'am', 'start', '-W', '-n', "'" + component + "'",
      '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '--activity-reorder-to-front'], 30000);
    if (/Error:|Exception|Permission Denial|Status:\s*(?:timeout|error|failed)/i.test(output)) {
      throw failure('手机未能打开' + platform.name + '，请解锁手机后重试', 'ANDROID_APP_LAUNCH_FAILED', 409);
    }
    let foreground = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      foreground = await readForeground(serial);
      if (platform.packages.includes(foreground)) return { serial, platform: platform.id, packageName: platform.packageName, component };
      await delay(500);
    }
    throw failure('手机尚未切换到' + platform.name + '，请在手机上打开该 App', 'ANDROID_APP_LAUNCH_FAILED', 409);
  }

  return { status, listDevices, startMirror, stopMirror, inspectAccount, pushFiles, openApp,
    close: () => Promise.all([...mirrors.keys()].map(stopMirror)) };
}

module.exports = { createAndroidBridge, PLATFORMS, validateSerial, parseDevices, foregroundPackage,
  parseProfileIdentity, parseChannelsOcr, executablePath, mirrorIssue };
