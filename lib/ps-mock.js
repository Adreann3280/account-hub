'use strict';

/**
 * lib/ps-mock.js —— Photoshop 桥接的「模拟后端」
 *
 * 为什么要它：本机的 Adobe Photoshop 2025 / 2026 都过不了正版校验，打开即弹
 * 「您下载并安装的软件不包含正版 Adobe 软件」然后退出，COM 也拿不到实例
 * （CO_E_SERVER_EXEC_FAILURE）。桥接层不允许做任何绕过正版校验的事情，所以
 * 给编辑器准备了一个行为对齐的模拟后端：
 *
 *   - 虚拟文档 + 真实图片图层（图片直接引用 data/uploads 里的文件）
 *   - 替换图层图片 / 拖动 / 缩放 / 导出 全部真的生效，只是不落真 PSD
 *   - 返回结构与真实 PS 的 JSX 结果完全一致，方便上层共用同一套映射
 *
 * 开关：AH_PS=mock，或运行期 POST /api/ps/mock {"enabled":true}。
 * 状态存在 data/ps/mock/state.json，重启服务不丢。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
// 与 lib/photoshop.js 同一套口径（AH_DATA_DIR 优先），保证测试用例不会写进真实 data/
const DATA_ROOT = process.env.AH_DATA_DIR ? path.resolve(process.env.AH_DATA_DIR) : path.join(ROOT, 'data');
const DATA_DIR = path.join(DATA_ROOT, 'ps');
const MOCK_DIR = path.join(DATA_DIR, 'mock');
const STATE_FILE = path.join(MOCK_DIR, 'state.json');
const UPLOADS = path.join(DATA_ROOT, 'uploads');
const COMPOSE_PS1 = path.join(ROOT, 'scripts', 'ps', 'compose.ps1');
const POWERSHELL = process.env.AH_PS_POWERSHELL
  || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

class MockError extends Error {
  constructor(message, code = 'PS_MOCK_ERROR') {
    super(message);
    this.name = 'MockError';
    this.code = code;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// 示例文档用的图片：先找账号素材（data/uploads，每人都不一样），再退到随仓库附带的 data/samples。
// 测试把 AH_DATA_DIR 指到临时目录时 uploads 是空的，没有这条退路示例文档就一张图都没有。
const SAMPLE_DIRS = [UPLOADS, path.join(DATA_ROOT, 'samples'), path.join(ROOT, 'data', 'samples')];
const MEDIA_DIR = path.join(MOCK_DIR, 'media');

// used 里放已经分出去的源文件：兜底挑「任意一张图」时要跳过它们，
// 否则三层会全部指向同一张图（演示里看着像只有一个图层）。
function pickImage(names, used = new Set()) {
  for (const dir of SAMPLE_DIRS) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (!used.has(file) && fs.existsSync(file)) return file;
    }
  }
  for (const dir of SAMPLE_DIRS) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (error) {
      entries = [];
    }
    const hit = entries.find((name) => /\.(png|jpe?g|webp)$/i.test(name) && !used.has(path.join(dir, name)));
    if (hit) return path.join(dir, hit);
  }
  return '';
}

// 把示例图片复制进 mock 目录再引用：data/uploads、data/samples 都不在 /api/ps/file 的映射范围内，
// 直接用原路径前端拿不到 imageUrl（<img> 空着，画布上只剩一个框）。
function localCopy(file) {
  if (!file) return '';
  try {
    ensureDir(MEDIA_DIR);
    const target = path.join(MEDIA_DIR, path.basename(file));
    const same = fs.existsSync(target) && fs.statSync(target).size === fs.statSync(file).size;
    if (!same) fs.copyFileSync(file, target);
    return target;
  } catch (error) {
    return file;
  }
}

function demoDocument() {
  const used = new Set();
  const take = (names) => {
    const file = pickImage(names, used);
    if (file) used.add(file);
    return localCopy(file);
  };
  const wide = take(['cover-16x9.png', '1793870830721-93388f12.png']);
  const photo = take(['1793782266481-db384a12.jpg', '1794144600742-656eafba.jpg']);
  const badge = take(['cover-3x4.png', '1794140735709-d79e1c59.jpg']);
  const width = 1200;
  const height = 800;
  return {
    name: 'AccountHub 示例模板.psd',
    path: '',
    width,
    height,
    resolution: 72,
    mode: 'RGB',
    profile: 'sRGB IEC61966-2.1',
    layers: [
      {
        id: '101', name: '背景', type: 'normal', visible: true, opacity: 100, blendMode: 'NORMAL',
        depth: 0, parentId: null, index: 0, isBackground: true, fit: 'cover', imagePath: wide,
        bounds: [0, 0, width, height]
      },
      {
        id: '102', name: '主图', type: 'smartObject', visible: true, opacity: 100, blendMode: 'NORMAL',
        depth: 0, parentId: null, index: 1, isBackground: false, fit: 'cover', imagePath: photo,
        bounds: [120, 100, 720, 560]
      },
      {
        id: '103', name: '角标', type: 'smartObject', visible: true, opacity: 100, blendMode: 'NORMAL',
        depth: 0, parentId: null, index: 2, isBackground: false, fit: 'contain', imagePath: badge,
        bounds: [940, 40, 1160, 260]
      }
    ]
  };
}

function defaultState() {
  return { active: 0, sequence: 200, documents: [demoDocument()] };
}

function clampDoc(state) {
  if (!Array.isArray(state.documents) || !state.documents.length) {
    state.documents = [demoDocument()];
  }
  // 老的 state.json 里可能已经堆了十几份文档（每点一次「示例模板」就多一份），
  // 读的时候顺手裁到上限，不用让用户自己删文件。
  if (state.documents.length > MAX_DOCUMENTS) {
    state.documents = state.documents.slice(-MAX_DOCUMENTS);
    state.active = state.documents.length - 1;
  }
  if (!Number.isFinite(state.active)) state.active = 0;
  state.active = Math.min(Math.max(0, state.active), state.documents.length - 1);
  return state;
}

function readState() {
  ensureDir(MOCK_DIR);
  if (!fs.existsSync(STATE_FILE)) return defaultState();
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!parsed || !Array.isArray(parsed.documents)) return defaultState();
    return clampDoc(parsed);
  } catch (error) {
    return defaultState();
  }
}

function writeState(state) {
  ensureDir(MOCK_DIR);
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clampDoc(state), null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

// 模拟文档只活在 state.json 里，反复点「示例模板」/「打开」会一直堆。留最近 8 份足够演示，
// 更早的丢掉（真实 PS 里由用户自己关文档，不受这里影响）。
const MAX_DOCUMENTS = 8;
function pushDocument(state, doc) {
  state.documents.push(doc);
  while (state.documents.length > MAX_DOCUMENTS) state.documents.shift();
  state.active = state.documents.length - 1;
  return state.active;
}

function pickDoc(state, index) {
  // null / undefined / '' 都表示「没指定」→ 跟真实 Photoshop 一致，落在活动文档上
  if (index === null || index === undefined || index === '') return state.documents[state.active] || state.documents[0];
  const want = Number(index);
  // 明确给了索引却找不到时不许退回活动文档：用户可能刚关掉一份 PSD，
  // 这时悄悄改掉的是另一份文档。真实后端（ps-jsx 的 __findDoc）也是这么做的。
  if (!Number.isFinite(want) || want < 0 || want >= state.documents.length) {
    throw new MockError(`找不到第 ${index} 份文档（模拟模式当前打开 ${state.documents.length} 份）`, 'PS_NO_DOCUMENT');
  }
  return state.documents[want];
}

function docInfo(doc, index, activeIndex) {
  return {
    name: doc.name,
    title: doc.name,
    path: doc.path || '',
    width: doc.width,
    height: doc.height,
    resolution: doc.resolution,
    mode: doc.mode,
    profile: doc.profile,
    index: typeof index === 'number' ? index : 0,
    active: (typeof index === 'number' ? index : 0) === activeIndex
  };
}

function allLayers(doc) {
  return (doc.layers || []).slice();
}

function resolveLayer(doc, key) {
  const target = key === null || key === undefined ? '' : String(key);
  const layers = allLayers(doc);
  const byId = layers.find((layer) => layer.id === target);
  if (byId) return { layer: byId, ambiguous: 0, matchedBy: 'id' };
  const byName = layers.filter((layer) => layer.name === target);
  if (byName.length === 1) return { layer: byName[0], ambiguous: 0, matchedBy: 'name' };
  if (byName.length > 1) return { layer: null, ambiguous: byName.length, matchedBy: 'name' };
  return { layer: null, ambiguous: 0, matchedBy: 'none' };
}

function boundsOf(layer) {
  return Array.isArray(layer.bounds) ? layer.bounds.slice() : [0, 0, 0, 0];
}

function roundBox(box) {
  return box.map((value) => Math.round(Number(value) || 0));
}

function status() {
  const state = readState();
  const documents = state.documents.map((doc, index) => docInfo(doc, index, state.active));
  return {
    running: true,
    version: 'mock-1.0',
    name: 'AccountHub Photoshop Mock',
    documents,
    activeDocument: documents.length ? documents[state.active].name : null,
    hasDocument: documents.length > 0
  };
}

function open(params) {
  const target = String(params.path || '');
  if (!target) throw new MockError('缺少 path');
  if (/\.(psd|psb)$/i.test(target)) {
    throw new MockError('模拟模式不能打开 PSD（没有真实的 Photoshop）。请用「示例模板」演示，或把 AH_PS 设回 auto 并先手动打开 Photoshop。');
  }
  if (!fs.existsSync(target)) throw new MockError(`文件不存在：${target}`);
  const state = readState();
  const name = path.basename(target);
  const doc = {
    name,
    path: target,
    width: 1080,
    height: 1080,
    resolution: 72,
    mode: 'RGB',
    profile: 'sRGB IEC61966-2.1',
    layers: [{
      id: String(++state.sequence), name: path.basename(target, path.extname(target)) || '图片',
      type: 'normal', visible: true, opacity: 100, blendMode: 'NORMAL',
      depth: 0, parentId: null, index: 0, isBackground: true, fit: 'contain',
      imagePath: target, bounds: [0, 0, 1080, 1080]
    }]
  };
  pushDocument(state, doc);
  writeState(state);
  return { document: docInfo(doc, state.active, state.active), layers: doc.layers.length };
}

function inspect(params) {
  const state = readState();
  const doc = pickDoc(state, params.document);
  const layers = allLayers(doc).map((layer, index) => ({
    id: layer.id,
    name: layer.name,
    type: layer.type,
    visible: layer.visible !== false,
    opacity: Number.isFinite(layer.opacity) ? layer.opacity : 100,
    blendMode: layer.blendMode || 'NORMAL',
    depth: layer.depth || 0,
    parentId: layer.parentId || null,
    index: Number.isFinite(layer.index) ? layer.index : index,
    editable: layer.type !== 'group' && layer.type !== 'text',
    bounds: boundsOf(layer),
    isBackground: !!layer.isBackground,
    imagePath: layer.imagePath || '',
    text: layer.text || ''
  }));
  return { document: docInfo(doc, state.documents.indexOf(doc), state.active), layers };
}

function replace(params) {
  const state = readState();
  const doc = pickDoc(state, params.document);
  const hit = resolveLayer(doc, params.layer);
  if (hit.ambiguous > 1) throw new MockError(`图层名「${params.layer}」匹配到 ${hit.ambiguous} 个图层，请改用图层 id`, 'PS_LAYER_AMBIGUOUS');
  if (!hit.layer) throw new MockError(`找不到图层：${params.layer}`, 'PS_LAYER_NOT_FOUND');
  const layer = hit.layer;
  if (layer.type === 'group') throw new MockError(`「${params.layer}」是图层组，不能替换图片`, 'PS_LAYER_NOT_FOUND');
  const file = String(params.imagePath || '');
  if (!file || !fs.existsSync(file)) throw new MockError(`替换图片不存在：${file}`, 'PS_IMAGE_MISSING');
  const before = boundsOf(layer);
  // 复制一份到 data/ps/mock/media/ 再引用：data/samples 不在 /api/ps/file 的可读范围里，
  // 直接记原路径的话，换完之后图层就变成"有图但没有地址"，预览会整层消失。
  layer.imagePath = localCopy(file);
  layer.fit = params.fit || 'cover';
  layer.type = 'smartObject';
  writeState(state);
  return {
    layer: { id: layer.id, name: layer.name, bounds: before, kind: layer.type, imagePath: layer.imagePath },
    method: 'mock',
    document: docInfo(doc, state.documents.indexOf(doc), state.active),
    replacedFrom: before
  };
}

function move(params) {
  const state = readState();
  const doc = pickDoc(state, params.document);
  const hit = resolveLayer(doc, params.layer);
  if (hit.ambiguous > 1) throw new MockError(`图层名「${params.layer}」匹配到多个图层，请改用 id`, 'PS_LAYER_AMBIGUOUS');
  if (!hit.layer) throw new MockError(`找不到图层：${params.layer}`, 'PS_LAYER_NOT_FOUND');
  const layer = hit.layer;
  if (layer.type === 'group') throw new MockError('图层组不支持拖动定位，请选中组里的图层', 'PS_LAYER_READONLY');
  const box = boundsOf(layer);
  const hasX = params.x !== null && params.x !== undefined && Number.isFinite(Number(params.x));
  const hasY = params.y !== null && params.y !== undefined && Number.isFinite(Number(params.y));
  const dx = hasX ? Math.round(Number(params.x) - box[0]) : Math.round(Number(params.dx) || 0);
  const dy = hasY ? Math.round(Number(params.y) - box[1]) : Math.round(Number(params.dy) || 0);
  layer.bounds = roundBox([box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy]);
  writeState(state);
  return {
    layer: { id: layer.id, name: layer.name, bounds: layer.bounds.slice() },
    document: docInfo(doc, state.documents.indexOf(doc), state.active)
  };
}

function transform(params) {
  const state = readState();
  const doc = pickDoc(state, params.document);
  const hit = resolveLayer(doc, params.layer);
  if (hit.ambiguous > 1) throw new MockError(`图层名「${params.layer}」匹配到多个图层，请改用 id`, 'PS_LAYER_AMBIGUOUS');
  if (!hit.layer) throw new MockError(`找不到图层：${params.layer}`, 'PS_LAYER_NOT_FOUND');
  const layer = hit.layer;
  if (layer.type === 'group') throw new MockError('图层组不支持缩放', 'PS_LAYER_READONLY');
  const box = boundsOf(layer);
  const width = Math.max(1, box[2] - box[0]);
  const height = Math.max(1, box[3] - box[1]);
  const centerX = (box[0] + box[2]) / 2;
  const centerY = (box[1] + box[3]) / 2;
  let nextWidth = width;
  let nextHeight = height;
  if (params.width !== null && params.width !== undefined && Number(params.width) > 0) {
    nextWidth = Number(params.width);
    nextHeight = width > 0 ? (height / width) * nextWidth : nextHeight;
  } else if (params.height !== null && params.height !== undefined && Number(params.height) > 0) {
    nextHeight = Number(params.height);
    nextWidth = height > 0 ? (width / height) * nextHeight : nextWidth;
  } else if (params.scale !== null && params.scale !== undefined && Number(params.scale) > 0) {
    nextWidth = (width * Number(params.scale)) / 100;
    nextHeight = (height * Number(params.scale)) / 100;
  }
  const notes = [];
  let left = Math.round(centerX - nextWidth / 2);
  let top = Math.round(centerY - nextHeight / 2);
  if (params.x !== null && params.x !== undefined && Number.isFinite(Number(params.x))) left = Math.round(Number(params.x));
  if (params.y !== null && params.y !== undefined && Number.isFinite(Number(params.y))) top = Math.round(Number(params.y));
  layer.bounds = roundBox([left, top, left + nextWidth, top + nextHeight]);
  if (params.opacity !== null && params.opacity !== undefined && Number.isFinite(Number(params.opacity))) {
    layer.opacity = Math.max(0, Math.min(100, Math.round(Number(params.opacity))));
  }
  if (params.visible !== null && params.visible !== undefined) layer.visible = !!params.visible;
  if (params.rotation !== null && params.rotation !== undefined && Number(params.rotation) !== 0) {
    notes.push('模拟模式不支持旋转，已忽略');
  }
  writeState(state);
  return {
    layer: { id: layer.id, name: layer.name, bounds: layer.bounds.slice(), opacity: layer.opacity },
    document: docInfo(doc, state.documents.indexOf(doc), state.active),
    notes
  };
}

/** 把图层图片「导出」到指定路径：mock 直接复制源图 */
function layerImages(params) {
  const state = readState();
  const doc = pickDoc(state, params.document);
  const items = Array.isArray(params.layers) ? params.layers : [];
  const images = [];
  const failed = [];
  for (const item of items) {
    const hit = resolveLayer(doc, item.id);
    if (!hit.layer) {
      failed.push({ id: String(item.id), error: '图层不存在' });
      continue;
    }
    const layer = hit.layer;
    if (!layer.imagePath || !fs.existsSync(layer.imagePath)) {
      failed.push({ id: String(item.id), error: '图层没有图片内容' });
      continue;
    }
    try {
      ensureDir(path.dirname(item.path));
      fs.copyFileSync(layer.imagePath, item.path);
      images.push({
        id: String(item.id),
        name: layer.name,
        path: item.path,
        bounds: boundsOf(layer)
      });
    } catch (error) {
      failed.push({ id: String(item.id), error: String(error.message || error) });
    }
  }
  return { images, failed };
}

