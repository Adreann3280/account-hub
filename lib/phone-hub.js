'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { accountDisplayName } = require('./account-name');
const { PLATFORMS: PHONE_PLATFORMS } = require('./android-bridge');
const coverResolve = require('../public/cover-resolve');

function fail(message, code = 'PHONE_NOT_READY', status = 409) {
  return Object.assign(new Error(message), { code, status });
}

const cleanName = value => String(value || '').normalize('NFC').trim();
const identityKey = identity => identity.platform + '|' + (identity.platformUid
  ? identity.identityKind + '|' + identity.platformUid : 'name|' + cleanName(identity.name));

/* 账号侧能与手机「本人主页」上的平台号直接对上的 ID。
 * platformProfile.id 各平台含义不同：小红书是 redId（站内号），抖音是 uid（与主页显示的抖音号不是同一套），
 * 所以不能拿 id 通吃；只认明确同命名空间的 displayId，以及平台已确认 id 就是站内号的平台。 */
const PROFILE_ID_IS_DISPLAY = new Set(['xiaohongshu']);
function accountPlatformIds(account = {}) {
  const profile = account.platformProfile || {};
  const values = [profile.displayId, profile.uniqueId, profile.redId, profile.kwaiId];
  if (PROFILE_ID_IS_DISPLAY.has(account.platform)) values.push(profile.id);
  return values.map(value => cleanName(value)).filter(Boolean);
}

/** 名称 / 平台主页 ID 的核对结果；basis 为空表示两者都不相符。 */
function accountMatch(account = {}, identity = {}) {
  const nameMatch = !!cleanName(identity.name) &&
    cleanName(account.platformProfile?.name) === cleanName(identity.name);
  const wanted = cleanName(identity.platformUid);
  const idMatch = !!wanted && accountPlatformIds(account).includes(wanted);
  return {
    nameMatch,
    idMatch,
    basis: nameMatch && idMatch ? 'name+id' : idMatch ? 'id' : nameMatch ? 'name' : '',
  };
}

const MATCH_BASIS_LABEL = { 'name+id': '名称和主页 ID 相符', id: '主页 ID 相符', name: '名称相符' };

/* 手机发布支持的内容形态：视频、图文，以及把文章（正文 + 配图）当图文发。
 * 手机 App 没有独立的文章发布页，所以文章按"文案 + 配图"传入，发布页里由用户自己选形态。 */
const PHONE_PLATFORM_IDS = new Set(PHONE_PLATFORMS.map(platform => platform.id));
const WORKBENCH_CONTENT_TYPES = new Set(['video', 'imageText', 'article']);

