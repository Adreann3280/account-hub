'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPhoneHub } = require('../lib/phone-hub');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-phone-hub-'));
const video = path.join(folder, 'sample.mp4');
fs.writeFileSync(video, 'isolated test fixture');
let assertions = 0;
function check(value, message) { assert.ok(value, message); assertions++; }

function fixture() {
  const account = { id: 'acc_a', platform: 'douyin', platformProfile: { id: 'internal-uid', name: '甲账号' } };
  const other = { id: 'acc_b', platform: 'douyin', platformProfile: { name: '乙账号' } };
  const db = { accounts: [account, other], inbox: [{ id: 'inb_1', status: 'pending', contentType: 'video',
    title: '甲账号视频', desc: '测试正文', topics: ['测试'], video: { path: video, name: '原视频.mp4' }, accountIds: ['acc_a'] },
  { id: 'inb_other', status: 'pending', contentType: 'video', title: '另一账号', video: { path: video }, accountIds: ['acc_b'] },
  { id: 'inb_none', status: 'pending', contentType: 'video', title: '未分配账号', video: { path: video }, accountIds: [] }], jobs: [] };
  let deviceList = [{ serial: 'USB123', state: 'device', model: 'Test_phone', mirroring: false }];
  let identity = { serial: 'USB123', platform: 'douyin', name: '甲账号', platformUid: 'public-handle',
    identityKind: 'display-id', confidence: 'high', needsProfile: false };
  const calls = { push: [], open: [], stop: [], saves: 0 };
  let pushAction = null;
  let inspectAction = null;
  const bridge = {
    status: async () => ({ adbPath: 'adb.exe', scrcpyPath: 'scrcpy.exe', adbAvailable: true, scrcpyAvailable: true,
      devices: deviceList.map(row => ({ ...row })), platforms: [] }),
    inspectAccount: async () => {
      if (inspectAction) await inspectAction();
      return { ...identity };
    },
    pushFiles: async (serial, files) => {
      calls.push.push({ serial, files });
      if (pushAction) await pushAction();
      return { files: files.map(file => ({ name: file.name, remotePath: '/sdcard/Movies/AccountHub/' + file.name })), warnings: [] };
    },
    openApp: async (serial, platform) => { calls.open.push({ serial, platform }); return { serial, platform }; },
    startMirror: async serial => { deviceList[0].mirroring = true; return { serial, running: true }; },
    stopMirror: async serial => { calls.stop.push(serial); deviceList[0].mirroring = false; return { serial, running: false }; },
  };
  const store = {
    load: () => db, save: () => { calls.saves++; }, flush() {},
    listAccounts: () => db.accounts, getAccount: id => db.accounts.find(row => row.id === id),
    getJob: id => db.jobs.find(row => row.id === id),
    updateJob: (id, patch) => Object.assign(db.jobs.find(row => row.id === id), patch),
    updateJobItem: (id, accountId, patch) => Object.assign(db.jobs.find(row => row.id === id).items.find(row => row.accountId === accountId), patch),
    listInbox: () => db.inbox.filter(row => ['pending', 'editing'].includes(row.status)),
  };
  return { hub: createPhoneHub({ store, createBridge: () => bridge, uploadDir: folder }), db, calls,
    setIdentity: value => { identity = { ...identity, ...value }; }, setDevices: rows => { deviceList = rows; },
    onPush: callback => { pushAction = callback; },
    onInspect: callback => { inspectAction = callback; } };
}

async function ready(f) {
  await f.hub.status();
  await new Promise(resolve => setImmediate(resolve));
  return f.hub.inspect('USB123');
}

