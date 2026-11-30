'use strict';

/* 平台同步计划（纯本地计算）
 *
 * 输入是账号管理界面手工维护的关联表：源账号 → 目标账号。没有平台探测、没有证据时效、
 * 没有身份比对 —— 那些数据手工表里根本没有，也不该因为「证据看起来不对」阻断发布。
 * 这里只做「本地能判」的校验：账号在不在、是不是自关联、有没有启用、形态对不对、源平台能不能自动发。
 *
 * 语义上这里只决定「谁直接发、谁等同步」：被覆盖的目标账号仍然需要人工/自动核验同步结果，
 * covered 永远不等于「已投递成功」。conflicts 只是提示（同步环、多源指向同一目标），不阻断。
 */
const { getPlatform, publishRuleFor, CONTENT_TYPES } = require('./platforms');

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function buildSyncPlan({ accounts = [], requestedAccountIds = [], contentType, relations = [] } = {}) {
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
  const validType = CONTENT_TYPES.includes(contentType), candidates = [], seenPairs = new Set();
  const reject = (relation, code, reason) => unknown.push({ relationId: text(relation && relation.id),
    sourceAccountId: text(relation && relation.sourceAccountId), targetAccountId: text(relation && relation.targetAccountId), code, reason });
  for (const relation of Array.isArray(relations) ? relations : []) {
    if (!relation || typeof relation !== 'object' || Array.isArray(relation)) {
      reject(relation, 'RELATION_INVALID', '关联记录格式无效，本次按直接发送处理');
      continue;
    }
    const sourceId = text(relation.sourceAccountId), targetId = text(relation.targetAccountId);
    if (!requestedSet.has(sourceId)) continue;
    // 同一对账号只认第一条：关联表本身不允许重复行，这里只是兜底，避免手改文件造成歧义
    const pair = sourceId + '\0' + targetId;
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);
    const source = accountMap.get(sourceId), target = accountMap.get(targetId);
    if (!source || !target) { reject(relation, 'ACCOUNT_NOT_FOUND', '关联指向的账号已不存在，本次按直接发送处理'); continue; }
    if (source.id === target.id) { reject(relation, 'SELF_RELATION', '源账号和目标账号不能是同一个，本次按直接发送处理'); continue; }
    if (relation.enabled !== true) { reject(relation, 'RELATION_DISABLED', '这条关联已停用，本次按直接发送处理'); continue; }
    if (!validType || !Array.isArray(relation.contentTypes) || !relation.contentTypes.includes(contentType)) {
      reject(relation, 'CONTENT_TYPE_UNSUPPORTED', '这条关联未包含当前内容形态，本次按直接发送处理'); continue;
    }
    const platform = getPlatform(source.platform), rule = publishRuleFor(platform, contentType);
    if (!platform || platform.capabilities?.autoPublish === false || !rule) {
      reject(relation, 'SOURCE_UNSUPPORTED', '源账号不支持当前内容形态的自动发布，不能覆盖其他账号'); continue;
    }
    if (!getPlatform(target.platform)) {
      reject(relation, 'TARGET_PLATFORM_UNKNOWN', '目标账号的平台已不支持，本次按直接发送处理'); continue;
    }
    candidates.push({ relation, source, target });
  }
  candidates.sort((a, b) => order.get(a.source.id) - order.get(b.source.id) ||
    (order.get(a.target.id) ?? Infinity) - (order.get(b.target.id) ?? Infinity) ||
    compare(a.target.id, b.target.id) || compare(a.relation.id || '', b.relation.id || ''));

  const remaining = new Set(requested), direct = new Set(), covered = new Map();
  while (remaining.size) {
    const active = candidates.filter((edge) => remaining.has(edge.source.id) && remaining.has(edge.target.id));
    if (!active.length) { for (const id of remaining) direct.add(id); break; }
    const sourceIds = requested.filter((id) => active.some((edge) => edge.source.id === id));
    // 根节点优先于它的下游节点，即使目标先被勾选；整环没有根时取最早勾选的那个源
    const sourceId = sourceIds.find((id) => !active.some((edge) => edge.target.id === id)) || sourceIds[0];
    direct.add(sourceId); remaining.delete(sourceId);
    for (const edge of active) if (edge.source.id === sourceId && remaining.has(edge.target.id)) {
      remaining.delete(edge.target.id);
      covered.set(edge.target.id, { accountId: edge.target.id, viaAccountId: sourceId,
        relationId: edge.relation.id || '', reason: '关联表配置为由源账号平台同步，本次不直接发送；尚未确认同步成功' });
    }
  }

  const runningEdges = candidates.filter((edge) => direct.has(edge.source.id));
  for (const edge of runningEdges) if (direct.has(edge.target.id)) conflicts.push({ code: 'SYNC_CONFLICT',
    sourceAccountId: edge.source.id, targetAccountId: edge.target.id, relationId: edge.relation.id || '',
    reason: '目标账号本次也会直接发送，同时还会收到源账号的平台同步，可能重复投递；不会阻断本次发送' });
  const incoming = new Map();
  for (const edge of runningEdges) {
    if (!incoming.has(edge.target.id)) incoming.set(edge.target.id, []);
    incoming.get(edge.target.id).push(edge);
  }
  for (const [targetAccountId, edges] of incoming) if (new Set(edges.map((edge) => edge.source.id)).size > 1) {
    conflicts.push({ code: 'SYNC_CONFLICT', sourceAccountId: edges[0].source.id, targetAccountId,
      sourceAccountIds: edges.map((edge) => edge.source.id), relationIds: edges.map((edge) => edge.relation.id || ''),
      reason: '多个源账号都会同步到同一目标账号，可能重复投递；不会阻断本次发送' });
  }
  const unselectedSyncTargets = runningEdges.filter((edge) => !requestedSet.has(edge.target.id)).map((edge) => ({
    accountId: edge.target.id, targetAccountId: edge.target.id, viaAccountId: edge.source.id, sourceAccountId: edge.source.id,
    targetPlatform: edge.target.platform, relationId: edge.relation.id || '',
    reason: '关联表里这个源账号还会同步到未勾选的账号，请核对关联关系；尚未确认投递成功',
  }));
  unknown.sort((a, b) => compare(a.relationId || '', b.relationId || '') || compare(a.accountId || '', b.accountId || '') || compare(a.code, b.code));
  return { requestedAccountIds: requested, directAccountIds: requested.filter((id) => direct.has(id)),
    covered: requested.filter((id) => covered.has(id)).map((id) => covered.get(id)), unselectedSyncTargets, unknown, conflicts };
}

module.exports = { buildSyncPlan };
