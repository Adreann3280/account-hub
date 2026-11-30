'use strict';
// Only generated temporary fixtures. Never loads the real store or touches real data/.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');

const script = path.join(__dirname, 'purge-device-memory.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-purge-device-memory-'));
const dbFile = path.join(tmp, 'db.json');

function seed() {
  const db = {
    version: 1,
    accounts: [
      { id: 'acc_a', platform: 'douyin', name: 'A', updatedAt: '2026-01-01T00:00:00.000Z',
        fingerprint: { seed: 'seed-a', ua: 'UA-A', hardwareConcurrency: 8, deviceMemory: 16 } },
      { id: 'acc_b', platform: 'bilibili', name: 'B', updatedAt: '2026-01-02T00:00:00.000Z',
        fingerprint: { seed: 'seed-b', ua: 'UA-B', hardwareConcurrency: 12, deviceMemory: 32 } },
      // 天然幂等样本：本来就没有该字段
      { id: 'acc_c', platform: 'kuaishou', name: 'C', updatedAt: '2026-01-03T00:00:00.000Z',
        fingerprint: { seed: 'seed-c', ua: 'UA-C', hardwareConcurrency: 4 } },
    ],
    contents: [], logs: [], jobs: [],
  };
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
  return db;
}

// store 的 DB_FILE 是模块加载时按 env 算的，所以必须用 env 注入 AH_DATA_DIR 走子进程
function run(args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, AH_DATA_DIR: tmp, AH_PORT: '1', ...extraEnv },
    encoding: 'utf8',
  });
  return { code: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

function backups() {
  return fs.readdirSync(tmp).filter((name) => name.startsWith('db.json.pre-device-memory-'));
}

(async () => {
try {
  seed();
  const original = fs.readFileSync(dbFile);

  /* 1) dry-run 不动文件 */
  const dry = run([]);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /\[dry-run\] 扫描 3 个账号，命中 2 个/);
  assert.match(dry.out, /16×1/);
  assert.match(dry.out, /32×1/);
  assert.deepEqual(fs.readFileSync(dbFile), original, 'dry-run must not change a single byte');
  assert.equal(backups().length, 0, 'dry-run must not create a backup');
  assert.equal(fs.existsSync(dbFile + '.bak'), false, 'dry-run must not create db.json.bak either');

  /* 2) --apply 删字段，其他 fingerprint 字段与 updatedAt 原样保留 */
  const applied = run(['--apply']);
  assert.equal(applied.code, 0, applied.out);
  assert.match(applied.out, /\[apply\] 扫描 3 个账号，命中 2 个/);
  const after = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  assert.equal(after.accounts.length, 3);
  for (const acc of after.accounts) {
    assert.equal(Object.hasOwn(acc.fingerprint, 'deviceMemory'), false, acc.id + ' deviceMemory removed');
  }
  const [a, b, c] = after.accounts;
  assert.deepEqual(a.fingerprint, { seed: 'seed-a', ua: 'UA-A', hardwareConcurrency: 8 });
  assert.deepEqual(b.fingerprint, { seed: 'seed-b', ua: 'UA-B', hardwareConcurrency: 12 });
  assert.deepEqual(c.fingerprint, { seed: 'seed-c', ua: 'UA-C', hardwareConcurrency: 4 });
  assert.equal(a.updatedAt, '2026-01-01T00:00:00.000Z', 'updatedAt must not be refreshed');
  assert.equal(a.platform, 'douyin');

  /* 3) 自留备份存在，且含 2 处 deviceMemory */
  const files = backups();
  assert.equal(files.length, 1, 'exactly one timestamped backup');
  const backupText = fs.readFileSync(path.join(tmp, files[0]), 'utf8');
  assert.equal((backupText.match(/"deviceMemory"/g) || []).length, 2);
  assert.deepEqual(Buffer.from(backupText), original, 'backup is the pre-write snapshot');

  /* 4) 第二次 --apply：0 命中且完全不写盘 */
  const before2 = fs.readFileSync(dbFile);
  const stat2 = fs.statSync(dbFile);
  const second = run(['--apply']);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /\[apply\] 扫描 3 个账号，命中 0 个/);
  assert.match(second.out, /未写盘/);
  assert.deepEqual(fs.readFileSync(dbFile), before2, 'second apply must not change bytes');
  assert.equal(fs.statSync(dbFile).mtimeMs, stat2.mtimeMs, 'second apply must not touch mtime');
  assert.equal(backups().length, 1, 'second apply must not create another backup');

  /* 5) 非法参数 → 非 0 退出码 */
  const bad = run(['--nope']);
  assert.notEqual(bad.code, 0, bad.out);
  assert.match(bad.out, /无法识别的参数：--nope/);

  /* 6) 端口在监听 → 拒绝 --apply，不写盘也不留备份（这是唯一防事故分支，必须覆盖） */
  seed();
  const fresh = fs.readFileSync(dbFile);
  const srv = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const livePort = srv.address().port;
  try {
    const guarded = run(['--apply'], { AH_PORT: String(livePort) });
    assert.equal(guarded.code, 1, guarded.out);
    assert.match(guarded.out, new RegExp('检测到 ' + livePort + ' 端口正在监听'));
    assert.match(guarded.out, /请先停服务再加 --apply/);
    assert.deepEqual(fs.readFileSync(dbFile), fresh, 'refused apply must not touch db.json');
    assert.equal(backups().length, 1, 'refused apply must not create a backup');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }

  /* 7) AH_DATA_DIR 指向不存在的目录 → 必须报错退出，绝不能当成「0 命中」返回 0 */
  const missingDir = path.join(tmp, 'no-such-data-dir');
  const missing = run([], { AH_DATA_DIR: missingDir });
  assert.notEqual(missing.code, 0, 'nonexistent data dir must not exit 0: ' + missing.out);
  assert.match(missing.out, /未找到 .*db\.json/);
  assert.equal(fs.existsSync(missingDir), false, 'must not create the bogus data dir');

  /* 8) AH_DATA_DIR 显式空串 → 拒绝执行（store 会静默回退到真实 data/） */
  const empty = run([], { AH_DATA_DIR: '' });
  assert.notEqual(empty.code, 0, 'empty AH_DATA_DIR must not exit 0: ' + empty.out);
  assert.match(empty.out, /AH_DATA_DIR 为空/);

  console.log('PASS: dry-run leaves db.json byte-identical (no backup, no db.json.bak), --apply removes fingerprint.deviceMemory only ' +
    '(seed/ua/hardwareConcurrency and updatedAt preserved), timestamped pre-write backup holds the 2 original hits, ' +
    'second --apply reports 0 hits with no write/mtime change, unknown flag exits non-zero, listening port refuses ' +
    '--apply without writing, nonexistent/empty AH_DATA_DIR exit non-zero instead of reporting 0 hits. Temporary fixtures only.');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  const absolute = path.resolve(tmp), parent = path.resolve(os.tmpdir());
  if (path.dirname(absolute) === parent && path.basename(absolute).startsWith('ah-purge-device-memory-')) {
    fs.rmSync(absolute, { recursive: true, force: true });
  }
}
})();
