'use strict';
/**
 * 「专有外部链接平台」界面
 *
 * 只做三件事：读配置、切开关、勾选平台（勾选时后端会自动建账号）。
 * 判定逻辑全在服务端：本页不判断"能不能发"，只展示 /api/proprietary 给的字段，
 * 避免前端再实现一份口径（历史上多份口径就是各种"界面说能发、后端拦下"的来源）。
 */
(function () {
  const TYPE_LABELS = { video: '视频', imageText: '图文', article: '文章' };
  const el = (id) => document.getElementById(id);
  const embedded = !!document.querySelector('#view-accounts #ppPlatforms');
  let state = null;
  let busy = false;

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function api(url, options) {
    const res = await fetch(url, Object.assign({ headers: { 'Content-Type': 'application/json' } }, options));
    let body = null;
    try { body = await res.json(); } catch (_) { body = null; }
    if (!res.ok || !body || body.ok === false) {
      throw new Error((body && body.error) || ('请求失败（HTTP ' + res.status + '）'));
    }
    return body;
  }

  let toastTimer = null;
  function toast(message, bad) {
    if (embedded) { window.toast(message, bad ? 'err' : 'ok'); return; }
    const box = el('ppToast');
    box.textContent = message;
    box.classList.toggle('bad', !!bad);
    box.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove('show'), 3200);
  }

  function setGlobalState() {
    const on = !!(state && state.enabled);
    el('ppGlobalState').textContent = on ? '总开关：开启' : '总开关：关闭';
    el('ppGlobalState').className = 'pill ' + (on ? 'pill-ok' : 'pill-gray');
    el('ppSwitchState').textContent = on ? '开启' : '关闭';
    el('ppSwitchState').className = 'pill ' + (on ? 'pill-ok' : 'pill-gray');
    el('ppSwitch').checked = on;
  }

  /** 平台卡：所有文案都来自 /api/proprietary，前端不猜能力 */
  function platformCard(row) {
    const types = (row.contentTypes || []).map((t) => TYPE_LABELS[t] || t).join(' / ') || '无';
    const cred = row.credential || {};
    const credOk = row.connected;
    const badges = [
      row.engine ? `<span class="tool-badge">${esc(row.engine)}</span>` : '',
      credOk
        ? '<span class="tool-badge ok">已接入</span>'
        : '<span class="tool-badge warn">未接入</span>',
    ].filter(Boolean).join('');

    const credText = row.engine === 'xccqc-api'
      ? (cred.hasEmail && cred.hasPassword
        ? `邮箱密码已配置${cred.hasToken ? ' · token 有效' : ' · token 待刷新'}`
        : '缺少邮箱/密码（data/xccqc.json）')
      : (row.account ? '已绑定账号' : '未配置');

    const links = (row.links || []).map((item) => {
      const external = /^https?:/i.test(item.url);
      return `<a class="btn btn-sm btn-ghost" href="${esc(item.url)}"${external ? ' target="_blank" rel="noopener"' : ''}>${esc(item.label)}</a>`;
    }).join('');

    const alerts = [];
    if (!credOk) {
      alerts.push(`<div class="pp-alert bad">平台凭据未就绪：${row.engine === 'xccqc-api'
        ? '先在 data/xccqc.json 写入后台邮箱与密码，再点「接入并创建账号」。'
        : '请先完成平台接入。'}</div>`);
    }
    if (row.proprietaryEnabled && state && !state.enabled) {
      alerts.push('<div class="pp-alert">平台已勾选，但总开关关着，当前不会出现在分发列表。</div>');
    }
    if (row.proprietaryEnabled && credOk && state && state.enabled) {
      alerts.push('<div class="pp-alert ok">已参与一键分发：会与其他大众平台一起出现在目标账号列表。</div>');
    }

    return `
      <div class="tool-card" data-platform="${esc(row.id)}">
        <h3>${esc(row.name)} ${badges}</h3>
        <p class="pp-role">${esc(row.role || '')}</p>
        <div class="pp-meta">
          <div class="pp-meta-row"><b>内容能力</b><span>${esc(types)}</span></div>
          <div class="pp-meta-row"><b>绑定账号</b><span>${row.account ? esc(row.account.name) : '未创建（勾选时自动创建）'}</span></div>
          <div class="pp-meta-row"><b>凭据</b><span>${esc(credText)}</span></div>
          <div class="pp-meta-row"><b>后台入口</b><span>${esc(row.entryUrl || row.homeUrl || '—')}</span></div>
        </div>
        ${alerts.join('')}
        <div class="pp-links">
          <label class="pp-check${row.proprietaryEnabled ? ' on' : ''}">
            <input type="checkbox" data-pp-enable="${esc(row.id)}"${row.proprietaryEnabled ? ' checked' : ''} />
            <span>参与一键分发</span>
          </label>
          ${row.account ? '' : `<button class="btn btn-sm btn-ghost" type="button" data-pp-connect="${esc(row.id)}">接入并创建账号</button>`}
        </div>
        ${links ? `<div class="pp-links">${links}</div>` : ''}
      </div>`;
  }

  function render() {
    if (!state) return;
    setGlobalState();
    const rows = state.platforms || [];
    el('ppPlatformCount').textContent = `${rows.filter((r) => r.proprietaryEnabled).length} / ${rows.length} 已勾选`;
    el('ppPlatforms').innerHTML = rows.length
      ? rows.map(platformCard).join('')
      : '<div class="pp-empty">platforms.js 里还没有标记 proprietary 的平台</div>';
    bindRowEvents();
  }

  function bindRowEvents() {
    document.querySelectorAll('[data-pp-enable]').forEach((input) => {
      input.addEventListener('change', () => togglePlatform(input.dataset.ppEnable, input.checked, input));
    });
    document.querySelectorAll('[data-pp-connect]').forEach((button) => {
      button.addEventListener('click', () => connectPlatform(button.dataset.ppConnect, button));
    });
  }

  async function togglePlatform(id, next, input) {
    if (busy) return;
    busy = true;
    input.disabled = true;
    try {
      const result = await api('/api/proprietary/' + encodeURIComponent(id) + '/enable', {
        method: 'POST',
        body: JSON.stringify({ enabled: !!next }),
      });
      state = result;
      render();
      window.dispatchEvent(new Event('proprietarychange'));
      const name = (result.platforms || []).find((p) => p.id === id);
      toast(next
        ? `${name ? name.name : id} 已参与一键分发`
        : `${name ? name.name : id} 已退出分发列表`);
    } catch (error) {
      input.checked = !next; // 失败要回滚视觉状态，否则用户会以为改成功了
      input.disabled = false;
      toast(error.message, true);
    } finally {
      busy = false;
    }
  }

  async function connectPlatform(id, button) {
    if (busy) return;
    busy = true;
    const old = button.textContent;
    button.disabled = true;
    button.textContent = '接入中…';
    try {
      state = await api('/api/proprietary/' + encodeURIComponent(id) + '/connect', { method: 'POST' });
      render();
      window.dispatchEvent(new Event('proprietarychange'));
      toast('已接入：账号条目已就绪');
    } catch (error) {
      button.disabled = false;
      button.textContent = old;
      toast(error.message, true);
    } finally {
      busy = false;
    }
  }

  async function toggleGlobal(next) {
    if (busy) return;
    busy = true;
    const box = el('ppSwitch');
    box.disabled = true;
    try {
      state = await api('/api/proprietary/settings', {
        method: 'POST',
        body: JSON.stringify({ enabled: !!next }),
      });
      render();
      window.dispatchEvent(new Event('proprietarychange'));
      toast(next ? '已开启：专有平台可参与一键分发' : '已关闭：专有平台已从分发列表隐藏');
    } catch (error) {
      box.checked = !next;
      toast(error.message, true);
    } finally {
      box.disabled = false;
      busy = false;
    }
  }

  async function load() {
    el('ppPlatforms').innerHTML = '<div class="pp-empty">正在加载平台…</div>';
    try {
      state = await api('/api/proprietary');
      render();
    } catch (error) {
      el('ppPlatforms').innerHTML = `<div class="pp-empty">读取失败：${esc(error.message)}</div>`;
      el('ppSwitchState').textContent = '读取失败';
      el('ppSwitchState').className = 'pill pill-bad';
    }
  }

  el('ppSwitch').addEventListener('change', (e) => toggleGlobal(e.currentTarget.checked));
  el('ppRefresh').addEventListener('click', load);
  window.ProprietaryAccounts = { load };
  if (!embedded) load();
})();
