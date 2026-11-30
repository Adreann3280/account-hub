'use strict';

/**
 * lib/photoshop.js —— 本机 Photoshop 桥接（Node 侧核心）
 *
 * 结构：
 *   Node ──生成 JSX──▶ lib/ps-jsx.js
 *        ──spawn──────▶ scripts/ps/host.ps1（Windows PowerShell 5.1，COM 通道）
 *        ──读结果─────▶ <tmp>/result.json（JSX 用 UTF-8 写，避免中文走 stdout 乱码）
 *
 * 为什么是 PowerShell + JSX：
 *   - ExtendScript 只能在 PS 进程里跑，宿主必须调 DoJavaScript；
 *   - 只有 Windows PowerShell 5.1 还保留 Marshal.GetActiveObject（能挂到用户已经
 *     打开的那个 PS 上），pwsh 7 已经删掉该 API，所以这里固定用 powershell.exe。
 *
 * 后端：
 *   AH_PS=auto（默认） 真实 Photoshop
 *   AH_PS=mock         模拟后端 lib/ps-mock.js（本机 PS 过不了正版校验时用来演示）
 *   AH_PS=off          关闭桥接
 *   运行期还可以 POST /api/ps/mock {"enabled":true|false} 临时切换。
 *
 * 所有调用串行化：一个 PS 实例同时只能跑一段 JSX，并发调用会互相踩文档状态。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const psJsx = require('./ps-jsx');
const psMock = require('./ps-mock');

const ROOT = path.join(__dirname, '..');
// 数据目录口径跟 lib/store.js 一致：AH_DATA_DIR 优先（scripts/run-all.js 会把用例指到临时目录），
// 否则 <root>/data。少了这一层，任何跑测试的机器都会往真实 data/ps 里写缓存和导出文件。
const DATA_ROOT = process.env.AH_DATA_DIR ? path.resolve(process.env.AH_DATA_DIR) : path.join(ROOT, 'data');
const DATA_DIR = path.join(DATA_ROOT, 'ps');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const EXPORT_DIR = path.join(DATA_DIR, 'exports');
const TEMPLATE_DIR = path.join(DATA_DIR, 'templates');
const HOST_PS1 = path.join(ROOT, 'scripts', 'ps', 'host.ps1');

const POWERSHELL = process.env.AH_PS_POWERSHELL
  || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TIMEOUT_MS = Math.max(5000, Number(process.env.AH_PS_TIMEOUT_MS) || 60000);
// 状态探测只做 attach，永远不主动启动 Photoshop：启动会弹正版校验对话框并卡满整个超时。
const ATTACH_TIMEOUT_MS = Math.max(3000, Number(process.env.AH_PS_ATTACH_TIMEOUT_MS) || 15000);
const ENV_MODE = String(process.env.AH_PS || 'auto').trim().toLowerCase();
const MAX_LAYER_WIDTH = Math.max(200, Number(process.env.AH_PS_LAYER_WIDTH) || 1600);
const MAX_LAYER_COUNT = Math.max(4, Number(process.env.AH_PS_MAX_LAYERS) || 60);
const MAX_IMAGE_BYTES = Math.max(8, Number(process.env.AH_PS_MAX_IMAGE_MB) || 200) * 1024 * 1024;

const ALLOWED_IMAGE_EXT = new Set(['.psd', '.psb', '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.gif', '.bmp']);
const PLACEABLE_EXT = new Set(['.psd', '.psb', '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.gif', '.bmp']);

class PsError extends Error {
  constructor(message, code = 'PS_ERROR', detail = null) {
    super(message);
    this.name = 'PsError';
    this.code = code;
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ */
/* 目录 & 基础工具                                                      */
/* ------------------------------------------------------------------ */

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function ensureDirs() {
  [DATA_DIR, TMP_DIR, CACHE_DIR, EXPORT_DIR, TEMPLATE_DIR].forEach(ensureDir);
}

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

// 没给文档索引时必须保留「没给」这个语义（= PS 的活动文档），不能悄悄当成 0：
// 用户开了多份 PSD 时 0 号文档往往不是他正在看的那份。
function toIndex(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return null;
  }
}

function tail(value, limit = 800) {
  const text = String(value || '').trim();
  return text.length > limit ? text.slice(-limit) : text;
}

/* ------------------------------------------------------------------ */
/* 后端选择                                                             */
/* ------------------------------------------------------------------ */

let mockOverride = null; // null=跟随环境变量；true/false=运行期强制

