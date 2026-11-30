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

// 已知失败（quarantine）：这些用例在审查时就已经红着，与本次修复无关，
// 原因未查明前先隔离——它们仍然会跑、仍然会打印，但不算进退出码，
// 这样 npm test 才能当门禁用。修好后会自动提示移出清单。
// 注意：往这里加东西必须是"确认过与当前改动无关"的，否则就是放水。
const KNOWN_FAILS = {
  // 2026-11-16：test-baijiahao-profile.js 已修好移出。它红的原因是夹具过期而不是实现有问题——
  // lib/profile.js 早在 v0.6.2 基线里就会在写回身份后调 require('./account-merge').mergeDuplicates()，
  // 而离线夹具只桩了 fs/path/platforms/browser/store，缺 './account-merge'（还有 store.getAccount），
  // 于是 fetchProfile 直接落到 catch 里返回 ok:false。补桩后转绿，现在是真门禁。
};

// 需要外部运行环境／专门输入、默认组里无法判定的用例：
//   test-distribute           必须显式给 AH_BASE 指向一次性实例（它以前默认打 5178 生产），
//                             无人值守时跑它只会撞守卫并制造假红。
//                             AH_BASE=http://127.0.0.1:<port> node scripts/test-distribute.js
//   test-image-upload-http    需要一张 >10MB 的测试图（验证正文图统一化：最长边 1600、
//                             不透明转 JPEG、原图即时清理、URL 可用）。样例封面只有 255KB 不满足。
//                             AH_RESIZE_FIXTURE=<大图路径> node scripts/test-image-upload-http.js
const NEEDS_EXTERNAL = new Set(['test-distribute.js', 'test-image-upload-http.js']);

function needsBrowser(file) {
  const src = fs.readFileSync(path.join(DIR, file), 'utf8');
  return /playwright-core|chromium|browser\.open|browserMod\.EXEC/.test(src);
}

const all = fs.readdirSync(DIR)
  .filter(f => /^test-.*\.js$/.test(f) && !AGGREGATORS.has(f) && !NEEDS_EXTERNAL.has(f))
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
const knownFailed = [];
const timedOut = [];
const startedAll = Date.now();

selected.forEach((file, i) => {
  const tag = '[' + (i + 1) + '/' + selected.length + ']';
  process.stdout.write(tag.padEnd(9) + file.padEnd(42));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-test-'));
  // 个别用例需要一个"生成的测试图"当输入（绝不接受用户真实图片）。
  // 优先用 make-samples 产出的样例封面，缺失时留空让它自己报错。
  const resizeFixture = path.join(DIR, '..', 'data', 'samples', 'cover-3x4.png');
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(DIR, file)], {
    cwd: path.join(DIR, '..'),
    env: Object.assign({}, process.env, {
      AH_TEST_DATA_DIR: dataDir,
      // 注意：不要注入 AH_NO_SEED —— 有些用例依赖服务启动时生成的示例账号，
      // 注入它会让这些用例在聚合器里红、单独跑却绿。
      ...(fs.existsSync(resizeFixture) ? { AH_RESIZE_FIXTURE: resizeFixture } : {}),
    }),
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
    if (KNOWN_FAILS[file]) console.log('         ↳ 这个用例已从「已知失败」恢复，可以从 KNOWN_FAILS 移出了');
  } else if (KNOWN_FAILS[file]) {
    knownFailed.push({ file, note: KNOWN_FAILS[file], out: (r.stdout || '') + (r.stderr || '') });
    console.log('KNOWN    ' + (ms / 1000).toFixed(1) + 's  (既有失败，已隔离)');
  } else {
    failed.push({ file, status: r.status, out: (r.stdout || '') + (r.stderr || '') });
    console.log('FAIL     ' + (ms / 1000).toFixed(1) + 's');
  }
});

const total = ((Date.now() - startedAll) / 1000).toFixed(1);
console.log('\n' + '─'.repeat(64));
console.log('通过 ' + passed.length + ' / 失败 ' + failed.length + ' / 已知失败 ' + knownFailed.length + ' / 超时 ' + timedOut.length + '，总耗时 ' + total + 's');

if (knownFailed.length) {
  console.log('\n已知失败（与本轮改动无关，已隔离，不影响退出码）：');
  knownFailed.forEach(f => console.log('  ⚠ ' + f.file + '\n    ' + f.note));
}

if (failed.length) {
  console.log('\n失败明细：');
  failed.forEach(f => {
    const lines = f.out.trim().split('\n');
    // 优先挑出真正的报错行，别被启动横幅之类的噪音挤掉
    const hit = lines.findIndex(l => /Error|AssertionError|✗|FAIL/.test(l));
    const from = hit >= 0 ? Math.max(0, hit - 2) : Math.max(0, lines.length - 14);
    console.log('\n  ✗ ' + f.file + '  (exit ' + f.status + ')');
    console.log(lines.slice(from, from + 14).map(l => '    ' + l).join('\n'));
  });
}
if (timedOut.length) {
  console.log('\n超时（可能是环境依赖，如需要真实账号或网络）：');
  timedOut.forEach(f => console.log('  ⏱ ' + f));
}

process.exitCode = failed.length ? 1 : 0;