function parseTopics(value) {
  let rows = value;
  // 前端用 JSON 数组随 multipart 上报话题；也兼容逗号/空格分隔的旧格式。
  if (typeof rows === 'string' && rows.trim().startsWith('[')) {
    try { const parsed = JSON.parse(rows); if (Array.isArray(parsed)) rows = parsed; } catch (_) {}
  }
  if (!Array.isArray(rows)) rows = String(rows || '').split(/[\s,，]+/);
  const result = [];
  for (const row of rows) {
    const topic = cleanName(String(row).replace(/^#+/, ''));
    if (!topic || topic.length > 60 || result.includes(topic)) continue;
    result.push(topic);
    if (result.length >= 30) break;
  }
  return result;
}

function topicLine(topics) {
  return topics.map(topic => String(topic).startsWith('#') ? String(topic) : '#' + topic).join(' ');
}

function parseWorkbenchOverrides(value) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (_) { parsed = null; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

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
    const evaluated = list
      .map(account => ({ account, match: accountMatch(account, identity) }))
      .filter(row => row.match.basis);
    const remembered = (state().bindings || []).find(binding => binding.serial === serial &&
      binding.identityKey === identityKey(identity) && list.some(account => account.id === binding.accountId));
    let chosen = null;
    let chosenRow = null;
    let matchMethod = '';
    let reused = false;
    if (remembered) {
      const account = list.find(row => row.id === remembered.accountId);
      const match = accountMatch(account, identity);
      // 旧绑定没有 verified：必须按当前名称/主页 ID 重新核对，挡住历史上绑错的账号。
      // 新绑定在匹配或手动确认时已核对过，账号后来改名也继续沿用同一个手机号。
      if (remembered.verified || match.basis) {
        chosen = account;
        chosenRow = { account, match };
        matchMethod = 'remembered';
        reused = true;
      }
    }
    if (!chosen) {
      const byId = evaluated.filter(row => row.match.idMatch);
      const byName = evaluated.filter(row => row.match.nameMatch);
      if (byId.length === 1) {
        [chosenRow] = byId;
        chosen = chosenRow.account;
        matchMethod = 'id';
      } else if (byId.length > 1) {
        // 同一主页 ID 命中多个账号时，再用名称收窄到唯一一个
        const both = byId.filter(row => row.match.nameMatch);
        if (both.length === 1) {
          [chosenRow] = both;
          chosen = chosenRow.account;
          matchMethod = 'id';
        }
      } else if (byName.length === 1) {
        [chosenRow] = byName;
        chosen = chosenRow.account;
        matchMethod = 'name';
      }
    }
    // 只靠名称匹配时，若该账号此前记录过另一个主页 ID，说明可能换了号，要求人工确认
    const conflictingIdentity = !!chosen && !reused && chosenRow?.match.basis === 'name' &&
      identity.platformUid && (state().bindings || []).some(binding =>
        binding.accountId === chosen.id && binding.platform === identity.platform &&
        binding.identityKind === identity.identityKind &&
        binding.platformUid && binding.platformUid !== identity.platformUid);
    if (conflictingIdentity) {
      chosen = null;
      chosenRow = null;
      matchMethod = '';
      value.reason = '该昵称对应的已记录账号标识发生变化，请确认关联';
    }
    if (!chosen && !value.reason) {
      value.reason = evaluated.length > 1
        ? '有多个账号的名称或主页 ID 与手机账号相符，请确认关联'
        : '没有名称或主页 ID 相符的 AccountHub 账号，请先在账号管理中添加或修正账号';
    }
    value.candidates = evaluated.map(row => ({
      id: row.account.id,
      platform: row.account.platform,
      name: accountDisplayName(row.account),
      matchBasis: row.match.basis,
      matchBasisLabel: MATCH_BASIS_LABEL[row.match.basis],
    }));
    value.accountId = chosen?.id || null;
    value.accountName = chosen ? accountDisplayName(chosen) : '';
    value.matchBasis = chosen && chosenRow ? chosenRow.match.basis : '';
    value.matchBasisLabel = chosen && chosenRow ? MATCH_BASIS_LABEL[chosenRow.match.basis] : '';
    value.matchMethod = chosen ? matchMethod : '';
    value.matchStatus = chosen ? 'matched' : evaluated.length > 1 ? 'ambiguous' : 'unmatched';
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
      matchBasis: identity.matchBasis || '', matchBasisLabel: identity.matchBasisLabel || '',
      matchMethod: identity.matchMethod || '',
      // 只有核对过（名称或主页 ID 相符、或用户手动确认）的绑定才允许在账号改名后继续沿用
      verified: identity.matchStatus === 'matched' && !!identity.accountId,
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

  async function refresh(autoScan = true, recover = false) {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const info = await getBridge().status({ recover });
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

  async function status(options = {}) {
    // 「刷新设备」允许重启一次 adb server 重新枚举 USB；有手机操作正在跑时不重启。
    const info = await refresh(true, options.recover === true && !operations.size);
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
      const match = accountMatch(account, identity);
      if (!match.basis) {
        throw fail('该账号的名称和主页 ID 都与手机上的账号不一致，请选择名称或主页 ID 相符的账号',
          'PHONE_ACCOUNT_MISMATCH', 422);
      }
      Object.assign(identity, {
        accountId, accountName: accountDisplayName(account), matchStatus: 'matched',
        matchBasis: match.basis, matchBasisLabel: MATCH_BASIS_LABEL[match.basis], matchMethod: 'manual',
      });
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
    const chosenCover = raw.covers ? coverResolve.resolve(raw.covers, identity.platform, raw.coverRoute, raw.video).cover : null;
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
        issues.push('素材不可用，请重新选择素材后重试（' + (file.name || file.role) + '）');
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
      : rows.length ? '' : '该账号当前没有已分配的待发内容，请先在分发任务里设置目标账号' };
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

  /**
   * 把「一键分发」操作台当前内容直接复制到手机：素材进相册，文案回给前端去粘贴。
   * 和 prepare() 的区别：不要求手机识别并绑定 AccountHub 账号，也不要求内容先在分发任务里
   * 分配给该账号；平台由用户在前端选，用来套用该平台的分平台微调并打开对应 App。
   */
  async function copyFromWorkbench(serial, payload = {}, uploads = {}) {
    await assertConnected(serial);
    const body = payload && typeof payload === 'object' ? payload : {};
    const platform = String(body.platform || '');
    if (!PHONE_PLATFORM_IDS.has(platform)) throw fail('请选择要发布的手机 App', 'PHONE_PLATFORM_REQUIRED', 422);
    const contentType = WORKBENCH_CONTENT_TYPES.has(body.contentType) ? body.contentType : 'video';
    const overrides = parseWorkbenchOverrides(body.overrides);
    const override = overrides[platform] && typeof overrides[platform] === 'object' ? overrides[platform] : {};
    const title = String(override.title || body.title || '').trim();
    const desc = String(override.desc || body.desc || '').trim();
    const topics = parseTopics(Array.isArray(override.topics) && override.topics.length ? override.topics : body.topics);
    if (!title && !desc) throw fail('「一键分发」里还没有填写标题或文案，请先回操作台补全', 'PHONE_CONTENT_EMPTY', 422);
    if (title.length > 300 || desc.length > 20000) throw fail('操作台内容过长，请精简后再复制到手机', 'PHONE_CONTENT_TOO_LONG', 422);

    const video = Array.isArray(uploads.video) ? uploads.video[0] : null;
    const images = Array.isArray(uploads.images) ? uploads.images.slice(0, 20) : [];
    const media = [];
    if (contentType === 'video') {
      if (!video) throw fail('请先在「一键分发」选择视频素材', 'PHONE_MEDIA_MISSING', 422);
      media.push({ file: video, role: 'video', kind: 'video' });
    } else {
      if (contentType === 'imageText' && !images.length) throw fail('请先在「一键分发」选择至少 1 张图片', 'PHONE_MEDIA_MISSING', 422);
      images.forEach((file, index) => media.push({ file, role: 'image' + index, kind: 'image' }));
    }
    const files = media.map(({ file, role, kind }) => {
      const filename = localFile({ path: file.path });
      const stat = fs.statSync(filename);
      if (!stat.isFile() || !stat.size) throw fail('素材文件不存在或内容为空，请在操作台重新选择', 'PHONE_MEDIA_MISSING', 422);
      return { path: filename, name: String(file.originalname || file.name || path.basename(filename)), role, kind, size: stat.size };
    });
    // 版本只由内容和素材身份决定（不含临时上传路径），同一份内容重复复制会覆盖同一批手机素材，
    // 不会因为每次上传生成的新文件名而在相册里堆重复文件。
    const revision = crypto.createHash('sha256').update(JSON.stringify({ platform, contentType, title, desc, topics,
      files: files.map(file => [file.role, file.name, file.size]) })).digest('hex');
    const key = 'workbench:' + platform;
    const copyText = [title, desc, topicLine(topics)].filter(Boolean).join('\n\n');

    return exclusive(serial, async () => {
      const data = state(true);
      data.preparations ||= [];
      let receipt = data.preparations.find(row => row.serial === serial && row.contentKey === key &&
        row.revision === revision && row.status !== 'confirmed');
      if (!receipt) {
        receipt = { id: 'php_' + crypto.randomBytes(6).toString('hex'), serial, contentKey: key, revision,
          source: 'workbench', sourceId: platform, accountId: null, accountName: '', platform, contentType,
          title, desc, topics, copyText, createdAt: clock(), files: [] };
        data.preparations.unshift(receipt);
      }
      Object.assign(receipt, { title, desc, topics, copyText, platform, contentType, status: 'preparing', error: '', at: clock() });
      persist();
      try {
        const pushed = await getBridge().pushFiles(serial, files.map(file => ({
          path: file.path, name: 'AH_' + revision.slice(0, 12) + '_' + file.role + path.extname(file.path).toLowerCase(),
        })));
        receipt.files = pushed.files || [];
        receipt.warnings = pushed.warnings || [];
        Object.assign(receipt, { status: 'prepared', at: clock() });
        persist();
      } catch (error) {
        if (Array.isArray(error.transferredFiles)) receipt.files = error.transferredFiles;
        Object.assign(receipt, { status: 'failed', error: error.message, at: clock() });
        persist();
        throw error;
      }
      let warning = '';
      try { await getBridge().openApp(serial, platform); }
      catch (error) { warning = '素材已传入手机，打开 App 失败，请在投屏中手动打开。' + error.message; }
      return { preparation: receipt, copyText, warning };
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

  return { status, inspect, bind, matches, prepare, copyFromWorkbench, confirm, configure, mirror, openApp, closeAll };
}

module.exports = { createPhoneHub, identityKey };
