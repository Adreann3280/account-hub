'use strict';
/**
 * 视频号搜索接口「陪抓」脚本
 *
 * 背景：视频号后台的「搜索视频」框在 iframe（micro/content/post/list）里，
 * 自动化环境下 iframe 渲染极不稳定，抓不到搜索请求。
 * 所以改成：**开有头窗口，人手动点一次搜索，脚本在旁边把所有新请求记下来**。
 *
 * 用法：node scripts/watch-search-channels.js [账号id] [监听秒数]
 *   默认监听 900 秒（15 分钟），期间被判定为「疑似搜索」的请求会用 ★ 高亮打印，
 *   同时全量写入 tmp-sniff/watch-channels-<时间>.json。
 *
 * 判定「疑似搜索」：URL 含 search/query/keyword，或 POST body 里出现中文。
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');

const accId = process.argv[2];
const durationMs = Math.min(Math.max(Number(process.argv[3]) || 900, 60), 3600) * 1000;
const OUT_DIR = path.join(__dirname, '..', 'tmp-sniff');
const ENTRY = 'https://channels.weixin.qq.com/platform/post/list';

const isStatic = (u) => /\.(png|jpe?g|webp|gif|css|js|woff2?|svg|ico|mp4|map)(\?|$)/i.test(u);
const isSearchish = (u, body) =>
  /search|query|keyword/i.test(u) || /[\u4e00-\u9fa5]/.test(body);

(async () => {
  const all = store.listAccounts().filter((a) => a.platform === 'channels');
  const acc = accId ? store.getAccount(accId) : all.find((a) => a.loginState === 'logged_in') || all[0];
  if (!acc) return console.error('没有视频号账号');

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(OUT_DIR, 'watch-channels-' + stamp + '.json');
  const records = [];

  console.log('════ 视频号搜索接口陪抓 ════');
  console.log('账号：' + (acc.nickname || acc.id) + '（' + acc.loginState + '）');
  console.log('窗口马上弹出（有头模式），监听 ' + Math.round(durationMs / 1000) + ' 秒\n');

  const opened = await browser.open(acc, { headless: false, newPage: true });
  const ctx = opened.context;
  const page = opened.page;

  /* ---------- 基线：先记下打开页面自然产生的请求 ---------- */
  const baseline = new Set();
  let phase = 'baseline';
  const onResp = async (res) => {
    try {
      const u = res.url();
      if (isStatic(u)) return;
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      const looksApi = /\/cgi-bin\/|\/micro\/|\/api\/|post_list|search/i.test(u);
      if (!ct.includes('json') && !looksApi) return;

      let body = '';
      try { body = res.request().postData() || ''; } catch (e) {}
      let text = '';
      try { text = (await res.text()).slice(0, 4000); } catch (e) {}

      const key = u + '|' + body.slice(0, 400);
      if (phase === 'baseline') {
        baseline.add(key);
        return;
      }
      // 同一个 URL + 同样的 body 视为重复轮询，只在第一次记
      if (baseline.has(key)) return;
      baseline.add(key);

      const rec = {
        at: new Date().toISOString(),
        url: u,
        status: res.status(),
        method: res.request().method(),
        body: body.slice(0, 2000),
        respKeys: (() => { try { return Object.keys(JSON.parse(text)).slice(0, 10); } catch (e) { return []; } })(),
        respSample: text.slice(0, 600),
        searchish: isSearchish(u, body),
      };
      records.push(rec);
      fs.writeFileSync(outFile, JSON.stringify(records, null, 1));

      console.log('\n' + (rec.searchish ? '★ 疑似搜索 ' : '· ') + rec.status + ' [' + rec.method + ']');
      console.log('  ' + rec.url.slice(0, 200));
      if (rec.body) console.log('  body: ' + rec.body.replace(/\s+/g, ' ').slice(0, 400));
      if (rec.respSample) console.log('  resp: ' + rec.respSample.replace(/\s+/g, ' ').slice(0, 200));
    } catch (e) {}
  };
  ctx.on('response', onResp);

  try {
    await page.goto(ENTRY, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(12000);
    phase = 'watch';
    console.log('\n—— 基线已记录 ' + baseline.size + ' 条请求，开始监听 ——');
    console.log('请在弹出的窗口里操作：');
    console.log('  1. 等作品列表出来（iframe 里的「视频号 · 助手」页面）');
    console.log('  2. 点顶部「搜索视频」框，输入你账号里有的关键词（比如「极狐」）');
    console.log('  3. 回车 / 点搜索');
    console.log('搜完之后不用管，我会把请求抓下来。\n');

    const started = Date.now();
    let lastBeat = 0;
    while (Date.now() - started < durationMs) {
      await new Promise((r) => setTimeout(r, 1000));
      const elapsed = Math.round((Date.now() - started) / 1000);
      if (elapsed - lastBeat >= 30) {
        lastBeat = elapsed;
        const hits = records.filter((r) => r.searchish).length;
        console.log('[心跳 ' + elapsed + 's] 已捕获 ' + records.length + ' 条新请求，其中疑似搜索 ' + hits + ' 条');
      }
      if (records.some((r) => r.searchish)) {
        // 命中一次后再多等 8 秒，把翻页之类的后续请求也收齐
        console.log('\n>>> 抓到疑似搜索请求，继续收 8 秒后续请求…');
        await new Promise((r) => setTimeout(r, 8000));
        break;
      }
    }
  } finally {
    ctx.off('response', onResp);
    fs.writeFileSync(outFile, JSON.stringify(records, null, 1));
    const hits = records.filter((r) => r.searchish);
    console.log('\n════ 结束 ════');
    console.log('共 ' + records.length + ' 条新请求，疑似搜索 ' + hits.length + ' 条');
    hits.forEach((h) => {
      console.log('\n★ ' + h.url.slice(0, 180));
      if (h.body) console.log('  body: ' + h.body.replace(/\s+/g, ' '));
    });
    console.log('\n明细: ' + outFile);
    await browser.close(acc.id).catch(() => {});
    process.exit(0);
  }
})();