function backend() {
  if (ENV_MODE === 'off') return 'off';
  if (mockOverride === true) return 'mock';
  if (mockOverride === false) return 'real';
  if (ENV_MODE === 'mock') return 'mock';
  return 'real';
}

function setMock(enabled) {
  if (enabled === null || enabled === undefined) mockOverride = null;
  else mockOverride = !!enabled;
  return { backend: backend(), env: ENV_MODE, override: mockOverride };
}

/** 把模拟模式的状态清干净（示例文档恢复成默认那一份）。真后端下是空操作。 */
async function resetMock() {
  if (backend() !== 'mock') return { ok: false, reason: 'not-mock' };
  const reset = require('./ps-mock').reset();
  return Object.assign({ ok: true }, reset || {});
}

function modeInfo() {
  return {
    backend: backend(),
    env: ENV_MODE,
    override: mockOverride,
    timeoutMs: TIMEOUT_MS,
    powershell: POWERSHELL,
    hostScript: HOST_PS1,
    dirs: { data: DATA_DIR, cache: CACHE_DIR, exports: EXPORT_DIR, templates: TEMPLATE_DIR }
  };
}

/* ------------------------------------------------------------------ */
/* 串行队列 + PowerShell 宿主                                           */
/* ------------------------------------------------------------------ */

let queueTail = Promise.resolve();

function enqueue(task) {
  const run = queueTail.then(task, task);
  queueTail = run.then(() => undefined, () => undefined);
  return run;
}

function parseEnvelope(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('PS-ENVELOPE ')) continue;
    try {
      return JSON.parse(line.slice('PS-ENVELOPE '.length));
    } catch (error) {
      return null;
    }
  }
  return null;
}

function spawnHost(jsxPath, resultPath, attachOnly, timeoutMs) {
  return new Promise((resolve, reject) => {
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', HOST_PS1,
      '-Script', jsxPath,
      '-Result', resultPath
    ];
    if (attachOnly) args.push('-AttachOnly');

    let child;
    try {
      child = spawn(POWERSHELL, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(new PsError(`无法启动 PowerShell 宿主：${error.message}`, 'PS_HOST_FAILED'));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch (error) { /* ignore */ }
      reject(new PsError(
        `Photoshop 超过 ${Math.round(timeoutMs / 1000)} 秒没有响应。常见原因是 Photoshop 弹出了模态对话框（保存/字体/正版提示），请回到 Photoshop 关掉弹窗后重试。`,
        'PS_TIMEOUT'
      ));
    }, Math.max(5000, timeoutMs));

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new PsError(`无法启动 PowerShell 宿主：${error.message}`, 'PS_HOST_FAILED'));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, envelope: parseEnvelope(stdout) });
    });
  });
}

function classifyJsxError(payload) {
  const message = String(payload && payload.error ? payload.error : '');
  if (/找不到图层/.test(message)) return 'PS_LAYER_NOT_FOUND';
  if (/匹配到\s*\d+\s*个图层/.test(message)) return 'PS_LAYER_AMBIGUOUS';
  if (/图层组|不是文字图层|文字图层已锁定/.test(message)) return 'PS_LAYER_READONLY';
  if (/文字内容已在 Photoshop 中变更/.test(message)) return 'PS_TEXT_CONFLICT';
  if (/找不到第\s*\d+\s*份文档|没有打开的文档|文档.*不存在|目标文档已切换/.test(message)) return 'PS_NO_DOCUMENT';
  if (/不存在/.test(message) && /\.(psd|psb|png|jpe?g|tiff?|gif|bmp)/i.test(message)) return 'PS_IMAGE_MISSING';
  return 'PS_JSX_ERROR';
}

function hostErrorMessage(shell) {
  const detail = (shell && shell.envelope) || {};
  const raw = detail.error || tail(shell && shell.stderr) || '';
  if (shell.exitCode === 5) return 'JSX 脚本文件没有写成功（磁盘权限？），请重试。';
  if (shell.exitCode === 2) {
    return '没有检测到正在运行的 Photoshop。请先手动打开 Adobe Photoshop，再点「连接 Photoshop」重试。';
  }
  if (shell.exitCode === 3) {
    if (/80080005|CO_E_SERVER_EXEC_FAILURE|Server execution failed|服务器运行失败/i.test(raw)) {
      return 'Photoshop 拒绝通过 COM 启动（CO_E_SERVER_EXEC_FAILURE）。本机 Photoshop 可能没能通过正版校验，桥接层不会绕过校验：请手动打开 Photoshop 后再连接；或切换到「模拟模式」用虚拟文档演示。';
    }
    return `Photoshop 启动失败：${raw || '未知原因'}`;
  }
  if (shell.exitCode === 4) {
    return `Photoshop 执行脚本失败：${raw || '未知原因'}`;
  }
  return `Photoshop 宿主异常退出（exit ${shell.exitCode}）${raw ? `：${raw}` : ''}`;
}

