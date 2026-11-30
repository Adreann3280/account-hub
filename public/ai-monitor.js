'use strict';
(function () {
  const $ = id => document.getElementById(id);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const labels = { pending: '待执行', queued: '排队中', running: '执行中', failed: '失败', need_confirm: '待核对', success: '执行完成', paused: '已暂停', blocked: '受阻', skipped: '已跳过', scheduled: '已定时' };
  const AGENT_COMMAND = 'node scripts/ai-monitor-agent.js watch';
  let active = false;
  let timer;
  let loading = false;
  let editing = false;
  let acting = false;
  let provider = 'api';
  let apiDirty = false;
  let snapshot = { settings: {}, tasks: [], pending: [], reports: [] };
  function message(text) { $('aiMonitorStatus').textContent = text; }
  async function api(url, body) {
    const response = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok || data.ok === false) throw Error(data.error || '请求失败');
    return data;
  }
  const providerOf = settings => (settings && settings.provider === 'agent' ? 'agent' : 'api');
  function currentProvider() {
    const checked = document.querySelector('input[name="aiMonitorProvider"]:checked');
    return checked && checked.value === 'agent' ? 'agent' : 'api';
  }
  function clock(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    return isNaN(date.getTime()) ? '' : date.toLocaleTimeString('zh-CN', { hour12: false });
  }
  function stamp(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    return isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN');
  }
  function waited(seconds) {
    const total = Number(seconds);
    if (!isFinite(total) || total < 0) return '';
    if (total < 60) return '已等 ' + Math.max(1, Math.round(total)) + ' 秒';
    if (total < 3600) return '已等 ' + Math.floor(total / 60) + ' 分钟';
    return '已等 ' + Math.floor(total / 3600) + ' 小时';
  }
  function agentState(settings) {
    if (!settings.agentLastSeen) return '尚未检测到 Agent 在听（服务重启后需重新启动 watcher）';
    const seen = new Date(settings.agentLastSeen);
    if (isNaN(seen.getTime())) return '尚未检测到 Agent 在听（服务重启后需重新启动 watcher）';
    const idleMinutes = Math.floor((Date.now() - seen.getTime()) / 60000);
    return '已接入（上次心跳 ' + clock(settings.agentLastSeen) + '）' + (idleMinutes >= 3 ? ' · 已 ' + idleMinutes + ' 分钟未收到心跳，可能已断开' : '');
  }
  function applyProvider(value, settings) {
    provider = value === 'agent' ? 'agent' : 'api';
    const isAgent = provider === 'agent';
    const apiRadio = $('aiMonitorProviderApi');
    const agentRadio = $('aiMonitorProviderAgent');
    if (apiRadio) apiRadio.checked = !isAgent;
    if (agentRadio) agentRadio.checked = isAgent;
    const apiFields = $('aiMonitorApiFields');
    if (apiFields) { if (isAgent) apiFields.setAttribute('hidden', ''); else apiFields.removeAttribute('hidden'); }
    const agentBox = $('aiMonitorAgentBox');
    if (agentBox) { if (isAgent) agentBox.removeAttribute('hidden'); else agentBox.setAttribute('hidden', ''); }
    [$('aiMonitorUrl'), $('aiMonitorModel')].forEach(input => {
      if (!input) return;
      if (isAgent) input.removeAttribute('required'); else input.setAttribute('required', '');
    });
    const hint = $('aiMonitorEnabledHint');
    if (hint) hint.textContent = isAgent
      ? '开启后每分钟检查最近任务，新增异常自动进入待处理工单队列；Agent 领单解析后把诊断写回本页，发布动作仍由一键分发决定。'
      : '开启后每分钟检查最近任务，每次分析一个新增异常。任务步骤和错误信息会发送至你配置的模型服务。';
    const stateLine = $('aiMonitorAgentState');
    if (stateLine) {
      stateLine.textContent = agentState(settings || {});
      stateLine.classList.toggle('is-online', !!(settings && settings.agentLastSeen));
    }
  }
  function statusText(settings) {
    const enabled = settings.enabled ? '后台异常监控已开启' : '后台异常监控已关闭';
    if (provider === 'agent') {
      const count = Number.isFinite(Number(settings.pendingCount)) ? Number(settings.pendingCount) : (snapshot.pending || []).length;
      const seen = settings.agentLastSeen ? '上次心跳 ' + clock(settings.agentLastSeen) : '未检测到 Agent';
      return '本机 Agent 模式 · 待处理 ' + count + ' 单 · ' + seen + ' · ' + enabled + (settings.lastError ? ' · ' + settings.lastError : '');
    }
    return (settings.configured ? '模型已配置' : '等待配置模型') + ' · ' + enabled + (settings.busy ? ' · 正在分析' : '') + (settings.lastCheckedAt ? ' · 上次检查 ' + stamp(settings.lastCheckedAt) : '') + (settings.lastError ? ' · ' + settings.lastError : '');
  }
  function renderTasks(settings) {
    const tasks = snapshot.tasks || [];
    if (!tasks.length) { $('aiMonitorTasks').innerHTML = '<p class="card-sub">暂无发布任务，可前往一键分发创建。</p>'; return; }
    const busy = settings.busy || acting;
    const blocked = provider === 'agent' ? busy : (!settings.configured || busy);
    $('aiMonitorTasks').innerHTML = '<table><thead><tr><th>内容 / 账号</th><th>执行状态</th><th>当前步骤与说明</th><th>操作</th></tr></thead><tbody>' + tasks.map(task => {
      const ticket = task.requestId ? '<br><small class="ai-monitor-ticket">工单 ' + escape(task.requestId) + '</small>' : '';
      return '<tr><td>' + escape(task.title || task.jobId) + '<br><small>' + escape(task.accountId) + ' · ' + escape(task.contentType) + '</small></td><td>' + escape(labels[task.status] || task.status) + '<br>' + escape(task.platformStatus) + '</td><td>' + escape(task.step) + '<br>' + escape(task.message) + ticket + '</td><td><button class="btn btn-sm btn-ghost" data-job="' + escape(task.jobId) + '" data-account="' + escape(task.accountId) + '" ' + (blocked ? 'disabled' : '') + '>' + (provider === 'agent' ? '交给 Agent' : 'AI 分析') + '</button></td></tr>';
    }).join('') + '</tbody></table>';
  }
  function renderPending() {
    const box = $('aiMonitorPending');
    if (!box) return;
    const pending = snapshot.pending || [];
    if (!pending.length) { box.innerHTML = '<p class="card-sub">暂无待处理工单，异常任务会自动入队。</p>'; return; }
    box.innerHTML = '<table><thead><tr><th>工单号</th><th>内容 / 账号</th><th>平台</th><th>状态</th><th>时间</th></tr></thead><tbody>' + pending.map(item => {
      const state = (item.status === 'claimed' ? '已领取' : '待处理') + (waited(item.ageSec) ? ' · ' + waited(item.ageSec) : '');
      return '<tr><td><code>' + escape(item.id) + '</code><button class="btn btn-sm btn-ghost" type="button" data-copy-request="' + escape(item.id) + '">复制工单号</button></td><td>' + escape(item.title || item.jobId) + '<br><small>' + escape(item.accountId) + '</small></td><td>' + escape(item.platformName || item.platform) + '</td><td>' + escape(state) + '</td><td>' + escape(stamp(item.createdAt)) + '</td></tr>';
    }).join('') + '</tbody></table>';
  }
  function renderReports() {
    const list = $('aiMonitorReports');
    const reports = snapshot.reports || [];
    list.replaceChildren();
    if (!reports.length) { list.textContent = '诊断结果将在这里显示。'; return; }
    for (const report of reports) {
      const fromAgent = report.source === 'agent';
      const article = document.createElement('article');
      article.className = 'ai-monitor-report';
      article.dataset.source = fromAgent ? 'agent' : 'api';
      const head = document.createElement('div');
      head.className = 'ai-monitor-report-head';
      const title = document.createElement('h3');
      // 时间与账号拆成两个 span：flex 布局下各自不可断行，窄屏要么同行、要么整块换行，
      // 不会把「18:31:10 · acc_x」从中间拆开（单段文字在 flex item 里照样会被折断）
      const when = document.createElement('span');
      when.textContent = stamp(report.at);
      const who = document.createElement('span');
      who.textContent = '· ' + (report.accountId || report.jobId || '');
      title.append(when, who);
      const badge = document.createElement('span');
      badge.className = 'ai-monitor-source';
      badge.textContent = fromAgent ? '本机 Agent' : '模型';
      head.append(title, badge);
      article.append(head);
      // 后端未命中的结构化字段会给 false / null，统一按空处理，别渲染出「需核对 false」
      const textOf = value => (value === null || value === undefined || value === false || value === true ? '' : String(value).trim());
      const rows = [['结论', report.verdict], ['可能原因', report.cause], ['下一步', report.next]]
        .filter(row => textOf(row[1]));
      // needsCheck 是布尔：true 才渲染（否则 false/null 会被 textOf 吞成空，这行永远不会出现）
      if (report.needsCheck === true) rows.push(['需核对', '需人工核对']);
      const raw = String(report.text ?? '').trim();
      if (rows.length) {
        const dl = document.createElement('dl');
        dl.className = 'ai-monitor-report-fields';
        for (const [label, value] of rows) {
          const dt = document.createElement('dt');
          dt.textContent = label;
          const dd = document.createElement('dd');
          dd.textContent = textOf(value);
          dl.append(dt, dd);
        }
        article.append(dl);
        if (raw) {
          // 结构化字段可读但会丢细节，原文折叠保留作为证据
          const details = document.createElement('details');
          details.className = 'ai-monitor-raw';
          const summary = document.createElement('summary');
          summary.textContent = '原始诊断文本';
          const content = document.createElement('pre');
          content.textContent = report.text;
          details.append(summary, content);
          article.append(details);
        }
      } else {
        const content = document.createElement('pre');
        content.textContent = raw || '（暂无诊断正文）';
        article.append(content);
      }
      list.append(article);
    }
  }
  async function load() {
    if (loading) return;
    loading = true;
    try {
      const data = await api('/api/ai-monitor/status');
      const settings = data.settings || {};
      snapshot = { settings, tasks: data.tasks || [], pending: data.pending || [], reports: data.reports || [] };
      if (!editing) {
        applyProvider(providerOf(settings), settings);
        $('aiMonitorUrl').value = settings.baseUrl || '';
        $('aiMonitorModel').value = settings.model || '';
        $('aiMonitorEnabled').checked = !!settings.enabled;
        $('aiMonitorKey').placeholder = settings.hasApiKey ? '已保存，留空沿用' : '输入密钥，本机模型可留空';
      } else {
        applyProvider(provider, settings);
      }
      if (!acting) message(statusText(settings));
      renderTasks(settings);
      renderPending();
      renderReports();
    } catch (error) { message(error.message); }
    finally { loading = false; }
  }
  async function perform(action, pending) {
    if (acting) return;
    acting = true;
    message(pending);
    $('aiMonitorForm').querySelectorAll('button').forEach(button => { button.disabled = true; });
    try { await action(); }
    catch (error) { message(error.message); }
    finally {
      acting = false;
      $('aiMonitorForm').querySelectorAll('button').forEach(button => { button.disabled = false; });
    }
  }
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch (error) { /* 降级到 execCommand */ }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      const done = document.execCommand && document.execCommand('copy');
      area.remove();
      return !!done;
    } catch (error) { return false; }
  }
  function flash(button, text) {
    if (!button) return;
    const original = button.textContent;
    button.textContent = text;
    setTimeout(() => { button.textContent = original; }, 1200);
  }
  document.querySelectorAll('input[name="aiMonitorProvider"]').forEach(input => input.addEventListener('change', () => {
    applyProvider(currentProvider(), snapshot.settings || {});
    renderTasks(snapshot.settings || {});
  }));
  // 只有用户真在接口字段里敲过字，保存时才回写 baseUrl/model；否则 agent 模式不带上它们，避免把已存配置写空
  [$('aiMonitorUrl'), $('aiMonitorModel')].forEach(input => input.addEventListener('input', () => { apiDirty = true; }));
  $('aiMonitorForm').addEventListener('input', () => { editing = true; });
  $('aiMonitorForm').addEventListener('submit', event => {
    event.preventDefault();
    const mode = currentProvider();
    perform(async () => {
      const body = { provider: mode, apiKey: $('aiMonitorKey').value, clearApiKey: $('aiMonitorClearKey').checked, enabled: $('aiMonitorEnabled').checked };
      if (mode !== 'agent' || apiDirty) {
        body.baseUrl = $('aiMonitorUrl').value.trim();
        body.model = $('aiMonitorModel').value.trim();
      }
      await api('/api/ai-monitor/settings', body);
      $('aiMonitorKey').value = '';
      $('aiMonitorClearKey').checked = false;
      editing = false;
      apiDirty = false;
      await load();
      message('配置已保存，后台监控按当前开关运行。');
    }, '正在保存…');
  });
  $('aiMonitorTest').addEventListener('click', () => perform(async () => {
    const data = await api('/api/ai-monitor/test', {});
    message(data.provider === 'agent' ? data.text : '连接成功 · ' + data.text);
  }, provider === 'agent' ? '正在检查本机 Agent 状态…' : '正在测试已保存的模型连接…'));
  $('aiMonitorCopyCommand').addEventListener('click', async event => {
    const button = event.currentTarget;
    const command = ($('aiMonitorAgentCommand') || {}).textContent || AGENT_COMMAND;
    flash(button, (await copyText(command.trim())) ? '已复制' : '复制失败，请手动选择');
  });
  $('aiMonitorPending').addEventListener('click', async event => {
    const target = event.target.closest('[data-copy-request]');
    if (!target) return;
    flash(target, (await copyText(target.dataset.copyRequest)) ? '已复制' : '复制失败，请手动选择');
  });
  $('aiMonitorRefresh').addEventListener('click', load);
  $('aiMonitorDistribute').addEventListener('click', () => document.querySelector('[data-view="distribute"]').click());
  $('aiMonitorTasks').addEventListener('click', event => {
    const button = event.target.closest('[data-job]');
    if (!button || button.disabled) return;
    const mode = provider;
    perform(async () => {
      const data = await api('/api/ai-monitor/analyze', { jobId: button.dataset.job, accountId: button.dataset.account });
      await load();
      if (mode === 'agent') message(data.requestId ? '已交给本机 Agent（工单 ' + data.requestId + '），诊断回写后自动显示。' : '已交给本机 Agent，诊断回写后自动显示。');
      else message('AI 诊断已完成，建议见诊断记录。');
    }, mode === 'agent' ? '正在提交工单…' : '正在分析任务日志…');
  });
  window.AIMonitor = { setActive(value) {
    active = value;
    clearInterval(timer);
    if (active) { load(); timer = setInterval(load, 10000); }
    // 页面切走时丢掉「正在编辑」状态：否则回来第一次 load() 不会刷新表单，会显示上次的陈旧值
    else { editing = false; apiDirty = false; }
  } };
})();
