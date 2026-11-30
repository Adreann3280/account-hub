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
  const db = { accounts: [account, other], jobs: [
    { id: 'job_a', status: 'finished', contentType: 'video',
      content: { title: '甲账号视频', desc: '测试正文', topics: ['测试'], video: { path: video, name: '原视频.mp4' } },
      items: [{ accountId: 'acc_a', status: 'need_confirm' }] },
    { id: 'job_other', status: 'finished', contentType: 'video', content: { title: '另一账号', video: { path: video } },
      items: [{ accountId: 'acc_b', status: 'need_confirm' }] },
    { id: 'job_none', status: 'finished', contentType: 'video', content: { title: '未分配账号', video: { path: video } },
      items: [] },
  ] };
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
    check(result.matches.length === 1 && result.matches[0].sourceId === 'job_a', '仅匹配明确分配给当前账号的内容');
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
    check(f.db.jobs[0].content.title === '甲账号视频', '手机人工确认不改动任务原文案');
    f.db.jobs[0].content.desc = '修改后的正文';
    f.db.jobs[0].items[0].status = 'need_confirm';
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
    await ready(f);
    f.setIdentity({ name: '乙账号', platformUid: 'other-handle' });
    const second = await f.hub.inspect('USB123');
    check(second.current.accountId === 'acc_b', '同一台手机切换登录账号后识别到第二个账号');
    check(second.matches.length === 1 && second.matches[0].sourceId === 'job_other', '待发内容跟随当前登录账号');
    await f.hub.bind('USB123', 'acc_b');
    check(f.db.phoneHub.bindings.filter(row => row.serial === 'USB123').length === 2, '同一台手机保留两个账号的绑定');
    const secondKey = second.matches[0].key;
    await f.hub.prepare('USB123', secondKey);
    f.setIdentity({ name: '甲账号', platformUid: 'public-handle' });
    const first = await f.hub.inspect('USB123');
    check(first.current.accountId === 'acc_a', '切回第一个账号时复用原绑定');
    check(first.matches.length === 1 && first.matches[0].sourceId === 'job_a', '切回后待发内容切回第一个账号');
    await assert.rejects(f.hub.prepare('USB123', secondKey), { code: 'PHONE_CONTENT_MISMATCH' }); assertions++;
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
    f.onPush(() => { f.db.jobs[0].content.title = '传输期间修改'; });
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
    f.db.jobs[0].content.video = { path: __filename, name: 'outside.js' };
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
    check(f.db.jobs.find(row => row.id === 'job_manual').items[0].status === 'success' && f.db.jobs.find(row => row.id === 'job_manual').items[0].confirmSource === 'manual', '手机人工确认同步收口原任务对应账号');
  }
  {
    const f = fixture();
    const workbenchVideo = path.join(folder, 'workbench.mp4');
    fs.writeFileSync(workbenchVideo, 'workbench video fixture');
    const workbenchImage = path.join(folder, 'workbench.jpg');
    fs.writeFileSync(workbenchImage, 'workbench image fixture');
    const payload = () => ({
      platform: 'douyin', contentType: 'video', title: '操作台标题', desc: '操作台正文',
      topics: JSON.stringify(['话题甲', '#话题乙']),
      overrides: JSON.stringify({ douyin: { title: '抖音标题', desc: '抖音正文', topics: ['抖音话题'] }, xiaohongshu: { title: '小红书标题' } }),
    });
    const upload = () => ({ video: [{ path: workbenchVideo, originalname: 'workbench.mp4' }] });

    f.setDevices([]);
    await f.hub.status();
    await assert.rejects(f.hub.copyFromWorkbench('USB123', payload(), upload()), { code: 'PHONE_DISCONNECTED' }); assertions++;
    f.setDevices([{ serial: 'USB123', state: 'device' }]);
    await f.hub.status();

    await assert.rejects(f.hub.copyFromWorkbench('USB123', { ...payload(), title: '', desc: '', overrides: '{}' }, upload()), { code: 'PHONE_CONTENT_EMPTY' }); assertions++;
    await assert.rejects(f.hub.copyFromWorkbench('USB123', { ...payload(), platform: 'unknown' }, upload()), { code: 'PHONE_PLATFORM_REQUIRED' }); assertions++;
    await assert.rejects(f.hub.copyFromWorkbench('USB123', payload(), {}), { code: 'PHONE_MEDIA_MISSING' }); assertions++;
    await assert.rejects(f.hub.copyFromWorkbench('USB123', { ...payload(), contentType: 'imageText' }, upload()), { code: 'PHONE_MEDIA_MISSING' }); assertions++;
    await assert.rejects(f.hub.copyFromWorkbench('USB123', payload(), { video: [{ path: __filename, originalname: 'outside.mp4' }] }), { code: 'PHONE_MEDIA_PATH_INVALID' }); assertions++;

    const copied = await f.hub.copyFromWorkbench('USB123', payload(), upload());
    check(copied.preparation.status === 'prepared' && copied.preparation.source === 'workbench', '操作台内容复制到手机并保存独立记录');
    check(copied.copyText === '抖音标题\n\n抖音正文\n\n#抖音话题', '按所选手机平台套用分平台微调文案');
    check(f.calls.push.length === 1 && f.calls.push[0].files[0].name.startsWith('AH_'), '操作台素材传到手机并按内容版本命名');
    check(f.calls.open.at(-1).platform === 'douyin', '复制后打开对应的手机 App');
    const repeated = await f.hub.copyFromWorkbench('USB123', payload(), upload());
    check(repeated.preparation.id === copied.preparation.id, '同一份操作台内容重复复制复用同一条记录与远端素材名');
    const confirmed = f.hub.confirm(copied.preparation.id);
    check(confirmed.preparation.status === 'confirmed', '复制到手机的操作台内容可记录为已发布');

    const images = await f.hub.copyFromWorkbench('USB123', { platform: 'xiaohongshu', contentType: 'imageText', title: '图文标题', desc: '图文正文', topics: '["图文话题"]' },
      { images: [{ path: workbenchImage, originalname: 'a.jpg' }, { path: workbenchImage, originalname: 'b.jpg' }] });
    check(images.preparation.status === 'prepared' && images.preparation.files.length === 2, '图文内容把多张图片一起传入手机');
    check(images.copyText.includes('图文正文') && images.copyText.includes('#图文话题'), '图文文案包含正文与话题');
    check(f.calls.open.at(-1).platform === 'xiaohongshu', '图文复制打开所选平台');

    f.onPush(() => { throw Error('USB interrupted'); });
    await assert.rejects(f.hub.copyFromWorkbench('USB123', { platform: 'douyin', contentType: 'video', title: '失败也要留痕' }, upload()), /USB interrupted/); assertions++;
    check(f.db.phoneHub.preparations[0].status === 'failed', '操作台复制中断保存失败状态');
    f.onPush(null);

    f.setIdentity({ platform: '', name: '', confidence: 'none', needsProfile: true });
    const unbound = await f.hub.copyFromWorkbench('USB123', { platform: 'douyin', contentType: 'video', title: '未识别也要能复制' }, upload());
    check(unbound.preparation.status === 'prepared', '无需识别或绑定手机账号也能把操作台内容复制到手机');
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
  {
    const f = fixture();
    f.db.accounts.push({ id: 'acc_byid', platform: 'douyin', platformProfile: { name: '另一个昵称', displayId: 'public-handle' } });
    const result = await ready(f);
    check(result.current.accountId === 'acc_byid' && result.current.matchBasis === 'id',
      '名称不同但主页 ID 相符时按 ID 匹配，且 ID 优先于同名账号');
    await assert.rejects(f.hub.bind('USB123', 'acc_b'), { code: 'PHONE_ACCOUNT_MISMATCH' }); assertions++;
    const bound = await f.hub.bind('USB123', 'acc_byid');
    check(bound.current.accountId === 'acc_byid' && bound.current.matchBasis === 'id', '手动关联也按主页 ID 核对通过');
  }
  {
    const f = fixture();
    f.db.accounts.push({ id: 'acc_idmatch', platform: 'douyin', platformProfile: { name: '甲账号', displayId: 'public-handle' } });
    const result = await ready(f);
    check(result.current.accountId === 'acc_idmatch' && result.current.matchBasis === 'name+id',
      '同名账号中由唯一的主页 ID 消歧，不再要求人工确认');
  }
  {
    const f = fixture();
    f.db.accounts.push({ id: 'acc_k', platform: 'kuaishou', platformProfile: { name: '星车场直击' } });
    f.db.phoneHub = { settings: {}, devices: [], preparations: [], bindings: [{
      id: 'phb_bad', serial: 'USB123', identityKey: 'kuaishou|display-id|5772178981',
      platform: 'kuaishou', name: '轩轩是个老司机', platformUid: '5772178981', identityKind: 'display-id',
      accountId: 'acc_k', accountName: '星车场直击',
    }] };
    f.setIdentity({ platform: 'kuaishou', name: '轩轩是个老司机', platformUid: '5772178981',
      identityKind: 'display-id', packageName: 'com.smile.gifmaker' });
    const result = await ready(f);
    check(result.current.matchStatus === 'unmatched' && !result.current.accountId,
      '旧绑定账号的名称和主页 ID 都不符时不再复用（快手绑错场景）');
    check(String(result.current.reason || '').includes('没有名称或主页 ID'), '不匹配时说明原因，不静默绑定');
    await assert.rejects(f.hub.bind('USB123', 'acc_k'), { code: 'PHONE_ACCOUNT_MISMATCH' }); assertions++;
  }
  {
    const f = fixture();
    const result = await ready(f);
    check(result.current.accountId === 'acc_a', '名称相符的旧绑定继续沿用');
    check(f.db.phoneHub.bindings[0].verified === true, '沿用后把旧绑定升级为已核对');
    f.setIdentity({ name: '甲账号改名' });
    const renamed = await f.hub.inspect('USB123');
    check(renamed.current.accountId === 'acc_a', '已核对的绑定在账号改名后仍指向同一账号');
  }
  {
    const { extractByConfig } = require('../lib/profile');
    const { PLATFORMS } = require('../lib/platforms');
    const douyin = PLATFORMS.find(platform => platform.id === 'douyin');
    const douyinProfile = extractByConfig({
      user: { nickname: '抖音昵称', uid: 3683776961710016, unique_id: 'dy_8888', sec_uid: 'MS4wLjABAAAAtest_token-123' },
    }, douyin.profile);
    check(douyinProfile.name === '抖音昵称' && douyinProfile.id === '3683776961710016', '抖音接口保留昵称与内部 uid');
    check(douyinProfile.displayId === 'dy_8888', '抖音接口额外提取主页展示的抖音号');
    check(douyinProfile.homeId === 'MS4wLjABAAAAtest_token-123', '抖音主页 sec_uid 仍写入 homeId');
    const xhs = PLATFORMS.find(platform => platform.id === 'xiaohongshu');
    const xhsProfile = extractByConfig({
      data: { userName: '小红书昵称', redId: 1659487929, user_id: '61d4028f00000000100088f3' },
    }, xhs.profile);
    check(xhsProfile.displayId === '1659487929' && xhsProfile.id === '1659487929', '小红书提取并保留站内号 redId');
    check(xhsProfile.homeId === '61d4028f00000000100088f3', '小红书主页 user_id 仍写入 homeId');
  }
  console.log('test-phone-hub: ' + assertions + ' assertions passed, isolated data only');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});
