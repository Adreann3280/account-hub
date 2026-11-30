'use strict';
/**
 * 平台同步关联关系（手工维护）
 *
 * 平台侧的「发布后同步到另一个账号」开关没有一个能稳定读出来的自动化出口：
 * 每次探测都要为一个账号开一次无头浏览器，几十个账号就是几十分钟，而且页面一改就失效。
 * 所以这里改成**账号管理界面手工维护**一张关联表：
 *   源账号 → 目标账号（可限定内容形态），分发时目标账号就不直接发送，等源账号同步。
 *
 * 配置落在 <data>/associations.json，读写都做归一化：坏 JSON / 脏行一律按空处理，
 * 读的时候绝不写盘（读盘失败不能掩盖用户文件）。写盘走 tmp → rename。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const defaultStore = require('./store');

const FILE_NAME = 'associations.json';
const CONTENT_TYPES = ['video', 'imageText', 'article'];

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function emptyFile() {
  return { relations: [], updatedAt: null };
}

function createAssociations({ store = defaultStore, dataDir = defaultStore.DATA_DIR, now = Date.now } = {}) {
  const FILE = path.join(dataDir, FILE_NAME);

  /** 单行归一化：缺源/缺目标/自关联/形态全非法 → null（调用方丢弃） */
  function normalizeRelation(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const sourceAccountId = text(src.sourceAccountId);
    const targetAccountId = text(src.targetAccountId);
    if (!sourceAccountId || !targetAccountId || sourceAccountId === targetAccountId) return null;
    const types = (Array.isArray(src.contentTypes) ? src.contentTypes : [])
      .map(text).filter((type, index, list) => CONTENT_TYPES.includes(type) && list.indexOf(type) === index);
    if (!types.length) return null;
    const id = text(src.id) || 'rel_' + sourceAccountId + '_' + targetAccountId;
    return {
      id,
      sourceAccountId,
      targetAccountId,
      contentTypes: types,
      enabled: src.enabled === true,
      note: text(src.note),
      createdAt: typeof src.createdAt === 'string' ? src.createdAt : null,
      updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : null,
    };
  }

  /**
   * 整文件归一化：坏行丢弃，同一对 (源,目标) 只保留最后一条。
   * 手改文件时漏写 id 也能用（按 源_目标 生成稳定 id），否则一行脏数据就会让关系静默消失。
   */
  function normalize(raw) {
    const out = emptyFile();
    const src = raw && typeof raw === 'object' ? raw : {};
    out.updatedAt = typeof src.updatedAt === 'string' ? src.updatedAt : null;
    const rows = Array.isArray(src.relations) ? src.relations : [];
    const byPair = new Map();
    for (const row of rows) {
      const relation = normalizeRelation(row);
      if (!relation) continue;
      byPair.delete(relation.sourceAccountId + '\0' + relation.targetAccountId);
      byPair.set(relation.sourceAccountId + '\0' + relation.targetAccountId, relation);
    }
    const seenIds = new Set();
    for (const relation of byPair.values()) {
      if (seenIds.has(relation.id)) continue;
      seenIds.add(relation.id);
      out.relations.push(relation);
    }
    return out;
  }

  /** 读配置：文件不存在/内容坏掉都返回空表，不抛、不写盘 */
  function read() {
    try {
      if (!fs.existsSync(FILE)) return emptyFile();
      const raw = fs.readFileSync(FILE, 'utf8');
      if (!raw.trim()) return emptyFile();
      return normalize(JSON.parse(raw));
    } catch (_) {
      return emptyFile();
    }
  }

  /** 原子写（tmp → rename）：半截文件比旧文件更糟 */
  function write(relations) {
    const next = { relations, updatedAt: new Date(now()).toISOString() };
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, FILE);
    return next;
  }

  function list() {
    return read().relations;
  }

  function snapshot() {
    return read();
  }

  function accountOf(id) {
    const account = store.getAccount(id);
    return account && !account.deleted ? account : null;
  }

  /** 新 id：随机 4 字节 + 与现有 id 去重（撞了要重摇，不能让 normalize 静默丢掉一行） */
  function newId(relations) {
    const used = new Set((relations || []).map((row) => row.id));
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = 'rel_' + crypto.randomBytes(4).toString('hex');
      if (!used.has(candidate)) return candidate;
    }
    throw new Error('生成关联 id 失败，请重试');
  }

  /**
   * 新增或更新一条关联。
   * - 带 id 且命中 → 只更新传进来的字段（前端「启用」勾选就是这么改的）
   * - 不带 id（或 id 没命中）但 (源,目标) 已存在 → 更新那一行，绝不新增重复行
   */
  function upsert({ id, sourceAccountId, targetAccountId, contentTypes, enabled, note } = {}) {
    const current = read();
    const wantedId = text(id);
    const existing = wantedId ? current.relations.find((row) => row.id === wantedId) : null;
    const source = text(sourceAccountId) || (existing ? existing.sourceAccountId : '');
    const target = text(targetAccountId) || (existing ? existing.targetAccountId : '');
    if (!source || !target) throw new Error('请选择源账号和目标账号');
    if (source === target) throw new Error('源账号和目标账号不能是同一个');
    if (!accountOf(source)) throw new Error('源账号不存在或已删除');
    if (!accountOf(target)) throw new Error('目标账号不存在或已删除');
    const types = (Array.isArray(contentTypes) ? contentTypes : [])
      .map(text).filter((type, index, list) => CONTENT_TYPES.includes(type) && list.indexOf(type) === index);
    const previous = existing || current.relations.find((row) => row.sourceAccountId === source && row.targetAccountId === target);
    const nextTypes = Array.isArray(contentTypes) ? types : (previous ? previous.contentTypes : []);
    if (!nextTypes.length) throw new Error('至少选择一种内容形态');
    const at = new Date(now()).toISOString();
    const relation = {
      id: previous ? previous.id : newId(current.relations),
      sourceAccountId: source,
      targetAccountId: target,
      contentTypes: nextTypes,
      enabled: typeof enabled === 'boolean' ? enabled : (previous ? previous.enabled : true),
      note: note === undefined ? (previous ? previous.note : '') : text(note),
      createdAt: previous && previous.createdAt ? previous.createdAt : at,
      updatedAt: at,
    };
    const others = current.relations.filter((row) => row !== previous && row.id !== relation.id);
    // 写盘前过一遍归一化：内存里「看起来存了」但读回来被丢掉的行（形态全非法、自关联等）
    // 会变成「面板显示启用、分发时根本不生效」，比直接报错更难查。
    const next = normalize({ relations: [...others, relation] }).relations;
    if (!next.some((row) => row.id === relation.id)) throw new Error('关联数据不合法，未保存');
    return write(next).relations;
  }

  /** 删除：返回是否真的删掉了一条（不存在返回 false，接口据此回 404） */
  function remove(id) {
    const wantedId = text(id);
    if (!wantedId) return false;
    const current = read();
    const next = current.relations.filter((row) => row.id !== wantedId);
    if (next.length === current.relations.length) return false;
    write(next);
    return true;
  }

  return { FILE, read, list, upsert, remove, snapshot };
}

module.exports = Object.assign(createAssociations(), { createAssociations, CONTENT_TYPES });
