'use strict';

// Fields and public links follow the official creator content-list component.
// Read only published rows. Missing/changed schemas never become fake content.
function parseContents(json, responseUrl = '', opts = {}) {
  if (String(json?.status) !== '1' || !Array.isArray(json?.data?.list)) return [];
  const video = /\/videolist(?:[?/#]|$)/.test(responseUrl);
  return json.data.list.filter(row => row && typeof row === 'object' &&
    (opts.includeUnpublished || String(video ? row.checkSate : row.publishStatus) === (video ? '1' : '2')) &&
    /^\d+$/.test(String(video ? row.videoId : row.newsId)) && typeof row.title === 'string' && row.title.trim()
  ).map(row => {
    const id = String(video ? row.videoId : row.newsId);
    const text = String(video ? row.createTime || '' : row.publishTime || '').trim();
    const time = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(text) ? new Date(text.replace(' ', 'T') + (text.length === 16 ? ':00' : '') + '+08:00') : new Date(text);
    const count = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
    let url = `https://news.yiche.com/hao/wenzhang/${id}/`;
    if (video) url = Number(row.sourceType) === 2 ? `https://v.yiche.com/vplay/${id}.html` : Number(row.sourceType) === 4 ? `https://vc.yiche.com/vplay/${id}.html` : '';
    return {
      extId: (video ? 'video:' : 'article:') + id,
      title: row.title.replace(/\[_LinkTopic:(.*?),\d+,\d+\]/g, '#$1# ').replace(/<[^>]*>/g, '').trim(),
      url, publishedAt: Number.isNaN(time.getTime()) ? null : time.toISOString(),
      stats: { views: count(video ? row.playCount : row.pv), likes: count(row.supportCount), comments: count(row.commentCount), shares: 0, favs: 0 },
    };
  });
}
// Matches the request envelope used by the official creator frontend (module 57).
// This public client signature is not a login credential; cookies remain in the account context.
function loginBody(now = Date.now()) {
  const cid = 500, ver = '1.0.0', t = Math.floor(now / 1000), param = {};
  const sign = require('node:crypto').createHash('md5')
    .update(`cid=${cid};param=${JSON.stringify(param)};ver=${ver};t=${t};6AC46B43FC8DCD6E49F66F6C016F393F`).digest('hex');
  return { cid, ver, uid: '', t, sign, param };
}
function parseLogin(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (String(json.status) === '10002') return { verdict: 'out' };
  if (String(json.status) !== '1' || json.success === false) return null;
  const data = json.data;
  const name = data && typeof data.mediaName === 'string' ? data.mediaName.trim() : '';
  if (!name) return null;
  return { verdict: 'in', profile: { name, id: '', avatar: typeof data.avator === 'string' ? data.avator : '' } };
}
module.exports = { parseContents, loginBody, parseLogin };
