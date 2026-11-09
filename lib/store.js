'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { accountDisplayName } = require('./account-name');
const distributionContent = require('./distribution-content');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.AH_DATA_DIR || path.join(ROOT, 'data');
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const EMPTY = { version: 1, accounts: [], contents: [], metrics: [], logs: [], jobs: [], ipLabels: {}, inbox: [], accountMerges: [] };

function ensureDirs() {
  for (const d of [DATA_DIR, PROFILES_DIR]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}

let db = null;
let saveTimer = null;
let dirty = false;
let lastSavedAt = null;
let lastError = null;
let recoveredFrom = null;
let distributionBackfilled = false;

function persistenceStatus() {
  return { loaded: !!db, dirty, pending: !!saveTimer, lastSavedAt,
    lastError: lastError ? { ...lastError } : null, recoveredFrom };
}

function reportPersistenceError(error, operation) {
  lastError = { code: error.code || 'STORE_WRITE_FAILED', message: error.message,
    at: new Date().toISOString(), operation };
  console.error('[store] ' + operation + ' 失败：' + error.message);
}

// Older databases may omit collections added in a later version. A present
// collection with the wrong type is corruption, not an empty collection.
function parseSnapshot(raw) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('数据文件必须是对象');
  if (!Array.isArray(parsed.accounts)) throw Error('数据文件缺少有效的账号列表');
  for (const [key, fallback] of Object.entries(EMPTY)) {
    if (!Object.hasOwn(parsed, key)) parsed[key] = Array.isArray(fallback) ? [] : typeof fallback === 'object' ? {} : fallback;
    else if (Array.isArray(fallback) && !Array.isArray(parsed[key])) throw Error('数据字段 ' + key + ' 必须是数组');
    else if (key === 'ipLabels' && (typeof parsed[key] !== 'object' || Array.isArray(parsed[key]))) throw Error('数据字段 ipLabels 必须是对象');
  }
  return parsed;
}

function writeStagingFile(filename, text) {
  const fd = fs.openSync(filename, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Both buffered saves and explicit flushes commit the same way. A failed
// write/rename leaves the current database and the last valid backup intact.
function writeSnapshot(snapshot, { recovering = false } = {}) {
  const text = JSON.stringify(snapshot, null, 2);
  parseSnapshot(text);
  const tmp = DB_FILE + (recovering ? '.restore.tmp' : '.tmp');
  writeStagingFile(tmp, text);
  if (!recovering && fs.existsSync(DB_FILE)) {
    const previous = fs.readFileSync(DB_FILE, 'utf8');
    parseSnapshot(previous); // Never replace a good backup with damaged bytes.
    writeStagingFile(DB_FILE + '.bak.tmp', previous);
    fs.renameSync(DB_FILE + '.bak.tmp', DB_FILE + '.bak');
  }
  fs.renameSync(tmp, DB_FILE);
  dirty = false;
  lastError = null;
  lastSavedAt = new Date().toISOString();
}

function load() {
  ensureDirs();
  if (db) return db;
  const candidates = [DB_FILE, DB_FILE + '.bak', DB_FILE + '.tmp'];
  let found = false;
  for (const filename of candidates) {
    if (!fs.existsSync(filename)) continue;
    found = true;
    let parsed;
    try {
      parsed = parseSnapshot(fs.readFileSync(filename, 'utf8'));
    } catch (e) {
      continue;
    }
    if (filename !== DB_FILE) {
      try {
        // Preserve the damaged primary before a validated recovery replaces it.
        if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_FILE + '.broken-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'));
        writeSnapshot(parsed, { recovering: true });
        recoveredFrom = path.basename(filename);
        console.warn('[store] 已从 ' + recoveredFrom + ' 恢复数据');
      } catch (error) {
        reportPersistenceError(error, 'load');
        throw error;
      }
    }
    db = parsed;
    lastError = null;
    return db;
  }
  if (found) {
    const error = new Error('数据文件损坏或无法读取，且没有有效备份；已保留原文件，请恢复备份后重启，不会创建空库覆盖');
    error.code = 'STORE_RECOVERY_REQUIRED';
    reportPersistenceError(error, 'load');
    throw error;
  }
  db = JSON.parse(JSON.stringify(EMPTY));
  return db;
}

function save() {
  // 合并短时间内的多次写入，避免频繁落盘
  if (!db) return;
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeSnapshot(db);
    } catch (e) {
      reportPersistenceError(e, 'save');
    }
  }, 120);
}

function flush() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  // 关键：没有 load 过就绝不动磁盘，否则会把 null 写进数据文件
  if (!db) return;
  dirty = true;
  try {
    writeSnapshot(db);
  } catch (e) {
    reportPersistenceError(e, 'flush');
    throw e;
  }
}

const id = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();

/* ---------------- accounts ---------------- */

