'use strict';
/**
 * 微博「登录身份」探测脚本
 *
 * 用途：排查「微博登录后昵称识别不出来」——把候选接口的原始响应打出来，
 * 看看到底哪条路能稳定拿到 screen_name / uid / avatar。
 *
 * 用法：node scripts/probe-weibo-profile.js [accountId]
 * 说明：会以无头模式拉起该账号的浏览器环境，读完就关。
 */
const store = require('../lib/store');
const browser = require('../lib/browser');

const TARGETS = [
  { name: 'profile/info 无参', url: 'https://weibo.com/ajax/profile/info' },
  { name: 'profile/info +xz', url: 'https://weibo.com/ajax/profile/info', xz: true },
  { name: 'profile/info uid=0', url: 'https://weibo.com/ajax/profile/info?uid=0' },
  { name: 'profile/info uid={uid}', tpl: true, url: 'https://weibo.com/ajax/profile/info?uid=__UID__' },
  { name: 'profile/info uid={uid}+xz', tpl: true, xz: true, url: 'https://weibo.com/ajax/profile/info?uid=__UID__' },
];

function brief(obj, depth = 0) {
  if (obj == null) return obj;
  if (Array.isArray(obj)) return obj.slice(0, 2).map((x) => brief(x, depth + 1));
  if (typeof obj !== 'object') return obj;
  const out = {};
  let n = 0;
  for (const k of Object.keys(obj)) {
    if (n++ > 40) break;
    out[k] = brief(obj[k], depth + 1);
  }
  return out;
}

(async () => {
  const id = process.argv[2];
  const acc = id ? store.getAccount(id) : (store.listAccounts() || []).find((a) => a.platform === 'weibo');
  if (!acc) {
    console.log('没有可用的微博账号');
    process.exit(1);
  }
  console.log('账号:', acc.id, acc.nickname);
  const r = await browser.open(acc, { headless: true, url: 'https://weibo.com' });
  const ctx = r.context;
  try {
    const page = r.page;
    await page.waitForTimeout(2500);
    console.log('落地 URL:', page.url());

    const cfg = await page.evaluate(() => {
      const out = {};
      try {
        // eslint-disable-next-line no-undef
        if (typeof $CONFIG !== 'undefined' && $CONFIG) {
          out.hasConfig = true;
          out.uid = $CONFIG.uid || ($CONFIG.user && $CONFIG.user.id) || '';
          out.nick = $CONFIG.nick || ($CONFIG.user && $CONFIG.user.screen_name) || '';
          out.user = $CONFIG.user ? Object.keys($CONFIG.user).slice(0, 30) : null;
          out.avatar = ($CONFIG.user && ($CONFIG.user.avatar_large || $CONFIG.user.profile_image_url)) || '';
        } else out.hasConfig = false;
      } catch (e) {
        out.error = e.message;
      }
      return out;
    });
    console.log('\n=== 页面 $CONFIG ===');
    console.log(JSON.stringify(cfg, null, 2));
    const uid = String(cfg.uid || '');

    for (const t of TARGETS) {
      const url = t.tpl ? t.url.replace('__UID__', uid) : t.url;
      try {
        const headers = { referer: 'https://weibo.com/', 'accept-language': 'zh-CN,zh;q=0.9' };
        if (t.xz) headers['x-requested-with'] = 'XMLHttpRequest';
        const res = await ctx.request.get(url, { headers, timeout: 15000 });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        console.log(`\n=== ${t.name} === status=${res.status()} len=${text.length}`);
        if (json) console.log(JSON.stringify(brief(json), null, 2).slice(0, 1800));
        else console.log(text.slice(0, 300));
      } catch (e) {
        console.log(`\n=== ${t.name} === 失败: ${e.message}`);
      }
    }

    // 页内 fetch：带浏览器自己的 cookie，最接近前端真实行为
    const inPage = await page.evaluate(async (uid) => {
      const out = [];
      for (const u of ['/ajax/profile/info?uid=' + uid, '/ajax/profile/info', '/ajax/side/cards/all']) {
        try {
          const res = await fetch(u, { credentials: 'include', headers: { 'x-requested-with': 'XMLHttpRequest' } });
          const text = await res.text();
          let j = null;
          try { j = JSON.parse(text); } catch (e) {}
          out.push({ u, status: res.status, len: text.length, keys: j ? Object.keys(j) : null, head: text.slice(0, 240) });
        } catch (e) {
          out.push({ u, error: e.message });
        }
      }
      return out;
    }, uid);
    console.log('\n=== 页内 fetch ===');
    console.log(JSON.stringify(inPage, null, 2));
  } finally {
    await browser.close(acc.id).catch(() => {});
  }
})();
