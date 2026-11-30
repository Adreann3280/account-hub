'use strict';
// 纯函数用例：只用手工关联表 + 合成账号，不碰 store / 浏览器 / 平台请求。
const assert = require('node:assert/strict');
const { buildSyncPlan } = require('../lib/platform-sync-plan');
const { getPlatform } = require('../lib/platforms');

const accounts = [
  { id: 'a', platform: 'douyin', nickname: '同名公司' },
  { id: 'b', platform: 'toutiao', nickname: '同名公司' },
  { id: 'c', platform: 'weibo', nickname: '同名公司' },
  { id: 'd', platform: 'bilibili', nickname: '同名公司' },
  { id: 'dcd', platform: 'dongchedi', nickname: '同名公司' },
  { id: 'manual', platform: 'xiaohongshu', nickname: '同名公司' },
  { id: 'unsupported', platform: 'qq', nickname: '同名公司' },
];
const account = (id) => accounts.find((value) => value.id === id);
function relation(sourceId = 'a', targetId = 'b', patch = {}) {
  return { id: 'rel_' + sourceId + '_' + targetId, sourceAccountId: sourceId, targetAccountId: targetId,
    contentTypes: ['video'], enabled: true, note: '', ...patch };
}
const plan = (options) => buildSyncPlan({ accounts, requestedAccountIds: ['a', 'b'], contentType: 'video',
  relations: [relation()], ...options });
const direct = (options) => plan(options).directAccountIds;
let passed = 0;
function test(label, fn) { fn(); passed++; console.log('PASS: ' + label); }
/** 只有「本地能判」的项会拒绝；被拒绝的关联一律进 unknown，账号仍直接发送 */
function noSkip(value, options = {}) {
  const result = plan({ relations: [value], ...options });
  assert.deepEqual(result.covered, []);
  assert.deepEqual(result.directAccountIds, result.requestedAccountIds);
  assert.ok(result.unknown.length > 0, '被拒绝的关联必须给出原因');
  return result;
}

test('手工关联：源账号覆盖目标账号，目标不直接发送，且不宣称同步成功', () => {
  const result = plan();
  assert.deepEqual(result.directAccountIds, ['a']);
  assert.deepEqual(result.covered.map((row) => [row.accountId, row.viaAccountId, row.relationId]), [['b', 'a', 'rel_a_b']]);
  assert.match(result.covered[0].reason, /尚未确认同步成功/);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.unknown, []);
});

test('没有关联时全部直接发送，同名账号也不会被推断成关联', () => {
  assert.deepEqual(direct({ relations: [] }), ['a', 'b']);
  const duplicates = structuredClone(accounts);
  duplicates[1].nickname = duplicates[0].nickname;
  assert.deepEqual(direct({ accounts: duplicates, relations: [] }), ['a', 'b']);
});

test('停用 / enabled 非 true / 形态不含当前类型 / 形态缺失 → 保留直接发送并给出原因', () => {
  const disabled = noSkip(relation('a', 'b', { enabled: false }));
  assert.ok(disabled.unknown.some((row) => row.code === 'RELATION_DISABLED'));
  noSkip(relation('a', 'b', { enabled: 'true' }));
  const shape = noSkip(relation('a', 'b', { contentTypes: ['article'] }));
  assert.ok(shape.unknown.some((row) => row.code === 'CONTENT_TYPE_UNSUPPORTED'));
  noSkip(relation('a', 'b', { contentTypes: undefined }));
  noSkip(relation('a', 'b', { contentTypes: 'video' }));
  // 形态独立：图文关联不影响视频，反过来也一样
  assert.deepEqual(direct({ relations: [relation('a', 'b', { contentTypes: ['imageText'] })], contentType: 'imageText' }), ['a']);
  assert.deepEqual(direct({ relations: [relation('a', 'b', { contentTypes: ['imageText'] })], contentType: 'video' }), ['a', 'b']);
});

