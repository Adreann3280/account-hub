'use strict';
/**
 * 平台 × 内容类型 × 能力 的能力表。
 *
 * 存在的理由：方案里最容易做错的一件事是给平台写一个笼统的 `verified:true`，
 * 然后所有链路都以为这个平台"已经支持无头发布"。实际上「能无头打开编辑器」
 * 「能无头传视频」「能保存草稿」「能回读校验」「能查发布结果」是五种独立能力，
 * 一个平台通过其中两项不代表另外三项也能用。
 *
 * 取值只有三种，没有第四种：
 *   'pass'        —— 真实账号实测通过，记录适配版本与验收时间
 *   'unverified'  —— 代码里有实现，但没有完成实测验收。**不能当成可用**
 *   'unsupported' —— 结构上做不到（例如平台没有草稿入口、平台没有作品列表适配）
 *
 * 默认一律 unverified / unsupported。验收结果落在 data/platform-capability.json，
 * 独立于代码，避免"改代码顺手把未验证的平台标成通过"。
 */

const fs = require('fs');
const path = require('path');
const platforms = require('./platforms');

const CAPABILITIES = ['headlessUpload', 'saveDraft', 'readBack', 'submit', 'statusLookup'];
const VALUES = ['pass', 'unverified', 'unsupported'];

const CAPABILITY_LABEL = {
  headlessUpload: '浏览器上传',
  saveDraft: '保存草稿',
  readBack: '回读校验',
  submit: '提交发布',
  statusLookup: '结果回查',
};

function dataDir() {
  return process.env.AH_DATA_DIR || path.join(path.resolve(__dirname, '..'), 'data');
}
function storeFile() {
  return path.join(dataDir(), 'platform-capability.json');
}

let cache = null;
let cacheMtime = 0;

function loadAccepted() {
  const file = storeFile();
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch (e) { mtime = 0; }
  if (cache && mtime === cacheMtime) return cache;
  let data = {};
  if (mtime) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch (e) {
      data = {}; // 坏文件当空表，不让验收记录把整个功能拖挂
    }
  }
  cache = data;
  cacheMtime = mtime;
  return cache;
}

function saveAccepted(data) {
  const file = storeFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  cache = data;
  try { cacheMtime = fs.statSync(file).mtimeMs; } catch (e) { cacheMtime = Date.now(); }
}


/**
 * 静态推导：只按代码结构判断能到哪一步，不看实测结果。
 * 这里的结论全部落在 unverified / unsupported —— pass 只能由实测写入。
 */
function derive(platformId, contentType) {
  const platform = platforms.getPlatform(platformId);
  if (!platform) {
    return {
      platform: platformId, contentType, supported: false,
      reason: '未知平台',
      capabilities: Object.fromEntries(CAPABILITIES.map((c) => [c, 'unsupported'])),
    };
  }
  const supports = platforms.supportsContentType(platform, contentType);
  /* 必须把 contentType 传进去：publishRuleFor 不传时默认按 video 取规则。
   * 不传的后果不是立刻报错，而是"只有文章入口的平台"会被判成没有发布适配、
   * 在建任务时被直接剔除 —— 一个以后新增平台才会踩到的坑。 */
  const rule = (() => {
    try { return platforms.publishRuleFor(platformId, contentType); } catch (e) { return null; }
  })();

  if (!supports) {
    return {
      platform: platformId, platformName: platform.name, contentType, supported: false,
      reason: platform.name + ' 不支持' + (platforms.CONTENT_TYPE_LABELS[contentType] || contentType),
      capabilities: Object.fromEntries(CAPABILITIES.map((c) => [c, 'unsupported'])),
    };
  }
  if (!rule || !rule.url) {
    return {
      platform: platformId, platformName: platform.name, contentType, supported: false,
      reason: platform.name + ' 没有发布页适配',
      capabilities: Object.fromEntries(CAPABILITIES.map((c) => [c, 'unsupported'])),
    };
  }
  /* 专有 API 平台（星车场）走的是接口而不是浏览器编辑器。
   * api 标记挂在平台级 publish 上，不在单条内容类型的 rule 里。 */
  const proprietaryApi = !!(platform.publish && platform.publish.api);
  const hasQuery = require('./work-query').canQuery(platformId);

  const caps = {};
  caps.headlessUpload = proprietaryApi ? 'unsupported' : 'unverified';
  // 保存草稿：当前 19 个平台全都没有"保存草稿并重开可读回"的入口。
  // kuaishou / autohome 的 draftDialog 是"恢复上次草稿"的弹窗，不是保存，不能算。
  caps.saveDraft = 'unsupported';
  caps.readBack = proprietaryApi ? 'unsupported' : 'unverified';
  caps.submit = proprietaryApi ? 'unsupported' : 'unverified';
  caps.statusLookup = hasQuery ? 'unverified' : 'unsupported';

  return {
    platform: platformId,
    platformName: platform.name,
    contentType,
    supported: true,
    reason: proprietaryApi ? '该平台走 API 通道，不经过浏览器上传' : '',
    capabilities: caps,
  };
}

