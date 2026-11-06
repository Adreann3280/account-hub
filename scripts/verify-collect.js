'use strict';
/**
 * 实机采集验证：在真实账号登录态下跑一次 collectAccount，看适配器是否真的取到数据。
 * 用法：node scripts/verify-collect.js <accountId> [accountId...] [--no-save]
 *
 * --no-save：只验证解析，不写库（调用 probe 层，跳过 saveItems）
 * 注意：会占用该账号的 profile 目录，服务端若已为该账号打开浏览器会冲突，先关掉再用。
 */
const store = require('../lib/store');
const { collectAccount } = require('../lib/collect');

const args = process.argv.slice(2);
const dryRun = args.includes('--no-save');
const ids = args.filter((a) => !a.startsWith('--'));

(async () => {
  if (!ids.length) {
    console.error('用法: node scripts/verify-collect.js <accountId> ... [--no-save]');
    process.exit(2);
  }
  let failed = 0;
  for (const id of ids) {
    const acc = store.getAccount(id);
    if (!acc) {
      console.log('✗ ' + id + ' 账号不存在');
      failed++;
      continue;
    }
    const started = Date.now();
    let r;
    try {
      if (dryRun) {
        // 只跑适配器解析：复用 collectAccount 但把 saveItems 换成观察
        const collectMod = require('../lib/collect');
        const probe = collectMod.probeAll;
        const { getPlatform } = require('../lib/platforms');
        const platform = getPlatform(acc.platform);
        const adapter = collectMod.ADAPTERS[acc.platform];
        const browser = require('../lib/browser');
        const opened = await browser.open(acc, { headless: true, newPage: true });
        try {
          const merged = [];
          for (const p of adapter.probes) {
            const res = await probe(opened.context, p, platform, null, acc);
            console.log('  探针 ' + p.name + ' → ' + (res.ok ? 'ok ' + (res.items || []).length + ' 条' : 'fail ' + (res.reason || res.kind)));
            if (res.ok) merged.push(...(res.items || []));
          }
          r = { ok: merged.length > 0, items: merged.length };
        } finally {
          await browser.close(acc.id).catch(() => {});
        }
      } else {
        r = await collectAccount(acc, { headless: true });
      }
    } catch (e) {
      r = { ok: false, reason: e.message };
    }
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const tag = r && r.ok ? '✓' : '✗';
    if (!r || !r.ok) failed++;
    console.log(
      tag + ' ' + acc.platform + ' · ' + (acc.nickname || acc.id) + '  (' + secs + 's)  ' +
      (r && r.ok ? 'items=' + (r.items || 0) + (r.adapter ? ' via ' + r.adapter : '') : (r && r.reason) || '未知失败')
    );
    if (r && r.diagnostics) {
      for (const d of r.diagnostics) {
        console.log('     · ' + d.probe + ' → ' + (d.ok ? 'ok' : 'fail') + ' ' + (d.status || '') + ' ' + (d.reason || ''));
      }
    }
  }
  store.flush();
  process.exit(failed ? 1 : 0);
})();
