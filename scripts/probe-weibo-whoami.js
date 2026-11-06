'use strict';
/**
 * 微博「到底登的是谁」取证：首页 $CONFIG vs 账号设置页
 * 用法：node scripts/probe-weibo-whoami.js [accountId]
 */
const store = require('../lib/store');
const browser = require('../lib/browser');

(async () => {
  const id = process.argv[2];
  const acc = id ? store.getAccount(id) : (store.listAccounts() || []).find((a) => a.platform === 'weibo');
  console.log('账号:', acc.id, '库里昵称:', acc.nickname);
  const r = await browser.open(acc, { headless: true, url: 'https://weibo.com' });
  const page = r.page;
  try {
    await page.waitForTimeout(4000);
    const cfg = await page.evaluate(() => {
      const c = typeof $CONFIG !== 'undefined' && $CONFIG ? $CONFIG : null;
      if (!c) return { none: true };
      const u = c.user || {};
      return { uid: String(c.uid || u.id || ''), nick: u.screen_name || c.nick || '', pageId: String(c.page_id || '') };
    });
    console.log('首页 $CONFIG:', JSON.stringify(cfg));
    await page.screenshot({ path: 'shots/weibo-home.png' }).catch(() => {});

    for (const url of ['https://account.weibo.com/set/index', 'https://weibo.com/at/me', 'https://weibo.com/u/' + (cfg.uid || '')]) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(2500);
        const info = await page.evaluate(() => ({
          url: location.href,
          title: document.title,
          text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 220),
          cfgNick: (typeof $CONFIG !== 'undefined' && $CONFIG && $CONFIG.user && $CONFIG.user.screen_name) || '',
          cfgUid: (typeof $CONFIG !== 'undefined' && $CONFIG && String($CONFIG.uid || '')) || '',
        }));
        console.log('\n=== ' + url + ' ===');
        console.log(JSON.stringify(info, null, 1));
        if (/set\/index/.test(url)) await page.screenshot({ path: 'shots/weibo-account.png' }).catch(() => {});
      } catch (e) {
        console.log('\n=== ' + url + ' === 失败: ' + e.message);
      }
    }
  } finally {
    await browser.close(acc.id).catch(() => {});
  }
})();
