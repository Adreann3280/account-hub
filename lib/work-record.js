'use strict';

// Keep only work identifiers and work-state fields from platform responses.
const ID_FIELDS = ['id', 'idstr', 'note_id', 'aweme_id', 'aweme_id_str', 'item_id', 'item_id_str',
  'gid', 'bvid', 'aid', 'objectId', 'workId', 'photoId', 'article_id', 'nid', 'news_id',
  'newsId', 'videoId', 'biz_id', 'global_id', 'hid'];
const STATE_FIELDS = ['status', 'state', 'reviewState', 'review_state', 'reviewStatus', 'auditStatus',
  'audit_status', 'auditState', 'examineStatus', 'publishStatus', 'publish_status',
  'publicationStatus', 'checkState', 'checkSate', 'status_desc', 'status_name',
  'tab_status', 'permission_code', 'post_timing', 'schedule_post_time', 'status_value'];

function exactId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  return typeof value === 'string' && /^[\w:-]+$/.test(value) && !/^(?:0+|null|undefined|NaN)$/i.test(value) ? value : '';
}

function idsOf(row) {
  return [...new Set(ID_FIELDS.map(key => exactId(row?.[key])).filter(Boolean))];
}

function timestamp(value) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  let date;
  if (/^\d{9,14}$/.test(text)) date = new Date(Number(text) * (Number(text) > 1e12 ? 1 : 1000));
  else {
    const local = text.replace(' ', 'T');
    date = new Date(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(local)
      ? local + (local.length === 16 ? ':00' : '') + '+08:00' : text);
  }
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function validUrl(value) {
  try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password; }
  catch { return false; }
}

