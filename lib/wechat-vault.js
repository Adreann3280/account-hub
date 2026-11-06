'use strict';

/* ================= 微信快照库：单副本生命周期 =================
   采集产物（解密后的微信数据库快照）由 Python 技能写到私有目录，
   目录结构是「一次采集一个 uuid 目录」，旧代码从不回收 —— 实测 114 份 × 354MB ≈ 37.9GB。

   本模块只做一件事：保证 snapshots/ 下**稳态只剩最新一份**，且删除边界严格可控。

   存储布局（与 Python 侧、推送脚本的契约保持一致，不做任何改名）：
     %LOCALAPPDATA%\YichenWeChatVault\windows-live\
     ├─ latest.json               指针：{ snapshot: "<绝对路径>", status, source_id, ... }
     └─ snapshots\
        └─ <uuid v4>\             一次采集一个目录
           ├─ snapshot-manifest.json
           ├─ contact\contact.db  session\session.db  message\message_N.db ...
           └─ capture-failed.json （仅失败尝试才有）

   安全边界（宁可不删，也不误删）：
     1. 删除根固定为 ...\windows-live\snapshots，且只处理它的**直接子目录**
     2. 子目录名必须完全匹配 UUID v4 正则，其余（latest.json、临时目录、手工放的备份）一律不动
     3. lstat 必须是真目录，符号链接 / junction 一律跳过，不跟随
     4. realpath 必须仍在 snapshots 根之下，防越界
     5. 保留对象由 latest.json 决定；它缺失、越界、目录不存在、清单不完整时 → 整轮跳过
     6. 删不掉（被 sqlite 句柄占用等）只记为 skipped，不影响采集，下轮重试
*/

const fs = require('fs');
const os = require('os');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MANIFEST_NAME = 'snapshot-manifest.json';
const FAILED_NAME = 'capture-failed.json';
const LATEST_NAME = 'latest.json';

/** 允许用环境变量改根目录（测试与迁移用），默认与 Python 侧 private_root() 完全一致 */
function vaultRoot() {
  if (process.env.YICHEN_VAULT_DIR) return path.resolve(process.env.YICHEN_VAULT_DIR);
  const local = process.env.LOCALAPPDATA || '';
  if (!path.isAbsolute(local)) return null;
  return path.join(local, 'YichenWeChatVault', 'windows-live');
}

function snapshotsDir(root) {
  const base = root || vaultRoot();
  return base ? path.join(base, 'snapshots') : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

/** latest.json 是 Python 侧原子写入的指针，这里只读，绝不改写 */
function readLatest(root) {
  const base = root || vaultRoot();
  if (!base) return null;
  const file = path.join(base, LATEST_NAME);
  const data = readJson(file);
  if (!data || typeof data.snapshot !== 'string' || !data.snapshot) return null;
  return Object.assign({ _file: file }, data);
}

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    return null;
  }
}

/** 用 realpath 比较，避免大小写 / 短路径 / junction 造成的「看着在里面其实在外面」 */
function isInside(child, parent) {
  const a = realOrNull(child);
  const b = realOrNull(parent);
  if (!a || !b) return false;
  const rel = path.relative(b, a);
  if (!rel) return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function samePath(a, b) {
  const x = realOrNull(a);
  const y = realOrNull(b);
  if (x && y) return x.toLowerCase() === y.toLowerCase();
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/** 目录体积（只数普通文件，不跟随链接，出错就跳过该条目而不是整体失败） */
function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        total += fs.statSync(full).size;
      } catch (e) {}
    }
  }
  return total;
}

