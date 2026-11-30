'use strict';
const $ = selector => document.querySelector(selector);
const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let version = -1;
let copyNotice = '';
function parentWindow() {
 try { return window.opener && !window.opener.closed && window.opener.location.origin === location.origin ? window.opener : null; }
 catch { return null; }
}
/**
 * 分步断点的阶段痕迹：一行徽标（进入发布页 ✓ · 上传素材 ✓ · 填写文案 ▶）。
 * 痕迹优先取任务条目上的（轮询会刷新），没有再退回预览接口回显的那份；
 * 没跑过断点流程时 trace 是空的 → 这一行整块隐藏，界面和以前一模一样。
 */
function stageProgress(state) {
 const labels = new Map((state.stages || []).map(def => [def.id, def.label || def.id]));
 const accountId = state.selectedIds[0] || (state.items[0] || {}).accountId;
 if (!accountId) return '';
 const jobItem = ((state.job && state.job.items) || []).find(item => item.accountId === accountId) || null;
 const fromJob = jobItem && Array.isArray(jobItem.stageTrace) && jobItem.stageTrace.length ? jobItem.stageTrace : null;
 const fromPreview = (state.items.find(item => item.accountId === accountId) || {}).stageTrace;
 const trace = fromJob || (Array.isArray(fromPreview) && fromPreview.length ? fromPreview : null);
 if (!trace) return '';
 const pausedAt = (jobItem && jobItem.pausedAt) || '';
 return trace.map(step => {
  const paused = !!pausedAt && step.id === pausedAt;
  const cls = paused ? 'pill-warn' : step.ok ? 'pill-ok' : 'pill-bad';
  const mark = paused ? '▶' : step.ok ? '✓' : '✕';
  return `<span class="pill ${cls}" title="${esc(step.detail || '')}">${esc(labels.get(step.id) || step.id)} ${mark}</span>`;
 }).join('<span class="sep">·</span>');
}
function render() {
 const parent = parentWindow();
 const state = parent && parent.getDistributionPreview ? parent.getDistributionPreview(window) : null;
 if (!state) {
  $('#platformName').textContent = '预览连接已断开';
  $('#status').textContent = '请在 AccountHub 主窗口中重新点击平台打开预览。';
  $('#sendPreview').disabled = true; $('#refreshPreview').disabled = true;
  $('#manualActions').hidden = true;
  return;
 }
 $('#platformName').textContent = state.platformName;
 const syncBox = $('#platformSyncPlan');
 if (syncBox) {
  syncBox.hidden = !(state.syncSummary || []).length;
  syncBox.textContent = (state.syncSummary || []).join('\n');
 }
 $('#manualActions').hidden = false;
 // 阶段进度每帧都重算：任务在跑时痕迹会变，放在 version 门外面才能跟着刷新
 const stageBox = document.getElementById('stageProgress');
 if (stageBox) {
  const html = stageProgress(state);
  stageBox.hidden = !html;
  if (html && stageBox.innerHTML !== html) stageBox.innerHTML = html;
 }
 $('#copyTitle').disabled = state.loading || !state.items.length;
 $('#copyBody').disabled = state.loading || !state.items.length;
 document.title = state.platformName + ' · 发布预览';
 if (version !== state.version) {
  version = state.version;
  copyNotice = '';
  $('#accounts').innerHTML = state.accounts.map(a => {
   const item = state.items.find(i => i.accountId === a.id);
   return `<label class="account"><input type="checkbox" value="${esc(a.id)}" ${state.selectedIds.includes(a.id) ? 'checked' : ''} ${state.sent || state.sending || state.uncertain ? 'disabled' : ''}/><span>${esc(a.nickname || a.id)}</span>${item && item.blocked ? '<small>适配未通过</small>' : ''}</label>`;
  }).join('');
  if (state.contentType === 'article') $('#warnings').before($('#media'));
  else $('#previewContent').prepend($('#media'));
  $('#media').innerHTML = state.media.map((media, index) => `<figure>${media.kind === 'video' ? `<video controls preload="metadata" src="${esc(media.url)}"></video>` : `<img src="${esc(media.url)}" alt="${esc(media.kind === 'cover' ? '封面预览' : state.contentType === 'article' ? '文章配图 ' + (index + 1) : '图片预览')}"/>`}<figcaption>${state.contentType === 'article' ? (index + 1) + '. ' : ''}${esc(media.name)} · ${media.size < 1048576 ? Math.max(1, Math.ceil(media.size / 1024)) + ' KB' : (media.size / 1048576).toFixed(1) + ' MB'} · <a href="${esc(media.url)}" download="${esc(media.name)}">下载${media.kind === 'cover' ? '原封面' : media.kind === 'video' ? '原视频' : '原图'}</a></figcaption></figure>`).join('');
  const first = state.items.find(i => state.selectedIds.includes(i.accountId)) || state.items[0];
  $('#previewTitle').textContent = first ? first.title || '（无独立标题）' : state.loading ? '正在按平台规则适配…' : '尚未生成预览';
  $('#previewDesc').textContent = first ? first.desc || '' : '';
  const ordered = state.contentType === 'article' && Array.isArray(state.articleBlocks) && state.articleBlocks.length;
  $('#previewDesc').hidden = !!ordered;
  if (ordered) {
    const figures = Array.from($('#media').children), content = document.createDocumentFragment();
    for (const block of state.articleBlocks) {
      if (block.type === 'text') {
        const paragraph = document.createElement(block.html ? 'div' : 'p'); paragraph.className = 'article-preview-text';
        if (block.html && window.ArticleImport) paragraph.innerHTML = ArticleImport.sanitizeHTML(block.html);
        else paragraph.textContent = block.text;
        content.append(paragraph);
      }
      else if (figures[block.imageIndex]) content.append(figures[block.imageIndex].cloneNode(true));
    }
    $('#media').replaceChildren(content);
    $('#topics').before($('#media'));
  }
  $('#topics').textContent = first ? (first.topics || []).map(t => String(t).startsWith('#') ? t : '#' + t).join(' ') : '';
  $('#warnings').innerHTML = first ? (first.warnings || []).map(w => `<div class="${w.level === 'error' ? 'error' : 'warning'}">${esc(w.message)}</div>`).join('') : '';
 }
 $('#sendScope').textContent = `${state.platformName} · 已选 ${state.selectedIds.length} 个账号 · ${state.goal === 'submit' ? '后台全自动上传' : '前台上传（自己确认）'}`;
 $('#sendHint').textContent = state.canPrepareNext ? '可先在主窗口更换内容，再点击「准备下一条」载入新预览' : state.scheduledAt ? '定时发送：' + (state.scheduledLabel || state.scheduledAt) : '按本窗口的勾选与同步计划发送，预计平台同步的结果仍需核验';
 $('#sendPreview').disabled = state.sending || state.sent || state.uncertain || state.reasons.length > 0;
 $('#sendPreview').textContent = state.sending ? '提交中…' : state.sent ? '任务已提交' : state.uncertain ? '结果未确认' : state.scheduledAt ? '定时发送' : '发送';
 $('#refreshPreview').disabled = state.sending || state.sent || state.uncertain;
 $('#viewTask').hidden = !state.sent && !state.uncertain;
 $('#nextPreview').hidden = !state.canPrepareNext;
 let status = state.error || copyNotice || state.message || (state.loading ? '正在生成预览…' : state.reasons.join('；')) || '预览已就绪，可以发送。';
 if (state.job && state.job.items) {
  const items = state.job.items.filter(i => state.selectedIds.includes(i.accountId));
  status += '\n' + items.map(i => (state.accounts.find(a => a.id === i.accountId) || {}).nickname + '：' + (i.message || i.status)).join('\n');
 }
 $('#status').textContent = status;
 $('#status').classList.toggle('error', !!state.error);
}
$('#accounts').addEventListener('change', () => {
 const parent = parentWindow();
 if (!parent) return;
 parent.selectDistributionPreviewAccounts(window, Array.from(document.querySelectorAll('#accounts input:checked')).map(input => input.value));
 render();
});
$('#refreshPreview').addEventListener('click', () => { const parent = parentWindow(); if (parent) { parent.reloadDistributionPreview(window); render(); } });
$('#sendPreview').addEventListener('click', () => { const parent = parentWindow(); if (parent) { parent.sendDistributionPreview(window); render(); } });
$('#viewTask').addEventListener('click', () => { const parent = parentWindow(); if (parent) parent.showDistributionPreviewJob(window); });
$('#nextPreview').addEventListener('click', () => { const parent = parentWindow(); if (parent) { parent.prepareNextDistributionPreview(window); render(); } });
for (const [selector, field] of [['#copyTitle', 'title'], ['#copyBody', 'body']]) $(selector).addEventListener('click', async () => {
 const parent = parentWindow();
 const state = parent && parent.getDistributionPreview && parent.getDistributionPreview(window);
 if (!state || state.loading) return;
 const item = state.items.find(row => state.selectedIds.includes(row.accountId)) || state.items[0];
 if (!item) return;
 // The adapter already includes the chosen topics in the final body.
 const text = field === 'title' ? item.title || '' : item.desc || '';
 let copied = false;
 try { await navigator.clipboard.writeText(text); copied = true; }
 catch {
  const area = document.createElement('textarea'); area.value = text;
  area.style.position = 'fixed'; area.style.opacity = '0'; document.body.appendChild(area);
  area.select(); copied = document.execCommand('copy'); area.remove();
 }
 copyNotice = copied ? (field === 'title' ? '标题已复制' : '正文与话题已复制') + '，可粘贴到平台核对。' : '复制未完成，请选中预览中的文字手动复制。';
 render();
});
const parent = parentWindow();
if (parent && parent.reloadDistributionPreview) parent.reloadDistributionPreview(window);
render();
setInterval(render, 500);