function listAccounts() {
  return load().accounts.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

function getAccount(accId) {
  return load().accounts.find((a) => a.id === accId) || null;
}

function createAccount(input) {
  const d = load();
  const acc = {
    id: id('acc'),
    platform: input.platform,
    nickname: input.nickname,
    group: input.group || '默认分组',
    note: input.note || '',
    proxy: input.proxy && input.proxy.server ? input.proxy : null,
    ...(input.browserBinding ? { browserBinding: input.browserBinding } : {}),
    fingerprint: input.fingerprint,
    dataSource: 'none', // none | live | demo
    loginState: 'unknown', // unknown | logged_in | logged_out
    lastLoginCheckAt: null,
    lastOpenedAt: null,
    lastCollectAt: null,
    lastCollectResult: null,
    // 出口 IP（由 lib/ip.js 探测写入，也可手工覆盖）；同一 IP 的账号在前端归为一组
    egressIp: input.egressIp || null,
    egressIpAt: null,
    egressIpSource: null, // proxy | direct
    egressIpRegion: '',
    createdAt: now(),
  };
  d.accounts.unshift(acc);
  save();
  return acc;
}

function updateAccount(accId, patch) {
  const acc = getAccount(accId);
  if (!acc) return null;
  if (patch.platformProfile) {
    const profile = Object.assign({}, acc.platformProfile, patch.platformProfile);
    // A partial login probe must not erase a previously synced nickname.
    const name = String(patch.platformProfile.name || '').trim();
    profile.name = name || String((acc.platformProfile || {}).name || '').trim();
    // 头像同理：登录态探测只带远程地址（易车甚至带未替换的尺寸占位符），
    // 不能把已经下载到本地的 /avatars/... 覆盖掉，否则前端立刻变成裂图。
    const prevAvatar = String((acc.platformProfile || {}).avatar || '').trim();
    const nextAvatar = String(patch.platformProfile.avatar || '').trim();
    profile.avatar = !nextAvatar
      ? prevAvatar
      : prevAvatar.startsWith('/avatars/') && !nextAvatar.startsWith('/avatars/')
        ? prevAvatar
        : nextAvatar;
    patch = Object.assign({}, patch, { platformProfile: profile });
    if (profile.name) patch.nickname = profile.name;
  }
  Object.assign(acc, patch, { updatedAt: now() });
  save();
  return acc;
}

function platformAccountId(acc) {
  return String((acc && acc.platformProfile && acc.platformProfile.id) || '').trim();
}

function latestTime(a, b) {
  const av = Date.parse(a || '') || 0;
  const bv = Date.parse(b || '') || 0;
  return av >= bv ? a : b;
}

/** 合并账号本体，但始终保留先添加账号的内部 ID、指纹与浏览器目录。 */
function mergeAccountFields(keeper, source) {
  const oldProfile = keeper.platformProfile || {};
  const newProfile = source.platformProfile || {};
  if ((Date.parse(newProfile.at || '') || 0) >= (Date.parse(oldProfile.at || '') || 0)) {
    keeper.platformProfile = Object.assign({}, oldProfile, newProfile);
    if (!keeper.platformProfile.name && oldProfile.name) keeper.platformProfile.name = oldProfile.name;
    if (!keeper.platformProfile.avatar && oldProfile.avatar) keeper.platformProfile.avatar = oldProfile.avatar;
  }
  if (keeper.platformProfile && keeper.platformProfile.name) keeper.nickname = keeper.platformProfile.name;
  if ((!keeper.group || keeper.group === '默认分组') && source.group) keeper.group = source.group;
  if (!keeper.note && source.note) keeper.note = source.note;
  if (!keeper.proxy && source.proxy) keeper.proxy = source.proxy;
  for (const key of ['lastOpenedAt', 'lastCollectAt', 'lastLoginCheckAt', 'egressIpAt']) {
    keeper[key] = latestTime(keeper[key], source[key]) || null;
  }
  const latestLogin = latestTime(keeper.lastLoginCheckAt, source.lastLoginCheckAt) === source.lastLoginCheckAt ? source : keeper;
  keeper.loginState = latestLogin.loginState || keeper.loginState;
  keeper.loginReason = latestLogin.loginReason || keeper.loginReason || '';
  const latestCollect = latestTime(keeper.lastCollectAt, source.lastCollectAt) === source.lastCollectAt ? source : keeper;
  keeper.lastCollectResult = latestCollect.lastCollectResult || keeper.lastCollectResult || null;
  if (!keeper.egressIp && source.egressIp) {
    for (const key of ['egressIp', 'egressIpAt', 'egressIpSource', 'egressIpRegion']) keeper[key] = source[key];
  }
  const sourceRank = { none: 0, demo: 1, live: 2 };
  if ((sourceRank[source.dataSource] || 0) > (sourceRank[keeper.dataSource] || 0)) keeper.dataSource = source.dataSource;
  keeper.updatedAt = now();
}

function mergeShareLinks(keeperId, duplicateIds) {
  const file = path.join(DATA_DIR, 'share-links.json');
  if (!fs.existsSync(file)) return;
  try {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(rows)) return;
    const seen = new Map();
    const merged = [];
    for (const row of rows) {
      if (duplicateIds.has(row.accountId)) row.accountId = keeperId;
      const key = row.jobId + '|' + row.accountId;
      if (seen.has(key)) {
        const index = seen.get(key);
        const old = merged[index];
        const newest = (Date.parse(row.savedAt || '') || 0) > (Date.parse(old.savedAt || '') || 0) ? row : old;
        merged[index] = Object.assign({}, old, newest, { accountId: keeperId });
      } else {
        seen.set(key, merged.length);
        merged.push(row);
      }
    }
    fs.writeFileSync(file + '.tmp', JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(file + '.tmp', file);
  } catch (e) {
    console.error('[store] 分享链接合并失败', e.message);
  }
}

/**
 * 同平台 + 同平台账号 ID 只保留一个账号。
 * 保留最早添加的内部账号 ID，把其余记录及所有本地引用归并过去。
 */
function mergeDuplicateAccounts(accId) {
  const d = load();
  const current = getAccount(accId);
  const empty = { merged: false, account: current || null, mergedAccountIds: [], event: null };
  const externalId = platformAccountId(current);
  if (!current || !externalId) return empty;
  // An identity refresh must never silently switch a bound account back to a
  // different browser or local direct connection during automatic merging.
  const matches = d.accounts.filter((a) => a.platform === current.platform && platformAccountId(a) === externalId &&
    (a.browserBinding?.provider || '') === (current.browserBinding?.provider || '') &&
    (a.browserBinding?.profileId || '') === (current.browserBinding?.profileId || ''));
  if (matches.length < 2) return empty;
  matches.sort((a, b) => (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0) || String(a.id).localeCompare(String(b.id)));
  const keeper = matches[0];
  const duplicates = matches.slice(1);
  const duplicateIds = new Set(duplicates.map((a) => a.id));
  for (const source of duplicates) mergeAccountFields(keeper, source);

  for (const c of d.contents) if (duplicateIds.has(c.accountId)) c.accountId = keeper.id;
  const contentSeen = new Map();
  d.contents = d.contents.reduce((rows, c) => {
    if (c.accountId !== keeper.id) { rows.push(c); return rows; }
    const localKey = c.source === 'distribution' ? c.distributionJobId || c.id : c.title || c.id;
    const key = String(c.platform || keeper.platform) + '|' + String(c.extId || localKey);
    if (!contentSeen.has(key)) {
      contentSeen.set(key, rows.length);
      rows.push(c);
      return rows;
    }
    const index = contentSeen.get(key);
    const old = rows[index];
    const newest = (Date.parse(c.collectedAt || '') || 0) > (Date.parse(old.collectedAt || '') || 0) ? c : old;
    const oldest = newest === c ? old : c;
    const row = Object.assign({}, oldest, newest, { id: old.id, accountId: keeper.id });
    for (const key of ['shareUrl', 'url', 'cover', 'nonceId']) if (!row[key] && oldest[key]) row[key] = oldest[key];
    rows[index] = row;
    return rows;
  }, []);

  for (const m of d.metrics) if (duplicateIds.has(m.accountId)) m.accountId = keeper.id;
  const metricSeen = new Map();
  d.metrics = d.metrics.reduce((rows, m) => {
    if (m.accountId !== keeper.id) { rows.push(m); return rows; }
    const key = String(m.date || '');
    if (!metricSeen.has(key)) {
      metricSeen.set(key, rows.length);
      rows.push(m);
    } else {
      const index = metricSeen.get(key);
      rows[index] = Object.assign({}, m, rows[index], { accountId: keeper.id });
    }
    return rows;
  }, []);

  const statusRank = { pending: 0, skipped: 1, running: 2, failed: 3, need_confirm: 4, success: 5 };
  for (const job of d.jobs) {
    const items = [];
    const seen = new Map();
    for (const source of job.items || []) {
      const item = Object.assign({}, source);
      if (duplicateIds.has(item.accountId)) item.accountId = keeper.id;
      if (item.accountId !== keeper.id || !seen.has(keeper.id)) {
        if (item.accountId === keeper.id) seen.set(keeper.id, items.length);
        items.push(item);
        continue;
      }
      const index = seen.get(keeper.id);
      const old = items[index];
      const preferred = (statusRank[item.status] || 0) > (statusRank[old.status] || 0) ? item : old;
      const other = preferred === item ? old : item;
      items[index] = Object.assign({}, other, preferred, {
        accountId: keeper.id,
        at: latestTime(old.at, item.at),
        steps: (old.steps || []).concat(item.steps || []),
      });
      if (old.shareLink && old.shareLink.status === 'saved') items[index].shareLink = old.shareLink;
      if (item.shareLink && item.shareLink.status === 'saved') items[index].shareLink = item.shareLink;
    }
    job.items = items;
  }
  for (const item of d.inbox || []) {
    if (!Array.isArray(item.accountIds)) continue;
    item.accountIds = [...new Set(item.accountIds.map((id) => duplicateIds.has(id) ? keeper.id : id))];
  }
  for (const log of d.logs) if (duplicateIds.has(log.accountId)) log.accountId = keeper.id;
  d.accounts = d.accounts.filter((a) => !duplicateIds.has(a.id));
  mergeShareLinks(keeper.id, duplicateIds);

  const event = {
    id: id('mrg'),
    accountId: keeper.id,
    mergedAccountIds: Array.from(duplicateIds),
    platform: keeper.platform,
    platformAccountId: externalId,
    accountName: accountDisplayName(keeper),
    at: now(),
  };
  if (!Array.isArray(d.accountMerges)) d.accountMerges = [];
  d.accountMerges.unshift(event);
  if (d.accountMerges.length > 50) d.accountMerges.length = 50;
  d.logs.unshift({
    id: id('log'), accountId: keeper.id, action: 'account.merge',
    detail: `检测到重复账号（${externalId}），已自动合并 ${duplicateIds.size} 条重复记录`, level: 'info', at: now(),
  });
  save();
  return { merged: true, account: keeper, mergedAccountIds: event.mergedAccountIds, event };
}

function listAccountMergeEvents(limit = 20) {
  return (load().accountMerges || []).slice(0, Math.max(0, Number(limit) || 20));
}

function deleteAccount(accId) {
  const d = load();
  const i = d.accounts.findIndex((a) => a.id === accId);
  if (i < 0) return false;
  const removed = d.accounts[i];
  d.accounts.splice(i, 1);
  d.contents = d.contents.filter((c) => c.accountId !== accId);
  d.metrics = d.metrics.filter((m) => m.accountId !== accId);
  // 任务历史不能跟着删——「这条内容曾经发给谁、成没成」是已经发生的事实。
  // 但保留裸 accountId 会让前端查不到账号、渲染成空白（线上已积累 15 处），
  // 所以在这里打标记 + 补昵称/平台快照，让历史条目自解释。
  for (const job of d.jobs || []) {
    for (const item of job.items || []) {
      if (item.accountId !== accId) continue;
      item.accountDeleted = true;
      if (!item.accountName) item.accountName = removed.nickname || '';
      if (!item.platform) item.platform = removed.platform || '';
    }
  }
  save();
  return true;
}

function profileDir(accId) {
  return path.join(PROFILES_DIR, accId);
}

function removeProfileDir(accId) {
  const dir = profileDir(accId);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

/* ---------------- contents ---------------- */

function beijingDateStart(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const utc = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== value) return null;
  return utc - 8 * 3600000;
}

function publishedTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  // Legacy platform collectors sometimes return a local date/time without a
  // zone. Interpret those values in Beijing, independent of the server's TZ.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return beijingDateStart(value) ?? NaN;
  const local = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(value);
  return Date.parse(local ? value.replace(' ', 'T') + '+08:00' : value);
}

