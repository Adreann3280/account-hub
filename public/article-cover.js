/* Article cover requirements and per-platform crop planning. Shared by browser and Node. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ArticleCover = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CHECKED_ON = '2026-11-09';
  const SLOTS = ['main', 'portrait'];
  const unknownSlot = () => ({ id: 'main', label: '文章封面', ratio: '', ratios: [], required: null,
    recommendation: '', note: '比例、尺寸和张数待核实；请先选择原图，并在平台封面区确认裁剪框。' });
  const unknownRule = (id, name) => ({ id, name, status: '待核实', verified: false, checkedOn: CHECKED_ON,
    slots: [unknownSlot()], sources: [],
    note: '文章封面单独准备。尚未确认当前发布页的硬性要求，操作台不会套用视频封面比例。' });
  const RULES = Object.fromEntries([
    ['zhihu', '知乎'], ['toutiao', '今日头条'], ['baijiahao', '百家号'], ['yiche', '易车'],
    ['autohome', '汽车之家'], ['sohu', '搜狐号'], ['yidian', '一点号'],
  ].map(([id, name]) => [id, unknownRule(id, name)]));

  RULES.yiche = {
    id: 'yiche', name: '易车', status: '公开发布页已确认', verified: true, checkedOn: CHECKED_ON,
    slots: [
      { id: 'main', label: '文章封面', ratio: '3:2', ratios: ['3:2'], required: true,
        recommendation: '建议 630×420（3:2）', recommendedWidth: 630, recommendedHeight: 420,
        note: '发布页可选单图或三图。本次准备单图封面；三图需在平台另行补齐。' },
      { id: 'portrait', label: '竖版封面', ratio: '3:4', ratios: ['3:4', '4:3'], required: true,
        recommendation: '建议 3:4 或 4:3',
        note: '按发布页建议单独裁剪；不能用文章主封面代替这个展示位。' },
    ],
    sources: [{ title: '易车号文章发布页', url: 'https://mp.yiche.com/article/index-new/' }],
    evidenceSources: ['https://mp.yiche.com/_nuxt/6657c87.js'],
    note: '发布页将两个封面项标为必填。像素和比例为页面建议，不是已确认的最低尺寸。',
  };
  RULES.autohome = {
    id: 'autohome', name: '汽车之家', status: '官方文章发布页已确认', verified: true, checkedOn: CHECKED_ON,
    slots: [
      { id: 'main', label: '横版封面', ratio: '4:3', ratios: ['4:3'], required: true,
        recommendation: '建议 960×720 以上（4:3），小于 10MB', recommendedWidth: 960, recommendedHeight: 720,
        minWidth: 560, minHeight: 420, maxMB: 10, maxExclusive: true,
        note: '上传图片至少 560×420。支持 JPG / JPEG / PNG 等格式。可选单图或三图，本次准备单图封面。' },
      { id: 'portrait', label: '竖版封面', ratio: '3:4', ratios: ['3:4'], required: true,
        recommendation: '建议 960×1280 以上（3:4），小于 10MB', recommendedWidth: 960, recommendedHeight: 1280,
        minWidth: 560, minHeight: 420, maxMB: 10, maxExclusive: true,
        note: '上传图片至少 560×420。竖版展示位需单独准备，不用横版封面自动代替。' },
    ],
    sources: [{ title: '汽车之家文章发布页', url: 'https://creator.autohome.com.cn/web/publish/long' }],
    evidenceSources: ['https://creator.autohome.com.cn/web/static/js/main.dd8db620.js'],
    note: '文章的横版、竖版封面均需准备。像素为官方页面建议，裁剪器不会放大原图。',
  };
  RULES.toutiao = {
    id: 'toutiao', name: '今日头条', status: '官方文章封面组件已确认', verified: true, checkedOn: CHECKED_ON,
    slots: [
      { id: 'main', label: '文章封面', ratio: '113:88', ratios: ['113:88'], required: true,
        recommendation: '裁剪框参考 113:88，建议 678×528；至少 452×352，不超过 20MB',
        recommendedWidth: 678, recommendedHeight: 528, minWidth: 452, minHeight: 352,
        allowedMimeTypes: ['image/jpeg', 'image/png'], maxMB: 20,
        note: '本次按单图准备。也可选三图；无图选项依账号开放。仅支持 JPEG / PNG，GIF 不可用。' },
    ],
    sources: [{ title: '头条号文章发布页', url: 'https://mp.toutiao.com/profile_v4/graphic/publish' }],
    evidenceSources: [
      'https://lf-content-ecology.toutiaostatic.com/obj/tt-content-ecology-fe/pgcfe/mp/graphic/5967.777eecc8a9.js',
      'https://lf-content-ecology.toutiaostatic.com/obj/tt-content-ecology-fe/pgcfe/mp/graphic/3756.fc66de1884.js',
      'https://lf-content-ecology.toutiaostatic.com/obj/tt-content-ecology-fe/pgcfe/mp/graphic/5160.0f0bbc8005.js',
    ],
    note: '文章使用独立裁剪框。通用选图提示为建议大于 672×462；此处采用封面裁剪器的 678×528 建议值。',
  };
  RULES.zhihu = {
    id: 'zhihu', name: '知乎', status: '官方文章封面组件已确认', verified: true, checkedOn: CHECKED_ON,
    slots: [
      { id: 'main', label: '文章题图', ratio: '', ratios: [], ratioPolicy: 'free', required: null, maxMB: 10,
        allowedMimeTypes: ['image/jpeg', 'image/png'], recommendation: '1 张 JPG / JPEG / PNG，不超过 10MB',
        note: '当前官方上传组件未设固定比例或最低尺寸。可以保留原图，也可按构图需要裁剪；请检查发布页预览。' },
    ],
    sources: [{ title: '知乎文章编辑器', url: 'https://zhuanlan.zhihu.com/write' }],
    evidenceSources: ['https://static.zhihu.com/heifetz/column.app.a45010637b36b978db91.js'],
    note: '题图与正文插图分别上传。已确认文件要求；不把网页缩略图尺寸当作裁剪限制。',
  };

  RULES.xccqc = {
    id: 'xccqc', name: '星车场', status: '后台资讯编辑器已确认', verified: true, checkedOn: CHECKED_ON,
    slots: [{ id: 'main', label: '资讯封面', ratio: '', ratios: [], ratioPolicy: 'free', required: false, maxMB: 8,
      recommendation: '1 张 JPG / PNG，建议不超过 8MB；不选封面时取正文第一张图',
      note: '资讯封面单独上传，不重复进入正文。正文配图按原稿顺序汇总进文章内容。' }],
    sources: [{ title: '星车场资讯发布页', url: 'https://admin.xccqc.net/#/Information/releaseInformation' }],
    note: '后台从正文图片里提取封面；本工具在未单独选封面时用正文首图兜底。',
  };

  function getRule(id) {
    return Object.prototype.hasOwnProperty.call(RULES, id) ? RULES[id] : unknownRule(String(id || ''), String(id || '当前平台'));
  }
  function ratioValue(ratio) {
    const [width, height] = String(ratio || '').split(':').map(Number);
    return width > 0 && height > 0 ? width / height : null;
  }
  function cropFor(width, height, ratio) {
    const target = ratioValue(ratio), w = Number(width), h = Number(height);
    if (!(w > 0 && h > 0 && target)) return null;
    if (Math.abs(w / h - target) / target <= 0.01) return null;
    const cropWidth = w / h > target ? h * target : w;
    const cropHeight = w / h > target ? h : w / target;
    return { width: Math.round(cropWidth), height: Math.round(cropHeight),
      axis: w / h > target ? '左右' : '上下', percent: Math.round((1 - cropWidth * cropHeight / (w * h)) * 100) };
  }
  function metaOf(cover) { return cover && (cover.meta || cover); }
  function isPresent(cover) {
    const meta = metaOf(cover);
    return !!(cover && (cover.file || cover.path || cover.url || meta && (meta.width || meta.fileName || meta.name)));
  }
  function assess(id, covers) {
    const rule = getRule(id), selected = covers || {};
    return { ...rule, slots: rule.slots.map(slot => {
      const cover = selected[slot.id], meta = metaOf(cover);
      const present = isPresent(cover), width = Number(meta && meta.width), height = Number(meta && meta.height);
      const readable = present && width > 0 && height > 0;
      const sizeMB = cover && cover.file && typeof cover.file.size === 'number'
        ? cover.file.size / (1024 * 1024) : Number(meta && meta.sizeMB);
      let mimeType = String(cover && cover.file && cover.file.type || meta && (meta.mimeType || meta.mime || meta.type) || '').toLowerCase();
      if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
      const unsupportedFormat = !!(mimeType && slot.allowedMimeTypes && !slot.allowedMimeTypes.includes(mimeType));
      const ratios = slot.ratios || (slot.ratio ? [slot.ratio] : []);
      const matched = readable && ratios.some(ratio => !cropFor(width, height, ratio));
      const crop = readable && slot.ratio && !matched ? cropFor(width, height, slot.ratio) : null;
      const tooLarge = !!(slot.maxMB && (slot.maxExclusive ? sizeMB >= slot.maxMB : sizeMB > slot.maxMB));
      const belowMinimum = !!(readable && (slot.minWidth && width < slot.minWidth || slot.minHeight && height < slot.minHeight));
      const belowRecommended = !!(readable && slot.recommendedWidth && slot.recommendedHeight &&
        (width < slot.recommendedWidth || height < slot.recommendedHeight));
      const state = !present ? 'missing' : !readable ? 'unreadable' : unsupportedFormat ? 'unsupported' : tooLarge ? 'oversize' : belowMinimum ? 'undersize' : !ratios.length && slot.ratioPolicy !== 'free' ? 'unverified' : crop ? 'crop' : 'ready';
      return { ...slot, cover: cover || null, present, width, height, sizeMB, mimeType, crop, state,
        tooLarge, belowMinimum, belowRecommended, unsupportedFormat,
        name: String(meta && (meta.fileName || meta.name) || cover && cover.file && cover.file.name || '') };
    }) };
  }
  /* ---- 正文配图选题图：单图 × 单槽判定 + 汇总排序（纯函数，可 Node 单测） ---- */

  // 裁剪幅度超过这个百分比的图不算"有效分"：构图画质已经被裁掉太多，
  // 与其推荐它，不如让用户看到"需裁剪"自己决定。
  const EFFECTIVE_CROP_PERCENT = 25;
  // 浏览器端压缩的全局上限（与 app.js 的 COVER_MAX_BYTES = 10MB 一致）。
  // 调用方不传 shrinkCapMB 时按它算"会不会被重编码"，不能按槽位上限猜。
  const DEFAULT_SHRINK_CAP_MB = 10;

  // 压缩上限的显示值：cap 是按字节算出来的（maxExclusive 槽位还会再减 1 字节），
  // 9.9999990MB 这种要显示成 10MB，别把字节级的差变成标签里的噪声。
  const capLabelMB = value => {
    const mb = Number(value) > 0 ? Number(value) : DEFAULT_SHRINK_CAP_MB;
    return Math.abs(mb - Math.round(mb)) < 0.001 ? String(Math.round(mb)) : mb.toFixed(1);
  };

  /**
   * 单张图对单个槽位的判定，语义与 assess 保持一致（不读也不写任何外部对象）。
   * options.willShrink：调用方声明「这张图在套用前会被压缩」（压缩能力只在浏览器里，
   * 由 app.js 传入；纯函数层默认 false，不能凭空假设可压）。
   * options.shrinkCapMB：压缩产物真正的体积上限。压缩只按一个全局上限跑，不看槽位，
   * 所以 18MB 的图对 20MB 的头条槽位不超限也照样会被重编码——判定"会不会重编码"必须用它，
   * 槽位 maxMB 只用来判断"压完是否还超该槽位"。
   */
  function judgeImageSlot(slot, image, options = {}) {
    const rule = slot || {}, source = image || {};
    const willShrink = options.willShrink === true;
    const shrinkCapMB = Number(options.shrinkCapMB) > 0 ? Number(options.shrinkCapMB) : DEFAULT_SHRINK_CAP_MB;
    const width = Number(source.width), height = Number(source.height);
    const readable = width > 0 && height > 0;
    // 有精确字节就用精确字节：assess 也是这么算的，用四舍五入的 MB 会把 9.96MB（合规）
    // 判成超限、把 20.04MB（超限）判成合规，弹窗标签就会和套用后的卡片状态说反。
    const exactBytes = Number(source.sizeBytes);
    const sizeMB = exactBytes > 0 ? exactBytes / (1024 * 1024) : Number(source.sizeMB) || 0;
    let mimeType = String(source.mimeType || source.mime || source.type || '').toLowerCase();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    const ratios = rule.ratios || (rule.ratio ? [rule.ratio] : []);
    const matched = readable && ratios.some(ratio => !cropFor(width, height, ratio));
    const crop = readable && rule.ratio && !matched ? cropFor(width, height, rule.ratio) : null;
    const unsupportedFormat = !!(mimeType && rule.allowedMimeTypes && !rule.allowedMimeTypes.includes(mimeType));
    const tooLarge = !!(rule.maxMB && (rule.maxExclusive ? sizeMB >= rule.maxMB : sizeMB > rule.maxMB));
    const belowMinimum = !!(readable && (rule.minWidth && width < rule.minWidth || rule.minHeight && height < rule.minHeight));
    // 体积超限、且调用方保证套用前会压缩、且没有格式问题 → 体积这一项会被解决。
    // 但压缩只会让像素更小，尺寸不足压完还是不足（套用后卡片写的就是"低于最低尺寸"），
    // 所以同时 undersize 时如实报 undersize，不能拿"会压缩"掩盖。
    // 格式不符（GIF/webp 遇到只收 jpeg/png 的平台）同理不属于"可压缩"范畴：压缩只解决体积。
    // 是否真的会被重编码取决于压缩上限（不是槽位上限）：cap ≤ maxMB 时，重编码后必然还符合该槽位。
    const willRecode = !!(willShrink && !unsupportedFormat && readable && sizeMB > shrinkCapMB);
    const sizeSolvable = !!(tooLarge && willRecode);
    const shrinkable = !!(sizeSolvable && !belowMinimum);
    const recodeOnly = !!(willRecode && !tooLarge); // 这个槽位本身没超限，但产物仍会被重编码
    const state = !readable ? 'unreadable'
      : unsupportedFormat ? 'unsupported'
        : shrinkable || recodeOnly && !belowMinimum ? 'shrink'
          : sizeSolvable && belowMinimum ? 'undersize'
            : tooLarge ? 'oversize'
              : belowMinimum ? 'undersize'
                : !ratios.length && rule.ratioPolicy !== 'free' ? 'unverified'
                  : crop ? 'crop' : 'ready';
    return { state, crop, width, height, mimeType, sizeMB, unsupportedFormat, tooLarge, belowMinimum,
      shrinkable, shrinkCapMB, maxMB: Number(rule.maxMB) || 0 };
  }

  /**
   * 槽位是否有"可核实的硬性约束"：比例、最低尺寸、格式白名单、体积上限至少一项，且规则已验证。
   * 没有约束的槽位（比例待核实的平台）对每张图都说"待确认"，不构成推荐依据。
   */
  function isConstrainedSlot(slot) {
    const rule = slot || {};
    if (rule.verified === false) return false;
    return !!(rule.ratio || rule.minWidth || rule.minHeight || rule.maxMB ||
      Array.isArray(rule.allowedMimeTypes) && rule.allowedMimeTypes.length);
  }

  /**
   * 把「多平台多槽位」和「正文配图」做笛卡尔判定，并按可用度给每张图打分。
   * score = readyCount * 3 + shrinkCount * 3 + cropCount（只算裁剪幅度 <= 25% 的）。
   * 推荐（best）只依据「有约束槽位」上的得分 constraintScore：无约束槽位（比例待核实）
   * 对每张图都说"待确认"，靠它算出来的最高分只会退化成"排第一张"，不能叫推荐。
   */
  function rankSlots(slots, images, options = {}) {
    const slotList = Array.isArray(slots) ? slots : [];
    const imageList = Array.isArray(images) ? images : [];
    const willShrink = options.willShrink === true;
    // 压缩上限要和套用时的真实执行同源，否则弹窗承诺的上限和产物上限会说成两个数
    const shrinkCapMB = Number(options.shrinkCapMB) > 0 ? Number(options.shrinkCapMB) : DEFAULT_SHRINK_CAP_MB;
    const entries = imageList.map((image, position) => {
      const raw = Number(image && image.index);
      const index = Number.isFinite(raw) ? raw : position;
      const detail = slotList.map(slot => {
        const judged = judgeImageSlot(slot, image, { willShrink, shrinkCapMB });
        return { platform: String(slot && slot.platform || ''), id: String(slot && slot.id || ''),
          label: String(slot && slot.label || ''), ratio: String(slot && slot.ratio || ''),
          state: judged.state, crop: judged.crop, sizeMB: judged.sizeMB, maxMB: judged.maxMB,
          constrained: isConstrainedSlot(slot) };
      });
      // unverified（比例待核实的平台）不是硬性不符，算进可计入分数的槽位，
      // 但必须单独计数：它是"平台没有可核实的比例要求"，不能说成"可直接用"。
      const unverifiedCount = detail.filter(row => row.state === 'unverified').length;
      // shrink（体积超限但套用前会压缩）同样不是硬性不符，单独计数，标签上要如实说体积
      const shrinkRows = detail.filter(row => row.state === 'shrink');
      const readyCount = detail.filter(row => row.state === 'ready' || row.state === 'unverified').length;
      const crops = detail.filter(row => row.state === 'crop' && row.crop);
      const effectiveCrops = crops.filter(row => row.crop.percent <= EFFECTIVE_CROP_PERCENT);
      const failedCount = detail.length - readyCount - crops.length - shrinkRows.length;
      const area = (Number(image && image.width) || 0) * (Number(image && image.height) || 0);
      // 只统计有约束的槽位：推荐必须建立在有分辨力的证据上
      const constrainedRows = detail.filter(row => row.constrained);
      const constraintScore = constrainedRows.reduce((sum, row) => sum + (row.state === 'ready' || row.state === 'shrink' ? 3
        : row.state === 'crop' && row.crop && row.crop.percent <= EFFECTIVE_CROP_PERCENT ? 1 : 0), 0);
      return { index, width: Number(image && image.width) || 0, height: Number(image && image.height) || 0,
        mimeType: String(image && image.mimeType || ''), sizeMB: Number(image && image.sizeMB) || 0,
        readyCount, unverifiedCount, shrinkCount: shrinkRows.length,
        shrinkMB: shrinkRows.reduce((max, row) => Math.max(max, row.sizeMB), 0),
        // 上限只有一个（全局压缩上限），不是每个槽位各一个：标签写的就是产物的真实上限
        shrinkLimitMB: shrinkRows.length ? shrinkCapMB : 0,
        shrinkCapMB,
        cropCount: effectiveCrops.length, heavyCropCount: crops.length - effectiveCrops.length,
        failedCount, area, score: readyCount * 3 + shrinkRows.length * 3 + effectiveCrops.length,
        constraintCount: constrainedRows.length, constraintScore,
        best: false, nearest: false,
        slots: detail };
    });
    // 有约束槽位上的唯一最高分才算推荐；全体并列或完全没有约束 → 不给推荐
    const topScore = entries.reduce((max, entry) => Math.max(max, entry.constraintScore), 0);
    const leaders = topScore > 0 ? entries.filter(entry => entry.constraintScore === topScore) : [];
    const best = leaders.length === 1 ? leaders[0] : null;
    // 一张都不推荐时，"最接近"= 硬性不符最少的那张；再同就用分辨率更高的，再同就取靠前的
    let nearest = best;
    if (!nearest) for (const entry of entries) {
      if (!nearest || entry.failedCount < nearest.failedCount ||
        entry.failedCount === nearest.failedCount && entry.area > nearest.area) nearest = entry;
    }
    if (best) best.best = true;
    else if (nearest) nearest.nearest = true;
    return { slotCount: slotList.length, images: entries, best, nearest, topScore, shrinkCapMB,
      constrainedSlotCount: slotList.filter(isConstrainedSlot).length,
      unverifiedSlotCount: slotList.filter(slot => !isConstrainedSlot(slot)).length };
  }

  /** 网格里给每张图打的那一个标签（推荐 / 可用 / 需裁剪 / 尺寸偏小 …） */
  function imageLabel(entry) {
    if (!entry) return '';
    const crop = entry.slots.filter(row => row.state === 'crop' && row.crop)
      .sort((a, b) => a.crop.percent - b.crop.percent)[0];
    // 推荐只是加分前缀，"这张图本身是什么状况"必须照实说；
    // 只靠"比例待核实"得分的图不能说成"可用"（面板卡片写的是"比例仍需在平台确认"）。
    const direct = entry.readyCount - (entry.unverifiedCount || 0);
    const cropText = crop ? '需裁剪（' + crop.crop.axis + ' 约 ' + crop.crop.percent + '%）' : '';
    // 体积超限但套用会重编码：照实报体积和**真实**的压缩上限，不能说成"可用"，也不能说成"文件过大"。
    // 压缩有失败出口（解码/画布/编码 20 次仍超限都会保留原图并报错），所以只能写成"尝试"。
    const shrinkText = (entry.shrinkCount || 0) > 0
      ? '体积 ' + Number(entry.shrinkMB || 0).toFixed(1) + 'MB，选后会尝试压到 ' + capLabelMB(entry.shrinkLimitMB) +
        'MB 内（压不下来会提示并保留原图）'
      : '';
    const detail = direct > 0 ? '可用'
      : shrinkText ? shrinkText + (cropText ? ' · ' + cropText : '')
        : cropText ? cropText
          : (entry.unverifiedCount || 0) > 0 ? '比例待确认'
            : entry.slots.some(row => row.state === 'undersize') ? '尺寸偏小'
              : entry.slots.some(row => row.state === 'unsupported') ? '格式不符'
                : entry.slots.some(row => row.state === 'oversize') ? '文件过大' : '尺寸读不到';
    if (!entry.best) return detail;
    return detail === '可用' ? '推荐' : '推荐 · ' + detail;
  }

  const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  function sourceLink(source) {
    try { const parsed = new URL(source.url); if (parsed.protocol !== 'https:') return ''; }
    catch (_) { return ''; }
    return '<a href="' + esc(source.url) + '" target="_blank" rel="noopener noreferrer">' + esc(source.title) + '</a>';
  }
  function slotMessage(slot) {
    if (slot.state === 'missing') return '尚未准备' + slot.label + (slot.required ? '，请在分发前补齐' : '，请先选择图片');
    if (slot.state === 'unreadable') return '无法读取封面尺寸，请换一张可读取的 JPG / PNG 图片';
    if (slot.state === 'unsupported') return '当前格式不符合平台要求，请重新裁剪导出 JPG，或选择 PNG 图片';
    if (slot.state === 'oversize') return '当前封面 ' + slot.sizeMB.toFixed(1) + 'MB，需' + (slot.maxExclusive ? '小于 ' : '不超过 ') + slot.maxMB + 'MB，请压缩或重新裁剪';
    if (slot.state === 'undersize') return '当前 ' + slot.width + '×' + slot.height + '，低于上传最低尺寸 ' + slot.minWidth + '×' + slot.minHeight + '，请更换原图';
    if (slot.state === 'unverified') return '已选择 ' + slot.width + '×' + slot.height + '，比例仍需在平台确认';
    if (slot.ratioPolicy === 'free') return '已准备 ' + slot.width + '×' + slot.height + '，按原图上传并检查平台预览构图';
    const sizeNote = slot.belowRecommended ? '；低于页面建议尺寸，建议换更清晰的原图' : '';
    if (slot.state === 'crop') return '当前 ' + slot.width + '×' + slot.height + '；按 ' + slot.ratio + ' 裁' + slot.crop.axis + '约 ' + slot.crop.percent + '%' + sizeNote;
    return '已准备 ' + slot.width + '×' + slot.height + '，符合参考比例' + sizeNote;
  }
  function summarize(platforms, covers) {
    const unique = new Map();
    for (const platform of Array.isArray(platforms) ? platforms : []) {
      const id = String(platform && (platform.id || platform.platform) || '');
      if (!id || unique.has(id)) continue;
      const assessment = assess(id, covers && covers[id]);
      unique.set(id, { ...assessment, name: platform.name || platform.platformName || assessment.name,
        count: Math.max(1, Number(platform.count) || 1) });
    }
    const rows = [...unique.values()];
    return { rows, missingRequired: rows.flatMap(row => row.slots.filter(slot => slot.required && !slot.present)
      .map(slot => ({ platform: row.id, platformName: row.name, slot: slot.id, label: slot.label }))),
    unresolved: rows.filter(row => !row.verified).map(row => row.id) };
  }
  const bindings = new WeakMap();
  /** 顶部全局工具栏：把正文配图一次性套到所有平台槽位（没配图时禁用，并说明该去哪加） */
  function fromArticleToolbar(images) {
    const count = Array.isArray(images) ? images.length : 0;
    return '<div class="article-cover-toolbar">' +
      '<button type="button" class="btn btn-sm btn-soft" data-article-cover-action="fromArticle" data-article-cover-from-article' +
      (count ? '' : ' disabled') + '>' +
      (count ? '从正文配图选题图（' + count + ' 张）' : '从正文配图选题图') + '</button>' +
      '<span class="muted-sm">' + (count
        ? '选一张就套用到下面所有平台的封面槽位；每个槽位仍按各自平台的规则单独校验。'
        : '正文还没有配图，先在下方添加配图或导入 Word。') + '</span></div>';
  }
  function render(container, options = {}) {
    const summary = summarize(options.platforms, options.covers);
    if (!container) return summary;
    if (!bindings.has(container)) {
      container.addEventListener('click', event => {
        const button = event.target.closest('[data-article-cover-action]');
        if (!button || !container.contains(button)) return;
        const current = bindings.get(container), id = button.dataset.platform, slotId = button.dataset.slot;
        if (!current) return;
        const action = button.dataset.articleCoverAction;
        // 全局按钮没有平台/槽位，必须在查 row/slot 之前处理，否则会被下面直接 return 掉
        if (action === 'fromArticle') {
          if (typeof current.options.onPickArticle === 'function') current.options.onPickArticle();
          return;
        }
        const row = current.summary.rows.find(item => item.id === id);
        const slot = row && row.slots.find(item => item.id === slotId);
        if (!slot) return;
        if (action === 'choose' && typeof current.options.onChoose === 'function') current.options.onChoose(id, slotId);
        if (action === 'crop' && typeof current.options.onCrop === 'function') current.options.onCrop(id, slotId, slot);
        if (action === 'clear' && typeof current.options.onClear === 'function') current.options.onClear(id, slotId);
      });
    }
    bindings.set(container, { options, summary });
    if (!summary.rows.length) {
      container.innerHTML = '<p class="muted-sm article-cover-empty">选择文章发布账号后，这里会显示对应平台的封面要求。</p>';
      return summary;
    }
    container.innerHTML = '<p class="muted-sm article-cover-intro">先导入 Word 图文，再准备封面。可以从正文配图里选一张套用到各平台，但每个平台仍分别保存自己的裁剪结果；发布前逐槽校验。</p>' +
      fromArticleToolbar(options.articleImages) +
      summary.rows.map(row => '<section class="article-cover-platform" data-article-cover-platform="' + esc(row.id) + '">' +
        '<div class="article-cover-platform-head"><b>' + esc(row.name) + (row.count > 1 ? ' · ' + row.count + ' 个账号' : '') + '</b>' +
        '<span class="article-cover-evidence">' + esc(row.status) + '</span></div>' +
        '<p class="muted-sm">' + esc(row.note) + '</p>' +
        '<div class="article-cover-slot-list">' + row.slots.map(slot => {
          const attrs = ' data-platform="' + esc(row.id) + '" data-slot="' + esc(slot.id) + '"';
          const from = slot.cover && slot.cover.source;
          const fromIndex = Number(from && from.index);
          const fromNote = from && from.kind === 'article'
            ? '<p class="article-cover-source" data-article-cover-source>' + esc(Number.isFinite(fromIndex) ? '来自正文第 ' + (fromIndex + 1) + ' 张' : '来自正文配图') +
              (from.name ? ' · ' + esc(from.name) : '') + '</p>' : '';
          return '<div class="article-cover-item ' + esc(slot.state) + '" data-article-cover-slot="' + esc(slot.id) + '">' +
            '<div class="article-cover-item-head"><b>' + esc(slot.label) + '</b><span>' +
            esc(slot.required === true ? '必填' : slot.required === false ? '可选' : '必填性待核实') + '</span></div>' +
            (slot.recommendation ? '<p class="article-cover-spec">' + esc(slot.recommendation) + '</p>' : '') +
            '<p class="article-cover-reminder" role="status">' + esc(slotMessage(slot)) + '</p>' +
            (slot.name ? '<p class="article-cover-file" title="' + esc(slot.name) + '">' + esc(slot.name) + '</p>' : '') +
            fromNote +
            '<p class="muted-sm">' + esc(slot.note) + '</p>' +
            '<div class="article-cover-actions"><button type="button" class="btn btn-sm btn-soft" data-article-cover-action="choose" data-article-cover-choose' + attrs + '>' +
            (slot.present ? '更换图片' : '选择图片') + '</button>' +
            '<button type="button" class="btn btn-sm btn-ghost" data-article-cover-action="crop" data-article-cover-crop' + attrs + '>' +
            (slot.ratio ? '按 ' + esc(slot.ratio) + ' 裁剪' : '裁剪封面…') + '</button>' +
            (slot.present ? '<button type="button" class="btn btn-sm btn-ghost" data-article-cover-action="clear" data-article-cover-clear' + attrs + '>清除</button>' : '') + '</div></div>';
        }).join('') + '</div>' +
        (row.sources.length ? '<p class="muted-sm article-cover-sources">依据：' + row.sources.map(sourceLink).filter(Boolean).join(' · ') + '</p>' : '') +
        '</section>').join('');
    return summary;
  }

  return { CHECKED_ON, SLOTS, RULES, getRule, assess, cropFor, summarize, render,
    EFFECTIVE_CROP_PERCENT, judgeImageSlot, isConstrainedSlot, rankSlots, imageLabel };
});