function runReal(op, params = {}, options = {}) {
  return enqueue(() => runHost(op, params, options));
}

async function runHost(op, params, options) {
  ensureDirs();
  const token = crypto.randomBytes(6).toString('hex');
  const dir = path.join(TMP_DIR, token);
  fs.mkdirSync(dir, { recursive: true });
  const jsxPath = path.join(dir, `${op}.jsx`);
  const resultPath = path.join(dir, 'result.json');
  fs.writeFileSync(jsxPath, psJsx.build(op, params, resultPath), 'utf8');

  const timeoutMs = Math.max(TIMEOUT_MS, Number(options.timeoutMs) || 0);
  const shell = await spawnHost(jsxPath, resultPath, !!options.attachOnly, timeoutMs);
  const payload = readJson(resultPath);

  if (!payload) {
    // 宿主层面就失败了：宿主没写出结果文件
    const error = new PsError(hostErrorMessage(shell), shell.exitCode === 2 || shell.exitCode === 3 ? 'PS_UNAVAILABLE' : 'PS_HOST_FAILED', {
      ...(shell.envelope || {}),
      exitCode: shell.exitCode,
      stderr: tail(shell.stderr),
      jsx: jsxPath
    });
    throw error;
  }

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) { /* 清理失败不影响结果 */ }

  if (payload.ok === false) {
    throw new PsError(payload.error || 'Photoshop 脚本执行失败', classifyJsxError(payload), payload);
  }
  return { result: payload.result, envelope: shell.envelope || {} };
}

function mockOp(op, params) {
  switch (op) {
    case 'status': return psMock.status();
    case 'open': return psMock.open(params);
    case 'inspect': return psMock.inspect(params);
    case 'replace': return psMock.replace(params);
    case 'move': return psMock.move(params);
    case 'transform': return psMock.transform(params);
    case 'layerImages': return psMock.layerImages(params);
    case 'export': return psMock.exportDocument(params);
    case 'save': return psMock.save(params);
    case 'sample': return psMock.sample(params);
    default: throw new PsError(`模拟模式不支持该操作：${op}`, 'PS_MOCK_UNSUPPORTED');
  }
}

async function runOp(op, params = {}, options = {}) {
  const mode = backend();
  if (mode === 'off') throw new PsError('Photoshop 桥接已关闭（AH_PS=off）', 'PS_DISABLED');
  if (mode === 'mock') return mockOp(op, params);
  const out = await runReal(op, params, options);
  return out.result;
}

/* ------------------------------------------------------------------ */
/* 图层图片缓存                                                         */
/* ------------------------------------------------------------------ */

const generation = new Map();

function docKeyOf(doc) {
  return [doc && doc.name, doc && doc.path, doc && doc.width, doc && doc.height].join('~');
}

function generationOf(key) {
  return generation.get(key) || 0;
}

function bumpGeneration(key) {
  generation.set(key, generationOf(key) + 1);
}

function cacheKey(doc, layer) {
  const docKey = docKeyOf(doc);
  const parts = [
    'merged-preview-v1',
    docKey,
    `g${generationOf(docKey)}`,
    layer.id,
    layer.type || '',
    layer.visible === false ? 0 : 1,
    layer.opacity === undefined ? 100 : layer.opacity,
    layer.blendMode || '',
    Array.isArray(layer.bounds) ? layer.bounds.join(',') : ''
  ];
  if (layer.type === 'text') parts.push(layer.text || '');
  return crypto.createHash('sha1').update(parts.join('#')).digest('hex').slice(0, 32);
}

function layerImageFile(key) {
  const clean = String(key || '').trim();
  if (!/^[a-f0-9]{32}$/.test(clean)) return '';
  const file = path.join(CACHE_DIR, `${clean}.png`);
  return fs.existsSync(file) ? file : '';
}

