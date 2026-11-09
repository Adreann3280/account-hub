'use strict';
// Pure, synthetic account/relationship fixtures. No store, browser, timers,
// credentials, profiles, platform requests or publishing are invoked.
const assert = require('node:assert/strict');
const { buildSyncPlan, accountIdentities, matchesIdentity, MAX_AGE_MS } = require('../lib/platform-sync-plan');
const { getPlatform, publishRuleFor } = require('../lib/platforms');
const NOW = Date.parse('2026-11-06T04:00:00.000Z');
const iso = offset => new Date(NOW + offset).toISOString();
const accounts = [
  { id: 'a', platform: 'douyin', nickname: 'Same company', group: 'Same company', platformProfile: { id: '99000001', homeId: 'MS4wLjABfixture_sec_uid_alpha' } },
  { id: 'b', platform: 'toutiao', nickname: 'Same company', group: 'Same company', platformProfile: { id: '99000002', homeId: 'token_fixture_alpha' } },
  { id: 'c', platform: 'weibo', nickname: 'Same company', group: 'Same company', platformProfile: { id: '99000003' } },
  { id: 'd', platform: 'bilibili', platformProfile: { identities: [{ namespace: 'bilibili.id', value: '99000004' }] } },
  { id: 'dcd', platform: 'dongchedi', nickname: 'Same company', platformProfile: { id: '99000005' } },
  { id: 'manual', platform: 'xiaohongshu', platformProfile: { identities: [{ namespace: 'xiaohongshu.id', value: 'fixture-red-id' }] } },
  { id: 'unsupported', platform: 'qq', platformProfile: { identities: [{ namespace: 'qq.id', value: 'fixture-qq-id' }] } },
];
const account = id => accounts.find(value => value.id === id);
function edge(sourceId = 'a', targetId = 'b', patch = {}, contentType = 'video') {
  const source = account(sourceId), target = account(targetId), platform = getPlatform(source.platform);
  const rule = publishRuleFor(platform, contentType);
  return { id: 'rel_' + sourceId + '_' + targetId, sourceAccountId: sourceId, targetAccountId: targetId,
    targetPlatform: target.platform, enabled: true, status: 'verified', contentTypes: [contentType],
    entryUrl: rule && (rule.url || platform.publish.url) || 'https://fixture.invalid/not-supported',
    checkedAt: iso(-60000), expiresAt: iso(60000), sourceIdentity: accountIdentities(source)[0],
    targetIdentity: accountIdentities(target)[0], ...patch };
}
const plan = options => buildSyncPlan({ accounts, requestedAccountIds: ['a', 'b'], contentType: 'video',
  relations: [edge()], now: NOW, ...options });
const direct = options => plan(options).directAccountIds;
let passed = 0;
function test(label, fn) { fn(); passed++; console.log('PASS: ' + label); }
function noSkip(relation, options = {}) {
  const result = plan({ relations: [relation], ...options });
  assert.deepEqual(result.covered, []); assert.deepEqual(result.directAccountIds, result.requestedAccountIds);
  assert.ok(result.unknown.length > 0); return result;
}

