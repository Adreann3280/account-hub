'use strict';
/**
 * 用「真实 Edge profile + 调试端口」在同一个进程里完成取 token
 *
 * 背景（2026-11-06 实测）：
 *   - Edge 156 的 cookie 是 App-Bound(v20) 加密，离线解密不可行；
 *   - 换非默认 user-data-dir 启动（profile 副本）会被 Edge 拒绝解密，cookie 直接被丢弃；
 *   - 所以只能真实 profile 启动。而 Chromium 136+ 对默认 user-data-dir 会忽略调试端口 —— 本脚本
 *     就是验证这一条是否生效：显式传 --user-data-dir=<默认路径>，看 9333 是否真能起。
 *
 * 一次调用内完成 spawn → 连 CDP → 读 cookie → 杀进程，规避工具沙箱回收游离进程的问题。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const USER_DATA = 'C:/Users/79869/AppData/Local/Microsoft/Edge/User Data';
const PORT = 9333;
const CRED = path.join(__dirname, '..', 'data', 'xccqc.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ping() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/json/version', timeout: 1500 }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

(async () => {
  const child = spawn(
    EDGE,
    [
      `--user-data-dir=${USER_DATA}`,
      '--profile-directory=Default',
      `--remote-debugging-port=${PORT}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://admin.xccqc.net/#/login',
    ],
    { stdio: 'ignore', windowsHide: true }
  );
  const pid = child.pid;
  console.log('启动 Edge pid =', pid, '端口', PORT);

  let up = null;
  for (let i = 0; i < 25; i++) {
    await sleep(1000);
    up = await ping();
    if (up) {
      console.log('调试端口已就绪（第', i + 1, '秒）');
      break;
    }
  }

  if (!up) {
    console.log('调试端口未开放 —— Edge 拒绝在默认 profile 上启用远程调试');
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch (_) {}
    process.exit(2);
  }

  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.no_proxy = '127.0.0.1,localhost';
  const { chromium } = require('playwright-core');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const ctx = browser.contexts()[0];
  await sleep(3000);

  const all = await ctx.cookies();
  const target = all.filter((c) => /xccqc\.net$/.test(c.domain));
  const admin = target.find((c) => c.name === 'Admin-Token');
  console.log('xccqc cookie:', target.map((c) => c.name).join(', ') || '(空)');
  console.log('Admin-Token:', admin ? admin.value.slice(0, 40) + '… (len ' + admin.value.length + ')' : '(未取到)');

  if (admin && admin.value) {
    let prev = {};
    try {
      prev = JSON.parse(fs.readFileSync(CRED, 'utf8'));
    } catch (_) {}
    fs.writeFileSync(
      CRED,
      JSON.stringify(Object.assign(prev, { token: admin.value, tokenAt: new Date().toISOString(), tokenSource: 'edge-live-profile' }), null, 2),
      { mode: 0o600 }
    );
    console.log('已写入 data/xccqc.json');
  }

  await browser.close().catch(() => {});
  try {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch (_) {}
})().catch((e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