/** 把磁盘路径映射成可以直接给 <img> 用的 URL */
function fileUrl(absPath) {
  const target = path.resolve(String(absPath || ''));
  const uploads = path.join(DATA_ROOT, 'uploads');
  if (target.startsWith(uploads + path.sep)) return `/uploads/${encodeURIComponent(path.basename(target))}`;
  if (target.startsWith(EXPORT_DIR + path.sep)) return `/api/ps/export-file?name=${encodeURIComponent(path.basename(target))}`;
  if (target.startsWith(DATA_DIR + path.sep)) return `/api/ps/file?p=${encodeURIComponent(path.relative(DATA_DIR, target).split(path.sep).join('/'))}`;
  return '';
}

function exportFile(name) {
  const clean = path.basename(String(name || ''));
  if (!clean || clean !== String(name || '')) return '';
  const file = path.join(EXPORT_DIR, clean);
  return fs.existsSync(file) ? file : '';
}

function dataFile(rel) {
  const clean = String(rel || '').replace(/\\/g, '/');
  if (!clean || clean.includes('..')) return '';
  const file = path.join(DATA_DIR, clean);
  const resolved = path.resolve(file);
  if (!resolved.startsWith(path.resolve(DATA_DIR) + path.sep)) return '';
  return fs.existsSync(resolved) ? resolved : '';
}

/* ------------------------------------------------------------------ */
/* 形状映射                                                             */
/* ------------------------------------------------------------------ */

