'use strict';
/**
 * lib/job-purge.js 的离线单元测试：不启浏览器、不碰真实 data/。
 * 全部在临时目录里造 db.json + uploads，跑完删掉。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-job-purge-'));
const dataDir = path.join(tmp, 'data');
const uploadDir = path.join(dataDir, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

function write(rel, bytes) {
  const full = path.join(uploadDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.alloc(bytes, 7));
  return full;
}

// ---- 素材：3 个任务各自独占 + 1 个内容封面 + 1 个不属于本系统命名的文件 ----
const voidVideo = write('1793000000000-aaaaaaaa.mp4', 100);
const keptVideo = write('1793000000002-bbbbbbbb.mp4', 300);
const contentCover = write('1793000000003-dddddddd.jpg', 400);
const voidShot = write('job_aaaaaaaaaaaa/acc_1111aaaa.png', 10);
const keptShot = write('job_bbbbbbbbbbbb/acc_2222bbbb.png', 20);
const foreignInJobDir = write('job_aaaaaaaaaaaa/notes.txt', 5); // 命名不符：不许删
const manualFile = write('my-original.mp4', 50); // 手工上传的原始命名：不许删
const emptyJobDir = path.join(uploadDir, 'job_eeeeeeeeeeee'); // 空目录：只清空目录
fs.mkdirSync(emptyJobDir, { recursive: true });
const outsideFile = path.join(dataDir, 'outside.mp4');
fs.writeFileSync(outsideFile, Buffer.alloc(999, 1)); // 越界：不许删

const jobVoidA = {
  id: 'job_aaaaaaaaaaaa', status: 'finished', title: '全部失败的视频任务', createdAt: '2026-11-01T00:00:00.000Z',
  content: { video: { path: voidVideo } },
  items: [
    { accountId: 'acc_1', status: 'failed', message: '上传超时', screenshot: 'data/uploads/job_aaaaaaaaaaaa/acc_1111aaaa.png' },
    { accountId: 'acc_2', status: 'need_confirm', message: '待人工确认' },
  ],
};
const jobKept = {
  id: 'job_bbbbbbbbbbbb', status: 'finished', title: '成功过的任务', createdAt: '2026-11-02T00:00:00.000Z',
  content: { video: { path: keptVideo } },
  items: [{ accountId: 'acc_3', status: 'success', screenshot: 'data/uploads/job_bbbbbbbbbbbb/acc_2222bbbb.png' }],
};
const jobVoidC = {
  id: 'job_cccccccccccc', status: 'finished', title: '被跳过的任务', createdAt: '2026-11-03T00:00:00.000Z',
  // 越界引用（引用收集阶段就该被丢掉）+ 与保留任务共用同一个素材（绝不能删）
  content: { video: { path: 'data/uploads/../outside.mp4' }, cover: { path: keptVideo } },
  items: [{ accountId: 'acc_4', status: 'skipped', message: '平台不支持' }],
};
const jobActive = {
  id: 'job_dddddddddddd', status: 'pending', title: '还在跑的任务', createdAt: '2026-11-04T00:00:00.000Z',
  content: {}, items: [{ accountId: 'acc_5', status: 'pending' }],
};
const db = {
  version: 1, accounts: [], metrics: [], logs: [], accountMerges: [], inbox: [],
  contents: [{ id: 'cnt_1', accountId: 'acc_3', platform: 'douyin', title: '一条采集到的内容', cover: '/uploads/1793000000003-dddddddd.jpg' }],
  jobs: [jobVoidA, jobKept, jobVoidC, jobActive],
};
const dbFile = path.join(dataDir, 'db.json');
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// lib/store 在 require 时读 AH_DATA_DIR，必须先设好再 require
process.env.AH_DATA_DIR = dataDir;
const store = require('../lib/store');
const { planPurge, applyPurge, humanSize } = require('../lib/job-purge');

const settle = (ms = 260) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  // 这两个断言只关心任务/文件，用独立的空 uploadDir，免得"清空目录"的副作用干扰后面
  const stubUpload = path.join(tmp, 'stub-uploads');
  fs.mkdirSync(stubUpload, { recursive: true });

  // ---------- 1. dryRun（planPurge）不改任何东西 ----------
  const dbFileBefore = fs.statSync(dbFile).mtimeMs;
  const snapshotBefore = JSON.stringify(store.load());
  const plan = planPurge(store.load(), { scope: 'void', uploadDir });

  assert.equal(plan.jobs.length, 2, '只有 2 个「已结束且无成功条目」的任务');
  assert.deepEqual(plan.jobIds.sort(), ['job_aaaaaaaaaaaa', 'job_cccccccccccc']);
  assert.equal(plan.jobs.find((j) => j.id === 'job_aaaaaaaaaaaa').counts.failed, 1);
  assert.equal(plan.jobs.find((j) => j.id === 'job_aaaaaaaaaaaa').counts.need_confirm, 1);
  assert.equal(plan.files.length, 2, '作废任务独占的视频 + 现场截图');
  assert.equal(plan.bytes, 110);
  assert.equal(plan.freedHuman, humanSize(110));
  assert.ok(plan.files.every((f) => !path.relative(uploadDir, f.path).startsWith('..')), '计划里的文件都在上传目录内');
  assert.ok(!plan.files.some((f) => f.path === outsideFile), '越界引用不进计划');
  assert.ok(!plan.files.some((f) => path.resolve(f.path) === path.resolve(keptVideo)), '作废任务与保留任务共用的素材不进计划');
  assert.deepEqual(plan.errors.map((e) => path.basename(e.path)), ['notes.txt'], '命名不符的文件只记 error，不删');

  assert.equal(JSON.stringify(store.load()), snapshotBefore, 'planPurge 不改数据库');
  assert.equal(fs.statSync(dbFile).mtimeMs, dbFileBefore, 'planPurge 不落盘');
  for (const file of [voidVideo, voidShot, keptVideo, keptShot, contentCover, foreignInJobDir, manualFile, outsideFile]) {
    assert.ok(fs.existsSync(file), 'dry-run 后仍然存在：' + file);
  }
  assert.equal(planPurge(store.load(), { scope: 'finished', uploadDir }).jobs.length, 3, 'finished 口径包含成功过的任务');
  assert.throws(() => planPurge(store.load(), { scope: 'bogus', uploadDir }), /scope/);

  // ---------- 2. 越界路径在 apply 阶段仍被拦（手工构造的脏计划） ----------
  const tampered = applyPurge({ load: () => ({ jobs: [] }), deleteJobsByIds: () => 0 }, {
    uploadDir: stubUpload, jobIds: [], files: [{ path: outsideFile, size: 999 }],
  });
  assert.equal(tampered.removedFiles, 0);
  assert.equal(tampered.errors.length, 1);
  assert.ok(fs.existsSync(outsideFile), '上传目录之外的文件绝不删');

  // 目录内但命名不属于本系统（手工放的原始素材）：脏计划也不能删
  const unmanagedPlan = applyPurge({ load: () => ({ jobs: [] }), deleteJobsByIds: () => 0 }, {
    uploadDir: stubUpload, jobIds: [], files: [{ path: manualFile, size: 50 }],
  });
  assert.equal(unmanagedPlan.removedFiles, 0);
  assert.ok(fs.existsSync(manualFile), '命名不在白名单里的文件不删');

  // ---------- 3. applyPurge 只调一次 deleteJobsByIds（计数桩） ----------
  const calls = [];
  const stubResult = applyPurge(
    { load: () => ({ jobs: db.jobs }), deleteJobsByIds: (ids) => { calls.push(ids.slice()); return ids.length; } },
    { uploadDir: stubUpload, jobIds: ['job_aaaaaaaaaaaa', 'job_cccccccccccc'], files: [] },
  );
  assert.equal(calls.length, 1, '一次批量删除，不循环调 deleteJob');
  assert.deepEqual(calls[0].sort(), ['job_aaaaaaaaaaaa', 'job_cccccccccccc']);
  assert.equal(stubResult.removedJobs, 2);

  // ---------- 4. 真删：任务记录 + 独占素材，保留任务与 contents 不动 ----------
  const realRename = fs.renameSync;
  let dbWrites = 0;
  fs.renameSync = function (from, to) {
    if (path.resolve(String(to)) === path.resolve(store.DB_FILE)) dbWrites++;
    return realRename.call(fs, from, to);
  };
  let result;
  try {
    result = applyPurge(store, planPurge(store.load(), { scope: 'void', uploadDir }));
    await settle(); // deleteJobsByIds 走的是 120ms debounce 落盘，等它写完再数
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(result.removedJobs, 2);
  assert.equal(result.removedFiles, 2);
  assert.equal(result.freedBytes, 110);
  assert.equal(result.removedDirs, 1, '只清空目录（job_eeeeeeeeeeee 是空的）');
  assert.equal(dbWrites, 1, '一次批量删除只落盘一次（2 条任务不是 2 次写库）');
  assert.equal(result.errors.length, 0, '该删的都删掉了：命名不符的文件只在计划的 errors 里记过');

  const after = store.load();
  assert.deepEqual(after.jobs.map((j) => j.id), ['job_bbbbbbbbbbbb', 'job_dddddddddddd']);
  assert.equal(after.contents.length, 1, 'contents 一条都不许动');
  assert.equal(after.inbox.length, 0);

  assert.ok(!fs.existsSync(voidVideo), '作废任务的视频已回收');
  assert.ok(!fs.existsSync(voidShot), '作废任务的现场截图已回收');
  assert.ok(!fs.existsSync(emptyJobDir), '空目录已删除');
  assert.ok(fs.existsSync(path.dirname(voidShot)), '还有不放心的文件（notes.txt）时目录要保留');
  assert.ok(fs.existsSync(keptVideo), '保留任务的视频还在');
  assert.ok(fs.existsSync(keptShot), '保留任务的截图还在');
  assert.ok(fs.existsSync(contentCover), 'contents 引用的封面还在');
  assert.ok(fs.existsSync(foreignInJobDir), '命名不符的文件没被删');
  assert.ok(fs.existsSync(manualFile), '手工命名的原始素材没被删');
  assert.ok(fs.existsSync(outsideFile), '越界文件没被删');

  // 刷新到磁盘后重新读一遍：删除结果是持久化的
  store.flush();
  const onDisk = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  assert.deepEqual(onDisk.jobs.map((j) => j.id), ['job_bbbbbbbbbbbb', 'job_dddddddddddd']);

  // 幂等：再跑一次没有可删的东西
  const again = applyPurge(store, planPurge(store.load(), { scope: 'void', uploadDir }));
  assert.deepEqual([again.removedJobs, again.removedFiles, again.freedBytes], [0, 0, 0]);

  console.log('PASS: 作废任务（无成功条目）连带独占素材被回收；成功过的/执行中的任务、contents、命名不符与越界文件全部保留；' +
    'dry-run 零改动；批量删除只落盘一次。');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((error) => {
  console.error(error);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exitCode = 1;
});