function listContents(filter = {}) {
  const d = load();
  backfillDistributionContents(d);
  const kw = (filter.q || '').trim().toLowerCase();
  const accMap = new Map(d.accounts.map((a) => [a.id, a]));
  let rows = d.contents.map((c) => {
    const a = accMap.get(c.accountId);
    return Object.assign({}, c, {
      accountName: accountDisplayName(a),
      accountGroup: a ? a.group : '',
      platform: c.platform || (a ? a.platform : ''),
    });
  });

  if (filter.accountId) rows = rows.filter((r) => r.accountId === filter.accountId);
  if (filter.platform) rows = rows.filter((r) => r.platform === filter.platform);
  const from = beijingDateStart(filter.from);
  const to = beijingDateStart(filter.to);
  if (from !== null) rows = rows.filter((r) => publishedTimestamp(r.publishedAt || r.uploadedAt) >= from);
  // Half-open intervals include the final millisecond and exclude next midnight.
  if (to !== null) rows = rows.filter((r) => publishedTimestamp(r.publishedAt || r.uploadedAt) < to + 86400000);
  if (kw) {
    rows = rows.filter((r) =>
      [r.title, r.accountName, r.accountGroup, r.platform].join(' ').toLowerCase().includes(kw)
    );
  }
  rows.sort((a, b) => (publishedTimestamp(b.publishedAt || b.uploadedAt) || 0) - (publishedTimestamp(a.publishedAt || a.uploadedAt) || 0));
  return rows;
}

