'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const POLICY = Object.freeze({ intervalHours: 1, duplicateGraceMinutes: 10, orphanRetentionHours: 24 });
const norm = value => path.resolve(value).toLowerCase();
const managedRoot = /^(?:\d{13}-[a-f0-9]{8}|resized-[a-f0-9-]{36})\.[a-z0-9]{1,12}$/i;
const managedJob = /^job_[a-f0-9]+$/i;
const managedShot = /^acc_[a-f0-9]+\.png$/i;

// Includes every database section, original images, cover variants, history and
// nested task steps. The database's media paths are not limited to one schema.
function collectUploadReferences(db, uploadDir) {
  const refs = new Set(), todo = [db], seen = new Set();
  while (todo.length) {
    const value = todo.pop();
    if (typeof value === 'string') {
      let text = value.replace(/\\/g, '/');
      try { text = decodeURIComponent(text); } catch (_) {}
      const re = /(?:^|[\s"'(]|\/)(?:data\/)?uploads\/([^\s"'<>?#)]+)/gi;
      for (const match of text.matchAll(re)) {
        const relative = match[1].replace(/[;,]+$/, '');
        const file = path.resolve(uploadDir, relative);
        const rel = path.relative(path.resolve(uploadDir), file);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) refs.add(norm(file));
      }
    } else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value); todo.push(...Object.values(value));
    }
  }
  return refs;
}

