'use strict';

// Defensive parsing for the existing creator-list probe. Endpoint/field candidates
// are unchanged; these checks do not claim a logged-in platform verification.
function payload(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  for (const part of [json.data, json]) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    for (const key of part === json ? ['list'] : ['list', 'feed']) {
      if (Array.isArray(part[key])) return { part, rows: part[key] };
    }
  }
  return null;
}

function validShape(json) { return !!payload(json); }

function successful(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json) || json.success === false) return false;
  let positive = json.success === true;
  for (const key of ['result', 'code', 'status_code', 'errCode', 'err_code', 'error_code']) {
    if (json[key] === undefined) continue;
    const raw = json[key];
    if (!['number', 'string'].includes(typeof raw) || String(raw).trim() === '' || ![0, 1, 200].includes(Number(raw))) return false;
    positive = true;
  }
  return positive;
}

function validResponse(json) { return validShape(json) && successful(json); }

function confirmedEmpty(json) {
  const p = payload(json);
  if (!successful(json) || !p || p.rows.length !== 0) return false;
  for (const part of new Set([json, p.part])) {
    if (part.total === undefined) continue;
    if (!['number', 'string'].includes(typeof part.total) || String(part.total).trim() === '' || Number(part.total) !== 0) return false;
  }
  return true;
}

function exactId(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : '';
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]+$/.test(raw) || /^(?:0+|null|undefined)$/i.test(raw)) return '';
  return raw;
}

function timestamp(raw) {
  if (!['number', 'string'].includes(typeof raw) || String(raw).trim() === '') return null;
  const n = Number(raw), ms = n > 1e12 ? n : n * 1000;
  const date = Number.isFinite(ms) && ms > 0 ? new Date(ms) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function count(raw) {
  if (!['number', 'string'].includes(typeof raw)) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function parseContents(json) {
  const p = payload(json);
  if (!p || !successful(json)) return [];
  const seen = new Set();
  return p.rows.flatMap(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
    // 2026-11-06 实测：作品管理页列表条目用 workId（短码）+ title，
    // 老版本接口是 photoId + caption，两种都要认，否则整页解析成空
    const id = exactId(row.workId ?? row.photoId ?? row.id);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const text = typeof row.title === 'string' && row.title.trim()
      ? row.title
      : typeof row.caption === 'string' && row.caption.trim() ? row.caption : row.title;
    const title = typeof text === 'string' ? text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    const shareId = exactId(row.photoId ?? row.id) || '';
    return [{
      extId: id,
      title: title || '(无标题)',
      url: `https://www.kuaishou.com/short-video/${shareId || id}`,
      publishedAt: timestamp(row.uploadTime ?? row.timestamp ?? row.createTime),
      stats: {
        views: count(row.viewCount ?? row.playCount),
        likes: count(row.likeCount ?? row.realLikeCount),
        comments: count(row.commentCount),
        shares: count(row.shareCount ?? row.forwardCount),
      },
    }];
  });
}

module.exports = { validShape, validResponse, parseContents, confirmedEmpty };
