#!/usr/bin/env node
'use strict';
/**
 * 把 AccountHub 里「已发布成功 + 已取到分享链接」的作品，追加到腾讯文档在线表格。
 *
 * 用法：
 *   node scripts/sync-tencent-docs.js            # 只同步「上次关闭控制台页面之前」的发布
 *   node scripts/sync-tencent-docs.js --all      # 兜底：把所有未同步的发布都补上（忽略关闭时刻）
 *   node scripts/sync-tencent-docs.js --dry-run  # 只看要写什么，不写云端
 *
 * 鉴权说明：腾讯文档的票据由 WorkBuddy 宿主注入到环境变量，本机常驻服务拿不到，
 * 所以这里通过插件的 tencentdocs.py 走同一条通道，不自己存 token。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sync = require('../lib/tencent-sync');

const argv = process.argv.slice(2);
const ALL = argv.includes('--all');
const DRY = argv.includes('--dry-run');
const COLS = 7;

const log = (...a) => console.log('[tencent-sync]', ...a);

/** 找到插件里的 tencentdocs.py（插件版本目录会变，按修改时间取最新） */
function findTdocPy() {
  const base = path.join(process.env.USERPROFILE || process.env.HOME || '', '.workbuddy', 'plugins', 'cache', 'workbuddy-builtin');
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (e.name === 'tencent-docs') {
        const f = path.join(p, 'tencentdocs.py');
        if (fs.existsSync(f)) hits.push(f);
      }
      walk(p, depth + 1);
    }
  };
  walk(base, 0);
  if (!hits.length) return null;
  hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return hits[0];
}

function makeCaller(tdocPy) {
  const py = process.env.AH_PYTHON || 'python';
  return function call(service, tool, argsObj) {
    const out = execFileSync(py, [tdocPy, 'tdoc_call', service, tool, JSON.stringify(argsObj)], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: process.env,
    });
    const start = out.indexOf('{');
    if (start < 0) throw new Error('无法解析返回：' + out.slice(0, 200));
    const rpc = JSON.parse(out.slice(start));
    if (rpc.error) throw new Error(rpc.error.message || JSON.stringify(rpc.error));
    const sc = rpc.result && rpc.result.structuredContent;
    if (sc) return sc;
    const txt = rpc.result && rpc.result.content && rpc.result.content[0] && rpc.result.content[0].text;
    if (txt) {
      try {
        return JSON.parse(txt);
      } catch (e) {
        return { text: txt };
      }
    }
    return {};
  };
}

/** 表格里实际已用到的最后一行（0-based）+1，用作写入起点 */
function usedRows(call, doc) {
  try {
    const r = call('sheet-mcp', 'get_cell_data', {
      file_id: doc.fileId,
      sheet_id: doc.sheetId,
      start_row: 0,
      end_row: 500,
      start_col: 0,
      end_col: COLS - 1,
      return_csv: false,
    });
    const rows = new Set();
    for (const c of r.cells || []) {
      const v = String(c.string_value || '');
      if (v.trim() !== '' || c.value_type === 'NUMBER') rows.add(c.row);
    }
    return rows.size ? Math.max(...rows) + 1 : 0;
  } catch (e) {
    return null;
  }
}

function writeRows(call, doc, startRow, rows) {
  const values = [];
  rows.forEach((r, i) => {
    const row = startRow + i;
    const cells = [r.when, r.account, r.platform, r.text, r.link, r.extId, sync.fmt(new Date())];
    cells.forEach((v, col) => values.push({ row, col, value_type: 'STRING', string_value: String(v || '') }));
  });
  const payload = { file_id: doc.fileId, sheet_id: doc.sheetId, values };
  try {
    call('sheet-mcp', 'set_range_value', payload);
  } catch (e) {
    // WAF 拦截长文本时，改走 base64
    const b64 = values.map((v) =>
      Object.assign({}, v, { string_value: undefined, value_base64: Buffer.from(v.string_value, 'utf8').toString('base64') })
    );
    b64.forEach((v) => delete v.string_value);
    call('sheet-mcp', 'set_range_value', { file_id: doc.fileId, sheet_id: doc.sheetId, values: b64 });
  }
}

function main() {
  const state = sync.readState();
  const doc = state.doc || sync.DOC;
  const all = sync.buildRows();
  const synced = new Set(state.syncedKeys || []);

  let todo = all.filter((r) => !synced.has(r.key));
  if (!ALL && state.closedAt) {
    const cut = Date.parse(state.closedAt);
    todo = todo.filter((r) => Date.parse(r.publishedAt) <= cut);
  } else if (!ALL && !state.closedAt) {
    log('尚未记录“关闭控制台页面”的时刻，本次不写入。加 --all 可绕过。');
    todo = [];
  }

  if (!todo.length) {
    log(`没有待同步记录（作品总计 ${all.length}，已同步 ${all.length - (all.length - synced.size)}）`);
    return;
  }

  log(`待同步 ${todo.length} 条 → ${doc.url}`);
  if (DRY) {
    todo.forEach((r) => console.log(`  ${r.when} | ${r.account} | ${r.platform} | ${String(r.text).slice(0, 40)} | ${r.link}`));
    return;
  }

  const tdocPy = findTdocPy();
  if (!tdocPy) throw new Error('没找到腾讯文档插件的 tencentdocs.py，请确认插件已安装');
  const call = makeCaller(tdocPy);

  const actual = usedRows(call, doc);
  const startRow = Math.max(Number(state.nextRow || 1) || 1, Number(actual == null ? 1 : actual) || 1);
  log(`写入起点：第 ${startRow + 1} 行`);

  const CHUNK = 20;
  let written = 0;
  for (let i = 0; i < todo.length; i += CHUNK) {
    const part = todo.slice(i, i + CHUNK);
    writeRows(call, doc, startRow + i, part);
    written += part.length;
    process.stdout.write(`\r[tencent-sync] 已写入 ${written}/${todo.length}`);
  }
  process.stdout.write('\n');

  const now = new Date().toISOString();
  state.syncedKeys = [...synced, ...todo.map((r) => r.key)];
  state.nextRow = startRow + todo.length;
  state.lastSyncAt = now;
  state.lastResult = { ok: true, count: todo.length, at: now };
  sync.saveState(state);
  log(`完成：${todo.length} 条已写入腾讯文档`);
}

try {
  main();
} catch (e) {
  const state = sync.readState();
  state.lastResult = { ok: false, error: e.message, at: new Date().toISOString() };
  try {
    sync.saveState(state);
  } catch (e2) {}
  console.error('[tencent-sync] 失败：', e.message);
  process.exit(1);
}