/** 按 accountId+platform+外部ID 去重写入 */
function upsertContents(accountId, platform, items, source) {
  const d = load();
  let added = 0;
  let updated = 0;
  for (const it of items) {
    const extId = String(it.extId || it.title);
    const exist = d.contents.find(
      (c) => c.accountId === accountId && c.platform === platform && c.extId === extId
    ) || (source !== 'demo' && distributionContent.findCollectedMatch(d.contents, accountId, platform, it, items));
    const row = {
      accountId,
      platform,
      extId,
      title: it.title,
      url: it.url || exist && exist.url || '',
      cover: it.cover || exist && exist.cover || '',
      publishedAt: it.publishedAt || exist && exist.publishedAt || now(),
      stats: { ...(exist && exist.stats || {}), ...(it.stats || {}) },
      source: source || 'live',
      collectedAt: now(),
    };
    // 视频号等平台需要 objectNonce 才能换分享短链，采集时顺手存下来
    if (it.nonceId) row.nonceId = String(it.nonceId);
    if (it.shareUrl) row.shareUrl = String(it.shareUrl);
    if (exist && exist.distributionJobId) row.publicationStatus = 'published';
    if (exist) {
      Object.assign(exist, row);
      updated++;
    } else {
      d.contents.push(Object.assign({ id: id('cnt') }, row));
      added++;
    }
  }
  save();
  return { added, updated, total: items.length };
}

