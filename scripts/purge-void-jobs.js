'use strict';
/**
 * 一键删除「作废的上传任务」（已结束、且一条 success 都没有的任务）及其独占素材。
 *
 * 用法：
 *   node scripts/purge-void-jobs.js --dry-run            # 默认，只看不动
 *   node scripts/purge-void-jobs.js --apply --scope=void # 真删
 *   node scripts/purge-void-jobs.js --scope=finished     # 所有已结束任务
 *
 * 为什么先探端口：服务在跑的时候，内存里那份 db 才是准的，直接改磁盘会被它下次落盘覆盖。
 * 所以 5178 有服务 → 走 HTTP 接口 POST /api/jobs/purge，让服务自己删；
 * 没服务 → 直接 require lib/store 在本地执行（此时磁盘就是唯一真相）。
 */
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const { planPurge, applyPurge, humanSize, SCOPES } = require('../lib/job-purge');

function parseArgs(argv) {
  const opts = { apply: false, scope: 'void', port: Number(process.env.AH_PORT || 5178), help: false };
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg.startsWith('--scope=')) opts.scope = arg.slice('--scope='.length).trim();
    else if (arg.startsWith('--port=')) opts.port = Number(arg.slice('--port='.length));
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw Error('无法识别的参数：' + arg);
  }
  if (!SCOPES.includes(opts.scope)) throw Error('--scope 只支持 void / finished');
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

/**
 * 端口探活会误判（恰好赶上 accept 队列/防火墙），误判成「没服务」就等于拿磁盘去覆盖内存态。
 * 所以 TCP 不通时再补一次 GET /api/meta 确认，两次都不通才算真的没服务。
 */
async function serverAlive(port) {
  if (await portOpen(port)) return true;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch('http://127.0.0.1:' + port + '/api/meta', { signal: controller.signal });
    clearTimeout(timer);
    const data = await res.json().catch(() => null);
    return !!(data && data.ok);
  } catch (e) {
    return false;
  }
}

// 本地时间，带 +08:00 口径，避免和任务里 ISO 字符串的时间对不上
const fmtTime = (value) => {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  const offset = -d.getTimezoneOffset();
  const zone = (offset >= 0 ? '+' : '-') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + ' ' + zone;
};

function printHeader(opts, mode) {
  console.log('');
  console.log('=== 一键删除作废上传任务 ===');
  console.log('  模式   ' + (opts.apply ? 'apply（会真删任务记录和素材文件）' : 'dry-run（只统计，不改任何文件）'));
  console.log('  范围   ' + (opts.scope === 'void' ? 'void（已结束且没有任何成功条目）' : 'finished（所有已结束任务）'));
  console.log('  数据   ' + mode);
  console.log('');
}

function printPlan(plan) {
  if (!plan.jobs.length) {
    console.log('  没有符合范围的作废任务。');
    return;
  }
  const itemCounts = plan.jobs.reduce((sum, job) => {
    for (const [key, value] of Object.entries(job.counts)) sum[key] = (sum[key] || 0) + value;
    return sum;
  }, {});
  console.log('  识别到 ' + plan.jobs.length + ' 个作废任务');
  console.log('    条目合计 ' + (itemCounts.total || 0) + '：' +
    'success ' + (itemCounts.success || 0) +
    ' / need_confirm ' + (itemCounts.need_confirm || 0) +
    ' / failed ' + (itemCounts.failed || 0) +
    ' / skipped ' + (itemCounts.skipped || 0));
  console.log('  可回收文件 ' + plan.files.length + ' 个，合计 ' + plan.freedHuman +
    '（' + plan.bytes + ' 字节），任务截图目录 ' + plan.dirs.length + ' 个');
  const oldest = plan.jobs.map((job) => job.createdAt).filter(Boolean).sort()[0];
  const newest = plan.jobs.map((job) => job.createdAt).filter(Boolean).sort().pop();
  if (oldest) console.log('  时间跨度 ' + fmtTime(oldest) + ' → ' + fmtTime(newest));
  if (plan.errors.length) {
    console.log('  跳过 ' + plan.errors.length + ' 项（越界/命名不符，不会删）：');
    for (const err of plan.errors.slice(0, 5)) console.log('    - ' + err.path + '：' + err.error);
  }
  const sample = plan.jobs.slice(0, 10);
  console.log('  前 ' + sample.length + ' 条：');
  for (const job of sample) {
    console.log('    · ' + (job.title || '(无标题)') + '  [' + job.status + ']  条目 ' +
      job.counts.total + '（成功 ' + job.counts.success + '）  ' + fmtTime(job.createdAt));
  }
}

function printResult(result) {
  console.log('');
  console.log('  已删除任务 ' + result.removedJobs + ' 条 / 文件 ' + result.removedFiles +
    ' 个 / 空目录 ' + result.removedDirs + ' 个 / 释放 ' + humanSize(result.freedBytes));
  if (result.errors.length) {
    console.log('  有 ' + result.errors.length + ' 项没能删掉：');
    for (const err of result.errors.slice(0, 10)) console.log('    - ' + (err.path || '') + '：' + err.error);
  }
}

