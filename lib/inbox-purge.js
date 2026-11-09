'use strict';
/**
 * 「清理冗余素材」的纯逻辑层（待发布收件箱）。
 *
 * 与 lib/job-purge.js 同一套写法：plan* 只读、出计划；apply* 才真删。
 * 四个口径：
 *   used      已提交 / 已丢弃的收件箱条目
 *   duplicate 同标题且素材文件集合完全相同的重复条目（同组只留一条）
 *   stale     过期的待确认条目（pending / editing，按天数）
 *   orphan    磁盘上没有任何记录引用的受管素材文件
 *
 * 文件回收不自己造路径规则：一律用 lib/upload-cleanup.js 的
 * collectUploadReferences() 取「删之前」和「删之后」的引用集合，差集才是可删项；
 * 是否「本系统自己产生的文件」由 lib/job-purge.js 的 isManagedPath() 判定。
 */
const fs = require('node:fs');
const path = require('node:path');
const { collectUploadReferences } = require('./upload-cleanup');
// humanSize 与 /api/jobs/purge 共用同一套「释放多少」的格式化口径
const { isManagedPath, humanSize } = require('./job-purge');

const SCOPES = ['used', 'duplicate', 'stale', 'orphan'];
/** 已经走完流程、可以整条丢掉的条目状态 */
const USED_STATUS = ['submitted', 'discarded'];
/** 还在等人处理的状态（stale 只在这一类里找） */
const PENDING_STATUS = ['pending', 'editing'];
const DEFAULT_STALE_DAYS = 14;
/** 孤儿文件至少 1 小时没被动过才删（避开正在上传/正在写盘的文件） */
const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

const DAY_MS = 86400000;
/** 重复组内「该留谁」的优先级：数字越小越优先 */
const KEEP_RANK = { pending: 0, editing: 1, submitted: 2, discarded: 3 };

const norm = (p) => path.resolve(p).toLowerCase();

/** 条目的时间戳：优先 updatedAt，退到 receivedAt / createdAt；解析不出来返回 NaN */
function stampOf(item) {
  return Date.parse(item.updatedAt || item.receivedAt || item.createdAt || '');
}

/** 这条条目引用的素材文件（规范化绝对路径，升序） */
function mediaKeys(item, root) {
  return Array.from(collectUploadReferences(item, root)).sort();
}

/**
 * 重复判定 key：类型 + 标题 + 素材文件集合。
 * 素材集合必须完全相同 —— 只是标题撞车的两条（现网「新势力10月销量出炉」）绝不能算重复。
 */
function duplicateKey(item, root) {
  return [
    String(item.contentType || ''),
    String(item.title == null ? '' : item.title).trim(),
    mediaKeys(item, root).join(','),
  ].join('|');
}

/** 重复组排序：状态优先级高的排前面，同级取 createdAt 最新的（排第一的就是要留的那条） */
function compareKeep(a, b) {
  const ra = KEEP_RANK[a.status] === undefined ? 9 : KEEP_RANK[a.status];
  const rb = KEEP_RANK[b.status] === undefined ? 9 : KEEP_RANK[b.status];
  if (ra !== rb) return ra - rb;
  const ta = Date.parse(a.createdAt || '') || 0;
  const tb = Date.parse(b.createdAt || '') || 0;
  return tb - ta;
}

/**
 * 生成清理计划（只读：不落盘、不删文件）。
 * @param {object} db store.load() 的返回值
 * @param {{scopes?:string[], uploadDir:string, staleDays?:number, now?:number, protectIds?:string[]}} options
 *   protectIds 已同步到分发页、还没提交的素材 id：所有口径一律跳过（它们的文件还要用来建任务）
 */