function decodeDataUrl(dataUrl) {
  const match = /^data:image\/(png|jpeg|jpg);base64,([\s\S]+)$/i.exec(String(dataUrl || ''));
  if (!match) return null;
  return { ext: match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase(), buffer: Buffer.from(match[2], 'base64') };
}

function runCompose(spec) {
  return new Promise((resolve, reject) => {
    const child = spawn(POWERSHELL, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', COMPOSE_PS1, '-Spec', JSON.stringify(spec)
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => reject(new MockError(`无法启动合成进程：${error.message}`, 'PS_EXPORT_FAILED')));
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new MockError(`合成图片失败：${(stderr || stdout || '').trim() || `exit ${code}`}`, 'PS_EXPORT_FAILED'));
    });
  });
}

async function exportDocument(params) {
  const target = String(params.path || '');
  if (!target) throw new MockError('缺少导出路径');
  ensureDir(path.dirname(target));
  const decoded = decodeDataUrl(params.dataUrl);
  if (decoded) {
    fs.writeFileSync(target, decoded.buffer);
    const state = readState();
    const doc = pickDoc(state, params.document);
    return { width: doc.width, height: doc.height, path: target, method: 'client-dataurl' };
  }
  const state = readState();
  const doc = pickDoc(state, params.document);
  const layers = allLayers(doc)
    .filter((layer) => layer.visible !== false && layer.imagePath && fs.existsSync(layer.imagePath) && layer.type !== 'group')
    .map((layer) => {
      const box = boundsOf(layer);
      return {
        path: layer.imagePath,
        x: box[0], y: box[1],
        w: Math.max(1, box[2] - box[0]), h: Math.max(1, box[3] - box[1]),
        opacity: Number.isFinite(layer.opacity) ? layer.opacity : 100
      };
    });
  await runCompose({ width: doc.width, height: doc.height, out: target, format: params.format === 'jpeg' ? 'jpeg' : 'png', layers });
  return { width: doc.width, height: doc.height, path: target, method: 'server-compose' };
}

