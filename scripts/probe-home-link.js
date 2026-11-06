'use strict';
/**
 * 单账号主页链接探针（人工排查用）
 *
 * 抖音 / 头条的主页链接接口拼不出来，只能进账号自己的浏览器读（lib/home-link-probe.js）。
 * 这个脚本干跑一次探针，把每一步的取证过程和结果打出来，方便判断选择器要不要调。
 *
 * 用法：
 *   node scripts/probe-home-link.js <accountId|账号名关键字> [--headed] [--dry]
 *     --headed  用有头浏览器（能看见它点了哪里）
 *     --dry     只探不落库（默认落库，写 homePage/homePageSource=probe）
 *
 * 注意：如果这个账号的浏览器已被运行中的 server.js 占用，Playwright 会拿不到 profile。
 *       此时请先停服，或直接调 POST /api/accounts/:id/home-link/probe。
 */
const store = require('../lib/store');
const probe = require('../lib/home-link-probe');

function pickAccount(key) {
  const list = store.listAccounts().filter((a) => !a.deleted);
  const exact = list.find((a) => a.id === key);
  if (exact) return exact;
  const hits = list.filter((a) => String(a.nickname || '').includes(key));
  if (hits.length === 1) return hits[0];
  if (!hits.length) return null;
  throw new Error('关键字命中多个账号，请用 accountId：' + hits.map((a) => a.id + '(' + a.nickname + ')').join(', '));
}

(async () => {
  const args = process.argv.slice(2);
  const key = args.find((a) => !a.startsWith('--'));
  if (!key) {
    console.error('用法：node scripts/probe-home-link.js <accountId|账号名关键字> [--headed] [--dry]');
    process.exit(2);
  }
  const acc = pickAccount(key);
  if (!acc) {
    console.error('没找到账号：' + key);
    console.log('可探测的平台：' + probe.PROBE_PLATFORMS.join(', '));
    process.exit(1);
  }
  if (!probe.PROBE_PLATFORMS.includes(acc.platform)) {
    console.error(`账号 ${acc.nickname} 是 ${acc.platform}，不需要浏览器读取（只有 ${probe.PROBE_PLATFORMS.join(' / ')} 需要）`);
    process.exit(1);
  }
  const headless = !args.includes('--headed');
  const dry = args.includes('--dry');
  console.log(`账号：${acc.nickname}（${acc.platform} / ${acc.id}）`);
  console.log(`模式：${headless ? '无头' : '有头'}${dry ? ' · 只探不落库' : ' · 探到就落库'}`);
  const started = Date.now();
  const r = dry ? await probe.probeHomeLink(acc, { headless }) : await probe.probeAndSave(acc, { headless });
  console.log('\n结果：' + (r.ok ? '成功' : '失败'));
  if (r.url) console.log('  主页链接：' + r.url);
  if (r.via) console.log('  取证路径：' + r.via);
  if (r.reason) console.log('  原因：' + r.reason);
  if (r.needLogin) console.log('  ⚠ 登录态可能已失效，先点「打开浏览器」重新登录');
  if (r.saved !== undefined) console.log('  是否落库：' + (r.saved ? '是' : '否'));
  if (Array.isArray(r.attempts) && r.attempts.length) {
    console.log('  过程：');
    for (const line of r.attempts) console.log('    · ' + line);
  }
  console.log(`耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  process.exit(r.ok ? 0 : 1);
})().catch((e) => {
  console.error('探针异常：' + e.message);
  process.exit(1);
});
