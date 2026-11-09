'use strict';
/**
 * 一次性数据清理：小红书恢复为全链路自动发布后，抹掉历史条目上的「人工发布」残留标记。
 *
 * 用法：
 *   node scripts/migrate-xhs-auto-resume.js           # 默认只统计，零写入
 *   node scripts/migrate-xhs-auto-resume.js --apply   # 真写盘
 *
 * 只删两个展示字段：item.manualPublishing / item.publishingNotice。
 * 绝不动 autoConfirm.status / shareLink.status —— 历史值 'manual' 是终态，
 * 重置成 pending 会让后台回查去打开一批老笔记的作品管理页，属于批量风控风险。
 * 删掉这两个字段后，tick 的「非 pending 直接跳过」守卫会让这些条目继续安静地停在终态。
 *
 * 服务在跑的时候，内存里那份 db 才是准的，直接改磁盘会被它下次落盘覆盖，
 * 所以检测到 5178 在监听时拒绝 --apply（--dry-run 仍然可跑）。请先停服务再执行。
 */
const net = require('node:net');
const { getPlatform } = require('../lib/platforms');
const store = require('../lib/store');

const TARGET = 'xiaohongshu';
const FIELDS = ['manualPublishing', 'publishingNotice'];

function parseArgs(argv) {
  const opts = { apply: false, help: false };
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw Error('无法识别的参数：' + arg);
  }
  return opts;
}

function portOpen(port, host = '127.0.0.1', timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (open) => { socket.removeAllListeners(); socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** 账号平台优先，其次条目里存的平台；任一侧解析成小红书就算命中（与旧 reconcile 口径一致） */
function isXhs(acc, item) {
  return [acc && acc.platform, item && item.platform]
    .map(getPlatform)
    .some((platform) => platform && platform.id === TARGET);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/migrate-xhs-auto-resume.js [--apply]');
    return;
  }
  if (opts.apply && await portOpen(Number(process.env.AH_PORT || 5178))) {
    console.error('检测到 5178 端口正在监听：服务运行中直接改磁盘会被内存态覆盖，请先停服务再加 --apply');
    process.exitCode = 1;
    return;
  }

  const stats = { jobs: 0, items: 0, touched: 0, fields: {} };
  const db = store.load();
  for (const job of db.jobs || []) {
    stats.jobs++;
    for (const item of job.items || []) {
      stats.items++;
      const acc = store.getAccount(item.accountId);
      if (!isXhs(acc, item)) continue;
      const remove = FIELDS.filter((field) => item[field] !== undefined);
      if (!remove.length) continue;
      stats.touched++;
      for (const field of remove) {
        stats.fields[field] = (stats.fields[field] || 0) + 1;
        if (opts.apply) delete item[field];
      }
    }
  }

  const detail = FIELDS.map((field) => field + '=' + (stats.fields[field] || 0)).join(' ');
  console.log((opts.apply ? '[apply] ' : '[dry-run] ') + '扫描 ' + stats.jobs + ' 个任务 / ' + stats.items + ' 个条目，命中小红书条目 ' + stats.touched + ' 条（' + detail + '）');
  if (opts.apply && stats.touched) {
    store.flush();
    console.log('[apply] 已写盘：只删除了 ' + FIELDS.join(' / ') + '，autoConfirm.status 与 shareLink.status 保持原值');
  } else if (!opts.apply) {
    console.log('[dry-run] 未做任何写入；确认无误后加 --apply 执行');
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