function planInboxPurge(db, { scopes = SCOPES, uploadDir, staleDays = DEFAULT_STALE_DAYS, now = Date.now(), protectIds = [] } = {}) {
  if (!uploadDir) throw Error('缺少 uploadDir');
  const requested = (Array.isArray(scopes) ? scopes : [scopes]).map((s) => String(s)).filter(Boolean);
  const unknown = requested.filter((s) => !SCOPES.includes(s));
  if (unknown.length) throw Error('未知的清理范围：' + unknown.join('、'));
  // 显式传 [] 表示一个口径都不开：计划必须是空的，不能回落到「全部」
  const active = new Set(requested);

  const root = path.resolve(uploadDir);
  const baseNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const days = Number(staleDays);
  const effectiveDays = Number.isFinite(days) && days > 0 ? days : DEFAULT_STALE_DAYS;
  const staleMs = effectiveDays * DAY_MS;

  const all = Array.isArray(db && db.inbox) ? db.inbox.filter(Boolean) : [];
  const guarded = new Set((Array.isArray(protectIds) ? protectIds : []).map((x) => String(x)));
  const chosen = new Map(); // itemId -> { item, reason }

  // 1) used / stale：同一个条目只记第一个命中的理由
  for (const item of all) {
    const id = String(item.id);
    if (guarded.has(id)) continue;
    if (active.has('used') && USED_STATUS.includes(item.status)) {
      chosen.set(id, { item, reason: 'used' });
      continue;
    }
    if (active.has('stale') && PENDING_STATUS.includes(item.status)) {
      const at = stampOf(item);
      // 时间戳坏了就不判过期：宁可留着让人处理，也不能按脏数据删
      if (Number.isFinite(at) && baseNow - at > staleMs) chosen.set(id, { item, reason: 'stale' });
    }
  }

  // 2) duplicate：同组留一条，其余记为重复（已命中 used/stale 的不重复计数）
  if (active.has('duplicate')) {
    const groups = new Map();
    for (const item of all) {
      const id = String(item.id);
      if (guarded.has(id)) continue;
      const key = duplicateKey(item, root);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const sorted = group.slice().sort(compareKeep);
      for (const item of sorted.slice(1)) {
        const id = String(item.id);
        if (chosen.has(id)) continue;
        chosen.set(id, { item, reason: 'duplicate' });
      }
    }
  }

  // 按 db 里的原始顺序输出，报告/前端顺序稳定
  const items = all
    .filter((item) => chosen.has(String(item.id)))
    .map((item) => {
      const hit = chosen.get(String(item.id));
      return { id: String(item.id), title: item.title || '', status: item.status || '', reason: hit.reason };
    });
  const byReason = { used: 0, stale: 0, duplicate: 0 };
  for (const row of items) byReason[row.reason]++;

  // 3) 文件回收：删前 / 删后的引用集合差集
  const files = new Map(); // 规范化路径 -> { path, rel, size, orphan }
  const addFile = (full, orphan) => {
    const key = norm(full);
    const existing = files.get(key);
    if (existing) {
      if (orphan) existing.orphan = true;
      return;
    }
    let size = 0;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) return;
      size = stat.size || 0;
    } catch (e) {
      if (e.code === 'ENOENT') return; // 文件已经不在了：不进计划
      throw e;
    }
    files.set(key, { path: full, rel: path.relative(root, full), size, orphan: !!orphan });
  };

  const before = collectUploadReferences(db, root);
  const deletedIds = new Set(items.map((row) => row.id));
  if (deletedIds.size) {
    // 浅拷贝一份「删掉这些条目之后」的库，只换 inbox 数组
    const remaining = Object.assign({}, db, {
      inbox: all.filter((item) => !deletedIds.has(String(item.id))),
    });
    const after = collectUploadReferences(remaining, root);
    for (const key of before) {
      if (after.has(key)) continue; // 还被别的记录（任务/内容/其它条目）引用，留着
      if (!isManagedPath(root, key)) continue; // 命名不属于本系统的文件永不删
      addFile(key, false);
    }
  }

  // 4) orphan：根目录下没有任何引用、且 1 小时没被动过的受管文件
  let orphanFiles = 0;
  let orphanBytes = 0;
  if (active.has('orphan')) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // 上传目录还没建：没有可回收的东西
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const full = path.join(root, entry.name);
      if (!isManagedPath(root, full)) continue;
      const key = norm(full);
      if (before.has(key)) continue;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch (e) {
        continue;
      }
      if (baseNow - stat.mtimeMs < ORPHAN_MIN_AGE_MS) continue; // 可能正在上传
      addFile(full, true);
    }
    for (const file of files.values()) {
      if (!file.orphan) continue;
      orphanFiles++;
      orphanBytes += file.size;
    }
  }

  const list = Array.from(files.values())
    .map((file) => ({ path: file.path, rel: file.rel, size: file.size }))
    .sort((a, b) => (a.rel < b.rel ? -1 : 1));
  const bytes = list.reduce((sum, file) => sum + (file.size || 0), 0);

  return {
    scopes: SCOPES.filter((s) => active.has(s)),
    staleDays: effectiveDays,
    uploadDir: root,
    items,
    itemIds: items.map((row) => row.id),
    byReason,
    files: list,
    bytes,
    freedHuman: humanSize(bytes),
    orphanFiles,
    orphanBytes,
  };
}

