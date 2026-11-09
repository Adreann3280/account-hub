'use strict';
// Real HTTP server with synthetic accounts and evidence in a disposable data
// directory. Only nonexistent accounts and one synthetic 小红书 account (which
// is a normal auto-publish platform again) are refreshed; it may open a browser
// environment but can never verify anything without a real login.
// Jobs never run: new work is scheduled to 2099; retry fixtures are deliberately rejected.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { accountIdentities } = require('../lib/platform-sync-plan');
const { publishRuleFor } = require('../lib/platforms');
const { buildFingerprint } = require('../lib/fingerprint');

const date = offset => new Date(Date.now() + offset).toISOString();
function synthetic(id, platform, userId) {
  return { id, platform, nickname: '同名合成汽车账号', group: '同名公司不可推断关联',
    platformProfile: { id: userId, name: '同名合成汽车账号' }, fingerprint: buildFingerprint(id) };
}
function relationship(source, target, patch = {}) {
  return { id: 'fixture-relation-' + source.id + '-' + target.id,
    sourceAccountId: source.id, targetAccountId: target.id, targetPlatform: target.platform,
    enabled: true, status: 'verified', contentTypes: ['video'], entryUrl: publishRuleFor(source.platform, 'video').url,
    checkedAt: date(-60000), expiresAt: date(5 * 60000), sourceIdentity: accountIdentities(source)[0],
    targetIdentity: accountIdentities(target)[0], ...patch };
}
function evidence(source, relation) {
  source.nativeSync = { status: 'verified', checkedAt: relation.checkedAt, contentType: 'video', relations: [relation],
    observations: [{ enabled: relation.enabled, targetPlatform: relation.targetPlatform }], reason: 'Synthetic cached evidence; never queried live' };
}
async function settle(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if (predicate()) return; } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 30));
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
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-platform-sync-http-'));
  const dbFile = path.join(temporary, 'db.json'), uploads = path.join(temporary, 'uploads'); fs.mkdirSync(uploads);
  const dcd = synthetic('fixture-dcd-active', 'dongchedi', '990001001');
  const tt = synthetic('fixture-tt-active', 'toutiao', '990001002');
  const sameNameOther = synthetic('fixture-tt-same-name-other-id', 'toutiao', '990001003');
  const disabledDcd = synthetic('fixture-dcd-disabled', 'dongchedi', '990001004');
  const disabledTt = synthetic('fixture-tt-disabled', 'toutiao', '990001005');
  const expiredDcd = synthetic('fixture-dcd-expired', 'dongchedi', '990001006');
  const expiredTt = synthetic('fixture-tt-expired', 'toutiao', '990001007');
  const reverseTt = synthetic('fixture-tt-reverse', 'toutiao', '990001008');
  const reverseDcd = synthetic('fixture-dcd-reverse', 'dongchedi', '990001009');
  const manual = synthetic('fixture-manual-xhs', 'xiaohongshu', '990001010');
  const activeRelation = relationship(dcd, tt);
  evidence(dcd, activeRelation); evidence(disabledDcd, relationship(disabledDcd, disabledTt, { enabled: false }));
  evidence(expiredDcd, relationship(expiredDcd, expiredTt, { checkedAt: date(-12 * 60000), expiresAt: date(-60000) }));
  evidence(reverseTt, relationship(reverseTt, reverseDcd));
  const accounts = [dcd, tt, sameNameOther, disabledDcd, disabledTt, expiredDcd, expiredTt, reverseTt, reverseDcd, manual];
  const coveredJob = { id: 'fixture-covered-retry', status: 'failed', mode: 'fill', contentType: 'video', nativeSyncEnabled: true,
    syncRequestedAccountIds: [dcd.id, tt.id], content: { title: '只读重试保护样例' }, items: [
      { accountId: dcd.id, platform: dcd.platform, status: 'failed', steps: [] },
      { accountId: tt.id, platform: tt.platform, status: 'need_confirm', syncFromAccountId: dcd.id,
        syncRelationId: activeRelation.id, syncState: 'source-failed', steps: [], autoConfirm: null },
    ] };
  const attempted = date(-30000);
  const uncertainJob = { id: 'fixture-submit-attempted-retry', status: 'failed', mode: 'submit', contentType: 'video', nativeSyncEnabled: true,
    syncRequestedAccountIds: [dcd.id], content: { title: '只读提交不确定样例' },
    items: [{ accountId: dcd.id, platform: dcd.platform, status: 'failed', syncSubmitAttemptedAt: attempted, steps: [] }] };
  fs.writeFileSync(dbFile, JSON.stringify({ version: 1, accounts, contents: [], metrics: [], logs: [], inbox: [],
    jobs: [coveredJob, uncertainJob], ipLabels: {}, accountMerges: [] }));
  fs.writeFileSync(path.join(temporary, 'wechat-sync.json'), JSON.stringify({ enabled: false, autoTrigger: false,
    intervalMinutes: 0, workDir: temporary, accountRoot: '', sourceId: '' }));
  const port = await new Promise(resolve => {
    const listener = net.createServer().listen(0, '127.0.0.1', () => {
      const value = listener.address().port; listener.close(() => resolve(value));
    });
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: temporary, AH_NO_SEED: '1', AH_PORT: String(port), YICHEN_VAULT_DIR: path.join(temporary, 'vault') },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '', spawnError;
  child.stdout.on('data', value => { logs += value; }); child.stderr.on('data', value => { logs += value; });
  child.on('error', error => { spawnError = error; });
  const base = 'http://127.0.0.1:' + port;
  const request = async (route, options = {}) => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(10000), ...options,
      headers: { origin: base, ...options.headers } });
    return { response, body: await response.json() };
  };
  const post = (route, body) => request(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const getPlan = async (accountIds, contentType = 'video') => {
    const result = await post('/api/distribute/sync-plan', { accountIds, contentType });
    assert.equal(result.response.status, 200, JSON.stringify(result.body)); assert.equal(result.body.ok, true);
    return result.body.plan;
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError || child.exitCode !== null) throw spawnError || Error(logs);
      try { if ((await request('/api/meta')).response.ok) { ready = true; break; } } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, logs);
    const status = await request('/api/platform-sync');
    assert.equal(status.response.status, 200); assert.equal(status.body.accounts.length, accounts.length);
    const active = status.body.accounts.find(row => row.accountId === dcd.id);
    assert.equal(active.platform, 'dongchedi'); assert.equal(active.status, 'verified'); assert.equal(active.checking, false);
    assert.equal(active.relations[0].targetAccountId, tt.id); assert.equal(active.relations[0].enabled, true);
    assert.deepEqual(active.relations[0].sourceIdentity, { namespace: 'dongchedi.user_id', value: dcd.platformProfile.id });

    const both = await getPlan([tt.id, dcd.id]);
    assert.deepEqual(both.requestedAccountIds, [tt.id, dcd.id]); assert.deepEqual(both.directAccountIds, [dcd.id]);
    assert.deepEqual(both.covered.map(row => [row.accountId, row.viaAccountId]), [[tt.id, dcd.id]]);
    const onlySource = await getPlan([dcd.id]); assert.deepEqual(onlySource.directAccountIds, [dcd.id]);
    assert.deepEqual(onlySource.covered, []); assert.equal(onlySource.unselectedSyncTargets[0].targetAccountId, tt.id);
    const onlyTarget = await getPlan([tt.id]); assert.deepEqual(onlyTarget.directAccountIds, [tt.id]); assert.deepEqual(onlyTarget.covered, []);
    const reversed = await getPlan([reverseDcd.id, reverseTt.id]); assert.deepEqual(reversed.directAccountIds, [reverseTt.id]);
    const wrong = await getPlan([dcd.id, sameNameOther.id]);
    assert.deepEqual(wrong.directAccountIds, [dcd.id, sameNameOther.id]); assert.deepEqual(wrong.covered, []);
    for (const pair of [[disabledDcd.id, disabledTt.id]]) {
      const value = await getPlan(pair); assert.deepEqual(value.directAccountIds, pair); assert.deepEqual(value.covered, []); assert.ok(value.unknown.length);
    }
    // 证据永久有效：旧 probe 写下的 expiresAt（checkedAt+10min）不再让证据失效
    const legacyExpiry = await getPlan([expiredDcd.id, expiredTt.id]);
    assert.deepEqual(legacyExpiry.directAccountIds, [expiredDcd.id]);
    assert.deepEqual(legacyExpiry.covered.map(row => [row.accountId, row.viaAccountId]), [[expiredTt.id, expiredDcd.id]]);
    const article = await getPlan([dcd.id, tt.id], 'article');
    assert.deepEqual(article.directAccountIds, [dcd.id, tt.id]); assert.deepEqual(article.covered, []);
    console.log('PASS: sync status and plans preserve exact 懂车帝/头条 account IDs; both/single/reverse selections, same-name distinct IDs, disabled evidence and legacy expiresAt ignored');

    const refreshed = await post('/api/platform-sync/refresh', { accountIds: ['fixture-missing-account', manual.id], contentType: 'video' });
    assert.equal(refreshed.response.status, 200, JSON.stringify(refreshed.body));
    const manualRow = refreshed.body.accounts.find(row => row.accountId === manual.id);
    assert.notEqual(manualRow.status, 'unsupported', '小红书恢复自动发布后必须真的尝试发布页，不再被人工发布策略直接判 unsupported');
    assert.ok(['unknown', 'verified'].includes(manualRow.status), '打不开页面时只能落到 unknown，不能凭空变成 verified：' + manualRow.status);
    assert.equal(refreshed.body.accounts.some(row => row.accountId === 'fixture-missing-account'), false);
    assert.deepEqual(refreshed.body.accounts.find(row => row.accountId === dcd.id).relations, active.relations, 'manual-only refresh must not query supported source accounts');
    // 小红书的查询会真的起一次浏览器环境，其它账号一律不得被顺带访问
    const profileDirs = () => (fs.existsSync(path.join(temporary, 'profiles')) ? fs.readdirSync(path.join(temporary, 'profiles')) : []);
    assert.deepEqual(profileDirs().filter(name => name !== manual.id), [], '只有被显式查询的小红书账号允许生成环境目录');

    const coveredRetry = await post('/api/jobs/' + coveredJob.id + '/retry', { accountId: tt.id });
    assert.equal(coveredRetry.response.status, 409); assert.equal(coveredRetry.body.code, 'PLATFORM_SYNC_COVERED');
    const uncertainRetry = await post('/api/jobs/' + uncertainJob.id + '/retry', { accountId: dcd.id });
    assert.equal(uncertainRetry.response.status, 409); assert.equal(uncertainRetry.body.code, 'PLATFORM_SYNC_UNCERTAIN');
    const bulkUncertainRetry = await post('/api/jobs/' + uncertainJob.id + '/retry', {});
    assert.equal(bulkUncertainRetry.response.status, 409); assert.equal(bulkUncertainRetry.body.code, 'PLATFORM_SYNC_UNCERTAIN');
    assert.equal((await request('/api/jobs/' + uncertainJob.id)).body.job.items[0].syncSubmitAttemptedAt, attempted);
    assert.equal((await request('/api/jobs/' + coveredJob.id)).body.job.items[1].syncFromAccountId, dcd.id);
    assert.equal((await request('/api/jobs/' + uncertainJob.id)).body.job.status, 'failed');
    console.log('PASS: 小红书同步查询真的进入发布页且不会凭空判 verified；其它账号零环境目录；covered target and uncertain-submit individual/bulk retry are all rejected before execution');

    const video = Buffer.alloc(1024 * 1024); video.writeUInt32BE(24, 0); video.write('ftypisom', 4);
    const form = new FormData(); form.append('contentType', 'video'); form.append('mode', 'fill');
    form.append('title', '平台关联同步未来排期隔离验证'); form.append('desc', '合成测试任务，不会实际执行或访问平台账号');
    form.append('accountIds', JSON.stringify([tt.id, dcd.id])); form.append('scheduledAt', '2099-12-31T12:30:00+08:00');
    form.append('video', new Blob([video], { type: 'video/mp4' }), 'future-sync-fixture.mp4');
    form.append('videoWidth', '1080'); form.append('videoHeight', '1920'); form.append('videoDuration', '20');
    const created = await request('/api/distribute/run', { method: 'POST', body: form });
    assert.equal(created.response.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.scheduledAt, '2099-12-31T04:30:00.000Z');
    const job = (await request('/api/jobs/' + created.body.jobId)).body.job;
    assert.equal(job.status, 'scheduled'); assert.equal(job.mode, 'fill'); assert.equal(job.nativeSyncEnabled, true);
    assert.deepEqual(job.syncRequestedAccountIds, [tt.id, dcd.id]); assert.deepEqual(job.items.map(item => item.accountId), [tt.id, dcd.id]);
    assert.deepEqual(job.syncPlan.directAccountIds, [dcd.id]);
    assert.deepEqual(job.syncPlan.covered.map(row => [row.accountId, row.viaAccountId]), [[tt.id, dcd.id]]);
    assert.ok(job.items.every(item => item.status === 'pending' && item.steps.length === 0), 'scheduled task has never entered an account publisher');
    assert.deepEqual(fs.readFileSync(job.content.video.path), video);
    await settle(() => JSON.parse(fs.readFileSync(dbFile, 'utf8')).jobs.some(row => row.id === job.id), 'future sync plan must persist');
    const persisted = JSON.parse(fs.readFileSync(dbFile, 'utf8')).jobs.find(row => row.id === job.id);
    assert.equal(persisted.nativeSyncEnabled, true); assert.deepEqual(persisted.syncRequestedAccountIds, [tt.id, dcd.id]);
    assert.deepEqual(persisted.syncPlan.covered, job.syncPlan.covered);
    assert.deepEqual(profileDirs().filter(name => name !== manual.id), [], '排期任务不得为头条/懂车帝起浏览器环境');
    const jobs = (await request('/api/jobs')).body.jobs;
    assert.equal(jobs.length, 3); assert.ok(jobs.every(row => row.status === 'failed' || row.id === job.id && row.status === 'scheduled'));
    console.log('PASS: 2099-only video task durably retains nativeSyncEnabled, all requested IDs and cached plan; no publisher/browser account has run');
  } finally {
    await stop(child);
    const absolute = path.resolve(temporary);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(absolute).startsWith('ah-platform-sync-http-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
