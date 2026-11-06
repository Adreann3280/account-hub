'use strict';

/* 微信采集快照：查看占用 / 清理旧份
   用法：
     node scripts/wechat-vault-gc.js              干跑，只打印「保留谁、删谁、能释放多少」
     node scripts/wechat-vault-gc.js --apply      真删
     node scripts/wechat-vault-gc.js --limit 20   单次最多处理 20 份（积压分批消化）
     node scripts/wechat-vault-gc.js --json       机器可读输出（可与 --apply 组合）
   退出码：0 正常（含无事可做）／3 被安全规则拦下（latest.json 不对劲，一份都没动）
*/

const vault = require('../lib/wechat-vault');

function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const json = argv.includes('--json');
  const limitAt = argv.indexOf('--limit');
  let maxDelete = 0;
  if (limitAt >= 0) {
    const n = Number(argv[limitAt + 1]);
    if (Number.isFinite(n) && n > 0) maxDelete = Math.floor(n);
  }
  const result = vault.prune({ apply, maxDelete });

  if (json) {
    // 单行输出：供脚本/人工按「最后一行 JSON」解析，不能 pretty-print
    console.log(JSON.stringify({ applied: apply, ...result, freedText: vault.formatBytes(result.freedBytes) }));
  } else {
    console.log('快照根目录：' + (result.dir || '(未找到)'));
    console.log('当前份数：' + result.total + '　' + (apply ? '模式：实际删除' : '模式：干跑（不动文件）'));
    if (result.blocked) {
      console.log('');
      console.log('⚠ 已跳过清理：' + result.blocked);
      console.log('  （安全策略：确认不了「该保留哪一份」时一份都不删）');
    } else if (result.kept) {
      console.log('');
      console.log('保留：' + result.kept.id + (result.kept.capturedAt ? '　采集于 ' + result.kept.capturedAt : ''));
      if (!result.deleted.length) {
        console.log('没有需要清理的旧快照，已经是单副本。');
      } else {
        console.log('清理 ' + result.deleted.length + ' 份：');
        for (const item of result.deleted) {
          console.log('  - ' + item.id + '　' + vault.formatBytes(item.bytes));
        }
        console.log('合计可释放：' + vault.formatBytes(result.freedBytes));
        if (result.remaining) {
          console.log('还有 ' + result.remaining + ' 份待下一轮处理（单次上限 ' + (maxDelete || '不限') + '）');
        }
      }
      if (result.skipped.length) {
        console.log('');
        console.log('被占用、本轮跳过 ' + result.skipped.length + ' 份（下轮自动重试）：');
        for (const item of result.skipped) console.log('  - ' + item.id + '　' + item.reason);
      }
      if (result.ignored.length) {
        console.log('');
        console.log('不在清理范围（原样保留）：');
        for (const item of result.ignored) console.log('  - ' + item.name + '　' + item.reason);
      }
    }
    if (!apply && result.deleted.length) {
      console.log('');
      console.log('以上为预演，未动任何文件。确认无误后加 --apply 执行。');
    }
  }
  return result.blocked ? 3 : 0;
}

process.exitCode = main();
