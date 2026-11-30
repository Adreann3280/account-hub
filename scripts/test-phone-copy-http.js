'use strict';
/**
 * 手机发布「从电脑操作台复制内容」的真实 HTTP 回归。
 *
 * 只验证服务端接线：一次性 data 目录 + 随机端口起真实 server，
 * 用 multipart 上传一段合成的 mp4，确认
 *   1. /api/phone/copy 已挂载并走 multer 解析（不是 404、不是 500）；
 *   2. 没有可用 USB 手机时按接口约定拒绝，而不是静默成功；
 *   3. 上传的临时素材在请求结束后被清掉，不留在 uploads 里。
 *
 * 不连接、不操作任何真实手机；预览、绑定、发布链路都不执行。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

async function freePort() {
  return new Promise((resolve) => {
    const listener = net.createServer().listen(0, '127.0.0.1', () => {
      const port = listener.address().port;
      listener.close(() => resolve(port));
    });
  });
}

async function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  let timer;
  child.kill();
  try {
    await Promise.race([exited, new Promise((resolve, reject) => { timer = setTimeout(() => reject(Error('隔离服务未退出')), 8000); })]);
  } finally { clearTimeout(timer); }
}

/* 只做文件头校验：mp4 只需要第 4-8 字节是 ftyp。 */
function mp4Bytes() {
  const buffer = Buffer.alloc(64);
  buffer.write('ftyp', 4, 'ascii');
  buffer.write('isom', 8, 'ascii');
  return buffer;
}

(async () => {
  const root = path.resolve(__dirname, '..');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-phone-copy-http-'));
  const uploadDir = path.join(temporary, 'uploads');
  const logFile = path.join(temporary, 'server.log');
  const logFd = fs.openSync(logFile, 'a');
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, windowsHide: true,
    env: { ...process.env, AH_DATA_DIR: temporary, AH_NO_SEED: '1', AH_PORT: String(port) },
    // 用文件承接输出而不是管道：Windows 沙箱会拦截管道，日志落盘后照样能读失败原因。
    stdio: ['ignore', logFd, logFd],
  });
  let spawnError;
  child.on('error', (error) => { spawnError = error; });
  const logs = () => {
    try { return fs.readFileSync(logFile, 'utf8'); } catch (_) { return ''; }
  };
  const base = 'http://127.0.0.1:' + port;
  const request = async (route, options = {}) => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(20000), ...options });
    const type = response.headers.get('content-type') || '';
    return { response, body: type.includes('json') ? await response.json() : await response.text() };
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 120; attempt++) {
      if (spawnError || child.exitCode !== null) throw spawnError || Error(logs());
      try { if ((await request('/api/meta')).response.ok) { ready = true; break; } } catch (_) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, '隔离服务未能启动：' + logs());

    const status = await request('/api/phone/status');
    assert.equal(status.response.status, 200, JSON.stringify(status.body));
    assert.ok(Array.isArray(status.body.devices), '手机状态必须返回设备列表');
    assert.ok(status.body.tools && status.body.tools.adb, '手机状态必须返回工具信息');

    const form = new FormData();
    form.append('serial', 'AH-TEST-NO-DEVICE');
    form.append('platform', 'douyin');
    form.append('contentType', 'video');
    form.append('title', '操作台复制回归');
    form.append('desc', '这段文案只用于服务端接线回归。');
    form.append('topics', JSON.stringify(['回归']));
    form.append('overrides', '{}');
    form.append('video', new Blob([mp4Bytes()], { type: 'video/mp4' }), 'fixture.mp4');
    const copied = await request('/api/phone/copy', { method: 'POST', body: form });
    assert.equal(copied.response.status, 409, '无可用手机时必须拒绝，实际：' + JSON.stringify(copied.body));
    assert.equal(copied.body.ok, false);
    assert.equal(copied.body.code, 'PHONE_DISCONNECTED', '复制接口必须走手机连接校验');

    const leftovers = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).filter((name) => /\.mp4$/i.test(name)) : [];
    assert.deepEqual(leftovers, [], '复制用的临时上传文件必须在请求结束后清理');
    console.log('test-phone-copy-http: 路由接线、连接校验与上传清理通过（未接触真实手机）');
  } finally {
    await stop(child);
    try { fs.closeSync(logFd); } catch (_) {}
    try { fs.rmSync(temporary, { recursive: true, force: true }); } catch (_) {}
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
