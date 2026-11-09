'use strict';
// Read-only evidence from the actual publishing page. This module never uploads
// media, edits a switch, follows a guessed settings route, or guesses by name.
const { createHash } = require('node:crypto');
const { getPlatform, publishRuleFor, CONTENT_TYPES } = require('./platforms');
const { accountIdentities, matchesIdentity, MAX_AGE_MS } = require('./platform-sync-plan');

const ALIASES = {
  douyin: ['抖音'], toutiao: ['今日头条', '头条'], dongchedi: ['懂车帝', '懂车号'],
  weibo: ['微博'], xigua: ['西瓜视频', '西瓜'], kuaishou: ['快手'], bilibili: ['B站', 'B 站', '哔哩哔哩'],
  xiaohongshu: ['小红书'], channels: ['微信视频号', '视频号'], wechat: ['公众号'], zhihu: ['知乎'],
  baijiahao: ['百家号'], sohu: ['搜狐号', '搜狐'], autohome: ['汽车之家', '车家号'], yiche: ['易车'],
  qq: ['企鹅号'], yidian: ['一点号'], netease: ['网易号'], dayu: ['大鱼号'],
};
const DATA_IDENTITIES = {
  'data-douyin-uid': 'douyin.uid', 'data-douyin-sec-uid': 'douyin.sec_uid',
  'data-toutiao-user-id': 'toutiao.user_id', 'data-toutiao-user-token': 'toutiao.user_token',
  'data-dongchedi-user-id': 'dongchedi.user_id', 'data-weibo-uid': 'weibo.uid',
};
const PROFILE_FIELDS = {
  douyin: { uid: ['id', 'uid'], sec_uid: ['homeId', 'sec_uid', 'secUid'] },
  toutiao: { user_id: ['id', 'user_id', 'userId'], user_token: ['homeId', 'user_token', 'userToken'] },
  dongchedi: { user_id: ['id', 'user_id', 'userId'] },
  weibo: { uid: ['id', 'uid', 'homeId'] },
};
function timestamp(value) {
  const date = new Date(typeof value === 'function' ? value() : value ?? Date.now());
  return Number.isFinite(date.getTime()) ? date.getTime() : Date.now();
}
function safeUrl(value) {
  try { const url = new URL(value); return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null; }
  catch (_) { return null; }
}
function publicUrl(value) { const url = safeUrl(value); return url ? url.origin + url.pathname : ''; }
function routeMatches(actual, expected) {
  const current = safeUrl(actual), entry = safeUrl(expected);
  if (!current || !entry || current.origin !== entry.origin || current.pathname !== entry.pathname || current.hash !== entry.hash) return false;
  // Retain configured routing parameters (notably Baijiahao's ?type=video).
  // Authentication/tracking parameters added by the page do not change route.
  for (const key of new Set([...entry.searchParams.keys(), 'type', 'contentType', 'content_type', 'target'])) {
    if (JSON.stringify(current.searchParams.getAll(key)) !== JSON.stringify(entry.searchParams.getAll(key))) return false;
  }
  return true;
}
function identity(namespace, value) {
  if (typeof value === 'number') value = Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  if (typeof value !== 'string' || !(value = value.trim()) || value.length > 2048 || /\s/.test(value)) return null;
  if (/\.(?:uid|user_id)$/.test(namespace) && !/^[1-9]\d{0,39}$/.test(value)) return null;
  if (namespace === 'douyin.sec_uid' && !/^MS4wLjAB[A-Za-z0-9_-]{10,}$/.test(value)) return null;
  // 上限 400：创作者中心点头像开出的主页 token 是 200+ 字符长串（2026-11-06 实测），
  // 与 lib/home-link-probe.js、lib/account-home.js 的口径保持一致。
  if (namespace === 'toutiao.user_token' && !/^(?=.*[A-Za-z])[A-Za-z0-9_\-=]{6,400}$/.test(value)) return null;
  return { namespace, value };
}
function linkIdentity(value) {
  const url = safeUrl(value); if (!url || url.protocol !== 'https:') return null;
  let match;
  if (['www.douyin.com', 'douyin.com'].includes(url.hostname) && (match = /^\/user\/([^/]+)\/?$/.exec(url.pathname))) return identity('douyin.sec_uid', match[1]);
  if (['www.toutiao.com', 'toutiao.com'].includes(url.hostname) && (match = /^\/c\/user\/token\/([^/]+)\/?$/.exec(url.pathname))) return identity('toutiao.user_token', decodeURIComponent(match[1]));
  if (['www.dongchedi.com', 'dongchedi.com'].includes(url.hostname) && (match = /^\/user\/(\d+)\/?$/.exec(url.pathname))) return identity('dongchedi.user_id', match[1]);
  if (['www.weibo.com', 'weibo.com'].includes(url.hostname) && (match = /^\/(?:u\/)?(\d{6,20})\/?$/.exec(url.pathname))) return identity('weibo.uid', match[1]);
  return null;
}

