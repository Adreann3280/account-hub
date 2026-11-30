'use strict';
/**
 * 视频号「分享短链」获取
 *
 * 原理：视频号助手前端自带 getObjectShortLink，落到接口
 *   POST /cgi-bin/mmfinderassistant-bin/post/get_object_short_link
 *   body { exportId: objectId, nonceId: objectNonce, scene }
 *   resp { data: { shortUrl } }
 * 这里复用账号自己的浏览器环境（Cookie/UA/代理），等价于"在页面里点分享"，
 * 不依赖任何第三方解析服务，也不碰视频流鉴权。
 */

const store = require('./store');
const browser = require('./browser');
const { getPlatform } = require('./platforms');

const CGI = 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin';
const LIST_URL = CGI + '/post/post_list';
const SHORT_LINK_URL = CGI + '/post/get_object_short_link';
const REFERER = 'https://channels.weixin.qq.com/platform/post/list';

const UA_HEADERS = {
  'content-type': 'application/json',
  referer: REFERER,
  'accept-language': 'zh-CN,zh;q=0.9',
};

function queryRisk(response, json, text = '') {
  const risk = require('./collect-policy').riskResult(response.status(), json, text,
    typeof response.headers === 'function' ? response.headers()['retry-after'] : null);
  if (risk) require('./platform-risk').tripFromResult('channels', risk, 'share-link');
  return risk;
}

/**
 * 在作品列表里按 objectId 找 objectNonce（历史数据没有存 nonce 时用）
 * 列表按 lastBuffer 翻页，最多翻 maxPages 页。
 */
async function findNonce(ctx, objectId, maxPages = 4) {
  let lastBuff = '';
  for (let page = 0; page < maxPages; page++) {
    const res = await ctx.request.post(LIST_URL, {
      headers: UA_HEADERS,
      data: { currentTab: '', tocTab: '', pageSize: 100, lastBuff, scene: 1 },
      timeout: 20000,
    });
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      break;
    }
    const risk = queryRisk(res, json);
    if (risk) return { ...risk, objectNonce: '', item: null };
    const list = (json && json.data && (json.data.list || json.data.postList)) || [];
    if (!list.length) break;
    const hit = list.find((it) => String(it.objectId || it.id) === String(objectId));
    if (hit) return { objectNonce: hit.objectNonce || hit.nonceId || '', item: hit };
    const next = (json.data && (json.data.lastBuff || json.data.lastBuffer || json.data.last_buffer)) || '';
    if (json.data?.continueFlag === false || !next || next === lastBuff) break;
    lastBuff = next;
  }
  return { objectNonce: '', item: null };
}

/** 同一个请求：先走 context.request，被拒（300333）再退到页面内 fetch */
async function requestShortLink(ctx, page, payload) {
  const attempts = [];
  // 1) 上下文直连
  try {
    const r = await ctx.request.post(SHORT_LINK_URL, { headers: UA_HEADERS, data: payload, timeout: 20000 });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {}
    const risk = queryRisk(r, json, text);
    if (risk) return risk;
    if (json && json.data && json.data.shortUrl) {
      return { ok: true, shortUrl: json.data.shortUrl, via: 'context.request' };
    }
    attempts.push('context.request → ' + (json ? `code=${json.errCode} ${json.errMsg || ''}` : text.slice(0, 60)));
  } catch (e) {
    attempts.push('context.request → ' + e.message.slice(0, 60));
  }

  // 2) 页面内 fetch（同源、自带 Origin/Referer，最接近真人点击）
  if (page) {
    try {
      // This is our own lookup tab. Never navigate a user's retained editor.
      await page.goto(REFERER, { waitUntil: 'domcontentloaded', timeout: 30000 });
      const r = await page.evaluate(async ({ url, body }) => {
        const res = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, text: await res.text() };
      }, { url: SHORT_LINK_URL.replace('https://channels.weixin.qq.com', ''), body: payload });
      let json = null;
      try {
        json = JSON.parse(r.text);
      } catch (e) {}
      const risk = queryRisk({ status: () => r.status }, json, r.text);
      if (risk) return risk;
      if (json && json.data && json.data.shortUrl) {
        return { ok: true, shortUrl: json.data.shortUrl, via: 'page.fetch' };
      }
      attempts.push('page.fetch → ' + (json ? `code=${json.errCode} ${json.errMsg || ''}` : r.text.slice(0, 60)));
    } catch (e) {
      attempts.push('page.fetch → ' + e.message.slice(0, 60));
    }
  }

  return { ok: false, attempts };
}

