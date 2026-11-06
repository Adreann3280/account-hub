'use strict';
// 离线回归：微信快照「单副本」清理的删除边界与回滚行为。
// 全程在临时目录里跑（YICHEN_VAULT_DIR 覆盖），不碰真实快照库、不启动微信、不联网。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UUIDS = {
  a: 'aaaaaaaa-1111-4222-8333-444444444444',
  b: 'bbbbbbbb-1111-4222-8333-444444444444',
  c: 'cccccccc-1111-4222-8333-444444444444',
  d: 'dddddddd-1111-4222-8333-444444444444',
  e: 'eeeeeeee-1111-4222-8333-444444444444',
};

const roots = [];
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-wechat-vault-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'snapshots'), { recursive: true });
  process.env.YICHEN_VAULT_DIR = root;
  return root;
}

function makeSnapshot(root, id, opts = {}) {
  const dir = path.join(root, 'snapshots', id);
  fs.mkdirSync(path.join(dir, 'message'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'message', 'message_0.db'), Buffer.alloc(opts.size || 2048, 7));
  if (opts.manifest !== false) {
    fs.writeFileSync(
      path.join(dir, 'snapshot-manifest.json'),
      JSON.stringify({
        snapshot_id: id,
        captured_at: '2026-11-03T10:00:00.000Z',
        status: 'complete',
        // 故意多登记一个不存在的库，用来造「清单齐全但文件缺失」的坏快照
        databases: [{ database: 'message/message_0.db' }].concat(
          opts.ghostDb ? [{ database: 'contact/contact.db' }] : []
        ),
      })
    );
  }
  if (opts.failed) {
    fs.writeFileSync(path.join(dir, 'capture-failed.json'), JSON.stringify({ status: 'incomplete' }));
  }
  return dir;
}

function writeLatest(root, snapshotPath, extra = {}) {
  fs.writeFileSync(
    path.join(root, 'latest.json'),
    JSON.stringify(Object.assign({ status: 'complete', snapshot: snapshotPath, source_id: 'x' }, extra))
  );
}

const vault = require('../lib/wechat-vault');