// Serialized into the platform page. Only a semantic control and its tight
// label/setting row are inspected; no whole-page text, cookies or storage.
function readControls(attributes) {
  const selector = 'input[type="checkbox"],[role="switch"],[role="checkbox"]';
  const visible = node => !!node && !node.closest('[hidden],[aria-hidden="true"]') &&
    getComputedStyle(node).visibility !== 'hidden' && !!node.getClientRects().length;
  const state = element => element.matches('input[type="checkbox"]') ? !!element.checked
    : element.getAttribute('aria-checked') === 'true' ? true : element.getAttribute('aria-checked') === 'false' ? false : null;
  const content = text => /(?:同步|同时|自动).{0,8}(?:发布|作品|内容|视频|图文|文章)|同步(?:到|至)/.test(text) &&
    !/头像|昵称|粉丝|关注|个人资料|账号信息|帐户信息|登录/.test(text);
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
  const labelText = node => {
    if (!node) return '';
    const copy = node.cloneNode(true);
    // A linked account nickname can itself contain another platform name.
    // Identity links remain evidence, but their text is not a setting label.
    copy.querySelectorAll('a,script,style').forEach(child => child.remove());
    return copy.textContent || '';
  };
  const output = [];
  const evidence = container => {
    const entries = [];
    for (const node of [container, ...container.querySelectorAll(Object.keys(attributes).map(name => '[' + name + ']').join(',') + ',[data-sync-target-namespace],[data-sync-target-platform]')]) {
      for (const [attribute, namespace] of Object.entries(attributes)) if (node.hasAttribute(attribute)) entries.push({ namespace, value: node.getAttribute(attribute) });
      const namespace = node.getAttribute('data-sync-target-namespace'), value = node.getAttribute('data-sync-target-id');
      if (namespace && value) entries.push({ namespace, value });
      const platform = node.getAttribute('data-sync-target-platform'), user = node.getAttribute('data-sync-target-user-id');
      if (platform && user) entries.push({ namespace: platform + '.user_id', value: user });
    }
    return { identities: entries, hrefs: Array.from(container.querySelectorAll('a[href]')).slice(0, 20).map(link => link.href) };
  };
  for (const element of Array.from(document.querySelectorAll(selector)).slice(0, 200)) {
    const labels = element.labels ? Array.from(element.labels) : [];
    const named = (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id));
    const explicit = clean(element.getAttribute('aria-label') || named.map(labelText).join(' ') || labels.map(labelText).join(' '));
    if (!visible(element) && !labels.some(visible)) continue;
    const containers = [];
    for (const start of [element, ...labels]) {
      let node = start;
      for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
        if (node.matches('body,html,main,article,form')) break;
        const labelParent = labels.some(label => label.parentElement === node) && node.children.length <= 8;
        const tightParent = node === element.parentElement && content(explicit) && node.children.length <= 8;
        if (node.matches('label,fieldset,[role="group"]') || /sync|setting|option|form[-_]?item|checkbox|switch/i.test(node.className || '') || labelParent || tightParent) {
          if (!containers.includes(node)) containers.push(node);
        }
      }
    }
    let best = null;
    for (const container of containers) {
      if (!visible(container)) continue;
      const rowText = clean(labelText(container)), label = content(explicit) ? explicit : rowText;
      if (rowText.length > 600 || label.length > 300 || !content(label)) continue;
      const controls = [...(container.matches(selector) ? [container] : []), ...container.querySelectorAll(selector)];
      const candidates = Array.from(new Set(controls)).filter(node => visible(node) || node.labels && Array.from(node.labels).some(visible));
      const values = candidates.map(state);
      const ambiguous = candidates.length !== 1;
      const row = { label: label.slice(0, 240), checked: state(element), ambiguous,
        disabled: !!element.disabled || element.getAttribute('aria-disabled') === 'true',
        negated: /(?:不|关闭|取消|停止|禁止).{0,4}(?:自动)?同步|同步.{0,3}(?:关闭|取消|禁用)/.test(label),
        anyChecked: values.includes(true), kind: 'publish-control', ...evidence(container) };
      if (!best) best = row;
      if (row.identities.length || row.hrefs.length) { best = row; break; }
    }
    if (best) output.push(best);
  }
  // Some platforms use mandatory native distribution instead of a checkbox.
  // Accept a declarative statement in a small settings row, never an account
  // name, generic brand description, tutorial or conditional "enable to sync".
  for (const container of Array.from(document.querySelectorAll('[role="group"],fieldset,[class*="sync" i],[class*="setting" i],[class*="publish-option" i]')).slice(0, 200)) {
    if (!visible(container) || container.querySelector(selector)) continue;
    const label = clean(labelText(container));
    if (!label || label.length > 300 || !content(label) || /如果|除非|若|开启|打开|勾选|选择|点击|可(?:以)?同步|支持同步|帮助|教程|示例|同步头像|同步昵称|不会|不再|不同步|不自动同步|已关闭|取消同步|停止同步|禁止同步|禁用同步/.test(label)) continue;
    if (!/(?:将|会)(?:自动)?同步(?:发布)?(?:到|至)|自动同步(?:发布)?(?:到|至)|默认同步(?:发布)?(?:到|至)|同时发布(?:到|至)/.test(label)) continue;
    output.push({ label: label.slice(0, 240), checked: true, anyChecked: true, ambiguous: false,
      disabled: false, kind: 'native-syndication', ...evidence(container) });
  }
  return output;
}

