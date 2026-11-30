'use strict';
// 真实 HTTP 服务 + 一次性 data 目录：只测关联表 CRUD、计划接口与建任务，不执行任何发布。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { buildFingerprint } = require('../lib/fingerprint');

function synthetic(id, platform, nickname) {
  return { id, platform, nickname, group: '合成账号', platformProfile: { id: 'profile-' + id, name: nickname },
    fingerprint: buildFingerprint(id) };
}
async function settle(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if (predicate()) return; } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(predicate(), message);
}
async function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit'); let timer; child.kill();
  try {
    await Promise.race([exited, new Promise((resolve, reject) => { timer = setTimeout(() => reject(Error('Isolated server did not exit')), 8000); })]);
  } finally { clearTimeout(timer); }
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-associations-http-'));
  const dbFile = path.join(temporary, 'db.json');
  const dcd = synthetic('fixture-dcd', 'dongchedi', '合成懂车帝');
  const tt = synthetic('fixture-tt', 'toutiao', '合成头条');
  const tt2 = synthetic('fixture-tt-two', 'toutiao', '另一个头条');
  const gone = synthetic('fixture-gone', 'toutiao', '已删除账号');
  gone.deleted = true;
  const accounts = [dcd, tt, tt2, gone];
  fs.writeFileSync(dbFile, JSON.stringify({ version: 1, accounts, contents: [], metrics: [], logs: [], inbox: [],
    jobs: [], ipLabels: {}, accountMerges: [] }));
  fs.writeFileSync(path.join(temporary, 'wechat-sync.json'), JSON.stringify({ enabled: false, autoTrigger: false,
    intervalMinutes: 0, workDir: temporary, accountRoot: '', sourceId: '' }));
  const port = await new Promise((resolve) => {
    const listener = net.createServer().listen(0, '127.0.0.1', () => {
      const value = listener.address().port; listener.close(() => resolve(value));
    });
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: temporary, AH_NO_SEED: '1', AH_PORT: String(port), YICHEN_VAULT_DIR: path.join(temporary, 'vault') },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '', spawnError;
  child.stdout.on('data', (value) => { logs += value; }); child.stderr.on('data', (value) => { logs += value; });
  child.on('error', (error) => { spawnError = error; });
  const base = 'http://127.0.0.1:' + port;
  const request = async (route, options = {}) => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(10000), ...options,
      headers: { origin: base, ...options.headers } });
    const type = response.headers.get('content-type') || '';
    return { response, body: type.includes('json') ? await response.json() : await response.text() };
  };
  const post = (route, body) => request(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const getPlan = async (accountIds, contentType = 'video') => {
    const result = await post('/api/distribute/sync-plan', { accountIds, contentType });
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    return result.body.plan;
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError || child.exitCode !== null) throw spawnError || Error(logs);
      try { if ((await request('/api/meta')).response.ok) { ready = true; break; } } catch (_) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);

    // 1) 自动探测接口已删除
    assert.equal((await request('/api/platform-sync')).response.status, 404, 'GET /api/platform-sync 必须已经下线');
    assert.equal((await post('/api/platform-sync/refresh', { accountIds: [dcd.id] })).response.status, 404);
    assert.equal((await post('/api/platform-sync/refresh-all', {})).response.status, 404);

    // 2) 关联表初始为空，账号列表精简且过滤已删除账号
    const initial = await request('/api/associations');
    assert.equal(initial.response.status, 200);
    assert.deepEqual(initial.body.relations, []);
    assert.deepEqual(initial.body.accounts.map((row) => row.id).sort(), [dcd.id, tt.id, tt2.id].sort());
    const row = initial.body.accounts.find((item) => item.id === dcd.id);
    assert.deepEqual(Object.keys(row).sort(), ['id', 'nickname', 'platform', 'platformName']);
    assert.equal(row.platformName, '懂车帝');
    assert.ok(row.nickname.includes('合成懂车帝'));

    // 3) 新增：id 由服务端生成，形态去重
    const created = await post('/api/associations', { sourceAccountId: dcd.id, targetAccountId: tt.id,
      contentTypes: ['video', 'article', 'video'], enabled: true, note: '车展同步' });
    assert.equal(created.response.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.relations.length, 1);
    const relation = created.body.relations[0];
    assert.match(relation.id, /^rel_[0-9a-f]{8}$/);
    assert.deepEqual(relation.contentTypes, ['video', 'article']);
    assert.equal(relation.note, '车展同步');
    assert.equal(relation.enabled, true);

    // 4) 非法入参 → 400 + 中文错误
    for (const [body, pattern] of [
      [{ sourceAccountId: dcd.id, targetAccountId: dcd.id, contentTypes: ['video'] }, /不能是同一个/],
      [{ sourceAccountId: dcd.id, targetAccountId: 'not-exist', contentTypes: ['video'] }, /目标账号不存在/],
      [{ sourceAccountId: 'not-exist', targetAccountId: tt.id, contentTypes: ['video'] }, /源账号不存在/],
      [{ sourceAccountId: gone.id, targetAccountId: tt.id, contentTypes: ['video'] }, /源账号不存在/],
      [{ sourceAccountId: dcd.id, targetAccountId: tt.id, contentTypes: [] }, /至少选择一种内容形态/],
      [{ sourceAccountId: dcd.id, targetAccountId: tt.id, contentTypes: ['bogus'] }, /至少选择一种内容形态/],
    ]) {
      const result = await post('/api/associations', body);
      assert.equal(result.response.status, 400, JSON.stringify(body));
      assert.match(result.body.error, pattern);
    }

    // 5) 同一对账号重复提交不新增行；按 id 改启用状态
    const same = await post('/api/associations', { sourceAccountId: dcd.id, targetAccountId: tt.id, contentTypes: ['video'] });
    assert.equal(same.body.relations.length, 1);
    assert.equal(same.body.relations[0].id, relation.id);
    const disabled = await post('/api/associations', { id: relation.id, enabled: false });
    assert.equal(disabled.response.status, 200);
    assert.equal(disabled.body.relations[0].enabled, false);
    assert.deepEqual(disabled.body.relations[0].contentTypes, ['video'], '只改启用时形态保持不变');

    // 6) 计划接口与关联表一致：停用 = 不覆盖
    const disabledPlan = await getPlan([tt.id, dcd.id]);
    assert.deepEqual(disabledPlan.directAccountIds, [tt.id, dcd.id]);
    assert.ok(disabledPlan.unknown.some((item) => item.code === 'RELATION_DISABLED'));
    await post('/api/associations', { id: relation.id, enabled: true });
    const plan = await getPlan([tt.id, dcd.id]);
    assert.deepEqual(plan.requestedAccountIds, [tt.id, dcd.id]);
    assert.deepEqual(plan.directAccountIds, [dcd.id]);
    assert.deepEqual(plan.covered.map((item) => [item.accountId, item.viaAccountId]), [[tt.id, dcd.id]]);
    assert.deepEqual(plan.conflicts, []);
    for (const type of ['article', 'imageText']) {
      const other = await getPlan([tt.id, dcd.id], type);
      assert.deepEqual(other.directAccountIds, [tt.id, dcd.id], '关联只登记了视频，' + type + ' 照常直发');
      assert.ok(other.unknown.length > 0, '不给覆盖时要说明原因');
    }
    // 图文关联：头条 → 懂车帝（懂车帝只支持视频，反方向的源不支持自动发布）
    const imageTextRelation = await post('/api/associations', { sourceAccountId: tt2.id, targetAccountId: dcd.id, contentTypes: ['imageText'], enabled: true });
    assert.equal(imageTextRelation.response.status, 200, JSON.stringify(imageTextRelation.body));
    const imageText = await getPlan([tt2.id, dcd.id], 'imageText');
    assert.deepEqual(imageText.directAccountIds, [tt2.id]);
    assert.deepEqual(imageText.covered.map((item) => item.accountId), [dcd.id]);
    const reverse = await getPlan([dcd.id, tt2.id], 'imageText');
    assert.deepEqual(reverse.directAccountIds, [tt2.id], '勾选顺序不影响方向：源仍然是头条');
    assert.deepEqual(reverse.covered.map((item) => item.accountId), [dcd.id]);
    // 反方向的关联（懂车帝当源发图文）不成立：平台不支持这个形态的自动发布
    const badSource = await post('/api/associations', { sourceAccountId: dcd.id, targetAccountId: tt2.id, contentTypes: ['imageText'], enabled: true });
    assert.equal(badSource.response.status, 200);
    const unsupported = await getPlan([dcd.id, tt2.id], 'imageText');
    assert.ok(unsupported.unknown.some((item) => item.code === 'SOURCE_UNSUPPORTED'));
    for (const item of badSource.body.relations.filter((row) => row.sourceAccountId === dcd.id && row.targetAccountId === tt2.id)) {
      await request('/api/associations/' + item.id, { method: 'DELETE' });
    }
    await request('/api/associations/' + imageTextRelation.body.relations.find((item) => item.sourceAccountId === tt2.id).id, { method: 'DELETE' });
    // 源账号单独勾选时，未勾选目标只作提示
    const onlySource = await getPlan([dcd.id]);
    assert.deepEqual(onlySource.covered, []);
    assert.deepEqual(onlySource.unselectedSyncTargets.map((item) => item.targetAccountId), [tt.id]);
    console.log('PASS: 关联表 CRUD（新增/去重/启用/非法入参）+ 计划接口随关联与内容形态变化');

    // 7) 多源指向同一目标：conflicts 只是提示，建任务不再被 409 拦下
    const second = await post('/api/associations', { sourceAccountId: tt2.id, targetAccountId: tt.id, contentTypes: ['video'], enabled: true });
    assert.equal(second.response.status, 200, JSON.stringify(second.body));
    const conflicted = await getPlan([dcd.id, tt2.id, tt.id]);
    assert.deepEqual(conflicted.directAccountIds, [dcd.id, tt2.id]);
    assert.deepEqual(conflicted.covered.map((item) => item.accountId), [tt.id]);
    assert.equal(conflicted.conflicts.length, 1);
    assert.match(conflicted.conflicts[0].reason, /不会阻断/);

    const video = Buffer.alloc(1024 * 1024); video.writeUInt32BE(24, 0); video.write('ftypisom', 4);
    const form = new FormData(); form.append('contentType', 'video'); form.append('mode', 'fill');
    form.append('title', '平台关联同步未来排期隔离验证'); form.append('desc', '合成测试任务，不会实际执行或访问平台账号');
    form.append('accountIds', JSON.stringify([dcd.id, tt2.id, tt.id])); form.append('scheduledAt', '2099-12-31T12:30:00+08:00');
    form.append('video', new Blob([video], { type: 'video/mp4' }), 'future-sync-fixture.mp4');
    form.append('videoWidth', '1080'); form.append('videoHeight', '1920'); form.append('videoDuration', '20');
    const built = await request('/api/distribute/run', { method: 'POST', body: form });
    assert.equal(built.response.status, 200, '同步冲突不再阻断建任务：' + JSON.stringify(built.body));
    assert.equal(built.body.scheduledAt, '2099-12-31T04:30:00.000Z');
    const job = (await request('/api/jobs/' + built.body.jobId)).body.job;
    assert.equal(job.status, 'scheduled'); assert.equal(job.mode, 'fill'); assert.equal(job.nativeSyncEnabled, true);
    assert.deepEqual(job.syncRequestedAccountIds, [dcd.id, tt2.id, tt.id]);
    assert.deepEqual(job.syncPlan.covered.map((item) => [item.accountId, item.viaAccountId]), [[tt.id, dcd.id]]);
    assert.equal(job.syncPlan.conflicts.length, 1, '冲突只写进计划作为提示');
    assert.ok(job.items.every((item) => item.status === 'pending' && item.steps.length === 0), '排期任务没有进入任何发布引擎');
    await settle(() => JSON.parse(fs.readFileSync(dbFile, 'utf8')).jobs.some((item) => item.id === job.id), '排期任务必须落盘');
    const persisted = JSON.parse(fs.readFileSync(dbFile, 'utf8')).jobs.find((item) => item.id === job.id);
    assert.deepEqual(persisted.syncPlan.covered, job.syncPlan.covered);
    assert.equal(persisted.nativeSyncEnabled, true);
    // 关联表也确实落盘了（重启后仍有效）
    const saved = JSON.parse(fs.readFileSync(path.join(temporary, 'associations.json'), 'utf8'));
    assert.equal(saved.relations.length, 2);
    assert.equal(fs.existsSync(path.join(temporary, 'associations.json.tmp')), false);
    // 计划接口读的也是落盘后的关联表
    assert.deepEqual((await getPlan([dcd.id, tt.id])).covered.map((item) => item.accountId), [tt.id]);
    console.log('PASS: 多源冲突只提示不阻断，排期任务带着 syncPlan 落盘，关联表原子写盘');

    // 8) 删除
    const beforeDelete = (await request('/api/associations')).body.relations;
    for (const item of beforeDelete) {
      const removed = await request('/api/associations/' + item.id, { method: 'DELETE' });
      assert.equal(removed.response.status, 200);
      assert.equal(removed.body.ok, true);
    }
    assert.deepEqual((await request('/api/associations')).body.relations, []);
    const missing = await request('/api/associations/rel_not_exist', { method: 'DELETE' });
    assert.equal(missing.response.status, 404);
    assert.equal(missing.body.error, '关联不存在');
    assert.deepEqual((await getPlan([dcd.id, tt.id])).directAccountIds, [dcd.id, tt.id], '关联删完后全部直发');
    console.log('PASS: 关联删除与 404，删完后计划回到全部直发');
  } finally {
    await stop(child);
    const absolute = path.resolve(temporary);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-associations-http-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