function statusOf(platform, row, responseUrl = '') {
  if (platform === 'xiaohongshu') {
    if (Number(row.permission_code) === 1) return 'submitted';
    if (row.post_timing === true || Number(row.tab_status) === 4) return 'scheduled';
    return ({ 1: 'published', 2: 'reviewing', 3: 'rejected' })[row.tab_status] || '';
  }
  if (platform === 'bilibili' && row.state != null) {
    if (Number(row.state) === 0) return 'published';
    if (/\/article\/creative\//.test(responseUrl)) return ({ '-4': 'rejected', '-30': 'reviewing', '-40': 'scheduled', '-16': 'rejected' })[row.state] || '';
    // Bilibili's other numeric states cover several processing and visibility states.
    return '';
  }
  if (platform === 'toutiao') return ({ 1: 'reviewing', 2: 'published', 3: 'rejected', 5: 'scheduled' })[row.status] || '';
  if (platform === 'baijiahao') return ({ publish: 'published', rejected: 'rejected', audit: 'reviewing', pre_publish: 'scheduled' })[row.status] || '';
  if (platform === 'qq') return ({ 1: 'published', 7: 'reviewing', 3: 'rejected', 4: 'scheduled' })[row.status] || '';
  if (platform === 'autohome') {
    if (Number(row.status) !== 2 && Date.parse(row.publish_timing) > Date.now()) return 'scheduled';
    return ({ 0: 'reviewing', 1: 'published', 2: 'rejected' })[row.status] || '';
  }
  if (platform === 'yidian') return ({ 1: 'reviewing', 2: 'published', 3: 'rejected', 4: 'reviewing', 5: 'reviewing', 6: 'scheduled', 7: 'published', 14: 'reviewing' })[row.status] || '';
  if (platform === 'douyin' && Number(row.status_value) === 144) return 'rejected';
  if (platform === 'sohu' && Number(row.status) === 4) return 'published';
  if (platform === 'yiche') {
    return String(/\/videolist(?:[?/#]|$)/.test(responseUrl) ? row.checkSate : row.publishStatus) ===
      (/\/videolist(?:[?/#]|$)/.test(responseUrl) ? '1' : '2') ? 'published' : '';
  }
  return '';
}

function enrich(platform, item, row, responseUrl = '') {
  const meta = Object.fromEntries(STATE_FIELDS.filter(key => ['string', 'number', 'boolean'].includes(typeof row?.[key]))
    .map(key => [key, row[key]]));
  const extIds = [...new Set([exactId(item.extId), ...idsOf(row)].filter(Boolean))];
  const state = statusOf(platform, row, responseUrl);
  const result = { ...item, extIds, meta, ...(state ? { platformStatus: state } : {}) };
  // Retain the platform's complete public URL, including share security parameters.
  const supplied = row.share_url || row.shareUrl || row.openUrl || row.view_url || row.pc_url || row.action_urls?.['2']?.share || row.url;
  if (validUrl(supplied) && !/\.(?:mp4|m3u8|jpe?g|png|webp)(?:[?#]|$)/i.test(supplied)) result.url = supplied;
  if (platform === 'yidian' && !result.url) {
    const id = exactId(row.newsId || row.news_id || row.data?.doc_id);
    if (id) result.url = 'https://www.yidianzixun.com/article/' + id;
  }
  if (platform === 'xiaohongshu') {
    const id = exactId(row.id || row.note_id);
    if (id) {
      const url = new URL('https://www.xiaohongshu.com/explore/' + id);
      if (row.xsec_token) {
        url.searchParams.set('xsec_token', row.xsec_token);
        url.searchParams.set('xsec_source', row.xsec_source || 'pc_creatormng');
      }
      result.url = url.href;
      result.publishedAt = timestamp(row.time ?? row.visible_time);
    }
    if (state === 'scheduled') result.url = '';
  }
  return result;
}

function parseItems(platform, adapter, json, url = '') {
  let rows = typeof adapter.listOf === 'function' ? adapter.listOf(json, url) : [];
  rows = Array.isArray(rows) ? rows : [];
  const byId = new Map();
  for (const outer of rows) {
    let row = outer?.Archive || outer?.article_attr || (platform === 'zhihu' ? outer?.data : outer);
    if (platform === 'zhihu' && row && Array.isArray(outer.status)) row = { ...row,
      reviewStatus: outer.status.length ? outer.status[0]?.status_type : 'published',
    };
    for (const id of idsOf(row)) byId.set(id, row);
    if (platform === 'zhihu' && exactId(row?.token)) byId.set(row.token, row);
  }
  return (adapter.parse(json, url) || []).flatMap(item => {
    const id = String(item.extId || '');
    const row = byId.get(id) || byId.get(id.replace(/^(?:video|article):/, ''));
    return row ? [enrich(platform, item, row, url)] : [];
  });
}

function queryAdapter(platform, source) {
  const adapter = { ...source };
  adapter.strictStatus = true;
  adapter.validate = json => {
    if (json?.success === false || (typeof source.validate === 'function' && !source.validate(json))) return false;
    const allowed = platform === 'sohu' ? [0, 1, 200, 2000000] : [0, 1, 200];
    const parts = [json, json?.response, json?.base_resp];
    return parts.every(part => ['code', 'status_code', 'errno', 'errCode', 'ret', 'returncode'].every(key =>
      part?.[key] == null || allowed.includes(Number(part[key]))));
  };
  // Collection intentionally shows published works. Verification must also see
  // accepted records still in review, using the same established row schemas.
  if (platform === 'sohu') {
    // Sohu retains a status=1 draft alongside the published status=4 work.
    // A matching draft cannot prove submission or compete with its publication.
    adapter.listOf = json => ['news', 'albums', 'videos', 'moments']
      .flatMap(key => Array.isArray(json?.data?.[key]) ? json.data[key] : [])
      .filter(row => row && Number(row.status) !== 1);
    adapter.parse = json => require('./sohu').parseContents(json, { includeUnpublished: true });
  }
  if (platform === 'yiche') {
    adapter.listOf = json => json?.data?.list;
    adapter.parse = (json, url) => require('./yiche').parseContents(json, url, { includeUnpublished: true });
  }
  const parser = { ...adapter };
  adapter.parse = (json, url) => adapter.validate(json) ? parseItems(platform, parser, json, url) : [];
  return adapter;
}

module.exports = { exactId, idsOf, timestamp, validUrl, enrich, parseItems, queryAdapter };