function allowedPage(pageUrl, platform, expectedEntry) {
  const current = safeUrl(pageUrl);
  if (!current || current.protocol !== 'https:' || /login|signin|passport|\/entrance(?:\/|$)/i.test(current.pathname)) return false;
  if (!routeMatches(pageUrl, expectedEntry)) return false;
  const hosts = [platform.homeUrl, platform.loginUrl, ...CONTENT_TYPES.map(type => publishRuleFor(platform, type)?.url)].map(safeUrl).filter(Boolean).map(url => url.hostname);
  return hosts.includes(current.hostname);
}
async function currentSource(page, account, platform) {
  const cfg = platform.profile;
  if (!cfg) return null;
  const profile = require('./profile');
  let found;
  if (typeof cfg.url === 'string') {
    try {
      const url = cfg.needsPage && typeof cfg.resolveUrl === 'function' ? await cfg.resolveUrl(page) : cfg.url;
      const parsed = safeUrl(url), base = safeUrl(cfg.url);
      if (parsed && base && parsed.protocol === 'https:' && parsed.origin === base.origin && parsed.pathname === base.pathname) {
        const response = await page.context().request.get(url, { timeout: 12000, maxRedirects: 0, headers: { accept: 'application/json', ...(cfg.headers || {}) } });
        try {
          if (typeof response.ok !== 'function' || response.ok()) {
            const json = await response.json();
            const rawId = cfg.id && profile.pickByPath(json, cfg.id);
            if (!(typeof rawId === 'number' && !Number.isSafeInteger(rawId))) found = profile.extractByConfig(json, cfg);
          }
        } finally { await response.dispose?.(); }
      }
    } catch (_) {}
  }
  if ((!found || !found.id) && typeof cfg.readFromPage === 'function') {
    try {
      const own = await cfg.readFromPage(page, { timeout: 1200 });
      if (own) found = { id: own.id || own.uid, homeId: own.homeId || own.sec_uid };
    } catch (_) {}
  }
  if (!found) return null;
  const observed = accountIdentities({ platform: account.platform, platformProfile: found })
    .map(value => identity(value.namespace, value.value)).filter(Boolean);
  if (!observed.length) return null;
  const fields = PROFILE_FIELDS[account.platform] || {}, cached = account.platformProfile || {};
  const previous = [];
  for (const [suffix, keys] of Object.entries(fields)) for (const key of keys) {
    const raw = cached[key];
    if (raw !== undefined && raw !== null && raw !== '') previous.push({ namespace: account.platform + '.' + suffix, raw });
  }
  if (Array.isArray(cached.identities)) for (const value of cached.identities) {
    if (value && typeof value.namespace === 'string' && value.value !== undefined && value.value !== null && value.value !== '') previous.push({ namespace: value.namespace, raw: value.value });
  }
  // Contradictory comparable identifiers are a different/stale login, even if
  // another identifier happens to match. Inspect raw aliases too: the planner
  // intentionally drops a conflicting namespace, which must not become an
  // apparent "missing identity" eligible for first-read initialization.
  if (observed.some(value => previous.some(other => {
    if (other.namespace !== value.namespace) return false;
    const normalized = identity(other.namespace, other.raw);
    return !normalized || normalized.value !== value.value;
  }))) return null;
  const sourceIdentity = observed.find(value => matchesIdentity(account, value)) || observed[0];
  const currentProfile = {};
  const idSuffix = account.platform === 'douyin' || account.platform === 'weibo' ? 'uid' : 'user_id';
  const currentId = identity(account.platform + '.' + idSuffix, found.id);
  if (currentId && observed.some(value => value.namespace === currentId.namespace && value.value === currentId.value)) currentProfile.id = currentId.value;
  const homeSuffix = account.platform === 'douyin' ? 'sec_uid' : account.platform === 'toutiao' ? 'user_token' : '';
  const currentHome = homeSuffix && identity(account.platform + '.' + homeSuffix, found.homeId);
  if (currentHome && observed.some(value => value.namespace === currentHome.namespace && value.value === currentHome.value)) currentProfile.homeId = currentHome.value;
  // Only public identifiers from the current-user reader leave this module.
  // Service may fill missing fields; it must not overwrite or merge accounts.
  return { identity: sourceIdentity, currentProfile };
}

