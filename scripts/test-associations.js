'use strict';
// 纯文件级用例：临时目录 + 假 store，不碰真实 data 目录，不开浏览器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAssociations } = require('../lib/associations');
const FILE_NAME = 'associations.json';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-associations-'));
const KNOWN = new Set(['acc_a', 'acc_b', 'acc_c', 'acc_x', 'acc_y']);
const store = { getAccount: (id) => (KNOWN.has(id) ? { id, platform: 'toutiao' } : null) };
let clock = Date.parse('2026-11-07T10:00:00.000Z');
const at = () => new Date(clock).toISOString();

function fresh(name = 'default') {
  const dataDir = path.join(dir, name.replace(/\W/g, '_'));
  fs.mkdirSync(dataDir, { recursive: true });
  return { instance: createAssociations({ store, dataDir, now: () => clock }), file: path.join(dataDir, FILE_NAME) };
}
let passed = 0;
function test(label, fn) {
  try { fn(); passed++; console.log('PASS: ' + label); } catch (error) { console.error('FAIL: ' + label); throw error; }
}

test('文件不存在时返回空表且不写盘', () => {
  const { instance, file: target } = fresh('missing.json');
  assert.deepEqual(instance.read(), { relations: [], updatedAt: null });
  assert.deepEqual(instance.list(), []);
  assert.equal(fs.existsSync(target), false, 'read 绝不创建文件');
});

test('upsert 新增：生成 rel_ 前缀 id、形态去重、默认启用、写 updatedAt', () => {
  const { instance, file: target } = fresh('create.json');
  const relations = instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_b',
    contentTypes: ['video', 'video', 'unknown', 'article'], note: '  车展视频  ' });
  assert.equal(relations.length, 1);
  assert.match(relations[0].id, /^rel_[0-9a-f]{8}$/);
  assert.deepEqual(relations[0].contentTypes, ['video', 'article']);
  assert.equal(relations[0].enabled, true);
  assert.equal(relations[0].note, '车展视频');
  assert.equal(relations[0].createdAt, at());
  assert.equal(relations[0].updatedAt, at());
  const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(raw.updatedAt, at());
  assert.equal(raw.relations.length, 1);
  assert.equal(fs.existsSync(target + '.tmp'), false, '原子写不留 tmp');
});

test('同一对账号再次 upsert 只更新那一行，不新增重复行', () => {
  const { instance } = fresh('idempotent.json');
  const first = instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['video'] });
  clock += 60 * 1000;
  const second = instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['imageText'] });
  assert.equal(second.length, 1);
  assert.equal(second[0].id, first[0].id, 'id 必须稳定');
  assert.deepEqual(second[0].contentTypes, ['imageText']);
  assert.equal(second[0].createdAt, first[0].createdAt);
  assert.equal(second[0].updatedAt, at());
  assert.equal(instance.list().length, 1);
});

test('带 id 更新只改传进来的字段（前端「启用」勾选走这条路）', () => {
  const { instance } = fresh('toggle.json');
  const [relation] = instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['video', 'article'] });
  const [updated] = instance.upsert({ id: relation.id, enabled: false });
  assert.equal(updated.id, relation.id);
  assert.equal(updated.enabled, false);
  assert.deepEqual(updated.contentTypes, ['video', 'article'], '不传形态就保持原样');
  assert.equal(updated.sourceAccountId, 'acc_a');
  const [enabled] = instance.upsert({ id: relation.id, enabled: true });
  assert.equal(enabled.enabled, true);
});

test('非法入参抛中文错误：账号不存在 / 自关联 / 形态为空', () => {
  const { instance } = fresh('invalid.json');
  assert.throws(() => instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_missing', contentTypes: ['video'] }), /目标账号不存在/);
  assert.throws(() => instance.upsert({ sourceAccountId: 'acc_missing', targetAccountId: 'acc_b', contentTypes: ['video'] }), /源账号不存在/);
  assert.throws(() => instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_a', contentTypes: ['video'] }), /不能是同一个/);
  assert.throws(() => instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['bogus'] }), /至少选择一种内容形态/);
  assert.throws(() => instance.upsert({ contentTypes: ['video'] }), /请选择源账号和目标账号/);
  assert.equal(instance.list().length, 0, '校验失败不落盘');
});