(async () => {
  {
    const f = fixture();
    const result = await ready(f);
    check(result.current.accountId === 'acc_a', '按平台和唯一的已同步昵称匹配');
    check(result.matches.length === 1 && result.matches[0].sourceId === 'inb_1', '仅匹配明确分配给当前账号的内容');
    check(f.db.phoneHub.bindings[0].name === '甲账号', '识别结果持久化记录');
    check(f.db.phoneHub.bindings[0].platformUid === 'public-handle', '公开账号号段独立记录');
    const selected = result.matches[0];
    const first = await f.hub.prepare('USB123', selected.key);
    check(first.preparation.status === 'prepared' && f.calls.push.length === 1, '准备素材后保存手机传输记录');
    check(first.copyText.includes('#测试') && first.copyText.includes('测试正文'), '发布文案包含标题、正文及话题');
    check(f.calls.push[0].files[0].name.startsWith('AH_'), '素材名包含内容版本用于重试去重');
    await f.hub.prepare('USB123', selected.key);
    check(f.calls.push.length === 1, '同手机同内容版本重复准备复用传输结果');
    await f.hub.prepare('USB123', selected.key, true);
    check(f.calls.push.length === 2, '用户可重新传入同一版本素材');
    const confirmed = f.hub.confirm(first.preparation.id);
    check(confirmed.preparation.confirmationSource === 'user', '发布完成明确标记为人工确认');
    check(confirmed.matches.length === 0, '人工确认后的内容不重复推荐');
    check(f.db.inbox[0].status === 'pending', '多账号收件箱保留原状态');
    f.db.inbox[0].desc = '修改后的正文';
    check(f.hub.matches('USB123').matches.length === 1, '修改内容后按新版本重新匹配');
    await f.hub.mirror('USB123');
    await f.hub.closeAll();
    check(f.calls.stop.length === 1, '关闭服务时关闭本次管理的投屏进程');
  }
  {
    const f = fixture();
    await ready(f);
    f.setIdentity({ platformUid: 'same-name-different-account' });
    const result = await f.hub.inspect('USB123');
    check(result.current.matchStatus === 'unmatched' && !result.current.accountId, '昵称相同但可见账号 ID 变化时要求重新关联');
  }
  {
    const f = fixture();
    await ready(f);
    f.setIdentity({ name: '乙账号', platformUid: 'other-handle' });
    const originalNow = Date.now;
    const later = originalNow() + 16000;
    try {
      Date.now = () => later;
      await f.hub.status();
      await new Promise(resolve => setImmediate(resolve));
      check(f.hub.matches('USB123').current.accountId === 'acc_b', '页面轮询会自动重新识别切换后的账号');
    } finally { Date.now = originalNow; }
  }
  {
    const f = fixture();
    const result = await ready(f);
    await f.hub.prepare('USB123', result.matches[0].key);
    f.setDevices([{ serial: 'USB123', state: 'device' }, { serial: 'USB456', state: 'device' }]);
    await f.hub.status();
    await new Promise(resolve => setImmediate(resolve));
    const other = await f.hub.inspect('USB456');
    check(other.matches[0].prepared === false, '另一台手机上的传输记录不阻止本机传输');
  }
  {
    const f = fixture();
    f.db.accounts.push({ id: 'acc_dup', platform: 'douyin', platformProfile: { name: '甲账号' } });
    const result = await ready(f);
    check(result.current.matchStatus === 'ambiguous' && !result.current.accountId, '同平台同名账号需人工绑定');
    check(result.matches.length === 0, '同名未绑定时不显示其他账号内容');
    const bound = await f.hub.bind('USB123', 'acc_a');
    check(bound.current.accountId === 'acc_a', '人工绑定使用当前实际识别的手机身份');
    f.setIdentity({ name: '甲账号改名' });
    check((await f.hub.inspect('USB123')).current.accountId === 'acc_a', '同一可见账号 ID 改名后复用绑定');
    f.setIdentity({ platformUid: 'another-handle', name: '新账号' });
    check(!(await f.hub.inspect('USB123')).current.accountId, '切换账号后不会沿用上一账号绑定');
  }
  {
    const f = fixture();
    f.setIdentity({ name: '', confidence: 'none', needsProfile: true, reason: '请打开本人资料页' });
    const result = await ready(f);
    check(result.current.matchStatus === 'needs_profile' && !f.db.phoneHub.bindings.length, '未识别本人资料时不记录推测身份');
    await assert.rejects(f.hub.bind('USB123', 'acc_a'), { code: 'PHONE_PROFILE_REQUIRED' }); assertions++;
  }
  {
    const f = fixture();
    const result = await ready(f);
    f.setIdentity({ name: '乙账号', platformUid: 'other-handle' });
    await assert.rejects(f.hub.prepare('USB123', result.matches[0].key), { code: 'PHONE_CONTENT_MISMATCH' }); assertions++;
    check(f.calls.push.length === 0, '开始传输前重新识别账号并阻止错配');
    f.setDevices([]);
    await f.hub.status();
    check(f.hub.matches('USB123').matches.length === 0 && !f.hub.matches('USB123').current, '断开连接使身份与匹配结果失效');
  }
  {
    const f = fixture();
    const result = await ready(f);
    f.onPush(() => { throw Error('USB interrupted'); });
    await assert.rejects(f.hub.prepare('USB123', result.matches[0].key), /USB interrupted/); assertions++;
    check(f.db.phoneHub.preparations[0].status === 'failed', '传输中断保存失败状态');
    f.onPush(null);
    await f.hub.prepare('USB123', result.matches[0].key);
    check(f.calls.push[0].files[0].name === f.calls.push[1].files[0].name, '失败重试使用相同远端素材名');
  }
  {
    const f = fixture();
    const result = await ready(f);
    f.onPush(() => { f.db.inbox[0].title = '传输期间修改'; });
    await assert.rejects(f.hub.prepare('USB123', result.matches[0].key), { code: 'PHONE_CONTENT_CHANGED' }); assertions++;
    check(f.calls.open.length === 0, '传输期间内容修改时停止交接');
  }
  {
    const f = fixture();
    const result = await ready(f);
    f.onPush(() => f.setIdentity({ name: '乙账号', platformUid: 'other-handle' }));
    await assert.rejects(f.hub.prepare('USB123', result.matches[0].key), { code: 'PHONE_ACCOUNT_CHANGED' }); assertions++;
    check(f.calls.open.length === 0, '传输期间账号变化时停止交接');
  }
  {
    const f = fixture();
    f.db.inbox[0].video = { path: __filename, name: 'outside.js' };
    const result = await ready(f);
    check(!result.matches[0].ready, '上传目录之外的素材不可传输');
    await assert.rejects(f.hub.prepare('USB123', result.matches[0].key), { code: 'PHONE_MEDIA_MISSING' }); assertions++;
  }
  {
    const f = fixture();
    f.db.jobs.push({ id: 'job_manual', status: 'finished', contentType: 'video', content: { title: '人工任务', video: { path: video } },
      items: [{ accountId: 'acc_a', status: 'need_confirm', manualPublishing: true }] },
    { id: 'job_active', status: 'running', content: { title: '正在执行', video: { path: video } }, items: [{ accountId: 'acc_a', status: 'need_confirm' }] });
    const result = await ready(f);
    check(result.matches.some(row => row.sourceId === 'job_manual') && !result.matches.some(row => row.sourceId === 'job_active'), '仅接入待人工确认的已停止任务');
    const manual = result.matches.find(row => row.sourceId === 'job_manual');
    const prepared = await f.hub.prepare('USB123', manual.key);
    f.hub.confirm(prepared.preparation.id);
    check(f.db.jobs[0].items[0].status === 'success' && f.db.jobs[0].items[0].confirmSource === 'manual', '手机人工确认同步收口原任务对应账号');
  }
  {
    const f = fixture();
    let releaseFirstScan;
    let notifyFirstScan;
    let inspectCalls = 0;
    const firstScanStarted = new Promise(resolve => { notifyFirstScan = resolve; });
    f.onInspect(async () => {
      inspectCalls++;
      if (inspectCalls === 1) {
        notifyFirstScan();
        await new Promise(resolve => { releaseFirstScan = resolve; });
      }
    });
    await f.hub.status();
    await firstScanStarted;
    f.setDevices([]);
    await f.hub.status();
    f.setDevices([{ serial: 'USB123', state: 'device' }]);
    await f.hub.status();
    releaseFirstScan();
    await new Promise(resolve => setImmediate(resolve));
    const result = await f.hub.status();
    check(inspectCalls === 2, '识别中断开重连后自动排队重新识别');
    check(result.devices[0].current?.accountId === 'acc_a', '旧连接识别失败不会覆盖新连接的匹配结果');
    check(!result.devices[0].scanning, '重连识别完成后释放手机操作状态');
  }
  console.log('test-phone-hub: ' + assertions + ' assertions passed, isolated data only');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});
