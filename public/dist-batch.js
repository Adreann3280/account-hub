'use strict';
/* 一键发布 · 批量队列
 *
 * 加法式模块：不改 app.js，只挂在这一页已有的全局状态与函数上。
 * 依赖（app.js / schedule-picker.js / article-import.js 里的全局词法绑定或函数声明）：
 *   S、$、$$、esc、toast、api、apiForm、applyDistType、setInputFiles、scheduleAutoPreview、
 *   syncDistGuard、renderDistAccounts、syncDistAccountChecks、renderArticleCoverPanel、
 *   renderCoverPanel、renderMediaReport、renderDistPreview、ensureDistArticleEditor、
 *   coverInput、COVER_SLOTS、platformSupportsType、distProprietaryAllows、activeAccounts、
 *   isJobDone、renderDistJob、loadDistHistory、goalToMode、distExecutionMode、
 *   SchedulePicker、ArticleImport
 *
 * 语义：一条队列项 = 一份内容 + 一组目标账号；批量执行时逐条 POST /api/distribute/run，
 * 等上一条 job 结束再发下一条 —— 同平台串行、账号间隔、跨链冷却都仍由现有发布链保证。
 */
(() => {
  const q = (sel, root = document) => root.querySelector(sel);
  const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const TYPE_LABEL = { video: '视频', imageText: '图文', article: '文章' };
  const STATUS_META = {
    ready: ['待分发', 'pill-gray'],
    running: ['分发中…', 'pill-run'],
    done: ['已完成', 'pill-ok'],
    partial: ['部分完成', 'pill-warn'],
    failed: ['失败', 'pill-bad'],
    invalid: ['待修正', 'pill-bad'],
    scheduled: ['已定时', 'pill-run'],
    /* 刷新终止：不是失败，是"先停在这儿"。这条仍然可以再点「分发」重来一次 */
    stopped: ['已终止', 'pill-gray'],
  };
  const FINAL_STATUS = ['done', 'partial', 'failed', 'invalid', 'scheduled', 'stopped'];

  const B = {
    items: [],
    editingId: null,
    running: false,
    stop: false,
    loading: false,
    seq: 0,
    autoTimer: null,
  };

  /* ---------------- 小工具 ---------------- */
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clone = (value) => {
    if (value == null) return value;
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
  };
  const fileExt = (name) => {
    const m = String(name || '').match(/\.([^.\\/]+)$/);
    return m ? m[1].toLowerCase() : '';
  };
  const fileBase = (name) => String(name || '').replace(/\.[^.\\/]+$/, '').trim();
  const isVideoFile = (f) => /^video\//.test(f.type || '') || ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(fileExt(f.name));
  const isImageFile = (f) => /^image\//.test(f.type || '') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'].includes(fileExt(f.name));
  const isDocxFile = (f) => ['docx', 'doc'].includes(fileExt(f.name));
  const isTextFile = (f) => ['txt', 'md', 'markdown'].includes(fileExt(f.name));
  const isDistributeVisible = () => {
    const view = q('#view-distribute');
    return !!view && !view.classList.contains('hidden');
  };
  const fmtMB = (size) => {
    const n = Number(size) || 0;
    if (!n) return '';
    return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  };
  const accountName = (a) => (a && (a.nickname || a.name || a.platform)) || '账号';
  const formatWhen = (value) => {
    if (!value) return '';
    try { return SchedulePicker.format(value); } catch (_) { return value; }
  };
  const firstLine = (text) => String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || '';

  function formDefaults() {
    return {
      declaration: (q('#distDeclaration') && q('#distDeclaration').value) || '无需声明',
      copyright: (q('#distCopyright') && q('#distCopyright').value) || '原创',
    };
  }

  function cloneArticleCovers(src) {
    const out = {};
    for (const [platform, slots] of Object.entries(src || {})) {
      const row = {};
      for (const [slot, cover] of Object.entries(slots || {})) {
        if (cover && cover.file) row[slot] = Object.assign({}, cover);
      }
      if (Object.keys(row).length) out[platform] = row;
    }
    return out;
  }

  /** 纯文本按单独一行 --- 切成多篇；没有分隔符就是一篇 */
  function splitText(raw) {
    return String(raw || '')
      .replace(/\r\n/g, '\n')
      .split(/\n\s*-{3,}\s*\n/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const lines = part.split('\n');
        const title = (lines[0] || '').replace(/^#+\s*/, '').trim().slice(0, 60);
        let body = lines.slice(1).join('\n').trim();
        if (!body) body = part;
        return { title, body };
      });
  }

  /* ---------------- 队列项 ---------------- */
  function nextId() {
    B.seq += 1;
    return 'b' + Date.now().toString(36) + '-' + B.seq;
  }

  function newItem(patch = {}) {
    const defaults = formDefaults();
    const item = {
      id: nextId(),
      contentType: patch.contentType || 'video',
      title: String(patch.title || ''),
      desc: String(patch.desc || ''),
      blocks: Array.isArray(patch.blocks) ? patch.blocks : null,
      topics: String(patch.topics || ''),
      declaration: patch.declaration || defaults.declaration,
      copyright: patch.copyright || defaults.copyright,
      video: patch.video || null,
      covers: Object.assign({ portrait: null, landscape: null }, patch.covers || {}),
      videoMeta: patch.videoMeta ? clone(patch.videoMeta) : null,
      coversMeta: clone(patch.coversMeta || {}) || {},
      coverRoute: clone(patch.coverRoute || {}) || {},
      images: (patch.images || []).slice(0, 20),
      articleCovers: cloneArticleCovers(patch.articleCovers),
      accountIds: (patch.accountIds || []).slice(),
      overrides: clone(patch.overrides || {}) || {},
      schedule: String(patch.schedule || ''),
      goal: patch.goal === 'submit' ? 'submit' : 'upload',
      status: 'ready',
      jobId: '',
      message: '',
      addedAt: Date.now(),
      source: patch.source || '',
    };
    B.items.push(item);
    renderBatch();
    return item;
  }

  function safeArticleSnapshot() {
    try {
      if (typeof distArticleEditor !== 'undefined' && distArticleEditor) return distArticleEditor.snapshot();
    } catch (_) { /* 编辑器内容非法时退回空快照 */ }
    return null;
  }

  /** 把当前「内容」表单抓成一个可入队/可回写的纯数据对象 */
  function snapshotForm() {
    const article = S.distType === 'article' ? safeArticleSnapshot() : null;
    const covers = { portrait: null, landscape: null };
    COVER_SLOTS.forEach((slot) => {
      const input = coverInput(slot);
      covers[slot] = (input && input.files && input.files[0]) || null;
    });
    const images = S.distType === 'article'
      ? ((article && article.images) || [])
      : S.distType === 'imageText' ? Array.from(($('#distImages') && $('#distImages').files) || []) : [];
    return {
      contentType: S.distType,
      title: String(($('#distTitle') && $('#distTitle').value) || '').trim(),
      desc: article ? article.text : String(($('#distDesc') && $('#distDesc').value) || ''),
      blocks: article ? article.blocks : null,
      topics: String(($('#distTopics') && $('#distTopics').value) || '').trim(),
      declaration: (q('#distDeclaration') && q('#distDeclaration').value) || '无需声明',
      copyright: (q('#distCopyright') && q('#distCopyright').value) || '原创',
      video: S.distType === 'video' ? ((q('#distVideo') && q('#distVideo').files && q('#distVideo').files[0]) || null) : null,
      covers: S.distType === 'video' ? covers : { portrait: null, landscape: null },
      videoMeta: S.distType === 'video' ? clone(S.videoMeta) : null,
      coversMeta: S.distType === 'video' ? (clone(S.coversMeta) || {}) : {},
      coverRoute: S.distType === 'video' ? (clone(S.coverRoute) || {}) : {},
      images: images.slice(0, 20),
      articleCovers: S.distType === 'article' ? cloneArticleCovers(distArticleCovers) : {},
      accountIds: S.distAccountIds.slice(),
      overrides: clone(S.distOverrides || {}) || {},
      schedule: String(($('#distSchedule') && $('#distSchedule').value) || ''),
      goal: S.distGoal === 'submit' ? 'submit' : 'upload',
    };
  }

  /* ---------------- 加内容 ---------------- */
  async function addFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return 0;
    const videos = files.filter(isVideoFile);
    const images = files.filter(isImageFile);
    const docx = files.filter(isDocxFile);
    const texts = files.filter(isTextFile);
    const ignored = files.filter((f) => !isVideoFile(f) && !isImageFile(f) && !isDocxFile(f) && !isTextFile(f));
    let added = 0;

    videos.forEach((file) => {
      newItem({ contentType: 'video', title: fileBase(file.name), video: file, source: 'file' });
      added += 1;
    });

    for (const file of docx) {
      try {
        const result = await ArticleImport.importWord(file);
        newItem({
          contentType: 'article',
          title: fileBase(file.name) || firstLine(result.text),
          desc: result.text,
          blocks: result.blocks,
          images: result.images || [],
          source: 'file',
        });
        added += 1;
      } catch (error) {
        toast('Word 导入失败（' + file.name + '）：' + error.message, 'err', 4600);
      }
    }

    for (const file of texts) {
      let raw = '';
      try { raw = await file.text(); } catch (_) { raw = ''; }
      const chunks = splitText(raw);
      if (!chunks.length) {
        toast('文件是空的：' + file.name, 'warn', 3600);
        continue;
      }
      chunks.forEach((chunk) => {
        newItem({ contentType: 'article', title: chunk.title, desc: chunk.body, source: 'file' });
        added += 1;
      });
    }

    if (images.length) {
      newItem({
        contentType: 'imageText',
        title: fileBase(images[0].name),
        images,
        source: 'file',
      });
      added += 1;
    }

    if (ignored.length) toast('已忽略 ' + ignored.length + ' 个不支持的文件', 'warn', 3600);
    if (added) {
      renderBatch();
      toast('已加入 ' + added + ' 条批量任务', 'ok', 2600);
    }
    return added;
  }

  function addFromForm() {
    if (B.running) return toast('批量分发进行中，先等它跑完', 'warn');
    const snap = snapshotForm();
    const empty = !snap.title && !snap.desc && !snap.video && !snap.images.length;
    if (empty) return toast('当前内容为空：先填写标题、正文或选择素材', 'warn', 3600);
    newItem(Object.assign(snap, { source: 'form' }));
    toast('已把当前内容加入批量队列', 'ok', 2600);
  }

  async function onPaste(event) {
    if (!isDistributeVisible() || B.running) return;
    const target = event.target;
    if (target && target.closest && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
    const data = event.clipboardData;
    if (!data) return;
    const files = Array.from(data.files || []);
    const text = String(data.getData('text/plain') || '');
    const html = String(data.getData('text/html') || '');
    if (!files.length && !text.trim() && !html.trim()) return;
    event.preventDefault();
    event.stopPropagation();

    if (files.length) {
      await addFiles(files);
      return;
    }
    const chunks = splitText(text);
    if (chunks.length > 1 || !html.trim()) {
      chunks.forEach((chunk) => newItem({ contentType: 'article', title: chunk.title, desc: chunk.body, source: 'paste' }));
      renderBatch();
      toast('已从剪贴板加入 ' + chunks.length + ' 条文章', 'ok', 2800);
      return;
    }
    try {
      const result = await ArticleImport.fromClipboard({ files: [], getData: (type) => data.getData(type) || '' });
      if (!result.text.trim() && !result.images.length) throw new Error('没有识别到可用的文字或图片');
      newItem({
        contentType: 'article',
        title: firstLine(result.text).replace(/^#+\s*/, '').slice(0, 60),
        desc: result.text,
        blocks: result.blocks,
        images: (result.images || []).slice(0, 20),
        source: 'paste',
      });
      renderBatch();
      toast('已从剪贴板加入 1 篇文章', 'ok', 2600);
    } catch (error) {
      toast('粘贴识别失败：' + error.message, 'err', 4200);
    }
  }

  /* ---------------- 微调：表单 ⇄ 队列项 ---------------- */
  function resetDistForm() {
    ['#distVideo', '#distImages', '#distCoverPortrait', '#distCoverLandscape'].forEach((sel) => setInputFiles(sel, []));
    if (q('#distTitle')) q('#distTitle').value = '';
    if (q('#distDesc')) q('#distDesc').value = '';
    if (q('#distTopics')) q('#distTopics').value = '';
    if (q('#distDeclaration')) q('#distDeclaration').value = '无需声明';
    if (q('#distCopyright')) q('#distCopyright').value = '原创';
    S.videoMeta = null;
    S.coversMeta = { portrait: null, landscape: null };
    S.coverMeta = null;
    S.coverRoute = {};
    S.mediaCheck = null;
    S.mediaRejected = null;
    S.distPreview = null;
    distArticleModeDraft = null;
    distArticleCovers = {};
    try { if (typeof distArticleEditor !== 'undefined' && distArticleEditor) distArticleEditor.clear(); } catch (_) { }
    try { renderArticleCoverPanel(); } catch (_) { }
    try { renderCoverPanel(); } catch (_) { }
    try { renderMediaReport(); } catch (_) { }
    try { renderDistPreview(); } catch (_) { }
    try { SchedulePicker.setValue(''); } catch (_) { }
  }

  function replaceArticleCovers(covers) {
    distArticleCovers = cloneArticleCovers(covers);
    // 用真实的 File 引用覆盖 JSON 里丢不掉的那部分（cloneArticleCovers 已保留引用）
  }

  async function loadItem(id) {
    const item = B.items.find((x) => x.id === id);
    if (!item) return;
    if (B.running) return toast('批量分发进行中，先等它跑完再微调', 'warn', 3200);
    if (B.editingId && B.editingId !== id) captureForm();
    B.editingId = id;
    B.loading = true;
    try {
      resetDistForm();
      applyDistType(item.contentType, { silent: true });
      if (q('#distTitle')) q('#distTitle').value = item.title || '';
      if (q('#distDesc')) q('#distDesc').value = item.desc || '';
      if (q('#distTopics')) q('#distTopics').value = item.topics || '';
      if (q('#distDeclaration')) q('#distDeclaration').value = item.declaration || '无需声明';
      if (q('#distCopyright')) q('#distCopyright').value = item.copyright || '原创';
      S.distGoal = item.goal === 'submit' ? 'submit' : 'upload';
      qa('#distModes input[name="distGoal"]').forEach((input) => {
        input.checked = input.value === S.distGoal;
        const card = input.closest('.mode-card');
        if (card) card.classList.toggle('active', input.checked);
      });
      S.distAccountIds = (item.accountIds || []).slice();
      if (S.accounts.length) {
        renderDistAccounts();
        if (typeof syncDistAccountChecks === 'function') syncDistAccountChecks();
      }
      S.distOverrides = clone(item.overrides || {}) || {};

      if (item.contentType === 'video') {
        setInputFiles('#distVideo', item.video ? [item.video] : []);
        COVER_SLOTS.forEach((slot) => {
          const file = item.covers && item.covers[slot];
          setInputFiles(slot === 'portrait' ? '#distCoverPortrait' : '#distCoverLandscape', file ? [file] : []);
        });
        if (item.videoMeta) S.videoMeta = clone(item.videoMeta);
        if (item.coversMeta) S.coversMeta = Object.assign({ portrait: null, landscape: null }, clone(item.coversMeta));
        if (item.coverRoute) S.coverRoute = clone(item.coverRoute) || {};
      } else if (item.contentType === 'imageText') {
        setInputFiles('#distImages', item.images || []);
      } else {
        setInputFiles('#distImages', item.images || []);
        const editor = ensureDistArticleEditor();
        if (editor) {
          distArticleModeDraft = item.blocks
            ? { text: item.desc || '', blocks: clone(item.blocks), images: (item.images || []).slice() }
            : null;
          // reset() 已经把「正文 + 【图片 N】标记」写回 #distDesc；这里不能再写纯文本
          // item.desc，否则标记和 lastTextValue 全被覆盖，下一次 snapshot 会把
          // articleBlocks 的 html 与图片位置全部压平（批量微调丢排版的根因）。
          editor.reset({ text: item.desc || '', blocks: clone(item.blocks) || undefined, files: (item.images || []).slice() });
        } else if (q('#distDesc')) {
          q('#distDesc').value = item.desc || '';
        }
      }

      replaceArticleCovers(item.articleCovers);
      try { renderArticleCoverPanel(); } catch (_) { }
      try { SchedulePicker.setValue(item.schedule || ''); } catch (_) { }
      try { syncDistGuard(); } catch (_) { }
      try { scheduleAutoPreview(); } catch (_) { }
    } finally {
      B.loading = false;
      renderBatch();
    }
    const index = B.items.indexOf(item) + 1;
    const bar = q('#distBatchEditBar');
    if (bar) {
      bar.classList.remove('hidden');
      const name = q('#distBatchEditName');
      if (name) name.textContent = '第 ' + index + ' 条 · ' + (item.title || '（未命名）');
    }
    const content = q('#distContent');
    if (content && content.scrollIntoView) content.scrollIntoView({ behavior: 'smooth', block: 'start' });
    toast('已载入第 ' + index + ' 条，改完会自动保存到这一条', 'ok', 3000);
  }

  function captureForm() {
    const item = B.items.find((x) => x.id === B.editingId);
    if (!item || B.loading) return;
    const snap = snapshotForm();
    item.contentType = snap.contentType;
    item.title = snap.title;
    item.desc = snap.desc;
    item.blocks = snap.blocks;
    item.topics = snap.topics;
    item.declaration = snap.declaration;
    item.copyright = snap.copyright;
    item.video = snap.video;
    item.covers = snap.covers;
    item.videoMeta = snap.videoMeta;
    item.coversMeta = snap.coversMeta;
    item.coverRoute = snap.coverRoute;
    item.images = snap.images;
    item.articleCovers = snap.articleCovers;
    item.accountIds = snap.accountIds;
    item.overrides = snap.overrides;
    item.schedule = snap.schedule;
    item.goal = snap.goal;
    if (item.status === 'invalid') {
      item.status = 'ready';
      item.message = '';
    }
    renderBatch();
  }

  function scheduleCapture() {
    if (B.loading || !B.editingId) return;
    clearTimeout(B.autoTimer);
    B.autoTimer = setTimeout(captureForm, 250);
  }

  function finishEdit() {
    if (!B.editingId) return;
    captureForm();
    B.editingId = null;
    const bar = q('#distBatchEditBar');
    if (bar) bar.classList.add('hidden');
    renderBatch();
    toast('微调已保存', 'ok', 2200);
  }

  function showEditBar() {
    if (!B.editingId) return;
    const item = B.items.find((x) => x.id === B.editingId);
    const bar = q('#distBatchEditBar');
    if (!bar || !item) return;
    bar.classList.remove('hidden');
    const name = q('#distBatchEditName');
    if (name) name.textContent = '第 ' + (B.items.indexOf(item) + 1) + ' 条 · ' + (item.title || '（未命名）');
  }

  /* ---------------- 校验 / 表单构建 ---------------- */
  function validateItem(item) {
    const errors = [];
    const type = item.contentType;
    if (!String(item.title || '').trim()) errors.push('缺标题');
    if (type === 'video' && !item.video) errors.push('缺视频');
    if (type === 'imageText' && !(item.images || []).length) errors.push('缺图片');
    if (type === 'article' && !String(item.desc || '').trim()) errors.push('缺正文');
    const ids = item.accountIds || [];
    if (!ids.length) {
      errors.push('未选账号');
    } else {
      const bad = [];
      for (const id of ids) {
        const account = activeAccounts().find((a) => a.id === id);
        if (!account) { bad.push('账号已不存在'); continue; }
        if (!platformSupportsType(account.platform, type)) bad.push(accountName(account) + ' 不支持' + (TYPE_LABEL[type] || type));
        else if (!distProprietaryAllows(account.platform)) bad.push(accountName(account) + ' 属于未开启的专有平台');
      }
      if (bad.length) errors.push(bad.slice(0, 2).join('、') + (bad.length > 2 ? ' 等 ' + bad.length + ' 个' : ''));
    }
    if (item.schedule) {
      try { SchedulePicker.toISO(item.schedule); } catch (_) { errors.push('定时时间无效'); }
    }
    return errors;
  }

  function buildFormFromItem(item) {
    const fd = new FormData();
    const type = item.contentType;
    if (type === 'imageText' || type === 'article') {
      (item.images || []).slice(0, 20).forEach((file) => fd.append('images', file));
    } else if (type === 'video') {
      if (item.video) fd.append('video', item.video);
      COVER_SLOTS.forEach((slot) => {
        const file = item.covers && item.covers[slot];
        if (!file) return;
        const field = slot === 'portrait' ? 'coverPortrait' : 'coverLandscape';
        fd.append(field, file);
        const meta = item.coversMeta && item.coversMeta[slot];
        if (meta && meta.width) fd.append(field + 'Width', meta.width);
        if (meta && meta.height) fd.append(field + 'Height', meta.height);
      });
      if (item.videoMeta) {
        if (item.videoMeta.width) fd.append('videoWidth', item.videoMeta.width);
        if (item.videoMeta.height) fd.append('videoHeight', item.videoMeta.height);
        if (item.videoMeta.durationSec) fd.append('videoDuration', item.videoMeta.durationSec);
      }
      if (item.coverRoute && Object.keys(item.coverRoute).length) fd.append('coverRoute', JSON.stringify(item.coverRoute));
    }
    fd.append('contentType', type);
    fd.append('title', String(item.title || '').trim());
    fd.append('desc', item.desc || '');
    if (type === 'article' && item.blocks) fd.append('articleBlocks', JSON.stringify(item.blocks));
    if (type === 'article') {
      const platforms = new Set((item.accountIds || [])
        .map((id) => { const account = activeAccounts().find((a) => a.id === id); return account && account.platform; })
        .filter(Boolean));
      for (const platform of platforms) {
        const slots = (item.articleCovers || {})[platform] || {};
        for (const [slot, cover] of Object.entries(slots)) {
          if (['main', 'portrait'].includes(slot) && cover && cover.file) {
            fd.append('articleCover_' + platform + '_' + slot, cover.file);
          }
        }
      }
    }
    fd.append('topics', String(item.topics || '').trim());
    fd.append('declaration', item.declaration || '');
    fd.append('copyright', item.copyright || '原创');
    fd.append('accountIds', JSON.stringify(item.accountIds || []));
    fd.append('overrides', JSON.stringify(item.overrides || {}));
    if (item.schedule) fd.append('scheduledAt', SchedulePicker.toISO(item.schedule));
    fd.append('mode', goalToMode(item.goal || 'upload'));
    fd.append('goal', item.goal || 'upload');
    fd.append('executionMode', distExecutionMode(item.goal || 'upload'));
    return fd;
  }

  /* ---------------- 执行 ---------------- */
  function renderCurrentJob() {
    if (!S.distJob) return;
    try { if (typeof renderDistJob === 'function') renderDistJob(S.distJob, 'dist'); } catch (_) { }
  }

  function outcomeOf(job, item) {
    if (!job) return 'failed';
    if (job.status === 'scheduled') return 'scheduled';
    const all = Array.isArray(job.items) ? job.items : [];
    const ids = new Set(item.accountIds || []);
    const mine = all.filter((row) => ids.has(row.accountId));
    const rows = mine.length ? mine : all;
    const states = rows.map((row) => row.status);
    /* 用户点刷新把这条任务停了：不是失败，也不是"跑完了"。
     * 条目还可以再分发一次，所以单独一档「已终止」—— 显示成失败会误导人去查平台。 */
    if (job.status === 'cancelled' || job.status === 'canceled') {
      return states.includes('success') ? 'partial' : 'stopped';
    }
    if (rows.length && rows.every((row) => row.status === 'skipped')) return 'partial';
    if (states.some((s) => ['need_confirm', 'paused', 'blocked', 'retry_wait'].includes(s))) return 'partial';
    if (states.includes('failed')) return states.includes('success') ? 'partial' : 'failed';
    if (['finished', 'done'].includes(job.status)) return 'done';
    return 'partial';
  }

  function summarizeJob(job, item) {
    const all = Array.isArray(job && job.items) ? job.items : [];
    const ids = new Set(item.accountIds || []);
    const mine = all.filter((row) => ids.has(row.accountId));
    const rows = mine.length ? mine : all;
    const count = (state) => rows.filter((row) => row.status === state).length;
    const parts = ['成功 ' + count('success')];
    if (count('failed')) parts.push('失败 ' + count('failed'));
    if (count('need_confirm')) parts.push('待确认 ' + count('need_confirm'));
    if (!rows.length) parts.push('无条目返回');
    return parts.join(' · ');
  }

  async function waitJob(item) {
    const jobId = item.jobId;
    let misses = 0;
    for (let attempt = 0; attempt < 900; attempt += 1) {
      await sleep(2000);
      let job = null;
      try {
        job = await api('/api/jobs/' + encodeURIComponent(jobId), { signal: AbortSignal.timeout(15000) });
      } catch (_) { job = null; }
      if (job) {
        misses = 0;
        S.distJob = job;
        S.distJobId = jobId;
        renderCurrentJob();
        item.message = summarizeJob(job, item);
        renderBatch();
        if (isJobDone(job)) return job;
      } else if ((misses += 1) >= 15) {
        // 连续 30 秒拿不到任务状态：大概率是服务重启或任务被清理，别无限等
        return null;
      }
      if (!B.stop && item.status !== 'running') item.status = 'running';
    }
    return null;
  }

  async function runItems(list) {
    if (B.running || !list.length) return;
    B.running = true;
    B.stop = false;
    S.distBusy = true;
    try { syncDistGuard(); } catch (_) { }
    renderBatch();

    let ok = 0;
    let bad = 0;
    let skipped = 0;
    let stoppedCount = 0;
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index];
      if (B.stop) { skipped += list.length - index; break; }
      const errors = validateItem(item);
      if (errors.length) {
        item.status = 'invalid';
        item.message = errors.join('；');
        bad += 1;
        renderBatch();
        continue;
      }
      item.status = 'running';
      item.message = '';
      renderBatch();
      try {
        const fd = buildFormFromItem(item);
        const result = await apiForm('/api/distribute/run', fd);
        if (!result || !result.jobId) throw new Error('服务端没有返回任务号');
        item.jobId = result.jobId;
        S.distJobId = result.jobId;
        if (result.scheduledAt) {
          item.status = 'scheduled';
          item.message = '定时分发：' + formatWhen(item.schedule);
          S.distJob = { id: result.jobId, status: 'scheduled' };
          ok += 1;
        } else {
          S.distJob = { id: result.jobId, status: 'pending' };
          renderCurrentJob();
          const job = await waitJob(item);
          if (!job) {
            item.status = 'failed';
            item.message = '等待任务结果超时（服务可能重启过）';
            bad += 1;
          } else {
            item.status = outcomeOf(job, item);
            item.message = summarizeJob(job, item);
            if (item.status === 'done') ok += 1;
            else if (item.status === 'stopped') stoppedCount += 1;
            else bad += 1;
          }
        }
      } catch (error) {
        item.status = error && error.payload && error.payload.code ? 'invalid' : 'failed';
        item.message = (error && error.message) || '分发失败';
        bad += 1;
      }
      renderBatch();
      if (B.stop) { skipped += Math.max(0, list.length - index - 1); break; }
      if (index < list.length - 1 && item.status !== 'scheduled') await sleep(4000);
    }

    B.running = false;
    B.stop = false;
    S.distBusy = false;
    try { syncDistGuard(); } catch (_) { }
    renderBatch();
    const parts = ['成功 ' + ok];
    if (bad) parts.push('失败/待修 ' + bad);
    if (stoppedCount) parts.push('已终止 ' + stoppedCount);
    if (skipped) parts.push('未执行 ' + skipped);
    toast('批量分发结束：' + parts.join(' · '), bad ? 'warn' : 'ok', 5200);
    if (typeof loadDistHistory === 'function') {
      try { await loadDistHistory(); } catch (_) { }
    }
  }

  function runBatch() {
    if (B.running) return toast('批量分发已经在跑了', 'warn');
    if (!B.items.length) return toast('批量队列为空：先粘贴或拖入内容', 'warn', 3600);
    if (B.editingId) finishEdit();
    let list = B.items.filter((item) => !['done', 'scheduled', 'running'].includes(item.status));
    if (!list.length) return toast('没有待分发的条目（已完成的不会自动重发）', 'warn', 3600);
    const invalid = list
      .map((item) => ({ item, errors: validateItem(item) }))
      .filter((row) => row.errors.length);
    if (invalid.length) {
      const detail = invalid.slice(0, 5)
        .map((row) => '第 ' + (B.items.indexOf(row.item) + 1) + ' 条：' + row.errors.join('、'))
        .join('\n');
      const rest = list.length - invalid.length;
      if (!rest || !window.confirm('有 ' + invalid.length + ' 条没通过检查：\n' + detail + '\n\n仍要继续分发其余 ' + rest + ' 条吗？')) {
        invalid.forEach((row) => { row.item.status = 'invalid'; row.item.message = row.errors.join('；'); });
        renderBatch();
        return;
      }
      list = list.filter((item) => !invalid.some((row) => row.item === item));
    } else if (!window.confirm('将按顺序分发 ' + list.length + ' 条内容：每条跑完再开始下一条，同一平台仍串行。确定开始？')) {
      return;
    }
    runItems(list);
  }

  function runOne(item) {
    if (B.running) return toast('批量分发进行中，先等它跑完', 'warn');
    const errors = validateItem(item);
    if (errors.length) {
      item.status = 'invalid';
      item.message = errors.join('；');
      renderBatch();
      return toast('这条还不能发：' + errors.join('、'), 'warn', 4200);
    }
    if (item.status === 'done' && !window.confirm('这一条已经分发过，确定再发一次？')) return;
    runItems([item]);
  }

  function applyAccountsToAll() {
    if (B.running) return;
    const ids = S.distAccountIds.slice();
    if (!ids.length) return toast('先在目标账号里勾选账号，再应用', 'warn', 3600);
    let changed = 0;
    for (const item of B.items) {
      const valid = ids.filter((id) => {
        const account = activeAccounts().find((a) => a.id === id);
        return account && platformSupportsType(account.platform, item.contentType)
          && distProprietaryAllows(account.platform);
      });
      if (valid.length) { item.accountIds = valid; changed += 1; }
    }
    renderBatch();
    toast(changed ? '已把当前 ' + ids.length + ' 个账号应用到 ' + changed + ' 条（不支持的平台已跳过）' : '当前账号没有一条能用（内容类型或专有平台不匹配）', changed ? 'ok' : 'warn', 3800);
  }

  function removeItem(id) {
    if (B.running) return;
    const index = B.items.findIndex((x) => x.id === id);
    if (index < 0) return;
    const item = B.items[index];
    if (['done', 'scheduled'].includes(item.status) && !window.confirm('这一条已经分发过，确定从队列移除？历史记录仍在。')) return;
    B.items.splice(index, 1);
    if (B.editingId === id) {
      B.editingId = null;
      const bar = q('#distBatchEditBar');
      if (bar) bar.classList.add('hidden');
    }
    renderBatch();
  }

  function clearBatch() {
    if (B.running) return toast('批量分发进行中，先等它跑完', 'warn');
    if (!B.items.length) return;
    if (B.items.some((item) => ['done', 'scheduled'].includes(item.status))
      && !window.confirm('队列里有已分发/已定时的条目，清空后只保留在历史记录里，确定？')) return;
    B.items = [];
    B.editingId = null;
    const bar = q('#distBatchEditBar');
    if (bar) bar.classList.add('hidden');
    renderBatch();
  }

  /* ---------------- 渲染 ---------------- */
  function statusMeta(item) {
    return STATUS_META[item.status] || STATUS_META.ready;
  }

  function metaText(item) {
    const parts = [TYPE_LABEL[item.contentType] || item.contentType, (item.accountIds || []).length + ' 个账号'];
    if (item.contentType === 'video' && item.video) parts.push(fmtMB(item.video.size));
    if (item.contentType !== 'video' && (item.images || []).length) parts.push(item.images.length + ' 张图');
    if (item.contentType === 'article' && item.desc) parts.push(String(item.desc.length) + ' 字');
    if (item.schedule) parts.push('定时 ' + formatWhen(item.schedule));
    return parts.join(' · ');
  }

  function renderBatch() {
    const list = q('#distBatchList');
    if (!list) return;
    const scrollTop = list.scrollTop;
    const lock = B.running ? ' disabled' : '';
    const total = B.items.length;
    const count = q('#distBatchCount');
    if (count) count.textContent = total ? total + ' 条' : '空';
    const hint = q('#distBatchHint');
    if (hint) {
      /* 刷新按钮走的是 stopHard：那条已经就地标成「已终止」，不会再慢慢跑完，
       * 所以文案不能再说「当前这条跑完就停」。 */
      const stoppedNow = B.items.some((item) => item.status === 'stopped');
      hint.textContent = B.running
        ? (B.stop
          ? (stoppedNow ? '正在停止：当前这条已终止，队列里剩下的不会再开跑' : '正在停止：当前这条跑完就停')
          : '批量分发中：按顺序逐条执行，每条跑完再开始下一条…')
        : '按顺序逐条分发；每条能单独微调，已完成的不会自动重发';
    }
    const runBtn = q('#btnDistBatchRun');
    if (runBtn) runBtn.disabled = B.running || !total;
    const stopBtn = q('#btnDistBatchStop');
    if (stopBtn) stopBtn.disabled = !B.running || B.stop;
    const applyBtn = q('#btnDistBatchApplyAccounts');
    if (applyBtn) applyBtn.disabled = B.running || !total;
    const clearBtn = q('#btnDistBatchClear');
    if (clearBtn) clearBtn.disabled = B.running || !total;

    list.innerHTML = B.items.map((item, index) => {
      const [label, pillClass] = statusMeta(item);
      const editing = B.editingId === item.id;
      const actionLabel = item.status === 'done' ? '重发' : item.status === 'running' ? '分发中…' : '分发';
      return '<li class="dist-batch-item ' + item.status + (editing ? ' editing' : '') + '" data-batch-id="' + esc(item.id) + '">'
        + '<span class="dist-batch-type">' + esc(TYPE_LABEL[item.contentType] || item.contentType) + '</span>'
        + '<div class="dist-batch-copy"><b title="' + esc(item.title || '（未命名）') + '">' + (index + 1) + '. ' + esc(item.title || '（未命名）') + '</b>'
        + '<small>' + esc(metaText(item)) + '</small>'
        + (item.message ? '<em>' + esc(item.message) + '</em>' : '')
        + '</div>'
        + '<span class="pill ' + pillClass + '">' + esc(label) + '</span>'
        + '<div class="dist-batch-actions">'
        + '<button type="button" class="btn btn-sm btn-ghost" data-batch-edit' + (B.running ? ' disabled' : '') + '>微调</button>'
        + '<button type="button" class="btn btn-sm btn-ghost" data-batch-send' + lock + '>' + actionLabel + '</button>'
        + '<button type="button" class="btn btn-sm btn-ghost" data-batch-del' + (B.running ? ' disabled' : '') + '>移除</button>'
        + '</div></li>';
    }).join('');
    list.scrollTop = scrollTop;

    const progress = q('#distBatchProgress');
    if (progress) {
      const done = B.items.filter((item) => FINAL_STATUS.includes(item.status)).length;
      progress.classList.toggle('hidden', !total || (!B.running && !done));
      const fill = q('#distBatchProgressFill');
      if (fill) fill.style.width = total ? Math.round((done / total) * 100) + '%' : '0';
      const text = q('#distBatchProgressText');
      if (text) text.textContent = done + ' / ' + total + ' 条已完成';
    }
    showEditBar();
  }

  /* ---------------- 绑定 ---------------- */
  function bindBatch() {
    const addBtn = q('#btnDistBatchAdd');
    const fileInput = q('#distBatchFiles');
    if (addBtn && fileInput) {
      addBtn.addEventListener('click', () => openFilePicker(fileInput, { label: '队列文件' }));
      fileInput.addEventListener('change', async () => {
        const files = Array.from(fileInput.files || []);
        fileInput.value = '';
        if (files.length) await addFiles(files);
      });
    }
    const fromForm = q('#btnDistBatchFromForm');
    if (fromForm) fromForm.addEventListener('click', addFromForm);
    const clearBtn = q('#btnDistBatchClear');
    if (clearBtn) clearBtn.addEventListener('click', clearBatch);
    const applyBtn = q('#btnDistBatchApplyAccounts');
    if (applyBtn) applyBtn.addEventListener('click', applyAccountsToAll);
    const runBtn = q('#btnDistBatchRun');
    if (runBtn) runBtn.addEventListener('click', runBatch);
    const stopBtn = q('#btnDistBatchStop');
    if (stopBtn) stopBtn.addEventListener('click', () => {
      if (!B.running) return;
      B.stop = true;
      renderBatch();
    });
    const saveBtn = q('#btnDistBatchSave');
    if (saveBtn) saveBtn.addEventListener('click', finishEdit);

    const list = q('#distBatchList');
    if (list) {
      list.addEventListener('click', (event) => {
        const button = event.target.closest('[data-batch-edit], [data-batch-send], [data-batch-del]');
        if (!button) return;
        const row = button.closest('[data-batch-id]');
        if (!row) return;
        const item = B.items.find((x) => x.id === row.dataset.batchId);
        if (!item) return;
        if (button.hasAttribute('data-batch-edit')) loadItem(item.id);
        else if (button.hasAttribute('data-batch-send')) runOne(item);
        else removeItem(item.id);
      });
    }

    const drop = q('#distBatchDrop');
    if (drop) {
      const pick = () => openFilePicker(fileInput, { label: '队列文件', quiet: true });
      drop.addEventListener('click', pick);
      // 它写着 role=button tabindex=0，键盘用户按回车/空格也该能开选择框
      drop.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
        event.preventDefault();
        pick();
      });
      drop.addEventListener('dragover', (event) => {
        event.preventDefault();
        drop.classList.add('dragover');
      });
      drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
      drop.addEventListener('drop', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        drop.classList.remove('dragover');
        const files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
        if (files.length) await addFiles(files);
      });
    }

    document.addEventListener('paste', (event) => { onPaste(event); });
    document.addEventListener('click', (event) => {
      if (!B.running) return;
      if (event.target.closest && event.target.closest('#btnDistRun')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        toast('批量队列正在分发，等它跑完再用上面的单个分发', 'warn', 3200);
      }
    }, true);
    window.addEventListener('beforeunload', (event) => {
      if (!B.running) return;
      event.preventDefault();
      event.returnValue = '';
    });

    const content = q('#distContent');
    if (content) {
      content.addEventListener('input', scheduleCapture);
      content.addEventListener('change', scheduleCapture);
    }
    const modes = q('#distModes');
    if (modes) modes.addEventListener('change', scheduleCapture);
    const schedule = q('#distSchedule');
    if (schedule) schedule.addEventListener('change', scheduleCapture);
    const preview = q('#distPreview');
    if (preview) {
      preview.addEventListener('input', scheduleCapture);
      preview.addEventListener('click', (event) => {
        if (event.target.closest('[data-ov-save], [data-ov-clear]')) scheduleCapture();
      });
    }
  }

  function init() {
    if (!q('#distBatch')) return;
    bindBatch();
    renderBatch();
  }

  /* 右上角刷新终止了这批分发：立刻停住队列，并把手上这条标成「已终止」。
   * 真正的取消由调用方打 /api/jobs/cancel（那边中断浏览器动作、写任务终态）；
   * 这里只负责让循环别再开下一条，界面马上反映"停了"，而不是等当前那条慢慢跑完。 */
  function stopHard() {
    if (!B.running) { B.stop = false; return false; }
    B.stop = true;
    const current = B.items.find((item) => item.status === 'running');
    if (current) {
      current.status = 'stopped';
      current.message = '已终止（刷新）';
    }
    renderBatch();
    return true;
  }

  window.DistBatch = {
    items: () => B.items.map((item) => ({
      id: item.id, status: item.status, title: item.title, contentType: item.contentType,
      jobId: item.jobId, message: item.message, accountIds: item.accountIds.slice(),
      scheduled: item.schedule,
    })),
    addFiles,
    addFromForm,
    runBatch,
    stop: () => { if (B.running) { B.stop = true; renderBatch(); } },
    stopHard,
  };

  init();
})();
