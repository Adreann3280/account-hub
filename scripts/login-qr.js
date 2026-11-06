'use strict';
/**
 * 扫码登录助手：打开账号的登录页（有头窗口），自动切到「扫码登录」标签，
 * 然后把窗口留住，等你扫码。检测到登录凭据后自动关闭窗口并把 Cookie 写回 profile。
 *
 * 为什么单独跑：登录页默认停在「密码登录」，二维码在另一个标签里，
 * 人肉去找很容易卡住；这里替你把标签点好。
 *
 * 用法：
 *   node scripts/login-qr.js --account acc_xxxxxxxxxxxx
 *   node scripts/login-qr.js --account acc_xxxxxxxxxxxx --timeout 600
 *
 * 注意：本脚本运行期间不要再用控制台打开同一个账号（profile 会被占用）。
 */
const path = require('path');
const store = require('../lib/store');
const browserMod = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const accountId = arg('account');
const timeoutSec = Number(arg('timeout', '600')) || 600;
if (!accountId) {
  console.error('缺少 --account <账号ID>');
  process.exit(2);
}
const acc = store.getAccount(accountId);
if (!acc) {
  console.error('账号不存在：' + accountId);
  process.exit(2);
}
const platform = getPlatform(acc.platform);
const strongNames = (platform.sessionCookies || []).filter(Boolean);

const QR_TEXTS = ['扫码登录', '扫一扫登录', '二维码登录', '扫码', 'QR'];

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function hasStrongCookie(context) {
  const cookies = await context.cookies().catch(() => []);
  return cookies.some((c) => strongNames.indexOf(c.name) >= 0 && c.value && c.value.length >= 6);
}

(async () => {
  const r = await browserMod.open(acc, { headless: false, url: platform.loginUrl });
  const page = r.page;
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(2500);

  // 尝试切到扫码标签：文案命中就点，命中不到就保持原样（不影响手动操作）
  let switched = '';
  for (const text of QR_TEXTS) {
    const loc = page.getByText(text, { exact: false }).first();
    const n = await loc.count().catch(() => 0);
    if (!n) continue;
    try {
      await loc.click({ timeout: 3000 });
      switched = text;
      await page.waitForTimeout(1500);
      break;
    } catch (e) {}
  }
  const shot = path.join(__dirname, '..', 'shots', 'login-qr-' + acc.platform + '.png');
  await page.screenshot({ path: shot }).catch(() => {});
  console.log(`页面：${page.url()}`);
  console.log(switched ? `已切到「${switched}」标签，请扫码` : '未找到扫码标签，请在窗口里手动切换到扫码登录');
  console.log(`截图：${shot}`);
  console.log(`等待登录，最多 ${timeoutSec} 秒…`);

  const ctx = r.context;
  const started = Date.now();
  let ok = false;
  while (Date.now() - started < timeoutSec * 1000) {
    await sleep(3000);
    if (await hasStrongCookie(ctx)) {
      ok = true;
      break;
    }
    if (page.isClosed()) {
      console.log('窗口被关闭，结束等待');
      break;
    }
  }

  if (ok) {
    await page.waitForTimeout(1500);
    await page.screenshot({ path: shot }).catch(() => {});
    // 关掉窗口，把 profile 让给控制台；Cookie 已落盘，控制台再打开就是登录态
    await browserMod.close(acc.id).catch(() => {});
    await sleep(1200);
    console.log('LOGIN_OK ' + strongNames.filter((n) => n).join(','));
    process.exit(0);
  }
  await browserMod.close(acc.id).catch(() => {});
  console.log('LOGIN_TIMEOUT');
  process.exit(1);
})().catch(async (e) => {
  console.error('登录助手失败：' + e.message);
  await browserMod.close(accountId).catch(() => {});
  process.exit(1);
});