/** 合并实测记录。实测记录只能把 unverified 提升成 pass，不能把 unsupported 变成 pass 以外的值。 */
function mergeAccepted(base, accepted) {
  const out = Object.assign({}, base, { capabilities: Object.assign({}, base.capabilities) });
  out.acceptedAt = {};
  out.adaptVersion = {};
  out.notes = {};
  if (!accepted || typeof accepted !== 'object') return out;
  for (const cap of CAPABILITIES) {
    const rec = accepted[cap];
    if (!rec || typeof rec !== 'object') continue;
    if (!VALUES.includes(rec.state)) continue;
    // 结构上不支持的能力不接受 pass 覆盖：那说明验收记录写错了，或代码改了没同步
    if (base.capabilities[cap] === 'unsupported' && rec.state === 'pass') {
      out.notes[cap] = '验收记录标为通过，但代码结构判定为不支持，以结构判定为准（请复核适配）';
      continue;
    }
    out.capabilities[cap] = rec.state;
    if (rec.at) out.acceptedAt[cap] = String(rec.at);
    if (rec.version) out.adaptVersion[cap] = String(rec.version);
    if (rec.note) out.notes[cap] = String(rec.note).slice(0, 200);
  }
  return out;
}

function key(platformId, contentType) {
  return String(platformId) + '::' + String(contentType);
}

/** 单平台单内容类型的能力 */
function of(platformId, contentType) {
  const base = derive(platformId, contentType);
  const accepted = loadAccepted()[key(platformId, contentType)];
  return mergeAccepted(base, accepted);
}

/** 全量能力表（平台 × 内容类型，只列平台声明支持的组合） */
function table(opts = {}) {
  const types = opts.contentTypes || ['video', 'article', 'imageText'];
  const rows = [];
  for (const p of platforms.PLATFORMS) {
    for (const ct of types) {
      const declared = Array.isArray(p.contentTypes) ? p.contentTypes : [];
      if (!declared.includes(ct)) continue;
      rows.push(of(p.id, ct));
    }
  }
  return rows;
}

/**
 * 能不能做这件事。
 *
 * 注意 `ok` 的语义是 **"已实测通过"**，不是"结构上允许"：能力表默认全是
 * unverified，所以 `ok` 在完成真实验收前一律 false。想表达"结构上能不能尝试"用
 * `attemptable`（只要不是 unsupported 就行）。两个别混用 —— 拿 ok 当前置校验
 * 会把所有还没验收的平台全拒掉。
 */
function can(platformId, contentType, capability) {
  const cap = of(platformId, contentType);
  const state = cap.capabilities[capability];
  return {
    ok: state === 'pass',
    attemptable: state !== 'unsupported',
    verified: state === 'pass',
    state,
    capability,
    reason: cap.reason || cap.notes[capability] || '',
  };
}

/**
 * 记录一次实测验收。
 * @param {string} platformId
 * @param {string} contentType
 * @param {object} patch 形如 { headlessUpload:{state:'pass',version:'2026-11-10',at:'...',note:''} }
 */
function record(platformId, contentType, patch) {
  const data = loadAccepted();
  const k = key(platformId, contentType);
  const cur = (data[k] && typeof data[k] === 'object') ? data[k] : {};
  const next = Object.assign({}, cur);
  for (const cap of CAPABILITIES) {
    const rec = patch && patch[cap];
    if (!rec) continue;
    if (!VALUES.includes(rec.state)) throw new Error('无效的能力状态：' + rec.state);
    next[cap] = {
      state: rec.state,
      at: rec.at || new Date().toISOString(),
      version: rec.version ? String(rec.version).slice(0, 40) : '',
      note: rec.note ? String(rec.note).slice(0, 200) : '',
    };
  }
  data[k] = next;
  saveAccepted(data);
  return of(platformId, contentType);
}

module.exports = {
  CAPABILITIES,
  VALUES,
  CAPABILITY_LABEL,
  of,
  table,
  can,
  record,
  derive,
  storeFile,
};
