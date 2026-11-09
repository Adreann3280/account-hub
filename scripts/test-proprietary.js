'use strict';
/**
 * 专有平台（lib/proprietary.js）回归
 *
 * 只测纯逻辑：注入假 store + 临时目录，不启浏览器、不打任何平台接口。
 * 守住五件事：
 *   1. 首次进入默认「总开关开、平台未勾选」——不能默认把内部后台带进分发；
 *   2. 配置只认 platforms.js 里标了 proprietary 的键，脏数据要被丢掉；
 *   3. 勾选即建账号，且重复勾选不重复建（幂等）；
 *   4. allows() 必须同时满足全局开关与平台勾选；
 *   5. JSON 坏掉不能抛，也不能把用户文件覆盖成默认值。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createProprietary } = require('../lib/proprietary');

let seq = 0;
function makeStore() {
  const db = { accounts: [] };
  return {
    DATA_DIR: null,
    listAccounts: () => db.accounts,
    getAccount: (id) => db.accounts.find((a) => a.id === id) || null,
    createAccount(input) {
      const account = { id: 'acc_test_' + (++seq), deleted: false, archived: false, ...input };
      db.accounts.unshift(account);
      return account;
    },
    raw: db,
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ah-proprietary-'));
}

function setup() {
  const dataDir = makeTempDir();
  const store = makeStore();
  store.DATA_DIR = dataDir;
  const p = createProprietary({ store, dataDir });
  return { dataDir, store, p, file: path.join(dataDir, 'proprietary.json') };
}

/* 1. 首次读取：总开关默认开，平台默认未勾选，且不落盘 */
{
  const { p, file } = setup();
  const cfg = p.read();
  assert.equal(cfg.enabled, true, '总开关应默认开启');
  assert.equal(cfg.platforms.xccqc.enabled, false, '星车场默认不参与分发');
  assert.equal(cfg.platforms.xccqc.accountId, '', '未勾选前不该有绑定账号');
  assert.equal(fs.existsSync(file), false, 'read() 不应该创建配置文件');
  console.log('ok 1 - 默认值：总开关开 / 平台未勾选 / 不落盘');
}

/* 2. 脏数据归一化：非专有平台的键必须丢掉 */
{
  const { p, file, dataDir } = setup();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    enabled: false,
    platforms: { douyin: { enabled: true }, xccqc: { enabled: true, accountId: 'acc_x' } },
  }));
  const cfg = p.read();
  assert.equal(cfg.enabled, false, '显式 false 要保留');
  assert.equal(Object.hasOwn(cfg.platforms, 'douyin'), false, '大众平台不能出现在专有平台配置里');
  assert.equal(cfg.platforms.xccqc.enabled, true);
  assert.equal(cfg.platforms.xccqc.accountId, 'acc_x');
  console.log('ok 2 - 归一化：丢弃非专有平台键，保留已勾选状态');
}

/* 3. 勾选即建账号；重复勾选复用同一条 */
{
  const { p, store } = setup();
  const first = p.setPlatformEnabled('xccqc', true);
  assert.ok(first.account && first.account.id, '勾选后应创建账号');
  assert.equal(store.raw.accounts.length, 1, '只建一条');
  const second = p.setPlatformEnabled('xccqc', true);
  assert.equal(second.account.id, first.account.id, '重复勾选必须复用同一条账号');
  assert.equal(store.raw.accounts.length, 1, '不能建第二条');
  assert.equal(p.read().platforms.xccqc.accountId, first.account.id, 'accountId 要落进配置');
  console.log('ok 3 - 幂等：勾选建账号且只建一次');
}

/* 4. allows()：两个闸都开才为 true */
{
  const { p } = setup();
  assert.equal(p.allows('xccqc'), false, '默认：平台未勾选 → false');
  p.setPlatformEnabled('xccqc', true);
  assert.equal(p.allows('xccqc'), true, '平台已勾选 + 总开关开 → true');
  p.setEnabled(false);
  assert.equal(p.allows('xccqc'), false, '总开关关 → false');
  p.setEnabled(true);
  p.setPlatformEnabled('xccqc', false);
  assert.equal(p.allows('xccqc'), false, '平台取消勾选 → false');
  assert.equal(p.allows('douyin'), false, '非专有平台永远不通过这个闸（调用方自己判 proprietary）');
  console.log('ok 4 - allows()：总开关与平台勾选是与关系');
}

/* 5. JSON 损坏：read 不抛、不覆盖；后续 write 才重建 */
{
  const { p, file } = setup();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ 这不是 JSON');
  const cfg = p.read();
  assert.equal(cfg.enabled, true, '坏文件按默认值处理');
  assert.equal(fs.readFileSync(file, 'utf8'), '{ 这不是 JSON', 'read() 绝不能覆盖坏文件（用户可能还要手工救）');
  p.setEnabled(false);
  const rebuilt = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rebuilt.enabled, false, 'write() 后重建为合法 JSON');
  console.log('ok 5 - 坏 JSON：读不抛、不覆盖，写才重建');
}

/* 6. 非专有平台不允许设置开关 */
{
  const { p } = setup();
  assert.throws(() => p.setPlatformEnabled('douyin', true), /不是专有平台/, '大众平台必须被拒');
  console.log('ok 6 - 非专有平台拒绝设置');
}

/* 7. snapshot()：给前端的快照必须只含专有平台，且账号名可读 */
{
  const { p } = setup();
  p.setPlatformEnabled('xccqc', true);
  const snap = p.snapshot();
  assert.equal(snap.enabled, true);
  assert.deepEqual(snap.platforms.map((r) => r.id), ['xccqc']);
  assert.ok(snap.platforms[0].accountName, '快照要带账号名，前端不必再查一次');
  console.log('ok 7 - snapshot()：只含专有平台并带账号名');
}

console.log('\ntest-proprietary: 全部通过');