test('remove：删掉返回 true，不存在返回 false', () => {
  const { instance } = fresh('remove.json');
  const [relation] = instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['video'] });
  assert.equal(instance.remove('rel_nothing'), false);
  assert.equal(instance.remove(relation.id), true);
  assert.deepEqual(instance.list(), []);
  assert.equal(instance.remove(relation.id), false);
});

test('写盘结果一定能读回来：非法形态不落盘，批量新增的 id 互不重复', () => {
  const { instance, file: target } = fresh('roundtrip.json');
  const [relation] = instance.upsert({ sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['video', 'bogus'] });
  assert.deepEqual(relation.contentTypes, ['video'], '返回值就已经是归一化后的形态');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')).relations[0].contentTypes, ['video'], '非法形态不能写进文件');
  assert.deepEqual(instance.list()[0].contentTypes, ['video'], '写进去的一定读得回来（否则就是「面板显示启用、分发不生效」）');
  const ids = new Set([relation.id]);
  for (const [from, to] of [['acc_x', 'acc_a'], ['acc_x', 'acc_b'], ['acc_x', 'acc_c'], ['acc_y', 'acc_a'], ['acc_y', 'acc_b'], ['acc_y', 'acc_c'], ['acc_a', 'acc_c']]) {
    const row = instance.upsert({ sourceAccountId: from, targetAccountId: to, contentTypes: ['video'] })
      .find((item) => item.sourceAccountId === from && item.targetAccountId === to);
    assert.ok(row, '新增的关联必须出现在返回列表里');
    assert.match(row.id, /^rel_[0-9a-f]{8}$/);
    assert.equal(ids.has(row.id), false, '新 id 不能和已有 id 撞');
    ids.add(row.id);
  }
  const stored = instance.list();
  assert.equal(stored.length, ids.size, '每一行都必须能读回来（撞 id 会被归一化静默丢掉）');
});

test('坏 JSON / 坏行容错：读取不抛、不写盘，脏行直接丢弃', () => {
  const { instance, file: target } = fresh('broken.json');
  fs.writeFileSync(target, '{ this is not json');
  assert.deepEqual(instance.read(), { relations: [], updatedAt: null });
  assert.equal(fs.readFileSync(target, 'utf8'), '{ this is not json', '读坏文件不能覆盖用户文件');
  fs.writeFileSync(target, JSON.stringify({ updatedAt: '2026-11-01T00:00:00.000Z', relations: [
    null,
    { sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['video'] },
    { sourceAccountId: '', targetAccountId: 'acc_b', contentTypes: ['video'] },
    { sourceAccountId: 'acc_a', targetAccountId: 'acc_a', contentTypes: ['video'] },
    { sourceAccountId: 'acc_a', targetAccountId: 'acc_c', contentTypes: ['bogus', 'unknown'] },
    { sourceAccountId: 'acc_b', targetAccountId: 'acc_c', contentTypes: ['article', 'article', 'video'], enabled: true },
    { sourceAccountId: 'acc_b', targetAccountId: 'acc_c', contentTypes: ['imageText'], enabled: false },
  ] }));
  const read = instance.read();
  assert.equal(read.updatedAt, '2026-11-01T00:00:00.000Z');
  assert.deepEqual(read.relations.map((row) => [row.sourceAccountId, row.targetAccountId, row.contentTypes, row.enabled]), [
    ['acc_a', 'acc_b', ['video'], false],
    ['acc_b', 'acc_c', ['imageText'], false],
  ], '缺 id 用手改文件也能读；同对账号保留最后一条；形态去重并过滤非法值');
  assert.match(read.relations[0].id, /^rel_/);
});

test('enabled 只认真正的 true（字符串 "true" 视为未启用）', () => {
  const { instance, file: target } = fresh('enabled.json');
  fs.writeFileSync(target, JSON.stringify({ relations: [
    { id: 'rel_1', sourceAccountId: 'acc_a', targetAccountId: 'acc_b', contentTypes: ['video'], enabled: 'true' },
  ] }));
  assert.equal(instance.list()[0].enabled, false);
});

console.log('PASS associations: ' + passed + ' groups; 临时目录 ' + dir + ' 随后删除');
fs.rmSync(dir, { recursive: true, force: true });
