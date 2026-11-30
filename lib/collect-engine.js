'use strict';

/**
 * 采集引擎开关：原生适配器 / MediaCrawler。
 *
 * 用户要求「二选一」，所以这里是全局单开关，而不是按账号各存一份：
 * 内容与流量页刷新、平台搜索、批次台链接校验都读同一个值，行为可预期。
 * 文件放在 data/ 下，重启后仍然生效；坏文件按默认值处理，不让控制台起不来。
 */

const fs = require('fs');
const path = require('path');
const store = require('./store');

const ENGINES = ['native', 'mediacrawler'];
const ENGINE_LABELS = {
  native: '原生采集（账号浏览器）',
  mediacrawler: 'MediaCrawler',
};
const FILE_NAME = 'collect-engine.json';

function createCollectEngine(options = {}) {
  const dataDir = options.dataDir || store.DATA_DIR;
  const file = path.join(dataDir, options.fileName || FILE_NAME);
  let cache = null;

  function defaults() {
    return {
      version: 1,
      engine: 'native',
      updatedAt: null,
      updatedBy: 'default',
    };
  }

  function normalize(raw) {
    const base = defaults();
    if (!raw || typeof raw !== 'object') return base;
    if (ENGINES.includes(raw.engine)) base.engine = raw.engine;
    base.updatedAt = raw.updatedAt || null;
    base.updatedBy = raw.updatedBy || null;
    return base;
  }

  function read() {
    if (cache) return cache;
    try {
      const text = fs.readFileSync(file, 'utf8');
      cache = normalize(JSON.parse(text));
    } catch (e) {
      cache = defaults();
    }
    return cache;
  }

  function write(state, by) {
    const next = normalize(Object.assign({}, state, {
      updatedAt: new Date().toISOString(),
      updatedBy: by || 'api',
    }));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(file); } catch (_) {}
      fs.renameSync(tmp, file);
    }
    cache = next;
    return next;
  }

  function get() {
    return read().engine;
  }

  function set(engine, by) {
    const value = String(engine || '').trim();
    if (!ENGINES.includes(value)) {
      const err = new Error('未知的采集引擎：' + (value || '(空)'));
      err.status = 400;
      err.code = 'INVALID_COLLECT_ENGINE';
      throw err;
    }
    return write({ engine: value }, by);
  }

  function state() {
    const current = read();
    return Object.assign({}, current, {
      label: ENGINE_LABELS[current.engine] || current.engine,
      engines: ENGINES.map((id) => ({ id, label: ENGINE_LABELS[id] })),
      file,
    });
  }

  return { get, set, state, file, ENGINES, ENGINE_LABELS, defaults };
}

module.exports = {
  ENGINES,
  ENGINE_LABELS,
  FILE_NAME,
  createCollectEngine,
};