async function inspectPage(page, { account, accounts = [], contentType = 'video', entryUrl, now } = {}) {
  const instant = timestamp(now), checkedAt = new Date(instant).toISOString();
  const result = { status: 'unknown', checkedAt, relations: [], observations: [], reason: '未读到可精确核实的作品同步开关' };
  const platform = getPlatform(account?.platform), rule = platform && publishRuleFor(platform, contentType);
  if (!platform || platform.capabilities?.autoPublish === false || !rule || !CONTENT_TYPES.includes(contentType)) {
    return { ...result, status: 'unsupported', reason: '该平台或内容形态不支持自动查询发布同步' };
  }
  const expectedEntry = rule.url || platform.publish.url;
  if (entryUrl && safeUrl(entryUrl)?.href !== safeUrl(expectedEntry)?.href) return { ...result, reason: '发布入口与当前内容类型不一致' };
  try {
    if (!allowedPage(page.url(), platform, expectedEntry)) return { ...result, reason: '当前页面不是该内容类型的发布入口或需要登录' };
    const rows = await page.evaluate(readControls, DATA_IDENTITIES);
    const source = await currentSource(page, account, platform);
    if (!allowedPage(page.url(), platform, expectedEntry)) return { ...result, reason: '查询期间页面已跳转，无法确认同步状态' };
    const sourceIdentity = source?.identity;
    if (source && Object.keys(source.currentProfile).length) result.currentProfile = source.currentProfile;
    for (const row of rows) {
      const targetPlatforms = Object.entries(ALIASES).filter(([id, names]) => id !== account.platform && names.some(name => row.label.includes(name))).map(([id]) => id);
      const candidates = [...row.identities, ...row.hrefs.map(value => { try { return linkIdentity(value); } catch (_) { return null; } })]
        .filter(Boolean).map(value => identity(value.namespace, value.value)).filter(Boolean)
        .filter(value => targetPlatforms.includes(value.namespace.split('.')[0]));
      for (const targetPlatform of targetPlatforms) {
        const selected = candidates.filter(value => value.namespace.startsWith(targetPlatform + '.'));
        const matches = [];
        for (const target of accounts) {
          if (!target || target.platform !== targetPlatform || target.id === account.id || target.deleted || target.archived) continue;
          const exact = selected.filter(value => matchesIdentity(target, value));
          if (exact.length) matches.push({ target, exact });
        }
        const values = new Map();
        for (const candidate of selected) {
          if (!values.has(candidate.namespace)) values.set(candidate.namespace, new Set());
          values.get(candidate.namespace).add(candidate.value);
        }
        const conflict = [...values.values()].some(set => set.size > 1);
        let reason = !sourceIdentity ? 'source_identity_unconfirmed' : row.negated ? 'sync_label_ambiguous' : row.ambiguous || conflict || matches.length > 1 ? 'ambiguous_sync_target'
          : row.disabled ? 'sync_control_disabled' : typeof row.checked !== 'boolean' ? 'sync_state_unknown' : matches.length !== 1 ? 'target_identity_unconfirmed' : '';
        if (!reason && selected.some(candidate => !matchesIdentity(matches[0].target, candidate))) reason = 'target_identity_conflict';
        if (reason) {
          result.observations.push({ targetPlatform, enabled: row.negated || row.checked === true || row.anyChecked === true ? true : row.checked, reason });
          continue;
        }
        const { target, exact } = matches[0], targetIdentity = exact[0];
        const id = 'sync_' + createHash('sha256').update([account.id, target.id, contentType, expectedEntry, sourceIdentity.namespace, sourceIdentity.value, targetIdentity.namespace, targetIdentity.value].join('\0')).digest('hex').slice(0, 20);
        result.relations.push({ id, sourceAccountId: account.id, targetAccountId: target.id, targetPlatform,
          enabled: row.checked, status: 'verified', kind: row.kind, contentTypes: [contentType], entryUrl: expectedEntry, checkedAt,
          // 默认证据永久有效（TTL 为 Infinity），此时不写 expiresAt；只有显式配置了
          // AH_SYNC_EVIDENCE_TTL_MS 才带上过期时间。
          ...(Number.isFinite(MAX_AGE_MS) ? { expiresAt: new Date(instant + MAX_AGE_MS).toISOString() } : {}), sourceIdentity, targetIdentity,
          evidence: { url: publicUrl(page.url()), label: row.label, checked: row.checked, kind: row.kind } });
      }
    }
    // Duplicate native/ARIA representations must agree; no array-order winner.
    const groups = new Map();
    for (const relation of result.relations) {
      if (!groups.has(relation.targetAccountId)) groups.set(relation.targetAccountId, []);
      groups.get(relation.targetAccountId).push(relation);
    }
    result.relations = [];
    for (const group of groups.values()) {
      if (new Set(group.map(relation => relation.enabled)).size > 1 || result.observations.some(row => row.targetPlatform === group[0].targetPlatform && row.reason)) {
        result.observations.push({ targetPlatform: group[0].targetPlatform, enabled: group.some(relation => relation.enabled), reason: 'conflicting_sync_controls' });
      } else result.relations.push(group[0]);
    }
    if (result.relations.length) { result.status = 'verified'; result.reason = ''; }
    else if (!sourceIdentity) result.reason = '无法核实当前登录身份，未将账号名称或统一登录当作同步证据';
    return result;
  } catch (_) { return { ...result, status: 'unknown', relations: [], reason: '发布页面或身份查询失败，请在官方平台检查后重试' }; }
}