/** 判定一份快照是否「可用」：清单齐全、没有失败标记、清单里登记过的库文件都在 */
function inspect(dir) {
  const out = { ok: false, reason: '', snapshotId: '', capturedAt: '' };
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (e) {
    out.reason = '目录不可读';
    return out;
  }
  if (stat.isSymbolicLink()) {
    out.reason = '是链接，不处理';
    return out;
  }
  if (!stat.isDirectory()) {
    out.reason = '不是目录';
    return out;
  }
  if (fs.existsSync(path.join(dir, FAILED_NAME))) {
    out.reason = '本次采集未完成（有失败标记）';
    return out;
  }
  const manifest = readJson(path.join(dir, MANIFEST_NAME));
  if (!manifest) {
    out.reason = '缺少快照清单';
    return out;
  }
  const dbs = Array.isArray(manifest.databases) ? manifest.databases : [];
  if (!dbs.length) {
    out.reason = '清单里没有库记录';
    return out;
  }
  let missing = 0;
  for (const db of dbs) {
    const rel = db && db.database;
    if (!rel) continue;
    if (!fs.existsSync(path.join(dir, rel))) missing += 1;
  }
  if (missing) {
    out.reason = `清单登记的库里缺了 ${missing} 个文件`;
    return out;
  }
  out.ok = true;
  out.snapshotId = manifest.snapshot_id || path.basename(dir);
  out.capturedAt = manifest.captured_at || '';
  return out;
}

/** 列出 snapshots/ 下的候选（只认 UUID 直接子目录），顺带记下被忽略的条目 */
function list(root) {
  const dir = snapshotsDir(root);
  const result = { root: root || vaultRoot(), dir, entries: [], ignored: [] };
  if (!dir) {
    result.reason = '找不到本地数据目录（LOCALAPPDATA 未设置）';
    return result;
  }
  let items;
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    result.reason = e.code === 'ENOENT' ? '快照目录还不存在（没采集过）' : '快照目录不可读：' + e.message;
    return result;
  }
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (!item.isDirectory()) {
      result.ignored.push({ name: item.name, reason: '不是目录' });
      continue;
    }
    if (!UUID_RE.test(item.name)) {
      result.ignored.push({ name: item.name, reason: '不是采集产物命名（非 UUID）' });
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (e) {
      result.ignored.push({ name: item.name, reason: '读不到元信息' });
      continue;
    }
    if (stat.isSymbolicLink()) {
      result.ignored.push({ name: item.name, reason: '是符号链接' });
      continue;
    }
    if (!isInside(full, dir)) {
      result.ignored.push({ name: item.name, reason: '实际路径跑到了快照目录之外' });
      continue;
    }
    result.entries.push({ id: item.name, dir: full, mtimeMs: stat.mtimeMs });
  }
  return result;
}

/** 决定保留谁：只认 latest.json 指向且校验通过的那一份 */
function decideKeep(root, latest, entries) {
  if (!latest) return { keep: null, reason: 'latest.json 缺失或没有 snapshot 指针，先不清理' };
  const target = latest.snapshot;
  const dir = snapshotsDir(root);
  if (!isInside(target, dir)) return { keep: null, reason: 'latest.json 指向的路径不在快照目录内，先不清理' };
  const hit = entries.find((entry) => samePath(entry.dir, target));
  if (!hit) return { keep: null, reason: 'latest.json 指向的快照目录已不存在，先不清理' };
  const info = inspect(hit.dir);
  if (!info.ok) return { keep: null, reason: '最新快照本身不可用（' + info.reason + '），先不清理' };
  return { keep: hit, info };
}

/**
 * 清理旧快照，稳态只留 1 份。
 * apply=false 时只出计划不落刀（给 CLI 干跑、给迁移预览用）。
 * maxDelete>0 时单次最多处理这么多份，积压分批消化 —— 既避免一次性几十 GB 的删除风暴，
 * 也保证长驻服务里不会长时间卡在删除上。
 */
