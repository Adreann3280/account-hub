'use strict';
const $ = selector => document.querySelector(selector);
const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let version = -1;
let copyNotice = '';
function parentWindow() {
 try { return window.opener && !window.opener.closed && window.opener.location.origin === location.origin ? window.opener : null; }
 catch { return null; }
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
 $('#manualPublishingNotice').hidden = !state.manualPublishing;
 $('#manualPublishingNotice').textContent = state.manualPublishing ? state.publishingNotice + ' 下载文件为当前选择的原素材；请核对官方上传要求、内容与必要的 AI 创作声明。' + (state.sourceWarnings || []).join(' ') : '';
 $('#manualActions').hidden = !state.manualPublishing;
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
  $('#media').innerHTML = state.media.map((media, index) => `<figure>${media.kind === 'video' ? `<video controls preload="metadata" src="${esc(media.url)}"></video>` : `<img src="${esc(media.url)}" alt="${esc(media.kind === 'cover' ? '封面预览' : state.contentType === 'article' ? '文章配图 ' + (index + 1) : '图片预览')}"/>`}<figcaption>${state.contentType === 'article' ? (index + 1) + '. ' : ''}${esc(media.name)} · ${media.size < 1048576 ? Math.max(1, Math.ceil(media.size / 1024)) + ' KB' : (media.size / 1048576).toFixed(1) + ' MB'}${state.manualPublishing ? ` · <a href="${esc(media.url)}" download="${esc(media.name)}">下载${media.kind === 'cover' ? '原封面' : media.kind === 'video' ? '原视频' : '原图'}</a>` : ''}</figcaption></figure>`).join('');
  const first = state.items.find(i => state.selectedIds.includes(i.accountId)) || state.items[0];
  $('#previewTitle').textContent = first ? first.title || '（无独立标题）' : state.loading ? '正在按平台规则适配…' : '尚未生成预览';
  $('#previewDesc').textContent = first ? first.desc || '' : '';
  const ordered = state.contentType === 'article' && Array.isArray(state.articleBlocks) && state.articleBlocks.length;
  $('#previewDesc').hidden = !!ordered;
  if (ordered) {
    const figures = Array.from($('#media').children), content = document.createDocumentFragment();
    for (const block of state.articleBlocks) {
      if (block.type === 'text') { const paragraph = document.createElement('p'); paragraph.className = 'article-preview-text'; paragraph.textContent = block.text; content.append(paragraph); }
      else if (figures[block.imageIndex]) content.append(figures[block.imageIndex].cloneNode(true));
    }
    $('#media').replaceChildren(content);
    $('#topics').before($('#media'));
  }
  $('#topics').textContent = first ? (first.topics || []).map(t => String(t).startsWith('#') ? t : '#' + t).join(' ') : '';
  $('#warnings').innerHTML = first ? (first.warnings || []).map(w => `<div class="${w.level === 'error' ? 'error' : 'warning'}">${esc(w.message)}</div>`).join('') : '';
 }
 $('#sendScope').textContent = `${state.platformName} · 已选 ${state.selectedIds.length} 个账号`;
 $('#sendHint').textContent = state.manualPublishing ? '请使用上方复制和下载功能，再到小红书手动发布；工作台不执行上传、填写、发布或定时发送。' : state.canPrepareNext ? '可先在主窗口更换内容，再点击「准备下一条」载入新预览' : state.scheduledAt ? '定时发送：' + (state.scheduledLabel || state.scheduledAt) : '按本窗口的勾选与同步计划发送，预计平台同步的结果仍需核验';
 $('#sendPreview').disabled = state.sending || state.sent || state.uncertain || state.reasons.length > 0;
 $('#sendPreview').textContent = state.manualPublishing ? '请手动发布' : state.sending ? '提交中…' : state.sent ? '任务已提交' : state.uncertain ? '结果未确认' : state.scheduledAt ? '定时发送' : '发送';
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
 if (!state || !state.manualPublishing || state.loading) return;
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
 copyNotice = copied ? (field === 'title' ? '标题已复制' : '正文与话题已复制') + '，请在小红书中手动粘贴并核对。' : '复制未完成，请选中预览中的文字手动复制。';
 render();
});
const parent = parentWindow();
if (parent && parent.reloadDistributionPreview) parent.reloadDistributionPreview(window);
render();
setInterval(render, 500);