function dbFileStat() {
  const store = require('../lib/store');
  try {
    const stat = fs.statSync(store.DB_FILE);
    return path.basename(store.DB_FILE) + '  mtime ' + fmtTime(stat.mtime) + '  ' + stat.size + ' 字节';
  } catch (e) {
    return path.basename(store.DB_FILE) + ' 读取失败：' + e.message;
  }
}

/** 服务不在跑：本地 require store 直接执行（此时磁盘就是唯一真相） */
function runLocal(opts, modeNote) {
  printHeader(opts, modeNote);
  const store = require('../lib/store');
  const uploadDir = path.join(store.DATA_DIR, 'uploads');
  console.log('  上传目录 ' + uploadDir);
  console.log('  数据库   ' + dbFileStat());
  console.log('');
  const plan = planPurge(store.load(), { scope: opts.scope, uploadDir });
  printPlan(plan);
  if (!opts.apply) {
    console.log('');
    console.log('  dry-run 结束：没有修改任何文件。确认无误后加 --apply 执行。');
    console.log('');
    return 0;
  }
  if (!plan.jobs.length) { console.log(''); return 0; }
  const result = applyPurge(store, plan);
  // 批量删任务用的是 debounce 落盘，进程退出前必须显式 flush，否则这次删除只存在内存里
  store.flush();
  printResult(result);
  console.log('  数据库   ' + dbFileStat());
  console.log('');
  return result.errors.length ? 1 : 0;
}

/** 服务在跑：交给服务端处理，避免内存态把磁盘改动覆盖掉 */
async function runHttp(opts) {
  const url = 'http://127.0.0.1:' + opts.port + '/api/jobs/purge';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: opts.scope, dryRun: !opts.apply }),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* 旧版本服务会回 HTML 404 */ }
  if (!data || !data.ok) {
    const notImplemented = res.status === 404 || /接口不存在|Cannot POST/i.test(text);
    if (notImplemented) {
      const error = new Error('运行中的服务还没有 /api/jobs/purge（是改动前启动的旧进程）');
      error.notImplemented = true;
      throw error;
    }
    throw Error('服务返回 ' + res.status + '：' + (data && data.error ? data.error : text.slice(0, 200)));
  }
  printHeader(opts, '检测到 127.0.0.1:' + opts.port + ' 有服务在跑 → 走 HTTP 接口（避免内存态覆盖磁盘）');
  console.log('  识别到 ' + data.jobs + ' 个作废任务，可回收文件 ' + data.files + ' 个，合计 ' + data.freedHuman +
    '（' + data.bytes + ' 字节），任务截图目录 ' + (data.plannedDirs || data.dirs || 0) + ' 个');
  if (data.sample && data.sample.length) {
    console.log('  前 ' + data.sample.length + ' 条：');
    for (const title of data.sample) console.log('    · ' + (title || '(无标题)'));
  }
  if (data.errors && data.errors.length) {
    console.log('  跳过 ' + data.errors.length + ' 项：');
    for (const err of data.errors.slice(0, 5)) console.log('    - ' + (err.path || '') + '：' + err.error);
  }
  console.log('');
  if (!opts.apply) {
    console.log('  dry-run 结束：没有修改任何文件。确认无误后加 --apply 执行。');
    console.log('');
    return 0;
  }
  console.log('  已删除任务 ' + data.jobs + ' 条 / 文件 ' + data.files + ' 个 / 空目录 ' + (data.dirs || 0) +
    ' 个 / 释放 ' + data.freedHuman);
  console.log('');
  return data.errors && data.errors.length ? 1 : 0;
}

(async () => {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error('参数错误：' + e.message);
    console.error('用法：node scripts/purge-void-jobs.js [--dry-run|--apply] [--scope=void|finished]');
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    console.log('用法：node scripts/purge-void-jobs.js [--dry-run|--apply] [--scope=void|finished] [--port=5178]');
    return;
  }

  const alive = await serverAlive(opts.port);
  if (alive) {
    try {
      process.exitCode = await runHttp(opts);
      return;
    } catch (e) {
      if (!e.notImplemented) {
        console.error('服务端清理失败：' + e.message);
        process.exitCode = 1;
        return;
      }
      if (opts.apply) {
        // 服务在跑时改磁盘必被内存态覆盖，--apply 绝不降级
        console.error('检测到 127.0.0.1:' + opts.port + ' 有服务在跑，但' + e.message + '。');
        console.error('请先点「重启.bat」让新代码生效，再执行 --apply。');
        process.exitCode = 1;
        return;
      }
      // dry-run 只读，可以安全地用本地磁盘数据出报告
      process.exitCode = runLocal(opts, '127.0.0.1:' + opts.port + ' 有服务在跑（旧进程，暂无 /api/jobs/purge）→ 本次只读本地 db.json 出 dry-run 报告');
      return;
    }
  }
  process.exitCode = runLocal(opts, '没检测到 127.0.0.1:' + opts.port + ' 上的服务 → 直接读本地 db.json 执行');
})().catch((e) => {
  console.error('清理失败：' + (e && e.message));
  process.exitCode = 1;
});
