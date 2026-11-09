'use strict';

(function () {
  const panel = document.querySelector('#updatePanel');
  if (!panel) return;
  const current = panel.querySelector('#updateCurrentVersion');
  const latest = panel.querySelector('#updateLatestVersion');
  const checked = panel.querySelector('#updateCheckedAt');
  const status = panel.querySelector('#updateStatus');
  const checkButton = panel.querySelector('#btnCheckUpdates');
  const releaseLink = panel.querySelector('#updateReleaseLink');
  const sidebar = document.querySelector('#sidebarVersion');
  let checking = false;
  let revision = 0;

  function render(result) {
    current.textContent = result.currentVersion ? 'v' + result.currentVersion : '未知';
    if (sidebar) sidebar.textContent = '版本 ' + current.textContent;
    latest.textContent = result.latestVersion ? 'v' + result.latestVersion : '尚未检查';
    const date = result.checkedAt && new Date(result.checkedAt);
    checked.textContent = date && Number.isFinite(date.getTime())
      ? date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—';
    status.dataset.kind = result.updateAvailable ? 'available' : '';
    status.textContent = result.updateAvailable
      ? '发现新版本 v' + result.latestVersion + '。请先查看版本说明，再按下方步骤更新。'
      : result.checkedAt ? '当前已是最新正式版本，或本机版本更新。' : '点击「检查更新」获取最新正式版本。';
    // The release destination must stay on this project's GitHub Releases page.
    const validLink = typeof result.releaseUrl === 'string' &&
      /^https:\/\/github\.com\/Adreann3280\/account-hub\/releases(?:\/tag\/v\d+\.\d+\.\d+)?$/.test(result.releaseUrl);
    releaseLink.classList.toggle('hidden', !validLink);
    if (validLink) releaseLink.href = result.releaseUrl;
    else releaseLink.removeAttribute('href');
  }

  async function request(check) {
    const response = await fetch(check ? '/api/system/updates/check' : '/api/system/version', {
      method: check ? 'POST' : 'GET',
      cache: 'no-store',
      ...(check ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
      signal: AbortSignal.timeout(check ? 45000 : 10000),
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 404 && !result.code) throw new Error('版本服务尚未加载，请重启 AccountHub 后重试。');
    if (!response.ok || result.ok === false) throw new Error(result.error || '无法获取版本信息，请稍后重试。');
    if (typeof result.currentVersion !== 'string') throw new Error('版本服务尚未就绪，请重启 AccountHub 后重试。');
    return result;
  }

  function showError(error) {
    status.dataset.kind = 'error';
    status.textContent = error.name === 'TimeoutError' || error.name === 'AbortError'
      ? '读取版本信息超时，请检查网络和本机 GitHub 登录状态后重试。'
      : error.message;
  }

  checkButton.addEventListener('click', async function () {
    if (checking) return;
    checking = true;
    revision++;
    checkButton.disabled = true;
    checkButton.textContent = '正在检查…';
    panel.setAttribute('aria-busy', 'true');
    status.dataset.kind = '';
    status.textContent = '正在检查 GitHub 正式版本…';
    try { render(await request(true)); }
    catch (error) { showError(error); }
    finally {
      checking = false;
      checkButton.disabled = false;
      checkButton.textContent = '检查更新';
      panel.setAttribute('aria-busy', 'false');
    }
  });

  // Reading the local version at boot never initiates a remote update check.
  const startedRevision = revision;
  request(false).then(result => {
    if (startedRevision === revision) render(result);
  }).catch(error => {
    if (startedRevision !== revision) return;
    current.textContent = '暂不可用';
    showError(error);
  });
}());
