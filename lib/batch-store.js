'use strict';
/**
 * 发布批次仓库（批次台小窗的数据层）
 *
 * 一条批次 = 一个视频原文件 + 一张封面 + 一份基准文案 + 每个平台一行的 todo/文案。
 * 用户拖入视频即建批次：同一批次内容与封面相同，文案按平台允许有细微差异，
 * 所以文案是**按平台各存一份**，基准文案只用于"新建时铺底"和"一键回填"，
 * 不做任何自动同步 —— 用户改过的差异不应该被下一次编辑悄悄覆盖。
 *
 * 数据分两处落盘：
 *   <DATA_DIR>/batches.json            批次元数据（原子写、可备份恢复）
 *   <DATA_DIR>/batches/<批次 id>/      素材本体（video.* / cover.* / poster.jpg）
 *
 * 为什么不复用 data/uploads：uploads 有自动清理（lib/upload-cleanup.js），
 * 而批次素材是用户手动管理、要跨重启保留的上传工作台资产，必须有自己的生命周期；
 * 只有"还没归到批次里"的临时上传才留在 uploads 里被清理。
 *
 * 所有对外方法都返回普通对象（深拷贝），调用方改了返回值不会污染内存库；
 * 所有失败都抛带 status 的 Error，由路由层统一转成 JSON —— 这里是数据层，
 * 静默吞错会让"拖进来的视频不见了"变成无法排查的黑洞。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mediaSpec = require('./media-spec');
const { PLATFORMS, getPlatform } = require('./platforms');
const uploadSafety = require('./upload-safety');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = process.env.AH_DATA_DIR || path.join(ROOT, 'data');
const FILE_NAME = 'batches.json';
const DIR_NAME = 'batches';
const DB_VERSION = 1;

/** 批次待办状态：todo=还没传，ready=素材/文案就绪，uploading=上传中，uploaded=已发布，skipped=本批次跳过 */
const PLATFORM_STATUSES = ['todo', 'ready', 'uploading', 'uploaded', 'skipped'];
const BATCH_STATUSES = ['draft', 'active', 'done', 'archived'];

/**
 * 新批次的默认目标平台：只放采集/发布链已经打通的平台。
 * 星车场等专有平台、公众号/网易号等暂未接入发布链的平台不默认铺进来，
 * 用户仍可以在界面上手动加 —— 默认值应该等于"打开就能用"，不是"全平台列表"。
 */
const DEFAULT_PLATFORMS = PLATFORMS
  .filter((p) => p.publish && !p.proprietary)
  .map((p) => p.id);

function nowIso() {
  return new Date().toISOString();
}

function httpError(message, status = 400, code = '') {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function text(value, max = 20000) {
  const s = value == null ? '' : String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function oneLine(value, max = 200) {
  return text(value, max).replace(/\s+/g, ' ').trim();
}

function copyOf(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    title: text(src.title, 400),
    desc: text(src.desc, 20000),
    topics: text(src.topics, 4000),
  };
}

function emptyCopy() {
  return { title: '', desc: '', topics: '' };
}

function platformIds(value, fallback = DEFAULT_PLATFORMS) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    const id = typeof item === 'string' ? item : item && item.platform;
    if (!id || !getPlatform(id)) continue;
    if (out.includes(id)) continue;
    out.push(id);
  }
  return out.length ? out : fallback.slice();
}

/** 批次 id 只允许这种形状，同时用于目录名，避免路径穿越 */
function isBatchId(id) {
  return /^bat[a-z0-9]{6,40}$/.test(String(id || ''));
}

function safeFileName(name) {
  const base = path.basename(String(name || '')).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '').trim();
  return base.slice(0, 180) || '';
}

function extOf(name) {
  const ext = path.extname(safeFileName(name)).replace('.', '').toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : '';
}

function uniqueId(existing) {
  for (let i = 0; i < 5; i += 1) {
    const id = 'bat' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    if (!existing.has(id)) return id;
  }
  return 'bat' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex');
}