test('自关联、账号不存在、格式无效都进 unknown，绝不覆盖', () => {
  assert.ok(noSkip(relation('a', 'a'), { requestedAccountIds: ['a'] }).unknown.some((row) => row.code === 'SELF_RELATION'));
  assert.ok(noSkip(relation('a', 'missing'), { requestedAccountIds: ['a', 'missing'] }).unknown.some((row) => row.code === 'ACCOUNT_NOT_FOUND'));
  assert.ok(noSkip(relation('missing', 'b'), { requestedAccountIds: ['missing', 'b'] }).unknown.some((row) => row.code === 'ACCOUNT_NOT_FOUND'));
  assert.ok(noSkip(null).unknown.some((row) => row.code === 'RELATION_INVALID'));
  assert.ok(noSkip('a->b').unknown.some((row) => row.code === 'RELATION_INVALID'));
  const absent = plan({ requestedAccountIds: ['missing-one', 'a'], relations: [] });
  assert.deepEqual(absent.directAccountIds, ['missing-one', 'a'], '找不到的账号仍按原请求直接发送');
  assert.ok(absent.unknown.some((row) => row.code === 'ACCOUNT_NOT_FOUND' && row.accountId === 'missing-one'));
});

test('源平台不支持自动发布（公众号/网易号/企鹅号/大鱼号）不能覆盖别的账号', () => {
  const qq = account('unsupported');
  assert.equal(getPlatform(qq.platform).capabilities.autoPublish, false);
  const result = noSkip(relation('unsupported', 'b'), { requestedAccountIds: ['unsupported', 'b'] });
  assert.ok(result.unknown.some((row) => row.code === 'SOURCE_UNSUPPORTED'));
  // 小红书这类普通平台照常成立
  const xhs = plan({ relations: [relation('manual', 'b', { contentTypes: ['imageText'] })], requestedAccountIds: ['manual', 'b'], contentType: 'imageText' });
  assert.deepEqual(xhs.directAccountIds, ['manual']);
});

test('目标平台已不存在 → TARGET_PLATFORM_UNKNOWN', () => {
  const broken = structuredClone(accounts);
  broken.find((row) => row.id === 'b').platform = 'not-a-platform';
  const result = plan({ accounts: broken, relations: [relation()] });
  assert.deepEqual(result.directAccountIds, ['a', 'b']);
  assert.ok(result.unknown.some((row) => row.code === 'TARGET_PLATFORM_UNKNOWN'));
});

test('源账号没被勾选时，它的关联完全不影响本次计划', () => {
  const absent = plan({ requestedAccountIds: ['b'] });
  assert.deepEqual(absent.directAccountIds, ['b']);
  assert.deepEqual(absent.covered, []);
  assert.deepEqual(absent.unknown, []);
});

test('未勾选的目标只进 unselectedSyncTargets（提示，不算覆盖）', () => {
  const result = plan({ requestedAccountIds: ['a'], relations: [relation('a', 'b'), relation('b', 'c')] });
  assert.deepEqual(result.directAccountIds, ['a']);
  assert.deepEqual(result.covered, []);
  assert.deepEqual(result.unselectedSyncTargets.map((row) => [row.sourceAccountId, row.targetAccountId]), [['a', 'b']]);
  assert.match(result.unselectedSyncTargets[0].reason, /尚未确认投递成功/);
});

test('A→B→C 不做第二跳推断：A、C 直接发，B 只等 A', () => {
  const relations = [relation('a', 'b'), relation('b', 'c')];
  for (const requestedAccountIds of [['a', 'b', 'c'], ['c', 'b', 'a']]) {
    const result = plan({ requestedAccountIds, relations });
    assert.deepEqual(new Set(result.directAccountIds), new Set(['a', 'c']));
    assert.deepEqual(result.covered.map((row) => [row.accountId, row.viaAccountId]), [['b', 'a']]);
  }
});

