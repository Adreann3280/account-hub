'use strict';
/**
 * 一次性数据清理：删除所有账号 fingerprint.deviceMemory 历史脏字段。
 *
 * 用法：
 *   node scripts/purge-device-memory.js           # 默认只统计，零写入
 *   node scripts/purge-device-memory.js --apply   # 真写盘（会先自留一份带时间戳的备份）
 *   node scripts/purge-device-memory.js --port=5178
 *
 * 为什么删：lib/fingerprint.js 与 lib/inject.js 已不再生成、不再注入该字段
 * （规范枚举是 {0.25,0.5,1,2,4,8}，而存量库里是 8/16/32，注入 16/32 属于
 * 确定性伪造特征），前端还留有兜底分支，只是库里的历史值没人清了。
 *
 * 为什么必须走脚本：HTTP API 没有删除 fingerprint 子字段的入口
 * （server.js 的账号更新白名单只有 group/note/proxy/homePage/egressIp），
 * 指纹只能整包重建，会连带刷新全部 updatedAt。
 *
 * 为什么先探端口：服务在跑的时候内存里那份 db 才是准的（store.load 是进程内
 * 单例缓存，且无 fs.watch、无文件锁），直接改磁盘会被它下次落盘覆盖。
 * 所以检测到 127.0.0.1:<port> 在监听时拒绝 --apply（--dry-run 仍然可跑）。
 *
 * 退出码：0 = 正常（含 0 命中）；1 = 参数错误 / 数据目录异常（AH_DATA_DIR 为空或库不存在）
 *         / 端口占用拒绝 --apply / 执行异常。
 */
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const store = require('../lib/store');

const FIELD = 'deviceMemory';

function parseArgs(argv) {
  const opts = { apply: false, port: Number(process.env.AH_PORT || 5178), help: false };
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg.startsWith('--port=')) opts.port = Number(arg.slice('--port='.length));
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw Error('无法识别的参数：' + arg);
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0 || opts.port > 65535) throw Error('--port 必须是 1-65535 的整数');
  return opts;
}

function portOpen(port, host = '127.0.0.1', timeoutMs = 500) {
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
    const res = await fetch('http://127.0.0.1:' + port + '/api/meta', { signal: AbortSignal.timeout(800) });
    const data = await res.json().catch(() => null);
    return !!(data && data.ok);
  } catch (e) {
    return false;
  }
}

/** 带时间戳的自留备份：store 的 .bak 只有一代，且会被本次写盘覆盖 */
function backupBeforeWrite() {
  if (!fs.existsSync(store.DB_FILE)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const target = store.DB_FILE + '.pre-device-memory-' + ts;
  fs.copyFileSync(store.DB_FILE, target);
  return target;
}

function dbFileStat() {
  try {
    const stat = fs.statSync(store.DB_FILE);
    return stat.size + ' 字节，mtime ' + stat.mtime.toISOString();
  } catch (e) {
    return '读取失败：' + e.message;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/purge-device-memory.js [--dry-run|--apply] [--port=5178]');
    console.log('  删除所有账号 fingerprint.' + FIELD + '（历史脏字段，已不再生成/注入）');
    console.log('  默认 dry-run 只统计不写盘；--apply 前会先存一份 db.json.pre-device-memory-<时间戳>');
    return;
  }
  // AH_DATA_DIR 显式给空串时 lib/store 会静默回退到真实 data/，这类事故不可逆，直接拒绝
  if (Object.hasOwn(process.env, 'AH_DATA_DIR') && String(process.env.AH_DATA_DIR).trim() === '') {
    console.error('AH_DATA_DIR 为空，store 会回退到真实 data/，拒绝执行');
    process.exitCode = 1;
    return;
  }

  const prefix = opts.apply ? '[apply] ' : '[dry-run] ';
  // 先自报实际数据目录：空跑/写盘都要能一眼看出操作的是哪个库
  console.log(prefix + '数据目录 ' + store.DATA_DIR);

  // 库不存在绝不能当「0 命中」放行：假阴性比报错危险
  if (!fs.existsSync(store.DB_FILE) && !fs.existsSync(store.DB_FILE + '.bak')) {
    console.error('未找到 ' + store.DB_FILE + '（也没有 .bak），数据目录可能写错了：' + store.DATA_DIR);
    process.exitCode = 1;
    return;
  }

  if (opts.apply && await serverAlive(opts.port)) {
    console.error('检测到 ' + opts.port + ' 端口正在监听：服务运行中直接改磁盘会被内存态覆盖，请先停服务再加 --apply');
    process.exitCode = 1;
    return;
  }

  const stats = { accounts: 0, hit: 0, values: {} };
  const db = store.load();
  for (const acc of db.accounts || []) {
    stats.accounts++;
    const fp = acc && acc.fingerprint;
    if (!fp || typeof fp !== 'object') continue;
    if (!Object.hasOwn(fp, FIELD)) continue;
    stats.hit++;
    const value = String(fp[FIELD]);
    stats.values[value] = (stats.values[value] || 0) + 1;
    // 就地删字段后 flush：不用 store.updateAccount()，那会整体替换指纹并刷新全部 updatedAt
    if (opts.apply) delete fp[FIELD];
  }

  const detail = Object.keys(stats.values)
    .sort((a, b) => (Number(a) - Number(b)) || a.localeCompare(b))
    .map((value) => value + '×' + stats.values[value])
    .join('  ');
  console.log(prefix + '扫描 ' + stats.accounts + ' 个账号，命中 ' + stats.hit + ' 个' +
    (detail ? '（' + detail + '）' : ''));

  // 0 命中时完全不写盘：不动 mtime、不覆盖 .bak
  if (opts.apply && stats.hit > 0) {
    const backup = backupBeforeWrite();
    if (!backup) console.warn('[apply] 未找到可备份的 ' + path.basename(store.DB_FILE) + '，本次写盘没有自留备份');
    // 备份日志放在 flush 之前：flush 抛错时用户也要知道备份已经生成了
    else console.log('[apply] 已自留备份 ' + path.basename(backup));
    store.flush();
    console.log('[apply] 已写盘：只删除了 fingerprint.' + FIELD + '，指纹其他字段与 updatedAt 保持原值');
    console.log('[apply] 当前 ' + path.basename(store.DB_FILE) + '：' + dbFileStat());
  } else if (opts.apply) {
    console.log('[apply] 0 命中，未写盘（不动 mtime，也不覆盖 .bak）');
  } else {
    // 唯一例外：库里 db.json 损坏时 store.load() 会自动从 .bak 恢复并写盘，此时 dry-run 也动过磁盘
    const recovered = store.persistenceStatus().recoveredFrom;
    if (recovered) console.warn('[dry-run] 注意：' + path.basename(store.DB_FILE) + ' 损坏，load 阶段已自动从 ' + recovered + ' 恢复并写过盘');
    console.log('[dry-run] 未做任何写入；确认无误后加 --apply 执行（执行前请先停服务）');
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
