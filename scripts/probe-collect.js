'use strict';
/**
 * 采集适配器校准工具
 *
 * 用法：
 *   node scripts/probe-collect.js sniff <accountId> <url> [--click=文案1,文案2] [--scroll] [--only=正则] [--full=N]
 *   node scripts/probe-collect.js fetch <accountId> <url1> <url2> ...
 *   node scripts/probe-collect.js dom   <accountId> <url> [--click=...]
 *
 * sniff：打开页面，抓它自己发出的 JSON 响应（用于摸清列表接口与字段）
 * fetch：在该账号 Cookie 下直接请求候选接口（用于验证候选地址）
 * dom  ：打印页面上的可见文案 / 链接，用于找 tab 与跳转地址
 *
 * 所有响应会完整写到 tmp-sniff/<时间>-<platform>.json，便于后续 off-line 分析。
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const browser = require('../lib/browser');
const { getPlatform } = require('../lib/platforms');

const argv = process.argv.slice(2);
const mode = argv[0];
const accId = argv[1];
const args = argv.slice(2);
const flags = {};
const positional = [];
for (const a of args) {
  const m = /^--([a-zA-Z]+)(?:=(.*))?$/.exec(a);
  if (m) flags[m[1]] = m[2] === undefined ? true : m[2];
  else positional.push(a);
}

const OUT_DIR = path.join(__dirname, '..', 'tmp-sniff');

(async () => {
  if (!mode || !accId) {
    console.error('用法: node scripts/probe-collect.js <sniff|fetch|dom> <accountId> [args]');
    process.exit(2);
  }
  const acc = store.getAccount(accId);
  if (!acc) throw Error('账号不存在: ' + accId);
  const platform = getPlatform(acc.platform);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(OUT_DIR, stamp + '-' + acc.platform + '.json');
  const dump = { platform: acc.platform, accountId: accId, mode, records: [] };

  const { context, page } = await browser.open(acc, { headless: true, newPage: true });

  try {
    if (flags.cookies) {
      const cs = await context.cookies();
      const byDomain = {};
      for (const c of cs) {
        (byDomain[c.domain] = byDomain[c.domain] || []).push(c.name + (!c.httpOnly ? '' : '*'));
      }
      console.log('---- Cookie（* = httpOnly）----');
      for (const d of Object.keys(byDomain)) console.log('  ' + d + ' → ' + byDomain[d].join(', '));
      dump.cookies = byDomain;
    }
    if (mode === 'fetch') {
      const urls = positional.filter(Boolean);
      if (!urls.length) throw Error('fetch 模式需要至少一个 URL');
      for (const u of urls) {
        const started = Date.now();
        let rec = { url: u };
        try {
          const res = await context.request.get(u, {
            headers: { 'accept-language': 'zh-CN,zh;q=0.9', referer: flags.referer || platform.homeUrl + '/' },
            timeout: 25000,
          });
          const text = await res.text();
          rec.status = res.status();
          rec.ms = Date.now() - started;
          rec.len = text.length;
          rec.body = text.length > 400000 ? text.slice(0, 400000) : text;
        } catch (e) {
          rec.error = e.message;
        }
        dump.records.push(rec);
        console.log('\n===== ' + u);
        console.log('HTTP ' + rec.status + ' len=' + rec.len + (rec.error ? ' ERR ' + rec.error : ''));
        console.log(String(rec.body || '').slice(0, Number(flags.full) || 900).replace(/\s+/g, ' '));
      }
    } else {
      const target = positional[0] || platform.contentUrl || platform.homeUrl;
      const only = flags.only ? new RegExp(flags.only, 'i') : null;
      const onResp = async (res) => {
        try {
          const url = res.url();
          if (/\.(png|jpe?g|webp|gif|css|js|woff2?|svg|ico|mp4)/i.test(url)) return;
          const ct = (res.headers()['content-type'] || '').toLowerCase();
          if (!ct.includes('json') && !flags.all) return;
          if (only && !only.test(url)) return;
          let text = '';
          try { text = await res.text(); } catch (e) { return; }
          const rec = { url, status: res.status(), ct: ct.split(';')[0], len: text.length, body: text.slice(0, 300000) };
          dump.records.push(rec);
          console.log('\n★ HTTP ' + rec.status + ' ' + url.slice(0, 200));
          console.log('  ' + text.slice(0, Number(flags.full) || 400).replace(/\s+/g, ' '));
        } catch (e) {}
      };
      context.on('response', onResp);
      console.log('>>> 打开 ' + target);
      try {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (e) {
        console.log('    打开失败: ' + e.message.slice(0, 120));
      }
      await page.waitForTimeout(6000);
      console.log('    标题: ' + (await page.title().catch(() => '')) + ' | 地址: ' + page.url());

      for (const label of String(flags.click || '').split(',').filter(Boolean)) {
        try {
          const loc = page.locator('text=' + label).first();
          await loc.click({ timeout: 8000 });
          console.log('    点击「' + label + '」ok → ' + page.url());
          await page.waitForTimeout(4000);
        } catch (e) {
          console.log('    点击「' + label + '」失败: ' + e.message.split('\n')[0].slice(0, 120));
        }
      }

      if (flags.scroll) {
        for (let i = 0; i < 4; i++) {
          await page.evaluate(() => {
            const cands = Array.from(document.querySelectorAll('div')).filter(
              (e) => e.scrollHeight > e.clientHeight + 100 && e.clientHeight > 150
            );
            cands.sort((a, b) => b.scrollHeight - a.scrollHeight);
            if (cands[0]) cands[0].scrollTop = cands[0].scrollHeight;
            window.scrollTo(0, document.body.scrollHeight);
          }).catch(() => {});
          await page.mouse.wheel(0, 2500).catch(() => {});
          await page.waitForTimeout(2500);
        }
      }

      if (flags.js) {
        try {
          const out = await page.evaluate(String(flags.js));
          console.log('\n---- JS 结果 ----\n' + JSON.stringify(out, null, 1).slice(0, 6000));
        } catch (e) {
          console.log('\n---- JS 失败 ----\n' + e.message.slice(0, 300));
        }
      }

      if (flags.scripts) {
        const srcs = await page.evaluate(() =>
          Array.from(document.querySelectorAll('script[src]')).map((s) => s.src)
        ).catch(() => []);
        console.log('\n---- 页面脚本 ----\n' + srcs.join('\n'));
      }

      if (mode === 'dom') {
        const info = await page.evaluate(() => {
          const texts = Array.from(document.querySelectorAll('a,button,li,span,div[role=tab],div[class*=tab]'))
            .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim())
            .filter((t) => t && t.length <= 24);
          const links = Array.from(document.querySelectorAll('a[href]'))
            .map((a) => a.getAttribute('href'))
            .filter((h) => h && !/^(javascript:|#)/.test(h));
          return { texts: [...new Set(texts)].slice(0, 400), links: [...new Set(links)].slice(0, 200) };
        }).catch(() => ({ texts: [], links: [] }));
        console.log('\n---- 可见文案 ----\n' + info.texts.join(' | '));
        console.log('\n---- 链接 ----\n' + info.links.join('\n'));
        dump.dom = info;
      }

      context.off('response', onResp);
    }
  } finally {
    fs.writeFileSync(outFile, JSON.stringify(dump, null, 1));
    console.log('\n完整响应已写入 ' + outFile + '（' + dump.records.length + ' 条）');
    await browser.close(acc.id).catch(() => {});
    store.flush();
  }
  process.exit(0);
})().catch((e) => {
  console.error('FAIL ' + (e && e.message));
  process.exit(1);
});
