'use strict';
/**
 * 抓取单条作品的标题/文案（无需登录态）
 * 平台策略：
 *   douyin    PC 页 document.title（短链先解析 video id）
 *   channels  移动端 finder-preview，正文首行（日期行上一行）
 *   kuaishou  m.gifshow 渲染后的描述行
 *   weibo     m.weibo.cn 正文段
 *   autohome  车家号 h1
 *   dongchedi 微信 UA 的 SSR title
 * 用法: node scripts/grab-titles.js urls.txt
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_MB = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_WX = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003128) NetType/WIFI Language/zh_CN';
const OUT = path.join(__dirname, '..', 'tmp-titles');

function platformOf(u) {
  if (/v\.douyin\.com|douyin\.com/.test(u)) return 'douyin';
  if (/weixin\.qq\.com\/sph|channels\.weixin/.test(u)) return 'channels';
  if (/kuaishou\.com/.test(u)) return 'kuaishou';
  if (/weibo\.(com|cn)/.test(u)) return 'weibo';
  if (/chejiahao\.autohome/.test(u)) return 'autohome';
  if (/dongchedi\.com/.test(u)) return 'dongchedi';
  return 'unknown';
}

/* 从纯文本里挑标题 */
function pickLine(body, mode) {
  const lines = body.split(/\n/).map((s) => s.trim()).filter(Boolean);
  if (mode === 'channels') {
    const i = lines.findIndex((l) => /^\d{4}年\d{1,2}月\d{1,2}日$/.test(l));
    if (i > 0) return lines.slice(0, i).reverse().find((l) => l.length > 4 && l !== '视频号') || '';
    return '';
  }
  if (mode === 'kuaishou') {
    const i = lines.findIndex((l) => /打开快手，看更多精彩视频/.test(l));
    if (i > 0) return lines[i - 1];
    return '';
  }
  if (mode === 'weibo') {
    const i = lines.findIndex((l) => /来自\s*微博/.test(l));
    const raw = i >= 0 ? lines[i + 1] || '' : '';
    return raw.replace(/\s*[\u4e00-\u9fa5A-Za-z0-9_-]{1,20}的微博视频\s*$/, '').trim();
  }
  return '';
}

async function resolveDouyinId(page, url) {
  if (/\/video\/(\d{6,})/.test(url)) return url.match(/\/video\/(\d{6,})/)[1];
  await page.goto(url, { waitUntil: 'commit', timeout: 45000 });
  await page.waitForTimeout(2500);
  const now = page.url();
  let m = now.match(/\/video\/(\d{6,})/);
  if (m) return m[1];
  const html = await page.content().catch(() => '');
  m = html.match(/\/video\/(\d{15,})/) || html.match(/"aweme_id":"?(\d{15,})/);
  return m ? m[1] : '';
}

async function run() {
  const urls = fs.readFileSync(process.argv[2], 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const pc = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', userAgent: UA_PC });
  const mb = await browser.newContext({ viewport: { width: 430, height: 900 }, isMobile: true, hasTouch: true, locale: 'zh-CN', userAgent: UA_MB });
  const results = [];

  for (let idx = 0; idx < urls.length; idx++) {
    const url = urls[idx];
    const p = platformOf(url);
    const rec = { n: idx + 1, platform: p, url, title: '', note: '' };
    const page = await (p === 'douyin' || p === 'autohome' ? pc : mb).newPage();
    try {
      if (p === 'douyin') {
        const id = await resolveDouyinId(page, url);
        rec.extId = id;
        if (id) {
          // detail 接口的 desc 才是作者原文；document.title 是它的镜像（会带「 - 抖音」后缀）
          const waitResp = page
            .waitForResponse((r) => /aweme\/detail/.test(r.url()) && r.status() === 200, { timeout: 20000 })
            .catch(() => null);
          await page.goto('https://www.douyin.com/video/' + id, { waitUntil: 'commit', timeout: 45000 });
          const resp = await waitResp;
          if (resp) {
            const j = await resp.json().catch(() => null);
            const a = (j && j.aweme_detail) || {};
            if (a.desc) rec.title = a.desc.trim();
            rec.author = (a.author && a.author.nickname) || '';
            rec.mix = (a.mix_info && a.mix_info.mix_name) || '';
          }
          if (!rec.title) {
            const t = await page.title();
            rec.title = t.replace(/\s*-\s*抖音\s*$/, '').trim();
            rec.raw = t;
          }
        } else rec.note = '未能解析视频 id';
      } else if (p === 'channels' || p === 'kuaishou' || p === 'weibo') {
        await page.goto(url, { waitUntil: 'commit', timeout: 45000 });
        await page.waitForTimeout(6500);
        const body = await page.evaluate(() => document.body.innerText);
        rec.finalUrl = page.url();
        rec.title = pickLine(body, p);
        rec.bodyHead = body.slice(0, 400);
      } else if (p === 'autohome') {
        await page.goto(url, { waitUntil: 'commit', timeout: 45000 });
        await page.waitForTimeout(5000);
        rec.title = await page.evaluate(() => {
          const h1 = document.querySelector('h1');
          if (h1 && h1.innerText.trim()) return h1.innerText.trim();
          return (document.title || '').replace(/[_\-|].*$/, '').trim();
        });
      } else if (p === 'dongchedi') {
        const r = await page.request.get(url, { headers: { 'user-agent': UA_WX }, maxRedirects: 5 });
        const html = await r.text();
        const m = html.match(/<title>([^<]+)<\/title>/) || html.match(/og:title"\s+content="([^"]+)"/);
        rec.title = m ? m[1].replace(/_懂车帝$/, '').trim() : '';
        rec.status = r.status();
      }
    } catch (e) {
      rec.note = (rec.note ? rec.note + '; ' : '') + e.message.slice(0, 100);
    }
    await page.close().catch(() => {});
    results.push(rec);
    console.log(idx + 1, p, '=>', rec.title || '(空)', rec.note ? '[' + rec.note + ']' : '');
  }

  fs.writeFileSync(path.join(OUT, 'titles.json'), JSON.stringify(results, null, 2), 'utf8');
  await browser.close();
}

run().catch((e) => { console.error(e); process.exit(1); });