/**
 * 执行计划（真删条目、真删文件）。
 * @param {{load:Function, deleteInboxItems:Function}} store
 */
function applyInboxPurge(store, plan) {
  if (!plan || !Array.isArray(plan.itemIds) || !plan.uploadDir) throw Error('清理计划无效');
  const root = path.resolve(plan.uploadDir);
  const result = { removedItems: 0, removedFiles: 0, freedBytes: 0, errors: [] };

  // 1) 条目：一次批量删除 = 一趟 filter + 一次落盘
  const liveIds = new Set(((store.load() || {}).inbox || []).map((item) => String(item && item.id)));
  const ids = plan.itemIds.map((x) => String(x)).filter((id) => liveIds.has(id));
  if (ids.length) {
    if (typeof store.deleteInboxItems !== 'function') {
      result.errors.push({ path: '', error: 'store 不支持批量删除收件箱条目，已跳过' });
    } else {
      result.removedItems = store.deleteInboxItems(ids) || 0;
    }
  }

  // 2) 文件：条目删完之后再取一次引用集合，只删确实没人引用的
  const liveRefs = collectUploadReferences(store.load(), root);
  for (const file of plan.files || []) {
    const raw = file && (file.path || file.rel);
    if (!raw) {
      result.errors.push({ path: '', error: '计划里的文件路径为空，已跳过' });
      continue;
    }
    const target = path.isAbsolute(String(raw)) ? path.resolve(String(raw)) : path.resolve(root, String(raw));
    const rel = path.relative(root, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      result.errors.push({ path: String(raw), error: '文件不在上传目录内，已跳过' });
      continue;
    }
    if (!isManagedPath(root, target)) {
      result.errors.push({ path: rel, error: '不符合 upload-cleanup 管理的文件命名，已跳过' });
      continue;
    }
    const key = norm(target);
    if (liveRefs.has(key)) continue; // 计划生成之后又被引用上了
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        result.errors.push({ path: rel, error: '不是可清理的实体文件，已跳过' });
        continue;
      }
      fs.unlinkSync(target);
      liveRefs.delete(key);
      result.removedFiles++;
      result.freedBytes += stat.size || 0;
    } catch (e) {
      if (e.code === 'ENOENT') continue; // 已经被人删掉了，不算错
      result.errors.push({ path: rel, error: e.message });
    }
  }
  return result;
}

module.exports = {
  planInboxPurge,
  applyInboxPurge,
  humanSize,
  SCOPES,
  USED_STATUS,
  DEFAULT_STALE_DAYS,
  ORPHAN_MIN_AGE_MS,
};