const main = () => {
  // ---------- 场景 1：三份快照 + 一堆「不该动」的东西 ----------
  const root = mkRoot();
  const a = makeSnapshot(root, UUIDS.a, { size: 4096 });
  const b = makeSnapshot(root, UUIDS.b, { size: 2048 });
  const c = makeSnapshot(root, UUIDS.c); // 没有清单 = 半成品
  writeLatest(root, b);

  // 快照目录里常见的「非采集产物」：手工备份目录、说明文件
  const manual = path.join(root, 'snapshots', 'manual-backup');
  fs.mkdirSync(manual, { recursive: true });
  fs.writeFileSync(path.join(manual, 'keep.txt'), 'do not touch');
  const notes = path.join(root, 'snapshots', 'notes.txt');
  fs.writeFileSync(notes, 'do not touch');

  // 同名 UUID 的 junction 指向库外目录：名字能骗过正则，但必须因为「是链接」被跳过
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-vault-outside-'));
  roots.push(outside);
  const outsideFile = path.join(outside, 'precious.db');
  fs.writeFileSync(outsideFile, 'important');
  let junctionMade = false;
  try {
    fs.symlinkSync(outside, path.join(root, 'snapshots', UUIDS.e), 'junction');
    junctionMade = true;
  } catch (e) {}

  const plan = vault.prune({ apply: false });
  assert.equal(plan.total, 3, '只把 UUID 目录算进候选');
  assert.equal(plan.kept.id, UUIDS.b, '保留 latest.json 指向的那份');
  assert.deepEqual(plan.deleted.map((x) => x.id).sort(), [UUIDS.a, UUIDS.c].sort(), '干跑只出计划');
  assert.ok(plan.freedBytes >= 4096 + 2048, '释放量按实际文件算');
  assert.ok(fs.existsSync(a) && fs.existsSync(c), '干跑绝不落刀');
  assert.ok(plan.ignored.some((x) => x.name === 'manual-backup'), '非 UUID 目录要报告为忽略');
  assert.ok(plan.ignored.some((x) => x.name === 'notes.txt'), '非目录要报告为忽略');
  if (junctionMade) {
    assert.ok(plan.ignored.some((x) => x.name === UUIDS.e), 'UUID 命名的链接也必须跳过');
  }

  // ---------- 场景 2：真删 ----------
  const applied = vault.prune({ apply: true });
  assert.equal(applied.deleted.length, plan.deleted.length);
  assert.ok(fs.existsSync(b), '保留的那份还在');
  assert.ok(!fs.existsSync(a) && !fs.existsSync(c), '旧份已删除');
  assert.ok(fs.existsSync(manual) && fs.existsSync(notes), '非采集产物一个不动');
  assert.ok(fs.existsSync(path.join(root, 'latest.json')), 'latest.json 不在清理范围');
  assert.ok(fs.existsSync(path.join(root, 'snapshots')), 'snapshots 目录本身不动');
  if (junctionMade) {
    assert.ok(fs.existsSync(outsideFile), '链接指向的外部文件绝不能被连带删掉');
  }
  // 再跑一次应当是空操作
  const again = vault.prune({ apply: true });
  assert.equal(again.deleted.length, 0, '第二轮无事可做');
  assert.equal(again.kept.id, UUIDS.b);

  // ---------- 场景 2b：单次上限，积压分批消化 ----------
  const rb = mkRoot();
  const keepB = makeSnapshot(rb, UUIDS.b);
  makeSnapshot(rb, UUIDS.a);
  makeSnapshot(rb, UUIDS.c);
  makeSnapshot(rb, UUIDS.d);
  writeLatest(rb, keepB);
  const part = vault.prune({ apply: true, maxDelete: 2 });
  assert.equal(part.deleted.length, 2, '单次最多处理 2 份');
  assert.equal(part.remaining, 1, '剩下的报给下一轮');
  assert.equal(fs.readdirSync(path.join(rb, 'snapshots')).length, 2, '这轮删 2 份，还剩保留 1 份 + 待删 1 份');
  const rest = vault.prune({ apply: true, maxDelete: 2 });
  assert.equal(rest.deleted.length, 1);
  assert.equal(rest.remaining, 0);
  assert.equal(fs.readdirSync(path.join(rb, 'snapshots')).length, 1, '分两轮后也是单副本');
  assert.ok(fs.existsSync(keepB), '保留的那份始终不动');

  // ---------- 场景 3：latest.json 缺失 → 一份都不动 ----------
  const r3 = mkRoot();
  makeSnapshot(r3, UUIDS.a);
  makeSnapshot(r3, UUIDS.b);
  let res = vault.prune({ apply: true });
  assert.ok(res.blocked, '没有指针时必须拦下');
  assert.equal(res.deleted.length, 0);
  assert.equal(fs.readdirSync(path.join(r3, 'snapshots')).length, 2);

  // ---------- 场景 4：latest 指向不存在的目录 → 一份都不动 ----------
  writeLatest(r3, path.join(r3, 'snapshots', UUIDS.d));
  res = vault.prune({ apply: true });
  assert.ok(res.blocked);
  assert.equal(res.deleted.length, 0);

  // ---------- 场景 5：latest 指向的快照缺库文件（坏）→ 一份都不动 ----------
  const bad = makeSnapshot(r3, UUIDS.c, { ghostDb: true });
  writeLatest(r3, bad);
  res = vault.prune({ apply: true });
  assert.ok(res.blocked, '最新那份不可用时不许清理其它');
  assert.equal(res.deleted.length, 0);

  // ---------- 场景 6：latest 指向半成品（有 capture-failed.json）→ 一份都不动 ----------
  const half = makeSnapshot(r3, UUIDS.d, { failed: true });
  writeLatest(r3, half);
  res = vault.prune({ apply: true });
  assert.ok(res.blocked);
  assert.equal(res.deleted.length, 0);
  assert.ok(fs.existsSync(half), '半成品在没确认新快照可用前也不删');

  // ---------- 场景 7：恢复正常指针后，旧份和半成品一起被清 ----------
  writeLatest(r3, path.join(r3, 'snapshots', UUIDS.a));
  res = vault.prune({ apply: true });
  assert.equal(res.blocked, '');
  assert.equal(res.kept.id, UUIDS.a);
  assert.deepEqual(res.deleted.map((x) => x.id).sort(), [UUIDS.b, UUIDS.c, UUIDS.d].sort());
  assert.equal(fs.readdirSync(path.join(r3, 'snapshots')).length, 1, '稳态只剩 1 份');

  // ---------- 场景 8：latest 越界（指向快照目录之外）→ 一份都不动 ----------
  const r8 = mkRoot();
  makeSnapshot(r8, UUIDS.a);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-vault-elsewhere-'));
  roots.push(elsewhere);
  writeLatest(r8, elsewhere);
  res = vault.prune({ apply: true });
  assert.ok(res.blocked, '越过快照根的指针必须拒绝');
  assert.equal(res.deleted.length, 0);

  // ---------- 场景 9：占用中的目录不硬删（模拟杀不掉的情况） ----------
  // Windows 上没法稳定复现「文件被占用」，这里只验证 skipped 会被如实报告而不是抛异常：
  // 用只读目录制造删除失败，断言不抛出、结果里记为 skipped。
  const r9 = mkRoot();
  makeSnapshot(r9, UUIDS.a);
  const keep9 = makeSnapshot(r9, UUIDS.b);
  writeLatest(r9, keep9);
  const locked = path.join(r9, 'snapshots', UUIDS.a);
  let lockedOk = false;
  try {
    fs.chmodSync(path.join(locked, 'message', 'message_0.db'), 0o444);
    fs.chmodSync(path.join(locked, 'message'), 0o555);
    lockedOk = true;
  } catch (e) {}
  res = vault.prune({ apply: true });
  assert.ok(Array.isArray(res.skipped), '删除失败要进 skipped 而不是抛错');
  assert.ok(res.kept && res.kept.id === UUIDS.b);
  if (lockedOk) {
    try {
      fs.chmodSync(path.join(locked, 'message'), 0o755);
    } catch (e) {}
  }

  // ---------- 场景 10：格式与统计 ----------
  assert.equal(vault.formatBytes(0), '0 B');
  assert.equal(vault.formatBytes(1536), '1.5 KB');
  assert.ok(/GB$/.test(vault.formatBytes(40 * 1024 ** 3)));
  const usage = vault.usage();
  assert.ok(usage.snapshots >= 1 && typeof usage.bytes === 'number');
  assert.ok(usage.root, 'usage 要能报出根目录，UI 才能显示给用户');

  console.log('PASS: 旧快照只删本次产物、非采集文件与链接一律不动、指针异常时一份不删、稳态单副本。');
};

try {
  main();
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (e) {}
  }
}
