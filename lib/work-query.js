'use strict';

const { getPlatform } = require('./platforms');
const records = require('./work-record');
const { policy, abortable, boundedCleanup } = require('./collect-policy');
const cache = new Map();
const active = new Map();
const CACHE_MS = 30000;
const PAGE_ONLY = new Set(['wechat', 'netease', 'dayu']);

function canQuery(platform) {
  const adapter = require('./collect').ADAPTERS[platform];
  return platform === 'xccqc' || PAGE_ONLY.has(platform) || !!(adapter &&
    ((adapter.mode === 'page' && adapter.pageUrl && adapter.parse) || adapter.probes?.length));
}

function knownIds(state) {
  return [...new Set([state.publishedExtId, state.publishId, ...(state.extIds || [])].map(records.exactId).filter(Boolean))];
}

function matchesId(item, ids) {
  const aliases = [String(item.extId || ''), ...(item.extIds || [])];
  return ids.some(id => aliases.includes(id));
}

function sourceFor(platform, state) {
  const source = require('./collect').ADAPTERS[platform];
  const video = (state.contentType || 'video') === 'video';
  if (platform === 'yiche') return { ...source, pageUrls: [source.pageUrls[video ? 1 : 0]] };
  if (platform === 'dongchedi') return { ...source, probes: [source.probes[video ? 1 : 0]] };
  if (platform === 'bilibili' && video) return { ...source, probes: source.probes.map(p => ({ ...p,
    url: typeof p.url === 'function' ? (acc, pg) => p.url(acc, pg).replace('status=pubed', 'status=is_pubing,pubed,not_pubed') : p.url })) };
  if (platform === 'bilibili') return { probes: [{
    name: 'article/creative/article/list', pages: 10, pageSize: 1,
    url: (acc, pg) => 'https://api.bilibili.com/x/article/creative/article/list?group=0&pn=' + (pg + 1) + '&mobi_app=pc',
    headers: { referer: 'https://member.bilibili.com/' },
    validate: json => Number(json?.code) === 0 && Array.isArray(json?.artlist?.articles),
    listOf: json => json?.artlist?.articles,
    isEmpty: json => Number(json?.code) === 0 && json?.artlist?.articles?.length === 0,
    parse: json => (json.artlist?.articles || []).map(row => ({ extId: String(row.id), title: row.title,
      url: row.view_url || '', publishedAt: records.timestamp(row.ctime), stats: {} })),
  }] };
  if (platform === 'toutiao' && !video) {
    const p = source.probes[0];
    return { ...source, probes: [{ ...p, pages: 10, pageSize: 1,
      url: (acc, pg) => 'https://mp.toutiao.com/mp/agw/creator_center/list?type=2&status=8&size=20&mode=2&need_stat=true&app_id=1231&page_time=' +
        encodeURIComponent(JSON.stringify({ index: pg, time_stamp: '0' })),
      parse: json => p.parse(json).map(item => ({ ...item, url: 'https://www.toutiao.com/item/' + item.extId + '/' })),
    }] };
  }
  if (platform === 'kuaishou' && !video) return { ...source,
    match: /\/rest\/cp\/works\/(?:v\d+\/)?(?:video|atlas)\/.*(?:list|query)(?:[?#]|$)/,
  };
  return source;
}

async function nativeList(state, signal) {
  const api = require('./xccqc');
  const video = (state.contentType || 'video') === 'video';
  const items = [];
  for (let page = 1; page <= 10; page++) {
    signal.throwIfAborted();
    const result = await (video ? api.videoList : api.newsList)({ page, page_size: 20 });
    signal.throwIfAborted();
    for (const row of result.list) {
      const id = records.exactId(row.hid);
      if (!id) continue;
      const status = video ? ({ 3: 'published', 5: 'scheduled' })[row.status] : ({ 1: 'published', 3: 'scheduled' })[row.status];
      const url = row.share_url || row.shareUrl || '';
      items.push({ extId: id, title: row.title || '', publishedAt: records.timestamp(row.show_time || row.created_at || row.create_time),
        url: records.validUrl(url) ? url : '', platformStatus: status || 'submitted', stats: {} });
    }
    if (items.some(item => matchesId(item, knownIds(state))) || !result.list.length || items.length >= result.total) break;
  }
  return { items, observed: true, probes: [{ name: 'xccqc-list', ok: true, items: items.length }] };
}

function managerItems(platform, json, contentType = 'article') {
  const decode = value => {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
  };
  if (!json || json.success === false || (json.base_resp?.ret != null && Number(json.base_resp.ret) !== 0)) return [];
  if (['code', 'errno', 'ret'].some(key => json[key] != null && ![0, 1, 200].includes(Number(json[key])))) return [];
  const published = decode(json.publish_page);
  let rows = json.data?.list || json.data?.articles || json.list || published?.publish_list || [];
  if (!Array.isArray(rows)) return [];
  if (platform === 'wechat') rows = rows.flatMap(row => {
    const info = decode(row.publish_info) || row;
    return info.appmsgex || info.appmsg_info || [];
  });
  return rows.flatMap(row => {
    if (!row || typeof row !== 'object') return [];
    const id = records.exactId((contentType === 'video' ? row.skipId : row.articleId) || row.articleId || row.docid || row.article_id || row.appmsgid || row.id);
    if (!id || typeof row.title !== 'string' || !row.title.trim()) return [];
    let url = row.share_url || row.shareUrl || row.link || row.url || '';
    const state = platform === 'netease' ? ({ 1: 'reviewing', 2: 'rejected', 3: 'published', 4: 'reviewing', 8: 'scheduled' })[row.contentState] : '';
    if (!url && platform === 'netease' && state === 'published') url = contentType === 'video'
      ? 'https://www.163.com/v/video/' + id + '.html' : 'https://www.163.com/dy/article/' + id + '.html';
    return [{ extId: platform === 'wechat' ? id + '_' + (row.itemidx || 1) : id,
      extIds: [...new Set([id, row.articleId, row.skipId, row.docid].map(records.exactId).filter(Boolean))], title: row.title.trim(), url: records.validUrl(url) ? url : '',
      publishedAt: records.timestamp(row.publishTime || row.publish_time || row.update_time || row.create_time),
      ...(state ? { platformStatus: state } : {}),
      meta: { status: typeof row.status === 'string' ? row.status : '' }, stats: {} }];
  });
}

function linksFromRows(platform, rows) {
  const patterns = {
    wechat: /^https:\/\/mp\.weixin\.qq\.com\/s(?:\/|\?)/,
    netease: /^https:\/\/(?:www|c|m)\.163\.com\/(?:[^?#]*\/)?(?:article|dy\/article|video)\//,
    dayu: /^https:\/\/(?:mparticle\.uc\.cn\/article(?:[/?])|(?:www\.)?uc\.cn\/article\/)/,
  };
  return rows.filter(row => row.title && patterns[platform].test(row.url)).map(row => {
    const u = new URL(row.url);
    const id = (u.searchParams.get('mid') || u.searchParams.get('id') || u.pathname.split('/').filter(Boolean).pop() || '').replace(/\.html$/i, '');
    const date = row.text.match(/\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]+\d{1,2}:\d{2}(?::\d{2})?/);
    const status = row.text.match(/审核未通过|审核失败|审核中|已发布|已定时/);
    return { extId: platform === 'wechat' && u.searchParams.has('mid') ? id + '_' + (u.searchParams.get('idx') || 1) : records.exactId(id) || u.href,
      extIds: [id], title: row.title, url: u.href,
      publishedAt: records.timestamp(date?.[0]), meta: { status: status?.[0] || '' }, stats: {} };
  });
}


async function pageLinks(ctx, platform, signal, state) {
  let url = platform.contentUrl;
  if (platform.id === 'wechat') {
    const entry = require('./wechat-entry').resolveContentUrl(ctx);
    if (entry.requiresLogin) throw Object.assign(new Error(entry.reason), { retryable: true });
    url = entry.url;
  }
  const page = await ctx.newPage();
  const responses = [];
  const pending = new Set();
  let risk = null;
  const origin = new URL(platform.homeUrl).origin;
  const onResponse = res => {
    let target;
    try { target = new URL(res.url()); } catch { return; }
    if (target.origin !== origin || !/list|query|publish|getarticle/i.test(target.pathname)) return;
    const task = (async () => {
      const { riskResult } = require('./collect-policy');
      risk ||= riskResult(res.status(), null, '', res.headers()['retry-after']);
      if (risk || res.status() < 200 || res.status() >= 300) return;
      const json = await res.json();
      risk ||= riskResult(res.status(), json, '');
      if (!risk) responses.push(...managerItems(platform.id, json, state.contentType));
    })().catch(() => {}).finally(() => pending.delete(task));
    pending.add(task);
  };
  page.on('response', onResponse);
  const cancel = () => { boundedCleanup(() => page.close()); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3000);
    await abortable(Promise.allSettled([...pending]), signal);
    if (risk) {
      require('./platform-risk').tripFromResult(platform.id, risk, 'work-query');
      throw Object.assign(new Error(risk.reason), { retryable: true });
    }
    const links = [];
    for (let pg = 0; pg < 10; pg++) {
      signal.throwIfAborted();
      if (risk) throw Object.assign(new Error(risk.reason), { retryable: true });
      const rows = await page.evaluate(() => Array.from(document.querySelectorAll('a[href]')).map(a => {
        const row = a.closest('tr,article,li,[class*="item"],[class*="card"]');
        return { url: a.href, title: (a.getAttribute('title') || a.innerText || '').trim(),
          text: (row?.innerText || '').slice(0, 1000) };
      }));
      links.push(...linksFromRows(platform.id, rows));
      if ([...links, ...responses].some(item => matchesId(item, knownIds(state)))) break;
      if (typeof page.getByRole !== 'function') break;
      const next = page.getByRole('button', { name: /^(?:下一页|下页|Next)$/i }).first();
      if (!await next.isVisible().catch(() => false) || !await next.isEnabled().catch(() => false)) break;
      await next.click();
      await page.waitForTimeout(policy.pageGapMs);
      await abortable(Promise.allSettled([...pending]), signal);
    }
    const items = [...new Map([...links, ...responses].map(item => [item.extId, item])).values()];
    return { items, observed: items.length > 0, probes: [{ name: 'manager-links', ok: items.length > 0, items: items.length,
      reason: items.length ? '' : '管理页未提供可验证的作品链接记录' }] };
  } finally {
    page.off('response', onResponse);
    signal.removeEventListener('abort', cancel);
    await boundedCleanup(() => page.close());
  }
}

async function fetchList(acc, state) {
  const platform = getPlatform(acc.platform);
  if (!platform || !canQuery(acc.platform)) throw Object.assign(new Error('该平台未接入作品列表回查'), { permanent: true });
  const risk = require('./platform-risk');
  if (risk.blocked(acc.platform).blocked) throw Object.assign(new Error(risk.describe(acc.platform)), { retryable: true });
  const leaseApi = require('./account-lease');
  const borrowed = state.lease?.accountId === acc.id && leaseApi.renew(state.lease, 120000);
  const lease = borrowed || await leaseApi.acquire(acc.id, { owner: 'work-query:' + acc.id, waitMs: 0, ttlMs: 120000, reason: '作品状态与链接查询' })
    .catch(e => { throw Object.assign(e, { retryable: true }); });
  const controller = new AbortController();
  const signal = controller.signal;
  const timer = setTimeout(() => controller.abort(new Error('作品查询超时，稍后重试')), policy.timeoutMs);
  let opened;
  let cleanupTask;
  const cleanup = () => opened && (cleanupTask || (cleanupTask = (async () => {
    await boundedCleanup(() => opened.page.close());
    if (!opened.reused && opened.context.pages().length === 0) await boundedCleanup(() => opened.context.close());
  })()));
  try {
    if (acc.platform === 'xccqc') return await abortable(nativeList(state, signal), signal);
    const opening = require('./browser').open(acc, { headless: true, newPage: true, navigateIfReused: false,
      bringToFront: false, url: platform.homeUrl, signal }).then(async result => {
      opened = result;
      if (signal.aborted) await cleanup();
      return result;
    });
    await abortable(opening, signal);
    if (PAGE_ONLY.has(acc.platform)) return await abortable(pageLinks(opened.context, platform, signal, state), signal);
    const collector = require('./collect');
    const source = sourceFor(acc.platform, state);
    const ids = knownIds(state);
    const start = Date.parse(state.submittedAt);
    const window = ids.length || !Number.isFinite(start) ? undefined :
      { refreshScope: 'recent', since: start - 120000, until: Date.now() + 300000 };
    const opts = { stopWhen: items => ids.length > 0 && items.some(item => matchesId(item, ids)),
      preparePage: acc.platform === 'kuaishou' && (state.contentType || 'video') !== 'video' ? async page => {
        const tab = page.getByRole('tab', { name: /图文/ }).first();
        if (await tab.isVisible().catch(() => false)) await tab.click();
      } : null,
    };
    const probes = [];
    const items = new Map();
    let observed = false;
    if (source.mode === 'page') {
      const adapter = records.queryAdapter(acc.platform, source);
      const result = await abortable(collector.collectViaPage(opened.context, adapter, signal, window, opts), signal);
      if (result.risk) {
        risk.tripFromResult(acc.platform, result.risk, 'work-query');
        throw Object.assign(new Error(result.risk.reason), { retryable: true });
      }
      if (result.authFailed) throw Object.assign(new Error('平台作品管理页登录已失效'), { retryable: true });
      observed = result.hasListing || result.hasItems;
      (result.items || []).forEach(item => items.set(String(item.extId), item));
      probes.push({ name: 'page-list', ok: !!observed, items: items.size });
      // Signed page adapters use the platform's own requests throughout.
      return { items: [...items.values()], observed: !!observed, probes };
    }
    for (const p of source.probes || []) {
      const adapter = records.queryAdapter(acc.platform, p);
      const result = await abortable(collector.probeAll(opened.context, adapter, platform, signal, acc, window, opts), signal);
      probes.push({ name: p.name, ok: !!result.ok, items: result.items?.length || 0, reason: result.reason || result.note || '' });
      if (result.kind === 'risk') {
        risk.tripFromResult(acc.platform, result, 'work-query');
        throw Object.assign(new Error(result.reason), { retryable: true });
      }
      if (result.kind === 'auth') throw Object.assign(new Error(result.reason || '账号登录已失效'), { retryable: true });
      if (!result.ok) continue;
      observed = true;
      (result.items || []).forEach(item => items.set(String(item.extId), item));
      if (opts.stopWhen([...items.values()]) || !p.merge) break;
    }
    return { items: [...items.values()], observed, probes };
  } finally {
    clearTimeout(timer);
    controller.abort();
    try { await cleanup(); }
    finally { if (!borrowed) leaseApi.release(lease); }
  }
}

async function lookup(acc, state, claimedIds = new Set()) {
  const key = JSON.stringify([acc.id, acc.platform, state.queryKey || state.submittedAt, state.contentType || 'video']);
  let snapshot = cache.get(key);
  if (!snapshot || snapshot.until <= Date.now() || state.force ||
      (knownIds(state).some(id => !(snapshot.ids || []).includes(id)) && !snapshot.items.some(item => matchesId(item, knownIds(state))))) {
    let pending = active.get(key);
    if (!pending) {
      pending = fetchList(acc, state);
      active.set(key, pending);
    }
    try {
      const result = await pending;
      snapshot = { ...result, ids: knownIds(state), until: Date.now() + CACHE_MS };
      if (result.observed) {
        cache.delete(key);
        cache.set(key, snapshot);
        if (cache.size > 128) cache.delete(cache.keys().next().value);
      }
    } finally { if (active.get(key) === pending) active.delete(key); }
  }
  let content = require('./job-reconcile').matchContent(snapshot.items, state, claimedIds);
  if (content && !content.url && records.validUrl(state.shareUrl)) content = { ...content, url: state.shareUrl };
  return { content, observed: snapshot.observed, probes: snapshot.probes };
}

module.exports = { canQuery, lookup, knownIds, matchesId, sourceFor, managerItems, linksFromRows };
