'use strict';
/**
 * 腾讯文档同步（本地侧）
 *
 * 这里只做两件事：
 *   1. 记录「用户关闭了控制台页面」这个时刻（closedAt）——这就是归档时机
 *   2. 把已发布成功、已取到分享链接的作品，整理成待同步的行
 *
 * 真正的写云端由 scripts/sync-tencent-docs.js 执行（需要宿主注入的腾讯文档票据，
 * 本地服务拿不到，所以不在这里调网络）。
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');

const STATE_FILE = path.join(store.DATA_DIR, 'tencent-sync.json');

const DOC = {
  fileId: 'TstppGulKkOV',
  sheetId: 'BB08J2',
  url: 'https://docs.qq.com/sheet/DVHN0cHBHdWxLa09W',
  title: '视频发布记录-AccountHub',
};

function readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return Object.assign(defaultState(), raw, { doc: DOC });
  } catch (e) {
    return defaultState();
  }
}

function defaultState() {
  return { doc: DOC, closedAt: null, lastSyncAt: null, lastResult: null, syncedKeys: [], nextRow: 1 };
}

function saveState(s) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(Object.assign({}, s, { doc: DOC }), null, 2));
}

const validUrl = (s) => {
  try {
    return ['http:', 'https:'].includes(new URL(s).protocol);
  } catch (e) {
    return false;
  }
};

/** 本地时区的 YYYY-MM-DD HH:mm:ss */
function fmt(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 取该平台实际发布的文案：有分平台 override 就用 override */
function textFor(content, platformId) {
  const c = content || {};
  const ov = (c.overrides && c.overrides[platformId]) || {};
  const title = String(ov.title || c.title || '').trim();
  const desc = String(ov.desc || c.desc || '').trim();
  const parts = [];
  if (title && desc && !desc.startsWith(title)) parts.push(title);
  if (desc) parts.push(desc);
  else if (title) parts.push(title);
  return parts.join('\n').trim();
}

/**
 * 已发布的视频作品 → 待同步行。
 * 判定依据：任务为 submit 模式，且该账号条目上的 shareLink.status === 'saved'
 * （auto-share 只在确认提交成功后登记，取到链接才算 saved）。
 */
function buildRows() {
  const db = store.load() || {};
  const jobs = db.jobs || [];
  const contents = db.contents || [];
  const byExt = new Map();
  for (const c of contents) byExt.set(`${c.accountId}|${c.extId}`, c);

  const rows = [];
  const seen = new Set();
  for (const job of jobs || []) {
    if (!job || job.mode !== 'submit') continue;
    const ct = job.contentType || (job.content && job.content.contentType) || 'video';
    if (ct !== 'video') continue;
    for (const item of job.items || []) {
      const sl = item.shareLink;
      if (!sl || sl.status !== 'saved') continue;
      const link = item.shareUrl || (sl && sl.shareUrl) || '';
      if (!validUrl(link)) continue;
      const extId = String(item.publishedExtId || (sl && sl.extId) || '');
      const key = `${item.accountId}|${extId || link}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const content = byExt.get(`${item.accountId}|${extId}`) || {};
      const publishedAt = content.publishedAt || (sl && sl.savedAt) || item.at || job.finishedAt || job.createdAt;
      rows.push({
        key,
        jobId: job.id,
        accountId: item.accountId,
        account: item.accountName || '',
        platform: item.platformName || item.platform || '',
        text: textFor(job.content, item.platform),
        link,
        extId,
        publishedAt,
        when: fmt(publishedAt),
      });
    }
  }
  // 按发布时间正序，表格看起来符合直觉
  rows.sort((a, b) => String(a.publishedAt).localeCompare(String(b.publishedAt)));
  return rows;
}

/** 关闭控制台页面时调用：记下归档时刻 */
function markClosed(at) {
  const s = readState();
  s.closedAt = new Date(at || Date.now()).toISOString();
  saveState(s);
  return s.closedAt;
}

function status() {
  const s = readState();
  const rows = buildRows();
  const synced = new Set(s.syncedKeys || []);
  const pending = rows.filter((r) => !synced.has(r.key));
  return {
    doc: DOC,
    closedAt: s.closedAt,
    lastSyncAt: s.lastSyncAt,
    lastResult: s.lastResult,
    total: rows.length,
    syncedCount: rows.length - pending.length,
    pendingCount: pending.length,
  };
}

module.exports = { DOC, STATE_FILE, readState, saveState, buildRows, markClosed, status, fmt, textFor };