function createUploadCleanup({ store, uploadDir = path.join(store.DATA_DIR, 'uploads'), isBusy = () => false, now = Date.now,
  stateFile = path.join(store.DATA_DIR, 'upload-cleanup.json'), startupDelayMs = 5000 } = {}) {
  const root = path.resolve(uploadDir), hashes = new Map();
  let timer, startup, task, lastInventory = { bytes: 0, files: 0, referencedBytes: 0, referencedFiles: 0 };
  let state = { enabled: true, totals: { deletedFiles: 0, freedBytes: 0 }, lastRun: null };
  if (fs.existsSync(stateFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (typeof saved.enabled !== 'boolean') throw Error('清理设置无效');
      if (saved.totals && (!Number.isFinite(saved.totals.deletedFiles) || saved.totals.deletedFiles < 0 ||
        !Number.isFinite(saved.totals.freedBytes) || saved.totals.freedBytes < 0)) throw Error('清理统计无效');
      state = { ...state, ...saved };
    } catch (_) { state.enabled = false; state.lastRun = { at: new Date(now()).toISOString(), skipped: true, reason: '清理设置无法读取，已暂停自动清理' }; }
  }
  const persist = () => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(stateFile + '.tmp', stateFile);
  };
  const fingerprint = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
  function assertRoot() {
    if (!fs.existsSync(root)) return false;
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || norm(fs.realpathSync(root)) !== norm(root)) throw Error('上传目录不是允许清理的本机实体目录');
    return true;
  }
  function safeStat(file) {
    assertRoot();
    const rel = path.relative(root, path.resolve(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('文件不在上传目录内');
    const parent = path.dirname(file), parentStat = fs.lstatSync(parent);
    if (parentStat.isSymbolicLink() || norm(fs.realpathSync(parent)) !== norm(parent)) throw Error('文件父目录包含链接');
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || norm(fs.realpathSync(file)) !== norm(file)) throw Error('不是可清理的实体文件');
    return stat;
  }
  async function inventory() {
    const files = [];
    if (!assertRoot()) { lastInventory = { bytes: 0, files: 0, referencedBytes: 0, referencedFiles: 0 }; return files; }
    const dirs = [root];
    while (dirs.length) {
      const dir = dirs.pop();
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (dir === root && managedJob.test(entry.name)) dirs.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const s = safeStat(full);
          files.push({ path: full, key: norm(full), size: s.size, stamp: fingerprint(s),
            ageMs: now() - Math.max(s.mtimeMs, s.birthtimeMs || 0, s.ctimeMs || 0),
            managed: dir === root ? managedRoot.test(entry.name) : managedShot.test(entry.name) });
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
    }
    const refs = collectUploadReferences(store.load(), root);
    lastInventory = { bytes: 0, files: files.length, referencedBytes: 0, referencedFiles: 0 };
    for (const f of files) {
      lastInventory.bytes += f.size;
      if (refs.has(f.key)) { lastInventory.referencedBytes += f.size; lastInventory.referencedFiles++; }
    }
    const present = new Set(files.map(file => file.key));
    for (const key of hashes.keys()) if (!present.has(key)) hashes.delete(key);
    return files;
  }
  async function hashFile(file, shouldStop = isBusy) {
    if (hashes.get(file.key)?.stamp === file.stamp) return hashes.get(file.key).hash;
    if (fingerprint(safeStat(file.path)) !== file.stamp) throw Error('文件在检查期间发生变化');
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file.path)) {
      if (shouldStop()) throw Error('清理已暂停，稍后重试');
      hash.update(chunk);
    }
    if (fingerprint(safeStat(file.path)) !== file.stamp) throw Error('文件在检查期间发生变化');
    const digest = hash.digest('hex');
    hashes.set(file.key, { stamp: file.stamp, hash: digest });
    return digest;
  }
  async function execute({ dryRun = false, automatic = false } = {}) {
    const result = { at: new Date(now()).toISOString(), deletedFiles: 0, freedBytes: 0, duplicateFiles: 0,
      orphanFiles: 0, candidateFiles: 0, candidateBytes: 0, dryRun, errors: [] };
    const shouldStop = () => isBusy() || (automatic && !state.enabled);
    if (shouldStop()) return { ...result, skipped: true, reason: '自动清理已关闭，或正在接收素材/执行任务，稍后重试' };
    const files = await inventory(), refs = collectUploadReferences(store.load(), root), candidates = new Map();
    for (const f of files) {
      if (f.managed && !refs.has(f.key) && f.ageMs >= POLICY.orphanRetentionHours * 3600000) candidates.set(f.key, { file: f, reason: 'orphan' });
    }
    const bySize = new Map();
    for (const f of files) { if (!bySize.has(f.size)) bySize.set(f.size, []); bySize.get(f.size).push(f); }
    for (const group of bySize.values()) {
      if (group.length < 2 || !group.some(f => f.managed && !refs.has(f.key) && !candidates.has(f.key) && f.ageMs >= POLICY.duplicateGraceMinutes * 60000)) continue;
      const byHash = new Map();
      for (const f of group) {
        if (shouldStop()) return { ...result, skipped: true, reason: '清理已暂停，稍后重试' };
        try { const digest = await hashFile(f, shouldStop); if (!byHash.has(digest)) byHash.set(digest, []); byHash.get(digest).push(f); }
        catch (error) { result.errors.push({ file: path.relative(root, f.path), error: error.message }); }
      }
      for (const same of byHash.values()) {
        if (same.length < 2) continue;
        // Retain all referenced files; otherwise retain one latest copy for the
        // grace period. Old, fully orphaned groups may expire after 24 hours.
        const keeper = same.find(f => refs.has(f.key) || !f.managed) || same.slice().sort((a, b) => a.ageMs - b.ageMs)[0];
        for (const f of same) {
          if (f !== keeper && f.managed && !refs.has(f.key) && f.ageMs >= POLICY.duplicateGraceMinutes * 60000 && !candidates.has(f.key)) {
            candidates.set(f.key, { file: f, reason: 'duplicate', keeper });
          }
        }
      }
    }
    for (const { file: f, reason, keeper } of candidates.values()) {
      if (shouldStop()) { result.skipped = true; result.reason = '开始接收素材/执行任务或关闭自动清理，剩余清理已暂停'; break; }
      try {
        // No await between final live-reference/identity checks and unlink.
        const liveRefs = collectUploadReferences(store.load(), root);
        if (liveRefs.has(f.key) || fingerprint(safeStat(f.path)) !== f.stamp) continue;
        if (reason === 'duplicate' && fingerprint(safeStat(keeper.path)) !== keeper.stamp) continue;
        const current = safeStat(f.path), age = now() - Math.max(current.mtimeMs, current.birthtimeMs || 0, current.ctimeMs || 0);
        if (current.nlink > 1) continue;
        if (age < (reason === 'duplicate' ? POLICY.duplicateGraceMinutes * 60000 : POLICY.orphanRetentionHours * 3600000)) continue;
        result.candidateFiles++; result.candidateBytes += f.size;
        if (dryRun) continue;
        fs.unlinkSync(f.path); hashes.delete(f.key);
        result.deletedFiles++; result.freedBytes += f.size;
        result[reason === 'duplicate' ? 'duplicateFiles' : 'orphanFiles']++;
      } catch (error) {
        if (/SAFE_DELETE_|safe-delete/i.test(error.message || '')) {
          state.enabled = false;
          result.skipped = true;
          result.reason = '系统删除保护要求确认，自动清理已暂停；请确认后再启用';
          result.errors.push({ file: path.relative(root, f.path), error: result.reason });
          break;
        }
        if (error.code !== 'ENOENT') result.errors.push({ file: path.relative(root, f.path), error: error.message });
      }
    }
    if (!dryRun) {
      state.totals.deletedFiles += result.deletedFiles; state.totals.freedBytes += result.freedBytes;
      try { await inventory(); } catch (error) { result.errors.push({ error: '清理后统计失败：' + error.message }); }
    }
    return result;
  }
  async function status() {
    if (!task) await inventory();
    return { ok: true, revision: 2, enabled: state.enabled, policy: POLICY, running: !!task, lastRun: state.lastRun,
      totals: { ...state.totals }, usage: { ...lastInventory } };
  }
  function run(options = {}) {
    if (task) return task;
    task = Promise.resolve().then(() => execute(options)).catch(error => ({ at: new Date(now()).toISOString(),
      deletedFiles: 0, freedBytes: 0, errors: [{ error: error.message }], skipped: true, reason: '清理未完成：' + error.message }))
      .then(result => {
        if (!options.dryRun) { state.lastRun = result; persist(); }
        return result;
      }).finally(() => { task = null; });
    return task;
  }
  function configure({ enabled }) {
    if (typeof enabled !== 'boolean') throw Error('enabled 必须是布尔值');
    state.enabled = enabled; persist();
  }
  function start() {
    if (timer) return;
    const tick = () => { if (state.enabled) run({ automatic: true }).catch(error => console.error('[upload-cleanup]', error.message)); };
    timer = setInterval(tick, POLICY.intervalHours * 3600000); timer.unref?.();
    startup = setTimeout(tick, startupDelayMs); startup.unref?.();
  }
  function stop() { clearInterval(timer); clearTimeout(startup); timer = null; }
  return { run, status, configure, start, stop, references: () => collectUploadReferences(store.load(), root) };
}

module.exports = { createUploadCleanup, collectUploadReferences, POLICY };
