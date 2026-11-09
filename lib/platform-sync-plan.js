'use strict';

// This module reads immutable platform configuration, never store/browser state.
// A plan suppresses a direct attempt, not a delivery: covered targets still need
// current-page verification and an eventual account-specific delivery receipt.
const { getPlatform, publishRuleFor, CONTENT_TYPES } = require('./platforms');
// 证据有效期：默认永久有效。同步关系只在账号管理界面手动刷新时才更新，
// 发布链路不再自动查询（每次查询要为一个账号开一次无头浏览器）。
// 想恢复定期失效，设环境变量 AH_SYNC_EVIDENCE_TTL_MS=<毫秒>。
function evidenceTtl(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : Number.POSITIVE_INFINITY;
}
const MAX_AGE_MS = evidenceTtl(process.env.AH_SYNC_EVIDENCE_TTL_MS);

const text = value => typeof value === 'string' ? value.trim() : '';
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function identityValue(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return '';
}
function accountIdentities(account) {
  const platform = text(account && account.platform), profile = account && account.platformProfile;
  if (!platform || !profile || typeof profile !== 'object' || Array.isArray(profile)) return [];
  const result = [], seen = new Set();
  const allowed = new Set([platform + '.id', platform + '.href']);
  const fields = platform === 'douyin' ? { uid: ['uid', 'id'], sec_uid: ['sec_uid', 'secUid', 'homeId'] }
    : platform === 'toutiao' ? { user_id: ['user_id', 'userId', 'id'], user_token: ['user_token', 'userToken', 'homeId'] }
      : platform === 'dongchedi' ? { user_id: ['user_id', 'userId', 'id'] }
        : platform === 'weibo' ? { uid: ['uid', 'id', 'homeId'] } : {};
  function add(namespace, value) {
    value = identityValue(value);
    if (!allowed.has(namespace) || !value || value.length > 2048) return;
    if (namespace.endsWith('.href')) {
      try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
      } catch (_) { return; }
    }
    const key = namespace + '\0' + value;
    if (!seen.has(key)) { seen.add(key); result.push({ namespace, value }); }
  }
  for (const [suffix, keys] of Object.entries(fields)) {
    const namespace = platform + '.' + suffix; allowed.add(namespace);
    for (const key of keys) add(namespace, profile[key]);
  }
  // Generic ids/links require explicitly namespaced profile evidence. In
  // particular, local account ids, nicknames, groups and manual homePage are not
  // identifiers of a logged-in platform user.
  if (Array.isArray(profile.identities)) for (const identity of profile.identities) {
    if (identity && typeof identity === 'object') add(text(identity.namespace), identity.value);
  }
  // Two different values for one namespace can be a stale merged profile from
  // another login. Neither value is safe evidence until identity is refreshed.
  const byNamespace = new Map();
  for (const identity of result) {
    if (!byNamespace.has(identity.namespace)) byNamespace.set(identity.namespace, new Set());
    byNamespace.get(identity.namespace).add(identity.value);
  }
  return result.filter(identity => byNamespace.get(identity.namespace).size === 1);
}
function matchesIdentity(account, identity) {
  if (!identity || typeof identity !== 'object') return false;
  const namespace = text(identity.namespace), value = identityValue(identity.value);
  return !!namespace && !!value && accountIdentities(account).some(candidate => candidate.namespace === namespace && candidate.value === value);
}
function entryUrl(value) {
  if (!text(value)) return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch (_) { return ''; }
}
function instant(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
}
function relationId(relation) { return text(relation && (relation.id || relation.relationId)); }