/** 素材描述只留前端与校验真正需要的字段，绝不把绝对路径写进 JSON（数据目录可以搬家） */
function assetOfFile(file, meta) {
  if (!file) return null;
  const probe = meta && meta.probe ? meta.probe : null;
  return {
    fileName: file.fileName,
    name: file.name,
    size: Number(file.size) || 0,
    format: (probe && probe.format) || (meta && meta.format) || extOf(file.fileName) || '',
    width: Number((probe && probe.width) || (meta && meta.width)) || null,
    height: Number((probe && probe.height) || (meta && meta.height)) || null,
    durationSec: Number((probe && probe.durationSec) || (meta && meta.durationSec)) || null,
    uploadedAt: nowIso(),
  };
}

function normalizePlatformRow(raw, index = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = String(src.platform || src.id || '').trim();
  const config = id ? getPlatform(id) : null;
  if (!config) return null;
  const status = PLATFORM_STATUSES.includes(src.status) ? src.status : 'todo';
  return {
    platform: id,
    status,
    copy: copyOf(src.copy),
    publishedUrl: text(src.publishedUrl, 2000).trim(),
    accountId: text(src.accountId, 120).trim(),
    note: text(src.note, 2000),
    lastCheck: src.lastCheck && typeof src.lastCheck === 'object' ? src.lastCheck : null,
    checkedAt: src.checkedAt ? text(src.checkedAt, 40) : null,
    order: Number.isFinite(Number(src.order)) ? Number(src.order) : index,
  };
}

function normalizeBatch(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = String(src.id || '');
  if (!isBatchId(id)) return null;
  const rows = [];
  const seen = new Set();
  for (const item of Array.isArray(src.platforms) ? src.platforms : []) {
    const row = normalizePlatformRow(item, rows.length);
    if (!row || seen.has(row.platform)) continue;
    seen.add(row.platform);
    rows.push(row);
  }
  const baseCopy = copyOf(src.baseCopy);
  /* 空批次没有任何平台行时补默认目标：界面上的"新批次"永远可以直接用，
   * 不需要用户先手动勾一遍平台。 */
  if (!rows.length) {
    for (const id of DEFAULT_PLATFORMS) {
      rows.push(normalizePlatformRow({ platform: id, copy: baseCopy, status: 'todo' }, rows.length));
    }
  }
  return {
    id,
    version: Number(src.version) || DB_VERSION,
    title: oneLine(src.title, 200) || firstLine(baseCopy.title) || '未命名批次',
    status: BATCH_STATUSES.includes(src.status) ? src.status : 'draft',
    notes: text(src.notes, 4000),
    baseCopy,
    platforms: rows,
    video: src.video && typeof src.video === 'object' ? src.video : null,
    cover: src.cover && typeof src.cover === 'object' ? src.cover : null,
    poster: src.poster && typeof src.poster === 'object' ? src.poster : null,
    createdAt: text(src.createdAt, 40) || nowIso(),
    updatedAt: text(src.updatedAt, 40) || nowIso(),
    order: Number.isFinite(Number(src.order)) ? Number(src.order) : 0,
    archived: src.archived === true,
  };
}

