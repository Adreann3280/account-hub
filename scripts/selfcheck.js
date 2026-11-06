'use strict';
/**
 * 自检脚本：验证「一个账号一个持久化环境 + 指纹注入是否真的生效」
 * 用法： node scripts/selfcheck.js
 */
const store = require('../lib/store');
const browser = require('../lib/browser');

(async () => {
  const accounts = store.listAccounts();
  if (!accounts.length) {
    console.log('没有账号，请先启动服务并生成示例账号');
    process.exit(1);
  }
  const a = accounts[0];
  const b = accounts[1];
  console.log('内核:', browser.EXEC && browser.EXEC.kind, browser.EXEC && browser.EXEC.path);
  console.log('被测账号:', a.nickname, '| 声明指纹:', a.fingerprint.screen.label, a.fingerprint.hardwareConcurrency + '核', a.fingerprint.gpu.renderer.slice(0, 46));

  const t0 = Date.now();
  await browser.open(a, { headless: true });
  console.log(`启动耗时 ${Date.now() - t0}ms`);
  const p1 = await browser.fingerprintProbe(a);

  await browser.open(b, { headless: true });
  const p2 = await browser.fingerprintProbe(b);

  console.log('\n账号 A 实测环境:');
  console.log(JSON.stringify(p1.data, null, 2));
  console.log('\n账号 B 实测环境:');
  console.log(JSON.stringify(p2.data, null, 2));

  const sameCanvas = p1.data && p2.data && p1.data.canvasHash === p2.data.canvasHash;
  const sameUa = p1.data && p2.data && p1.data.ua === p2.data.ua;
  console.log('\n隔离校验:');
  console.log('  Canvas 指纹不同  →', sameCanvas ? '否（异常：两账号指纹相同）' : '是');
  console.log('  WebGL 渲染器不同 →', p1.data.glRenderer === p2.data.glRenderer ? '否（本例恰好同型号）' : '是');
  console.log('  webdriver 隐藏   →', p1.data.webdriver === false ? '是' : '否');

  await browser.closeAll();
  store.flush();
  process.exit(0);
})();