function buildSyncPlan({ accounts = [], requestedAccountIds = [], contentType, relations = [], now = Date.now() } = {}) {
  const requested = [...new Set((Array.isArray(requestedAccountIds) ? requestedAccountIds : []).map(text).filter(Boolean))];
  const requestedSet = new Set(requested), order = new Map(requested.map((id, index) => [id, index]));
  const accountMap = new Map(), duplicateAccounts = new Set(), unknown = [], conflicts = [];
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const id = text(account && account.id);
    if (!id) continue;
    if (accountMap.has(id)) duplicateAccounts.add(id);
    else accountMap.set(id, account);
  }
  for (const id of duplicateAccounts) accountMap.delete(id);
  for (const accountId of requested) if (!accountMap.has(accountId)) {
    unknown.push({ accountId, code: duplicateAccounts.has(accountId) ? 'ACCOUNT_AMBIGUOUS' : 'ACCOUNT_NOT_FOUND',
      reason: '账号无法唯一匹配，保留原直接发布请求，请重新检查账号' });
  }
  const timestamp = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : NaN;
  const validType = CONTENT_TYPES.includes(contentType), candidates = [], groups = new Map();
  const reject = (relation, code, reason) => unknown.push({ relationId: relationId(relation),
    sourceAccountId: text(relation && relation.sourceAccountId), targetAccountId: text(relation && relation.targetAccountId), code, reason });
  // Conflicting observations for the same account pair are not resolved by
  // array order. An off/unknown observation must not be hidden by an old on row.
  for (const relation of Array.isArray(relations) ? relations : []) {
    if (!relation || typeof relation !== 'object') { reject(relation, 'RELATION_INVALID', '关联证据格式无效，保留直接发布'); continue; }
    const source = text(relation.sourceAccountId), target = text(relation.targetAccountId);
    if (!requestedSet.has(source)) continue;
    const key = source + '\0' + target;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(relation);
  }
  for (const group of groups.values()) {
    const evidence = relation => JSON.stringify([relation.enabled, relation.status, relation.targetPlatform,
      relation.contentTypes, relation.entryUrl, relation.checkedAt, relation.expiresAt, relation.sourceIdentity, relation.targetIdentity]);
    if (new Set(group.map(evidence)).size > 1) {
      for (const relation of group) reject(relation, 'RELATION_AMBIGUOUS', '同一账号关联存在相互冲突的状态，请重新检测，保留直接发布');
      continue;
    }
    const relation = group.slice().sort((a, b) => compare(relationId(a), relationId(b)))[0];
    const source = accountMap.get(text(relation.sourceAccountId)), target = accountMap.get(text(relation.targetAccountId));
    if (!source || !target) { reject(relation, 'ACCOUNT_NOT_FOUND', '关联未能精确匹配两个本地账号，保留直接发布'); continue; }
    if (source.id === target.id) { reject(relation, 'SELF_RELATION', '账号不能通过自身关联省略直接发布'); continue; }
    if (!relationId(relation)) { reject(relation, 'RELATION_ID_MISSING', '关联缺少可追踪的证据标识，保留直接发布'); continue; }
    if (relation.enabled !== true || relation.status !== 'verified') { reject(relation, 'RELATION_UNVERIFIED', '同步已关闭或尚未核实，保留直接发布'); continue; }
    if (!Number.isFinite(timestamp) || !validType) { reject(relation, 'REQUEST_UNSUPPORTED', '内容类型或检查时间无效，保留直接发布'); continue; }
    const checked = instant(relation.checkedAt), expires = instant(relation.expiresAt);
    // 默认（TTL=Infinity）下 checkedAt 只要求可解析且不在未来：年龄与 expiresAt 都不再
    // 让证据失效——同步关系只在账号管理界面手动刷新，发布链路不查询，因此不存在「过期」
    // 这个概念。只有显式配置 AH_SYNC_EVIDENCE_TTL_MS 时才同时启用年龄与 expiresAt 两道校验。
    if (!Number.isFinite(checked) || checked > timestamp ||
        (Number.isFinite(MAX_AGE_MS) && timestamp - checked >= MAX_AGE_MS) ||
        (Number.isFinite(MAX_AGE_MS) && Number.isFinite(expires) && expires > checked && timestamp >= expires)) {
      reject(relation, 'RELATION_STALE', '关联检测已过期或时间无法确认，保留直接发布'); continue;
    }
    if (!Array.isArray(relation.contentTypes) || !relation.contentTypes.includes(contentType)) {
      reject(relation, 'CONTENT_TYPE_UNVERIFIED', '此内容形态未核实开启同步，保留直接发布'); continue;
    }
    const platform = getPlatform(source.platform), rule = validType && publishRuleFor(platform, contentType);
    if (!platform || platform.capabilities?.autoPublish === false || !rule) {
      reject(relation, 'SOURCE_UNAVAILABLE', '源账号不支持当前自动发布形态或需要人工发布，不能覆盖其他账号'); continue;
    }
    const expectedEntry = entryUrl(rule.url || platform.publish.url);
    if (!expectedEntry || entryUrl(relation.entryUrl) !== expectedEntry) {
      reject(relation, 'ENTRY_CHANGED', '关联证据与当前内容发布页不一致，保留直接发布'); continue;
    }
    if (text(relation.targetPlatform) !== target.platform || !getPlatform(target.platform)) {
      reject(relation, 'TARGET_PLATFORM_MISMATCH', '关联的目标平台与精确账号不一致，保留直接发布'); continue;
    }
    if (!publishRuleFor(target.platform, contentType)) {
      reject(relation, 'TARGET_UNSUPPORTED', '目标账号的此内容形态未受当前工作台支持，不能据此省略直接请求'); continue;
    }
    if (!matchesIdentity(source, relation.sourceIdentity) || !matchesIdentity(target, relation.targetIdentity)) {
      reject(relation, 'IDENTITY_CHANGED', '账号当前平台身份与关联证据不一致，保留直接发布'); continue;
    }
    candidates.push({ relation, source, target });
  }
  candidates.sort((a, b) => order.get(a.source.id) - order.get(b.source.id) ||
    (order.get(a.target.id) ?? Infinity) - (order.get(b.target.id) ?? Infinity) || compare(a.target.id, b.target.id) || compare(relationId(a.relation), relationId(b.relation)));

  const remaining = new Set(requested), direct = new Set(), covered = new Map();
  while (remaining.size) {
    const active = candidates.filter(edge => remaining.has(edge.source.id) && remaining.has(edge.target.id));
    if (!active.length) { for (const id of remaining) direct.add(id); break; }
    const sourceIds = requested.filter(id => active.some(edge => edge.source.id === id));
    // Roots take precedence over their downstream nodes, even if a target was
    // selected earlier. A cycle with no root uses the earliest selected source.
    const sourceId = sourceIds.find(id => !active.some(edge => edge.target.id === id)) || sourceIds[0];
    direct.add(sourceId); remaining.delete(sourceId);
    for (const edge of active) if (edge.source.id === sourceId && remaining.has(edge.target.id)) {
      remaining.delete(edge.target.id); covered.set(edge.target.id, { accountId: edge.target.id, viaAccountId: sourceId,
        relationId: relationId(edge.relation), reason: '发布页已核实开启此账号同步，本次等待源账号投递核实，不直接重复发布；尚未确认同步成功' });
    }
  }

  const runningEdges = candidates.filter(edge => direct.has(edge.source.id));
  for (const edge of runningEdges) if (direct.has(edge.target.id)) conflicts.push({ code: 'SYNC_CONFLICT',
    sourceAccountId: edge.source.id, targetAccountId: edge.target.id, relationId: relationId(edge.relation),
    reason: '直接发布的目标同时会收到另一所选源账号同步，请先在官方发布页调整同步开关' });
  const incoming = new Map();
  for (const edge of runningEdges) {
    if (!incoming.has(edge.target.id)) incoming.set(edge.target.id, []);
    incoming.get(edge.target.id).push(edge);
  }
  for (const [targetAccountId, edges] of incoming) if (new Set(edges.map(edge => edge.source.id)).size > 1) {
    conflicts.push({ code: 'SYNC_CONFLICT', sourceAccountId: edges[0].source.id, targetAccountId,
      sourceAccountIds: edges.map(edge => edge.source.id), relationIds: edges.map(edge => relationId(edge.relation)),
      reason: '多个所选源账号都会同步至同一目标账号，请先在官方发布页保留一条同步路径' });
  }
  const unselectedSyncTargets = runningEdges.filter(edge => !requestedSet.has(edge.target.id)).map(edge => ({
    accountId: edge.target.id, targetAccountId: edge.target.id, viaAccountId: edge.source.id, sourceAccountId: edge.source.id,
    targetPlatform: edge.target.platform, relationId: relationId(edge.relation),
    reason: '当前发布页还会同步到此未勾选账号，请核对官方同步设置；尚未确认投递成功',
  }));
  unknown.sort((a, b) => compare(a.relationId || '', b.relationId || '') || compare(a.accountId || '', b.accountId || '') || compare(a.code, b.code));
  return { requestedAccountIds: requested, directAccountIds: requested.filter(id => direct.has(id)),
    covered: requested.filter(id => covered.has(id)).map(id => covered.get(id)), unselectedSyncTargets, unknown, conflicts };
}

module.exports = { buildSyncPlan, accountIdentities, matchesIdentity, MAX_AGE_MS };