function firstLine(value) {
  return String(value || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

/**
 * 创建一个绑定到指定数据目录的仓库实例。
 * 服务端只创建一个（store.DATA_DIR）；测试每个用例建一个临时目录，互不干扰。
 */
function createBatchStore(options = {}) {
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const file = path.join(dataDir, FILE_NAME);
  const batchesDir = path.join(dataDir, DIR_NAME);
  let db = null;

  function ensureDirs() {
    fs.mkdirSync(batchesDir, { recursive: true });
  }

  function emptyDb() {
    return { version: DB_VERSION, batches: [], updatedAt: null };
  }

  function parse(raw) {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('批次数据必须是对象');
    if (!Array.isArray(parsed.batches)) throw new Error('批次数据缺少 batches 数组');
    const out = emptyDb();
    out.updatedAt = parsed.updatedAt || null;
    const seen = new Set();
    for (const item of parsed.batches) {
      const batch = normalizeBatch(item);
      if (!batch || seen.has(batch.id)) continue;
      seen.add(batch.id);
      out.batches.push(batch);
    }
    return out;
  }

  function load() {
    ensureDirs();
    if (db) return db;
    if (!fs.existsSync(file)) {
      db = emptyDb();
      return db;
    }
    try {
      db = parse(fs.readFileSync(file, 'utf8'));
      return db;
    } catch (error) {
      /* 坏 JSON 不覆盖：先留一份带时间戳的坏文件，再用空库继续。
       * 批次元数据丢了还能从素材目录 + 用户重填恢复；直接覆盖就没有任何线索了。 */
      try {
        fs.copyFileSync(file, file + '.broken-' + Date.now());
      } catch (_) { /* 备份失败也不影响继续 */ }
      console.warn('[batch-store] 批次数据损坏，已备份并重建空库：' + error.message);
      db = emptyDb();
      return db;
    }
  }

  function save() {
    ensureDirs();
    const raw = JSON.stringify(db, null, 2);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, raw, 'utf8');
    fs.renameSync(tmp, file);
  }

  function batchDir(id) {
    if (!isBatchId(id)) throw httpError('批次 id 不合法', 400, 'BAD_BATCH_ID');
    return path.join(batchesDir, id);
  }

  function find(id) {
    const data = load();
    return data.batches.find((item) => item.id === id) || null;
  }

  function requireBatch(id) {
    const batch = find(id);
    if (!batch) throw httpError('批次不存在或已被删除', 404, 'BATCH_NOT_FOUND');
    return batch;
  }

  function seedCopy(base) {
    /* 不做任何静默截断：平台字数上限由界面的提示条负责，
     * 这里偷偷截断会让用户以为"我明明粘了完整文案"。 */
    return copyOf(base);
  }

  function makePlatformRows(platformList, baseCopy, existing) {
    const byId = new Map((existing || []).map((row) => [row.platform, row]));
    return platformIds(platformList).map((id, index) => {
      const prev = byId.get(id);
      if (prev) return Object.assign({}, prev, { order: index });
      return normalizePlatformRow({ platform: id, copy: seedCopy(baseCopy, id), status: 'todo' }, index);
    });
  }

  function list(filter = {}) {
    const data = load();
    let rows = data.batches.slice();
    if (filter.status) rows = rows.filter((item) => item.status === filter.status);
    if (filter.platform) rows = rows.filter((item) => item.platforms.some((row) => row.platform === filter.platform));
    if (filter.q) {
      const q = String(filter.q).trim().toLowerCase();
      if (q) {
        rows = rows.filter((item) =>
          item.title.toLowerCase().includes(q) ||
          (item.baseCopy.title || '').toLowerCase().includes(q) ||
          (item.baseCopy.desc || '').toLowerCase().includes(q));
      }
    }
    if (!filter.includeArchived) rows = rows.filter((item) => !item.archived);
    rows.sort((a, b) => (a.order - b.order) || String(a.createdAt).localeCompare(String(b.createdAt)));
    return rows.map((item) => publicBatch(item));
  }

  /** 对外视图：补上每个平台的中文名/比例/字数上限，前端不用再读 meta 拼一遍 */
  function publicBatch(batch) {
    const out = clone(batch);
    out.platforms = (out.platforms || []).map((row) => {
      const config = getPlatform(row.platform);
      const publish = (config && config.publish) || {};
      return Object.assign({}, row, {
        name: (config && config.name) || row.platform,
        titleMax: publish.titleMax || null,
        descMax: publish.descMax || null,
        coverRatio: publish.coverRatio || '',
        coverSlots: publish.coverSlots || null,
        titleAsText: !!publish.titleAsText,
      });
    });
    return out;
  }

  function get(id) {
    const batch = find(id);
    return batch ? publicBatch(batch) : null;
  }

  function create(patch = {}) {
    const data = load();
    const baseCopy = copyOf(patch.baseCopy);
    const id = uniqueId(new Set(data.batches.map((item) => item.id)));
    const now = nowIso();
    const batch = normalizeBatch({
      id,
      title: patch.title || firstLine(baseCopy.title) || '未命名批次',
      status: patch.status || 'draft',
      notes: patch.notes,
      baseCopy,
      platforms: (Array.isArray(patch.platforms) && patch.platforms.length
        ? patch.platforms
        : DEFAULT_PLATFORMS).map((item, index) => {
        const pid = typeof item === 'string' ? item : item && item.platform;
        const rawCopy = item && typeof item === 'object' && item.copy ? item.copy : baseCopy;
        return { platform: pid, copy: seedCopy(rawCopy, pid), status: 'todo', order: index };
      }),
      createdAt: now,
      updatedAt: now,
      order: data.batches.reduce((max, item) => Math.max(max, Number(item.order) || 0), 0) + 1,
    });
    data.batches.push(batch);
    save();
    // 建批次时就把素材目录建好：拖进视频时上传接口直接往这里搬，少一次分支
    try { fs.mkdirSync(batchDir(batch.id), { recursive: true }); } catch (_) { /* 目录建不出来时上传会再报错 */ }
    return publicBatch(batch);
  }

  function update(id, patch = {}) {
    const batch = requireBatch(id);
    const src = patch && typeof patch === 'object' ? patch : {};
    if (Object.prototype.hasOwnProperty.call(src, 'title')) batch.title = oneLine(src.title, 200) || firstLine(batch.baseCopy.title) || '未命名批次';
    if (Object.prototype.hasOwnProperty.call(src, 'notes')) batch.notes = text(src.notes, 4000);
    if (Object.prototype.hasOwnProperty.call(src, 'status')) {
      if (!BATCH_STATUSES.includes(src.status)) throw httpError('批次状态不合法', 400, 'BAD_STATUS');
      batch.status = src.status;
    }
    if (Object.prototype.hasOwnProperty.call(src, 'archived')) batch.archived = src.archived === true;
    if (Object.prototype.hasOwnProperty.call(src, 'baseCopy')) batch.baseCopy = copyOf(src.baseCopy);

    if (Array.isArray(src.platforms)) {
      /* 整表替换语义：界面按行编辑，发上来的一定是完整列表。
       * 只保留 platforms.js 里存在的平台；顺序就是界面顺序。 */
      const rows = [];
      const seen = new Set();
      for (const item of src.platforms) {
        const row = normalizePlatformRow(item, rows.length);
        if (!row || seen.has(row.platform)) continue;
        seen.add(row.platform);
        rows.push(row);
      }
      batch.platforms = rows;
    } else if (Array.isArray(src.platformIds)) {
      batch.platforms = makePlatformRows(src.platformIds, batch.baseCopy, batch.platforms);
    }

    if (Object.prototype.hasOwnProperty.call(src, 'order')) {
      const n = Number(src.order);
      if (Number.isFinite(n)) batch.order = n;
    }

    batch.updatedAt = nowIso();
    save();
    return publicBatch(batch);
  }

  /** 只给某一个平台行打补丁（前端单行自动保存走这里，避免整表覆盖丢别的行的编辑） */
  function updatePlatform(id, platformId, patch = {}) {
    const batch = requireBatch(id);
    const config = getPlatform(platformId);
    if (!config) throw httpError('平台不存在', 400, 'BAD_PLATFORM');
    let row = batch.platforms.find((item) => item.platform === platformId);
    if (!row) {
      row = normalizePlatformRow({ platform: platformId, copy: seedCopy(batch.baseCopy, platformId) }, batch.platforms.length);
      batch.platforms.push(row);
    }
    const src = patch && typeof patch === 'object' ? patch : {};
    if (Object.prototype.hasOwnProperty.call(src, 'copy')) row.copy = copyOf(src.copy);
    if (Object.prototype.hasOwnProperty.call(src, 'status')) {
      if (!PLATFORM_STATUSES.includes(src.status)) throw httpError('平台状态不合法', 400, 'BAD_PLATFORM_STATUS');
      row.status = src.status;
    }
    if (Object.prototype.hasOwnProperty.call(src, 'publishedUrl')) row.publishedUrl = text(src.publishedUrl, 2000).trim();
    if (Object.prototype.hasOwnProperty.call(src, 'accountId')) row.accountId = text(src.accountId, 120).trim();
    if (Object.prototype.hasOwnProperty.call(src, 'note')) row.note = text(src.note, 2000);
    if (Object.prototype.hasOwnProperty.call(src, 'lastCheck')) row.lastCheck = src.lastCheck && typeof src.lastCheck === 'object' ? src.lastCheck : null;
    if (Object.prototype.hasOwnProperty.call(src, 'checkedAt')) row.checkedAt = src.checkedAt ? text(src.checkedAt, 40) : null;
    batch.updatedAt = nowIso();
    save();
    return publicBatch(batch);
  }

  function remove(id) {
    const batch = requireBatch(id);
    const data = load();
    data.batches = data.batches.filter((item) => item.id !== id);
    save();
    let removedDir = false;
    try {
      const dir = path.join(batchesDir, batch.id);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removedDir = true;
      }
    } catch (error) {
      console.warn('[batch-store] 批次素材目录删除失败：' + error.message);
    }
    return { ok: true, id, removedDir };
  }

  function reorder(ids) {
    const data = load();
    const list = Array.isArray(ids) ? ids : [];
    const rank = new Map(list.map((id, index) => [String(id), index]));
    for (const batch of data.batches) {
      if (rank.has(batch.id)) batch.order = rank.get(batch.id);
    }
    data.updatedAt = nowIso();
    save();
    return list.map((id) => get(id)).filter(Boolean);
  }

  /** 把刚上传的临时文件搬进批次目录，并探测宽高/时长。 */
  function saveAsset(id, kind, file, client = {}) {
    if (!['video', 'cover'].includes(kind)) throw httpError('素材类型不合法', 400, 'BAD_ASSET_KIND');
    const batch = requireBatch(id);
    if (!file || !file.path) throw httpError('没有收到文件', 400, 'NO_FILE');
    const original = text(file.name || file.originalname || '', 300);
    const ext = extOf(original) || extOf(file.path) || (kind === 'video' ? 'mp4' : 'jpg');
    const allowed = kind === 'video' ? uploadSafety.VIDEOS : uploadSafety.IMAGES;
    if (allowed && !allowed.has('.' + ext)) throw httpError('文件格式不受支持：' + (ext || '未知'), 415, 'BAD_ASSET_FORMAT');

    const dir = batchDir(id);
    fs.mkdirSync(dir, { recursive: true });
    // 同一批次只保留一个视频/一张封面，换素材就是替换
    for (const name of fs.readdirSync(dir)) {
      if (name === kind + '.' + ext) continue;
      if (name.startsWith(kind + '.')) {
        try { fs.unlinkSync(path.join(dir, name)); } catch (_) { /* 忽略 */ }
      }
    }
    const fileName = kind + '.' + ext;
    const target = path.join(dir, fileName);
    // Windows 的 rename 不保证覆盖已存在文件，先删目标再搬
    try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch (_) { /* 忽略 */ }
    moveFile(file.path, target);

    let probe = null;
    try {
      probe = kind === 'video' ? mediaSpec.probeVideo(target) : mediaSpec.probeImage(target);
    } catch (_) { probe = null; }
    const width = Number((probe && probe.width) || client.width) || null;
    const height = Number((probe && probe.height) || client.height) || null;
    const durationSec = Number((probe && probe.durationSec) || client.durationSec) || null;
    const asset = assetOfFile({
      fileName,
      name: original || fileName,
      size: fs.statSync(target).size,
    }, { probe, width, height, durationSec, format: probe && probe.format });
    batch[kind] = asset;
    batch.updatedAt = nowIso();
    save();
    return { batch: publicBatch(batch), asset };
  }

  /** 视频首帧/外部生成的海报图搬进批次目录；失败由调用方决定是否忽略 */
  function savePoster(id, sourcePath) {
    const batch = requireBatch(id);
    if (!sourcePath || !fs.existsSync(sourcePath)) throw httpError('海报源文件不存在', 400, 'NO_POSTER');
    const dir = batchDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'poster.jpg');
    if (path.resolve(sourcePath) !== path.resolve(target)) moveFile(sourcePath, target);
    let probe = null;
    try { probe = mediaSpec.probeImage(target); } catch (_) { probe = null; }
    batch.poster = assetOfFile({ fileName: 'poster.jpg', name: 'poster.jpg', size: fs.statSync(target).size }, { probe });
    batch.updatedAt = nowIso();
    save();
    return publicBatch(batch);
  }

  function clearAsset(id, kind) {
    if (!['video', 'cover', 'poster'].includes(kind)) throw httpError('素材类型不合法', 400, 'BAD_ASSET_KIND');
    const batch = requireBatch(id);
    const dir = batchDir(id);
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith(kind + '.')) fs.unlinkSync(path.join(dir, name));
      }
    } catch (_) { /* 目录不存在=已经清空 */ }
    batch[kind] = null;
    batch.updatedAt = nowIso();
    save();
    return publicBatch(batch);
  }

  /** 返回绝对路径；文件名只认 basename，防止 JSON 被改出 ../ 穿越 */
  function assetPath(id, kind) {
    const batch = requireBatch(id);
    const asset = batch[kind];
    if (!asset || !asset.fileName) return null;
    const name = path.basename(String(asset.fileName));
    if (!name) return null;
    const full = path.join(batchDir(id), name);
    return fs.existsSync(full) ? full : null;
  }

  function stats() {
    const data = load();
    const out = { total: data.batches.length, active: 0, done: 0, videos: 0, covers: 0, platforms: {} };
    for (const batch of data.batches) {
      if (batch.status === 'done') out.done += 1;
      else if (!batch.archived) out.active += 1;
      if (batch.video) out.videos += 1;
      if (batch.cover) out.covers += 1;
      for (const row of batch.platforms) out.platforms[row.platform] = (out.platforms[row.platform] || 0) + 1;
    }
    return out;
  }

  return {
    dataDir,
    file,
    batchesDir,
    DEFAULT_PLATFORMS,
    PLATFORM_STATUSES,
    BATCH_STATUSES,
    list,
    get,
    create,
    update,
    updatePlatform,
    remove,
    reorder,
    saveAsset,
    savePoster,
    clearAsset,
    assetPath,
    stats,
    publicBatch,
  };
}

function moveFile(from, to) {
  try {
    fs.renameSync(from, to);
    return;
  } catch (error) {
    /* 跨盘 rename 会 EXDEV；uploads 与 data 正常情况下同盘，但用户可以把
     * AH_DATA_DIR 指到别的盘。复制+删除是唯一安全的兜底。 */
    if (error && error.code !== 'EXDEV') throw error;
  }
  fs.copyFileSync(from, to);
  try { fs.unlinkSync(from); } catch (_) { /* 临时文件删不掉不影响结果 */ }
}

module.exports = {
  createBatchStore,
  DEFAULT_PLATFORMS,
  PLATFORM_STATUSES,
  BATCH_STATUSES,
  isBatchId,
  FILE_NAME,
  DIR_NAME,
  DEFAULT_DATA_DIR,
};
