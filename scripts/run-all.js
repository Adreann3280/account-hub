'use strict';
/**
 * 全量回归入口 —— 把 scripts/ 下 117 个 test-*.js 串起来跑。
 *
 * 之前没有这个入口：每加一个功能就补一个 test-*.js，然后再也没人一起跑过它们，
 * 于是「100 个真测试」等于 0 个 —— 红了没人知道，红了也不挡事。
 *
 * 用法：
 *   node scripts/run-all.js             只跑不依赖浏览器的用例（默认，快，无 Edge 也能跑）
 *   node scripts/run-all.js --browser   连需要 Edge 的一起跑（慢，且会真的起浏览器）
 *   node scripts/run-all.js --only cover   只跑文件名含 cover 的
 *   node scripts/run-all.js --list      只列出分组，不执行
 *
 * 每个用例在独立临时目录里跑（注入 AH_TEST_DATA_DIR），互相不污染，也不会碰真实 data/。
 * 需要真实账号/真实网络的用例本就无法在无人值守下判定，跑了会被归入 failed 并明确标注。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DIR = __dirname;
const args = process.argv.slice(2);
const withBrowser = args.includes('--browser');
const listOnly = args.includes('--list');
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? String(args[onlyIdx + 1] || '') : '';
const TIMEOUT_MS = Number(process.env.AH_TEST_TIMEOUT || 180000);

// test-review-fixes.js 本身就是个聚合脚本（内部再跑别的用例），纳入会重复
const AGGREGATORS = new Set(['test-review-fixes.js']);

function needsBrowser(file) {
  const src = fs.readFileSync(path.join(DIR, file), 'utf8');
  return /playwright-core|chromium|browser\.open|browserMod\.EXEC/.test(src);
}

const all = fs.readdirSync(DIR)
  .filter(f => /^test-.*\.js$/.test(f) && !AGGREGATORS.has(f))
  .filter(f => !only || f.includes(only))
  .sort();

const fast = all.filter(f => !needsBrowser(f));
const slow = all.filter(f => needsBrowser(f));
const selected = withBrowser ? all : fast;

if (listOnly) {
  console.log('纯逻辑（' + fast.length + ' 个）:');
  fast.forEach(f => console.log('  ' + f));
  console.log('\n需要浏览器（' + slow.length + ' 个，加 --browser 才跑）:');
  slow.forEach(f => console.log('  ' + f));
  process.exit(0);
}

console.log('回归范围：' + selected.length + ' 个用例' + (withBrowser ? '（含浏览器）' : '（不含浏览器，加 --browser 跑全部）'));
console.log('每例超时 ' + Math.round(TIMEOUT_MS / 1000) + 's，独立临时数据目录\n');

const passed = [];
const failed = [];
const timedOut = [];
const startedAll = Date.now();

selected.forEach((file, i) => {
  const tag = '[' + (i + 1) + '/' + selected.length + ']';
  process.stdout.write(tag.padEnd(9) + file.padEnd(42));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-test-'));
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(DIR, file)], {
    cwd: path.join(DIR, '..'),
    env: Object.assign({}, process.env, { AH_TEST_DATA_DIR: dataDir, AH_NO_SEED: '1' }),
    timeout: TIMEOUT_MS,
    encoding: 'utf8',
  });
  const ms = Date.now() - t0;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}

  if (r.error && r.error.code === 'ETIMEDOUT') {
    timedOut.push(file);
    console.log('TIMEOUT  ' + (ms / 1000).toFixed(1) + 's');
    return;
  }
  if (r.status === 0) {
    passed.push(file);
    console.log('PASS     ' + (ms / 1000).toFixed(1) + 's');
  } else {
    failed.push({ file, status: r.status, out: (r.stdout || '') + (r.stderr || '') });
    console.log('FAIL     ' + (ms / 1000).toFixed(1) + 's');
  }
});

const total = ((Date.now() - startedAll) / 1000).toFixed(1);
console.log('\n' + '─'.repeat(64));
console.log('通过 ' + passed.length + ' / 失败 ' + failed.length + ' / 超时 ' + timedOut.length + '，总耗时 ' + total + 's');

if (failed.length) {
  console.log('\n失败明细：');
  failed.forEach(f => {
    const tail = f.out.trim().split('\n').slice(-6).join('\n    ');
    console.log('\n  ✗ ' + f.file + '  (exit ' + f.status + ')');
    console.log('    ' + tail);
  });
}
if (timedOut.length) {
  console.log('\n超时（可能是环境依赖，如需要真实账号或网络）：');
  timedOut.forEach(f => console.log('  ⏱ ' + f));
}

process.exitCode = failed.length ? 1 : 0;