function boxFrom(value) {
  let left = 0;
  let top = 0;
  let right = 0;
  let bottom = 0;
  if (Array.isArray(value)) {
    [left, top, right, bottom] = value.map((item) => Math.round(Number(item) || 0));
  } else if (value && typeof value === 'object') {
    left = Math.round(Number(value.left) || 0);
    top = Math.round(Number(value.top) || 0);
    right = Math.round(Number(value.right) || 0);
    bottom = Math.round(Number(value.bottom) || 0);
  }
  return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function shapeDoc(raw) {
  if (!raw) return null;
  return {
    id: String(raw.id || ''),
    index: numOrNull(raw.index) === null ? null : Math.round(Number(raw.index)),
    name: String(raw.name || ''),
    title: String(raw.title || raw.name || ''),
    path: String(raw.path || ''),
    width: Math.round(Number(raw.width) || 0),
    height: Math.round(Number(raw.height) || 0),
    resolution: Math.round(Number(raw.resolution) || 0),
    mode: String(raw.mode || ''),
    profile: String(raw.profile || ''),
    active: !!raw.active
  };
}

function shapeLayer(raw, imageUrl, hasImageHint) {
  if (!raw) return null;
  const type = String(raw.type || 'other');
  return {
    id: String(raw.id),
    name: String(raw.name || ''),
    type,
    visible: raw.visible !== false,
    opacity: Math.round(clamp(Number(raw.opacity === undefined ? 100 : raw.opacity), 0, 100)),
    blendMode: String(raw.blendMode || ''),
    depth: Math.round(Number(raw.depth) || 0),
    parentId: raw.parentId ? String(raw.parentId) : null,
    index: Math.round(Number(raw.index) || 0),
    isBackground: !!raw.isBackground,
    ...(type === 'text' && { text: typeof raw.text === 'string' ? raw.text : null, textLocked: !!raw.textLocked }),
    // 背景层也能换图/拖动：JSX 会先复制一份再动副本，文档里的原始背景不会被破坏。
    // 只有图层组和文字层不能直接当图片替换（组没有像素，文字层要改的是内容不是图）。
    editable: type !== 'group' && type !== 'text',
    bounds: boxFrom(raw.bounds),
    // 换完图这一刻缓存还没重新导出（imageUrl 是空的），但图层肯定有像素了 ——
    // 不能因为 imageUrl 空着就告诉前端「这层没图」，否则预览会整层消失。
    hasImage: typeof hasImageHint === 'boolean' ? hasImageHint : Boolean(imageUrl),
    imageUrl: imageUrl || ''
  };
}

function normalizeFit(value) {
  const text = String(value || '').trim().toLowerCase();
  return ['cover', 'contain', 'fill', 'none'].includes(text) ? text : 'cover';
}

function normalizeAlign(value) {
  const text = String(value || '').trim().toLowerCase();
  return ['center', 'top', 'bottom', 'left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right']
    .includes(text) ? text : 'center';
}

function hintFor(error) {
  if (!error) return '';
  if (error.code === 'PS_UNAVAILABLE') {
    return '请先手动打开 Adobe Photoshop 再连接（本机 PS 2025/2026 会因正版校验直接退出，桥接层不会绕过校验）；也可以点「模拟模式」用虚拟文档演示整个流程。';
  }
  if (error.code === 'PS_TIMEOUT') {
    return 'Photoshop 可能被模态对话框卡住了：回到 Photoshop 关掉弹窗，再重试。';
  }
  if (error.code === 'PS_LAYER_AMBIGUOUS') {
    return '有同名图层，请改用图层 id（在图层列表里点一下即可看到）。';
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* 图片路径校验                                                         */
/* ------------------------------------------------------------------ */

function resolveAssetPath(input, { openingDocument = false } = {}) {
  const raw = String(input || '').trim();
  if (!raw) throw new PsError('缺少图片路径', 'PS_IMAGE_MISSING');
  const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(ROOT, raw);
  // 先看后缀再看文件在不在：用户拖进来一个 .exe / .ps 时，说「格式不支持」比说「文件不存在」有用
  const ext = path.extname(abs).toLowerCase();
  if (!ALLOWED_IMAGE_EXT.has(ext)) {
    throw new PsError(`不支持的图片格式：${ext || '(无扩展名)'}，可用 psd/jpg/png/tif/gif/bmp`, 'PS_IMAGE_UNSUPPORTED');
  }
  if (!PLACEABLE_EXT.has(ext)) {
    throw new PsError(`Photoshop 无法置入该格式：${ext}`, 'PS_IMAGE_UNSUPPORTED');
  }
  let stat = null;
  try {
    stat = fs.statSync(abs);
  } catch (error) {
    throw new PsError(`图片不存在：${abs}`, 'PS_IMAGE_MISSING');
  }
  if (!stat.isFile()) throw new PsError(`不是文件：${abs}`, 'PS_IMAGE_MISSING');
  if (stat.size > MAX_IMAGE_BYTES && !(openingDocument && (ext === '.psd' || ext === '.psb'))) {
    throw new PsError(`图片太大：${(stat.size / 1048576).toFixed(1)}MB（上限 ${Math.round(MAX_IMAGE_BYTES / 1048576)}MB）`, 'PS_IMAGE_UNSUPPORTED');
  }
  if (stat.size === 0) throw new PsError(`图片是空文件：${abs}`, 'PS_IMAGE_UNSUPPORTED');
  return abs;
}

/* ------------------------------------------------------------------ */
/* 对外能力                                                             */
/* ------------------------------------------------------------------ */

async function status() {
  const mode = backend();
  if (mode === 'off') {
    return {
      backend: 'off', available: false, running: false, attached: false,
      version: '', name: '', documents: [], activeDocument: null,
      error: null, note: 'Photoshop 桥接已关闭（AH_PS=off）', hint: ''
    };
  }
  if (mode === 'mock') {
    const raw = await psMock.status();
    return {
      backend: 'mock', available: true, running: false, attached: false,
      version: raw.version, name: raw.name,
      documents: (raw.documents || []).map(shapeDoc),
      activeDocument: raw.activeDocument || null,
      error: null,
      note: '模拟模式：不连接真实 Photoshop，所有操作都在虚拟文档上生效',
      hint: ''
    };
  }
  try {
    const out = await runReal('status', {}, { attachOnly: true, timeoutMs: ATTACH_TIMEOUT_MS });
    const raw = out.result || {};
    return {
      backend: 'photoshop', available: true, running: true, attached: out.envelope.attached !== false,
      version: String(raw.version || ''), name: String(raw.name || ''),
      documents: (raw.documents || []).map(shapeDoc),
      activeDocument: raw.activeDocument || null,
      error: null, note: '', hint: '', canLaunch: true
    };
  } catch (error) {
    const stage = (error.detail && error.detail.stage) || '';
    const notRunning = stage === 'attach';
    return {
      backend: 'photoshop', available: false, running: false, attached: false,
      version: '', name: '', documents: [], activeDocument: null,
      error: { code: error.code || 'PS_ERROR', message: error.message },
      note: notRunning ? 'Photoshop 当前没有运行（状态探测只做连接，不会自动启动它）' : '',
      hint: notRunning
        ? '没有检测到正在运行的 Photoshop。请先在系统里打开 Photoshop，再点“连接 Photoshop”；如果本机 PS 因 Adobe 正版校验无法启动，可以直接切到模拟模式把整套替换/拖动流程跑通。'
        : hintFor(error),
      canLaunch: true
    };
  }
}

async function connect(options = {}) {
  const mode = backend();
  if (mode === 'off') throw new PsError('Photoshop 桥接已关闭（AH_PS=off）', 'PS_DISABLED');
  if (mode === 'mock') {
    const raw = await psMock.status();
    return {
      ok: true, backend: 'mock', running: false, attached: false,
      version: raw.version, documents: (raw.documents || []).map(shapeDoc),
      message: '当前是模拟模式，不需要连接真实 Photoshop'
    };
  }
  try {
    const out = await runReal('status', {}, { attachOnly: options.launch === false });
    const raw = out.result || {};
    return {
      ok: true, backend: 'photoshop', running: true,
      attached: out.envelope.attached !== false,
      version: String(raw.version || ''),
      documents: (raw.documents || []).map(shapeDoc),
      message: out.envelope.attached ? '已连接到正在运行的 Photoshop' : 'Photoshop 已启动并连接'
    };
  } catch (error) {
    if (error.code === 'PS_UNAVAILABLE') {
      return {
        ok: false, backend: 'photoshop', running: false, attached: false,
        stage: (error.detail && error.detail.stage) || '',
        message: error.message, hint: hintFor(error)
      };
    }
    throw error;
  }
}

async function openDocument(params = {}) {
  const file = resolveAssetPath(params.path, { openingDocument: true });
  const raw = await runOp('open', { path: file }, { timeoutMs: 120000 });
  return {
    ok: true,
    backend: backend(),
    path: file,
    document: shapeDoc(raw && raw.document),
    layerCount: raw && Number.isFinite(Number(raw.layers)) ? Number(raw.layers) : null
  };
}

async function inspectDocument(params = {}) {
  const started = Date.now();
  const mode = backend();
  const raw = await runOp('inspect', { document: toIndex(params.document) });
  const doc = shapeDoc(raw && raw.document);
  if (!doc) throw new PsError('Photoshop 没有返回文档信息', 'PS_NO_DOCUMENT');
  const rawLayers = Array.isArray(raw && raw.layers) ? raw.layers : [];
  const meta = { backend: mode, exported: 0, cached: 0, pending: 0, failed: [], elapsedMs: 0, layerWidth: MAX_LAYER_WIDTH };

  let layers;
  if (mode === 'mock') {
    layers = rawLayers.map((layer) => shapeLayer(layer, layer.imagePath ? fileUrl(layer.imagePath) : ''));
  } else {
    const leafs = rawLayers.filter((layer) => layer.type !== 'group' && layer.type !== 'adjustment'
      && (layer.type !== 'text' || layer.text !== ''));
    const capped = leafs.slice(0, MAX_LAYER_COUNT);
    const missing = [];
    for (const layer of capped) {
      const key = cacheKey(doc, layer);
      layer.__key = fs.existsSync(path.join(CACHE_DIR, `${key}.png`)) ? key : '';
      if (layer.__key) meta.cached++;
      else {
        missing.push({
          id: layer.id,
          path: path.join(CACHE_DIR, `${key}.png`),
          maxWidth: Math.min(doc.width || MAX_LAYER_WIDTH, MAX_LAYER_WIDTH)
        });
      }
    }
    if (params.images === false || params.images === 'false') {
      meta.pending = missing.length;
    } else if (missing.length) {
      const list = await runOp('layerImages', { document: doc.index || 0, documentName: doc.name, layers: missing }, {
        timeoutMs: Math.max(60000, 15000 + missing.length * 6000)
      });
      for (const item of (list && list.images) || []) meta.exported++;
      for (const item of (list && list.failed) || []) meta.failed.push(item);
      for (const layer of capped) {
        if (layer.__key) continue;
        const key = cacheKey(doc, layer);
        layer.__key = fs.existsSync(path.join(CACHE_DIR, `${key}.png`)) ? key : '';
      }
    }
    if (leafs.length > capped.length) {
      meta.truncated = leafs.length - capped.length;
    }
    layers = rawLayers.map((layer) => shapeLayer(layer, layer.__key ? `/api/ps/layer-image?k=${layer.__key}` : ''));
  }
  meta.elapsedMs = Date.now() - started;
  return { ok: true, backend: mode, document: doc, layers, meta };
}

async function replaceText(params = {}) {
  const layer = String(params.layer ?? '').trim();
  if (!layer) throw new PsError('缺少图层 id（layer）', 'PS_LAYER_REQUIRED');
  if (typeof params.text !== 'string' || params.text.includes('\0')
    || (params.expectedText != null && typeof params.expectedText !== 'string')) {
    throw new PsError('请提供有效的文字内容', 'PS_BAD_REQUEST');
  }
  const raw = await runOp('replaceText', {
    document: toIndex(params.document),
    documentId: String(params.documentId ?? ''),
    layer,
    text: params.text.replace(/\r\n?/g, '\n'),
    expectedText: params.expectedText?.replace(/\r\n?/g, '\n') ?? null
  });
  return { ok: true, backend: backend(), layer: raw.id, text: raw.text, document: shapeDoc(raw.document) };
}

async function replaceLayer(params = {}) {
  const imagePath = resolveAssetPath(params.imagePath || params.path);
  const layerKey = String(params.layer || params.layerName || params.layerId || '').trim();
  if (!layerKey) throw new PsError('缺少图层名或图层 id（layer）', 'PS_LAYER_REQUIRED');
  const raw = await runOp('replace', {
    document: toIndex(params.document),
    layer: layerKey,
    imagePath,
    fit: normalizeFit(params.fit),
    align: normalizeAlign(params.align),
    name: params.name ? String(params.name) : null,
    opacity: numOrNull(params.opacity),
    blend: params.blend ? String(params.blend) : ''
  }, { timeoutMs: 180000 });
  if (raw && raw.document) bumpGeneration(docKeyOf(raw.document));
  // 模拟模式的图层直接引用磁盘上的新图（mock 已把图复制到 data/ps/mock/media/，能给出地址）；
  // 真实 PS 的图层图要先隔离导出（下一次 inspect 才会做），这里只保证 hasImage 是 true。
  const replacedUrl = backend() === 'mock'
    ? fileUrl((raw && raw.layer && raw.layer.imagePath) || imagePath)
    : '';
  return {
    ok: true,
    backend: backend(),
    method: String((raw && raw.method) || ''),
    layer: raw && raw.layer ? shapeLayer({ ...raw.layer, type: raw.layer.kind || 'smartObject' }, replacedUrl, true) : null,
    replacedFrom: boxFrom(raw && raw.replacedFrom),
    document: shapeDoc(raw && raw.document),
    image: { path: imagePath, url: fileUrl(imagePath) },
    stale: true
  };
}

async function moveLayer(params = {}) {
  const layerKey = String(params.layer || params.layerName || params.layerId || '').trim();
  if (!layerKey) throw new PsError('缺少图层名或图层 id（layer）', 'PS_LAYER_REQUIRED');
  const x = numOrNull(params.x);
  const y = numOrNull(params.y);
  const dx = numOrNull(params.dx);
  const dy = numOrNull(params.dy);
  if (x === null && y === null && dx === null && dy === null) {
    throw new PsError('move 需要 x/y 或 dx/dy', 'PS_BAD_REQUEST');
  }
  const raw = await runOp('move', {
    document: toIndex(params.document), layer: layerKey, x, y, dx, dy
  }, { timeoutMs: 60000 });
  return {
    ok: true,
    backend: backend(),
    layer: raw && raw.layer ? shapeLayer({ ...raw.layer, type: raw.layer.kind || 'normal' }) : null,
    document: shapeDoc(raw && raw.document),
    stale: true
  };
}

async function transformLayer(params = {}) {
  const layerKey = String(params.layer || params.layerName || params.layerId || '').trim();
  if (!layerKey) throw new PsError('缺少图层名或图层 id（layer）', 'PS_LAYER_REQUIRED');
  const raw = await runOp('transform', {
    document: toIndex(params.document),
    layer: layerKey,
    scale: numOrNull(params.scale),
    rotation: numOrNull(params.rotation),
    width: numOrNull(params.width),
    height: numOrNull(params.height),
    x: numOrNull(params.x),
    y: numOrNull(params.y),
    opacity: numOrNull(params.opacity),
    visible: params.visible === null || params.visible === undefined ? null : !!params.visible
  }, { timeoutMs: 120000 });
  return {
    ok: true,
    backend: backend(),
    layer: raw && raw.layer ? shapeLayer({ ...raw.layer, type: raw.layer.kind || 'normal' }) : null,
    document: shapeDoc(raw && raw.document),
    notes: Array.isArray(raw && raw.notes) ? raw.notes : [],
    stale: true
  };
}

async function exportDocument(params = {}) {
  ensureDirs();
  const format = ['jpeg', 'jpg'].includes(String(params.format || '').toLowerCase()) ? 'jpeg' : 'png';
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  let target = params.path ? path.resolve(ROOT, String(params.path)) : '';
  if (!target) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    target = path.join(EXPORT_DIR, `ps-${stamp}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
  }
  if (!/\.(png|jpe?g)$/i.test(target)) target = `${target}.${ext}`;
  ensureDir(path.dirname(target));
  const dataUrl = typeof params.dataUrl === 'string' && params.dataUrl.startsWith('data:image/') ? params.dataUrl : '';
  const raw = await runOp('export', {
    document: toIndex(params.document),
    path: target,
    format,
    width: numOrNull(params.width),
    quality: numOrNull(params.quality),
    dataUrl
  }, { timeoutMs: 180000 });
  if (!fs.existsSync(target)) throw new PsError(`导出失败，没有生成文件：${target}`, 'PS_EXPORT_FAILED');
  const stat = fs.statSync(target);
  if (!stat.size) throw new PsError(`导出失败，文件是空的：${target}`, 'PS_EXPORT_FAILED');
  return {
    ok: true,
    backend: backend(),
    method: String((raw && raw.method) || 'photoshop'),
    path: target,
    name: path.basename(target),
    format,
    width: raw && Number.isFinite(Number(raw.width)) ? Number(raw.width) : 0,
    height: raw && Number.isFinite(Number(raw.height)) ? Number(raw.height) : 0,
    size: stat.size,
    url: fileUrl(target)
  };
}

async function saveDocument(params = {}) {
  const target = params.path ? path.resolve(ROOT, String(params.path)) : '';
  if (target && !/\.(psd|psb|tif|tiff|png|jpe?g)$/i.test(target)) {
    throw new PsError(`不支持的保存格式：${path.extname(target)}`, 'PS_IMAGE_UNSUPPORTED');
  }
  const raw = await runOp('save', { document: toIndex(params.document), path: target }, { timeoutMs: 120000 });
  return { ok: true, backend: backend(), document: shapeDoc(raw && raw.document), path: target };
}

function templates() {
  ensureDirs();
  let entries = [];
  try {
    entries = fs.readdirSync(TEMPLATE_DIR);
  } catch (error) {
    entries = [];
  }
  const items = entries
    .filter((name) => /\.(psd|psb)$/i.test(name))
    .map((name) => {
      const file = path.join(TEMPLATE_DIR, name);
      let size = 0;
      let mtime = null;
      try {
        const stat = fs.statSync(file);
        size = stat.size;
        mtime = stat.mtime.toISOString();
      } catch (error) { /* ignore */ }
      return { id: name, name: name.replace(/\.(psd|psb)$/i, ''), path: file, size, mtime, builtin: false };
    });
  // 内置示例模板：真实 PS 和模拟后端都支持（现场生成一份三层文档）
  items.push({
    id: 'builtin-demo',
    name: 'AccountHub 示例模板',
    path: '',
    size: 0,
    mtime: null,
    builtin: true,
    width: 1200,
    height: 800,
    note: '由 AccountHub 现场生成（背景 + 主图 + 角标三层）'
  });
  return { ok: true, backend: backend(), dir: TEMPLATE_DIR, items };
}

async function createSample(params = {}) {
  const width = Math.round(numOrNull(params.width) || 1200);
  const height = Math.round(numOrNull(params.height) || 800);
  const imagePath = params.imagePath ? resolveAssetPath(params.imagePath) : '';
  const raw = await runOp('sample', {
    width,
    height,
    title: params.title ? String(params.title) : '',
    path: params.path ? path.resolve(ROOT, String(params.path)) : '',
    background: params.background || '',
    imagePath
  }, { timeoutMs: 180000 });
  return {
    ok: true,
    backend: backend(),
    document: shapeDoc(raw && raw.document),
    layers: raw && Number.isFinite(Number(raw.layers)) ? Number(raw.layers) : null,
    path: params.path ? path.resolve(ROOT, String(params.path)) : ''
  };
}

module.exports = {
  PsError,
  backend,
  setMock,
  resetMock,
  modeInfo,
  status,
  connect,
  openDocument,
  inspectDocument,
  replaceLayer,
  replaceText,
  moveLayer,
  transformLayer,
  exportDocument,
  saveDocument,
  templates,
  createSample,
  resolveAssetPath,
  layerImageFile,
  exportFile,
  dataFile,
  fileUrl,
  ensureDirs,
  MAX_IMAGE_BYTES,
  dirs: { DATA_DIR, TMP_DIR, CACHE_DIR, EXPORT_DIR, TEMPLATE_DIR, HOST_PS1 }
};
