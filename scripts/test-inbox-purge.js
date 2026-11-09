'use strict';
/**
 * lib/inbox-purge.js 的离线单元测试：不起浏览器、不碰真实 data/。
 * 全部在临时目录里造 db.json + uploads，跑完删掉。
 *
 * 重点覆盖现网的两个坑：
 *   1) 两条同标题「新势力10月销量出炉」但素材不同 —— 绝不能判重；
 *   2) 素材还被某个 job 引用时，删条目不能连带把文件删掉。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-inbox-purge-'));
const dataDir = path.join(tmp, 'data');
const uploadDir = path.join(dataDir, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const DAY = 86400000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

function write(rel, bytes, mtimeMsAgo) {
  const full = path.join(uploadDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.alloc(bytes, 7));
  if (mtimeMsAgo) {
    const at = new Date(Date.now() - mtimeMsAgo);
    fs.utimesSync(full, at, at);
  }
  return full;
}
const media = (full) => ({ name: path.basename(full), sizeMB: 0.1, path: full, url: '/uploads/' + path.basename(full) });

// ---- 素材 ----
const usedVideo = write('1793000000001-aaaaaaaa.mp4', 100);
const pendingVideo = write('1793000000002-bbbbbbbb.mp4', 200);
const dupVideo = write('1793000000003-cccccccc.mp4', 300); // 两条重复条目共用
const staleVideo = write('1793000000004-dddddddd.mp4', 400);
const sharedVideo = write('1793000000005-eeeeeeee.mp4', 500); // 某个 job 也在引用
const orphanOld = write('1793000000006-ffffffff.mp4', 600, 2 * 3600000); // 2 小时前的孤儿
const orphanFresh = write('1793000000007-11111111.mp4', 700, 60000); // 1 分钟前：可能正在上传
const sameTitleVideo = write('1793000000008-22222222.mp4', 800); // 同标题不同素材
const manualFile = write('manual-note.png', 50); // 命名不属于本系统：永不删
const outsideFile = path.join(dataDir, 'outside.png');
fs.writeFileSync(outsideFile, Buffer.alloc(999, 1)); // 上传目录之外
const ghostPath = path.join(uploadDir, '1793000000099-deadbeef.mp4'); // 记录里引用了但磁盘上已没有

const items = [
  { id: 'inb_submitted', status: 'submitted', contentType: 'video', title: '已提交的视频', video: media(usedVideo), createdAt: iso(3 * DAY), updatedAt: iso(2 * DAY) },
  { id: 'inb_pending_fresh', status: 'pending', contentType: 'video', title: '今天收到的待处理', video: media(pendingVideo), createdAt: iso(60000), updatedAt: iso(60000) },
  { id: 'inb_discarded', status: 'discarded', contentType: 'imageText', title: '丢弃的图文', cover: media(manualFile), images: [], createdAt: iso(DAY), updatedAt: iso(DAY) },
  { id: 'inb_stale', status: 'pending', contentType: 'video', title: '15 天没动的待处理', video: media(staleVideo), createdAt: iso(20 * DAY), updatedAt: iso(15 * DAY) },
  // 重复组：同标题 + 同素材（pending 的那条该留，editing 那条判重）
  { id: 'inb_dup_keep', status: 'pending', contentType: 'video', title: '新势力10月销量出炉', video: media(dupVideo), createdAt: iso(DAY), updatedAt: iso(DAY) },
  { id: 'inb_dup_drop', status: 'editing', contentType: 'video', title: '新势力10月销量出炉', video: media(dupVideo), createdAt: iso(2 * DAY), updatedAt: iso(2 * DAY) },
  // 现网对照：同标题、素材不同 —— 两条都得留
  { id: 'inb_same_title_other', status: 'pending', contentType: 'video', title: '新势力10月销量出炉', video: media(sameTitleVideo), createdAt: iso(1.5 * DAY), updatedAt: iso(1.5 * DAY) },
  { id: 'inb_shared_with_job', status: 'submitted', contentType: 'video', title: '任务还在用的素材', video: media(sharedVideo), jobId: 'job_aaaaaaaaaaaa', createdAt: iso(2 * DAY), updatedAt: iso(2 * DAY) },
  { id: 'inb_outside', status: 'discarded', contentType: 'video', title: '越界引用', video: { name: 'outside.png', url: '/uploads/../outside.png', path: 'data/uploads/../outside.png' }, createdAt: iso(DAY), updatedAt: iso(DAY) },
  { id: 'inb_ghost', status: 'discarded', contentType: 'video', title: '素材已不在磁盘', video: { name: 'ghost.mp4', url: '/uploads/1793000000099-deadbeef.mp4', path: ghostPath }, createdAt: iso(DAY), updatedAt: iso(DAY) },
];

const db = {
  version: 1, accounts: [], metrics: [], logs: [], accountMerges: [],
  contents: [{ id: 'cnt_1', accountId: 'acc_1', platform: 'douyin', title: '一条采集到的内容', cover: '/uploads/1793000000003-cccccccc.mp4' }],
  inbox: items,
  jobs: [{
    id: 'job_aaaaaaaaaaaa', status: 'finished', title: '已结束的任务', createdAt: iso(2 * DAY),
    content: { video: { path: sharedVideo } },
    items: [{ accountId: 'acc_1', status: 'success' }],
  }],
};
const dbFile = path.join(dataDir, 'db.json');
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// lib/store 在 require 时读 AH_DATA_DIR，必须先设好再 require
process.env.AH_DATA_DIR = dataDir;
const store = require('../lib/store');
const {
  planInboxPurge, applyInboxPurge, humanSize, SCOPES, DEFAULT_STALE_DAYS, ORPHAN_MIN_AGE_MS,
} = require('../lib/inbox-purge');

const relOf = (full) => path.relative(uploadDir, full).replace(/\\/g, '/');
const relsOf = (plan) => plan.files.map((file) => file.rel.replace(/\\/g, '/')).sort();
const idSet = (plan) => new Set(plan.itemIds);

(async () => {
  assert.deepEqual(SCOPES, ['used', 'duplicate', 'stale', 'orphan']);
  assert.equal(DEFAULT_STALE_DAYS, 14);
  assert.equal(ORPHAN_MIN_AGE_MS, 3600000);
  assert.equal(humanSize(1100), '1.1 KB');

  // ---------- 1. dry-run：默认四个口径全开 ----------
  const snapshot = JSON.stringify(store.load());
  const fileCountBefore = fs.readdirSync(uploadDir).length;
  const before = fs.statSync(dbFile).mtimeMs;
  const plan = planInboxPurge(store.load(), { uploadDir });

  assert.deepEqual(plan.scopes, ['used', 'duplicate', 'stale', 'orphan']);
  assert.equal(plan.staleDays, 14);
  assert.equal(plan.items.length, 7, '5 条 used + 1 条 stale + 1 条 duplicate');
  assert.deepEqual(plan.byReason, { used: 5, stale: 1, duplicate: 1 });
  const ids = idSet(plan);
  for (const id of ['inb_submitted', 'inb_discarded', 'inb_stale', 'inb_dup_drop', 'inb_shared_with_job', 'inb_outside', 'inb_ghost']) {
    assert.ok(ids.has(id), '该被清理：' + id);
  }
  for (const id of ['inb_pending_fresh', 'inb_dup_keep', 'inb_same_title_other']) {
    assert.ok(!ids.has(id), '必须保留：' + id);
  }
  // 同一个条目只记第一个理由
  assert.equal(plan.items.filter((row) => row.id === 'inb_dup_drop').length, 1);
  assert.equal(plan.items.find((row) => row.id === 'inb_dup_drop').reason, 'duplicate');
  assert.equal(plan.items.find((row) => row.id === 'inb_shared_with_job').reason, 'used');

  assert.deepEqual(relsOf(plan), [
    '1793000000001-aaaaaaaa.mp4', // 只被已提交条目引用
    '1793000000004-dddddddd.mp4', // 只被过期条目引用
    '1793000000006-ffffffff.mp4', // 无引用的孤儿（2 小时前）
  ]);
  assert.equal(plan.bytes, 1100);
  assert.equal(plan.freedHuman, humanSize(1100));
  assert.equal(plan.orphanFiles, 1);
  assert.equal(plan.orphanBytes, 600);

  // dry-run 零改动
  assert.equal(JSON.stringify(store.load()), snapshot, 'planInboxPurge 不改数据库');
  assert.equal(fs.statSync(dbFile).mtimeMs, before, 'planInboxPurge 不落盘');
  assert.equal(fs.readdirSync(uploadDir).length, fileCountBefore, 'dry-run 不删文件');
  for (const file of [usedVideo, pendingVideo, dupVideo, staleVideo, sharedVideo, orphanOld, orphanFresh, sameTitleVideo, manualFile, outsideFile]) {
    assert.ok(fs.existsSync(file), 'dry-run 后仍然存在：' + file);
  }

  // ---------- 2. 口径拆分 ----------
  const usedOnly = planInboxPurge(store.load(), { scopes: ['used'], uploadDir });
  assert.equal(usedOnly.items.length, 5);
  assert.deepEqual(usedOnly.byReason, { used: 5, stale: 0, duplicate: 0 });
  assert.deepEqual(relsOf(usedOnly), ['1793000000001-aaaaaaaa.mp4'], '共用素材/无引用孤儿都不进 used 的清单');
  assert.equal(usedOnly.orphanFiles, 0, '没开 orphan 就不算孤儿');

  const staleOnly = planInboxPurge(store.load(), { scopes: ['stale'], uploadDir });
  assert.deepEqual(staleOnly.itemIds, ['inb_stale'], '15 天前的 pending 过期，今天的留着');
  assert.deepEqual(relsOf(staleOnly), ['1793000000004-dddddddd.mp4']);

  const stale30 = planInboxPurge(store.load(), { scopes: ['stale'], uploadDir, staleDays: 30 });
  assert.equal(stale30.items.length, 0, 'staleDays=30 时 15 天前的还不算过期');
  assert.equal(stale30.staleDays, 30);

  const dupOnly = planInboxPurge(store.load(), { scopes: ['duplicate'], uploadDir });
  assert.deepEqual(dupOnly.itemIds, ['inb_dup_drop'], '同标题同素材只留 pending 那条');
  assert.equal(dupOnly.files.length, 0, '重复条目共用的素材还被保留的那条引用，不能删');

  const orphanOnly = planInboxPurge(store.load(), { scopes: ['orphan'], uploadDir });
  assert.deepEqual(orphanOnly.itemIds, []);
  assert.deepEqual(relsOf(orphanOnly), ['1793000000006-ffffffff.mp4'], '1 小时前的孤儿删，1 分钟前的不删');

  // ---------- 3. protectIds 全口径生效 ----------
  const guarded = planInboxPurge(store.load(), { uploadDir, protectIds: ['inb_submitted'] });
  assert.ok(!idSet(guarded).has('inb_submitted'), 'protectIds 命中的条目即使 submitted 也不进计划');
  assert.equal(guarded.items.length, 6);
  assert.ok(!relsOf(guarded).includes('1793000000001-aaaaaaaa.mp4'), '被保护条目的素材不能被删');
  assert.deepEqual(relsOf(guarded), ['1793000000004-dddddddd.mp4', '1793000000006-ffffffff.mp4']);
  assert.ok(fs.existsSync(usedVideo));

  // ---------- 4. 全关 = 空计划；未知口径报错 ----------
  const none = planInboxPurge(store.load(), { scopes: [], uploadDir });
  assert.deepEqual([none.items.length, none.files.length, none.bytes], [0, 0, 0], '一个口径都不开时计划为空');
  assert.deepEqual(none.scopes, []);
  assert.throws(() => planInboxPurge(store.load(), { scopes: ['bogus'], uploadDir }), /清理范围/);

  // ---------- 5. apply 兜底：越界 / 命名不符只进 errors，不删 ----------
  const stubStore = { load: () => ({ inbox: [], jobs: [] }), deleteInboxItems: () => 0 };
  const tampered = applyInboxPurge(stubStore, {
    uploadDir, itemIds: [],
    files: [{ path: outsideFile, size: 999 }, { path: manualFile, size: 50 }, { path: '../outside.png', size: 1 }],
  });
  assert.equal(tampered.removedFiles, 0);
  assert.equal(tampered.errors.length, 3, '越界 ×2 + 命名不符 ×1');
  assert.ok(fs.existsSync(outsideFile), '上传目录之外的文件绝不删');
  assert.ok(fs.existsSync(manualFile), '命名不在白名单里的文件不删');

  // ---------- 6. 真删：条目 + 独占素材；批量删除只落盘一次 ----------
  // 把 store 的 120ms 落盘 debounce 变成同步执行，这样"save 几次"就能被 rename 次数数出来
  const realSetTimeout = global.setTimeout;
  const realRename = fs.renameSync;
  let dbWrites = 0;
  global.setTimeout = (fn, ms, ...rest) => (ms === 120 ? (fn(), 0) : realSetTimeout(fn, ms, ...rest));
  fs.renameSync = function (from, to) {
    if (path.resolve(String(to)) === path.resolve(store.DB_FILE)) dbWrites++;
    return realRename.call(fs, from, to);
  };
  let result;
  try {
    result = applyInboxPurge(store, planInboxPurge(store.load(), { uploadDir }));
  } finally {
    global.setTimeout = realSetTimeout;
    fs.renameSync = realRename;
  }
  assert.equal(result.removedItems, 7);
  assert.equal(result.removedFiles, 3);
  assert.equal(result.freedBytes, 1100);
  assert.equal(result.errors.length, 0);
  assert.equal(dbWrites, 1, '7 条条目一次批量删除，只落盘一次');

  assert.deepEqual(store.load().inbox.map((item) => item.id), ['inb_pending_fresh', 'inb_dup_keep', 'inb_same_title_other']);
  assert.equal(store.load().jobs.length, 1, 'jobs 一条都不许动');
  assert.equal(store.load().contents.length, 1, 'contents 一条都不许动');

  assert.ok(!fs.existsSync(usedVideo), '已提交条目的独占素材已回收');
  assert.ok(!fs.existsSync(staleVideo), '过期条目的独占素材已回收');
  assert.ok(!fs.existsSync(orphanOld), '2 小时前的孤儿已回收');
  assert.ok(fs.existsSync(dupVideo), '重复组里保留的那条还在用它，不能删');
  assert.ok(fs.existsSync(pendingVideo), '待处理条目的素材还在');
  assert.ok(fs.existsSync(sharedVideo), 'job 还在引用的素材必须保留');
  assert.ok(fs.existsSync(sameTitleVideo), '同标题不同素材的那条还在用');
  assert.ok(fs.existsSync(orphanFresh), '1 分钟前的孤儿文件不删');
  assert.ok(fs.existsSync(manualFile), '命名不符的素材没被删');
  assert.ok(fs.existsSync(outsideFile), '越界文件没被删');

  // 落盘后重新读：删除是持久的
  store.flush();
  const onDisk = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  assert.deepEqual(onDisk.inbox.map((item) => item.id), ['inb_pending_fresh', 'inb_dup_keep', 'inb_same_title_other']);

  // 幂等：再跑一次没有可删的东西
  const again = applyInboxPurge(store, planInboxPurge(store.load(), { uploadDir }));
  assert.deepEqual([again.removedItems, again.removedFiles, again.freedBytes], [0, 0, 0]);

  console.log('PASS: used/duplicate/stale/orphan 四个口径判定正确（同标题不同素材不判重、job 引用的素材不删）；' +
    'protectIds 全口径跳过；越界与命名不符只进 errors；dry-run 零改动；批量删除只落盘一次。');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((error) => {
  console.error(error);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exitCode = 1;
});