async function queryAccount(account, accounts, { contentType = 'video' } = {}) {
  const platform = getPlatform(account?.platform), rule = platform && publishRuleFor(platform, contentType);
  const checkedAt = new Date().toISOString();
  if (!platform || platform.capabilities?.autoPublish === false || !rule || !CONTENT_TYPES.includes(contentType)) {
    return { status: 'unsupported', checkedAt, relations: [], observations: [], reason: '该平台或内容形态不支持自动查询发布同步' };
  }
  // 走 HTTP 接口直连的平台（星车场）没有可嗅探的发布页：同步关系是页面级能力，
  // 在这里直接判 unsupported，绝不能让下面的 browser.open 为它白起一次浏览器。
  if (platform.engine) {
    return { status: 'unsupported', checkedAt, relations: [], observations: [], reason: '该平台走 HTTP 接口直连，不适用页面同步关系查询' };
  }
  const browser = require('./browser'), entryUrl = rule.url || platform.publish.url;
  let opened;
  try {
    opened = await browser.open(account, { headless: true, newPage: true, navigateIfReused: false, url: entryUrl });
    if (!opened.page) throw Error('No owned page');
    // With navigateIfReused:false, a newly created tab in a reused context is
    // intentionally blank. Navigate that owned tab only, never an old editor.
    if (publicUrl(opened.page.url()) !== publicUrl(entryUrl)) await opened.page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await opened.page.waitForLoadState?.('networkidle', { timeout: 3500 }).catch(() => {});
    return await inspectPage(opened.page, { account, accounts, contentType, entryUrl });
  } catch (_) {
    return { status: 'unknown', checkedAt, relations: [], observations: [], reason: '只读查询未完成：需要登录、页面不可用或平台暂时限制访问' };
  } finally {
    const clean = require('./collect-policy').boundedCleanup;
    if (opened?.page) await clean(() => opened.page.close());
    if (opened && !opened.reused && opened.context) {
      try {
        const otherPages = (opened.context.pages?.() || []).filter(page => page !== opened.page);
        if (otherPages.every(page => !page.url || page.url() === 'about:blank')) await clean(() => opened.context.close());
      } catch (_) {}
    }
  }
}

module.exports = { inspectPage, queryAccount };
