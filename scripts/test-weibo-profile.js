'use strict';
/**
 * 微博身份识别回归（只读，不落库）
 *
 * 走的就是 lib/profile.js 里那两条路：
 *   1) 首页 $CONFIG 拿 uid → /ajax/profile/info?uid= → screen_name / idstr / avatar_large
 *   2) 页面兜底（extractFromDom）也必须给出同一个名字
 *
 * 用法：node scripts/test-weibo-profile.js [accountId]
 */
const assert = require('assert');
const store = require('../lib/store');
const browser = require('../lib/browser');
const platforms = require('../lib/platforms');
const { extractByConfig } = require('../lib/profile');
const { extractFromDom } = require('../lib/profile');

(async () => {
  const id = process.argv[2];
  const acc = id ? store.getAccount(id) : (store.listAccounts() || []).find((a) => a.platform === 'weibo');
  if (!acc) throw new Error('没有微博账号');
  const platform = platforms.getPlatform('weibo');
  assert(platform.profile && platform.profile.needsPage, 'profile.needsPage 未声明');
  assert(typeof platform.profile.resolveUrl === 'function', 'profile.resolveUrl 未声明');

  console.log('账号:', acc.id, '当前库里昵称:', acc.nickname);
  const r = await browser.open(acc, { headless: true, url: platform.homeUrl });
  const ctx = r.context;
  try {
    const page = await ctx.newPage();
    await page.goto(platform.homeUrl, { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
    await page.waitForTimeout(1200);

    const url = await platform.profile.resolveUrl(page);
    console.log('resolveUrl →', url || '(空)');
    assert(/[?&]uid=\d+/.test(url), '没能从 $CONFIG 里拿到 uid');

    const res = await ctx.request.get(url, {
      headers: { referer: platform.homeUrl + '/', 'accept-language': 'zh-CN,zh;q=0.9' },
      timeout: 15000,
    });
    console.log('profile/info status:', res.status());
    assert.strictEqual(res.status(), 200, 'profile/info 非 200');
    const got = extractByConfig(await res.json(), platform.profile);
    console.log('接口身份:', JSON.stringify(got, null, 1));
    assert(got && got.name, '接口没解析出昵称');
    assert(/^\d+$/.test(got.id), '接口没解析出数字 uid');

    const dom = await extractFromDom(page, platform, { loaded: true });
    console.log('页面兜底:', JSON.stringify(dom, null, 1));
    assert(dom && dom.name, '页面兜底没拿到昵称');
    assert.strictEqual(dom.name, got.name, '页面兜底与接口昵称不一致（疑似抓到了信息流里的博主）');
    assert.strictEqual(String(dom.id), String(got.id), '页面兜底与接口 uid 不一致');
    console.log('\nOK: 微博身份识别一致 →', got.name, '/', got.id);
    await page.close().catch(() => {});
  } finally {
    await browser.close(acc.id).catch(() => {});
  }
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
