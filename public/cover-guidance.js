/*!
 * 平台封面需求（方向 / 比例 / 兜底后果）—— 浏览器与 Node 共用，无 I/O。
 *
 * 数据源只有一个：public/media-spec-core.js 的 SPECS（执行端上传封面时也按它校验）。
 * 本文件不再手写"某平台要 16:9"这类比例表，只负责两件事：
 *   1) 补齐 assess() 需要的展示位细节（B 站双比例、抖音主页 3:4 等实操记录）；
 *   2) 给操作台提供 requirement() / selection()，用于"开始分发"前的封面提示与账号行标签。
 *
 * 2026-11 实测证据（操作台现场）：
 *   - 一点号：只给竖版封面时弹窗「给到你的封面为竖版 请选择横版封面」，即必须另选横版；
 *   - 百家号 / 一点号 / 汽车之家 / 搜狐号 / 易车：视频发布页封面位为 16:9 横版；
 *   - 微博 / 知乎 / 今日头条：封面框随视频画幅走（竖版视频 → 竖封面）；知乎 2026-11-14 真机 job_03aa7c034eae
 *     实测竖版视频的「封面 *」框是竖向的，16:9 横图会被平台在竖框里左右裁掉；头条同一天在 acc_example
 *     实测：1080×1920 竖版视频上传 1080×1920 封面后，「封面编辑」裁剪框 184×327px = 9:16（图完整铺满），
 *     页面灰字「建议分辨率不低于 618*1000」只是竖版最小尺寸提示，弹窗「建议 >= 1920*1080」是静态横版文案；
 *   - 百家号另有行内 3:4 竖版槽（221×130 + 93×130 两处），汽车之家另有 960×1280（3:4）竖版槽；
 *   - 懂车帝：封面实际是 1080×1440（3:4，建议不低于 534×712），SPECS 主比例已按实测改为 3:4；
 *     方向仍是竖版，COVER_SLOTS 的生成画布（1080×1920 / 1920×1080）保持不变。
 * 微信公众号 / 网易号 / QQ / 大鱼号没有可核实的视频封面要求，只登记为"仅接账号环境"。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CoverGuidance = api;
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const CHECKED_ON = '2026-11-09';
  const practice = { title: '中国气象报社封面实操（2024）', url: 'https://www.zgqxb.com.cn/bszx/jltt/202411/t20241128_6716819.html' };
  const slot = (ratio, label) => ({ ratio, label });
  const DIRECTION_LABEL = { landscape: '横版', portrait: '竖版', square: '方图' };

  // 只有"展示位细节"留在这里；封面主方向与主比例一律取自 SPECS。
  const PRACTICE_RULES = {
    bilibili: {
      status: '已确认双横版展示位',
      mandatory: '4:3、16:9 两处均需检查；未确认必须另传两张图片，可在平台选择或生成封面。',
      landscape: [slot('4:3', '列表封面'), slot('16:9', '播放页封面')],
      portrait: [slot('4:3', '列表封面'), slot('16:9', '播放页封面')],
      note: '视频可横可竖，封面展示位不随视频改成竖版。更换封面时检查“双比例同步改动”。',
      sources: [{ title: '哔哩哔哩客服说明（2026-03）', url: 'https://www.bilibili.com/opus/1106096748969852979' }],
    },
    douyin: {
      status: '横竖展示位，必填待核实',
      mandatory: '有横、竖封面设置场景；未确认当前网页端强制另传两张图片。',
      landscape: [slot('4:3', '横封面参考'), slot('3:4', '主页竖封面参考')],
      portrait: [slot('3:4', '主页展示安全区')],
      note: '竖版 9:16 截帧在主页可能裁成 3:4；横视频也要检查主页竖封面。比例来自实操记录，按当次裁剪框确认。',
      sources: [practice],
    },
    kuaishou: {
      status: '横竖展示位，必填待核实',
      mandatory: '网页发布是否强制另传封面待核实；开放 API 的 cover 必填不能套用于当前网页流程。',
      landscape: [slot('4:3', '横向展示参考'), slot('3:4', '主页竖封面参考')],
      portrait: [slot('3:4', '主页展示安全区')],
      note: '横视频可有独立竖封面，竖视频注意 3:4 中央安全区；具体裁剪框需在发布页确认。',
      sources: [practice, { title: '快手开放 API（仅 API 的封面必填）', url: 'https://open.kuaishou.com/platformDocs/openAbility/contentManagement/createAVideo.html' }],
    },
    channels: {
      status: '横竖裁切场景，必填待核实',
      mandatory: '横视频有横、竖封面适配记录；当前账号是否强制设置两个封面待核实。',
      landscape: [slot('4:3', '横封面参考'), slot('3:4', '主页竖封面参考')],
      portrait: [slot('3:4', '主页竖封面参考')],
      note: '主页与分享卡片可能裁成不同比例。参考实操记录，不能用广告素材的 6:7 直接当作普通视频发布硬限制。',
      sources: [{ title: '视频号双封面实操记录（2026-08，非官方规则）', url: 'https://github.com/dreammis/social-auto-upload/issues/262' }, practice],
    },
    xiaohongshu: {
      status: '建议竖封面，强制性待核实',
      mandatory: '未确认必须另传横、竖两张封面；3:4 是当前操作台的封面建议。',
      landscape: [slot('3:4', '笔记封面建议')],
      portrait: [slot('3:4', '笔记封面建议')],
      note: '横视频与竖视频都应检查笔记封面构图；9:16 截帧适配 3:4 时会裁上下。',
      sources: [],
    },
    zhihu: {
      status: '封面框随视频画幅',
      // 只补实测结论，不写 landscape/portrait 数组：槽位与比例一律由 SPECS.cover（frameFollowsVideo）派生，
      // 否则会把"横版视频 16:9"固化成知乎的唯一封面要求，竖屏视频又走回裁横图的老路。
      note: '2026-11-14 真机 job_03aa7c034eae 实测：1080×1920 竖版视频的「封面 *」框是竖向的，按 16:9 裁出的横图会被平台左右裁掉。竖版视频直接用 9:16 竖封面，需要单独取景时点封面清单里该平台的「裁」按钮。',
      sources: [],
    },
    toutiao: {
      status: '封面框随视频画幅',
      // 同知乎：槽位与比例由 SPECS.cover（frameFollowsVideo）派生，这里只记实测，不再写死 16:9。
      note: '2026-11-14 真机 acc_example 实测：1080×1920 竖版视频的封面弹窗走「本地上传 → 封面编辑 → 确定」，裁剪框 184×327px = 9:16 且上传图完整铺满，竖版视频用 9:16 竖封面；横版视频仍是 16:9。发布页灰字「建议分辨率不低于 618*1000」是竖版最小尺寸提示，不是框比例。',
      sources: [],
    },
  };
  // 手动发布 / 只接了账号环境的平台：没有可核实的视频封面要求。
  const MANUAL_PLATFORMS = { wechat: '微信公众号', netease: '网易号', qq: 'QQ', dayu: '大鱼号' };
  const UNKNOWN = {
    name: '未知平台', known: false, direction: '', slot: '', slotName: '', primary: '', ratios: [], slots: [], slotText: '', ratioText: '',
    status: '待核实', mandatory: '尚未核实封面要求。', landscape: [], portrait: [], sources: [], note: '请以当前发布页为准。',
  };

  function value(ratio) {
    const [w, h] = String(ratio).split(':').map(Number);
    return w > 0 && h > 0 ? w / h : null;
  }

  /** 本次视频方向；读不出宽高返回 ''（调用方按平台静态规格处理，不猜方向） */
  function orientationOfVideo(video) {
    if (!video || typeof video !== 'object') return '';
    const w = Number(video.width), h = Number(video.height);
    if (!(w > 0 && h > 0)) return '';
    if (w === h) return 'square';
    return w > h ? 'landscape' : 'portrait';
  }

  function ratioText(primary, ratios) {
    const extra = (ratios || []).filter((r) => r !== primary);
    return primary + (extra.length ? '（也接受 ' + extra.join('、') + '）' : '');
  }

  /** 惰性取执行端规格：cover-guidance 先于 media-spec-core 加载，模块初始化时不能 require/读 window。 */
  function specApi() {
    if (typeof module === 'object' && module.exports) {
      try { return require('./media-spec-core'); } catch (e) { return null; }
    }
    return root.MediaSpec || null;
  }

  /**
   * 封面框跟视频画幅走的平台（微博）的槽位表：主比例一个方向，另一个方向取封面可选比例里第一个同向的。
   * 微博：横版视频 16:9 / 竖版视频 9:16。找不到另一方向的比例时只报主槽，绝不硬编一个比例。
   */
  function followedSlots(cover, direction, ratios) {
    const primaryDir = direction === 'portrait' ? 'portrait' : 'landscape';
    const otherDir = primaryDir === 'portrait' ? 'landscape' : 'portrait';
    const other = (ratios || []).find((r) => {
      const v = value(r);
      if (!v) return false;
      return otherDir === 'portrait' ? v < 1 - 0.001 : v > 1 + 0.001;
    });
    const rows = [{ direction: primaryDir, ratio: cover.primary, label: primaryDir === 'portrait' ? '竖版视频的封面框' : '横版视频的封面框' }];
    if (other) rows.push({ direction: otherDir, ratio: other, label: otherDir === 'portrait' ? '竖版视频的封面框' : '横版视频的封面框' });
    return rows;
  }

  function specOf(id) {
    const api = specApi();
    if (!api || !api.SPECS || !Object.prototype.hasOwnProperty.call(api.SPECS, id)) return null;
    const spec = api.SPECS[id];
    const cover = spec && spec.cover;
    if (!cover || !cover.primary) return null;
    const direction = typeof api.coverSlotFor === 'function'
      ? api.coverSlotFor(id)
      : (value(cover.primary) > 1 ? 'landscape' : 'portrait');
    const slotId = typeof api.coverSlotId === 'function'
      ? api.coverSlotId(id)
      : (direction === 'portrait' ? 'portrait' : 'landscape');
    const ratios = Array.isArray(cover.ratios) && cover.ratios.length ? cover.ratios.slice() : [cover.primary];
    const followsVideo = cover.frameFollowsVideo === true;
    // 平台真实的封面槽位（t2 实测）：百家号/汽车之家是 16:9 + 3:4 两个行内槽，懂车帝只有 3:4。
    // frameFollowsVideo 平台（微博）的槽位由视频方向决定，这里把两个方向都列出来交给 assess 取用。
    // 没写 slots 的其它平台沿用"主比例一个槽"的旧行为，避免把 B 站 9:16 之类的可选比例误当必填槽。
    const slots = Array.isArray(cover.slots) && cover.slots.length
      ? cover.slots.map((s) => ({
        direction: s && s.direction === 'portrait' ? 'portrait' : 'landscape',
        ratio: (s && s.ratio) || cover.primary,
        label: (s && s.label) || '',
      }))
      : followsVideo
        ? followedSlots(cover, direction, ratios)
        : [{ direction: direction === 'portrait' ? 'portrait' : 'landscape', ratio: cover.primary, label: '' }];
    return { spec, name: spec.name || id, primary: cover.primary, ratios, direction, slot: slotId, slots, followsVideo };
  }

  let rulesCache = null;
  let rulesSpec = null;
  function buildRules() {
    const api = specApi();
    if (rulesCache && rulesSpec === api) return rulesCache;
    const out = {};
    const ids = [];
    const add = (id) => { if (ids.indexOf(id) < 0) ids.push(id); };
    if (api && api.SPECS) Object.keys(api.SPECS).forEach(add);
    Object.keys(PRACTICE_RULES).forEach(add);
    Object.keys(MANUAL_PLATFORMS).forEach(add);
    for (const id of ids) {
      const base = Object.prototype.hasOwnProperty.call(PRACTICE_RULES, id) ? PRACTICE_RULES[id] : null;
      const spec = specOf(id);
      if (spec) {
        const slots = spec.slots;
        const slotText = slots.map((s) => (DIRECTION_LABEL[s.direction] || '横版') + ' ' + s.ratio).join(' + ');
        const landSlots = slots.filter((s) => s.direction !== 'portrait').map((s) => slot(s.ratio, s.label || '平台实际横版槽'));
        const portSlots = slots.filter((s) => s.direction === 'portrait').map((s) => slot(s.ratio, s.label || '平台实际竖版槽'));
        out[id] = {
          ...(base || {}),
          name: spec.name,
          specName: spec.name,
          known: true,
          source: 'media-spec-core',
          followsVideo: spec.followsVideo,
          status: (base && base.status ? base.status + ' · ' : '') + '平台实际：' + slotText + (spec.followsVideo ? '（随视频方向）' : ''),
          mandatory: base && base.mandatory ? base.mandatory
            : spec.followsVideo
              ? '封面框随视频方向：横版视频用 ' + (landSlots[0] ? landSlots[0].ratio : '横版') + ' 横版封面、竖版视频用 ' + (portSlots[0] ? portSlots[0].ratio : '竖版') + ' 竖版封面；只准备了一张也没关系，缺的那个方向执行时会用本地识图取景自动裁出。'
              : `发布页封面位为 ${slotText}；只准备了一张也没关系，缺的那个方向执行时会用本地识图取景自动裁出。`,
          landscape: base && base.landscape && base.landscape.length ? base.landscape : landSlots,
          portrait: base && base.portrait && base.portrait.length ? base.portrait : portSlots,
          direction: spec.direction,
          slot: spec.slot,
          slotName: spec.followsVideo ? '横版/竖版封面（随视频方向）' : slots.length > 1 ? '横版+竖版封面' : (spec.slot === 'portrait' ? '竖版封面' : '横版封面'),
          primary: spec.primary,
          ratios: spec.ratios,
          slots,
          slotText,
          ratioText: slots.length > 1 ? slots.map((s) => s.ratio).join(' + ') : ratioText(spec.primary, spec.ratios),
          note: base && base.note ? base.note
            : spec.followsVideo
              ? '封面展示位跟着视频画幅走（例：微博竖版视频的封面框是 9:16），比例取 media-spec-core 的平台规格，执行端按它上传。'
              : '比例来自 media-spec-core 的平台实测规格（执行端上传时按它校验）。',
          sources: base && base.sources ? base.sources : [],
        };
      } else if (base) {
        out[id] = {
          ...base, name: base.name || id, known: false, source: 'practice',
          direction: '', slot: '', slotName: '', primary: '', ratios: [], ratioText: '',
        };
      } else {
        out[id] = {
          ...UNKNOWN, name: MANUAL_PLATFORMS[id] || id, source: 'manual',
          status: '手动发布，规则待核实', mandatory: '当前仅接入账号环境，尚未核实视频封面必填项。',
          note: '请在平台窗口确认视频发布入口；公众号文章首图规格不适用于所有视频场景。',
        };
      }
    }
    rulesCache = out;
    rulesSpec = api;
    return out;
  }

  function getRule(id) {
    const key = String(id || '');
    const all = buildRules();
    return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : UNKNOWN;
  }

  function cropFor(width, height, ratio) {
    const w = Number(width), h = Number(height), target = value(ratio);
    if (!(w > 0 && h > 0 && target)) return null;
    // A 1% tolerance avoids reporting encoder rounding (e.g. 1080×608) as a crop.
    if (Math.abs(w / h - target) / target <= 0.01) return null;
    const cropWidth = w / h > target ? h * target : w;
    const cropHeight = w / h > target ? h : w / target;
    return { width: Math.round(cropWidth), height: Math.round(cropHeight), axis: w / h > target ? '左右' : '上下', percent: Math.round((1 - cropWidth * cropHeight / (w * h)) * 100) };
  }

  /**
   * 单平台封面需求（操作台标签 / 提示条的唯一入口）
   * @param {string} id
   * @param {object|string} [video] 本次视频 { width, height } 或方向字符串。
   *   封面框随视频方向的平台（微博）据此只报当前方向那一槽；不传=按平台静态规格报两个方向。
   * @returns {{platform:string,name:string,known:boolean,followsVideo:boolean,direction:string,slot:string,slotName:string,
   *   primary:string,ratios:string[],ratioText:string,needsLandscape:boolean,needsPortrait:boolean,
   *   acceptsLandscape:boolean,acceptsPortrait:boolean,status:string,note:string}}
   */
  function requirement(id, video) {
    const key = String(id || '');
    const rule = getRule(key);
    const known = !!rule.known && !!rule.direction;
    const primary = known ? rule.primary : '';
    const ratios = known && Array.isArray(rule.ratios) ? rule.ratios.slice() : [];
    const dirSlots = known
      ? (Array.isArray(rule.slots) && rule.slots.length
        ? rule.slots.map((s) => ({ direction: s.direction, ratio: s.ratio, label: s.label || '' }))
        : [{ direction: rule.direction === 'portrait' ? 'portrait' : 'landscape', ratio: primary, label: '' }])
      : [];
    const orientation = typeof video === 'string' ? video : orientationOfVideo(video);
    // 微博这类封面框跟视频画幅走的平台：方向明确时只要求那一槽，
    // 否则横版视频也会被要求"补竖版封面"，提示反而变成噪音。
    const narrow = known && rule.followsVideo === true && (orientation === 'portrait' || orientation === 'landscape');
    const slots = narrow ? dirSlots.filter((s) => s.direction === orientation) : dirSlots;
    const slotId = narrow ? (slots.length ? orientation : '') : (known ? rule.slot : '');
    const slotPrimary = narrow ? ((slots[0] && slots[0].ratio) || primary) : primary;
    return {
      platform: key,
      name: rule.name || rule.specName || key,
      known,
      followsVideo: !!(known && rule.followsVideo),
      direction: known ? (narrow ? (slotId || rule.direction) : rule.direction) : '',
      slot: slotId,
      slotName: slotId
        ? (narrow ? (slotId === 'portrait' ? '竖版封面' : '横版封面') : (rule.slotName || (slotId === 'portrait' ? '竖版封面' : '横版封面')))
        : '',
      primary: slotPrimary,
      ratios,
      slots,
      slotText: known
        ? (narrow ? slots.map((s) => (DIRECTION_LABEL[s.direction] || '横版') + ' ' + s.ratio).join(' + ') : (rule.slotText || slots.map((s) => s.ratio).join(' + ')))
        : '',
      ratioText: known ? (narrow ? slotPrimary : (rule.ratioText || ratioText(primary, ratios))) : '',
      // 平台实际有几个槽就报几个方向：百家号/汽车之家是 16:9 + 3:4 双槽，懂车帝只有 3:4 竖槽；
      // 微博按本次视频方向收成一个槽。
      needsLandscape: known && slots.some((s) => s.direction !== 'portrait'),
      needsPortrait: known && slots.some((s) => s.direction === 'portrait'),
      acceptsLandscape: known && ratios.some((r) => { const v = value(r); return !!v && v > 1; }),
      acceptsPortrait: known && ratios.some((r) => { const v = value(r); return !!v && v < 1; }),
      status: rule.status || '',
      note: rule.note || '',
    };
  }

  function resolveApi() {
    if (typeof module === 'object' && module.exports) {
      try { return require('./cover-resolve'); } catch (e) { return null; }
    }
    return root.CoverResolve || null;
  }

  function hasCover(cover) {
    return !!(cover && (cover.path || cover.url || cover.file || cover.width));
  }

  /**
   * 所选平台整体封面计划：缺哪个方向、哪些平台受影响、是否会兜底。
   * 用 CoverResolve.resolve 决定每平台实际拿哪张，和发布引擎同一套路由。
   * @param {Array} platformRows [{ id, name, count }]
   * @param {object} covers { portrait, landscape }
   * @param {object} route { [platformId]: 'portrait'|'landscape' }
   * @param {object|string} [video] 本次视频 { width, height } 或方向字符串：微博的封面框随视频方向走
   */
  function selection(platformRows, covers, route, video) {
    const rows = Array.isArray(platformRows) ? platformRows : [];
    const src = covers && typeof covers === 'object' ? covers : {};
    const resolver = resolveApi();
    const hasPortrait = hasCover(src.portrait);
    const hasLandscape = hasCover(src.landscape);
    const picks = rows.map((row) => {
      const id = String((row && (row.id || row.platform)) || '');
      const need = requirement(id, video);
      let pick;
      if (resolver && typeof resolver.resolve === 'function') {
        pick = resolver.resolve(src, id, route || {}, video);
      } else {
        const wanted = route && (route[id] === 'portrait' || route[id] === 'landscape')
          ? route[id]
          : (need.slot || 'landscape');
        const back = wanted === 'portrait' ? 'landscape' : 'portrait';
        const picked = hasCover(src[wanted]) ? wanted : '';
        pick = { slot: picked, wanted, fallback: !!picked && picked !== wanted };
      }
      return {
        platform: id,
        name: (row && (row.name || row.platformName)) || need.name || id,
        count: (row && row.count) || 1,
        need,
        direction: need.direction,
        primary: need.primary,
        ratios: need.ratios,
        ratioText: need.ratioText,
        wanted: pick.wanted || need.slot || '',
        picked: pick.slot || '',
        fallback: !!pick.fallback,
        missing: !pick.slot,
      };
    });
    const needsLandscape = picks.filter((r) => r.need.needsLandscape);
    const needsPortrait = picks.filter((r) => r.need.needsPortrait);
    const missingLandscape = needsLandscape.filter(() => !hasLandscape);
    const missingPortrait = needsPortrait.filter(() => !hasPortrait);
    let state = 'ready';
    if (!picks.length) state = 'hidden';
    else if (!hasPortrait && !hasLandscape) state = (needsLandscape.length || needsPortrait.length) ? 'empty' : 'hidden';
    else if (missingLandscape.length) state = 'missing-landscape';
    else if (missingPortrait.length) state = 'missing-portrait';
    return {
      state,
      rows: picks,
      has: { portrait: hasPortrait, landscape: hasLandscape },
      known: picks.filter((r) => r.need.known),
      unknown: picks.filter((r) => !r.need.known),
      needsLandscape,
      needsPortrait,
      missingLandscape,
      missingPortrait,
    };
  }

  function assess(id, video, cover) {
    const rule = getRule(id);
    const orientation = video && video.width > 0 && video.height > 0 ? (video.width > video.height ? 'landscape' : video.width < video.height ? 'portrait' : 'square') : '';
    const slots = orientation === 'landscape' ? rule.landscape : orientation === 'portrait' ? rule.portrait : [...rule.landscape, ...rule.portrait].filter((s, i, a) => a.findIndex(t => t.ratio === s.ratio) === i);
    const source = cover || video;
    return {
      ...rule,
      orientation,
      sourceKind: cover ? '已选封面' : '视频截帧参考',
      requirement: requirement(id, video),
      slots: slots.map(s => ({ ...s, crop: source && cropFor(source.width, source.height, s.ratio) })),
    };
  }

  const api = { CHECKED_ON, getRule, cropFor, assess, requirement, selection };
  // RULES 每次按当前可用的 SPECS 构建：Node 测试与浏览器（MediaSpec 稍后加载）都能拿到完整 19 条。
  Object.defineProperty(api, 'RULES', { enumerable: true, get: buildRules });
  return api;
});