test('verified account-specific direct edge skips only its selected exact target, and never claims delivery success', () => {
  const result = plan(); assert.deepEqual(result.directAccountIds, ['a']);
  assert.deepEqual(result.covered.map(row => [row.accountId, row.viaAccountId, row.relationId]), [['b', 'a', 'rel_a_b']]);
  assert.match(result.covered[0].reason, /尚未确认同步成功/); assert.deepEqual(result.conflicts, []);
});
test('same nicknames, company groups, platform pair, ids and numeric ids do not infer relationships', () => {
  assert.deepEqual(direct({ relations: [] }), ['a', 'b']);
  const duplicates = structuredClone(accounts); duplicates[1].platformProfile.id = duplicates[0].platformProfile.id;
  assert.deepEqual(direct({ accounts: duplicates, relations: [] }), ['a', 'b']);
});
test('懂车帝→头条 and 头条→懂车帝 video relations work only with verified exact identities', () => {
  assert.deepEqual(direct({ requestedAccountIds: ['dcd', 'b'], relations: [edge('dcd', 'b')] }), ['dcd']);
  assert.deepEqual(direct({ requestedAccountIds: ['dcd', 'b'], relations: [edge('b', 'dcd')] }), ['b']);
  noSkip(edge('dcd', 'b', { targetIdentity: { namespace: 'toutiao.user_id', value: 'another-same-name-account' } }), { requestedAccountIds: ['dcd', 'b'] });
  noSkip(edge('b', 'dcd', { enabled: false }), { requestedAccountIds: ['dcd', 'b'] });
  noSkip(edge('dcd', 'b', {}, 'article'), { requestedAccountIds: ['dcd', 'b'], contentType: 'article' });
  noSkip(edge('b', 'dcd', {}, 'article'), { requestedAccountIds: ['dcd', 'b'], contentType: 'article' });
});
test('懂车帝↔头条 cycle keeps the earliest selected eligible source and never skips both', () => {
  const relations = [edge('b', 'dcd'), edge('dcd', 'b')];
  assert.deepEqual(direct({ requestedAccountIds: ['dcd', 'b'], relations }), ['dcd']);
  assert.deepEqual(direct({ requestedAccountIds: ['b', 'dcd'], relations }), ['b']);
});
test('a target selected before its one-way source is still covered by that source, with requested order preserved', () => {
  const result = plan({ requestedAccountIds: ['b', 'a', 'b'] });
  assert.deepEqual(result.requestedAccountIds, ['b', 'a']); assert.deepEqual(result.directAccountIds, ['a']);
});
test('disabled, string-enabled, unknown-status and untraceable relations cannot skip targets', () => {
  for (const patch of [{ enabled: false }, { enabled: 'true' }, { status: 'unknown' }, { status: '' }, { id: '' }]) noSkip(edge('a', 'b', patch));
});
test('evidence never ages out; only unparseable or future timestamps fail closed', () => {
  // 证据默认永久有效：MAX_AGE_MS 是 Infinity，所以不能用 iso(-MAX_AGE_MS) 造时间。
  assert.equal(MAX_AGE_MS, Number.POSITIVE_INFINITY, '默认不设年龄上限，只有显式配置 AH_SYNC_EVIDENCE_TTL_MS 才失效');
  const longAgo = iso(-365 * 24 * 3600 * 1000), twoHoursAgo = iso(-2 * 3600 * 1000);
  assert.deepEqual(direct({ relations: [edge('a', 'b', { checkedAt: longAgo })] }), ['a'], '一年前的证据仍然覆盖');
  assert.deepEqual(direct({ relations: [edge('a', 'b', { checkedAt: longAgo, expiresAt: undefined })] }), ['a'], '没有 expiresAt 就永不因时间过期');
  assert.deepEqual(direct({ relations: [edge('a', 'b', { checkedAt: iso(-100), expiresAt: iso(-200) })] }), ['a'], 'expires 早于 checked 的历史脏数据不再据此拒绝');
  assert.deepEqual(direct({ relations: [edge('a', 'b', { expiresAt: 'invalid' })] }), ['a'], 'expiresAt 无法解析时忽略，不据此拒绝');
  // 旧 probe 写下的 expiresAt（checkedAt+10min）默认一律忽略：证据永久有效
  assert.deepEqual(direct({ relations: [edge('a', 'b', { checkedAt: iso(-100), expiresAt: iso(0) })] }), ['a'], 'expiresAt 已到期也不再判过期');
  assert.deepEqual(direct({ relations: [edge('a', 'b', { checkedAt: twoHoursAgo, expiresAt: iso(-3600 * 1000) })] }), ['a'], '两小时前检查、一小时前到期仍然覆盖');
  for (const patch of [{ checkedAt: iso(1) }, { checkedAt: 'invalid' }, { checkedAt: 0 }, { checkedAt: undefined }]) noSkip(edge('a', 'b', patch));
  assert.deepEqual(direct({ now: new Date(NOW) }), ['a']); noSkip(edge(), { now: NaN });
});
test('an unverified content type, changed route/query/hash, missing platform or target mismatch cannot skip', () => {
  noSkip(edge('a', 'b', { contentTypes: ['article'] })); noSkip(edge('a', 'b', { contentTypes: 'video' }));
  noSkip(edge('a', 'b', { entryUrl: 'https://creator.douyin.com/creator-micro/other' }));
  noSkip(edge('a', 'b', { entryUrl: edge().entryUrl + '?another=form' }));
  noSkip(edge('a', 'b', { entryUrl: edge().entryUrl + '#another-form' }));
  noSkip(edge('a', 'b', { targetPlatform: 'weibo' })); noSkip(edge(), { contentType: 'unknown-type' });
});
test('unselected and unsupported sources never cover another account; 小红书恢复为普通自动发布平台', () => {
  const absent = plan({ requestedAccountIds: ['b'] }); assert.deepEqual(absent.directAccountIds, ['b']); assert.deepEqual(absent.covered, []);
  // 小红书不再是人工发布平台：它的图文关系与头条视频关系一样成立
  const xhs = plan({ relations: [edge('manual', 'b', {}, 'imageText')], requestedAccountIds: ['manual', 'b'], contentType: 'imageText' });
  assert.deepEqual(xhs.directAccountIds, ['manual']);
  assert.deepEqual(xhs.covered.map(row => [row.accountId, row.viaAccountId]), [['b', 'manual']]);
  // 公众号/网易号/企鹅号/大鱼号仍靠 capabilities.autoPublish === false 判 unsupported
  noSkip(edge('unsupported', 'b'), { requestedAccountIds: ['unsupported', 'b'] });
});
test('unmatched target ids and ambiguous local account ids never fall back to platform or nickname matching', () => {
  noSkip(edge('a', 'b', { targetAccountId: '' })); noSkip(edge('a', 'b', { targetAccountId: 'missing-b' }));
  const result = noSkip(edge(), { accounts: accounts.concat({ ...account('b'), platformProfile: { id: 'other' } }) });
  assert.ok(result.unknown.some(value => value.code === 'ACCOUNT_AMBIGUOUS'));
  assert.deepEqual(direct({ requestedAccountIds: ['missing-account', 'a'], relations: [] }), ['missing-account', 'a']);
});
test('changed source/target identity, cross-platform identical value and namespace mismatch fail closed', () => {
  noSkip(edge('a', 'b', { sourceIdentity: { namespace: 'douyin.uid', value: 'changed-source' } }));
  noSkip(edge('a', 'b', { targetIdentity: { namespace: 'douyin.uid', value: '99000002' } }));
  noSkip(edge('a', 'b', { targetIdentity: { namespace: 'toutiao.nickname', value: 'Same company' } }));
  const changed = structuredClone(accounts); changed[1].platformProfile.id = 'new-account-id'; noSkip(edge(), { accounts: changed });
});
test('identity namespaces map current profiles without unsafe integer rounding or manual/name inference', () => {
  assert.equal(matchesIdentity({ platform: 'douyin', platformProfile: { id: '9007199254740993123456789' } }, { namespace: 'douyin.uid', value: '9007199254740993123456789' }), true);
  assert.deepEqual(accountIdentities({ platform: 'douyin', platformProfile: { id: Number.MAX_SAFE_INTEGER + 1 } }), []);
  assert.equal(matchesIdentity(account('a'), { namespace: 'douyin.sec_uid', value: account('a').platformProfile.homeId }), true);
  assert.equal(matchesIdentity(account('b'), { namespace: 'toutiao.user_token', value: account('b').platformProfile.homeId }), true);
  assert.equal(matchesIdentity(account('dcd'), { namespace: 'dongchedi.user_id', value: '99000005' }), true);
  assert.deepEqual(accountIdentities({ platform: 'douyin', id: '99000001', nickname: '99000001', homePage: 'https://www.douyin.com/user/fixture', platformProfile: { name: '99000001' } }), []);
  assert.deepEqual(accountIdentities({ platform: 'douyin', platformProfile: { id: 'first-login', uid: 'second-login' } }), [], 'contradicting merged aliases are unsafe');
});
test('generic platform ids/links need explicit current profile identities and never accept another platform namespace', () => {
  assert.deepEqual(accountIdentities({ platform: 'bilibili', platformProfile: { id: '99000004', href: 'https://space.bilibili.com/99000004' } }), []);
  assert.equal(matchesIdentity(account('d'), { namespace: 'bilibili.id', value: '99000004' }), true);
  const explicit = { platform: 'bilibili', platformProfile: { identities: [
    { namespace: 'bilibili.href', value: 'https://space.bilibili.com/99000004' }, { namespace: 'bilibili.nickname', value: 'name' },
    { namespace: 'toutiao.user_id', value: '99000004' }, { namespace: 'bilibili.href', value: 'javascript:alert(1)' }] } };
  assert.deepEqual(accountIdentities(explicit), [{ namespace: 'bilibili.href', value: 'https://space.bilibili.com/99000004' }]);
});
test('A→B→C never assumes second-hop sync: A and C run directly, B waits only for A', () => {
  const relations = [edge('a', 'b'), edge('b', 'c')];
  for (const requestedAccountIds of [['a', 'b', 'c'], ['c', 'b', 'a']]) {
    const result = plan({ requestedAccountIds, relations });
    assert.deepEqual(new Set(result.directAccountIds), new Set(['a', 'c']));
    assert.deepEqual(result.covered.map(value => [value.accountId, value.viaAccountId]), [['b', 'a']]);
    assert.deepEqual(result.conflicts, []);
  }
});
test('a verified unselected target is reported only for a source that actually remains direct', () => {
  const result = plan({ requestedAccountIds: ['a'], relations: [edge('a', 'b'), edge('b', 'c')] });
  assert.deepEqual(result.directAccountIds, ['a']); assert.deepEqual(result.covered, []);
  assert.deepEqual(result.unselectedSyncTargets.map(value => [value.sourceAccountId, value.targetAccountId]), [['a', 'b']]);
  assert.match(result.unselectedSyncTargets[0].reason, /尚未确认投递成功/);
});
test('two-node/even cycles keep executable sources; odd cycles surface unavoidable direct→direct sync conflicts', () => {
  const two = plan({ relations: [edge('a', 'b'), edge('b', 'a')] }); assert.deepEqual(two.directAccountIds, ['a']); assert.deepEqual(two.conflicts, []);
  const four = plan({ requestedAccountIds: ['a', 'b', 'c', 'd'], relations: [edge('a', 'b'), edge('b', 'c'), edge('c', 'd'), edge('d', 'a')] });
  assert.deepEqual(four.directAccountIds, ['a', 'c']); assert.deepEqual(four.conflicts, []);
  const three = plan({ requestedAccountIds: ['a', 'b', 'c'], relations: [edge('a', 'b'), edge('b', 'c'), edge('c', 'a')] });
  assert.deepEqual(three.directAccountIds, ['a', 'c']);
  assert.ok(three.conflicts.some(value => value.code === 'SYNC_CONFLICT' && value.sourceAccountId === 'c' && value.targetAccountId === 'a'));
});
test('multiple direct sources syncing one selected or unselected target are explicit blocking conflicts', () => {
  const relations = [edge('a', 'c'), edge('b', 'c')];
  for (const requestedAccountIds of [['a', 'b', 'c'], ['b', 'a', 'c'], ['a', 'b']]) {
    const result = plan({ requestedAccountIds, relations });
    assert.deepEqual(result.directAccountIds, requestedAccountIds.filter(id => id !== 'c'));
    assert.ok(result.conflicts.some(value => value.code === 'SYNC_CONFLICT' && value.targetAccountId === 'c' && value.sourceAccountIds.length === 2));
    if (requestedAccountIds.includes('c')) assert.equal(result.covered[0].viaAccountId, requestedAccountIds[0]);
  }
});
test('conflicting duplicate observations fail closed; identical copies collapse deterministically', () => {
  const result = plan({ relations: [edge(), edge('a', 'b', { id: 'new-off', enabled: false })] });
  assert.deepEqual(result.directAccountIds, ['a', 'b']); assert.ok(result.unknown.some(value => value.code === 'RELATION_AMBIGUOUS'));
  const identical = plan({ relations: [edge('a', 'b', { id: 'z-copy' }), edge('a', 'b', { id: 'a-copy' })] });
  assert.deepEqual(identical.directAccountIds, ['a']); assert.equal(identical.covered[0].relationId, 'a-copy');
});
test('planner is immutable and independent of relation array order, retaining requested order', () => {
  const input = { accounts: structuredClone(accounts), requestedAccountIds: ['c', 'b', 'a'], contentType: 'video', relations: [edge('a', 'b'), edge('b', 'c')], now: NOW };
  const before = JSON.stringify(input);
  const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
  freeze(input); const result = buildSyncPlan(input); assert.equal(JSON.stringify(input), before);
  assert.deepEqual(result, buildSyncPlan({ ...input, relations: input.relations.slice().reverse() }));
});
test('deterministic graph coverage always partitions the request and is backed by one running direct edge', () => {
  const ids = ['a', 'b', 'c', 'd']; let seed = 77;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  for (let graph = 0; graph < 50; graph++) {
    const requestedAccountIds = ids.slice().sort(() => random() - 0.5), relations = [];
    for (const source of ids) for (const target of ids) if (source !== target && random() < 0.3) relations.push(edge(source, target));
    const result = plan({ requestedAccountIds, relations }), directSet = new Set(result.directAccountIds);
    assert.ok(directSet.size >= 1);
    assert.deepEqual(new Set([...result.directAccountIds, ...result.covered.map(value => value.accountId)]), new Set(requestedAccountIds));
    for (const covered of result.covered) {
      assert.ok(!directSet.has(covered.accountId)); assert.ok(directSet.has(covered.viaAccountId));
      assert.ok(relations.some(value => value.id === covered.relationId && value.sourceAccountId === covered.viaAccountId && value.targetAccountId === covered.accountId));
    }
    assert.deepEqual(result.directAccountIds, requestedAccountIds.filter(id => directSet.has(id)));
    for (const relation of relations) if (directSet.has(relation.sourceAccountId) && directSet.has(relation.targetAccountId)) {
      assert.ok(result.conflicts.some(value => value.sourceAccountId === relation.sourceAccountId && value.targetAccountId === relation.targetAccountId));
    }
  }
});

console.log('PASS platform sync plan: ' + passed + ' groups including 50 generated graphs; no account/browser/data access. Covered remains unconfirmed delivery, never success.');
