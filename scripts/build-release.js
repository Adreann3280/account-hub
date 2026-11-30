'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { ROOT, git, assertNoProtectedFiles, verifyRelease } = require('./verify-release');

/**
 * 拒绝打包"有未纳入 Git 的新文件"的工作区。
 *
 * 为什么必须拦：git archive 只打 HEAD 里的**已跟踪**文件，而 git diff --exit-code 也只看得见
 * 已跟踪文件的改动。于是最坏的情况是无声的：新模块（比如 lib/xccqc-live-page.js）没 add，
 * 依赖它的路由提交了，打出来的包里缺这个文件 —— 打包成功、校验通过、装到机器上 server.js
 * require 时报 ENOENT 直接起不来。让打包在这里失败，比让线上启动失败便宜得多。
 */
function assertNoUntrackedFiles() {
  const untracked = git(['ls-files', '--others', '--exclude-standard'])
    .split('\n').map((line) => line.trim()).filter(Boolean);
  if (!untracked.length) return 0;
  throw new Error('有未纳入 Git 的文件，打出的包会缺它们（require 时 ENOENT 直接启动崩溃）。' +
    '请先 git add 或确认不需要后清理：\n' + untracked.map((file) => '  ' + file).join('\n'));
}

function buildRelease(outputDir) {
  const { version, tag } = verifyRelease({
    tag: process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : '',
    mainRef: process.env.ACCOUNTHUB_RELEASE_MAIN_REF || '',
    syntax: false,
  });
  // git archive reads HEAD, so refuse to silently omit local tracked changes.
  git(['diff', '--exit-code', '--quiet', 'HEAD', '--']);
  // 已跟踪文件的改动上面已经拦了；这里拦"压根没进 Git 的新文件"
  assertNoUntrackedFiles();
  const committedPackage = JSON.parse(git(['show', 'HEAD:package.json']));
  if (committedPackage.version !== version) throw new Error('请先提交版本号变更再打包');
  assertNoProtectedFiles(git(['ls-tree', '-r', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean));

  const repository = process.env.GITHUB_REPOSITORY || 'Adreann3280/account-hub';
  if (repository !== 'Adreann3280/account-hub') throw new Error('发布仓库必须为 Adreann3280/account-hub');
  const dir = path.resolve(outputDir || path.join(os.tmpdir(), 'account-hub-release-' + version));
  // Refuse output into data/ or the working tree; artifacts never enter application data.
  const relative = path.relative(ROOT, dir);
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('发布产物目录必须位于项目目录之外');
  }
  fs.mkdirSync(dir, { recursive: true });
  const name = 'account-hub-' + tag + '-source.zip';
  const archivePath = path.join(dir, name);
  execFileSync('git', ['archive', '--format=zip', '--prefix=account-hub-' + tag + '/',
    '--output=' + archivePath, 'HEAD'], { cwd: ROOT, stdio: 'pipe' });
  const sha256 = createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  const manifest = {
    schemaVersion: 1, version, tag, repository, commit: git(['rev-parse', 'HEAD']),
    publishedAt: new Date().toISOString(), minimumNode: '24',
    archive: {
      name, url: 'https://github.com/' + repository + '/releases/download/' + tag + '/' + name,
      sha256, bytes: fs.statSync(archivePath).size,
    },
  };
  fs.writeFileSync(path.join(dir, 'update.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), sha256 + '  ' + name + '\n');
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const start = changelog.indexOf('## [' + version + ']');
  const end = changelog.indexOf('\n## [', start + 1);
  const notes = changelog.slice(start, end === -1 ? undefined : end).trim();
  fs.writeFileSync(path.join(dir, 'release-notes.md'), notes + '\n\n' +
    '源码包仅包含 Git 跟踪文件。私有仓库下载和更新需要 GitHub 仓库访问权限。\n' +
    '安装或更新前停止 AccountHub 服务；解压包首次使用请安装 Node.js 24、运行 npm ci 和 npm start。\n');
  return { outputDirectory: dir, archive: name, version, sha256 };
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--output')) {
      throw new Error('用法：node scripts/build-release.js [--output 项目外的目录]');
    }
    console.log('Release artifacts ready: ' + JSON.stringify(buildRelease(args[1])));
  } catch (error) {
    console.error('Release build failed: ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { buildRelease, assertNoUntrackedFiles };
