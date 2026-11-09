'use strict';
/**
 * 「一键删除作废上传任务」的纯逻辑层。
 *
 * 只做两件事：摘掉任务记录、回收只被这些任务引用的素材文件。
 * 绝不碰 db.contents / db.inbox / 账号 / 日志 —— 内容采集、收件箱素材、
 * 账号本身的引用仍然由 store 与 upload-cleanup 负责。
 *
 * 文件回收不自己写路径匹配：一律用 lib/upload-cleanup.js 的
 * collectUploadReferences() 取「删之前」和「删之后」的引用集合，差集才是可删项。
 */
const fs = require('node:fs');
const path = require('node:path');
const { collectUploadReferences } = require('./upload-cleanup');

// 与 lib/upload-cleanup.js 里的 managedRoot / managedShot / managedJob 保持一致。
// 那个模块没有导出这几个正则（本次改动不允许动它），所以这里镜像一份：
// 任何一边改命名规则，都必须同步改另一边，否则这里会拒删（记 errors），不会误删。
const MANAGED_ROOT = /^(?:\d{13}-[a-f0-9]{8}|resized-[a-f0-9-]{36})\.[a-z0-9]{1,12}$/i;
const MANAGED_JOB_DIR = /^job_[a-f0-9]+$/i;
const MANAGED_SHOT = /^acc_[a-f0-9]+\.png$/i;

/** 执行中/排队中的任务：绝不参与清理 */
const ACTIVE_STATUS = ['pending', 'queued', 'running', 'scheduled'];
/** void = 已结束且一条 success 都没有；finished = 所有已结束任务 */
const SCOPES = ['void', 'finished'];

const norm = (p) => path.resolve(p).toLowerCase();

function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return (value >= 100 ? Math.round(value) : Math.round(value * 10) / 10) + ' ' + units[i];
}

/** 与 store.listJobs 同口径的条目计数，供报告/前端展示 */
function countsOf(job) {
  const items = (job && job.items) || [];
  const counts = { total: items.length, success: 0, failed: 0, need_confirm: 0, auto_confirm: 0, skipped: 0, pending: 0 };
  for (const it of items) {
    if (!it) continue;
    if (it.status === 'success') counts.success++;
    else if (it.status === 'need_confirm') {
      counts.need_confirm++;
      if (it.autoConfirm && it.autoConfirm.status === 'pending') counts.auto_confirm++;
    } else if (it.status === 'failed') counts.failed++;
    else if (it.status === 'skipped') counts.skipped++;
    else if (['pending', 'running', 'queued'].includes(it.status)) counts.pending++;
  }
  return counts;
}

function hasSuccessItem(job) {
  return ((job && job.items) || []).some((it) => it && it.status === 'success');
}

function matchesScope(job, scope) {
  if (!job || ACTIVE_STATUS.includes(job.status)) return false;
  if (scope === 'finished') return true;
  /* 还有条目在等后台核验（autoConfirm.status === 'pending'）时不能删：
   * 那一条可能已经发布成功，只是自动核验还没跑；删掉任务等于把证据一起扔了。 */
  if ((job.items || []).some((it) => it && it.autoConfirm && it.autoConfirm.status === 'pending')) return false;
  return !hasSuccessItem(job);
}

/**
 * uploadDir 下「本系统自己产生的文件」清单：根目录的 managed 素材 + job_xxx/ 目录里的截图。
 * 只认这两种命名，别的一律不进清单（也就永远不会被删）。
 * @returns {Map<string,{path:string,rel:string,size:number}>} key 为规范化绝对路径
 */
function managedInventory(root, errors) {
  const out = new Map();
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return out; // 上传目录还没建：没有可回收的东西
    throw e;
  }
  const add = (full, name) => {
    const key = norm(full);
    if (out.has(key)) return;
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isFile()) return; // 链接/特殊文件不动
      out.set(key, { path: full, rel: path.relative(root, full), size: stat.size });
    } catch (e) {
      if (e.code !== 'ENOENT' && errors) errors.push({ path: path.relative(root, full), error: e.message });
    }
  };
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!MANAGED_JOB_DIR.test(entry.name)) continue;
      let children;
      try { children = fs.readdirSync(full, { withFileTypes: true }); } catch (e) { continue; }
      for (const child of children) {
        if (!child.isFile() || child.isSymbolicLink()) continue;
        if (!MANAGED_SHOT.test(child.name)) continue; // 目录里不是我们写的截图，不动
        add(path.join(full, child.name), child.name);
      }
    } else if (entry.isFile()) {
      if (!MANAGED_ROOT.test(entry.name)) continue;
      add(full, entry.name);
    }
  }
  return out;
}

function jobDirs(root) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return []; }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && MANAGED_JOB_DIR.test(entry.name))
    .map((entry) => path.join(root, entry.name));
}

/**
 * 这个绝对路径是不是「本系统自己产生的、可以删的」文件？
 * planPurge 用它挑文件，applyPurge 用它再核一遍 —— 万一有人手工拼了个脏计划，
 * 也不能把 uploads 里手工放的原始素材删掉。
 */
