'use strict';

(function () {
  const panel = document.querySelector('#storageCleanupPanel');
  if (!panel) return;
  const $ = selector => panel.querySelector(selector);
  const enabled = $('#storageCleanupEnabled');
  const run = $('#storageCleanupRun');
  const status = $('#storageCleanupStatus');
  let snapshot = null, action = false, loading = false, error = '', revision = 0, pendingEnabled, refreshedAt = 0;

  const bytes = value => {
    const n = Math.max(0, Number(value) || 0);
    if (n < 1000) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let amount = n / 1000, i = 0;
    while (amount >= 1000 && i < units.length - 1) { amount /= 1000; i++; }
    return amount.toFixed(amount >= 100 ? 0 : amount >= 10 ? 1 : 2) + ' ' + units[i];
  };
  const time = value => {
    const date = new Date(value);
    return value && Number.isFinite(date.getTime())
      ? date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  };
  const count = value => Math.max(0, Number(value) || 0);

  function render() {
    const busy = action || !!snapshot?.running;
    enabled.disabled = busy || !snapshot;
    run.disabled = busy || (!snapshot && !error);
    run.textContent = busy ? '正在检查…' : !snapshot && error ? '重新读取' : '立即检查';
    panel.setAttribute('aria-busy', String(busy));
    status.classList.toggle('is-error', !!error);
    if (snapshot) {
      enabled.checked = typeof pendingEnabled === 'boolean' ? pendingEnabled : snapshot.enabled !== false;
      const interval = count(snapshot.policy?.intervalHours) || 1;
      $('#storageCleanupSchedule').textContent = snapshot.enabled !== false
        ? `每 ${interval} 小时检查，自动释放未使用副本占用的空间。`
        : '自动清理已暂停，仍可手动检查并按相同规则清理。';
      const grace = count(snapshot.policy?.duplicateGraceMinutes) || 10;
      const retention = count(snapshot.policy?.orphanRetentionHours) || 24;
      $('#storageCleanupRules').textContent = `自动清理 ${grace} 分钟前且内容完全相同的未使用副本，以及 ${retention} 小时前的未使用素材。草稿、任务和素材箱仍在使用的文件保留；预览临时文件结束后自动删除。`;
      const usage = snapshot.usage;
      $('#storageCleanupUsage').textContent = usage ? `${bytes(usage.bytes)} · ${count(usage.files)} 个文件` : '等待检查';
      const totals = snapshot.totals || {};
      $('#storageCleanupFreed').textContent = `${bytes(totals.freedBytes)} · ${count(totals.deletedFiles)} 个文件`;
    }
    if (error) { status.textContent = error; return; }
    if (busy) { status.textContent = '正在核对文件内容与使用记录，完成后自动更新清理结果…'; return; }
    const last = snapshot?.lastRun;
    if (!last) {
      status.textContent = snapshot ? '尚未执行清理；首次检查会核对文件是否仍被使用。' : '正在读取清理状态…';
      return;
    }
    const when = time(last.at);
    const prefix = when ? `最近检查 ${when}：` : '最近检查：';
    if (last.skipped) {
      status.textContent = prefix + (last.reason || '当前有素材或任务正在处理，本次暂缓清理，稍后自动重试。');
      return;
    }
    const failures = Array.isArray(last.errors) ? last.errors.length : count(last.errors);
    status.textContent = prefix + `清理 ${count(last.deletedFiles)} 个文件，释放 ${bytes(last.freedBytes)}` +
      (failures ? `；${failures} 个文件暂未清理，稍后将重试。` : '。');
  }

  async function request(method = 'GET', desiredEnabled) {
    const startedRevision = revision;
    const response = await fetch('/api/storage/cleanup' + (method === 'POST' ? '/run' : ''), {
      method,
      ...(method === 'PATCH' || method === 'POST' ? {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(method === 'PATCH' ? { enabled: desiredEnabled } : {}),
      } : {}),
      signal: AbortSignal.timeout(method === 'POST' ? 150000 : 15000),
    });
    if (response.status === 404) throw new Error('自动清理服务尚未加载，请重启 AccountHub 后重试。');
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok === false) throw new Error(result.error || '无法读取清理状态，请稍后重试。');
    // Older services may return a generic object. Keep destructive controls unavailable.
    if (typeof result.enabled !== 'boolean') throw new Error('自动清理服务尚未就绪，请重启 AccountHub 后重试。');
    if (method === 'GET' && startedRevision !== revision) return;
    snapshot = result;
    error = '';
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    try { await request(); }
    catch (e) { error = e.name === 'TimeoutError' ? '读取清理状态超时，请稍后重试。' : e.message; }
    finally { loading = false; refreshedAt = Date.now(); render(); }
  }

  async function update(method, desiredEnabled) {
    if (action || snapshot?.running) return;
    if (!snapshot) return refresh();
    action = true;
    pendingEnabled = method === 'PATCH' ? desiredEnabled : undefined;
    revision++;
    error = '';
    render();
    try { await request(method, desiredEnabled); }
    catch (e) { error = e.name === 'TimeoutError' ? '清理检查仍在处理或请求已超时，请稍后重新读取状态。' : e.message; }
    finally { revision++; action = false; pendingEnabled = undefined; render(); }
  }

  enabled.addEventListener('change', () => update('PATCH', enabled.checked));
  run.addEventListener('click', () => update('POST'));
  document.addEventListener('accounthub:inbox-loaded', () => { if (!action) refresh(); });
  document.querySelector('[data-view="inbox"]')?.addEventListener('click', () => { if (!action) refresh(); });
  const timer = setInterval(() => {
    const inbox = document.querySelector('#view-inbox');
    if (!document.hidden && inbox && !inbox.classList.contains('hidden') &&
        (action || snapshot?.running || Date.now() - refreshedAt >= 30000)) refresh();
  }, 3000);
  window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
  render();
  refresh();
})();
