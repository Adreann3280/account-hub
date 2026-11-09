'use strict';
/**
 * 出口 IP 探测与分组
 *
 * 分组规则：按同名账号跨平台归组；出口 IP 仅记录真实探测结果
 *  - 出口 IP = 该账号实际访问外网时，对方看到的公网 IP
 *  - 账号配了代理 → 通过该代理请求回显服务，得到代理出口 IP（source: proxy）
 *  - 没配代理   → 直连，等于本机出口 IP（source: direct）
 *  - 没探测过   → 出口 IP 留空，不会编造 IP
 *
 * 探测用 Playwright 的 APIRequestContext（不启动浏览器），几百毫秒就能出结果；
 * 代理参数与 lib/browser.js 保持一致，保证"探测到的 IP"就是"浏览器真正走的 IP"。
 */

const { request } = require('playwright-core');

// 回显服务：第一个还能顺带拿到归属地
const ENDPOINTS = [
  { url: 'https://myip.ipip.net/', kind: 'text' },
  { url: 'https://api.ipify.org?format=json', kind: 'json' },
  { url: 'https://ifconfig.me/ip', kind: 'text' },
];

/** 归一化 IP：去括号、去空白、小写、::ffff: 前缀转 IPv4 */
function normalizeIp(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  const m = s.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  if (m) return m[1];
  s = s.replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
  const v6 = s.match(/([0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}/i);
  return v6 ? v6[0].toLowerCase() : '';
}

/** 从响应文本里取 IP 与归属地（myip.ipip.net 会带“来自于：中国 广东 深圳 电信”） */
function parseBody(text, kind) {
  const raw = String(text || '');
  let ip = '';
  if (kind === 'json') {
    try {
      ip = normalizeIp(JSON.parse(raw).ip);
    } catch (e) {
      ip = normalizeIp(raw);
    }
  } else {
    ip = normalizeIp(raw);
  }
  let region = '';
  const rm = raw.match(/来自于[:：]\s*([^\n]+)/);
  if (rm) region = rm[1].trim().slice(0, 40);
  return { ip, region };
}

/** 账号代理 → Playwright proxy 选项（与 browser.js 同构） */
function proxyOption(acc) {
  const p = acc && acc.proxy;
  if (!p || !p.server) return undefined;
  return {
    server: p.server,
    username: p.username || undefined,
    password: p.password || undefined,
  };
}

/**
 * 探测单个账号的出口 IP
 * @returns {Promise<{ok:boolean, ip?:string, region?:string, source?:string, reason?:string}>}
 */
async function probeEgressIp(acc, opts = {}) {
  if (acc?.browserBinding) {
    const browser = require('./browser');
    const wasRunning = browser.isRunning(acc.id) || browser.isOpening(acc.id);
    try {
      await browser.open(acc, { headless: true, bringToFront: false, navigateIfReused: false, signal: opts.signal });
      const isolation = require('./store').getAccount(acc.id)?.networkIsolation;
      return { ok: true, ip: isolation.ip, source: 'bitbrowser', region: '' };
    } catch (error) {
      return { ok: false, reason: error.message };
    } finally {
      if (!wasRunning) await browser.close(acc.id);
    }
  }
  const proxy = proxyOption(acc);
  let ctx = null;
  try {
    ctx = await request.newContext({ proxy, timeout: opts.timeout || 12000 });
  } catch (e) {
    return { ok: false, reason: '创建请求上下文失败：' + e.message };
  }
  const errors = [];
  try {
    for (const ep of ENDPOINTS) {
      try {
        const res = await ctx.get(ep.url, { timeout: opts.timeout || 12000 });
        if (!res.ok()) {
          errors.push(ep.url + ' → HTTP ' + res.status());
          continue;
        }
        const { ip, region } = parseBody(await res.text(), ep.kind);
        if (ip) {
          return { ok: true, ip, region, source: proxy ? 'proxy' : 'direct' };
        }
        errors.push(ep.url + ' → 未解析出 IP');
      } catch (e) {
        errors.push(ep.url + ' → ' + String(e.message).slice(0, 60));
      }
    }
    return { ok: false, reason: '回显服务均失败：' + errors.join('；') };
  } finally {
    if (ctx) await ctx.dispose().catch(() => {});
  }
}

// Shared with the browser so API consumers and the console follow the same rule.
const { groupAccountsByName } = require('../public/account-groups');
const UNKNOWN_KEY = '__unknown__';
module.exports = { probeEgressIp, normalizeIp, UNKNOWN_KEY,
  groupByAccountName: groupAccountsByName, groupByIp: groupAccountsByName };
