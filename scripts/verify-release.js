'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
}

function protectedPath(file) {
  const name = file.replace(/\\/g, '/');
  const parts = name.toLowerCase().split('/');
  const basename = parts[parts.length - 1];
  return parts.some(part => ['data', 'app-data', 'node_modules', 'profiles', 'browser-profiles', 'credentials',
    '.workbuddy', '.dsh-meow', '.logs', 'logs', 'shots', 'coverage', 'test-results',
    'playwright-report', 'release-artifacts'].includes(part)) ||
    /^tmp-[^/]+\//i.test(name) || /^tools\/scrcpy\//i.test(name) ||
    (/^\.env(?:\.|$)/.test(basename) && !['.env.example', '.env.sample'].includes(basename)) ||
    /^(?:id_rsa|id_ed25519|credentials\.json|cookies\.json|storage-state\.json)$/.test(basename) ||
    /\.(?:db(?:-wal|-shm)?|sqlite(?:3)?|pem|p12|pfx|key|log)$/i.test(basename) ||
    (/^[^/]+\.csv$/i.test(name));
}

function assertNoProtectedFiles(files) {
  const blocked = files.filter(protectedPath);
  if (blocked.length) throw new Error('禁止发布本机数据或凭据路径：\n' + blocked.join('\n'));
}

function verifyRelease({ tag = '', mainRef = '', syntax = true } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  if (!STABLE_VERSION.test(pkg.version)) throw new Error('package.json 必须使用稳定版本 X.Y.Z');
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
    throw new Error('package.json / package-lock.json 根版本不一致');
  }
  if (tag && tag !== 'v' + pkg.version) throw new Error('版本标签必须等于 v' + pkg.version);
  if (mainRef) git(['merge-base', '--is-ancestor', 'HEAD', mainRef]);
  const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
  assertNoProtectedFiles(tracked);
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  if (!changelog.split(/\r?\n/).some(line => line.startsWith('## [' + pkg.version + ']'))) {
    throw new Error('CHANGELOG.md 缺少版本 ' + pkg.version + ' 的记录');
  }
  let checked = 0;
  if (syntax) {
    const files = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0');
    for (const file of new Set(files)) {
      if (!/\.(?:cjs|mjs|js)$/.test(file) || !fs.existsSync(path.join(ROOT, file))) continue;
      execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { cwd: ROOT, stdio: 'pipe' });
      checked++;
    }
  }
  return { version: pkg.version, tag: 'v' + pkg.version, tracked: tracked.length, syntaxChecked: checked };
}

if (require.main === module) {
  try {
    const result = verifyRelease({
      tag: process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : '',
      mainRef: process.env.ACCOUNTHUB_RELEASE_MAIN_REF || '',
    });
    console.log('Release checks passed: ' + JSON.stringify(result));
  } catch (error) {
    console.error('Release checks failed: ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { ROOT, git, protectedPath, assertNoProtectedFiles, verifyRelease };
