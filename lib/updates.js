'use strict';
// Updates use the existing Git credential helper. Tokens never enter the browser or data/.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const ROOT = path.join(__dirname, '..');
const REPOSITORY = 'Adreann3280/account-hub';
const REPOSITORY_URL = 'https://github.com/' + REPOSITORY;
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

function failure(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status });
}
function compareVersions(a, b) {
  if (!VERSION.test(a) || !VERSION.test(b)) throw failure('INVALID_VERSION', '版本号必须使用 X.Y.Z 格式');
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  return 0;
}
function validOrigin(value) {
  return [REPOSITORY_URL, REPOSITORY_URL + '.git', 'git@github.com:' + REPOSITORY + '.git',
    'git@github.com:' + REPOSITORY, 'ssh://git@github.com/' + REPOSITORY + '.git']
    .some(candidate => candidate.toLowerCase() === value.toLowerCase());
}
function latestTag(output) {
  const tags = output.split(/\r?\n/).flatMap(line => {
    const match = /^([a-f\d]{40,64})\s+refs\/tags\/v(.+)$/.exec(line);
    return match && VERSION.test(match[2]) ? [{ tag: 'v' + match[2], version: match[2], object: match[1] }] : [];
  });
  tags.sort((a, b) => compareVersions(b.version, a.version));
  return tags[0] || null;
}
function unsafePaths(output) {
  return output.split('\0').filter(Boolean).some(filename => {
    const name = filename.replace(/\\/g, '/').toLowerCase();
    return /^(data|app-data|profiles|browser-profiles|credentials|node_modules|logs|shots)(\/|$)/.test(name) ||
      /(^|\/)(\.env(?:\..+)?|id_rsa|id_ed25519)$/.test(name) && !/\.env\.(example|sample|template)$/.test(name) ||
      /\.(pem|p12|pfx|key)$/.test(name);
  });
}
function sameDirectory(left, right) {
  // Windows can report TEMP through an 8.3 alias (RUNNER~1) while Git returns its
  // long name. Native realpath expands aliases; filesystem identity additionally
  // avoids comparing different spellings, drive casing or directory junctions.
  const leftPath = path.resolve(fs.realpathSync.native(left));
  const rightPath = path.resolve(fs.realpathSync.native(right));
  const leftStat = fs.statSync(leftPath, { bigint: true });
  const rightStat = fs.statSync(rightPath, { bigint: true });
  if (!leftStat.isDirectory() || !rightStat.isDirectory()) return false;
  if (leftStat.ino !== 0n && rightStat.ino !== 0n) {
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  }
  // Some filesystems do not expose file IDs. Keep the native canonical-path
  // check in that case, rather than treating two zero IDs as equal.
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  return normalize(leftPath) === normalize(rightPath);
}
async function git(args, root) {
  try {
    const result = await execFileAsync('git', args, {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
      // A private repository must fail promptly when credentials are missing, rather than opening a prompt.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
    return result.stdout.trim();
  } catch (error) {
    // Git stderr can contain authenticated URLs. Never relay it through HTTP or logs.
    throw failure('UPDATE_GIT_FAILED', 'Git 操作失败：请检查 Git 安装、GitHub 登录权限和网络连接后重试', 502);
  }
}
function portIsOpen(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.once('connect', () => finish(true));
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED') finish(false);
      else { socket.destroy(); reject(failure('UPDATE_SERVICE_CHECK_FAILED', '无法确认本地服务是否停止，已取消更新')); }
    });
    socket.setTimeout(1500, () => {
      socket.destroy(); reject(failure('UPDATE_SERVICE_CHECK_FAILED', '检测本地服务超时，已取消更新'));
    });
  });
}
async function installDependencies(root) {
  const candidates = [process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')].filter(Boolean);
  const npmCli = candidates.find(candidate => fs.existsSync(candidate));
  if (!npmCli) throw failure('UPDATE_NPM_MISSING', '找不到 npm，请通过 npm run update 执行更新');
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [npmCli, 'ci', '--no-audit', '--no-fund'], {
      cwd: root, stdio: 'inherit', windowsHide: true,
    });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('npm ci failed')));
  });
}

