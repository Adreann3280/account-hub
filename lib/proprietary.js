'use strict';
/**
 * 专有平台（proprietary）配置与账号绑定
 *
 * 什么是「专有平台」：只有自家后台链接、走 HTTP 接口直连、不开浏览器的平台（目前只有星车场）。
 * 它们在 lib/platforms.js 里打 `proprietary: true` 标记 —— 这是唯一口径，
 * 以后再加同类平台只改 platforms.js，本文件与前后端全部自动生效。
 *
 * 为什么要单独一层配置，而不是直接让它们混在普通平台里：
 *   这类平台往往对应公司内部/客户后台，发出去就是正式稿件，不能因为"它恰好在账号列表里"
 *   就被「全选」顺手带上。所以默认**不参与**一键分发，必须显式打开两道闸：
 *     1) 全局开关 enabled（前端「调用专有外部链接」）——关掉则整类平台从目标列表消失；
 *     2) 平台级开关 platforms[id].enabled（「专有平台」界面里的勾选）。
 *   两个都为 true 才允许分发（见 allows()）。
 *
 * 配置落在 <data>/proprietary.json。读写都做归一化：只保留 platforms.js 里的专有平台键，
 * 脏数据/坏 JSON 一律按默认值处理，绝不在读的时候覆盖用户文件。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { PLATFORMS, getPlatform } = require('./platforms');
const { buildFingerprint } = require('./fingerprint');
const { accountDisplayName } = require('./account-name');
const defaultStore = require('./store');

const FILE_NAME = 'proprietary.json';
const GROUP_NAME = '专有平台';

function emptyConfig() {
  return { enabled: true, platforms: {}, updatedAt: null };
}

function createProprietary({ store = defaultStore, dataDir = defaultStore.DATA_DIR } = {}) {
  const FILE = path.join(dataDir, FILE_NAME);

  /** platforms.js 里标了 proprietary 的平台 id（唯一口径） */
  function platformIds() {
    return PLATFORMS.filter((p) => p.proprietary).map((p) => p.id);
  }

  function isProprietary(platformId) {
    return platformIds().includes(String(platformId || ''));
  }

  /**
   * 归一化：只认 platforms.js 里的专有平台键，其余键直接丢弃。
   * 默认值刻意是「全局开、平台关」：界面一进来就能看到开关是开的，
   * 但真正要发哪个平台还得逐个勾 —— 避免默认把内部后台带进分发。
   */
  function normalize(raw) {
    const out = emptyConfig();
    const src = raw && typeof raw === 'object' ? raw : {};
    out.enabled = typeof src.enabled === 'boolean' ? src.enabled : true;
    out.updatedAt = typeof src.updatedAt === 'string' ? src.updatedAt : null;
    const rows = src.platforms && typeof src.platforms === 'object' ? src.platforms : {};
    for (const id of platformIds()) {
      const item = rows[id] && typeof rows[id] === 'object' ? rows[id] : {};
      const platform = getPlatform(id);
      out.platforms[id] = {
        enabled: item.enabled === true,
        accountId: typeof item.accountId === 'string' ? item.accountId : '',
        entryUrl: typeof item.entryUrl === 'string' && item.entryUrl
          ? item.entryUrl
          : (platform && platform.homeUrl) || '',
        connectedAt: typeof item.connectedAt === 'string' ? item.connectedAt : null,
      };
    }
    return out;
  }

  /** 读配置。文件不存在/内容坏掉都返回归一化默认值，不抛、不写盘。 */
  function read() {
    try {
      if (!fs.existsSync(FILE)) return normalize(null);
      const text = fs.readFileSync(FILE, 'utf8');
      if (!text.trim()) return normalize(null);
      return normalize(JSON.parse(text));
    } catch (_) {
      return normalize(null);
    }
  }

  /** 原子写（tmp → rename）：半截文件比旧文件更糟，绝不直接覆盖写 */
  function write(patch = {}) {
    const cur = read();
    const next = normalize({
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      platforms: Object.assign({}, cur.platforms, patch.platforms || {}),
    });
    next.updatedAt = new Date().toISOString();
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, FILE);
    return next;
  }

  function settings() {
    const cfg = read();
    return { enabled: cfg.enabled, platforms: cfg.platforms, updatedAt: cfg.updatedAt };
  }

  function setEnabled(value) {
    return write({ enabled: !!value });
  }

  function accountsOf(platformId) {
    return store.listAccounts()
      .filter((a) => a.platform === platformId && !a.deleted && !a.archived);
  }

  /** 绑定账号：优先 config 里记的那个，其次该平台任意一条存活账号 */
  function accountOf(platformId) {
    const cfg = read();
    const bound = cfg.platforms[platformId] ? cfg.platforms[platformId].accountId : '';
    const list = accountsOf(platformId);
    return list.find((a) => a.id === bound) || list[0] || null;
  }

  /**
   * 确保有账号条目：没有就建一条。
   * 专有平台不走浏览器，所以 fingerprint 只是个占位（仍要合法，账号表按它唯一）；
   * 固定 seed 让重复调用命中同一条，被占用时才退化成随机 seed。
   */
  function ensureAccount(platformId) {
    if (!isProprietary(platformId)) throw new Error('该平台不是专有平台');
    const platform = getPlatform(platformId);
    const existing = accountOf(platformId);
    if (existing) {
      const cfg = read();
      if (cfg.platforms[platformId].accountId !== existing.id) {
        write({ platforms: { [platformId]: Object.assign({}, cfg.platforms[platformId], { accountId: existing.id }) } });
      }
      return existing;
    }
    const usedSeeds = new Set(
      store.listAccounts().map((a) => (a.fingerprint && a.fingerprint.seed) || '').filter(Boolean)
    );
    let seed = 'proprietary-' + platformId;
    if (usedSeeds.has(seed)) seed = crypto.randomBytes(6).toString('hex');
    const account = store.createAccount({
      platform: platformId,
      nickname: platform.name,
      group: GROUP_NAME,
      note: '由「专有平台」界面自动创建：走 HTTP 接口直连，不占用浏览器环境',
      fingerprint: buildFingerprint(seed, {}),
    });
    const cfg = read();
    write({
      platforms: {
        [platformId]: Object.assign({}, cfg.platforms[platformId], {
          accountId: account.id,
          connectedAt: new Date().toISOString(),
        }),
      },
    });
    return account;
  }

  function setPlatformEnabled(platformId, value) {
    if (!isProprietary(platformId)) throw new Error('该平台不是专有平台');
    // 勾选即视为"我要发这个平台"，顺手把账号条目补齐：否则勾了却在分发列表里找不到人，很费解
    const account = value ? ensureAccount(platformId) : accountOf(platformId);
    const cfg = read();
    const next = write({
      platforms: {
        [platformId]: Object.assign({}, cfg.platforms[platformId], { enabled: !!value }),
      },
    });
    return { settings: next, account };
  }

  /** 分发闸门：全局关 / 平台未勾 → 一律 false。非专有平台也返回 false，调用方自己判 proprietary */
  function allows(platformId) {
    if (!isProprietary(platformId)) return false;
    const cfg = read();
    return !!(cfg.enabled && cfg.platforms[platformId] && cfg.platforms[platformId].enabled);
  }

  /** 给前端/接口的轻量快照（不含入口链接等展示字段，那些由 server 拼） */
  function snapshot() {
    const cfg = read();
    return {
      enabled: cfg.enabled,
      platforms: platformIds().map((id) => {
        const acc = accountOf(id);
        return {
          id,
          enabled: !!(cfg.platforms[id] && cfg.platforms[id].enabled),
          accountId: acc ? acc.id : '',
          accountName: acc ? accountDisplayName(acc) : '',
        };
      }),
    };
  }

  return {
    FILE,
    platformIds,
    isProprietary,
    read,
    write,
    settings,
    setEnabled,
    setPlatformEnabled,
    ensureAccount,
    accountOf,
    accountsOf,
    allows,
    snapshot,
  };
}

module.exports = Object.assign(createProprietary(), { createProprietary });
