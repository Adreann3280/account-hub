'use strict';
// 这个面板只读服务端缓存：任何同步关系查询都必须由账号管理界面发起，
// 发布页/分发页不会自动 POST 查询（一次查询要为一个账号开一次无头浏览器）。
// 这里拿到的是账号管理界面最近一次手动刷新留下的证据，没有证据按无同步处理。
(function () {
  const unique = values => [...new Set((values || []).filter(value => typeof value === 'string' && value))];
  const keyOf = (ids, type) => JSON.stringify([type, unique(ids).sort()]);
  function unknownPlan(ids, reason) {
    const requested = unique(ids);
    return { requestedAccountIds: requested, directAccountIds: requested.slice(), covered: [], unselectedSyncTargets: [], unknown: requested.map(accountId => ({ accountId, reason })) };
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
    if (!state) return ['同步关系尚未核对（请到账号管理刷新）'];
    if (state.loading) return ['正在核对所选账号的同步关系…'];
    const plan = state.plan;
    if (!plan || !plan.requestedAccountIds.length) return ['选择源账号后，将使用账号管理界面最近一次核对到的同步关系；同名账号不会被当成同步关系。'];
    const lines = [`已选 ${plan.requestedAccountIds.length} 个 · 直接发送 ${plan.directAccountIds.length} 个 · 预计平台同步 ${plan.covered.length} 个`];
    plan.covered.forEach(row => lines.push(accountLabel(accounts, row.accountId) + '：由 ' + accountLabel(accounts, row.viaAccountId) + ' 平台同步，本次不直接发送。'));
    plan.unselectedSyncTargets.forEach(row => lines.push('涉及未勾选账号：' + accountLabel(accounts, row.viaAccountId) + ' 发布后也会同步到 ' + accountLabel(accounts, row.accountId) + '。'));
    if (plan.unknown.length) lines.push('同步关系尚未验证：' + plan.unknown.map(row => accountLabel(accounts, row.accountId) + (row.reason ? '（' + row.reason + '）' : '')).join('、') + '。仍可能需要到平台手动核对，以提交时检查为准。');
    (plan.conflicts || []).forEach(row => lines.push('同步路径冲突：' + (row.reason || '请在平台调整同步开关后重新查询。')));
    if (state.error) lines.push(state.error);
    return lines;
  }
  function createManager({ request, getAccounts, now = Date.now }) {
    const records = new Map(), typedRecords = new Map();
    const queryKey = (id, type) => JSON.stringify([id, type]);
    let initial = null, available = true;
    // 只做本地缓存：没有任何自动查询、没有 TTL、没有并发去重。查询一律由账号管理
    // 界面手动触发，这里只负责把服务端已有的证据读出来并归档到 records/typedRecords。
    function ingest(rows, contentType) {
      for (const row of rows || []) if (row && typeof row.accountId === 'string') {
        records.set(row.accountId, row);
        const type = row.contentType || contentType;
        if (type) typedRecords.set(queryKey(row.accountId, type), row);
        for (const [savedType, value] of Object.entries(row.byType || {})) {
          if (!value || typeof value !== 'object') continue;
          const saved = { accountId: row.accountId, platform: row.platform, ...value, contentType: savedType };
          typedRecords.set(queryKey(row.accountId, savedType), saved);
        }
      }
    }
    function load(force = false) {
      if (force) { initial = null; available = true; }
      if (!initial) initial = request('/api/platform-sync').then(result => {
        if (!Array.isArray(result.accounts)) { available = false; return; }
        ingest(result.accounts);
      }).catch(() => { available = false; });
      return initial;
    }
    function createController(onChange = () => {}) {
      let sequence = 0, controller = null, running = null;
      const state = { key: '', requestedAccountIds: [], contentType: 'video', loading: false, plan: null, error: '', at: 0, notice: '' };
      const emit = () => onChange(state);
      function withQueryStatus(plan) {
        for (const id of plan.directAccountIds) {
          const record = typedRecords.get(queryKey(id, state.contentType));
          if (record && record.status !== 'verified' && !plan.unknown.some(row => row.accountId === id)) plan.unknown.push({ accountId: id, reason: record.reason || '尚未读到可验证的同步设置' });
        }
        return plan;
      }
      function update(ids, contentType, { force = false } = {}) {
        const requested = unique(ids), key = keyOf(requested, contentType);
        if (!force && key === state.key && running) return running;
        if (!force && key === state.key && state.plan) { emit(); return Promise.resolve(state); }
        const seq = ++sequence;
        controller?.abort(); controller = new AbortController();
        Object.assign(state, { key, requestedAccountIds: requested, contentType, loading: !!requested.length, plan: null, error: '', at: 0 }); emit();
        const current = () => seq === sequence;
        const work = (async () => {
          if (!requested.length) { state.plan = unknownPlan([], ''); state.loading = false; state.at = now(); emit(); return state; }
          await load();
          // Once an older service is identified, changing popup checkboxes is
          // synchronous again; unsupported APIs must not disrupt its workflows.
          if (!available) {
            state.error = '当前服务暂未提供同步查询，关系尚未验证。';
            state.plan = unknownPlan(requested, state.error); state.loading = false; state.at = now(); emit(); return state;
          }
          try {
            if (!current()) return state;
            const result = await request('/api/distribute/sync-plan', { method: 'POST', body: JSON.stringify({ accountIds: requested, contentType }), signal: controller.signal });
            if (!current()) return state;
            state.plan = withQueryStatus(normalizePlan(result.plan, requested));
          } catch (error) {
            if (!current()) return state;
            state.plan = unknownPlan(requested, error.message);
            state.error = error.message || '同步关系查询失败，请在平台核对。';
          } finally {
            if (current()) { state.loading = false; state.at = now(); running = null; emit(); }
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
          const normalized = withQueryStatus(normalizePlan(plan, ids));
          ++sequence; controller?.abort(); running = null;
          Object.assign(state, { plan: normalized, loading: false, at: now(), error: '' }); emit();
        } catch (_) { /* A mismatched preview cannot replace the current plan. */ }
      }
      return { state, update, accept };
    }
    return { createController, getAccounts, records, typedRecords, load };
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
      badge.textContent = row ? '由 ' + accountLabel(accounts, row.viaAccountId) + ' 平台同步 · 本次不直接发送' : '同步关系尚未验证';
      const target = input.closest('.dist-acc-item')?.querySelector('.dist-acc-copy');
      if (target) target.append(badge);
    }
  }
  // 面板不提供任何查询按钮：查询只会由账号管理界面的「刷新同步关系」发起，
  // 这里只展示服务端缓存下来的最近一次结果，并给一个跳转按钮。
  function createPanel(container, manager, controller, options = {}) {
    const doc = container.ownerDocument;
    container.classList.add('platform-sync-panel');
    container.innerHTML = '<div class="platform-sync-heading"><b>平台同步防重发</b><div class="platform-sync-actions"><button type="button" data-sync-goto>到账号管理刷新</button></div></div><div class="platform-sync-summary" role="status" aria-live="polite"></div><details class="platform-sync-results"><summary>查看账号查询结果</summary><div data-sync-results></div></details><p class="platform-sync-notice"></p>';
    container.querySelector('[data-sync-goto]').addEventListener('click', () => options.gotoAccounts?.());
    function render(state) {
      const accounts = manager.getAccounts();
      const lines = describe(state, accounts), box = container.querySelector('.platform-sync-summary');
      box.replaceChildren(); lines.forEach((line, index) => { const paragraph = doc.createElement('p'); paragraph.textContent = line; if (line.startsWith('涉及未勾选账号')) paragraph.className = 'platform-sync-side-effect'; if (index === 0) paragraph.classList.add('platform-sync-totals'); box.append(paragraph); });
      container.querySelector('.platform-sync-notice').textContent = '同步关系只在账号管理界面手动刷新时查询；发布时直接使用最近一次刷新结果。';
      const results = container.querySelector('[data-sync-results]'); results.replaceChildren();
      const labels = { verified: '已读取可验证设置', unsupported: '暂不支持自动查询', busy: '账号忙，尚未查询', unknown: '尚未核实' };
      for (const account of accounts) {
        const record = manager.typedRecords.get(JSON.stringify([account.id, state.contentType])) || manager.records.get(account.id);
        if (!record) continue;
        const paragraph = doc.createElement('p');
        const at = Date.parse(record.checkedAt || '');
        // status 可能是沿用的旧证据；attemptStatus 才是最近一次刷新真正读到的结果。
        const stale = record.attemptStatus && record.attemptStatus !== 'verified'
          ? ' · 最近一次刷新未读到' + (record.attemptReason ? '（' + record.attemptReason + '）' : '') : '';
        paragraph.textContent = accountLabel(accounts, account.id) + '：' + (labels[record.status] || '尚未核实') + (record.reason ? ' · ' + record.reason : '') + (Number.isFinite(at) ? ' · 检查于 ' + new Date(at).toLocaleString('zh-CN') : '') + stale;
        results.append(paragraph);
        for (const relation of record.relations || []) {
          const detail = doc.createElement('p'); detail.className = 'platform-sync-relation';
          detail.textContent = '→ ' + (relation.targetAccountId ? accountLabel(accounts, relation.targetAccountId) : '目标账号尚未精确匹配') + ' · ' + (relation.enabled === true ? '平台同步开关已开启' : relation.enabled === false ? '平台同步开关已关闭' : '开关状态未确认') + (relation.contentTypes?.length ? ' · ' + relation.contentTypes.map(type => ({ video: '视频', imageText: '图文', article: '文章' })[type] || type).join('、') : '');
          results.append(detail);
        }
      }
      if (!results.children.length) results.textContent = '尚无账号查询结果，请到账号管理界面刷新同步关系。';
    }
    render(controller.state);
    return { render };
  }
  window.PlatformSync = { createManager, createPanel, decorateAccounts, describe, accountLabel };
})();