function isManagedPath(root, target) {
  const resolved = path.resolve(target);
  const rel = path.relative(path.resolve(root), resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  if (parts.length === 1) return MANAGED_ROOT.test(parts[0]);
  if (parts.length === 2) return MANAGED_JOB_DIR.test(parts[0]) && MANAGED_SHOT.test(parts[1]);
  return false;
}

/**
 * 生成清理计划（只读，不落盘、不删文件）。
 * @param {object} db 当前数据库快照（store.load() 的返回值）
 * @param {{scope?:'void'|'finished', uploadDir:string}} options
 */
function planPurge(db, { scope = 'void', uploadDir } = {}) {
  if (!SCOPES.includes(scope)) throw Error('scope 只支持 void / finished');
  if (!uploadDir) throw Error('缺少 uploadDir');
  const root = path.resolve(uploadDir);
  const errors = [];
  const allJobs = (db && db.jobs) || [];
  const hits = allJobs.filter((job) => matchesScope(job, scope));
  const targetIds = new Set(hits.map((job) => String(job.id)));
  const jobs = hits.map((job) => ({
    id: job.id,
    title: job.title || '',
    status: job.status,
    counts: countsOf(job),
    createdAt: job.createdAt || '',
  }));

  const files = new Map();
  const dirs = [];
  if (targetIds.size) {
    const before = collectUploadReferences(db, root);
    // 浅拷贝一份「删掉目标任务之后」的库，只换 jobs 数组，其它集合原样引用
    const remaining = Object.assign({}, db, { jobs: allJobs.filter((job) => !targetIds.has(String(job.id))) });
    const after = collectUploadReferences(remaining, root);
    const inventory = managedInventory(root, errors);

    for (const key of before) {
      if (after.has(key)) continue; // 还被别的记录引用，留着
      const item = inventory.get(key);
      if (item) { files.set(key, item); continue; }
      // 差集里有、但不在白名单清单里：要么文件已经不在了，要么命名不属于本系统
      if (fs.existsSync(key)) {
        errors.push({ path: path.relative(root, key), error: '不符合 upload-cleanup 管理的文件命名，已跳过' });
      }
    }

    // 目标任务自己的截图目录：目录内不再被引用的文件一并回收
    for (const job of hits) {
      const dirId = String(job.id);
      if (!MANAGED_JOB_DIR.test(dirId)) continue;
      const dir = path.join(root, dirId);
      let children;
      try { children = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
      dirs.push({ id: dirId, path: dir });
      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        const full = path.join(dir, child.name);
        if (!child.isFile()) continue;
        if (!MANAGED_SHOT.test(child.name)) {
          errors.push({ path: path.relative(root, full), error: '不符合 upload-cleanup 管理的截图命名，已跳过' });
          continue;
        }
        const key = norm(full);
        if (after.has(key) || files.has(key)) continue;
        try {
          const stat = fs.lstatSync(full);
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          files.set(key, { path: full, rel: path.relative(root, full), size: stat.size });
        } catch (e) {
          if (e.code !== 'ENOENT') errors.push({ path: path.relative(root, full), error: e.message });
        }
      }
    }
  }

  const list = Array.from(files.values()).sort((a, b) => (a.rel < b.rel ? -1 : 1));
  const bytes = list.reduce((sum, file) => sum + (file.size || 0), 0);
  return {
    scope,
    uploadDir: root,
    jobs,
    jobIds: jobs.map((job) => job.id),
    files: list,
    bytes,
    freedHuman: humanSize(bytes),
    dirs,
    errors,
  };
}

/**
 * 执行计划（会真删文件、真删任务记录）。
 * 删除前用最新 db 再核一次引用，避免计划生成之后又被别的记录引用上。
 * @param {{load:Function, deleteJobsByIds:Function}} store
 */
function applyPurge(store, plan) {
  if (!plan || !Array.isArray(plan.jobIds) || !plan.uploadDir) throw Error('清理计划无效');
  const root = path.resolve(plan.uploadDir);
  const result = { removedJobs: 0, removedFiles: 0, removedDirs: 0, freedBytes: 0, errors: [] };

  // 1) 任务记录：一次批量删除 = 一趟 splice + 一次落盘
  const liveIds = new Set(((store.load() || {}).jobs || []).map((job) => String(job.id)));
  const ids = plan.jobIds.filter((id) => liveIds.has(String(id)));
  if (ids.length) result.removedJobs = store.deleteJobsByIds(ids) || 0;

  // 2) 文件：先摘任务再删文件，这样「删之后」的引用集合已经是最终状态
  const liveRefs = collectUploadReferences(store.load(), root);
  for (const file of plan.files || []) {
    const target = path.resolve(root, file.path);
    const rel = path.relative(root, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      result.errors.push({ path: String(file.path), error: '文件不在上传目录内，已跳过' });
      continue;
    }
    if (!isManagedPath(root, target)) {
      result.errors.push({ path: rel, error: '不符合 upload-cleanup 管理的文件命名，已跳过' });
      continue;
    }
    const key = norm(target);
    if (liveRefs.has(key)) continue; // 计划生成后又被引用上了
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
      if (e.code !== 'ENOENT') result.errors.push({ path: rel, error: e.message });
    }
  }

  // 3) 目录：只删空目录（没删到的任务目录也一样，空了就顺带清掉）
  for (const dir of jobDirs(root)) {
    try {
      if (!fs.readdirSync(dir).length) { fs.rmdirSync(dir); result.removedDirs++; }
    } catch (e) {
      if (e.code === 'ENOTEMPTY' || e.code === 'ENOENT') continue;
      result.errors.push({ path: path.relative(root, dir), error: e.message });
    }
  }
  return result;
}

module.exports = { planPurge, applyPurge, humanSize, countsOf, isManagedPath, ACTIVE_STATUS, SCOPES };
