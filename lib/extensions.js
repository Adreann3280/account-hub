'use strict';
/**
 * 浏览器扩展侧载（Chrome Extension sideloading）
 *
 * 场景：账号环境打开公众号创作平台（mp.weixin.qq.com）时，把「壹伴」插件挂进去，
 * 这样账号窗口里就带着小编助手、排版、素材库这些能力，而不是只能在用户自己的
 * Chrome 里用。
 *
 * 三条硬事实（Playwright + Chromium，2026-11 实测）：
 *   1. 扩展只能通过启动参数侧载：--disable-extensions-except=<dir> --load-extension=<dir>。
 *      这意味着**必须在 launchPersistentContext 时就定下来**，浏览器起来以后没法再挂。
 *   2. Playwright 的默认参数里带 --disable-extensions（playwright-core 1.64.1
 *      lib/coreBundle.js 的 chromiumSwitches()），所以侧载扩展时**必须**把它放进
 *      ignoreDefaultArgs 一起摘掉，否则 --load-extension 完全不生效、而且不会报错。
 *   3. 扩展目录必须解包（unpacked）存在磁盘上；.crx 不能直接当 --load-extension 用。
 *
 * 开关（环境变量，改完重启服务生效）：
 *   AH_YIBAN=off            彻底关掉壹伴
 *   AH_YIBAN=all            所有平台的账号窗口都挂壹伴（调试用）
 *   AH_YIBAN_PLATFORMS=a,b  指定平台（默认 wechat）
 *   AH_YIBAN_DIR=<dir>      换成别的扩展目录
 */
const fs = require('fs');
const path = require('path');

const VENDOR_DIR = path.join(__dirname, '..', 'vendor');
const DEFAULT_YIBAN_DIR = path.join(VENDOR_DIR, 'yiban', 'unpacked');

function readManifest(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function platformList() {
  const raw = process.env.AH_YIBAN_PLATFORMS;
  const text = raw === undefined ? 'wechat' : String(raw);
  return text.split(',').map((item) => item.trim()).filter(Boolean);
}

function yibanDir() {
  return String(process.env.AH_YIBAN_DIR || DEFAULT_YIBAN_DIR);
}

/**
 * 壹伴的状态快照（给 UI 和 /api/extensions 用）。
 * 只做 fs 探测，不启动任何进程，随便调。
 */
function yiban() {
  const dir = yibanDir();
  const mode = String(process.env.AH_YIBAN || 'on').toLowerCase();
  const manifest = readManifest(dir);
  const entry = path.join(dir, 'content-script.js');
  const missing = [];
  if (!manifest) missing.push('manifest.json');
  else if (!fs.existsSync(entry)) missing.push('content-script.js');
  const present = missing.length === 0;
  const mv = manifest && Number(manifest.manifest_version) || 0;
  const platforms = mode === 'all' ? ['*'] : platformList();
  let error = '';
  if (!present) {
    error = '未找到可用的壹伴扩展目录：' + dir + '（缺 ' + (missing.join(' / ') || '文件') + '）';
  } else if (mv && mv < 3) {
    // Chromium 138 起 MV2 扩展已经彻底不能加载，早点把话说清楚，别让用户等到浏览器起来才发现
    error = '壹伴 manifest_version=' + mv + '，当前 Chromium 只支持 MV3';
  }
  return {
    id: 'yiban',
    name: '壹伴',
    dir,
    present,
    enabled: present && !error && mode !== 'off',
    mode,
    version: manifest && manifest.version ? String(manifest.version) : '',
    manifestVersion: mv,
    platforms,
    // 侧载本质上就是这三个参数，原样透出去，运维排查时不用再翻代码
    error,
  };
}

/** 某个平台的账号窗口需要挂哪些扩展（返回已就绪的清单） */
function forPlatform(platform) {
  const list = [];
  const y = yiban();
  if (!y.enabled) return list;
  if (y.platforms.includes('*') || y.platforms.includes(String(platform || ''))) list.push(y);
  return list;
}

/** 扩展目录 → Chromium 启动参数（空清单返回 []，老行为完全不变） */
function launchArgs(list) {
  const dirs = (list || []).map((item) => item && item.dir).filter((dir) => dir && fs.existsSync(dir));
  if (!dirs.length) return [];
  const joined = dirs.join(',');
  return ['--disable-extensions-except=' + joined, '--load-extension=' + joined];
}

/**
 * 需要从 Playwright 默认参数里摘掉哪些。
 * '--enable-automation' 是原有行为；带扩展时必须再摘 '--disable-extensions'。
 */
function ignoreDefaultArgs(list, base) {
  const args = Array.isArray(base) ? base.slice() : ['--enable-automation'];
  if (launchArgs(list).length && !args.includes('--disable-extensions')) args.push('--disable-extensions');
  return args;
}

/** 扩展目录名（--load-extension 的 log 里就是它，UI 用来显示"已挂载 x 个扩展"） */
function dirName(item) {
  return item && item.dir ? path.basename(item.dir) : '';
}

/**
 * 启动后确认扩展真的挂上了。
 * MV3 扩展的 background 是 service worker，Playwright 会把它暴露成
 * context.serviceWorkers()，url 形如 chrome-extension://<id>/background-script.js。
 * 拿不到就返回空数组（不抛错：扩展挂不上不该让整个账号窗口打不开）。
 */
async function inspect(context, waitMs = 2500) {
  if (!context) return { ok: false, workers: [], ids: [], reason: 'no-context' };
  const collect = () => (context.serviceWorkers ? context.serviceWorkers() : [])
    .map((worker) => String(worker.url() || ''))
    .filter((url) => url.startsWith('chrome-extension://'));
  let urls = collect();
  if (!urls.length && waitMs > 0) {
    urls = await Promise.race([
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve([]), waitMs);
        const done = (worker) => {
          const url = String((worker && worker.url && worker.url()) || '');
          if (!url.startsWith('chrome-extension://')) return;
          clearTimeout(timer);
          context.off('serviceworker', done);
          resolve(collect().length ? collect() : [url]);
        };
        context.on('serviceworker', done);
      }),
      Promise.resolve([]),
    ]).catch(() => []);
  }
  const ids = [...new Set(urls.map((url) => url.replace('chrome-extension://', '').split('/')[0]))];
  return { ok: urls.length > 0, workers: urls, ids, reason: urls.length ? '' : 'no-service-worker' };
}

module.exports = {
  VENDOR_DIR,
  DEFAULT_YIBAN_DIR,
  yiban,
  forPlatform,
  launchArgs,
  ignoreDefaultArgs,
  platformList,
  readManifest,
  dirName,
  inspect,
};
