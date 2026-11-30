'use strict';

(function () {
  const $ = (selector) => document.querySelector(selector);
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const TYPE_NAMES = { video: '视频', imageText: '图文', article: '文章' };
  const S = {
    active: false, timer: null, loading: false, busy: false, stale: true,
    devices: [], platforms: [], bindings: [], preparations: [], accounts: [],
    serial: '', matches: [], matchReason: '', matchSeq: 0, toolsDirty: false,
    consolePlatform: '',
  };

  function selectedDevice() { return S.devices.find((device) => device.serial === S.serial); }
  function deviceReady() { return !S.stale && selectedDevice()?.state === 'device'; }
  function platformName(id) { return S.platforms.find((platform) => platform.id === id)?.name || id || '平台'; }
  function showNotice(message, tone = '') {
    const notice = $('#phoneNotice');
    notice.textContent = message;
    notice.dataset.tone = tone;
    notice.classList.toggle('hidden', !message);
  }

  async function api(path, body) {
    const options = { signal: AbortSignal.timeout(body === undefined ? 15000 : 180000) };
    if (body !== undefined) {
      options.method = 'POST';
      options.headers = { 'content-type': 'application/json' };
      options.body = JSON.stringify(body);
    }
    const response = await fetch('/api/phone' + path, options);
    window.notifyStorageWarning?.(response);
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok === false) {
      const message = result.error || (response.status === 404 ? '手机接口尚未加载，请重启本地服务后刷新' : '请求失败，请稍后重试');
      throw new Error(message);
    }
    return result;
  }

  /* 复制操作台内容要带上视频/图片，走 multipart；大视频推送可能几分钟，超时给足。 */
  async function apiForm(path, form) {
    const response = await fetch('/api/phone' + path, { method: 'POST', body: form, signal: AbortSignal.timeout(10 * 60 * 1000) });
    window.notifyStorageWarning?.(response);
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok === false) throw new Error(result.error || '请求失败，请稍后重试');
    return result;
  }

  function updateButtons() {
    const ready = deviceReady();
    const device = selectedDevice();
    $('#phoneRefresh').disabled = S.loading || S.busy;
    $('#phoneMirror').disabled = !ready || S.busy;
    $('#phoneMirrorStop').disabled = !ready || !device?.mirrorRunning || S.busy;
    $('#phoneInspect').disabled = !ready || S.busy || !!device?.scanning;
    $('#phoneInspect').textContent = device?.scanning ? '正在识别账号…' : '识别当前平台账号';
    $('#phoneToolsForm button').disabled = S.busy;
    $('#view-phone').querySelectorAll('[data-phone-app]').forEach((button) => { button.disabled = !ready || S.busy; });
    $('#view-phone').querySelectorAll('[data-phone-bind], [data-phone-confirm]').forEach((button) => { button.disabled = S.busy || S.stale; });
    $('#view-phone').querySelectorAll('[data-phone-prepare]').forEach((button) => {
      const item = S.matches.find((match) => match.key === button.dataset.phonePrepare);
      button.disabled = S.busy || !ready || !!device?.scanning || !item?.ready || device?.current?.matchStatus !== 'matched' || !device.current.accountId;
    });
    syncConsoleButtons();
  }

  function renderDevices() {
    $('#phoneDeviceCount').textContent = S.devices.length + ' 台';
    $('#phoneDevices').innerHTML = S.devices.length ? S.devices.map((device) => {
      const state = device.state === 'device' ? '已连接' : device.state === 'unauthorized' ? '等待手机授权' : device.state === 'offline' ? '设备离线' : device.state;
      const hint = device.state === 'unauthorized' ? '解锁手机并确认 USB 调试授权' : device.state === 'offline' ? '重新插拔 USB 数据线后刷新' : device.mirrorRunning ? 'scrcpy 投屏已打开' : 'USB 设备';
      return `<button type="button" class="phone-device${device.serial === S.serial ? ' selected' : ''}" data-phone-device="${esc(device.serial)}" aria-pressed="${device.serial === S.serial}"><span class="phone-device-top"><strong>${esc(device.model || device.name || '安卓手机')}</strong><span class="phone-state ${device.state === 'device' ? 'ready' : 'warning'}">${esc(state)}</span></span><small>${esc(device.serial)}</small><small>${esc(hint)}</small></button>`;
    }).join('') : '<p class="phone-empty">尚未发现手机<br>连接 USB 数据线并在手机上允许 USB 调试，设备就绪后会自动显示。</p>';
    const device = selectedDevice();
    $('#phoneSelectedName').textContent = device ? device.model || device.name || device.serial : '先选择一台手机';
    $('#phoneSelectedHint').textContent = device ? device.serial + (device.scanning ? ' · 正在识别当前账号' : ' · ' + (device.state === 'device' ? 'USB 已连接' : '等待设备就绪')) + (device.mirrorWarning ? ' · ' + device.mirrorWarning : '') : '设备就绪后可打开投屏与平台 App';
    $('#phoneApps').innerHTML = S.platforms.map((platform) => `<button type="button" class="btn btn-sm btn-ghost" data-phone-app="${esc(platform.id)}">打开${esc(platform.name)}</button>`).join('');
  }

  function renderIdentity() {
    const current = selectedDevice()?.current;
    const identityKey = current && [S.serial, current.platform, current.platformUid || current.name].join('|');
    const selectedAccount = identityKey === S.bindIdentityKey ? $('#phoneBindAccount')?.value || '' : '';
    S.bindIdentityKey = identityKey;
    if (!current || current.needsProfile || current.matchStatus === 'needs_profile') {
      const guide = current && S.platforms.find((platform) => platform.id === current.platform)?.profileGuide;
      $('#phoneIdentity').innerHTML = `<p class="phone-empty">${esc(current?.reason || '请在手机上打开平台 App 的「我」页面后识别账号')}<br>${esc(guide || '抖音、小红书、快手进入「我」，视频号进入自己的视频号主页。')}</p>`;
      return;
    }
    const matched = current.matchStatus === 'matched' && !!current.accountId;
    const names = { matched: '已匹配账号', ambiguous: '需要确认关联', unmatched: '待关联账号' };
    let html = `<div class="phone-identity-heading"><strong>${esc(current.name || '当前账号')}</strong><span class="phone-state ${matched ? 'ready' : 'warning'}">${esc(names[current.matchStatus] || '待识别')}</span></div><p>${esc(platformName(current.platform))}${current.platformUid ? ' · ' + esc(current.platformUid) : ''}${current.recognitionMethod === 'screen-ocr' ? ' · 本机文字识别' : ''}</p>`;
    if (matched) {
      html += `<p>内容将匹配到 AccountHub 账号「${esc(current.accountName || current.name)}」${current.matchBasisLabel ? '（' + esc(current.matchBasisLabel) + '）' : ''}</p>`;
    } else {
      const candidates = current.candidates || [];
      const candidateMap = new Map(candidates.map((account) => [account.id, account]));
      const choices = S.accounts.filter((account) => account.platform === current.platform && candidateMap.has(account.id));
      html += `<p>${esc(current.reason || '请确认手机账号对应的 AccountHub 账号，只有名称或主页 ID 相符的账号才能关联。')}</p>`;
      if (choices.length) {
        html += `<div class="phone-bind-form"><select id="phoneBindAccount" aria-label="选择手机账号对应的 AccountHub 账号"><option value="">选择对应的 AccountHub 账号</option>${choices.map((account) => {
          const candidate = candidateMap.get(account.id);
          return `<option value="${esc(account.id)}" ${account.id === selectedAccount ? 'selected' : ''}>${esc(account.name || account.nickname)} · ${esc(candidate.matchBasisLabel || '已核对')}</option>`;
        }).join('')}</select><button type="button" class="btn btn-sm btn-soft" data-phone-bind>确认关联</button></div>`;
      } else {
        html += '<p class="phone-help">没有名称或主页 ID 相符的账号。请先在账号管理中添加该账号，或把账号昵称/主页 ID 改成与手机显示一致，再刷新此页。</p>';
      }
    }
    html += '<p class="phone-help">切换手机上的平台或账号后，请重新识别。传入素材时会再次核对当前账号。</p>';
    $('#phoneIdentity').innerHTML = html;
  }

  function renderBindings() {
    const bindings = S.bindings.filter((binding) => binding.serial === S.serial);
    $('#phoneBindings').innerHTML = bindings.length ? bindings.map((binding) => `<div class="phone-binding"><strong>${esc(platformName(binding.platform))} · ${esc(binding.name || binding.accountName)}</strong><small>${binding.accountId ? '关联「' + esc(binding.accountName || binding.name) + '」' : '待关联 AccountHub 账号'}${binding.platformUid ? ' · ' + esc(binding.platformUid) : ''}</small><small>最近识别 ${esc(formatTime(binding.lastSeenAt))}</small></div>`).join('') : '<p class="phone-empty">在平台本人主页完成识别后，账号记录会保存在这里。</p>';
  }

  function contentText(item) {
    const topics = Array.isArray(item.topics) ? item.topics.map((topic) => '#' + String(topic).replace(/^#/, '')).join(' ') : String(item.topics || '');
    return [item.title, item.desc, topics].filter(Boolean).join('\n\n');
  }

  function renderMatches() {
    const current = selectedDevice()?.current;
    $('#phoneMatchesHint').textContent = current?.accountId ? platformName(current.platform) + ' · ' + (current.accountName || current.name) + ' · ' + S.matches.length + ' 条内容' : '识别并关联账号后，读取该账号的待发布内容';
    $('#phoneMatches').innerHTML = S.matches.length ? S.matches.map((item) => {
      const issues = Array.isArray(item.issues) ? item.issues : [];
      const description = [item.desc, Array.isArray(item.topics) ? item.topics.map((topic) => '#' + String(topic).replace(/^#/, '')).join(' ') : item.topics].filter(Boolean).join('\n');
      return `<article class="phone-content"><div class="phone-content-top"><span class="phone-state">${esc(TYPE_NAMES[item.contentType] || item.contentType)}</span><span class="phone-state">${item.source === 'job' ? '待确认任务' : '待发布收件箱'}</span>${item.prepared ? '<span class="phone-state ready">已传入手机</span>' : ''}</div><h3>${esc(item.title || '未填写标题')}</h3><p class="phone-content-meta">${esc(platformName(item.platform))} · ${esc(item.accountName || current?.accountName)} · ${Number(item.mediaCount) || 0} 个素材</p>${description ? `<p class="phone-content-desc">${esc(description)}</p>` : ''}${issues.length ? `<ul class="phone-issues">${issues.map((issue) => `<li>${esc(typeof issue === 'string' ? issue : issue.message || issue.code || '')}</li>`).join('')}</ul>` : ''}<div class="phone-content-actions"><button type="button" class="btn btn-sm btn-primary" data-phone-prepare="${esc(item.key)}">${item.prepared ? '重新传入素材' : '传入素材并打开 App'}</button><button type="button" class="btn btn-sm btn-ghost" data-phone-copy="${esc(item.key)}">复制文案</button></div></article>`;
    }).join('') : `<p class="phone-empty">${esc(S.matchReason || (current?.accountId ? '这个账号当前没有可匹配的待发布内容。请在收件箱中选择该账号并准备素材。' : '先识别手机当前登录的账号，再关联 AccountHub 中对应的平台账号。'))}</p>`;
    updateButtons();
  }

  function formatTime(value) {
    const date = new Date(value);
    return value && !Number.isNaN(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '—';
  }

  /* ---- 从电脑操作台复制内容 ---- */
  /* 只读「一键分发」当前表单（app.js 的 window.DistWorkbench 出口），不提交、不改操作台。 */
  function readConsole() {
    try { return window.DistWorkbench?.snapshot?.() || null; } catch (_) { return null; }
  }

  function consoleTopics(value) {
    const result = [];
    for (const row of String(value || '').split(/[\s,，]+/)) {
      const topic = String(row).replace(/^#+/, '').trim();
      if (!topic || topic.length > 60 || result.includes(topic)) continue;
      result.push(topic);
      if (result.length >= 30) break;
    }
    return result;
  }

  /* 返回空串表示可以复制，否则是缺什么的中文原因。 */
  function consoleBlockedReason(snapshot = readConsole()) {
    if (!snapshot || (!snapshot.title && !snapshot.desc)) return '「一键分发」里还没有标题或文案';
    if (snapshot.type === 'video' && !snapshot.video) return '请先在「一键分发」选择视频';
    if (snapshot.type === 'imageText' && !(snapshot.images || []).length) return '请先在「一键分发」选择至少 1 张图片';
    return '';
  }

  function syncConsoleButtons(snapshot = readConsole(), blocked = consoleBlockedReason(snapshot)) {
    const button = $('#phoneConsoleCopy');
    if (!button) return;
    const ready = deviceReady();
    button.disabled = S.busy || !ready || !!selectedDevice()?.scanning || !!blocked || !S.consolePlatform;
    const select = $('#phoneConsolePlatform');
    if (select) select.disabled = S.busy;
    const hint = $('#phoneConsoleHint');
    if (!hint) return;
    if (!ready) hint.textContent = '先连接 USB 手机并等待设备就绪，再把操作台内容复制过去。';
    else if (blocked) hint.textContent = blocked + '，补好后再来复制。';
    else if (!S.consolePlatform) hint.textContent = '选择要发布到哪个手机 App。';
    else hint.textContent = '素材会传入手机相册，文案复制后在投屏窗口粘贴；请确认手机当前登录的就是要发布的账号。';
  }

  function renderConsole() {
    const summary = $('#phoneConsoleSummary');
    const select = $('#phoneConsolePlatform');
    if (!summary || !select) return;
    const choices = S.platforms || [];
    const devicePlatform = selectedDevice()?.current?.platform || '';
    if (!S.consolePlatform || !choices.some((platform) => platform.id === S.consolePlatform)) {
      S.consolePlatform = choices.some((platform) => platform.id === devicePlatform) ? devicePlatform : (choices[0]?.id || '');
    }
    const options = ['<option value="">选择要发布的 App</option>'].concat(choices.map((platform) =>
      `<option value="${esc(platform.id)}" ${platform.id === S.consolePlatform ? 'selected' : ''}>${esc(platform.name)}</option>`));
    if (select.innerHTML !== options.join('')) select.innerHTML = options.join('');
    select.value = S.consolePlatform;

    const snapshot = readConsole();
    const blocked = consoleBlockedReason(snapshot);
    if (blocked) {
      summary.innerHTML = `<p class="phone-empty">${esc(blocked)}。先在电脑操作台填好，再回这里复制到手机。</p>`;
    } else {
      const mediaText = snapshot.type === 'video'
        ? (snapshot.video ? '1 个视频' : '未选择视频')
        : snapshot.type === 'article'
          ? ((snapshot.images || []).length ? (snapshot.images || []).length + ' 张配图' : '无配图')
          : (snapshot.images || []).length + ' 张图片';
      const overrides = snapshot.overrides || {};
      const overrideCount = Object.keys(overrides).length;
      const overrideTag = overrides[S.consolePlatform] ? '<span class="phone-state ready">该平台已微调</span>'
        : overrideCount ? `<span class="phone-state">已微调 ${overrideCount} 个平台</span>` : '';
      const platformLabel = choices.find((platform) => platform.id === S.consolePlatform)?.name || '未选择 App';
      const topics = consoleTopics(snapshot.topics);
      summary.innerHTML = `<div class="phone-console-preview">
        <div class="phone-content-top"><span class="phone-state">${esc(TYPE_NAMES[snapshot.type] || snapshot.type)}</span><span class="phone-state">${esc(mediaText)}</span>${overrideTag}</div>
        <h3>${esc(snapshot.title || '未填写标题')}</h3>
        ${snapshot.desc ? `<p class="phone-console-desc">${esc(snapshot.desc)}</p>` : ''}
        <p class="phone-content-meta">${esc(platformLabel)} · ${topics.length ? esc(topics.map((topic) => '#' + topic).join(' ')) : '未设置话题'}</p>
      </div>`;
    }
    syncConsoleButtons(snapshot, blocked);
  }

  async function copyConsole() {
    if (S.busy) return;
    const snapshot = readConsole();
    if (!snapshot) return showNotice('请先在「一键分发」准备好要发布的内容。');
    const blocked = consoleBlockedReason(snapshot);
    if (blocked) return showNotice(blocked + '。');
    if (!S.consolePlatform) return showNotice('请选择要发布的手机 App。');
    if (!deviceReady()) return showNotice('先连接 USB 手机并等待设备就绪。');
    const form = new FormData();
    form.append('serial', S.serial);
    form.append('platform', S.consolePlatform);
    form.append('contentType', snapshot.type);
    form.append('title', snapshot.title || '');
    form.append('desc', snapshot.desc || '');
    form.append('topics', JSON.stringify(consoleTopics(snapshot.topics)));
    form.append('overrides', JSON.stringify(snapshot.overrides || {}));
    if (snapshot.type === 'video') {
      if (snapshot.video) form.append('video', snapshot.video, snapshot.video.name);
    } else {
      (snapshot.images || []).slice(0, 20).forEach((file) => form.append('images', file, file.name));
    }
    S.busy = true;
    S.matchSeq++;
    updateButtons();
    showNotice('正在把操作台内容上传并传入手机，视频较大时需要等待…');
    try {
      const result = await apiForm('/copy', form);
      $('#phonePreparedPanel').classList.remove('hidden');
      $('#phonePreparedText').value = result.copyText || '';
      $('#phonePreparedHint').textContent = '素材已传入手机相册。点「复制文案」后在投屏窗口粘贴，选好素材并完成发布。';
      let copied = false;
      try { await navigator.clipboard.writeText(result.copyText || ''); copied = true; } catch (_) {}
      showNotice(result.warning || (copied
        ? '素材已传入手机，文案已复制；请在投屏中粘贴并发布。'
        : '素材已传入手机；请点「复制文案」后在投屏中粘贴并发布。'), 'success');
    } catch (error) {
      showNotice(error.message, 'error');
    } finally {
      S.busy = false;
      await refresh();
      updateButtons();
    }
  }

  function renderPreparations() {
    const records = S.preparations.filter((record) => record.serial === S.serial).slice(0, 15);
    const statusNames = { prepared: '已传入素材', confirmed: '已记录发布完成', failed: '准备失败', preparing: '正在传入' };
    $('#phonePreparations').innerHTML = records.length ? records.map((record) => `<div class="phone-preparation"><div class="phone-record-head"><strong>${esc(record.title || '未填写标题')}</strong><span class="phone-state ${record.status === 'confirmed' ? 'ready' : record.status === 'failed' ? 'warning' : ''}">${esc(statusNames[record.status] || record.status)}</span></div><p class="phone-help">${esc(formatTime(record.at))}${record.accountName ? ' · ' + esc(record.accountName) : record.source === 'workbench' ? ' · 来自一键分发操作台 · ' + esc(platformName(record.platform)) : ''}</p>${record.error ? `<p class="phone-help">${esc(record.error)}</p>` : ''}${(record.files || []).map((file) => `<p class="phone-help">${esc(file.remotePath || file.name)}</p>`).join('')}${record.status === 'prepared' ? `<div><button type="button" class="btn btn-sm btn-ghost" data-phone-confirm="${esc(record.id)}">我已在手机发布，记录完成</button></div>` : ''}</div>`).join('') : '<p class="phone-empty">匹配内容传入手机后，会在这里记录素材与处理状态。</p>';
  }

  function render() {
    renderDevices();
    renderIdentity();
    renderBindings();
    renderPreparations();
    renderConsole();
    renderMatches();
  }

  async function loadMatches() {
    const seq = ++S.matchSeq;
    const serial = S.serial;
    if (!serial || !deviceReady()) {
      S.matches = [];
      S.matchReason = '';
      renderMatches();
      return;
    }
    try {
      const result = await api('/matches?serial=' + encodeURIComponent(serial));
      if (seq !== S.matchSeq || serial !== S.serial) return;
      S.matches = result.matches || [];
      S.matchReason = result.reason || '';
      if (result.current && selectedDevice()) selectedDevice().current = result.current;
      renderIdentity();
      renderMatches();
    } catch (error) {
      if (seq !== S.matchSeq || serial !== S.serial) return;
      S.matches = [];
      S.matchReason = error.message;
      renderMatches();
    }
  }

  async function refresh(recover = false) {
    if (S.loading || S.busy || !S.active) return;
    S.loading = true;
    updateButtons();
    try {
      const status = await api('/status' + (recover ? '?recover=1' : ''));
      S.stale = false;
      S.devices = status.devices || [];
      S.platforms = status.platforms || [];
      S.bindings = status.bindings || [];
      S.preparations = status.preparations || [];
      S.accounts = status.accounts || [];
      if (!S.serial || !S.devices.some((device) => device.serial === S.serial)) {
        const first = S.devices.find((device) => device.state === 'device') || S.devices[0];
        S.serial = first?.serial || '';
        S.matches = [];
      }
      const adb = status.tools?.adb || {};
      const scrcpy = status.tools?.scrcpy || {};
      $('#phoneToolsSummary').textContent = (adb.available ? 'ADB 就绪' : '待配置 ADB') + ' · ' + (scrcpy.available ? 'scrcpy 就绪' : '待配置 scrcpy');
      $('#phoneToolsDetail').textContent = [adb.path, scrcpy.path].filter(Boolean).join(' · ') || '可使用 scrcpy Windows 发行包中的 adb.exe 与 scrcpy.exe。';
      if (!S.toolsDirty) {
        $('#phoneAdbPath').value = adb.path || '';
        $('#phoneScrcpyPath').value = scrcpy.path || '';
      }
      if (!adb.available || !scrcpy.available) $('#phoneSetup').open = true;
      render();
      await loadMatches();
    } catch (error) {
      S.stale = true;
      showNotice(error.message, 'error');
    } finally {
      S.loading = false;
      updateButtons();
    }
  }

  async function action(path, body, onSuccess) {
    if (S.busy) return;
    S.busy = true;
    S.matchSeq++;
    updateButtons();
    try {
      const result = await api(path, body);
      if (onSuccess) await onSuccess(result);
    } catch (error) {
      showNotice(error.message, 'error');
    } finally {
      S.busy = false;
      await refresh();
      updateButtons();
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      showNotice('文案已复制，在 scrcpy 窗口中粘贴到平台编辑器。', 'success');
    } catch (_) {
      $('#phonePreparedPanel').classList.remove('hidden');
      $('#phonePreparedText').value = text;
      $('#phonePreparedText').focus();
      $('#phonePreparedText').select();
      showNotice('浏览器未允许自动复制，请复制已选中的文案。');
    }
  }

  function boot() {
    if (!$('#view-phone')) return;
    $('#phoneRefresh').addEventListener('click', () => refresh(true));
    $('#phoneToolsForm').addEventListener('input', () => { S.toolsDirty = true; });
    $('#phoneToolsForm').addEventListener('submit', (event) => {
      event.preventDefault();
      action('/settings', { adbPath: $('#phoneAdbPath').value.trim(), scrcpyPath: $('#phoneScrcpyPath').value.trim() }, () => {
        S.toolsDirty = false;
        showNotice('工具路径已保存。', 'success');
      });
    });
    $('#phoneMirror').addEventListener('click', () => action('/mirror', { serial: S.serial }, () => showNotice('scrcpy 投屏窗口已打开，可在窗口中操作手机。', 'success')));
    $('#phoneMirrorStop').addEventListener('click', () => action('/mirror/stop', { serial: S.serial }, () => showNotice('投屏窗口已关闭。')));
    $('#phoneInspect').addEventListener('click', () => action('/inspect', { serial: S.serial }, (result) => {
      const current = result.current || result.device?.current;
      showNotice(current?.accountId ? '已识别「' + (current.name || current.accountName) + '」并匹配待发布内容。' : current?.reason || '识别结果已更新，请确认对应的 AccountHub 账号。', current?.accountId ? 'success' : '');
    }));
    $('#phoneCopyPrepared').addEventListener('click', () => copyText($('#phonePreparedText').value));
    $('#phoneConsolePlatform').addEventListener('change', (event) => {
      S.consolePlatform = event.target.value;
      renderConsole();
    });
    $('#phoneConsoleCopy').addEventListener('click', copyConsole);
    $('#phoneConsoleGo').addEventListener('click', () => {
      const nav = document.querySelector('[data-view="distribute"]');
      if (nav) nav.click();
    });
    $('#view-phone').addEventListener('click', async (event) => {
      const deviceButton = event.target.closest('[data-phone-device]');
      if (deviceButton && !S.busy) {
        S.serial = deviceButton.dataset.phoneDevice;
        S.matchSeq++;
        S.matches = [];
        S.matchReason = '';
        $('#phonePreparedPanel').classList.add('hidden');
        render();
        await loadMatches();
      }
      const appButton = event.target.closest('[data-phone-app]');
      if (appButton) {
        const platform = S.platforms.find((item) => item.id === appButton.dataset.phoneApp);
        await action('/open-app', { serial: S.serial, platform: appButton.dataset.phoneApp }, () => showNotice(platform?.profileGuide || '请在手机进入自己的「我」页面，再点击识别当前平台账号。'));
      }
      if (event.target.closest('[data-phone-bind]')) {
        const accountId = $('#phoneBindAccount')?.value;
        if (!accountId) return showNotice('请先选择手机账号对应的 AccountHub 账号。');
        await action('/bind', { serial: S.serial, accountId }, () => showNotice('手机账号关联已保存，后续接入会按已识别身份匹配内容。', 'success'));
      }
      const copyButton = event.target.closest('[data-phone-copy]');
      if (copyButton) {
        const item = S.matches.find((match) => match.key === copyButton.dataset.phoneCopy);
        if (item) await copyText(contentText(item));
      }
      const prepareButton = event.target.closest('[data-phone-prepare]');
      if (prepareButton && !prepareButton.disabled) {
        const item = S.matches.find((match) => match.key === prepareButton.dataset.phonePrepare);
        const payload = { serial: S.serial, contentKey: prepareButton.dataset.phonePrepare };
        if (item?.prepared) payload.force = true;
        showNotice('正在核对手机当前账号并传入素材，请保持 USB 连接。');
        await action('/prepare', payload, (result) => {
          $('#phonePreparedPanel').classList.remove('hidden');
          $('#phonePreparedText').value = result.copyText || '';
          $('#phonePreparedHint').textContent = '素材已传入手机相册。请在 scrcpy 投屏中选择素材、粘贴文案并完成发布。';
          showNotice(result.warning || '素材已传入手机，请在投屏窗口完成发布。', 'success');
        });
      }
      const confirmButton = event.target.closest('[data-phone-confirm]');
      if (confirmButton && !confirmButton.disabled) {
        await action('/confirm', { preparationId: confirmButton.dataset.phoneConfirm }, () => showNotice('已记录手机发布完成。', 'success'));
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && S.active) refresh();
    });
  }

  function load() {
    S.active = true;
    if (!S.timer) S.timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    refresh();
  }

  function leave() {
    S.active = false;
    clearInterval(S.timer);
    S.timer = null;
    S.matchSeq++;
  }

  window.PhoneHub = { load, refresh, leave };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
