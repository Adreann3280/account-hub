'use strict';
// 平台同步防重发（手工关联）
//
// 同步关系全部来自账号管理界面手工维护的关联表（GET /api/associations 维护、POST /api/distribute/sync-plan 计算）。
// 前端不发任何「查询平台」请求，也没有缓存/TTL/进度：选一次账号就向后端要一次本地计算结果。
(function () {
  const unique = values => [...new Set((values || []).filter(value => typeof value === 'string' && value))];
  const keyOf = (ids, type) => JSON.stringify([type, unique(ids).sort()]);
  function unknownPlan(ids, reason) {
    const requested = unique(ids);
    return { requestedAccountIds: requested, directAccountIds: requested.slice(), covered: [], unselectedSyncTargets: [],
      unknown: requested.map(accountId => ({ accountId, reason })), conflicts: [] };
  }
  function normalizePlan(raw, ids) {
    const requested = unique(ids), selected = new Set(requested);
    if (!raw || !Array.isArray(raw.requestedAccountIds) || keyOf(raw.requestedAccountIds, '') !== keyOf(requested, '')) throw new Error('同步计划与当前勾选不一致');
    if (!Array.isArray(raw.directAccountIds) || !Array.isArray(raw.covered)) throw new Error('同步计划格式不完整');
    const direct = unique(raw.directAccountIds);
    const covered = raw.covered.filter(row => row && selected.has(row.accountId) && selected.has(row.viaAccountId) && row.accountId !== row.viaAccountId);
    if (direct.some(id => !selected.has(id)) || direct.length + covered.length !== requested.length || new Set(direct.concat(covered.map(row => row.accountId))).size !== requested.length) throw new Error('同步计划未完整覆盖当前勾选');
    return {
      requestedAccountIds: requested, directAccountIds: direct,
      covered: covered.map(row => ({ ...row })),
      unselectedSyncTargets: (raw.unselectedSyncTargets || []).filter(row => row && !selected.has(row.accountId) && selected.has(row.viaAccountId)).map(row => ({ ...row })),
      unknown: Array.isArray(raw.unknown) ? raw.unknown.map(row => typeof row === 'string' ? { accountId: row } : { ...row, accountId: row.accountId || row.sourceAccountId || row.targetAccountId }) : [],
      conflicts: Array.isArray(raw.conflicts) ? raw.conflicts.map(row => ({ ...row })) : [],
    };
  }
  function accountLabel(accounts, id) {
    const account = accounts.find(row => row.id === id || row.accountId === id);
    if (!account) return String(id || '未知账号');
    return (account.nickname || account.displayName || account.accountName || id) + ' · ' + (account.platformName || account.platform || '未知平台');
  }
  function describe(state, accounts) {
    if (!state) return ['同步计划尚未计算'];
    if (state.loading) return ['正在计算同步计划…'];
    const plan = state.plan;
    if (!plan || !plan.requestedAccountIds.length) return ['选择账号后，按账号管理里维护的「平台同步关联关系」计算：目标账号本次不直接发送。'];
    const lines = [`已选 ${plan.requestedAccountIds.length} 个 · 直接发送 ${plan.directAccountIds.length} 个 · 按关联表跳过 ${plan.covered.length} 个`];
    plan.covered.forEach(row => lines.push(accountLabel(accounts, row.accountId) + '：已配置由 ' + accountLabel(accounts, row.viaAccountId) + ' 平台同步，本次不直接发送（尚未确认同步成功）'));
    plan.unselectedSyncTargets.forEach(row => lines.push('涉及未勾选账号：' + accountLabel(accounts, row.viaAccountId) + ' 发布后也会同步到 ' + accountLabel(accounts, row.accountId) + '。'));
    if (plan.unknown.length) lines.push('关联配置需检查：' + plan.unknown.map(row => accountLabel(accounts, row.accountId) + (row.reason ? '（' + row.reason + '）' : '')).join('、') + '。这些账号仍会直接发送。');
    (plan.conflicts || []).forEach(row => lines.push('关联配置提醒：' + (row.reason || '多个源账号会同步到同一目标，可能重复投递。')));
    if (state.error) lines.push(state.error);
    return lines;
  }
  function createManager({ request, getAccounts }) {
    function createController(onChange = () => {}) {
      let sequence = 0, controller = null, running = null;
      const state = { key: '', requestedAccountIds: [], contentType: 'video', loading: false, plan: null, error: '', at: 0, notice: '' };
      const emit = () => onChange(state);
      // 计划是纯本地计算，切换勾选直接向后端要新的；没有缓存也没有「查询平台」这一步
      function update(ids, contentType) {
        const requested = unique(ids), key = keyOf(requested, contentType);
        if (key === state.key && running) return running;
        if (key === state.key && state.plan) { emit(); return Promise.resolve(state); }
        const seq = ++sequence;
        controller?.abort(); controller = new AbortController();
        Object.assign(state, { key, requestedAccountIds: requested, contentType, loading: !!requested.length, plan: null, error: '', at: 0 }); emit();
        const current = () => seq === sequence;
        const work = (async () => {
          if (!requested.length) {
            state.plan = { requestedAccountIds: [], directAccountIds: [], covered: [], unselectedSyncTargets: [], unknown: [], conflicts: [] };
            state.loading = false; state.at = Date.now(); emit(); return state;
          }
          try {
            const result = await request('/api/distribute/sync-plan', { method: 'POST', body: JSON.stringify({ accountIds: requested, contentType }), signal: controller.signal });
            if (!current()) return state;
            state.plan = normalizePlan(result.plan, requested);
          } catch (error) {
            if (!current()) return state;
            state.plan = unknownPlan(requested, error.message);
            state.error = error.message || '同步计划计算失败，本次按直接发送处理。';
          } finally {
            if (current()) { state.loading = false; state.at = Date.now(); running = null; emit(); }
          }
          return state;
        })();
        running = work;
        work.finally(() => { if (running === work) running = null; });
        return work;
      }
      function accept(plan, ids, type) {
        if (!plan || keyOf(ids, type) !== state.key) return;
        try {
          const normalized = normalizePlan(plan, ids);
          ++sequence; controller?.abort(); running = null;
          Object.assign(state, { plan: normalized, loading: false, at: Date.now(), error: '' }); emit();
        } catch (_) { /* 与当前勾选不一致的预览计划不能替换现有计划 */ }
      }
      return { state, update, accept };
    }
    return { createController, getAccounts };
  }
  function decorateAccounts(container, state, accounts = []) {
    if (!container) return;
    container.querySelectorAll('[data-platform-sync-badge]').forEach(element => element.remove());
    if (state?.loading || !state?.plan) return;
    const plan = state.plan;
    for (const input of container.querySelectorAll('input[data-acc]')) {
      const row = plan.covered.find(item => item.accountId === input.dataset.acc);
      const unknown = plan.unknown.some(item => item.accountId === input.dataset.acc);
      if (!row && !unknown) continue;
      const badge = container.ownerDocument.createElement('small'); badge.dataset.platformSyncBadge = '';
      badge.className = 'platform-sync-badge' + (row ? ' covered' : ' unknown');
      badge.textContent = row ? '已配置由 ' + accountLabel(accounts, row.viaAccountId) + ' 同步 · 本次不直接发送' : '关联配置需检查';
      const target = input.closest('.dist-acc-item')?.querySelector('.dist-acc-copy');
      if (target) target.append(badge);
    }
  }
  // 面板不提供任何「查询」按钮：同步关系在账号管理界面手工维护，这里只展示本地计算结果。
  function createPanel(container, manager, controller, options = {}) {
    const doc = container.ownerDocument;
    container.classList.add('platform-sync-panel');
    container.innerHTML = '<div class="platform-sync-heading"><b>平台同步防重发（手工关联）</b><div class="platform-sync-actions"><button type="button" data-sync-goto>到账号管理维护关联</button></div></div><div class="platform-sync-summary" role="status" aria-live="polite"></div><details class="platform-sync-results"><summary>查看需要检查的关联配置</summary><div data-sync-results></div></details><p class="platform-sync-notice"></p>';
    container.querySelector('[data-sync-goto]').addEventListener('click', () => options.gotoAccounts?.());
    function render(state) {
      const accounts = manager.getAccounts();
      const lines = describe(state, accounts), box = container.querySelector('.platform-sync-summary');
      box.replaceChildren();
      lines.forEach((line, index) => {
        const paragraph = doc.createElement('p');
        paragraph.textContent = line;
        if (line.startsWith('涉及未勾选账号')) paragraph.className = 'platform-sync-side-effect';
        if (line.startsWith('关联配置提醒')) paragraph.className = 'platform-sync-side-effect';
        if (index === 0) paragraph.classList.add('platform-sync-totals');
        box.append(paragraph);
      });
      container.querySelector('.platform-sync-notice').textContent = '本面板只读取账号管理里的手工关联表；系统不再自动探测平台同步开关。';
      const results = container.querySelector('[data-sync-results]'), plan = state?.plan;
      results.replaceChildren();
      for (const row of plan?.unknown || []) {
        const paragraph = doc.createElement('p');
        paragraph.textContent = accountLabel(accounts, row.accountId) + '：' + (row.reason || '关联配置需检查') + '（本次仍直接发送）';
        results.append(paragraph);
      }
      for (const row of plan?.conflicts || []) {
        const paragraph = doc.createElement('p');
        paragraph.textContent = '关联配置提醒：' + (row.reason || '多个源账号会同步到同一目标，可能重复投递');
        results.append(paragraph);
      }
      if (!results.children.length) results.textContent = '当前没有需要检查的关联配置。';
    }
    render(controller.state);
    return { render };
  }
  window.PlatformSync = { createManager, createPanel, decorateAccounts, describe, accountLabel };
})();
