'use strict';
// Browser popups preview an immutable payload, then submit that exact payload.
const distributionWindows = new Map();
function distributionWindowState(source) {
  try {
    if (!source || source.closed || source.location.origin !== location.origin) return null;
    return [...distributionWindows.values()].find(state => state.window === source) || null;
  } catch { return null; }
}
function cloneDistributionForm(form) {
  const copy = new FormData();
  for (const [key, value] of form.entries()) copy.append(key, value);
  return copy;
}
function releaseDistributionMedia(state) {
  (state.media || []).forEach(media => URL.revokeObjectURL(media.url));
  state.media = [];
}
function distributionManualPublishing(state) {
  return platformRequiresManualPublishing(state.platform) || (state.items || []).some(item => item.manualPublishing);
}
function updateDistributionSync(state) {
  const manager = typeof ensureDistSyncManager === 'function' ? ensureDistSyncManager() : null;
  if (!manager) return;
  if (!state.syncController) state.syncController = manager.createController(sync => { state.syncState = sync; state.version++; });
  state.syncController.update(state.selectedIds, state.contentType || S.distType);
}
function distributionSendReasons(state) {
  const reasons = [...(state.reasons || [])];
  if (distributionManualPublishing(state)) reasons.push(manualPublishingNotice(state.platform));
  if (state.loading) reasons.push('正在生成预览');
  if (state.syncState?.loading) reasons.push('正在核对本窗口的同步计划');
  if (state.syncState?.plan?.conflicts?.length) reasons.push('请先在平台调整冲突的同步路径');
  if (state.scheduledAt && (!Number.isFinite(Date.parse(state.scheduledAt)) || Date.parse(state.scheduledAt) <= Date.now() + 5000)) reasons.push('定时时间已过或太近，请在主窗口调整后刷新预览');
  if (!state.selectedIds.length) reasons.push('请勾选接收账号');
  for (const id of state.selectedIds) {
    const item = (state.items || []).find(i => i.accountId === id);
    if (!activeAccounts().some(a => a.id === id && a.platform === state.platform)) reasons.push('所选账号已不可用');
    if (!item || item.blocked) reasons.push('所选账号的适配结果不可发送');
  }
  if (S.distBusy || isDistJobRunning()) reasons.push('当前有分发任务执行中，请等待结束');
  if (state.sent) reasons.push('此预览已提交任务');
  if (state.uncertain) reasons.push('发送结果未确认，请先查看任务历史');
  return [...new Set(reasons)];
}
function getDistributionPreview(source) {
  const state = distributionWindowState(source);
  if (!state) return null;
  const platform = platformOf(state.platform);
  const imageMaxMB = ((state.items || [])[0] || {}).limits?.imageMaxMB || platform.publish?.imageText?.imageMaxMB || (state.platform === 'xiaohongshu' ? 32 : 0);
  const sourceWarnings = distributionManualPublishing(state) && imageMaxMB ? (state.media || [])
    .filter(media => media.kind === 'image' && media.size > imageMaxMB * 1048576)
    .map(media => '原图「' + media.name + '」为 ' + (media.size / 1048576).toFixed(1) + ' MB，超过当前单张 ' + imageMaxMB + ' MB 限制，请自行压缩后再手动上传。') : [];
  return {
    version: state.version, platform: state.platform, platformName: platformOf(state.platform).name,
    items: state.items || [], accounts: state.accounts || [], selectedIds: [...state.selectedIds],
    manualPublishing: distributionManualPublishing(state), publishingNotice: manualPublishingNotice(state.platform),
    sourceWarnings,
    syncSummary: window.PlatformSync ? PlatformSync.describe(state.syncState, ensureDistSyncManager()?.getAccounts() || activeAccounts()) : [],
    media: state.media || [], articleBlocks: state.articleBlocks || null, contentType: state.contentType, loading: state.loading, sending: state.sending,
    sent: state.sent, uncertain: state.uncertain, message: state.message || '', error: state.error || '',
    canPrepareNext: !!(state.sent && !state.sending && (state.scheduledAt || (state.job && isJobDone(state.job)))),
    scheduledAt: state.scheduledAt || '', reasons: distributionSendReasons(state),
    scheduledLabel: state.scheduledAt && typeof SchedulePicker !== 'undefined' ? SchedulePicker.format(state.scheduledAt) : '',
    job: state.job || null,
  };
}
function updateDistributionPreviewJob(job) {
  for (const state of distributionWindows.values()) {
    if (state.jobId === job.id) state.job = job;
  }
}
async function prepareNextDistributionPreview(source) {
  const state = distributionWindowState(source);
  if (!state || !getDistributionPreview(source).canPrepareNext) return;
  state.sent = false; state.jobId = null; state.job = null;
  state.selectedIds = activeAccounts().filter(a => a.platform === state.platform && S.distAccountIds.includes(a.id)).map(a => a.id);
  await reloadDistributionPreview(source);
}
function openPlatformWindow(platform, accountId) {
  if (!platformOf(platform) || !activeAccounts().some(a => a.platform === platform)) return;
  const previous = distributionWindows.get(platform);
  if (previous && !previous.window.closed) {
    previous.window.focus();
    if (!previous.sending && !previous.sent && !previous.uncertain) {
      previous.selectedIds = activeAccounts().filter(a => a.platform === platform && (accountId ? a.id === accountId : S.distAccountIds.includes(a.id))).map(a => a.id);
      reloadDistributionPreview(previous.window);
    }
    return;
  }
  const left = Math.max(0, window.screenX + Math.round((window.outerWidth - 650) / 2));
  const top = Math.max(0, window.screenY + 40);
  // Must run synchronously inside the click to avoid popup blockers.
  const popup = window.open('/platform-preview.html', 'AccountHub-platform-' + platform, `popup=yes,width=650,height=860,left=${left},top=${top},resizable=yes,scrollbars=yes`);
  if (!popup) return toast('预览窗口被浏览器拦截，请允许此控制台弹出窗口后再试', 'warn');
  const eligible = activeAccounts().filter(a => a.platform === platform);
  const selected = accountId ? eligible.filter(a => a.id === accountId).map(a => a.id) : eligible.filter(a => S.distAccountIds.includes(a.id)).map(a => a.id);
  const state = { window: popup, platform, selectedIds: selected, accounts: eligible, items: [], media: [], version: 0, loading: false, sending: false, sent: false, uncertain: false, sequence: 0 };
  distributionWindows.set(platform, state);
  // The child starts loading once its same-origin page is ready.
}
async function reloadDistributionPreview(source) {
  const state = distributionWindowState(source);
  if (!state || state.sending || state.sent || state.uncertain) return;
  const sequence = ++state.sequence;
  state.loading = true; state.error = ''; state.message = ''; state.items = [];
  state.accounts = activeAccounts().filter(a => a.platform === state.platform);
  state.selectedIds = state.selectedIds.filter(id => state.accounts.some(a => a.id === id));
  state.contentType = S.distType;
  try { state.form = buildDistForm(false, state.accounts.map(a => a.id)); }
  catch (error) { state.loading = false; state.error = error.message; state.reasons = ['请先修正正文中的图片标记']; state.version++; return; }
  state.articleBlocks = state.contentType === 'article' ? JSON.parse(state.form.get('articleBlocks') || 'null') : null;
  state.scheduledAt = state.form.get('scheduledAt') || '';
  updateDistributionSync(state);
  state.reasons = distGuardReasons().filter(reason => reason !== '勾选至少一个目标账号');
  releaseDistributionMedia(state);
  const addMedia = (file, kind) => { if (file && file.size) state.media.push({ kind, name: file.name, size: file.size, url: URL.createObjectURL(file) }); };
  if (state.contentType === 'video') {
    addMedia(state.form.get('video'), 'video');
    const covers = {};
    for (const [slot, field] of [['portrait', 'coverPortrait'], ['landscape', 'coverLandscape']]) {
      const file = state.form.get(field);
      if (file && file.size) covers[slot] = { file };
    }
    const route = JSON.parse(state.form.get('coverRoute') || '{}');
    const picked = window.CoverResolve && CoverResolve.resolve(covers, state.platform, route);
    addMedia(picked && picked.cover ? picked.cover.file : state.form.get('cover'), 'cover');
  }
  if (state.contentType === 'imageText' || state.contentType === 'article') state.form.getAll('images').forEach(file => addMedia(file, 'image'));
  state.version++;
  if (state.reasons.length) { state.loading = false; state.version++; return; }
  try {
    const result = await apiForm('/api/distribute/preview', cloneDistributionForm(state.form));
    if (sequence !== state.sequence || source.closed) return;
    state.items = (result.items || []).filter(item => item.platform === state.platform && state.accounts.some(a => a.id === item.accountId));
    if (!state.items.length) throw new Error('该平台没有可用的适配结果');
  } catch (e) {
    if (sequence !== state.sequence) return;
    state.error = e.message;
    state.reasons = ['预览未完成，请刷新预览后再发送'];
  } finally {
    if (sequence === state.sequence) { state.loading = false; state.version++; }
  }
}
function selectDistributionPreviewAccounts(source, ids) {
  const state = distributionWindowState(source);
  if (!state || state.sending || state.sent || state.uncertain) return;
  state.selectedIds = [...new Set(ids)].filter(id => state.accounts.some(a => a.id === id));
  updateDistributionSync(state);
  state.version++;
}
async function sendDistributionPreview(source) {
  const state = distributionWindowState(source);
  if (!state || state.sending || state.sent || state.uncertain) return;
  const reasons = distributionSendReasons(state);
  if (reasons.length) { state.error = reasons.join('；'); state.version++; return; }
  state.sending = true; state.error = ''; state.version++;
  S.distBusy = true; syncDistGuard();
  const form = cloneDistributionForm(state.form);
  form.set('accountIds', JSON.stringify(state.selectedIds));
  form.set('mode', 'submit');
  try {
    const result = await apiForm('/api/distribute/run', form);
    if (result.syncPlan) state.syncController?.accept(result.syncPlan, state.selectedIds, state.contentType);
    if (!result.jobId) throw new Error('服务未返回任务编号');
    state.jobId = result.jobId; state.sent = true;
    state.message = result.scheduledAt ? '已加入定时发送队列：' + SchedulePicker.format(result.scheduledAt) : state.contentType === 'video' ? '发送任务已提交，正在并行处理视频上传' : '发送任务已提交，正在逐个账号执行';
    S.distJobId = result.jobId;
    if (result.scheduledAt) { S.distJob = null; loadSchedulerBadge(); loadDistHistory(); }
    else {
      S.distJob = { id: result.jobId, status: 'pending', items: state.selectedIds.map(accountId => ({ accountId, status: 'pending' })) };
      startDistPoll(result.jobId);
    }
    toast(platformOf(state.platform).name + '：' + state.message, 'ok');
  } catch (e) {
    // A lost response can follow a successful submission. Do not blindly resend.
    state.uncertain = true;
    state.error = '发送结果未确认：' + e.message + '。请先查看任务历史，避免重复发布。';
  } finally {
    state.sending = false; state.version++;
    S.distBusy = false; syncDistGuard();
  }
}
function showDistributionPreviewJob(source) {
  const state = distributionWindowState(source);
  if (!state) return;
  setView('history');
  if (state.jobId) loadDistJob(state.jobId, true, true);
  window.focus();
}
setInterval(() => {
  for (const [platform, state] of distributionWindows) {
    if (state.window.closed) { releaseDistributionMedia(state); distributionWindows.delete(platform); }
  }
}, 5000);
window.addEventListener('beforeunload', () => {
  for (const state of distributionWindows.values()) releaseDistributionMedia(state);
});