function deleteContentsBySource(accountId, source) {
  const d = load();
  const before = d.contents.length;
  d.contents = d.contents.filter((c) => !(c.accountId === accountId && c.source === source));
  save();
  return before - d.contents.length;
}

/** Remove absent works only from an authoritative, completed refresh window. */
function reconcileContents(accountId, platform, observedItems, options = {}) {
  const window = options.window;
  if (options.complete !== true || !Array.isArray(observedItems) ||
      !window || !['recent', 'all'].includes(window.refreshScope)) return { removed: 0 };
  if (observedItems.some(item => !item || typeof item !== 'object' ||
      !String(item.extId || item.title || '').trim())) return { removed: 0 };
  const recent = window.refreshScope === 'recent';
  if (recent && (!Number.isFinite(window.since) || !Number.isFinite(window.until) ||
      window.since >= window.until)) return { removed: 0 };
  const started = publishedTimestamp(options.startedAt || window.startedAt);
  // The snapshot cannot disprove a work created while its request was running.
  if (!Number.isFinite(started)) return { removed: 0 };
  const d = load();
  backfillDistributionContents(d);
  const observedIds = new Set(observedItems.map(item => String(item.extId || item.title || '')).filter(Boolean));
  const title = value => String(value || '').replace(/\s+/g, ' ').trim();
  const removedRows = [];
  d.contents = d.contents.filter(row => {
    if (row.accountId !== accountId || row.platform !== platform || row.source === 'demo' ||
        row.contentType && row.contentType !== 'video') return true;
    const timestamp = publishedTimestamp(row.publishedAt || row.uploadedAt);
    if (recent && (!Number.isFinite(timestamp) || timestamp < window.since || timestamp >= window.until)) return true;
    if (['createdAt', 'updatedAt', 'collectedAt', 'uploadedAt', 'publishedAt']
      .some(key => publishedTimestamp(row[key]) > started)) return true;
    if (row.extId && observedIds.has(String(row.extId))) return true;
    if (!row.extId && observedItems.some(item => title(row.title) && title(row.title) === title(item.title) &&
        (!Number.isFinite(publishedTimestamp(item.publishedAt)) || !Number.isFinite(timestamp) ||
          distributionContent.samePublication(row, item)))) return true;
    // Account refresh and distribution may overlap. A work being actively
    // uploaded/submitted has no stable absence evidence yet.
    const jobIds = new Set([row.distributionJobId, ...(row.distributionJobIds || [])].filter(Boolean));
    if (d.jobs.some(job => jobIds.has(job.id) && (job.status === 'running' ||
        (job.items || []).some(item => item.accountId === accountId && item.status === 'running')))) return true;
    removedRows.push(row);
    return false;
  });
  if (removedRows.length) {
    const removedAt = now();
    const jobIds = new Set(removedRows.flatMap(row => [row.distributionJobId, ...(row.distributionJobIds || [])]).filter(Boolean));
    // Legacy backfill and late task status updates must not resurrect a record
    // whose corresponding platform work was confirmed absent.
    for (const job of d.jobs) if (jobIds.has(job.id)) {
      for (const item of job.items || []) if (item.accountId === accountId) item.contentRemovedAt = removedAt;
    }
    save();
  }
  return { removed: removedRows.length };
}

/* ---------------- daily metrics ---------------- */

function upsertMetrics(accountId, points) {
  const d = load();
  for (const p of points) {
    const exist = d.metrics.find((m) => m.accountId === accountId && m.date === p.date);
    if (exist) Object.assign(exist, p);
    else d.metrics.push(Object.assign({ accountId }, p));
  }
  save();
}

function listMetrics(filter = {}) {
  const d = load();
  let rows = d.metrics;
  if (filter.accountId) rows = rows.filter((m) => m.accountId === filter.accountId);
  if (filter.from) rows = rows.filter((m) => m.date >= filter.from);
  if (filter.to) rows = rows.filter((m) => m.date <= filter.to);
  return rows.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
}

function replaceMetrics(accountId, points) {
  const d = load();
  d.metrics = d.metrics.filter((m) => m.accountId !== accountId);
  for (const p of points) d.metrics.push(Object.assign({ accountId }, p));
  save();
}

/* ---------------- logs ---------------- */

function addLog(accountId, action, detail, level = 'info') {
  const d = load();
  d.logs.unshift({ id: id('log'), accountId, action, detail, level, at: now() });
  if (d.logs.length > 500) d.logs.length = 500;
  save();
}

function listLogs(limit = 60) {
  return load().logs.slice(0, limit);
}

/* ---------------- aggregate ---------------- */

