'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { accountDisplayName } = require('./account-name');
const coverResolve = require('../public/cover-resolve');

function fail(message, code = 'PHONE_NOT_READY', status = 409) {
  return Object.assign(new Error(message), { code, status });
}

const cleanName = value => String(value || '').normalize('NFC').trim();
const identityKey = identity => identity.platform + '|' + (identity.platformUid
  ? identity.identityKind + '|' + identity.platformUid : 'name|' + cleanName(identity.name));

function createPhoneHub(options = {}) {
  const store = options.store || require('./store');
  const createBridge = options.createBridge || require('./android-bridge').createAndroidBridge;
  const uploadDir = path.resolve(options.uploadDir || path.join(store.DATA_DIR, 'uploads'));
  const clock = options.now || (() => new Date().toISOString());
  let bridge;
  let bridgeSettings;
  let devices = [];
  let refreshing;
  const connected = new Set();
  const generations = new Map();
  const current = new Map();
  const lastScans = new Map();
  const operations = new Map();

  function state(write = false) {
    const db = store.load();
    if (db.phoneHub != null && (typeof db.phoneHub !== 'object' || Array.isArray(db.phoneHub))) {
      throw fail('手机接入记录格式异常，请检查数据文件', 'PHONE_STATE_INVALID', 500);
    }
    if (!db.phoneHub && write) db.phoneHub = { settings: {}, devices: [], bindings: [], preparations: [] };
    return db.phoneHub || { settings: {}, devices: [], bindings: [], preparations: [] };
  }

  function persist() {
    store.save();
    store.flush();
  }

  function getBridge() {
    const settings = state().settings || {};
    const signature = JSON.stringify(settings);
    if (!bridge || signature !== bridgeSettings) {
      bridge = createBridge(settings);
      bridgeSettings = signature;
    }
    return bridge;
  }

  function accounts() {
    return store.listAccounts().filter(account => !account.deleted).map(account => ({
      id: account.id, platform: account.platform, name: accountDisplayName(account),
    }));
  }

  async function exclusive(serial, task) {
    if (operations.has(serial)) throw fail('这台手机正在处理上一项操作，请稍候', 'PHONE_BUSY');
    const pending = Promise.resolve().then(task);
    operations.set(serial, pending);
    try { return await pending; }
    finally { if (operations.get(serial) === pending) operations.delete(serial); }
  }

  function matchIdentity(identity, serial) {
    const value = { ...identity, serial, observedAt: identity.observedAt || clock(), candidates: [] };
    if (identity.needsProfile || identity.confidence !== 'high' || !identity.platform || !cleanName(identity.name)) {
      return { ...value, matchStatus: 'needs_profile', accountId: null, accountName: '' };
    }
    const list = store.listAccounts().filter(account => !account.deleted && account.platform === identity.platform);
    const remembered = (state().bindings || []).find(binding => binding.serial === serial &&
      binding.identityKey === identityKey(identity) && list.some(account => account.id === binding.accountId));
    const exact = list.filter(account => cleanName(account.platformProfile?.name) === cleanName(identity.name));
    let chosen = remembered ? list.find(account => account.id === remembered.accountId) : exact.length === 1 ? exact[0] : null;
    const conflictingIdentity = !remembered && chosen && identity.platformUid && (state().bindings || []).some(binding =>
      binding.accountId === chosen.id && binding.platform === identity.platform && binding.identityKind === identity.identityKind &&
      binding.platformUid && binding.platformUid !== identity.platformUid);
    if (conflictingIdentity) {
      chosen = null;
      value.reason = '该昵称对应的已记录账号标识发生变化，请确认关联';
    }
    value.candidates = exact.map(account => ({ id: account.id, platform: account.platform, name: accountDisplayName(account) }));
    value.accountId = chosen?.id || null;
    value.accountName = chosen ? accountDisplayName(chosen) : '';
    value.matchStatus = chosen ? 'matched' : exact.length > 1 ? 'ambiguous' : 'unmatched';
    return value;
  }

  function recordIdentity(identity, serial) {
    if (identity.needsProfile || identity.confidence !== 'high' || !identity.platform || !cleanName(identity.name)) return;
    const data = state(true);
    data.bindings ||= [];
    const key = identityKey(identity);
    let row = data.bindings.find(binding => binding.serial === serial && binding.identityKey === key);
    if (!row) {
      row = { id: 'phb_' + crypto.randomBytes(6).toString('hex'), serial, identityKey: key, createdAt: clock() };
      data.bindings.push(row);
    }
    const fields = {
      platform: identity.platform, name: identity.name, platformUid: identity.platformUid || '',
      identityKind: identity.identityKind || 'name', packageName: identity.packageName || '',
      recognitionMethod: identity.recognitionMethod || 'ui-hierarchy',
      accountId: identity.accountId || null, accountName: identity.accountName || '',
    };
    if (Object.entries(fields).every(([field, value]) => row[field] === value) &&
      Date.parse(clock()) - Date.parse(row.lastSeenAt || '') < 60000) return;
    Object.assign(row, fields, { lastSeenAt: clock() });
    persist();
  }

  async function scan(serial) {
    const generation = generations.get(serial);
    lastScans.set(serial, Date.now());
    const observed = await getBridge().inspectAccount(serial);
    if (generation !== generations.get(serial) || !connected.has(serial)) throw fail('手机连接已发生变化，请重新识别', 'PHONE_DISCONNECTED');
    const identity = matchIdentity(observed, serial);
    current.set(serial, identity);
    recordIdentity(identity, serial);
    return identity;
  }

  async function refresh(autoScan = true) {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const info = await getBridge().status();
      devices = (info.devices || []).filter(device => device.usb !== false);
      const ready = new Set(devices.filter(device => device.state === 'device').map(device => device.serial));
      for (const serial of connected) {
        if (ready.has(serial)) continue;
        current.delete(serial);
        lastScans.delete(serial);
        generations.set(serial, (generations.get(serial) || 0) + 1);
      }
      const fresh = [...ready].filter(serial => !connected.has(serial));
      connected.clear();
      for (const serial of ready) connected.add(serial);
      for (const serial of fresh) {
        generations.set(serial, (generations.get(serial) || 0) + 1);
        const device = devices.find(row => row.serial === serial);
        const data = state(true);
        data.devices ||= [];
        let saved = data.devices.find(row => row.serial === serial);
        if (!saved) { saved = { serial, firstSeenAt: clock() }; data.devices.push(saved); }
        Object.assign(saved, { model: device.model || '', lastSeenAt: clock() });
        persist();
      }
      const toScan = autoScan ? [...ready].filter(serial => fresh.includes(serial) ||
        (!operations.has(serial) && Date.now() - (lastScans.get(serial) || 0) >= 15000)) : [];
      for (const serial of toScan) {
        const generation = generations.get(serial);
        Promise.resolve(operations.get(serial)).catch(() => {}).then(() => {
          if (!connected.has(serial) || generations.get(serial) !== generation) return;
          return exclusive(serial, () => scan(serial));
        }).catch(error => {
          if (connected.has(serial) && generations.get(serial) === generation) {
            current.set(serial, { serial, needsProfile: true, matchStatus: 'needs_profile', reason: error.message });
          }
        });
      }
      return info;
    })();
    try { return await refreshing; }
    finally { refreshing = null; }
  }

  async function assertConnected(serial) {
    if (typeof serial !== 'string' || !serial || serial.length > 256) throw fail('请选择已连接的手机', 'PHONE_SERIAL_REQUIRED', 422);
    await refresh(false);
    if (!connected.has(serial)) throw fail('手机尚未授权或已断开，请检查 USB 连接与手机上的调试授权', 'PHONE_DISCONNECTED');
  }

  function publicDevice(device) {
    return { ...device, scanning: operations.has(device.serial), mirrorRunning: !!device.mirroring, current: current.get(device.serial) || null };
  }

  async function status() {
    const info = await refresh();
    return {
      tools: {
        adb: { available: !!info.adbAvailable, path: info.adbPath || '' },
        scrcpy: { available: !!info.scrcpyAvailable, path: info.scrcpyPath || '' },
      },
      devices: devices.map(publicDevice), platforms: info.platforms || [], accounts: accounts(),
      bindings: state().bindings || [], preparations: (state().preparations || []).slice(0, 50),
    };
  }

  async function inspect(serial) {
    await assertConnected(serial);
    const identity = await exclusive(serial, () => scan(serial));
    return { device: publicDevice(devices.find(device => device.serial === serial)), current: identity, ...matches(serial) };
  }

  async function bind(serial, accountId) {
    await assertConnected(serial);
    return exclusive(serial, async () => {
      const identity = await scan(serial);
      const account = store.getAccount(accountId);
      if (identity.needsProfile || identity.confidence !== 'high' || !identity.platform || !identity.name) {
        throw fail('请先在手机上打开本人资料页，识别当前账号后再绑定', 'PHONE_PROFILE_REQUIRED');
      }
      if (!account || account.deleted || account.platform !== identity.platform) throw fail('请选择该平台在 AccountHub 中的账号', 'PHONE_ACCOUNT_MISMATCH', 422);
      Object.assign(identity, { accountId, accountName: accountDisplayName(account), matchStatus: 'matched' });
      current.set(serial, identity);
      recordIdentity(identity, serial);
      return { current: identity, ...matches(serial) };
    });
  }

  function localFile(file) {
    if (!file?.path) throw fail('素材文件尚未上传到本机', 'PHONE_MEDIA_MISSING', 422);
    const filename = fs.realpathSync(path.resolve(file.path));
    const root = fs.realpathSync(uploadDir);
    const relative = path.relative(root, filename);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(filename).isFile()) {
      throw fail('素材路径不在 AccountHub 上传目录内', 'PHONE_MEDIA_PATH_INVALID', 422);
    }
    return filename;
  }

  function contentRow(source, sourceId, raw, identity, serial, item = {}) {
    const overrides = raw.overrides?.[identity.platform] || {};
    const title = String(overrides.title || raw.title || '');
    const desc = String(overrides.desc || raw.desc || '');
    const topics = Array.isArray(overrides.topics) ? overrides.topics : Array.isArray(raw.topics) ? raw.topics : [];
    const contentType = raw.contentType || 'video';
    const chosenCover = raw.covers ? coverResolve.resolve(raw.covers, identity.platform, raw.coverRoute).cover : null;
    const media = [];
    if (contentType === 'video' && raw.video) media.push({ ...raw.video, kind: 'video', role: 'video' });
    if (contentType === 'imageText') (raw.images || []).forEach((file, index) => media.push({ ...file, kind: 'image', role: 'image' + index }));
    if (chosenCover || raw.cover) media.push({ ...(chosenCover || raw.cover), kind: 'image', role: 'cover' });
    const issues = [];
    if (contentType === 'video' && !raw.video) issues.push('请先补齐视频文件');
    if (contentType === 'imageText' && !raw.images?.length) issues.push('请先补齐图文图片');
    if (!['video', 'imageText', 'article'].includes(contentType)) issues.push('内容类型暂不支持');
    if (!title.trim() && !desc.trim()) issues.push('请先补齐标题或正文');
    const files = media.map(file => {
      try {
        const filename = localFile(file);
        const stat = fs.statSync(filename);
        return { ...file, path: filename, size: stat.size, modifiedAt: stat.mtimeMs };
      } catch (error) {
        issues.push('素材不可用，请到收件箱重新上传（' + (file.name || file.role) + '）');
        return file;
      }
    });
    const key = [source, sourceId, identity.accountId].join(':');
    const revision = crypto.createHash('sha256').update(JSON.stringify({ key, title, desc, topics, contentType,
      files: files.map(file => [file.path, file.size, file.modifiedAt, file.role]) })).digest('hex');
    const receipts = (state().preparations || []).filter(row => row.contentKey === key && row.revision === revision && row.accountId === identity.accountId);
    const receipt = receipts.find(row => row.serial === serial && row.status === 'prepared');
    return { key, source, sourceId, accountId: identity.accountId, accountName: identity.accountName,
      platform: identity.platform, contentType, title, desc, topics, mediaCount: files.length,
      ready: !issues.length, issues, prepared: !!receipt, confirmed: receipts.some(row => row.status === 'confirmed'),
      preparationId: receipt?.id || null, revision, files, sourceStatus: item.status || raw.status || '' };
  }

  function candidates(serial) {
    const identity = current.get(serial);
    if (!connected.has(serial) || identity?.matchStatus !== 'matched') return [];
    const result = [];
    for (const item of store.listInbox({ status: 'pending,editing' })) {
      if (!Array.isArray(item.accountIds) || !item.accountIds.includes(identity.accountId)) continue;
      result.push(contentRow('inbox', item.id, item, identity, serial));
    }
    for (const job of store.load().jobs || []) {
      if (['pending', 'queued', 'running', 'scheduled'].includes(job.status)) continue;
      const item = (job.items || []).find(row => row.accountId === identity.accountId && row.status === 'need_confirm' && row.autoConfirm?.status !== 'pending');
      if (!item) continue;
      result.push(contentRow('job', job.id, { ...job.content, contentType: job.contentType || job.content?.contentType }, identity, serial, item));
    }
    return result.filter(row => !row.confirmed);
  }

  function matches(serial) {
    const identity = current.get(serial) || null;
    const rows = candidates(serial).map(({ files, ...row }) => row);
    return { current: identity, matches: rows, reason: !identity?.accountId
      ? '在手机上打开本人资料页并识别、绑定账号，即可匹配已分配给该账号的待发内容'
      : rows.length ? '' : '该账号当前没有已分配的待发内容，请在收件箱中设置目标账号' };
  }

  async function prepare(serial, contentKey, force = false) {
    await assertConnected(serial);
    return exclusive(serial, async () => {
      const identity = await scan(serial);
      if (identity.matchStatus !== 'matched') throw fail('当前手机账号尚未完成识别与绑定', 'PHONE_PROFILE_REQUIRED');
      const row = candidates(serial).find(candidate => candidate.key === contentKey);
      if (!row) throw fail('这条内容未分配给手机当前账号，或内容状态已变化，请刷新列表', 'PHONE_CONTENT_MISMATCH');
      if (!row.ready) throw fail(row.issues.join('；'), 'PHONE_MEDIA_MISSING', 422);
      const data = state(true);
      data.preparations ||= [];
      let receipt = data.preparations.find(item => item.serial === serial && item.contentKey === row.key && item.revision === row.revision && item.status !== 'confirmed');
      if (!receipt) {
        receipt = { id: 'php_' + crypto.randomBytes(6).toString('hex'), serial, contentKey: row.key, revision: row.revision,
          source: row.source, sourceId: row.sourceId, accountId: identity.accountId, platform: identity.platform,
          title: row.title, accountName: identity.accountName, createdAt: clock(), files: [] };
        data.preparations.unshift(receipt);
      }
      const copyText = [row.title, row.desc, row.topics.map(topic => String(topic).startsWith('#') ? String(topic) : '#' + topic).join(' ')].filter(Boolean).join('\n\n');
      try {
        if (receipt.status !== 'prepared' || force) {
          Object.assign(receipt, { status: 'preparing', error: '', at: clock() });
          persist();
          const files = row.files.map(file => ({ path: file.path, kind: file.kind,
            name: 'AH_' + row.revision.slice(0, 12) + '_' + file.role + path.extname(file.path).toLowerCase() }));
          const pushed = files.length ? await getBridge().pushFiles(serial, files) : { files: [], warnings: [] };
          receipt.files = pushed.files || [];
          receipt.warnings = pushed.warnings || [];
          const check = await scan(serial);
          if (check.accountId !== row.accountId || identityKey(check) !== identityKey(identity)) throw fail('传输期间手机账号已变化，请回到本人资料页重新识别', 'PHONE_ACCOUNT_CHANGED');
          if (candidates(serial).find(candidate => candidate.key === row.key)?.revision !== row.revision) throw fail('传输期间内容已修改，请重新准备最新素材', 'PHONE_CONTENT_CHANGED');
          Object.assign(receipt, { status: 'prepared', at: clock() });
          persist();
        }
      } catch (error) {
        if (Array.isArray(error.transferredFiles)) receipt.files = error.transferredFiles;
        Object.assign(receipt, { status: 'failed', error: error.message, at: clock() });
        persist();
        throw error;
      }
      let warning = '';
      try { await getBridge().openApp(serial, identity.platform); }
      catch (error) { warning = '素材已传入手机，打开 App 失败，请在投屏中手动打开。' + error.message; }
      return { preparation: receipt, copyText, warning, ...matches(serial) };
    });
  }

  function confirm(preparationId) {
    const receipt = (state().preparations || []).find(row => row.id === preparationId);
    if (!receipt || !['prepared', 'confirmed'].includes(receipt.status)) throw fail('请先把素材准备到手机，再记录发布完成', 'PHONE_PREPARATION_REQUIRED');
    if (receipt.status !== 'confirmed') {
      if (receipt.source === 'job') {
        const job = store.getJob(receipt.sourceId);
        const account = store.getAccount(receipt.accountId);
        const item = job?.items?.find(row => row.accountId === receipt.accountId);
        if (job && account && item?.status !== 'success') {
          const identity = { accountId: account.id, accountName: accountDisplayName(account), platform: account.platform };
          const latest = contentRow('job', job.id, { ...job.content, contentType: job.contentType || job.content?.contentType }, identity, receipt.serial, item);
          if (latest.revision !== receipt.revision) throw fail('任务内容已经修改，请核对最新素材后再记录完成', 'PHONE_CONTENT_CHANGED');
          const result = require('./job-finalize').confirmItem(job.id, account.id, {
            source: 'manual', message: '已在手机完成发布，由用户手动确认', stepName: '手机发布确认',
            stepDetail: 'USB 手机 ' + receipt.serial + '，手机准备记录 ' + receipt.id,
            extra: { phonePreparationId: receipt.id },
          }, { store });
          if (!result.ok) throw fail(result.error, 'PHONE_JOB_CONFIRM_FAILED', result.code);
        }
      }
      Object.assign(receipt, { status: 'confirmed', confirmedAt: clock(), confirmationSource: 'user' });
      persist();
    }
    return { preparation: receipt, ...matches(receipt.serial) };
  }

  async function configure(settings) {
    if (operations.size || devices.some(device => device.mirroring)) throw fail('请先完成手机操作并关闭投屏，再修改工具路径', 'PHONE_BUSY');
    const validated = {};
    for (const key of ['adbPath', 'scrcpyPath']) {
      const filename = String(settings[key] || '').trim();
      if (filename && (!path.isAbsolute(filename) || !fs.existsSync(filename) || !fs.statSync(filename).isFile() ||
        path.basename(filename).toLowerCase() !== (key === 'adbPath' ? 'adb.exe' : 'scrcpy.exe'))) {
        throw fail('请选择本机的 ' + (key === 'adbPath' ? 'adb.exe' : 'scrcpy.exe') + ' 完整路径', 'PHONE_TOOL_PATH_INVALID', 422);
      }
      validated[key] = filename;
    }
    state(true).settings = validated;
    persist();
    bridge = null;
    return status();
  }

  async function mirror(serial, stop = false) {
    await assertConnected(serial);
    const result = await (stop ? getBridge().stopMirror(serial) : getBridge().startMirror(serial));
    const device = devices.find(row => row.serial === serial);
    if (device) device.mirroring = !stop;
    return result;
  }

  async function openApp(serial, platform) {
    await assertConnected(serial);
    return exclusive(serial, async () => {
      current.delete(serial);
      return getBridge().openApp(serial, platform);
    });
  }

  async function closeAll() {
    if (!bridge) return;
    if (typeof bridge.close === 'function') { await bridge.close(); return; }
    await Promise.allSettled(devices.filter(device => device.mirroring).map(device => bridge.stopMirror(device.serial)));
  }

  return { status, inspect, bind, matches, prepare, confirm, configure, mirror, openApp, closeAll };
}

module.exports = { createPhoneHub, identityKey };
