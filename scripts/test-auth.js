'use strict';
/**
 * 登录态判定回归测试（不碰真实账号数据，用临时账号 + 伪造 Cookie）
 *
 * 场景 A：干净环境（只有 a1/webId 设备 Cookie）→ 必须判为 logged_out，绝不能误报已登录
 * 场景 B：伪造一个 web_session（形似已登录）→ 平台返回 401 → 采集必须识别为"登录失效"而非"接口变了"
 */
const fs = require('fs');
const path = require('path');
const browser = require('../lib/browser');
const { buildFingerprint } = require('../lib/fingerprint');
const { probe, ADAPTERS } = require('../lib/collect');
const { getPlatform } = require('../lib/platforms');
const store = require('../lib/store');

// 断言失败必须让退出码非零，否则这个脚本「永远绿」，等于给真失败发通行证。
let failed = 0;
const ok = (c, m) => {
  if (!c) { failed++; process.exitCode = 1; }
  console.log((c ? '  ✓ ' : '  ✗ ') + m);
};

const tempAcc = {
  id: 'acc_selftest_xhs',
  platform: 'xiaohongshu',
  nickname: '自检临时账号',
  fingerprint: buildFingerprint('selftest-xhs'),
  proxy: null,
};

(async () => {
  const platform = getPlatform('xiaohongshu');
  const dir = store.profileDir(tempAcc.id);
  fs.rmSync(dir, { recursive: true, force: true });

  console.log('\n[场景 A] 干净环境仅用接口判定');
  const { context } = await browser.open(tempAcc, { headless: true, url: platform.loginUrl });
  const a = await browser.checkLogin(tempAcc);
  ok(a.state === 'logged_out', `干净环境判定为 ${a.state}（期望 logged_out）`);
  ok(a.deviceCookies.length > 0, `识别出设备 Cookie ${a.deviceCookies.length} 个：${a.deviceCookies.slice(0, 4).join(', ')}`);
  ok(!a.cookies.includes('a1'), 'a1 未被当作登录凭据');

  console.log('\n[场景 B] 伪造 web_session（模拟登录态过期）');
  await context.addCookies([
    { name: 'web_session', value: '040069' + 'b'.repeat(34), domain: '.xiaohongshu.com', path: '/' },
  ]);
  const b = await browser.checkLogin(tempAcc);
  ok(b.state === 'logged_in', 'Cookie 层判定为已登录（伪造凭据存在）');

  const r = await probe(context, ADAPTERS.xiaohongshu.probes[0], platform);
  ok(r.ok === false, '探针未取到数据');
  ok(r.kind === 'auth', `探针判定类型 = ${r.kind}（期望 auth，而不是 shape）`);
  ok(/登录/.test(r.reason), `提示语：「${r.reason}」`);

  await browser.close(tempAcc.id);
  fs.rmSync(dir, { recursive: true, force: true });
  store.flush();
  console.log('\n清理完成，真实账号未受影响\n');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e.message);
  process.exit(1);
});