/**
 * 取某个视频号作品的分享短链
 * @param {object} acc 账号
 * @param {object} opts { objectId, objectNonce?, scene? }
 */
async function getShareLink(acc, opts = {}) {
  const objectId = String(opts.objectId || '').trim();
  if (!objectId) return { ok: false, reason: '缺少作品 ID（objectId）' };
  if (acc.platform !== 'channels') return { ok: false, reason: '该功能目前只支持微信视频号' };
  const platformRisk = require('./platform-risk');
  if (platformRisk.blocked(acc.platform).blocked) return { ok: false, riskLimited: true, reason: platformRisk.describe(acc.platform) };

  const platform = getPlatform(acc.platform);
  const leaseApi = require('./account-lease');
  const borrowed = opts.lease?.accountId === acc.id && leaseApi.renew(opts.lease, 120000);
  let lease;
  let opened;
  try {
    lease = borrowed || await leaseApi.acquire(acc.id, { owner: 'share-link:' + acc.id, waitMs: 0, ttlMs: 120000, reason: '查询作品分享链接' });
    opened = await browser.open(acc, { headless: true, newPage: true,
      navigateIfReused: false, url: platform.homeUrl });
  } catch (e) {
    if (lease && !borrowed) leaseApi.release(lease);
    return { ok: false, retryable: !!e.isLeaseError, reason: '启动浏览器失败：' + e.message };
  }
  try {
    const ctx = opened.context;
    const page = opened.page || null;

    // 登录态：cookie 在但服务端可能已失效，所以以接口返回为准
    let nonce = String(opts.objectNonce || '').trim();
    if (!nonce) {
      const found = await findNonce(ctx, objectId);
      if (found.riskLimited) return found;
      nonce = found.objectNonce;
      if (!nonce && !found.item) {
        return { ok: false, reason: '在作品列表里没找到这个作品（可能已删除，或登录态失效）' };
      }
    }

    const scene = Number(opts.scene) || 40;
    const r = await requestShortLink(ctx, page, { exportId: objectId, nonceId: nonce, scene });
    if (r.riskLimited) return r;
    if (!r.ok) {
      const denied = (r.attempts || []).some((s) => s.includes('300333'));
      store.addLog(acc.id, 'share-link', `取分享链接失败 ${objectId}：${(r.attempts || []).join(' | ')}`, 'error');
      return {
        ok: false,
        needLogin: denied,
        reason: denied ? '视频号登录态已失效，请先在账号里重新扫码登录' : '平台未返回分享链接',
        attempts: r.attempts,
      };
    }

    store.addLog(acc.id, 'share-link', `取得分享链接 ${objectId} → ${r.shortUrl}`, 'success');
    return { ok: true, objectId, shortUrl: r.shortUrl, via: r.via, objectNonce: nonce };
  } catch (e) {
    return { ok: false, reason: '取分享链接异常：' + e.message };
  } finally {
    // Close only this lookup's page, never a newer session for the account.
    try {
      if (opened.page) await opened.page.close().catch(() => {});
      if (!opened.reused && opened.context.pages().length === 0) {
        await opened.context.close().catch(() => {});
      }
    } finally { if (!borrowed) leaseApi.release(lease); }
  }
}

module.exports = { getShareLink, findNonce };
