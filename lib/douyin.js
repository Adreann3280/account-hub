'use strict';
// Observed on the logged-in creator content management page, 2026-11-02.
const WORK_LIST = 'https://creator.douyin.com/janus/douyin/creator/pc/work_list';
const REFERER = 'https://creator.douyin.com/creator-micro/content/manage';
function workListUrl(cursor = 0) {
  const p = new URLSearchParams({ status: '0', count: '12', max_cursor: String(cursor || 0), scene: 'star_atlas', device_platform: 'android', aid: '1128' });
  return WORK_LIST + '?' + p;
}
function payload(json) {
  if (!json || typeof json !== 'object') return null;
  for (const part of [json, json.data]) {
    if (part && (Array.isArray(part.aweme_list) || Array.isArray(part.item_list))) return part;
  }
  return null;
}
function list(json) { const p = payload(json); return p ? p.aweme_list || p.item_list : []; }
function validShape(json) { return !!payload(json); }
function confirmedEmpty(json) {
  const p = payload(json);
  return !!p && list(json).length === 0 && (p.total === 0 || p.has_more === false || p.has_more === 0);
}
function hasMore(json) { const p = payload(json); return !!p && (p.has_more === true || p.has_more === 1); }
function cursorOf(json) { const p = payload(json); return p && (p.max_cursor ?? p.cursor); }
function parseItems(json) {
  return list(json).flatMap(it => {
    const id = it.aweme_id_str || it.aweme_id || it.item_id_str || it.item_id;
    if (!id || (typeof id === 'number' && !Number.isSafeInteger(id))) return [];
    const st = it.statistics || it.stats || {};
    const timestamp = Number(it.create_time ?? it.publish_time);
    const ms = timestamp > 1e12 ? timestamp : timestamp * 1000;
    const date = Number.isFinite(ms) && ms > 0 ? new Date(ms) : null;
    const cover = it.Cover || (it.video || {}).cover || {};
    return [{ extId: String(id), title: it.desc || it.caption || it.title || it.item_title || '(无标题)',
      url: 'https://www.douyin.com/video/' + String(id),
      cover: (cover.url_list || [])[0] || '',
      publishedAt: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
      stats: { views: Number(st.play_count ?? st.play_cnt) || 0, likes: Number(st.digg_count) || 0,
        comments: Number(st.comment_count) || 0, shares: Number(st.share_count) || 0, favs: Number(st.collect_count) || 0 } }];
  });
}
module.exports = { WORK_LIST, REFERER, workListUrl, parseItems, validShape, confirmedEmpty, hasMore, cursorOf };
