'use strict';
/**
 * 「⟳ 重启服务」回归（lib/service-control.js + 两个路由 + 前端接线）
 *
 * 只做静态/纯函数断言：
 *   1. 绝不真的 POST /api/system/restart —— 那会把本进程关掉；
 *   2. 绝不在测试里调用 spawnRestart —— 会真的拉起一个新的 node 进程。
 *
 * 历史教训（2026-11-08）：第一版是「生成 batch 脚本 + detached 拉起」，
 * 脚本仍连着旧控制台，用户关窗口那一下 Ctrl+C 就把接管脚本打断 ——
 * logs/service.log 里成片的 `^C 终止批处理操作吗(Y/N)?` 就是证据。
 * 所以下面有一条硬断言：**service-control 里不许再出现 cmd.exe / .bat**。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const serviceControl = require('../lib/service-control');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* 1. info()：必须认得出自己这个进程 */
{
  const info = serviceControl.info();
  assert.equal(info.ok, true, 'info() 必须返回 ok:true');
  assert.equal(info.pid, process.pid, 'pid 必须是当前进程');
  assert.ok(Number.isInteger(info.port) && info.port > 0, 'port 必须是有效端口号');
  assert.ok(typeof info.uptimeSec === 'number' && info.uptimeSec >= 0, 'uptimeSec 必须有值');
  assert.ok(info.startedAt && !Number.isNaN(Date.parse(info.startedAt)), 'startedAt 必须是可解析的时间');
  assert.equal(info.takeover.mode, 'node', '接管方式必须是直接起 node（不是 batch）');
  assert.equal(info.takeover.logPath, path.join(ROOT, 'logs', 'service.log'), '接管日志必须落在 logs/service.log');
  assert.equal(info.takeover.execPath, process.execPath, '必须用当前 node 的绝对路径起接管进程');
  console.log('ok 1 - info()：pid / port / 接管方式 / 日志路径都对');
}

/* 2. service-control：直接起 node，绝不能再退回 cmd/batch */
{
  const src = read('lib/service-control.js');
  assert.equal(src.includes('cmd.exe'), false, '绝不能再用 cmd.exe 起接管进程（会被控制台 Ctrl+C 带走）');
  assert.equal(src.includes('restart-service.bat'), false, '不能再生成 batch 脚本');
  assert.ok(src.includes('process.execPath'), '必须用 process.execPath，不能写死 node');
  assert.ok(src.includes('server.js'), '必须起 server.js');
  assert.ok(src.includes('AH_RESTART_TAKEOVER'), '必须给接管进程打 AH_RESTART_TAKEOVER 标记');
  assert.ok(src.includes('AH_PORT'), '必须把当前端口传给接管进程，否则 AH_PORT 实例会被拉回 5178');
  assert.ok(src.includes('detached: true'), '接管进程必须 detached，否则旧进程退出会带走它');
  // windowsHide 与 DETACHED_PROCESS 在 Windows 上互斥，同时给会退化成有隐藏控制台
  // 只认键名（注释里会提到这个词，不能直接 includes 整个词）
  assert.equal(src.includes('windowsHide:'), false, '不能同时给 windowsHide（与 detached 互斥，会退化成有控制台）');

  const info = serviceControl.info();
  assert.equal(typeof serviceControl.spawnRestart, 'function', '必须导出 spawnRestart');
  assert.equal(typeof serviceControl.isAlive, 'function', '必须导出 isAlive（shutdown 前要探活）');
  assert.equal(serviceControl.isAlive(process.pid), true, 'isAlive 必须认得活着的进程');
  assert.equal(serviceControl.isAlive(0), false, 'isAlive 对非法 pid 必须返回 false');
  assert.ok(info.takeover.logWritable !== undefined, 'takeover.logWritable 用来判断日志能不能写');
  console.log('ok 2 - service-control：直接 spawn node + AH_RESTART_TAKEOVER，无 cmd/batch');
}

