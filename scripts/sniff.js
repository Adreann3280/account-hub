'use strict';
/**
 * 抓取指定账号环境下"内容管理页"自己发出的 JSON 请求
 * 用法：node scripts/sniff.js <accountId> [url...]
 * 目的：拿到平台真实使用的接口地址、参数与返回结构，用来校准采集适配器。
 */
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

const accId = process.argv[2] || store.listAccounts()[0].id;
const extra = process.argv.slice(3);

(async () => {
  const acc = store.getAccount(accId);
  const platform = getPlatform(acc.platform);
  const urls = extra.length ? extra : [platform.contentUrl, platform.homeUrl];
  const { context, page } = await browser.open(acc, { headless: true });

  const hits = [];
  const reqs = [];
  context.on('request', (r) => {
    if (['xhr', 'fetch'].includes(r.resourceType())) reqs.push(r.method() + ' ' + r.url());
  });
  context.on('response', async (res) => {
    const url = res.url();
    if (/\.(png|jpe?g|webp|gif|css|js|woff2?|svg)/.test(url)) return;
    const ct = (res.headers()['content-type'] || '').toLowerCase();
    let body = '';
    try {
      body = (await res.text()).slice(0, 500);
    } catch (e) {
      return;
    }
    hits.push({ url, status: res.status(), ct: ct.split(';')[0], len: body.length, body });
  });

  for (const u of urls.filter(Boolean)) {
    console.log('\n>>> 打开 ' + u);
    try {
      await page.goto(u, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(12000);
      console.log('    标题:', await page.title(), '| 当前地址:', page.url());
    } catch (e) {
      console.log('    打开失败:', e.message.slice(0, 100));
    }
  }

  console.log('\n================ XHR/Fetch 请求 (' + reqs.length + ') ================');
  [...new Set(reqs)].forEach((r) => console.log('  ' + r.slice(0, 220)));

  console.log('\n================ 响应 (' + hits.length + ') ================');
  const seen = new Set();
  for (const h of hits) {
    const key = h.url.split('?')[0] + '|' + h.status;
    const tag = seen.has(key) ? '  ' : '★ ';
    if (!seen.has(key)) seen.add(key);
    console.log('\n' + tag + 'HTTP ' + h.status + ' [' + h.ct + '] len=' + h.len);
    console.log('   ' + h.url.slice(0, 260));
    if (h.ct.includes('json') || /^[\[{]/.test(h.body.trim())) {
      console.log('   ' + h.body.slice(0, 260).replace(/\s+/g, ' '));
    }
  }

  await browser.close(acc.id);
  store.flush();
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e.message.slice(0, 300));
  process.exit(1);
});