function accountSummary(accId) {
  const d = load();
  const rows = d.contents.filter((c) => c.accountId === accId &&
    (c.source !== 'distribution' || ['published', 'reviewing'].includes(c.publicationStatus)));
  const sum = (k) => rows.reduce((s, r) => s + (Number(r.stats && r.stats[k]) || 0), 0);
  let metrics = d.metrics.filter((m) => m.accountId === accId);

  // 真实采集没有日粒度序列时，用作品按发布日兜底，避免"有作品但近 7 日全 0"
  if (!metrics.length && rows.length) {
    const byDay = new Map();
    for (const r of rows) {
      const day = String(r.publishedAt || '').slice(0, 10);
      if (!day) continue;
      const cur = byDay.get(day) || { date: day, views: 0, fans: 0 };
      cur.views += Number(r.stats && r.stats.views) || 0;
      byDay.set(day, cur);
    }
    metrics = Array.from(byDay.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  // 按"日历 7 天"取，而不是"最后 7 条记录"——后者在低更新频率账号上会严重虚高
  const dayStr = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const d7 = dayStr(6);
  const d14 = dayStr(13);
  const win7 = metrics.filter((m) => m.date >= d7);
  const winPrev = metrics.filter((m) => m.date >= d14 && m.date < d7);
  const s7 = win7.reduce((s, m) => s + (m.views || 0), 0);
  const sPrev = winPrev.reduce((s, m) => s + (m.views || 0), 0);
  return {
    accountId: accId,
    postCount: rows.length,
    views: sum('views'),
    likes: sum('likes'),
    comments: sum('comments'),
    shares: sum('shares'),
    fans: sum('fans'),
    views7d: s7,
    viewsTrend: sPrev ? Math.round(((s7 - sPrev) / sPrev) * 1000) / 10 : null,
    fans7d: win7.reduce((s, m) => s + (m.fans || 0), 0),
    lastPublishedAt: rows.length ? rows.map((r) => r.publishedAt).sort().pop() : null,
  };
}

/* ---------------- 分发任务（一键分发） ---------------- */

/**
 * job 结构：
 * { id, title, mode:'preview'|'fill'|'submit', status, createdAt, finishedAt,
 *   content:{ title, desc, topics:[], video:{name,sizeMB,path}, cover:{name,sizeMB,path} },
 *   items:[{ accountId, accountName, platform, platformName, status, message,
 *            steps:[{name,ok,detail}], screenshot, at }] }
 */
function createJob(job) {
  const d = load();
  const row = Object.assign(
    {
      id: id('job'),
      status: 'pending',
      createdAt: now(),
      finishedAt: null,
      // 定时发布：ISO 字符串；null 表示立即执行。显式给默认值，保证字段形状稳定
      scheduledAt: null,
      // 同步计划路径开关。默认 true：发布走 lib/platform-sync.js 的编排
      // （不同平台并行、同平台严格逐个）；显式传 false 才会走旧的整批并发路径。
      nativeSyncEnabled: true,
      items: [],
    },
    job
  );
  // Object.assign 会把显式的 undefined 一起拷过来，这里再兜一次
  if (row.nativeSyncEnabled === undefined) row.nativeSyncEnabled = true;
  d.jobs.unshift(row);
  let history = 0;
  d.jobs = d.jobs.filter(j => !isFinishedHistory(j) || ++history <= 100);
  save();
  return row;
}

function isFinishedHistory(job) {
  if (!job || !['finished', 'failed', 'success', 'cancelled', 'canceled', 'skipped'].includes(job.status)) return false;
  // A finished runner may still have human confirmation or background work.
  return !(job.items || []).some(item =>
    ['pending', 'queued', 'running', 'scheduled', 'need_confirm'].includes(item.status) ||
    item.autoConfirm?.status === 'pending' || ['pending', 'retrying'].includes(item.shareLink?.status));
}

function getJob(jobId) {
  return load().jobs.find((j) => j.id === jobId) || null;
}

function listJobs(limit = 20) {
  return load()
    .jobs.slice(0, limit)
    .map((j) => {
      const items = j.items || [];
      const counts = { total: items.length, success: 0, failed: 0, pending: 0, need_confirm: 0, skipped: 0, auto_confirm: 0, paused: 0 };
      items.forEach((it) => {
        if (it.status === 'success') counts.success++;
        else if (it.status === 'need_confirm') {
          counts.need_confirm++;
          // 其中还在等后台核验的单独计数：列表页要显示"核验中"，不然用户以为还要自己动手
          if (it.autoConfirm && it.autoConfirm.status === 'pending') counts.auto_confirm++;
        }
        else if (it.status === 'failed') counts.failed++;
        else if (it.status === 'skipped') counts.skipped++;
        // 停在分步断点上的单独计数：它不是失败，也不该并进 pending（任务并没有在跑）
        else if (it.status === 'paused') counts.paused++;
        // 只有真正在执行/排队的才算 pending；
        // 早期版本把 skipped 也塞进 pending，会让已结束的任务永远显示"还在跑"
        else if (it.status === 'pending' || it.status === 'running') counts.pending++;
      });
      return {
        id: j.id,
        title: j.title,
        mode: j.mode,
        status: j.status,
        createdAt: j.createdAt,
        finishedAt: j.finishedAt,
        content: { title: j.content && j.content.title, video: j.content && j.content.video },
        counts,
      };
    });
}

function updateJob(jobId, patch) {
  const j = getJob(jobId);
  if (!j) return null;
  Object.assign(j, patch);
  save();
  return j;
}

/**
 * 删掉一条分发任务记录。
 * 只摘历史记录本身：账号、操作日志、平台上已发布的作品都不动。
 * 找不到返回 null，调用方据此回 404。
 */
function deleteJob(jobId) {
  const d = load();
  const jobs = d.jobs || [];
  const idx = jobs.findIndex((j) => j && j.id === jobId);
  if (idx < 0) return null;
  const [removed] = jobs.splice(idx, 1);
  d.jobs = jobs;
  save();
  return removed;
}

/** 执行中/排队中的任务状态：批量清理时必须保留，避免引擎还在回写的记录被摘掉。
 *  paused（停在分步断点上等人）也算"没结束"：它的浏览器窗口还开着，
 *  被别人当成已结束任务清掉，用户就再也找不到那条"停在第 7 步"的证据了。 */
const ACTIVE_JOB_STATUS = ['pending', 'queued', 'running', 'scheduled', 'paused'];

/**
 * 批量删除指定 id 的任务记录：一趟 splice + 一次 save。
 * 逐条调 deleteJob 会触发 N 次落盘请求，清几十条历史任务时没必要。
 * 返回真正删掉的条数（不存在的 id 直接忽略）。
 */
function deleteJobsByIds(jobIds) {
  const d = load();
  const want = new Set((jobIds || []).map((x) => String(x)));
  if (!want.size) return 0;
  const jobs = d.jobs || [];
  const before = jobs.length;
  for (let i = jobs.length - 1; i >= 0; i--) {
    if (jobs[i] && want.has(String(jobs[i].id))) jobs.splice(i, 1);
  }
  d.jobs = jobs;
  const removed = before - jobs.length;
  if (removed) save();
  return removed;
}

/** 批量清掉"已结束"的任务（含之前报错残留的 preview/fill 记录），返回删除条数 */
function deleteFinishedJobs() {
  const d = load();
  const before = (d.jobs || []).length;
  d.jobs = (d.jobs || []).filter((j) => j && ACTIVE_JOB_STATUS.includes(j.status));
  const removed = before - d.jobs.length;
  if (removed) save();
  return removed;
}

function updateJobItem(jobId, accountId, patch) {
  const j = getJob(jobId);
  if (!j) return null;
  const it = j.items.find((x) => x.accountId === accountId);
  if (!it) return null;
  Object.assign(it, patch, { at: now() });
  if (['videoUpload', 'status', 'publishedExtId', 'extId', 'shareUrl', 'platformStatus'].some(key => Object.hasOwn(patch, key))) {
    registerDistributionContent(load(), j, it);
  }
  save();
  return it;
}

function registerDistributionContent(data, job, item) {
  const account = data.accounts.find(value => value.id === item.accountId);
  try {
    return distributionContent.registerContent(data.contents, job, item, account, {
      now: now(), makeId: () => id('cnt'), uploadDir: path.join(DATA_DIR, 'uploads'),
    });
  } catch (error) {
    // Content registration must not change a completed platform upload into a
    // failed task or prevent its actual upload state from being persisted.
    console.error('[store] 分发内容登记失败', job.id, item.accountId, error.message);
    return false;
  }
}

function backfillDistributionContents(data) {
  if (distributionBackfilled) return;
  let changed = false;
  for (const job of data.jobs || []) {
    for (const item of job.items || []) changed = registerDistributionContent(data, job, item) || changed;
  }
  distributionBackfilled = true;
  if (changed) save();
}

/* ---------------- 定时 / 排期发布 ---------------- */

/**
 * 把 scheduledAt 解析成 Date。
 * 值可能来自前端表单（ISO 字符串）、也可能缺失/被手工改坏，
 * 解析不出来一律返回 null——调用方据此跳过，绝不让一条脏数据把整批捞取搞崩。
 */
function parseScheduledAt(v) {
  if (v == null || v === '') return null;
  const t = new Date(v);
  return isNaN(t.getTime()) ? null : t;
}

/**
 * 取出到点的定时任务：status === 'scheduled' 且 scheduledAt <= now。
 * 按 scheduledAt 升序（先到期的先跑），最多 50 条，防止一次 tick 打爆浏览器。
 * @param {Date} nowAt 判定基准时间，默认当前时刻（测试可注入固定时间）
 */
function listDueJobs(nowAt = new Date()) {
  const base = nowAt instanceof Date && !isNaN(nowAt.getTime()) ? nowAt : new Date();
  const rows = [];
  for (const j of load().jobs) {
    if (!j || j.status !== 'scheduled') continue;
    const t = parseScheduledAt(j.scheduledAt);
    if (!t) continue; // 时间非法：忽略，等下一个人工修
    if (t.getTime() > base.getTime()) continue; // 还没到点
    rows.push({ job: j, at: t.getTime() });
  }
  rows.sort((a, b) => a.at - b.at);
  return rows.slice(0, 50).map((r) => r.job);
}

/** 排队中的定时任务数量（前端「队列中 N 个」） */
function countScheduled() {
  return load().jobs.filter((j) => j && j.status === 'scheduled').length;
}

/** 读 IP 备注表：{ [ip]: '公司出口' } */
function getIpLabels() {
  const d = load();
  return d.ipLabels || {};
}

/* ---------------- inbox：微信转来的待发布内容 ---------------- */

const INBOX_STATUS = ['pending', 'editing', 'submitted', 'discarded'];

function listInbox(filter = {}) {
  const d = load();
  let rows = (d.inbox || []).slice();
  if (filter.status) {
    const want = String(filter.status).split(',').map((s) => s.trim()).filter(Boolean);
    rows = rows.filter((x) => want.indexOf(x.status) >= 0);
  }
  if (filter.sourceChat) rows = rows.filter((x) => x.sourceChat === filter.sourceChat);
  // 待处理的排前面，其余按收取时间倒序
  rows.sort((a, b) => {
    const pa = a.status === 'pending' || a.status === 'editing' ? 0 : 1;
    const pb = b.status === 'pending' || b.status === 'editing' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.createdAt < b.createdAt ? 1 : -1;
  });
  return filter.limit ? rows.slice(0, filter.limit) : rows;
}

function getInboxItem(itemId) {
  return (load().inbox || []).find((x) => x.id === itemId) || null;
}

/** 同一会话的同一条微信消息只收一次 */
function findInboxItem(sourceChatHash, sourceMsgId) {
  if (!sourceMsgId) return null;
  return (load().inbox || []).find(
    (x) => x.sourceMsgId === sourceMsgId && (!sourceChatHash || x.sourceChatHash === sourceChatHash)
  ) || null;
}

function createInboxItem(input) {
  const d = load();
  if (!d.inbox) d.inbox = [];
  const item = {
    id: id('inb'),
    status: INBOX_STATUS.indexOf(input.status) >= 0 ? input.status : 'pending',
    source: input.source || 'wechat',
    sourceChat: input.sourceChat || '',
    sourceChatHash: input.sourceChatHash || '',
    sourceMsgId: input.sourceMsgId || '',
    receivedAt: input.receivedAt || now(),
    contentType: input.contentType || 'video',
    title: input.title || '',
    desc: input.desc || '',
    articleBlocks: Array.isArray(input.articleBlocks) ? input.articleBlocks : null,
    topics: Array.isArray(input.topics) ? input.topics : [],
    video: input.video || null,
    cover: input.cover || null,
    images: Array.isArray(input.images) ? input.images : [],
    messageText: input.messageText || '',
    links: Array.isArray(input.links) ? input.links : [],
    accountIds: Array.isArray(input.accountIds) ? input.accountIds : [],
    note: input.note || '',
    // 附件没落盘时记下的线索（体积/时长），供后台自动补抓用
    mediaHint: input.mediaHint && typeof input.mediaHint === 'object' ? input.mediaHint : {},
    jobId: null,
    createdAt: now(),
    updatedAt: now(),
  };
  d.inbox.unshift(item);
  save();
  return item;
}

function updateInboxItem(itemId, patch = {}) {
  const d = load();
  const item = (d.inbox || []).find((x) => x.id === itemId);
  if (!item) return null;
  const allowed = ['status', 'contentType', 'title', 'desc', 'topics', 'accountIds', 'note', 'jobId', 'cover', 'video', 'images', 'links', 'mediaHint', 'articleBlocks'];
  for (const k of allowed) {
    if (patch[k] === undefined) continue;
    if (k === 'status') {
      if (INBOX_STATUS.indexOf(patch.status) >= 0) item.status = patch.status;
      continue;
    }
    item[k] = patch[k];
  }
  item.updatedAt = now();
  save();
  return item;
}

function deleteInboxItem(itemId) {
  const d = load();
  const before = (d.inbox || []).length;
  d.inbox = (d.inbox || []).filter((x) => x.id !== itemId);
  if (d.inbox.length === before) return false;
  save();
  return true;
}

/**
 * 批量删除收件箱条目：一趟 filter + 一次 save。
 * 逐条调 deleteInboxItem 会触发 N 次落盘请求，清理冗余素材时没必要。
 * 返回真正删掉的条数（不存在的 id 直接忽略）。
 */
function deleteInboxItems(itemIds) {
  const d = load();
  const want = new Set((itemIds || []).map((x) => String(x)));
  if (!want.size) return 0;
  const inbox = d.inbox || [];
  const before = inbox.length;
  d.inbox = inbox.filter((x) => !(x && want.has(String(x.id))));
  const removed = before - d.inbox.length;
  if (removed) save();
  return removed;
}

module.exports = {
  DATA_DIR,
  PROFILES_DIR,
  DB_FILE,
  load,
  save,
  flush,
  persistenceStatus,
  listAccounts,
  getAccount,
  createAccount,
  updateAccount,
  mergeDuplicateAccounts,
  listAccountMergeEvents,
  deleteAccount,
  profileDir,
  removeProfileDir,
  listContents,
  upsertContents,
  deleteContentsBySource,
  reconcileContents,
  upsertMetrics,
  replaceMetrics,
  listMetrics,
  addLog,
  listLogs,
  accountSummary,
  createJob,
  getJob,
  listJobs,
  updateJob,
  updateJobItem,
  deleteJob,
  deleteJobsByIds,
  deleteFinishedJobs,
  ACTIVE_JOB_STATUS,
  listDueJobs,
  countScheduled,
  getIpLabels,
  listInbox,
  getInboxItem,
  findInboxItem,
  createInboxItem,
  updateInboxItem,
  deleteInboxItem,
  deleteInboxItems,
};