function createUpdater(options = {}) {
  const root = options.root || ROOT;
  const runGit = args => (options.runGit || git)(args, root);
  const currentVersion = options.currentVersion || JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  let lastCheck = null, checking = null;
  function info() {
    return {
      ok: true, currentVersion, latestVersion: lastCheck?.version || null,
      updateAvailable: !!lastCheck?.version && compareVersions(lastCheck.version, currentVersion) > 0,
      checkedAt: lastCheck?.checkedAt || null, repository: REPOSITORY_URL,
      releaseUrl: lastCheck?.tag ? REPOSITORY_URL + '/releases/tag/' + lastCheck.tag : REPOSITORY_URL + '/releases',
      updateCommand: 'npm run update',
    };
  }
  async function assertOrigin() {
    const topLevel = await runGit(['rev-parse', '--show-toplevel']);
    if (!sameDirectory(root, topLevel)) throw failure('UPDATE_ROOT_INVALID', '项目目录必须是独立 Git 工作区根目录，已取消操作');
    const origin = await runGit(['config', '--get-all', 'remote.origin.url']);
    if (!validOrigin(origin)) throw failure('UPDATE_ORIGIN_INVALID', 'origin 必须指向 ' + REPOSITORY_URL + '，已取消操作');
  }
  async function check() {
    if (checking) return checking;
    checking = (async () => {
      await assertOrigin();
      const tag = latestTag(await runGit(['ls-remote', '--tags', '--refs', 'origin', 'refs/tags/v*']));
      if (!tag) throw failure('UPDATE_NO_RELEASE', '仓库尚未发布稳定版本标签，请稍后再检查', 404);
      lastCheck = { ...tag, checkedAt: new Date().toISOString() };
      return info();
    })();
    try { return await checking; } finally { checking = null; }
  }
  async function assertStopped() {
    const configured = Number(process.env.AH_PORT || 5178);
    if (!Number.isInteger(configured) || configured < 1 || configured > 65535) throw failure('UPDATE_PORT_INVALID', 'AH_PORT 无效，已取消更新');
    for (const port of new Set([5178, configured])) {
      if (await (options.probePort || portIsOpen)(port)) throw failure('UPDATE_SERVICE_RUNNING', '请先停止 AccountHub 服务和账号浏览器，再执行 npm run update');
    }
  }
  async function assertClean() {
    if (await runGit(['status', '--porcelain=v1', '--untracked-files=all'])) {
      throw failure('UPDATE_WORKTREE_DIRTY', '存在未提交的代码或新文件，请先提交或自行备份这些修改；更新不会覆盖它们');
    }
    if (unsafePaths(await runGit(['ls-files', '-z']))) throw failure('UPDATE_PRIVATE_FILES_TRACKED', 'Git 正在跟踪数据、凭据或运行目录，请先移出版本管理，更新已取消');
  }
  async function apply() {
    await assertOrigin();
    const branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch !== 'main') throw failure('UPDATE_BRANCH_INVALID', '请切换到 main 分支后更新（分离 HEAD 和其他分支不会自动合并）');
    await assertStopped();
    await assertClean();
    const lockPath = path.resolve(root, await runGit(['rev-parse', '--git-path', 'account-hub-update.lock']));
    let lock;
    try { lock = fs.openSync(lockPath, 'wx'); }
    catch (error) {
      if (error.code === 'EEXIST') throw failure('UPDATE_IN_PROGRESS', '另一项更新正在进行；若上次更新异常退出，请确认无更新进程后移除 .git/account-hub-update.lock');
      throw error;
    }
    try {
      fs.writeFileSync(lock, String(process.pid));
      const status = await check();
      if (!status.updateAvailable) return { ...status, updated: false };
      const target = { ...lastCheck };
      // Never force-update local tags: a changed release tag must be investigated by the owner.
      await runGit(['fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main',
        'refs/tags/' + target.tag + ':refs/tags/' + target.tag]);
      const object = await runGit(['rev-parse', 'refs/tags/' + target.tag]);
      if (object !== target.object) throw failure('UPDATE_TAG_CHANGED', '检查后版本标签发生变化，已取消更新，请重新检查');
      const commit = await runGit(['rev-parse', 'refs/tags/' + target.tag + '^{commit}']);
      try {
        await runGit(['merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main']);
        await runGit(['merge-base', '--is-ancestor', 'HEAD', commit]);
      } catch (_) { throw failure('UPDATE_NOT_FAST_FORWARD', '发布版本不在 main 上，或本地提交与发布版本分叉；请人工检查，更新不会重置代码'); }
      const manifest = JSON.parse(await runGit(['show', commit + ':package.json']));
      if (manifest.version !== target.version) throw failure('UPDATE_VERSION_MISMATCH', '发布标签与 package.json 版本不一致，已取消更新');
      if (unsafePaths(await runGit(['ls-tree', '-r', '--name-only', '-z', commit]))) {
        throw failure('UPDATE_UNSAFE_RELEASE', '发布版本包含数据、凭据或运行目录，已取消更新');
      }
      // Recheck immediately before changing files; Git also refuses overlapping edits itself.
      await assertStopped();
      await assertClean();
      await assertOrigin();
      if (await runGit(['rev-parse', '--abbrev-ref', 'HEAD']) !== branch) throw failure('UPDATE_BRANCH_CHANGED', '更新过程中分支改变，已取消更新');
      await runGit(['merge', '--ff-only', '--no-edit', commit]);
      try { await (options.install || installDependencies)(root); }
      catch (_) {
        throw failure('UPDATE_DEPENDENCIES_FAILED', '代码已更新到 ' + target.tag + '，但依赖安装失败。请保持服务停止，执行 npm ci；成功后再执行 npm start', 500);
      }
      return { ...status, updated: true, installedVersion: target.version, commit };
    } finally {
      fs.closeSync(lock);
      fs.unlinkSync(lockPath);
    }
  }
  return { info, check, apply };
}

// Reading the package version is local only. No Git process or network call runs on import.
const updater = createUpdater();
function registerRoutes(app, wrap, source = updater) {
  app.get('/api/system/version', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json(source.info()); });
  app.post('/api/system/updates/check', wrap(async (_req, res) => { res.set('Cache-Control', 'no-store'); res.json(await source.check()); }));
}
module.exports = { createUpdater, compareVersions, validOrigin, latestTag, unsafePaths, sameDirectory, portIsOpen, registerRoutes, updater, REPOSITORY_URL };
