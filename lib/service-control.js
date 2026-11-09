'use strict';
/**
 * 服务自身的状态与「重启服务」。
 *
 * 演进过程（别再退回旧实现）：
 * 1) 最初想复用项目里的 重启.bat：它 netstat 找 PID 再 taskkill /T /F。由 node 拉起时
 *    脚本自己在同一进程树里，/T 会把脚本一起带走 —— 旧进程死了，新进程没人起。
 * 2) 改成生成一个 batch 脚本、detached 拉起：能等到端口，但它仍然连着旧控制台。
 *    2026-11-08 实测 logs/service.log 里出现成片的 `^C 终止批处理操作吗(Y/N)?` ——
 *    用户关那个控制台窗口（或按 Ctrl+C）时，接管脚本被一起打断，服务再也没起来。
 *    batch 天生吃控制台信号，这条路不成立。
 * 3) 现在：直接 spawn 一个新的 node（detached + 独立 stdio），由新进程自己在
 *    `AH_RESTART_TAKEOVER=1` 模式下**指数退避重试 listen**，并在接管窗口内忽略 SIGINT。
 *    没有 cmd、没有 batch、没有控制台依赖 —— 也就不存在被 Ctrl+C 带走的问题。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.AH_PORT || 5178);
// 接管进程没有可见窗口，它的 stdout/stderr 全落这个文件；服务起不来时先看它
const RESTART_LOG = path.join(ROOT, 'logs', 'service.log');
// 进程启动时刻按 uptime 倒推，比在模块加载时取 now 更接近真实启动时间
const STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

/** 服务自身的身份证：前端靠 pid 变化判断「新代码真的生效了」 */
function info() {
  let logWritable = true;
  try {
    fs.mkdirSync(path.dirname(RESTART_LOG), { recursive: true });
    fs.accessSync(path.dirname(RESTART_LOG), fs.constants.W_OK);
  } catch (e) {
    logWritable = false;
  }
  return {
    ok: true,
    pid: process.pid,
    port: PORT,
    uptimeSec: Math.round(process.uptime()),
    startedAt: STARTED_AT,
    node: process.version,
    cwd: process.cwd(),
    // 前端只用 pid/uptimeSec/runningJobs，这里给排障用的现场信息
    takeover: {
      mode: 'node',
      logPath: RESTART_LOG,
      logWritable,
      execPath: process.execPath,
    },
  };
}

/**
 * 拉起接管进程（不等结果，调用方随后自己 shutdown）。
 * spawn 失败一律 throw 带 code 的 Error —— 路由必须能回 500，
 * 否则「回 200 但没起来」等于把服务骗死。
 *
 * delayMs 只用于日志：真正的等待是接管进程自己重试 listen。
 */
function spawnRestart({ delayMs = 0 } = {}) {
  let child;
  let logFd = null;
  try {
    fs.mkdirSync(path.dirname(RESTART_LOG), { recursive: true });
    logFd = fs.openSync(RESTART_LOG, 'a');
    // 时间戳锚点：以后看 service.log 能分清「这是第几次重启」
    fs.writeSync(logFd, '\r\n[restart] ' + new Date().toISOString() + ' 由 PID ' + process.pid + ' 触发接管\r\n');
    child = spawn(process.execPath, ['server.js'], {
      detached: true,
      // 刻意不设 windowsHide：Windows 上 CREATE_NO_WINDOW 与 DETACHED_PROCESS 互斥，
      // 两者同时给可能退化成「有隐藏控制台」的进程 —— 那样用户在主窗口按 Ctrl+C
      // 仍可能被传递过来（旧 batch 方案就是这么死的）。只留 detached：
      // 新进程不继承、也不创建控制台，没有窗口可误关，也收不到控制台信号。
      stdio: ['ignore', logFd, logFd],
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        // 端口钉住当前值：用户可能是 AH_PORT=5179 起的实例，不写就会被拉回 5178
        AH_PORT: String(PORT),
        AH_RESTART_TAKEOVER: '1',
      }),
    });
    child.unref();
  } catch (e) {
    const err = new Error('接管进程启动失败：' + e.message);
    err.code = 'RESTART_SPAWN_FAILED';
    throw err;
  } finally {
    // 句柄已经交给子进程，父进程这份要立刻关掉，否则每次重启都漏一个 fd
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch (_) {}
    }
  }
  // spawn 的 ENOENT 之类是异步抛的，同步 catch 抓不到：至少要留一行日志
  child.on('error', (e) => console.error('[service-control] 接管进程异常：', e && e.message));

  return { ok: true, pid: child.pid || null, delayMs, logPath: RESTART_LOG };
}

/** 接管进程是否还活着（Windows 上 signal 0 就是探活，不会真的发信号） */
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM 说明进程存在但没权限（本机不会出现，保险起见按活着算）
    return e && e.code === 'EPERM';
  }
}

module.exports = { info, spawnRestart, isAlive, RESTART_LOG, PORT, ROOT };
