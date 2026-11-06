'use strict';
/**
 * 诊断脚本：用全新干净环境访问各平台，摸清
 *  1) 未登录时到底存在哪些 Cookie（用于修正"登录态判定"）
 *  2) 现有采集探针在未登录状态返回什么（用于区分"没登录"和"接口变了"）
 * 用法：node scripts/diag.js [platformId]
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const browserMod = require('../lib/browser');
const { PLATFORMS } = require('../lib/platforms');
const { ADAPTERS } = require('../lib/collect');
const { buildFingerprint } = require('../lib/fingerprint');

const only = process.argv[2];

(async () => {
  const root = path.join(__dirname, '..', 'data', '_diag');
  fs.mkdirSync(root, { recursive: true });

  for (const p of PLATFORMS) {
    if (only && p.id !== only) continue;
    const dir = path.join(root, p.id + '-' + Date.now());
    const fp = buildFingerprint('diag-' + p.id);
    console.log('\n================ ' + p.name + ' (' + p.id + ') ================');
    const ctx = await chromium.launchPersistentContext(dir, {
      executablePath: browserMod.EXEC.path,
      headless: true,
      userAgent: fp.ua,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      viewport: { width: 1280, height: 800 },
      args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled'],
    });
    const page = ctx.pages()[0] || (await ctx.newPage());

    try {
      const resp = await page.goto(p.loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(3500);
      console.log('登录页 URL   :', page.url());
      console.log('登录页 HTTP  :', resp ? resp.status() : 'n/a');
      console.log('页面标题     :', await page.title());

      const cookies = await ctx.cookies();
      const byDomain = {};
      cookies.forEach((c) => {
        byDomain[c.domain] = byDomain[c.domain] || [];
        byDomain[c.domain].push(c.name + '(' + String(c.value).length + ')');
      });
      console.log('未登录 Cookie:');
      Object.keys(byDomain).forEach((d) => console.log('   ' + d + ' → ' + byDomain[d].join(', ')));

      const declared = p.sessionCookies;
      const present = cookies.map((c) => c.name);
      console.log('声明用于判定的 Cookie:', declared.join(', '));
      console.log('  → 未登录时已存在（必须剔除）:', declared.filter((n) => present.includes(n)).join(', ') || '无');
      console.log('  → 未登录时不存在（可作为登录依据）:', declared.filter((n) => !present.includes(n)).join(', ') || '无');

      const adapter = ADAPTERS[p.id];
      if (adapter) {
        for (const probe of adapter.probes) {
          try {
            const headers = { 'accept-language': 'zh-CN,zh;q=0.9', referer: p.homeUrl + '/' };
            const r =
              probe.method === 'POST'
                ? await ctx.request.post(probe.url, { headers, data: probe.body || {}, timeout: 20000 })
                : await ctx.request.get(probe.url, { headers, timeout: 20000 });
            const t = await r.text();
            console.log(
              '探针 ' + probe.name + ' → HTTP ' + r.status() + ' | ' + t.slice(0, 130).replace(/\s+/g, ' ')
            );
          } catch (e) {
            console.log('探针 ' + probe.name + ' → 异常 ' + e.message.slice(0, 100));
          }
        }
      }
    } catch (e) {
      console.log('访问失败:', e.message.slice(0, 160));
    } finally {
      await ctx.close().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  process.exit(0);
})();
