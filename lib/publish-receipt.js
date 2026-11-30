'use strict';

const { exactId, validUrl } = require('./work-record');
const FIELDS = {
  douyin: ['aweme_id', 'item_id'], xiaohongshu: ['id', 'note_id'], channels: ['objectId'],
  kuaishou: ['photoId', 'workId'], bilibili: ['bvid', 'aid'], weibo: ['idstr', 'id'],
  zhihu: ['id', 'token'], toutiao: ['item_id', 'group_id'], baijiahao: ['nid', 'article_id'],
  sohu: ['id'], yiche: ['newsId', 'videoId'], autohome: ['biz_id', 'global_id'],
  dongchedi: ['item_id', 'gid'], yidian: ['news_id', 'id'], qq: ['article_id'],
  wechat: ['msg_id'], netease: ['docid', 'id'], dayu: ['article_id', 'id'], xccqc: ['hid'],
};

function parse(platform, json) {
  if (!json || typeof json !== 'object' || json.success === false) return null;
  const codes = ['code', 'status_code', 'errCode', 'errno', 'ret'].filter(key => json[key] != null);
  if (!codes.length && json.success !== true && json.result !== 1) return null;
  const accepted = platform === 'sohu' ? [0, 2000000] : platform === 'xccqc' ? [10000, 10099, 10100] : [0, 200];
  if (codes.some(key => !accepted.includes(Number(json[key])))) return null;
  const data = json.data || json;
  const row = data.aweme || data.aweme_info || data.note || data;
  const ids = (FIELDS[platform] || []).map(key => exactId(row[key])).filter(Boolean);
  if (!ids.length) return null;
  const url = row.share_url || row.shareUrl || row.openUrl || '';
  return { publishId: ids[0], extIds: [...new Set(ids)], ...(validUrl(url) ? { shareUrl: url } : {}) };
}

function start(page, acc, job, item) {
  const pending = new Set();
  let armed = true;
  let accepting = true;
  const startedAt = Date.now();
  const allowed = new Set();
  const platform = require('./platforms').getPlatform(acc.platform);
  for (const value of [platform?.homeUrl, platform?.publish?.url]) {
    try { allowed.add(new URL(value).hostname); } catch { /* No browser publisher for this platform. */ }
  }
  if (acc.platform === 'xiaohongshu') allowed.add('edith.xiaohongshu.com');
  if (acc.platform === 'bilibili') allowed.add('member.bilibili.com');
  const onResponse = response => {
    if (!armed) return;
    let url;
    try { url = new URL(response.url()); } catch { return; }
    // Observe submission responses only during this item's click/settle window.
    // Upload, draft, validation and list responses cannot identify a publication.
    if (!allowed.has(url.hostname) || response.request?.().method?.() !== 'POST' ||
        !/(?:\/publish(?:\/|$)|\/submit(?:\/|$)|\/aweme\/create(?:_v2)?\/?$|\/note\/?$|\/add\/?$)/i.test(url.pathname) ||
        /draft|upload|cover|check|delete|remove|comment|topic|limit/i.test(url.pathname) ||
        response.status() < 200 || response.status() >= 300) return;
    const task = (async () => {
      const text = await response.text();
      if (text.length > 2 * 1024 * 1024) return;
      const receipt = parse(acc.platform, JSON.parse(text));
      if (!receipt || !accepting) return;
      const store = require('./store');
      const current = store.getJob(job.id)?.items?.find(row => row.accountId === item.accountId);
      if (!current || Date.parse(current.publishReceipt?.receivedAt) >= startedAt) return;
      store.updateJobItem(job.id, item.accountId, { publishReceipt: { ...receipt, receivedAt: new Date().toISOString() } });
      store.flush();
    })().catch(() => {}).finally(() => pending.delete(task));
    pending.add(task);
  };
  page.on('response', onResponse);
  return { async stop() {
    armed = false;
    page.off('response', onResponse);
    let timer;
    try { await Promise.race([Promise.allSettled([...pending]), new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
    finally { accepting = false; clearTimeout(timer); }
  } };
}

function track(job, item, opts) {
  if (job.mode !== 'submit') return;
  try {
    if (require('./auto-confirm').canVerify(item.platform)) require('./auto-confirm').register(job, item, opts);
    require('./auto-share').enqueue(job, item, opts);
  } catch (error) {
    console.error('[publish-query] 后台查询登记失败', job.id, item.accountId, error.message);
  }
}

module.exports = { start, parse, track };
