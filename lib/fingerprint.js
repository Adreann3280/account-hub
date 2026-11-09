'use strict';
/**
 * 指纹生成器
 * 同一个 seed 永远生成同一套指纹 —— 这是「账号环境可复现」的前提。
 * 换 seed 就等于换了一台"新电脑"。
 */
const crypto = require('crypto');

const CHROME_MAJOR = 153; // 与内置 Chromium 版本保持一致，UA 与内核不匹配是常见风控点

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SCREENS = [
  { width: 1920, height: 1080, dpr: 1, label: '1920×1080' },
  { width: 2560, height: 1440, dpr: 1, label: '2560×1440' },
  { width: 1536, height: 864, dpr: 1.25, label: '1536×864 @1.25' },
  { width: 1440, height: 900, dpr: 1, label: '1440×900' },
  { width: 1680, height: 1050, dpr: 1, label: '1680×1050' },
  { width: 1366, height: 768, dpr: 1, label: '1366×768' },
];

const CORES = [4, 6, 8, 12, 16];
// 注：不再生成 deviceMemory。该字段的合法取值是固定枚举 {0.25,0.5,1,2,4,8}，
// 旧实现取 [8,8,16,16,32] 会让大量账号报出规范外的 16/32；且它只在安全上下文暴露，
// 让浏览器自报真值才一致。存量账号里残留的 fp.deviceMemory 会被忽略。

const GPUS = [
  { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)' },
  { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)' },
  { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
  { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 580 Series Direct3D11 vs_5_0 ps_5_0, D3D11)' },
  { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' },
];

const TZ_CANDIDATES = ['Asia/Shanghai'];

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

function buildFingerprint(seedInput, overrides = {}) {
  const seed = String(seedInput || crypto.randomBytes(6).toString('hex'));
  const rng = mulberry32(hashSeed(seed));

  const screen = pick(rng, SCREENS);
  const cores = pick(rng, CORES);
  const gpu = pick(rng, GPUS);
  const build = 1000 + Math.floor(rng() * 4000);
  const patch = Math.floor(rng() * 90);

  const fp = {
    seed,
    chromeMajor: CHROME_MAJOR,
    ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
    uaFullVersion: `${CHROME_MAJOR}.0.${build}.${patch}`,
    platform: 'Win32',
    osLabel: 'Windows 10/11 x64',
    locale: 'zh-CN',
    languages: ['zh-CN', 'zh', 'en'],
    timezone: pick(rng, TZ_CANDIDATES),
    screen: { width: screen.width, height: screen.height, dpr: screen.dpr, label: screen.label },
    hardwareConcurrency: cores,
    gpu,
    // 噪声种子：canvas / audio 在各自维度上稳定可复现
    canvasNoise: Math.floor(rng() * 100000) + 1,
    audioNoise: (rng() * 0.0002 + 0.00001).toFixed(8),
    webglNoise: Math.floor(rng() * 1000) + 1,
    colorDepth: 24,
    maxTouchPoints: 0,
    doNotTrack: null,
  };

  return Object.assign(fp, overrides);
}

/** 给界面看的一行摘要 */
function summarize(fp) {
  if (!fp) return '未配置';
  return [
    fp.screen ? fp.screen.label : '',
    fp.hardwareConcurrency ? fp.hardwareConcurrency + '核' : '',
    'Chrome ' + fp.chromeMajor,
    (fp.timezone || '').replace('Asia/', ''),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** UA-CH 需要的 brand 列表，必须和 UA 主版本一致 */
function buildUAData(fp) {
  const major = String(fp.chromeMajor);
  return {
    brands: [
      { brand: 'Google Chrome', version: major },
      { brand: 'Chromium', version: major },
      { brand: 'Not?A_Brand', version: '24' },
    ],
    fullVersion: fp.uaFullVersion,
    fullVersionList: [
      { brand: 'Google Chrome', version: fp.uaFullVersion },
      { brand: 'Chromium', version: fp.uaFullVersion },
      { brand: 'Not?A_Brand', version: '24.0.0.0' },
    ],
    platform: 'Windows',
    platformVersion: '15.0.0',
    architecture: 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  };
}

const versionCache = new Map();
async function readBrowserVersion(executable) {
  if (!executable || process.platform !== 'win32') return null;
  if (!versionCache.has(executable)) versionCache.set(executable, (async () => {
    try {
      const { promisify } = require('node:util');
      const { stdout } = await promisify(require('node:child_process').execFile)('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', require('node:path').join(__dirname, '../scripts/browser-version.ps1'), '-BrowserPath', executable],
        { windowsHide: true, timeout: 10000 });
      return String(stdout).match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0] || null;
    } catch { return null; }
  })());
  return versionCache.get(executable);
}
function alignFingerprint(fp, version) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(version || '')) return { ...fp };
  const major = Number(version.split('.')[0]);
  return { ...fp, chromeMajor: major, uaFullVersion: version,
    ua: String(fp.ua).replace(/Chrome\/\d+\.\d+\.\d+\.\d+/, `Chrome/${major}.0.0.0`) };
}
module.exports = { buildFingerprint, summarize, buildUAData, CHROME_MAJOR, readBrowserVersion, alignFingerprint };