test('同步环取最早勾选的源：两环/四环不产生提醒，三环才出现提示且不阻断', () => {
  const two = plan({ relations: [relation('a', 'b'), relation('b', 'a')] });
  assert.deepEqual(two.directAccountIds, ['a']);
  assert.deepEqual(two.conflicts, []);
  const four = plan({ requestedAccountIds: ['a', 'b', 'c', 'd'], relations: [relation('a', 'b'), relation('b', 'c'), relation('c', 'd'), relation('d', 'a')] });
  assert.deepEqual(four.directAccountIds, ['a', 'c']);
  assert.deepEqual(four.conflicts, []);
  const three = plan({ requestedAccountIds: ['a', 'b', 'c'], relations: [relation('a', 'b'), relation('b', 'c'), relation('c', 'a')] });
  assert.deepEqual(three.directAccountIds, ['a', 'c']);
  assert.ok(three.conflicts.some((row) => row.code === 'SYNC_CONFLICT' && row.sourceAccountId === 'c' && row.targetAccountId === 'a'));
});

test('多源指向同一目标：写进 conflicts 作为提示，措辞明确不阻断', () => {
  const relations = [relation('a', 'c'), relation('b', 'c')];
  for (const requestedAccountIds of [['a', 'b', 'c'], ['b', 'a', 'c'], ['a', 'b']]) {
    const result = plan({ requestedAccountIds, relations });
    assert.deepEqual(result.directAccountIds, requestedAccountIds.filter((id) => id !== 'c'));
    const conflict = result.conflicts.find((row) => row.targetAccountId === 'c' && row.sourceAccountIds && row.sourceAccountIds.length === 2);
    assert.ok(conflict);
    assert.match(conflict.reason, /不会阻断/);
    if (requestedAccountIds.includes('c')) assert.equal(result.covered[0].viaAccountId, requestedAccountIds[0]);
  }
});

test('同一对账号的重复行只认第一条，计划与关联数组顺序无关且不改入参', () => {
  const input = { accounts: structuredClone(accounts), requestedAccountIds: ['c', 'b', 'a'], contentType: 'video',
    relations: [relation('a', 'b'), relation('b', 'c')] };
  const before = JSON.stringify(input);
  const freeze = (value) => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } };
  freeze(input);
  const result = buildSyncPlan(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(result, buildSyncPlan({ ...input, relations: input.relations.slice().reverse() }));
  const duplicated = plan({ relations: [relation('a', 'b', { id: 'first' }), relation('a', 'b', { id: 'second', enabled: false })] });
  assert.deepEqual(duplicated.directAccountIds, ['a'], '重复行不制造歧义');
  assert.equal(duplicated.covered[0].relationId, 'first');
});

test('计划永远完整划分请求，覆盖边的源一定是直接发送的那个', () => {
  const ids = ['a', 'b', 'c', 'd'];
  let seed = 31;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  for (let graph = 0; graph < 50; graph++) {
    const requestedAccountIds = ids.slice().sort(() => random() - 0.5), relations = [];
    for (const source of ids) for (const target of ids) if (source !== target && random() < 0.3) relations.push(relation(source, target));
    const result = plan({ requestedAccountIds, relations }), directSet = new Set(result.directAccountIds);
    assert.ok(directSet.size >= 1);
    assert.deepEqual(new Set([...result.directAccountIds, ...result.covered.map((row) => row.accountId)]), new Set(requestedAccountIds));
    for (const covered of result.covered) {
      assert.ok(!directSet.has(covered.accountId));
      assert.ok(directSet.has(covered.viaAccountId));
      assert.ok(relations.some((row) => row.id === covered.relationId));
    }
    assert.deepEqual(result.directAccountIds, requestedAccountIds.filter((id) => directSet.has(id)));
  }
});

console.log('PASS platform sync plan: ' + passed + ' groups including 50 generated graphs; 只读手工关联表，不访问账号/浏览器/数据文件。');
