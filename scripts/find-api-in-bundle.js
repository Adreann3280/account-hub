'use strict';
/**
 * 从前端 JS bundle 里挖接口路径
 *
 * 用途：页面 DOM 渲染不出来（头条号白屏）、或 iframe 加载不出来（视频号）时，
 * 直接下载页面加载的 JS，正则搜接口路径 —— 比盲试 URL 靠谱。
 *
 * 用法：node scripts/find-api-in-bundle.js <platform> [正则] [页面URL]
 */
const store = require('../lib/store');
const browser = require('../lib/browser');

const TARGETS = {
  toutiao: 'https://mp.toutiao.com/profile_v4/manage/content/video',
  channels: 'https://channels.weixin.qq.com/platform/post/list',
};
const PATTERNS = {
  toutiao: /\/mp\/agw\/creator_center\/[a-zA-Z0-9_\/]+/g,
  channels: /\/cgi-bin\/mmfinderassistant-bin\/[a-zA-Z0-9_\/]+/g,
};

const platform = process.argv[2];
const customRe = process.argv[3];
const customUrl = process.argv[4];
if (!platform) {
  console.error('用法: node scripts/find-api-in-bundle.js <toutiao|channels> [正则] [页面URL]');
  process.exit(2);
}

(async () => {
  const acc = store.listAccounts().find((a) => a.platform === platform && a.loginState === 'logged_in')
    || store.listAccounts().find((a) => a.platform === platform);
  if (!acc) return console.error('没有该平台账号');

  const pageUrl = customUrl || TARGETS[platform];
  const re = customRe ? new RegExp(customRe, 'g') : PATTERNS[platform];
  const opened = await browser.open(acc, { headless: true, newPage: true });
  const ctx = opened.context;

  console.log('页面: ' + pageUrl);
  const html = await (await ctx.request.get(pageUrl, { timeout: 30000 })).text();
  const srcs = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)].map((m) => m[1]);
  console.log('内联 script: ' + srcs.length + ' 个');

  const found = new Map();
  for (const raw of srcs) {
    const u = raw.startsWith('http') ? raw : new URL(raw, pageUrl).href;
    let text = '';
    try {
      const r = await ctx.request.get(u, { timeout: 30000 });
      text = await r.text();
    } catch (e) {
      continue;
    }
    if (text.length > 25 * 1024 * 1024) continue;
    const hits = text.match(re) || [];
    for (const h of hits) found.set(h, (found.get(h) || 0) + 1);
    process.stdout.write('.');
  }
  console.log('\n\n---- 匹配到的接口（' + found.size + ' 个）----');
  [...found.entries()].sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log('  ' + String(v).padStart(3) + '× ' + k));

  const searchLike = [...found.keys()].filter((k) => /search|query|filter|keyword/i.test(k));
  console.log('\n---- 其中疑似搜索接口 ----');
  console.log(searchLike.length ? searchLike.map((s) => '  ' + s).join('\n') : '  （无）');

  await browser.close(acc.id).catch(() => {});
  process.exit(0);
})();