function save() {
  throw new MockError('模拟模式不会写 PSD 文件；请用「导出」生成 PNG/JPEG，或把 AH_PS 设回 auto 后用真实 Photoshop 保存。', 'PS_MOCK_NO_SAVE');
}

function sample(params) {
  const state = readState();
  const doc = demoDocument();
  if (params.width && Number(params.width) > 0) doc.width = Math.round(Number(params.width));
  if (params.height && Number(params.height) > 0) doc.height = Math.round(Number(params.height));
  if (params.title) doc.name = `${params.title}.psd`;
  let seq = state.sequence;
  doc.layers.forEach((layer) => { layer.id = String(++seq); });
  doc.layers[0].bounds = [0, 0, doc.width, doc.height];
  state.sequence = seq;
  // 同名模板再点一次 = 重新打开那份模板（真实 PS 里打开同一份 PSD 也是同一份内容），
  // 不要每次都在文档下拉框里堆一份新的。
  const existing = state.documents.findIndex((row) => row.name === doc.name);
  if (existing >= 0) {
    state.documents[existing] = doc;
    state.active = existing;
  } else {
    pushDocument(state, doc);
  }
  writeState(state);
  const active = state.active;
  return { document: docInfo(doc, active, active), layers: doc.layers.length, path: '' };
}

module.exports = {
  MockError,
  status,
  open,
  inspect,
  replace,
  move,
  transform,
  layerImages,
  exportDocument,
  save,
  sample,
  state: readState,
  reset() {
    writeState(defaultState());
    return status();
  }
};
