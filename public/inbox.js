'use strict';

/* ================= 待发布收件箱 =================
   微信转发进来的素材先在这里排队；勾选后「同步到一键分发」，
   在分发页核对内容、账号与素材规格，再点「开始分发」才真正建任务。
   本文件独立于 app.js（后者不共享作用域），跨文件只走 window.DistPrefill。 */
(function () {
  const $ = (sel) => document.querySelector(sel);
  const esc = (v) =>
    String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const S = { items: [], accounts: [], loaded: false, busy: false, sig: '', drafts: new Map(), pending: 0, badgeCount: 0, collapsedGroups: new Map(), selectedNames: new Map(), picked: new Set() };

  /** 条目指纹：id + 更新时间 + 是否已有视频，用来判断「值得重绘吗」 */
  function listSig(items) {
    return (items || []).map((i) => `${i.id}:${i.updatedAt}:${i.status}:${i.video ? 'v' : '-'}:${i.cover ? 'c' : '-'}`).join('|');
  }

  const QUEUE_STATUS = 'pending,editing,submitted';

  const STATUS_TEXT = {
    pending: '待处理',
    editing: '编辑中',
    submitted: '已提交',
    discarded: '已丢弃',
  };
  const TYPE_TEXT = { video: '视频', imageText: '图文', article: '文章' };

  async function api(url, opts) {
    const r = await fetch(url, opts);
    // 服务端「数据没落盘」只放在响应头里：这里转发一次，别让编辑保存静默丢告警
    if (window.notifyStorageWarning) window.notifyStorageWarning(r);
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) throw new Error(data.error || '请求失败（' + r.status + '）');
    return data;
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function badge() {
    const n = S.badgeCount;
    const el = $('#inboxBadge');
    if (!el) return;
    el.textContent = String(n);
    el.classList.toggle('hidden', n === 0);
  }

  // 兜底表：服务端 /api/meta 的平台名才是权威来源，这里只用于 meta 还没拿到/没有这个平台的时候
  const PLATFORM_TEXT = { sohu: '搜狐号', yiche: '易车', channels: '微信视频号', douyin: '抖音', dongchedi: '懂车帝', toutiao: '今日头条', xiaohongshu: '小红书', kuaishou: '快手', bilibili: '哔哩哔哩', weibo: '微博', zhihu: '知乎', baijiahao: '百家号', wechat: '微信公众号', autohome: '汽车之家' };

  /** 平台中文名：先查 S.meta.platforms（app.js 通过 window.platformNameOf 暴露），查不到再回落兜底表 */
  function platformText(pid) {
    const fromMeta = window.platformNameOf ? window.platformNameOf(pid) : '';
    return fromMeta || PLATFORM_TEXT[pid] || pid;
  }

  function accountChoices(item, locked) {
    if (!S.accounts.length) return '<p class="inbox-helper">还没有账号，请先到「账号管理」添加。</p>';
    const groups = window.AccountGroups.groupAccountsByName(S.accounts.filter(a => locked || (!a.deleted && !a.archived)));
    if (locked || !S.selectedNames.has(item.id)) {
      S.selectedNames.set(item.id, new Set(groups.filter(g => g.accounts.some(a => (item.accountIds || []).includes(a.id))).map(g => g.key)));
    }
    const names = S.selectedNames.get(item.id);
    const alive = new Set(groups.map(group => group.key));
    for (const key of names) if (!alive.has(key)) names.delete(key);
    // 昵称同步或账号列表刷新后，已选 ID 仍应落回它的新名称组。
    groups.forEach(group => { if (group.accounts.some(a => (item.accountIds || []).includes(a.id))) names.add(group.key); });
    return '<p class="inbox-picker-step">1 · 选择账号名称 <small>可多选；选名称不会自动勾选平台</small></p>' + groups.map((group) => {
      const enabled = names.has(group.key);
      const collapsed = S.collapsedGroups.get(JSON.stringify([item.id, group.key])) || false;
      const selected = group.accounts.filter(a => (item.accountIds || []).includes(a.id)).length;
      const platforms = [...new Set(group.accounts.map(a => a.platform))];
      const members = enabled ? platforms.map(pid => {
        const accounts = group.accounts.filter(a => a.platform === pid);
        const platform = accounts[0].platformName || platformText(pid);
        const choice = a => `<label class="inbox-account"><input type="checkbox" data-acc="${esc(a.id)}" aria-label="${esc(group.name + ' · ' + platform + (accounts.length > 1 ? ' · ' + String(a.id).slice(-4) : ''))}" ${(item.accountIds || []).includes(a.id) ? 'checked' : ''} ${locked ? 'disabled' : ''}><span><b>${esc(platform)}${accounts.length > 1 ? ' · ' + esc(String(a.id).slice(-4)) : ''}</b></span></label>`;
        if (accounts.length === 1) return choice(accounts[0]);
        return `<section class="inbox-platform-group" data-inbox-platform="${esc(pid)}"><label class="inbox-platform-select"><input type="checkbox" data-select-platform aria-label="选择平台：${esc(group.name + ' · ' + platform)}" ${locked ? 'disabled' : ''}><b>${esc(platform)}</b><small>${accounts.length} 个账号</small></label><div class="inbox-platform-accounts">${accounts.map(choice).join('')}</div></section>`;
      }).join('') : '';
      return `<section class="inbox-name-group" data-inbox-name-group="${esc(group.key)}" data-account-count="${group.count}" role="group" aria-label="同名组：${esc(group.name)}">
        <div class="inbox-name-group-head"><label class="inbox-name-group-select"><input type="checkbox" data-select-name-group aria-label="选择账号名称：${esc(group.name)}" ${enabled ? 'checked' : ''} ${locked ? 'disabled' : ''}><span><b>${esc(group.name)}</b><small>${group.count} 个账号 · ${platforms.length} 个平台${group.isUnknown ? ' · 独立显示' : ''}</small></span></label><span class="inbox-group-count" data-group-count>已选 ${selected}/${group.count}</span><button type="button" class="inbox-group-toggle" data-toggle-name-group ${!enabled ? 'hidden disabled' : ''} aria-expanded="${enabled && !collapsed}" aria-label="${collapsed ? '展开' : '收起'}同名组：${esc(group.name)}">${collapsed ? '展开 ▾' : '收起 ▴'}</button></div>
        ${enabled ? `<div class="inbox-name-group-members ${collapsed ? 'hidden' : ''}"><p class="inbox-picker-step">2 · 选择「${esc(group.name)}」的发布平台</p>${members}</div>` : ''}
      </section>`;
    }).join('') + (!names.size ? '<p class="inbox-picker-empty">先勾选上方账号名称，再选择对应平台。</p>' : '');
  }

  function syncAccountGroups(el) {
    el.querySelectorAll('[data-inbox-name-group]').forEach(group => {
      const members = [...group.querySelectorAll('[data-acc]')];
      const count = members.filter(input => input.checked).length;
      const select = group.querySelector('[data-select-name-group]');
      // 名称勾选表示打开第二步，与实际目标账号数量独立。
      const total = Number(group.dataset.accountCount) || members.length;
      group.querySelector('[data-group-count]').textContent = select.checked && !count ? '请选择平台' : `已选 ${count}/${total}`;
      group.classList.toggle('has-selection', select.checked);
      group.querySelectorAll('[data-inbox-platform]').forEach(platform => {
        const inputs = [...platform.querySelectorAll('[data-acc]')];
        const selected = inputs.filter(input => input.checked).length;
        const aggregate = platform.querySelector('[data-select-platform]');
        aggregate.checked = selected > 0 && selected === inputs.length;
        aggregate.indeterminate = selected > 0 && selected < inputs.length;
      });
    });
  }

  function originalImageUrl(file) {
    const original = file && file.imageResize;
    return original?.originalPath ? '/uploads/' + encodeURIComponent(original.originalPath.split(/[\\/]/).pop()) : file?.url || '';
  }

  function mediaThumb(item) {
    const src = (item.cover && item.cover.url) || (item.images || []).find(f => f.url)?.url;
    const video = item.video && item.video.url;
    if (video) return `<video class="inbox-preview" controls preload="none" ${src ? `poster="${esc(src)}"` : ''} src="${esc(video)}" aria-label="视频素材预览"></video>`;
    if (src) return `<a class="inbox-preview-link" href="${esc(originalImageUrl(item.cover?.url ? item.cover : item.images?.find(f => f.url)))}" target="_blank" rel="noopener"><img class="inbox-preview" src="${esc(src)}" alt="素材封面，点击查看原图" loading="lazy"></a>`;
    const pending = item.mediaHint && item.mediaHint.video;
    return `<div class="inbox-placeholder"><span aria-hidden="true">${pending ? '◷' : '≡'}</span><b>${pending ? '视频未上传' : '文字素材'}</b><small>${pending ? '请重新选择文件上传' : '完善文案后即可选择账号'}</small></div>`;
  }

  function mediaLinks(item) {
    const out = [];
    if (item.video && item.video.url) out.push(`<a href="${esc(item.video.url)}" target="_blank" rel="noopener">视频文件${item.video.sizeMB ? ' · ' + esc(item.video.sizeMB) + ' MB' : ''} ↗</a>`);
    (item.images || []).forEach((f, i) => { if (f.url) out.push(`<a href="${esc(originalImageUrl(f))}" target="_blank" rel="noopener">图片 ${i + 1} 原图 ↗</a>`); });
    (item.links || []).forEach((u) => out.push(`<a href="${esc(u)}" target="_blank" rel="noopener" title="${esc(u)}">${esc(u.slice(0, 48))} ↗</a>`));
    return out.length ? `<div class="inbox-media-links">${out.join('')}</div>` : '';
  }

  function card(original) {
    const item = Object.assign({}, original, S.drafts.get(original.id));
    const editorText = item.editorText !== undefined ? item.editorText : item.contentType === 'article' && Array.isArray(item.articleBlocks) && window.ArticleImport ? ArticleImport.markedText(item.articleBlocks) : item.desc;
    const locked = item.status === 'submitted' || item.status === 'discarded';
    const pendingVideo = !item.video && item.mediaHint && item.mediaHint.video;
    const id = 'inbox-' + item.id;
    const selected = (item.accountIds || []).length;
    const picked = S.picked.has(item.id);
    return `<article class="inbox-card${picked ? ' picked' : ''}" data-id="${esc(item.id)}">
      <header class="inbox-card-head"><div class="inbox-card-id"><label class="inbox-pick" title="勾选后点「同步到一键分发」，去分发页核对再发布"><input type="checkbox" data-pick="${esc(item.id)}" aria-label="选中：${esc(item.title || '未命名素材')}" ${picked ? 'checked' : ''} ${locked ? 'disabled' : ''}><span>选中</span></label><div class="inbox-badges"><span class="inbox-state inbox-state-${esc(item.status)}">${esc(STATUS_TEXT[item.status] || item.status)}</span><span class="inbox-type">${esc(TYPE_TEXT[item.contentType] || item.contentType)}</span>${pendingVideo ? '<span class="inbox-state inbox-state-pending">缺少视频</span>' : ''}</div></div><span class="inbox-source">来自 ${esc(item.sourceChat || '未知会话')}<time>${esc(fmtTime(item.receivedAt))}</time></span></header>
      <div class="inbox-card-body"><aside class="inbox-media">${mediaThumb(item)}${imageGallery(item)}${mediaLinks(item)}${item.note ? `<p class="inbox-note">${esc(item.note)}</p>` : ''}
        ${item.messageText ? `<details class="inbox-original"><summary>查看原始消息</summary><pre>${esc(item.messageText.slice(0, 2000))}</pre></details>` : ''}
      </aside><div class="inbox-editor">
        <label class="inbox-field" for="${esc(id)}-title"><span>内容标题</span><input id="${esc(id)}-title" data-f="title" value="${esc(item.title)}" placeholder="为这条素材写一个标题" ${locked ? 'disabled' : ''}></label>
        <label class="inbox-field" for="${esc(id)}-desc"><span>发布文案${item.contentType === 'article' && item.articleBlocks ? ' · 移动【图片 N】可调整插图位置' : ''}</span><textarea id="${esc(id)}-desc" data-f="desc" rows="4" placeholder="补充正文、素材说明或发布文案…" ${locked ? 'disabled' : ''}>${esc(editorText)}</textarea></label>
        <label class="inbox-field" for="${esc(id)}-topics"><span>话题 <small>用空格或逗号分隔</small></span><input id="${esc(id)}-topics" data-f="topics" value="${esc((item.topics || []).join(' '))}" placeholder="#话题一 #话题二" ${locked ? 'disabled' : ''}></label>
        <fieldset class="inbox-accounts"><legend>分发账号 <span data-role="selected">已选 ${selected} 个</span></legend><p class="inbox-group-guide">先选择账号名称，再勾选该名称下的发布平台。可选择多个名称。</p><div class="inbox-account-groups">${accountChoices(item, locked)}</div><p class="inbox-helper">勾选的账号会随内容一起同步到「一键分发」，在那里核对后再开始分发。</p></fieldset>
      </div></div>
      <footer class="inbox-card-footer"><div class="inbox-actions">${locked ? '' : `<button class="btn btn-primary" data-act="stage" ${pendingVideo ? 'disabled title="缺少视频文件，请重新上传该素材"' : ''}>同步到一键分发 ↗</button><button class="btn btn-ghost" data-act="save">保存修改</button>`}<span class="inbox-save-state" data-role="msg" role="status">${S.drafts.has(item.id) ? '有未保存的修改' : ''}</span></div><div class="inbox-secondary">${locked ? '' : '<button class="inbox-text-btn" data-act="discard">丢弃</button>'}<button class="inbox-text-btn inbox-delete" data-act="delete">删除</button></div></footer>
      ${item.jobId ? `<p class="inbox-job">已提交到任务 <code>${esc(item.jobId)}</code>，执行结果见「任务历史」；平台最终发布仍需你在平台确认。</p>` : ''}
    </article>`;
  }

  function mediaKind(item) {
    if (item.contentType === 'article') return 'article';
    if (item.video || item.mediaHint?.video || item.contentType === 'video') return 'video';
    return (item.images || []).length || item.contentType === 'imageText' ? 'image' : 'article';
  }

  function imageGallery(item) {
    const images = (item.images || []).filter(f => f.url);
    if (!images.length) return '';
    return `<div class="inbox-image-block"><b>${item.contentType === 'article' ? '文章配图（按顺序插入正文末尾）' : '图片素材'} · ${images.length} 张${item.video ? '（含封面候选）' : ''}</b><div class="inbox-image-grid">${images.map((f, i) => `<a href="${esc(originalImageUrl(f))}" target="_blank" rel="noopener"><img src="${esc(f.url)}" alt="图片 ${i + 1}，点击查看原图" loading="lazy"><span>${i + 1}</span></a>`).join('')}</div></div>`;
  }

  function sectionHtml(items, kind, label) {
    const rows = items.filter(item => mediaKind(item) === kind);
    const dirty = rows.filter(item => S.drafts.has(item.id) && !['submitted', 'discarded'].includes(item.status)).length;
    return `<section class="inbox-section" data-kind="${kind}" aria-label="${label}"><header class="inbox-section-head"><div><h3>${label} <span>${rows.length}</span></h3><p>独立草稿 · ${dirty ? `${dirty} 条有未保存修改` : '修改后可逐条或按区保存'}</p></div><button type="button" class="btn btn-ghost" data-save-section="${kind}" ${dirty ? '' : 'disabled'}>保存本区修改</button></header><div class="inbox-section-items">${rows.length ? rows.map(card).join('') : '<p class="inbox-section-empty">本区暂无素材</p>'}</div></section>`;
  }

  function syncPickBar() {
    const n = S.picked.size;
    const label = $('#inboxPicked');
    if (label) label.textContent = n ? `已选 ${n} 条` : '已选 0 条';
    const btn = $('#btnInboxStage');
    if (btn) btn.disabled = n === 0 || S.busy;
    const all = $('#btnInboxPickAll');
    if (all) all.disabled = !pickableItems().length;
  }

  /** 能同步到分发页的条数：锁定状态或素材没落盘的先排除，免得点了才发现发不出去 */
  function pickableItems() {
    return S.items.filter((item) => !stageBlockReason(item));
  }

  function stageBlockReason(item) {
    if (item.status === 'submitted' || item.status === 'discarded') return '已提交或已丢弃';
    if (!item.video && item.mediaHint && item.mediaHint.video) return '视频还没落盘，后台正在自动补抓，补上后再同步';
    if (item.contentType === 'video' && !(item.video && item.video.url)) return '没有视频文件，不能按视频分发';
    if (item.contentType === 'imageText' && !(item.images || []).length) return '没有图片，不能按图文分发';
    return '';
  }

  function render() {
    const box = $('#inboxList');
    if (!box) return;
    const q = ($('#inboxSearch')?.value || '').trim().toLowerCase();
    const items = S.items.filter(item => {
      const draft = Object.assign({}, item, S.drafts.get(item.id));
      return !q || [draft.title, draft.desc, draft.sourceChat].join(' ').toLowerCase().includes(q);
    });
    // 已被删除/过滤掉的条目不该留在选择集里
    const alive = new Set(S.items.map(i => i.id));
    for (const id of S.picked) if (!alive.has(id)) S.picked.delete(id);
    $('#inboxHint').textContent = q ? `找到 ${items.length} 条 / 共 ${S.items.length} 条` : `共 ${S.items.length} 条 · 待处理 ${S.badgeCount} 条`;
    box.innerHTML = items.length ? [['video', '视频区'], ['image', '图片区'], ['article', '文章区']].map(([kind, label]) => sectionHtml(items, kind, label)).join('') : `<div class="inbox-empty"><span aria-hidden="true">${q ? '⌕' : '✉'}</span><h3>${q ? '没有找到匹配素材' : '当前没有待查看的素材'}</h3><p>${q ? '换个关键词，或清空搜索查看全部内容。' : '可切换状态查看历史素材，或在 WorkBuddy 小程序里选择文件上传。'}</p></div>`;
    syncAccountGroups(box);
    badge();
    syncPickBar();
  }

  function rememberDraft(ev) {
    const el = ev.target.closest('[data-id]');
    if (!el) return;
    // 勾选圈只表示"要同步哪几条"，不是内容修改，不写草稿
    if (ev.target.matches && ev.target.matches('[data-pick]')) return;
    const item = S.items.find(x => x.id === el.dataset.id);
    if (!item || item.status === 'submitted' || item.status === 'discarded') return;
    if (ev.target.matches('[data-select-name-group]')) {
      const group = ev.target.closest('[data-inbox-name-group]');
      const names = S.selectedNames.get(item.id) || new Set();
      if (ev.target.checked) {
        names.add(group.dataset.inboxNameGroup);
        S.collapsedGroups.set(JSON.stringify([item.id, group.dataset.inboxNameGroup]), false);
      } else {
        names.delete(group.dataset.inboxNameGroup);
        group.querySelectorAll('[data-acc]').forEach(input => { input.checked = false; });
      }
      S.selectedNames.set(item.id, names);
    } else if (ev.target.matches('[data-select-platform]')) {
      ev.target.closest('[data-inbox-platform]').querySelectorAll('[data-acc]').forEach(input => {
        if (!input.disabled) input.checked = ev.target.checked;
      });
    }
    const draft = readCard(el, item, true);
    S.drafts.set(item.id, draft);
    if (ev.target.matches('[data-select-name-group]')) {
      const key = ev.target.closest('[data-inbox-name-group]').dataset.inboxNameGroup;
      el.querySelector('.inbox-account-groups').innerHTML = accountChoices(Object.assign({}, item, draft), false);
      [...el.querySelectorAll('[data-inbox-name-group]')].find(group => group.dataset.inboxNameGroup === key)?.querySelector('[data-select-name-group]').focus();
    }
    syncAccountGroups(el);
    el.querySelector('[data-role="selected"]').textContent = `已选 ${draft.accountIds.length} 个`;
    const msg = el.querySelector('[data-role="msg"]');
    msg.textContent = draft.editorError || '有未保存的修改';
    msg.style.color = '';
    const section = el.closest('[data-kind]');
    if (section) {
      const count = S.items.filter(i => mediaKind(i) === section.dataset.kind && S.drafts.has(i.id) && !['submitted', 'discarded'].includes(i.status)).length;
      section.querySelector('[data-save-section]').disabled = !count;
      section.querySelector('.inbox-section-head p').textContent = `${count} 条有未保存修改`;
    }
  }

  async function load() {
    const box = $('#inboxList');
    const status = $('#inboxStatus') ? $('#inboxStatus').value : QUEUE_STATUS;
    try {
      const [a, b, counts] = await Promise.all([
        api('/api/accounts'),
        api('/api/inbox' + (status ? '?status=' + encodeURIComponent(status) : '')),
        status === 'pending,editing' ? Promise.resolve(null) : api('/api/inbox?status=pending,editing'),
      ]);
      S.accounts = a.accounts || [];
      S.items = b.items || [];
      S.pending = b.pending ?? 0;
      S.badgeCount = counts ? counts.total : S.items.length;
      S.sig = listSig(S.items);
      S.loaded = true;
      render();
      document.dispatchEvent(new CustomEvent('accounthub:inbox-loaded'));
    } catch (e) {
      if (box) box.innerHTML = `<div class="card" style="padding:20px;color:#b91c1c">加载失败：${esc(e.message)}</div>`;
    }
  }

  /** 静默轮询：有新条目（或补抓到位）就重绘，正在编辑时不动，免得打断输入 */
  async function pollQuiet() {
    const view = $('#view-inbox');
    if (!view || view.classList.contains('hidden')) return;
    if (S.busy || document.visibilityState !== 'visible') return;
    const focus = document.activeElement;
    if (focus && $('#inboxList') && $('#inboxList').contains(focus)) return;
    const status = $('#inboxStatus') ? $('#inboxStatus').value : QUEUE_STATUS;
    try {
      const b = await api('/api/inbox' + (status ? '?status=' + encodeURIComponent(status) : ''));
      const items = b.items || [];
      if (status === 'pending,editing') S.badgeCount = items.length;
      else S.badgeCount = (await api('/api/inbox?status=pending,editing')).total || 0;
      badge();
      S.pending = b.pending ?? 0;
      if (listSig(items) !== S.sig) {
        S.items = items;
        S.sig = listSig(items);
        render();
      }
    } catch (e) {}
  }

  function readCard(el, item, allowInvalid = false) {
    const val = (f) => {
      const node = el.querySelector(`[data-f="${f}"]`);
      return node ? node.value : '';
    };
    const accs = Array.from(el.querySelectorAll('[data-acc]'))
      .filter((n) => n.checked)
      .map((n) => n.dataset.acc);
    const draft = {
      title: val('title').trim(),
      desc: val('desc'),
      topics: val('topics') ? val('topics').split(/[,，\s]+/).filter(Boolean) : [],
      accountIds: accs,
    };
    if (item.contentType === 'article' && window.ArticleImport && Array.isArray(item.articleBlocks)) {
      try {
        const parsed = ArticleImport.blocksFromText(draft.desc, (item.images || []).length, item.articleBlocks);
        draft.desc = parsed.text; draft.articleBlocks = parsed.blocks;
      } catch (error) {
        if (!allowInvalid) throw error;
        draft.editorText = draft.desc; draft.editorError = error.message;
        draft.desc = item.desc || ''; draft.articleBlocks = item.articleBlocks;
      }
    }
    return draft;
  }

  /** 页面上的未保存改动优先于服务端快照：同步出去的就是用户眼前看到的那份 */
  function draftOf(item, el) {
    if (el) return readCard(el, item);
    // 搜索会移除卡片 DOM，但已选条目及其未保存修改仍保留在内存中。
    const draft = Object.assign({}, item, S.drafts.get(item.id));
    if (draft.editorError) throw new Error(draft.editorError);
    return {
      title: draft.title || '',
      desc: draft.desc || '',
      topics: (draft.topics || []).slice(),
      accountIds: (draft.accountIds || []).slice(),
      ...(Array.isArray(draft.articleBlocks) ? { articleBlocks: draft.articleBlocks.map(block => ({ ...block })) } : {}),
    };
  }

  /**
   * 把选中的收件箱内容同步到「一键分发」待确认，而不是直接建任务。
   * 全有或全无：只要有一条不满足条件就整体不同步，避免"一半进了分发页一半没有"。
   */
  async function stageMany(rows) {
    if (!rows.length) throw new Error('没有选中任何内容');
    if (!window.DistPrefill) throw new Error('分发页未就绪，请刷新页面后重试');

    const cards = new Map([...document.querySelectorAll('.inbox-card')].map(el => [el.dataset.id, el]));
    const problems = [];
    const ready = [];
    for (const item of rows) {
      const el = cards.get(item.id) || null;
      const data = draftOf(item, el);
      const reason = stageBlockReason(item) || (!data.accountIds.length ? '还没勾选分发账号' : '');
      if (reason) {
        problems.push(`「${(data.title || item.title || item.id).slice(0, 16)}」${reason}`);
        continue;
      }
      ready.push({ item, el, data, version: { draft: S.drafts.get(item.id) } });
    }
    if (problems.length) {
      throw new Error(problems[0] + (problems.length > 1 ? `，另有 ${problems.length - 1} 条也不满足条件` : ''));
    }

    // 先落盘草稿：分发页拿到的标题/文案/账号必须和收件箱里保存的一致
    for (const { item, el, data, version } of ready) {
      const patch = Object.assign({}, data, { status: 'editing' });
      await saveItem(el, item, patch, version);
    }

    const payload = ready.map(({ item, data }) => Object.assign({}, item, data));
    const r = await window.DistPrefill.stage(payload);
    for (const { item } of ready) S.picked.delete(item.id);
    return r;
  }

  async function saveItem(el, item, patch, version = { draft: S.drafts.get(item.id) }) {
    const d = await api('/api/inbox/' + item.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    Object.assign(item, d.item);
    // 网络等待或前一条保存期间新输入的版本，不能随这次旧快照一起清掉。
    if (S.drafts.get(item.id) === version.draft) S.drafts.delete(item.id);
    S.sig = listSig(S.items);
    return d.item;
  }

  async function onClick(ev) {
    const saveSection = ev.target.closest('[data-save-section]');
    if (saveSection) {
      if (S.busy) return;
      S.busy = true;
      saveSection.disabled = true;
      try {
        const cards = [...saveSection.closest('[data-kind]').querySelectorAll('.inbox-card')];
        let count = 0;
        for (const el of cards) {
          const item = S.items.find(i => i.id === el.dataset.id);
          if (!item || !S.drafts.has(item.id) || ['submitted', 'discarded'].includes(item.status)) continue;
          await saveItem(el, item, readCard(el, item));
          el.querySelector('[data-role="msg"]').textContent = S.drafts.has(item.id) ? '已保存先前版本；还有未保存的修改' : '已保存';
          count++;
        }
        render();
        $('#inboxHint').textContent = `已保存本区 ${count} 条草稿`;
      } catch (e) { $('#inboxHint').textContent = '保存未完成：' + e.message + '；未成功的修改仍保留，可重试'; }
      finally { S.busy = false; saveSection.disabled = false; }
      return;
    }
    const toggle = ev.target.closest('[data-toggle-name-group]');
    if (toggle) {
      const group = toggle.closest('[data-inbox-name-group]');
      const collapsed = toggle.getAttribute('aria-expanded') === 'true';
      S.collapsedGroups.set(JSON.stringify([toggle.closest('[data-id]').dataset.id, group.dataset.inboxNameGroup]), collapsed);
      group.querySelector('.inbox-name-group-members').classList.toggle('hidden', collapsed);
      toggle.setAttribute('aria-expanded', String(!collapsed));
      const name = group.querySelector('.inbox-name-group-select b').textContent;
      toggle.setAttribute('aria-label', `${collapsed ? '展开' : '收起'}同名组：${name}`);
      toggle.textContent = collapsed ? '展开 ▾' : '收起 ▴';
      return;
    }
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const el = btn.closest('[data-id]');
    const item = S.items.find((x) => x.id === el.dataset.id);
    if (!item) return;
    const msg = el.querySelector('[data-role="msg"]');
    const say = (t, ok) => {
      if (!msg) return;
      msg.textContent = t;
      msg.style.color = ok ? '#15803d' : '#b91c1c';
    };
    if (S.busy) return;
    S.busy = true;
    btn.disabled = true;
    try {
      const act = btn.dataset.act;
      if (act === 'save') {
        await saveItem(el, item, readCard(el, item));
        say(S.drafts.has(item.id) ? '已保存先前版本；还有未保存的修改' : '已保存', true);
      } else if (act === 'stage') {
        say('正在同步到一键分发…', true);
        await stageMany([item]);
        // 页面已切到「一键分发」，这里只把收件箱状态刷成"编辑中"
        await load();
      } else if (act === 'discard') {
        await saveItem(el, item, { status: 'discarded' });
        await load();
      } else if (act === 'delete') {
        if (!confirm('删除这条收件箱记录？落盘的素材也会一起删掉。')) return;
        await api('/api/inbox/' + item.id, { method: 'DELETE' });
        S.drafts.delete(item.id);
        await load();
      }
    } catch (e) {
      say(e.message, false);
    } finally {
      S.busy = false;
      btn.disabled = false;
    }
  }

  /* ---------- 素材接收状态（仅手动上传） ---------- */

  function renderSync(s) {
    const hint = $('#wechatSyncHint');
    if (!hint) return;
    if (!s || s.manualOnly !== true) {
      hint.textContent = '接收状态不可用：服务端还是旧版本，请重启 AccountHub';
      hint.style.color = '#b91c1c';
      return;
    }
    const batch = s.lastBatch;
    if (batch && Array.isArray(batch.itemIds) && batch.itemIds.length) {
      const when = batch.completedAt ? ' · ' + fmtTime(batch.completedAt) : '';
      hint.textContent = `最近一次手动上传：${batch.itemIds.length} 个文件${when}。新文件请在 WorkBuddy 小程序里选择并提交。`;
      hint.style.color = '#15803d';
    } else {
      hint.textContent = '尚未收到手动上传。请在 WorkBuddy 小程序里选择目标文件并提交。';
      hint.style.color = '#888';
    }
  }

  async function loadSync() {
    try {
      const d = await api('/api/wechat-sync');
      renderSync(d.sync);
      document.dispatchEvent(new CustomEvent('accounthub:sync-status', { detail: d.sync }));
    } catch (e) {
      const hint = $('#wechatSyncHint');
      if (hint) {
        hint.textContent = '接收状态不可用：' + e.message;
        hint.style.color = '#b91c1c';
      }
    }
  }

  /* ---------------- 清理冗余素材 ---------------- */

  /** 安全取 toast：app.js 的 toast 是全局函数，拿不到就退回收件箱提示行 */
  function notify(msg, type) {
    if (typeof window.toast === 'function') window.toast(msg, type);
    else {
      const hint = $('#inboxHint');
      if (hint) hint.textContent = msg;
    }
  }

  /**
   * 已同步到分发页、还没提交的素材 id。
   * app.js 只把 S.distBasket 的 count/stage/clear 暴露成 window.DistPrefill，
   * 没有暴露篮子明细 —— 拿得到就用，拿不到返回 null（调用方降级成空数组 + 一句提醒）。
   */
  function prefillPendingIds() {
    const prefill = window.DistPrefill;
    if (!prefill || typeof prefill.pendingIds !== 'function') return null;
    try {
      const rows = prefill.pendingIds();
      if (!Array.isArray(rows)) return null;
      return rows.map(String).filter(Boolean);
    } catch (e) {
      return null;
    }
  }

  /** 清理接口要能区分 409 BUSY：api() 会把 code 丢掉，这里单独取一次 */
  async function purgeRequest(body) {
    const r = await fetch('/api/inbox/purge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (window.notifyStorageWarning) window.notifyStorageWarning(r);
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) {
      const err = new Error(data.error || '请求失败（' + r.status + '）');
      err.status = r.status;
      err.code = data.code || '';
      throw err;
    }
    return data;
  }

  /**
   * 「清理冗余素材」：先 dry-run 报数量，用户确认后才真删。
   * 真删范围 = 已提交/已丢弃 + 过期待确认 + 重复条目，以及只被它们引用的素材文件；
   * 还被任务/内容/其它条目引用的文件一律保留。
   */
  async function purgeRedundant(btn) {
    if (S.busy) return;
    const label = (btn && btn.textContent) || '清理冗余素材';
    const pendingIds = prefillPendingIds();
    const protectIds = pendingIds || [];
    S.busy = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在统计…';
    }
    try {
      const plan = await purgeRequest({ dryRun: true, protectIds });
      if (!plan.items && !plan.files) {
        notify('没有可清理的冗余素材', 'ok');
        return;
      }
      if (!pendingIds) {
        // 拿不到分发页篮子明细：只能提醒，不能保证不误伤
        notify('已同步到分发页但未提交的素材可能被清理，建议先处理', 'warn');
      }
      const r = plan.byReason || {};
      const tail = pendingIds
        ? '已同步到分发页但未提交的内容会保留。'
        : '已同步到分发页但未提交的素材可能被清理，建议先处理。';
      const ok = window.confirm(
        `将清理 ${plan.items || 0} 条收件箱条目（已提交/已丢弃 ${r.used || 0} · 过期 ${r.stale || 0} · 重复 ${r.duplicate || 0}）` +
        `并删除 ${plan.files || 0} 个独占素材文件，释放 ${plan.freedHuman || '0 B'}。${tail}`
      );
      if (!ok) return;
      const done = await purgeRequest({ dryRun: false, protectIds });
      notify(`已清理 ${done.items || 0} 条收件箱条目 / ${done.files || 0} 个素材文件，释放 ${done.freedHuman || '0 B'}`,
        done.errors && done.errors.length ? 'warn' : 'ok');
      await load();
      // 刷新后已经不存在（或已删除）的条目不该留在勾选集里
      const alive = new Set(S.items.map((item) => item.id));
      for (const id of S.picked) if (!alive.has(id)) S.picked.delete(id);
      render();
    } catch (e) {
      if (e.code === 'BUSY' || e.status === 409) {
        notify('有任务正在执行，结束后再清理', 'warn'); // 不重试：清理会摘掉引擎正在回写的记录
      } else {
        notify('清理未完成：' + e.message, 'warn');
      }
    } finally {
      S.busy = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = label;
      }
    }
  }

  function boot() {
    const list = $('#inboxList');
    if (list) {
      list.addEventListener('click', onClick);
      list.addEventListener('input', rememberDraft);
      list.addEventListener('change', rememberDraft);
      // 勾选圈：只维护选择集，不写草稿
      list.addEventListener('change', (ev) => {
        const box = ev.target.closest('[data-pick]');
        if (!box) return;
        if (box.checked) S.picked.add(box.dataset.pick);
        else S.picked.delete(box.dataset.pick);
        const card = box.closest('.inbox-card');
        if (card) card.classList.toggle('picked', box.checked);
        syncPickBar();
      });
    }
    $('#btnInboxPickAll')?.addEventListener('click', () => {
      S.picked = new Set(pickableItems().map((item) => item.id));
      render();
    });
    $('#btnInboxPickClear')?.addEventListener('click', () => {
      S.picked.clear();
      render();
    });
    // 同步到一键分发：只填表、不建任务；真正发布由分发页上的「开始分发」触发
    $('#btnInboxStage')?.addEventListener('click', async () => {
      const btn = $('#btnInboxStage');
      const rows = S.items.filter((item) => S.picked.has(item.id));
      if (!rows.length || S.busy) return;
      S.busy = true;
      if (btn) btn.disabled = true;
      try {
        const r = await stageMany(rows);
        const n = r && r.count ? r.count : rows.length;
        const hint = $('#inboxHint');
        if (hint) hint.textContent = `已同步 ${n} 条到「一键分发」，核对后点「开始分发」`;
        await load();
      } catch (e) {
        const hint = $('#inboxHint');
        if (hint) hint.textContent = '同步未完成：' + e.message;
      } finally {
        S.busy = false;
        syncPickBar();
      }
    });
    $('#inboxSearch')?.addEventListener('input', render);
    const sel = $('#inboxStatus');
    if (sel) sel.addEventListener('change', load);
    const btn = $('#btnInboxRefresh');
    if (btn) btn.addEventListener('click', refresh);
    const purgeBtn = $('#btnInboxPurge');
    if (purgeBtn) purgeBtn.addEventListener('click', () => purgeRedundant(purgeBtn));
    // 停在收件箱页时轻量轮询：手动上传的新条目能自己冒出来
    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const view = $('#view-inbox');
      if (!view || view.classList.contains('hidden')) return;
      pollQuiet();
      loadSync();
    }, 10000);
    // 定时刷角标，不打扰当前编辑
    setInterval(() => {
      if (S.busy) return;
      if (document.visibilityState !== 'visible') return;
      if (S.loaded && $('#view-inbox') && !$('#view-inbox').classList.contains('hidden')) return;
      api('/api/inbox?status=pending,editing')
        .then((d) => {
          const el = $('#inboxBadge');
          if (!el) return;
          el.textContent = String(d.total || 0);
          el.classList.toggle('hidden', !d.total);
        })
        .catch(() => {});
    }, 60000);
    api('/api/inbox?status=pending,editing')
      .then((d) => {
        const el = $('#inboxBadge');
        if (!el) return;
        el.textContent = String(d.total || 0);
        el.classList.toggle('hidden', !d.total);
      })
      .catch(() => {});
  }

  async function refresh() {
    await Promise.all([load(), loadSync()]);
  }

  window.InboxView = { load: refresh, refresh };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