/* 3. server.js：路由 + confirm 闸门 + 先 spawn 后 shutdown + 防重入 + 接管重试 + 硬兜底 */
{
  const src = read('server.js');
  assert.ok(src.includes("'/api/system/info'"), 'server.js 必须挂 /api/system/info');
  assert.ok(src.includes("'/api/system/restart'"), 'server.js 必须挂 /api/system/restart');
  assert.ok(src.includes('CONFIRM_REQUIRED'), '缺少 confirm:true 时必须回 CONFIRM_REQUIRED');
  assert.ok(src.includes('runningJobs'), 'info 路由要合并 runningJobs');
  assert.ok(src.includes('runningItems'), 'info 路由要合并 runningItems');

  // 顺序断言：确认校验必须排在 spawn 之前，否则「没确认也起了接管进程」
  const confirmAt = src.indexOf('CONFIRM_REQUIRED');
  const spawnCallAt = src.indexOf('serviceControl.spawnRestart');
  assert.ok(confirmAt > 0, '重启路由必须校验 confirm');
  assert.ok(spawnCallAt > confirmAt, 'CONFIRM_REQUIRED 必须在 spawnRestart 之前');
  // spawn 必须在 shutdown 之前：反了就是「服务停了没人接管」
  const shutdownAt = src.indexOf('shutdown().catch(', spawnCallAt);
  assert.ok(shutdownAt > spawnCallAt, '必须先 spawn 接管进程、再调 shutdown');
  assert.ok(src.includes("code: 'RESTART_IN_PROGRESS'"), '服务端必须有防重入闸门 RESTART_IN_PROGRESS');

  // 接管模式：端口没释放时重试 listen，而不是像手动启动那样直接退出
  assert.ok(src.includes('AH_RESTART_TAKEOVER'), 'server.js 必须识别 AH_RESTART_TAKEOVER');
  assert.ok(/RESTART_TAKEOVER && error\.code === 'EADDRINUSE'/.test(src), 'EADDRINUSE 在接管模式下必须重试');
  assert.ok(/setTimeout\(startServer, \d+\)/.test(src), '重试必须回到 startServer');
  assert.ok(src.includes('TAKEOVER_RETRY_LIMIT'), '重试次数必须有上限，不能无限刷');
  // 探活拦网：接管进程刚起就死时必须放弃 shutdown，而不是把唯一活着的服务关掉
  assert.ok(src.includes('serviceControl.isAlive('), 'shutdown 前必须探活接管进程');
  // 接管窗口内必须忽略 SIGINT：用户关旧窗口那一下不能把新进程一起带走
  assert.ok(src.includes('SIGBREAK') && src.includes('接管窗口内忽略'), '接管窗口内必须忽略 SIGINT/SIGBREAK');

  // 关浏览器卡住时既不退出也不释放端口，必须靠硬兜底把进程弄死。
  // 只切 shutdown 函数体来断言：全文 includes 会被别处无关的 12000 蒙混过关
  const shutdownFrom = src.indexOf('async function shutdown()');
  assert.ok(shutdownFrom > 0, 'server.js 必须保留 shutdown()');
  const shutdownBody = src.slice(shutdownFrom);
  assert.ok(shutdownBody.includes('12000') && shutdownBody.includes('[exit] 关闭超时'), 'shutdown 必须带 12 秒硬兜底');
  assert.ok(shutdownBody.includes('process.exit(1)'), '兜底里必须强制退出');
  assert.ok(/await browser\.closeAll\(\)[\s\S]{0,80}\} catch/.test(shutdownBody), 'browser.closeAll() 必须包在 try/catch 里');
  console.log('ok 3 - server.js：路由/闸门/顺序/接管重试/SIGINT 防护/硬兜底齐全');
}

/* 延迟退出仍可读取接管进程，避免 try 块作用域导致重启回调抛错。 */
{
  const vm = require('node:vm');
  const src = read('server.js');
  const start = src.indexOf("app.post('/api/system/restart'");
  const end = src.indexOf('/* ---------------- 账号', start);
  let route, delayed, shutdowns = 0;
  vm.runInNewContext(src.slice(start, end), {
    app: { post: (_path, handler) => { route = handler; } },
    wrap: (handler) => handler,
    restarting: false,
    serviceControl: { spawnRestart: () => ({ pid: 123 }), isAlive: (pid) => pid === 123 },
    PORT: 5178,
    process: { pid: 1 },
    console: { log() {}, error() {} },
    setTimeout: (callback) => { delayed = callback; },
    shutdown: () => { shutdowns++; return Promise.resolve(); },
  });
  route({ body: { confirm: true } }, { json() {} });
  delayed();
  assert.equal(shutdowns, 1, '延迟回调应核对接管进程并完成退出');
  console.log('ok - 重启延迟回调可读取接管进程');
}

/* 4. 前端接线：按钮、状态行、遮罩、轮询接口 */
{
  const html = read('public/index.html');
  assert.ok(html.includes('id="btnRestartService"'), 'index.html 缺少重启按钮');
  assert.ok(html.includes('id="serviceLine"'), 'index.html 缺少服务状态行');

  const app = read('public/app.js');
  assert.ok(app.includes('bindRestartService'), 'app.js 缺少 bindRestartService');
  assert.ok(app.includes('/api/system/restart'), 'app.js 必须调用重启接口');
  assert.ok(app.includes('/api/system/info'), 'app.js 必须轮询 info 接口确认新 PID');
  assert.ok(app.includes('confirm: true'), 'app.js 必须带 confirm:true');

  const css = read('public/styles.css');
  assert.ok(css.includes('.restart-overlay'), 'styles.css 缺少 .restart-overlay');
  assert.ok(css.includes('.restart-spinner'), 'styles.css 缺少 .restart-spinner');
  assert.ok(css.includes('.service-line'), 'styles.css 缺少 .service-line');
  assert.ok(css.includes('.btn-block'), 'styles.css 缺少 .btn-block');
  console.log('ok 4 - 前端：按钮 / 状态行 / 遮罩样式 / 接口调用齐全');
}

console.log('\ntest-service-restart: 全部通过');