function prune(options = {}) {
  const root = options.root || vaultRoot();
  const apply = !!options.apply;
  const maxDelete = Number.isFinite(options.maxDelete) && options.maxDelete > 0 ? Math.floor(options.maxDelete) : 0;
  const scanned = list(root);
  const out = {
    applied: apply,
    root: scanned.root,
    dir: scanned.dir,
    total: scanned.entries.length,
    kept: null,
    deleted: [],
    skipped: [],
    ignored: scanned.ignored,
    freedBytes: 0,
    remaining: 0,
    blocked: '',
  };
  if (scanned.reason) {
    out.blocked = scanned.reason;
    return out;
  }
  if (!scanned.entries.length) return out;

  const latest = readLatest(root);
  const decision = decideKeep(root, latest, scanned.entries);
  if (!decision.keep) {
    out.blocked = decision.reason || '没有可确认的最新快照，先不清理';
    return out;
  }
  const keepDir = decision.keep.dir;
  out.kept = { id: decision.keep.id, dir: keepDir, capturedAt: decision.info.capturedAt };

  const candidates = scanned.entries.filter((entry) => !samePath(entry.dir, keepDir));
  let handled = 0;
  for (const entry of candidates) {
    if (maxDelete && handled >= maxDelete) break;
    const bytes = dirSize(entry.dir);
    handled += 1;
    if (!apply) {
      out.deleted.push({ id: entry.id, dir: entry.dir, bytes });
      out.freedBytes += bytes;
      continue;
    }
    try {
      fs.rmSync(entry.dir, { recursive: true, force: false, maxRetries: 3, retryDelay: 120 });
      out.deleted.push({ id: entry.id, dir: entry.dir, bytes });
      out.freedBytes += bytes;
    } catch (e) {
      // 文件被占用（比如推送脚本还开着 sqlite 句柄）就留到下一轮，绝不强删
      out.skipped.push({ id: entry.id, dir: entry.dir, bytes, reason: e.code || e.message });
    }
  }
  out.remaining = Math.max(0, candidates.length - handled);
  return out;
}

/* 统计带 5 分钟缓存：前端每 4 秒轮询一次状态，不能每次都去遍历几百个目录 */
let usageCache = { key: '', at: 0, value: null };

function usage(options = {}) {
  const root = vaultRoot();
  const scanned = list(root);
  const count = scanned.entries.length;
  const key = (scanned.dir || '') + '#' + count;
  const fresh = usageCache.value && usageCache.key === key && Date.now() - usageCache.at < 5 * 60000;
  if (!fresh) {
    let bytes = 0;
    for (const entry of scanned.entries) bytes += dirSize(entry.dir);
    usageCache = { key, at: Date.now(), value: { bytes, measuredAt: new Date().toISOString() } };
  }
  const latest = readLatest(root);
  let latestInfo = null;
  if (latest) {
    const hit = scanned.entries.find((entry) => samePath(entry.dir, latest.snapshot));
    latestInfo = {
      id: hit ? hit.id : '',
      path: latest.snapshot,
      present: !!hit,
      status: latest.status || '',
      sourceId: latest.source_id || '',
      capturedAt: (hit && inspect(hit.dir).capturedAt) || '',
    };
  }
  return {
    root: scanned.root,
    dir: scanned.dir,
    snapshots: count,
    bytes: usageCache.value.bytes,
    measuredAt: usageCache.value.measuredAt,
    latest: latestInfo,
    ignored: scanned.ignored.slice(0, 5),
    note: scanned.reason || '',
  };
}

/** 清理后让缓存失效，下次统计立刻反映真实值 */
function invalidate() {
  usageCache = { key: '', at: 0, value: null };
}

function formatBytes(n) {
  const size = Number(n) || 0;
  if (size < 1024) return size + ' B';
  if (size < 1024 ** 2) return (size / 1024).toFixed(1) + ' KB';
  if (size < 1024 ** 3) return (size / 1024 ** 2).toFixed(1) + ' MB';
  return (size / 1024 ** 3).toFixed(2) + ' GB';
}

module.exports = {
  UUID_RE,
  MANIFEST_NAME,
  FAILED_NAME,
  vaultRoot,
  snapshotsDir,
  readLatest,
  list,
  inspect,
  decideKeep,
  prune,
  usage,
  invalidate,
  dirSize,
  formatBytes,
};
