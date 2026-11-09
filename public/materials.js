'use strict';

// Collected files stay untouched. Only the chosen assets are copied into a new draft.
(function () {
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const M = { assets: new Map(), selected: new Map(), batch: null, batchKey: '', loading: false, busy: false, importingWord: false, requestId: null };
  const labels = { article: '文章', image: '图片', video: '视频' };
  const MIME = 'application/x-accounthub-material';

  async function api(url, options) {
    const response = await fetch(url, options);
    // 生成草稿是写操作：服务端「数据没落盘」的告警只在响应头里，必须转发出去
    if (window.notifyStorageWarning) window.notifyStorageWarning(response);
    // 非 JSON 响应（网关错误页之类）不能把 SyntaxError 直接甩给用户；
    // 200 但返回空壳的情况下，直接把 {} 当成功会让调用方在读 result.item.id 时炸掉
    let data;
    try {
      data = await response.json();
    } catch (_) {
      throw new Error('服务未返回 JSON（HTTP ' + response.status + '）');
    }
    if (!response.ok || data.ok === false) throw new Error(data.error || '请求失败');
    if (!data || typeof data !== 'object') throw new Error('服务返回了空响应');
    return data;
  }
  function say(text, error = false) {
    $('#materialMessage').textContent = text;
    $('#materialMessage').classList.toggle('is-error', error);
  }
  function localUrl(raw) {
    try {
      const u = new URL(raw, location.origin);
      return u.origin === location.origin && u.pathname.startsWith('/uploads/') ? u.href : '';
    } catch (_) { return ''; }
  }
  /**
   * 把一次拖拽写成"素材 key"载荷。
   * 一键分发那边读同一个 MIME，所以素材箱的瓦片可以直接落到分发表单的任意位置。
   */
  function startDrag(e, asset) {
    if (!asset || asset.pending || M.busy) { e.preventDefault(); return; }
    e.dataTransfer.setData(MIME, asset.key);
    e.dataTransfer.setData('text/plain', asset.title || asset.name || '');
    e.dataTransfer.effectAllowed = 'copy';
    document.body.classList.add('is-dragging-material');
  }
  function originalImageUrl(file) {
    const original = file.imageResize;
    return original?.originalPath ? '/uploads/' + encodeURIComponent(original.originalPath.split(/[\\/]/).pop()) : file.url;
  }
  function buildAssets(items) {
    const assets = new Map();
    for (const item of items) {
      if (item.status === 'discarded' || item.source === 'material-box') continue;
      const forward = item.mediaHint?.forward;
      const base = { itemId: item.id, title: item.title || '未命名素材', source: (item.sourceChat || '本地素材') + (forward?.group ? ` · 合并记录 ${forward.group}/${forward.groups}` : ''), createdAt: item.createdAt, desc: item.desc || '', topics: item.topics || [] };
      if (forward?.pending) continue;
      if (item.desc || item.contentType === 'article') assets.set(item.id + ':article', { ...base, key: item.id + ':article', kind: 'article', name: item.title || '文章', preview: item.desc || item.title || '暂无正文' });
      if (item.video?.url) assets.set(item.id + ':video', { ...base, key: item.id + ':video', kind: 'video', file: item.video, name: item.video.name || '视频', url: localUrl(item.video.url), poster: localUrl(item.cover?.url || item.images?.[0]?.url || '') });
      const images = [...(item.cover ? [item.cover] : []), ...(item.images || [])];
      const seen = new Set();
      for (const image of images) {
        const url = localUrl(originalImageUrl(image));
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const messageId = String(image.name || '').match(/^([a-f0-9]{24})\./i)?.[1];
        const key = item.id + ':image:' + (messageId || image.url);
        assets.set(key, { ...base, key, kind: 'image', file: image, url, previewUrl: localUrl(image.url), name: image.name || '图片', title: item.title || image.name || '图片' });
      }
      if (!item.video?.url && item.mediaHint?.video) assets.set(item.id + ':pending', { ...base, key: item.id + ':pending', kind: 'video', name: '视频缺失', pending: true });
      if (!images.length && item.mediaHint?.imageUpgrade) assets.set(item.id + ':pending-image', { ...base, key: item.id + ':pending-image', kind: 'image', name: '图片缺失', pending: true });
    }
    return assets;
  }
  function preview(a) {
    if (a.pending) return `<div class="material-text-preview material-pending">◷<small>缺少${labels[a.kind]}文件</small></div>`;
    if (a.kind === 'image') return `<img src="${esc(a.previewUrl || a.url)}" alt="${esc(a.title)}" loading="lazy" draggable="false">`;
    if (a.kind === 'video') return a.poster ? `<img src="${esc(a.poster)}" alt="视频缩略图" loading="lazy" draggable="false"><span class="material-play" aria-hidden="true">▶</span>` : `<video src="${esc(a.url)}#t=0.1" muted preload="metadata" aria-label="视频缩略图"></video><span class="material-play" aria-hidden="true">▶</span>`;
    return `<div class="material-text-preview"><b>${esc(a.title)}</b><p>${esc((a.preview || a.desc).slice(0, 260))}</p></div>`;
  }
  function renderGrid() {
    const scope = $('#materialScope').value;
    const kind = $('#materialType').value;
    const query = $('#materialSearch').value.trim().toLowerCase();
    const ids = M.batch ? new Set(M.batch.itemIds) : null;
    const source = [...M.assets.values()].filter(a => scope !== 'latest' || !ids || ids.has(a.itemId));
    if (scope === 'latest' && M.batch) {
      const order = new Map(M.batch.itemIds.map((id, index) => [id, index]));
      source.sort((a, b) => order.get(a.itemId) - order.get(b.itemId));
    }
    const shown = source.filter(a => (kind === 'all' || a.kind === kind) && (!query || [a.title, a.desc, a.name, a.source].join(' ').toLowerCase().includes(query)));
    $('#materialLibraryHint').textContent = (scope === 'latest' ? (M.batch ? `上传时间 ${new Date(M.batch.completedAt).toLocaleString('zh-CN')} · ` : '尚无上传记录，暂展示最近入库素材 · ') : '历史素材（最近 500 条收件记录） · ') + `${shown.length} 项`;
    $('#materialGrid').innerHTML = shown.length ? shown.map(a => `<div class="material-tile ${M.selected.has(a.key) ? 'is-selected' : ''} ${a.pending ? 'is-pending' : ''}" data-material="${esc(a.key)}" draggable="${!a.pending}" tabindex="${a.pending ? '-1' : '0'}" role="checkbox" aria-checked="${M.selected.has(a.key)}" aria-disabled="${!!a.pending}" aria-label="选择${labels[a.kind]}：${esc(a.title)}"><div class="material-tile-preview">${preview(a)}<span class="material-kind">${labels[a.kind]}</span><span class="material-check" aria-hidden="true">${M.selected.has(a.key) ? '✓' : '+'}</span></div><div class="material-tile-caption"><b title="${esc(a.title)}">${esc(a.title)}</b><small>${esc(a.source)}${a.file?.sizeMB ? ' · ' + esc(a.file.sizeMB) + ' MB' : ''}</small></div></div>`).join('') : '<div class="material-grid-empty">没有匹配素材。可切换到历史素材，或在小程序里重新上传。</div>';
  }
  function renderTray() {
    const selected = [...M.selected.values()];
    const hasVideo = selected.some(a => a.kind === 'video');
    const cover = hasVideo ? selected.find(a => a.kind === 'image') : null;
    $('#materialSelectedCount').textContent = `${M.selected.size} 项`;
    $('#materialCreate').disabled = !M.selected.size || M.busy;
    $('#materialCreate').textContent = M.importingWord ? '正在识别Word…' : M.busy ? '正在生成草稿…' : '生成发布草稿';
    $('#materialSelection').innerHTML = M.selected.size ? selected.map(a => `<div class="material-selected-row" draggable="${M.busy ? 'false' : 'true'}" data-drag-material="${esc(a.key)}" title="拖动到「一键分发」或平台发布页"><span class="material-selected-icon">${a.kind === 'article' ? '≡' : a.kind === 'video' ? '▶' : '▧'}</span><div><b>${esc(a.title)}</b><small>${a === cover ? '视频封面（默认）' : labels[a.kind]}${a.file?.sizeMB ? ' · ' + esc(a.file.sizeMB) + ' MB' : ''}</small></div><button class="material-remove" data-remove-material="${esc(a.key)}" aria-label="移除${esc(a.title)}" ${M.busy ? 'disabled' : ''}>×</button></div>`).join('') : '<div class="material-tray-empty"><span>↓</span>尚未选择素材<br><small>从左侧拖入，或添加本地文件</small></div>';
  }
  function selectAsset(a, toggle = false) {
    if (M.busy || !a || a.pending) return;
    if (toggle && M.selected.has(a.key)) M.selected.delete(a.key);
    else {
      if (a.kind !== 'image' && [...M.selected.values()].some(x => x.kind === a.kind && x.key !== a.key)) return say(`一份草稿只能选择 1 ${a.kind === 'video' ? '个视频' : '篇文章'}，请先移除已选的${labels[a.kind]}。`, true);
      if (a.kind === 'image' && [...M.selected.values()].filter(x => x.kind === 'image').length >= 20 && !M.selected.has(a.key)) return say('每份草稿最多选择 20 张图片。', true);
      M.selected.set(a.key, a);
    }
    M.requestId = null;
    say(''); renderGrid(); renderTray();
  }
  let refreshing = null; // 同一次拉取只发一遍：一键分发打开素材箱时可能正好撞上收件箱的刷新
  async function refresh() {
    if (refreshing) return refreshing;
    M.loading = true;
    refreshing = (async () => {
      try {
        const [inbox, sync] = await Promise.all([api('/api/inbox?limit=500'), api('/api/wechat-sync')]);
        M.assets = buildAssets(inbox.items || []);
        M.batch = sync.sync?.lastBatch || null;
        M.batchKey = M.batch?.id || '';
        // Resolve repaired files by stable key without losing the user's selection.
        for (const [key, a] of M.selected) if (!a.local) {
          if (M.assets.has(key)) M.selected.set(key, M.assets.get(key));
          else M.selected.delete(key);
        }
        renderGrid(); renderTray();
      } catch (e) { $('#materialLibraryHint').textContent = '素材加载失败：' + e.message; }
      finally { M.loading = false; refreshing = null; }
    })();
    return refreshing;
  }
  async function addFiles(files) {
    if (M.busy) return;
    const errors = [];
    for (const file of files) {
      if (/\.docx?$/i.test(file.name)) {
        M.busy = true; M.importingWord = true; renderTray(); say('正在识别Word正文和图片…');
        try {
          if (!window.ArticleImport) throw new Error('文章导入组件尚未加载，请刷新页面');
          const imported = await ArticleImport.importWord(file);
          M.busy = false; M.importingWord = false;
          const key = 'word:' + crypto.randomUUID();
          const imageKeys = imported.images.map((_, index) => key + ':image:' + index);
          const article = { key, kind: 'article', local: true, title: file.name.replace(/\.docx?$/i, ''),
            name: file.name, desc: imported.text, preview: imported.text, source: 'Word导入',
            articleBlocks: imported.blocks, importImageKeys: imageKeys, topics: [] };
          // Only replace the selection after every paragraph/image was imported.
          clearSelection(); selectAsset(article);
          imported.images.forEach((image, index) => selectAsset({ key: imageKeys[index], kind: 'image', local: true,
            localFile: image, name: image.name, title: image.name, source: 'Word内嵌图片', url: URL.createObjectURL(image),
            file: { name: image.name, sizeMB: Math.round(image.size / 104857.6) / 10 } }));
          say('已识别Word正文和 ' + imported.images.length + ' 张图片；生成草稿后会保留文中位置。' + (imported.messages || []).map(message => typeof message === 'string' ? message : message.message).join('；'));
        } catch (error) { errors.push(file.name + '：' + error.message); }
        finally { M.busy = false; M.importingWord = false; renderTray(); }
        continue;
      }
      const kind = /^image\//.test(file.type) || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name) ? 'image' : /^video\//.test(file.type) || /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name) ? 'video' : /\.(txt|md|markdown)$/i.test(file.name) ? 'article' : '';
      if (!kind) { errors.push(file.name + '：仅支持图片、视频和 TXT/Markdown'); continue; }
      if (file.size > (kind === 'article' ? 2 * 1024 * 1024 : 1024 ** 3)) { errors.push(file.name + '：文件过大'); continue; }
      const key = `local:${file.name}:${file.size}:${file.lastModified}`;
      if (M.selected.has(key)) continue;
      const text = kind === 'article' ? (await file.text()).replace(/^\uFEFF/, '') : '';
      if (text.length > 20000) { errors.push(file.name + '：正文超过 20000 字，请拆分'); continue; }
      const a = { key, kind, local: true, localFile: file, file: { name: file.name, sizeMB: Math.round(file.size / 104857.6) / 10 }, title: file.name.replace(/\.[^.]+$/, ''), name: file.name, desc: text, preview: text, source: '本地文件' };
      if (kind !== 'article') a.url = URL.createObjectURL(file);
      selectAsset(a);
      if (!M.selected.has(key) && a.url) URL.revokeObjectURL(a.url);
    }
    if (errors.length) say(errors.join('；'), true);
  }
  async function assetFile(a) {
    if (a.localFile) return a.localFile;
    if (!localUrl(a.url)) throw new Error('素材地址不可用，请刷新后重试');
    const response = await fetch(a.url);
    if (!response.ok) throw new Error('素材文件已不存在，请刷新素材箱');
    return new File([await response.blob()], a.name || 'material', { type: response.headers.get('content-type') || 'application/octet-stream' });
  }
  function clearSelection() {
    for (const a of M.selected.values()) if (a.local && a.url) URL.revokeObjectURL(a.url);
    M.selected.clear(); M.requestId = null; renderGrid(); renderTray();
  }
  async function createDraft() {
    if (M.busy || !M.selected.size) return;
    M.busy = true; renderTray();
    try {
      const assets = [...M.selected.values()];
      const article = assets.find(a => a.kind === 'article');
      const video = assets.find(a => a.kind === 'video');
      const images = assets.filter(a => a.kind === 'image');
      const title = article?.title || video?.title || images[0]?.title || '素材草稿';
      const fd = new FormData();
      M.requestId ||= 'materials-' + crypto.randomUUID();
      fd.append('sourceMsgId', M.requestId);
      fd.append('source', 'material-box'); fd.append('sourceChat', '素材箱');
      fd.append('contentType', video ? 'video' : article ? 'article' : images.length ? 'imageText' : 'article');
      fd.append('title', title.slice(0, 200));
      fd.append('desc', article ? article.desc : '');
      if (article?.articleBlocks && !video) {
        const selectedIndex = new Map(images.map((image, index) => [image.key, index]));
        const originalKeys = article.importImageKeys || [];
        const blocks = article.articleBlocks.flatMap(block => block.type === 'text' ? [{ ...block }] :
          selectedIndex.has(originalKeys[block.imageIndex]) ? [{ type: 'image', imageIndex: selectedIndex.get(originalKeys[block.imageIndex]) }] : []);
        images.forEach((image, index) => { if (!originalKeys.includes(image.key)) blocks.push({ type: 'image', imageIndex: index }); });
        fd.append('articleBlocks', JSON.stringify(blocks));
      }
      fd.append('topics', (article?.topics || video?.topics || []).join(' '));
      // Video uploads contain only the selected video and explicitly chosen cover.
      if (video) fd.append('video', await assetFile(video));
      if (video && images.length) fd.append('cover', await assetFile(images[0]));
      for (const a of images) fd.append('images', await assetFile(a));
      const result = await api('/api/inbox', { method: 'POST', body: fd });
      clearSelection();
      $('#inboxStatus').value = 'pending,editing,submitted'; $('#inboxSearch').value = '';
      await window.InboxView.refresh();
      const target = [...document.querySelectorAll('.inbox-card')].find(el => el.dataset.id === result.item.id);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target?.classList.add('material-new-draft');
      const resized = [result.item.cover, ...(result.item.images || [])].filter(file => file && file.imageResize).length;
      say((resized ? `已自动缩小 ${resized} 张图片，原图已保留。` : '') + (video && images.length ? '已将所选图片设为视频封面。' : '') + '发布草稿已生成，请在下方完善文案并选择分发账号。');
    } catch (e) { say('生成失败：' + e.message, true); }
    finally { M.busy = false; renderTray(); }
  }
  /* 对外只读接口：一键分发复用同一份素材表（不复制数据、不重复请求），拖拽也共用同一个 MIME。 */
  window.AccountHubMaterials = {
    MIME,
    ensure: refresh,
    list: () => [...M.assets.values()].filter(a => !a.pending),
    get: key => M.assets.get(key) || null,
    file: assetFile,
  };

  function boot() {
    if (!$('#materialGrid')) return;
    ['#materialScope', '#materialType'].forEach(id => $(id).addEventListener('change', renderGrid));
    $('#materialSearch').addEventListener('input', renderGrid);
    $('#materialRefresh').addEventListener('click', refresh);
    $('#materialGrid').addEventListener('click', e => selectAsset(M.assets.get(e.target.closest('[data-material]')?.dataset.material), true));
    $('#materialGrid').addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); selectAsset(M.assets.get(e.target.closest('[data-material]')?.dataset.material), true); } });
    $('#materialGrid').addEventListener('dragstart', e => {
      const tile = e.target.closest('[data-material]');
      startDrag(e, M.assets.get(tile?.dataset.material));
    });
    // 已选的「待上传素材」行也能拖出去，和人已经挑好的东西保持一致
    $('#materialSelection').addEventListener('dragstart', e => {
      const row = e.target.closest('[data-drag-material]');
      startDrag(e, M.selected.get(row?.dataset.dragMaterial));
    });
    document.addEventListener('dragend', () => document.body.classList.remove('is-dragging-material'));
    const zone = $('#materialDropzone');
    zone.addEventListener('dragover', e => { if ([...e.dataTransfer.types].some(t => t === MIME || t === 'Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; zone.classList.add('is-dragover'); } });
    zone.addEventListener('dragleave', e => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('is-dragover'); });
    zone.addEventListener('drop', async e => { e.preventDefault(); zone.classList.remove('is-dragover'); if (M.busy) return; const key = e.dataTransfer.getData(MIME); if (key) selectAsset(M.assets.get(key)); else await addFiles(e.dataTransfer.files); });
    // Prevent an accidental file drop from navigating away and losing the draft.
    document.addEventListener('dragover', e => { if (!$('#view-inbox').classList.contains('hidden') && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
    document.addEventListener('drop', e => { if (!$('#view-inbox').classList.contains('hidden') && [...e.dataTransfer.types].includes('Files') && !zone.contains(e.target)) { e.preventDefault(); say('请将文件拖到素材箱的「待上传素材」区域。'); } });
    $('#materialSelection').addEventListener('click', e => { const key = e.target.closest('[data-remove-material]')?.dataset.removeMaterial; if (!key || M.busy) return; const a = M.selected.get(key); if (a?.local && a.url) URL.revokeObjectURL(a.url); M.selected.delete(key); M.requestId = null; say(''); renderGrid(); renderTray(); });
    $('#materialFiles').addEventListener('change', async e => { await addFiles(e.target.files); e.target.value = ''; });
    $('#materialClear').addEventListener('click', () => { if (!M.busy) { clearSelection(); say(''); } });
    $('#materialCreate').addEventListener('click', createDraft);
    document.addEventListener('accounthub:inbox-loaded', refresh);
    // 手动上传落库后会带一批新条目：切到「本次上传」并刷新素材箱
    document.addEventListener('accounthub:sync-status', e => {
      const sync = e.detail;
      if (!sync || !sync.lastBatch?.id || sync.lastBatch.id === M.batchKey) return;
      $('#materialScope').value = 'latest'; $('#materialType').value = 'all'; $('#materialSearch').value = '';
      refresh();
    });
    renderTray(); refresh();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
