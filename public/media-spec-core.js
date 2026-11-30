/*!
 * 媒体规格校验核心（浏览器 / Node 共用，无 I/O）
 *
 * 一份规则同时被三处使用，保证"选择文件时"和"服务端执行时"结论完全一致：
 *   1. public/app.js          —— 选完文件立刻校验，不合规直接拦住「开始分发」
 *   2. server.js              —— /api/distribute/preview 与 /run 二次校验，绕过前端也发不出去
 *   3. lib/publish.js         —— 每个账号执行前的最后一道闸（覆盖定时任务、单账号重试）
 *
 * 规则口径（为什么这么定）：
 *   - 视频比例：平台能正常播放/不被强行裁切的比例白名单，相对误差 5% 内算命中
 *   - 视频方向：默认 any（B 站、抖音、快手等横竖都收）；保留 orientation 字段，
 *     用于将来确实只收单一方向的平台，不要拿它表达"主推方向"
 *   - 视频首选比例：ratios[0] 是默认首选，可用 prefer 按横/竖/方分别声明
 *     （B 站的横版首选 16:9、竖版首选 9:16，都是"首选"，不该互相报"非首选"）
 *   - 封面方向与比例：由 cover-guidance.js 按展示位单独判断，不能由视频方向推断。
 *     例外：标了 cover.frameFollowsVideo 的平台（微博）封面框跟视频画幅走，
 *     槽位要按本次视频方向取（竖版视频 → 竖版封面），见 coverSlotFor(platformId, video)。
 *     未确认的平台要求仅提示，不作为拒绝分发的硬限制。
 *   - 体积/时长/短边：硬限制，超了平台会直接拒稿，属于必须拦的类型
 *
 * 数值来源：沿用 lib/platforms.js 已核定的体积/时长上限，比例与分辨率取各平台公开的
 * 推荐/限制区间。规则集中在本文件，改一处三处生效；platforms.js 里的 maxMB/maxSec
 * 由 scripts/test-media-spec.js 做一致性断言，防止两边漂移。
 */
(function (root, factory) {
  const guidance = typeof module === 'object' && module.exports ? require('./cover-guidance') : root.CoverGuidance;
  const api = factory(guidance);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MediaSpec = api;
})(typeof self !== 'undefined' ? self : this, function (guidance) {
  'use strict';

  const RATIO_TOLERANCE = 0.05; // 比例相对误差：1.85:1 会被视作 16:9
  const SQUARE_TOLERANCE = 0.02; // 宽高差 2% 内视为方图

  const SPECS = {
    douyin: {
      name: '抖音',
      video: { orientation: 'any', ratios: ['9:16', '16:9', '1:1'], minShortSide: 540, maxMB: 4096, maxSec: 1800 },
      cover: { primary: '9:16', ratios: ['9:16', '3:4'], minShortSide: 540, maxMB: 10, followVideo: true },
    },
    xiaohongshu: {
      name: '小红书',
      video: { orientation: 'any', ratios: ['9:16', '3:4', '1:1', '16:9'], minShortSide: 540, maxMB: 2048, maxSec: 900 },
      cover: { primary: '3:4', ratios: ['3:4', '9:16'], minShortSide: 540, maxMB: 10, followVideo: true },
    },
    channels: {
      name: '微信视频号',
      video: { orientation: 'any', ratios: ['9:16', '16:9'], minShortSide: 540, maxMB: 2048, maxSec: 1800 },
      cover: { primary: '9:16', ratios: ['9:16', '3:4'], minShortSide: 540, maxMB: 10, followVideo: true },
    },
    kuaishou: {
      name: '快手',
      video: { orientation: 'any', ratios: ['9:16', '16:9', '1:1'], minShortSide: 540, maxMB: 4096, maxSec: 1800 },
      cover: { primary: '9:16', ratios: ['9:16'], minShortSide: 540, maxMB: 10, followVideo: true },
    },
    bilibili: {
      name: 'B 站',
      // B 站横版、竖版都收（竖版走"竖屏"稿件），方向不能再写死 landscape：
      // 写死会把 720×1280 这类正常竖版判成"视频方向不符"并挡住发送。
      video: {
        orientation: 'any',
        ratios: ['16:9', '9:16', '4:3', '1:1'],
        prefer: { landscape: '16:9', portrait: '9:16', square: '1:1' },
        minShortSide: 540,
        maxMB: 8192,
        maxSec: 36000,
      },
      // 封面展示位与视频方向独立，双比例提示以 cover-guidance.js 为准。
      cover: { primary: '16:9', ratios: ['16:9', '9:16', '4:3'], minShortSide: 540, maxMB: 10, followVideo: true },
    },
    weibo: {
      name: '微博',
      video: {
        orientation: 'any',
        ratios: ['16:9', '9:16', '1:1', '4:3'],
        // 微博横竖都收；按方向各给一个首选，避免竖版 9:16 被报"非首选、可能被加边"（它本来就是竖版视频规格）
        prefer: { landscape: '16:9', portrait: '9:16', square: '1:1' },
        minShortSide: 480,
        maxMB: 2048,
        maxSec: 1800,
      },
      // 微博视频的封面框跟着视频画幅走：竖版视频（9:16）的封面框是 9:16，横版视频才是 16:9。
      // 2026-11-10 真机 job_78a164ebc615 实测：1080×1920 竖版视频 + 16:9 横版封面 → 平台在自己的
      // 裁剪框里把横图两侧裁掉，用户看到的就是"竖屏视频被硬套了一张裁过的横版封面"。
      // 所以这个平台不能只按 primary 定槽位，要按本次视频方向取（frameFollowsVideo）。
      cover: {
        primary: '16:9',
        ratios: ['16:9', '1:1', '9:16'],
        frameFollowsVideo: true,
        minShortSide: 480,
        maxMB: 10,
        followVideo: true,
      },
    },
    zhihu: {
      name: '知乎',
      video: { orientation: 'any', ratios: ['16:9', '9:16', '1:1'], minShortSide: 480, maxMB: 4096, maxSec: 3600 },
      // 知乎和微博一样，封面框跟着视频画幅走。2026-11-14 真机 job_03aa7c034eae 实测：
      // 1080×1920 竖版视频上传后，「封面 *」展示框是竖向的，按 16:9 裁出的 1080×608 横图
      // 被平台在竖框里左右裁掉（竖版海报的文字两侧被切）。竖版视频应直接用 9:16 竖封面，
      // 不必把用户的竖版原图裁成横版；横版视频仍用 16:9。
      cover: {
        primary: '16:9',
        ratios: ['16:9', '9:16', '1:1'],
        frameFollowsVideo: true,
        minShortSide: 480,
        maxMB: 10,
        followVideo: true,
      },
    },
    toutiao: {
      name: '今日头条',
      video: { orientation: 'any', ratios: ['16:9', '9:16', '1:1'], minShortSide: 540, maxMB: 4096, maxSec: 1800 },
      // 头条（西瓜发布页）的封面框跟着视频画幅走：竖版视频的封面位是竖框，横版视频才是横框。
      // 2026-11-14 真机实测（acc_example / ks-test.mp4 1080×1920 竖版）：上传 1080×1920 封面后
      // 「封面编辑」裁剪框 184×327px = 0.5627 = 9:16，图完整铺满；页面灰字「建议分辨率不低于 618*1000」
      // 只是竖版最小尺寸提示，不是框比例；弹窗「建议 >= 1920*1080」是静态横版文案。
      // 旧配置固定 primary 16:9 → 竖屏视频永远塞横版封面，平台按竖框重排/自动生成图文封面，
      // 而链路还记成 cover.landscape pass，属假阳性（job_03aa7c034eae 现场确认）。
      cover: {
        primary: '16:9',
        ratios: ['16:9', '9:16'],
        frameFollowsVideo: true,
        minShortSide: 540,
        maxMB: 10,
        followVideo: true,
      },
    },
    baijiahao: {
      name: '百家号',
      video: { orientation: 'any', ratios: ['16:9', '9:16', '1:1'], minShortSide: 540, maxMB: 4096, maxSec: 1800 },
      // t2 实测（2026-11）：发布页有 16:9（221×130）+ 3:4（93×130）两个行内封面槽，两个都要填。
      // 旧配置只有 16:9 + 1:1，会把 3:4 竖槽当成"另一比例"，操作台也就不会提示补竖版。
      cover: {
        primary: '16:9',
        ratios: ['16:9', '3:4'],
        slots: [{ direction: 'landscape', ratio: '16:9' }, { direction: 'portrait', ratio: '3:4' }],
        minShortSide: 540,
        maxMB: 10,
        followVideo: true,
      },
    },
    sohu: {
      name: '搜狐号',
      video: { orientation: 'any', ratios: ['16:9', '9:16', '1:1'], minShortSide: 480, maxMB: 4096, maxSec: 3600 },
      cover: { primary: '16:9', ratios: ['16:9', '1:1'], minShortSide: 480, maxMB: 10, followVideo: true },
    },
    yiche: {
      name: '易车',
      video: { orientation: 'any', ratios: ['16:9', '9:16', '1:1'], minShortSide: 480, maxMB: 2048, maxSec: 3600 },
      cover: { primary: '16:9', ratios: ['16:9', '1:1'], minShortSide: 480, maxMB: 10, followVideo: true },
    },
    autohome: {
      name: '汽车之家',
      video: { orientation: 'any', ratios: ['16:9', '9:16'], minShortSide: 480, maxMB: 2048, maxSec: 1800 },
      // t2 实测（2026-11）：横版 1280×720（16:9）+ 竖版 960×1280（3:4）两个封面槽，10MB 内。
      cover: {
        primary: '16:9',
        ratios: ['16:9', '3:4'],
        slots: [{ direction: 'landscape', ratio: '16:9' }, { direction: 'portrait', ratio: '3:4' }],
        minShortSide: 480,
        maxMB: 10,
        followVideo: true,
      },
    },
    dongchedi: {
      name: '懂车帝',
      video: { orientation: 'any', ratios: ['9:16', '16:9', '1:1'], minShortSide: 540, maxMB: 4096, maxSec: 1800 },
      // t2 实测（2026-11）：发布页只有竖版封面（实际 1080×1440 = 3:4，建议不低于 534×712，20MB 内）。
      // 旧值 9:16 只是视频比例，不是封面槽；3:4 仍判 portrait，COVER_SLOTS 生成画布不变。
      cover: {
        primary: '3:4',
        ratios: ['3:4'],
        slots: [{ direction: 'portrait', ratio: '3:4' }],
        minShortSide: 540,
        maxMB: 20,
        followVideo: true,
      },
    },
    yidian: {
      name: '一点号',
      video: { orientation: 'any', ratios: ['16:9', '9:16', '1:1'], minShortSide: 480, maxMB: 2048, maxSec: 1800 },
      cover: { primary: '16:9', ratios: ['16:9', '1:1'], minShortSide: 480, maxMB: 10, followVideo: true },
    },
    // 星车场（平台后台走开放接口）。数值必须与 lib/platforms.js 的 xccqc.publish 一致：
    // video.maxMB 2048、maxSec 0（不限，校验里以 maxSec > 0 为准）、coverRatio 16:9。
    // 之前这里缺条目 → getSpec 静默回落 GENERIC（8192MB），前端放行、服务端 422 拒收。
    xccqc: {
      name: '星车场',
      video: { orientation: 'any', ratios: ['16:9', '9:16', '1:1'], minShortSide: 540, maxMB: 2048, maxSec: 0 },
      cover: { primary: '16:9', ratios: ['16:9'], minShortSide: 540, maxMB: 10, followVideo: true },
    },
  };

  /** 未知平台兜底：只做"常识性"拦截，不拿平台限制误伤 */
  const GENERIC = {
    name: '通用规则',
    video: { orientation: 'any', ratios: ['9:16', '16:9', '1:1', '3:4', '4:3'], minShortSide: 360, maxMB: 8192, maxSec: 36000 },
    cover: { primary: '', ratios: [], minShortSide: 0, maxMB: 20, followVideo: true },
  };

  const COVER_HINT = {
    '9:16': { shape: '竖图', size: '1080×1920' },
    '3:4': { shape: '竖图', size: '1080×1440' },
    '4:3': { shape: '横图', size: '1440×1080' },
    '16:9': { shape: '横图', size: '1920×1080' },
    '1:1': { shape: '方图', size: '1080×1080' },
  };

  /** 操作台把封面分成两个槽位交给平台：竖版（9:16）与横版（16:9） */
  const COVER_SLOTS = {
    portrait: { id: 'portrait', name: '竖版封面', ratio: '9:16', width: 1080, height: 1920 },
    landscape: { id: 'landscape', name: '横版封面', ratio: '16:9', width: 1920, height: 1080 },
  };

  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  function getSpec(platformId) {
    const hit = SPECS[platformId];
    return hit || GENERIC;
  }

  function ratioValue(label) {
    const m = String(label || '').split(':');
    const a = Number(m[0]);
    const b = Number(m[1]);
    if (!(a > 0 && b > 0)) return null;
    return a / b;
  }

  /** 实际宽高 → 尽量用人话表达（16:9 / 9:16 / 1:1），认不出就给小数比 */
  function ratioLabel(width, height) {
    const w = num(width);
    const h = num(height);
    if (!w || !h) return '';
    const r = w / h;
    const known = ['16:9', '9:16', '4:3', '3:4', '1:1', '5:4', '2:1', '21:9'];
    for (const k of known) {
      const kv = ratioValue(k);
      if (kv && Math.abs(r - kv) / kv <= 0.02) return k;
    }
    return r.toFixed(2) + ':1';
  }

  function orientationOf(width, height) {
    const w = num(width);
    const h = num(height);
    if (!w || !h) return '';
    if (Math.abs(w - h) / Math.max(w, h) <= SQUARE_TOLERANCE) return 'square';
    return w > h ? 'landscape' : 'portrait';
  }

  function orientationLabel(o) {
    return o === 'landscape' ? '横版' : o === 'portrait' ? '竖版' : o === 'square' ? '方图' : '';
  }

  /**
   * 本次视频的方向。接受 { width, height }，也接受已经算好的 'portrait'/'landscape'（validateMedia 里就是字符串）。
   * 读不出宽高时返回 ''，调用方一律回落到平台默认方向，绝不猜。
   */
  function videoOrientation(video) {
    if (!video) return '';
    if (typeof video === 'string') {
      return video === 'portrait' || video === 'landscape' || video === 'square' ? video : '';
    }
    if (typeof video !== 'object') return '';
    const w = num(video.width);
    const h = num(video.height);
    if (w && h) return orientationOf(w, h);
    const o = video.orientation;
    return o === 'portrait' || o === 'landscape' || o === 'square' ? o : '';
  }

  /**
   * 这个平台的封面展示位是否跟着视频画幅走（目前只有微博）。
   * 注意和 cover.followVideo 区分：followVideo 是历史字段，全平台都写、无人读取，不要拿它当开关。
   */
  function coverFollowsVideo(platformId) {
    const spec = getSpec(platformId);
    return !!(spec && spec.cover && spec.cover.frameFollowsVideo === true);
  }

  function ratioMatches(width, height, label, tolerance) {
    const w = num(width);
    const h = num(height);
    const target = ratioValue(label);
    if (!w || !h || !target) return false;
    const tol = typeof tolerance === 'number' ? tolerance : RATIO_TOLERANCE;
    return Math.abs(w / h - target) / target <= tol;
  }

  function matchesAny(width, height, list) {
    const rows = Array.isArray(list) ? list : [];
    for (const label of rows) if (ratioMatches(width, height, label)) return label;
    return '';
  }

  /**
   * 平台在该方向上的"首选比例"：ratios[0] 是默认值，spec.video.prefer 可按方向覆盖。
   * 双方向平台（B 站）靠这个避免"竖版视频被报非首选"这种自相矛盾的提示。
   */
  function preferredRatio(spec, orientation) {
    const v = spec && spec.video ? spec.video : {};
    const prefer = v.prefer && typeof v.prefer === 'object' ? v.prefer : null;
    if (prefer && orientation && prefer[orientation]) return prefer[orientation];
    return (Array.isArray(v.ratios) && v.ratios[0]) || '';
  }

  /** 人话描述：1920×1080 · 16:9 横版 */
  function describe(media) {
    const w = num(media && media.width);
    const h = num(media && media.height);
    if (!w || !h) return '';
    return w + '×' + h + ' · ' + ratioLabel(w, h) + ' ' + orientationLabel(orientationOf(w, h));
  }

  function coverIdeal(primary) {
    const hint = COVER_HINT[primary];
    if (!hint) return primary ? primary + ' 比例封面' : '适合平台展示位的封面';
    return primary + ' ' + hint.shape + '（' + hint.size + '）';
  }

  /**
   * 封面主比例独立于视频方向。多展示位的完整建议由 cover-guidance.js 提供。
   */
  function coverPrimaryFor(spec, orientation) {
    const cover = (spec && spec.cover) || {};
    const list = Array.isArray(cover.ratios) ? cover.ratios : [];
    return cover.primary || list[0] || '';
  }

  /**
   * 该平台的封面展示位用横图还是竖图 —— 操作台按这个把「竖版/横版封面」分给平台。
   * 默认只看平台主封面比例，不看视频方向：竖视频也可能要横封面（B 站、抖音都是固定封面位）。
   * 例外是 frameFollowsVideo 平台（微博）：它的封面框跟视频画幅走，竖版视频要竖版封面。
   * 视频方向读不出、或本次是方图时，仍按主比例回落（方图裁两边比压扁更接近原意，1:1 归横版槽）。
   * @param {string} platformId
   * @param {object|string} [video] { width, height } 或 'portrait'/'landscape'，不传=按平台默认
   */
  function coverSlotFor(platformId, video) {
    const spec = getSpec(platformId);
    const cover = (spec && spec.cover) || {};
    const followed = cover.frameFollowsVideo === true ? videoOrientation(video) : '';
    if (followed === 'portrait' || followed === 'landscape') return followed;
    const primary = cover.primary || (Array.isArray(cover.ratios) ? cover.ratios[0] : '');
    const v = ratioValue(primary);
    if (!v) return 'landscape';
    if (Math.abs(v - 1) <= SQUARE_TOLERANCE) return 'square';
    return v < 1 ? 'portrait' : 'landscape';
  }

  /** 平台封面槽位的规范化取值：square 并入 landscape，未知平台默认 landscape */
  function coverSlotId(platformId, video) {
    return coverSlotFor(platformId, video) === 'portrait' ? 'portrait' : 'landscape';
  }

  /**
   * 槽位 → 平台封面比例（前端裁剪器默认输出比例用）。
   * frameFollowsVideo 平台按这次要用的槽位取该方向的比例（微博竖版视频 → 9:16），
   * 其余平台沿用主比例。
   */
  function coverSlotRatio(platformId, video) {
    const spec = getSpec(platformId);
    const cover = (spec && spec.cover) || {};
    const primary = cover.primary || (Array.isArray(cover.ratios) ? cover.ratios[0] : '');
    const id = coverSlotId(platformId, video);
    const followed = cover.frameFollowsVideo === true ? videoOrientation(video) : '';
    if (followed === 'portrait' || followed === 'landscape') {
      const list = Array.isArray(cover.ratios) ? cover.ratios : [];
      const hit = list.find((r) => {
        const v = ratioValue(r);
        if (!v) return false;
        return followed === 'portrait' ? v < 1 : v > 1 && Math.abs(v - 1) > SQUARE_TOLERANCE;
      });
      if (hit) return hit;
    }
    return primary || COVER_SLOTS[id].ratio;
  }

  function fmtMB(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '';
    // 小于 1MB 的素材（封面常见）保留两位小数，否则 0.02MB 会显示成 "0 MB"
    const shown = n > 0 && n < 1 ? n.toFixed(2) : String(Math.round(n * 10) / 10);
    return shown + ' MB';
  }

  function fmtSec(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return '';
    const s = Math.round(n);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m ? m + ' 分 ' + r + ' 秒' : r + ' 秒';
  }

  /**
   * 单条问题
   * @param {object} o { id, type, severity, platform, platformName, role, fileName, actual, expected, reason, fix }
   */
  function issue(o) {
    return {
      id: o.id,
      type: o.type,
      severity: o.severity || 'error',
      platform: o.platform || '',
      platformName: o.platformName || '通用',
      role: o.role || 'video',
      fileName: o.fileName || '',
      actual: o.actual || '',
      expected: o.expected || '',
      reason: o.reason || '',
      fix: o.fix || '',
    };
  }

  /**
   * 统一校验：视频 + 封面 × 目标平台
   *
   * @param {object} input
   * @param {object} [input.video] { fileName,width,height,sizeMB,durationSec }
   * @param {object} [input.cover] 同上（单封面，兼容旧调用）
   * @param {object} [input.covers] { portrait, landscape } 操作台的两个封面槽
   * @param {object} [input.route]  { [platformId]: 'portrait'|'landscape' } 人为指定
   * @param {Array}  [input.platforms] [{ id, name }]，为空时只跑"跨平台通用规则"
   * @returns {{ok:boolean, blocked:boolean, errors:Array, warnings:Array, video:object, cover:object, checked:Array}}
   */
  function validateMedia(input) {
    const src = input && typeof input === 'object' ? input : {};
    const video = src.video && typeof src.video === 'object' ? src.video : null;
    const cover = src.cover && typeof src.cover === 'object' ? src.cover : null;
    const covers = src.covers && typeof src.covers === 'object' ? src.covers : null;
    const route = src.route && typeof src.route === 'object' ? src.route : null;
    const errors = [];
    const warnings = [];
    const push = (list, item) => list.push(item);

    const vW = video ? num(video.width) : null;
    const vH = video ? num(video.height) : null;
    const cW = cover ? num(cover.width) : null;
    const cH = cover ? num(cover.height) : null;
    const vKnown = !!(vW && vH);
    const cKnown = !!(cW && cH);
    const vOrient = vKnown ? orientationOf(vW, vH) : '';
    const cOrient = cKnown ? orientationOf(cW, cH) : '';
    const vName = (video && (video.fileName || video.name)) || '视频';
    const cName = (cover && (cover.fileName || cover.name)) || '封面';
    const vDesc = vKnown ? describe(video) : '';
    const cDesc = cKnown ? describe(cover) : '';

    /**
     * 这个平台这次实际会用哪一张封面：人为指定 > 展示位方向 > 缺项。
     * 封面是按平台分槽下发的，所以校验也必须按"该平台真正会收到的那张"来判，
     * 否则会出现「竖版封面被拿去对 B 站 16:9 报错」这种假问题。
     * 展示位方向要带上本次视频方向：微博这类 frameFollowsVideo 平台的封面框跟视频画幅走。
     */
    const coverFor = (pid) => {
      if (!covers) return { slot: '', cover, wanted: '', auto: '' };
      const auto = coverSlotId(pid, vOrient);
      const wanted = route && (route[pid] === 'portrait' || route[pid] === 'landscape') ? route[pid] : auto;
      if (covers[wanted]) return { slot: wanted, cover: covers[wanted], wanted, auto };

      return { slot: '', cover: null, wanted, auto };
    };

    if (video && !vKnown) {
      push(warnings, issue({
        id: 'video_unreadable', type: '视频尺寸未知', severity: 'warn', role: 'video', fileName: vName,
        reason: '无法从文件头读取视频分辨率与时长，本次跳过视频比例校验（体积仍校验）',
        fix: '如平台提示尺寸不符，请先用播放器/剪辑软件确认分辨率，或换成 MP4(H.264) 再试',
      }));
    }
    if (covers) {
      for (const id of ['portrait', 'landscape']) {
        const c = covers[id];
        if (!c || (num(c.width) && num(c.height))) continue;
        push(warnings, issue({
          id: 'cover_unreadable', type: '封面尺寸未知', severity: 'warn', role: 'cover',
          fileName: (c.fileName || c.name) || COVER_SLOTS[id].name,
          reason: COVER_SLOTS[id].name + '无法读取尺寸，本次跳过该图的封面比例校验（体积仍校验）',
          fix: '请确认封面为 JPG/PNG 图片；WebP/HEIC 建议先转成 JPG 再上传',
        }));
      }
    } else if (cover && !cKnown) {
      push(warnings, issue({
        id: 'cover_unreadable', type: '封面尺寸未知', severity: 'warn', role: 'cover', fileName: cName,
        reason: '无法读取封面图片尺寸，本次跳过封面比例校验（体积仍校验）',
        fix: '请确认封面为 JPG/PNG 图片；WebP/HEIC 建议先转成 JPG 再上传',
      }));
    }

    /* ---------- A. 逐平台规则 ---------- */
    const list = Array.isArray(src.platforms) && src.platforms.length ? src.platforms : [{ id: '', name: '' }];
    const checked = [];
    for (const row of list) {
      const pid = String((row && (row.id || row.platform)) || '');
      const spec = getSpec(pid);
      const pName = (row && (row.name || row.platformName)) || spec.name;
      if (pid) checked.push(pName);
      const tag = { platform: pid, platformName: pName };

      const pick = coverFor(pid);
      const aCover = pick.cover;
      const aKnown = !!(aCover && num(aCover.width) && num(aCover.height));
      const aName = (aCover && (aCover.fileName || aCover.name)) || (pick.slot ? COVER_SLOTS[pick.slot].name : cName);
      const aDesc = aKnown ? describe(aCover) : '';

      // 封面展示位独立于视频画幅；按每个目标平台提示裁剪，不强制横竖同向。
      if (guidance && (video || aCover)) {
        const plan = guidance.assess(pid, video, aCover);
        for (const slot of plan.slots) {
          if (!slot.crop) continue;
          const crop = slot.crop;
          push(warnings, issue(Object.assign({}, tag, {
            id: 'cover_crop_' + slot.ratio.replace(':', '_'), type: '封面裁剪提醒', severity: 'warn', role: 'cover',
            fileName: aCover ? aName : vName,
            actual: aCover ? aDesc : vDesc, expected: slot.ratio + ' ' + slot.label,
            reason: pName + ' · ' + plan.sourceKind + '适配 ' + slot.ratio + '（' + slot.label + '）时需裁' + crop.axis +
              '，裁切约减少 ' + crop.percent + '% 画面（自动取景会把主体挪到窗口中间）；' + (aCover ? '此为比例适配估算' : '未提供封面，仅按视频截帧估算'),
            fix: '不必手动处理：缺这一方向的封面时，执行器会用现有封面自动裁出；想自己掌控就在发布界面的封面裁剪器里选 ' + slot.ratio + ' 重新取景，或单独制作 ' + slot.ratio + ' 封面。' + plan.mandatory,
          })));
        }
        if (pid && plan.status.includes('待核实')) {
          push(warnings, issue(Object.assign({}, tag, {
            id: 'cover_requirement_unverified', type: '封面要求待核实', severity: 'warn', role: 'cover',
            reason: plan.status + '：' + plan.mandatory, fix: plan.note,
          })));
        }
      }

      // 缺少目标方向时提示对应平台：发布时会用另一方向的封面自动裁出，不再让人专门去补一张。
      if (covers && !pick.slot && pick.wanted) {
        const want = COVER_SLOTS[pick.wanted];
        const have = COVER_SLOTS[pick.wanted === 'portrait' ? 'landscape' : 'portrait'];
        push(warnings, issue(Object.assign({}, tag, {
          id: 'cover_slot_missing', type: '封面方向不匹配', severity: 'warn', role: 'cover', fileName: aName,
          actual: have.name + (aKnown ? ' ' + aDesc : ''), expected: want.name + ' ' + want.ratio,
          reason: pName + ' 的封面位要 ' + want.ratio + ' ' + want.name + '，当前只有' + have.name +
            '，发布时会用' + have.name + '自动裁出' + want.name + '（本地识图取景，非居中硬裁）',
          fix: '不用另外准备：执行时会自动裁出；想自己掌控就在发布界面对' + have.name + '点「裁剪」，输出比例选 ' +
            want.ratio + '，存成' + want.name + '即可',
        })));
      }

      /* B1. 视频 */
      if (video) {
        const vSize = num(video.sizeMB);
        const vDur = num(video.durationSec);
        if (vSize && spec.video.maxMB > 0 && vSize > spec.video.maxMB) {
          push(errors, issue(Object.assign({}, tag, {
            id: 'video_size', type: '视频体积超限', role: 'video', fileName: vName,
            actual: fmtMB(vSize), expected: '≤ ' + fmtMB(spec.video.maxMB),
            reason: pName + ' 单个视频最大 ' + fmtMB(spec.video.maxMB) + '，当前 ' + fmtMB(vSize) + '，超出 ' + fmtMB(vSize - spec.video.maxMB),
            fix: '压缩码率或降低分辨率把体积压到 ' + fmtMB(spec.video.maxMB) + ' 以内（1080p / 8Mbps 约 60MB/分钟）',
          })));
        }
        if (vDur && spec.video.maxSec > 0 && vDur > spec.video.maxSec) {
          push(errors, issue(Object.assign({}, tag, {
            id: 'video_duration', type: '视频时长超限', role: 'video', fileName: vName,
            actual: fmtSec(vDur), expected: '≤ ' + fmtSec(spec.video.maxSec),
            reason: pName + ' 视频最长 ' + fmtSec(spec.video.maxSec) + '，当前 ' + fmtSec(vDur),
            fix: '剪到 ' + fmtSec(spec.video.maxSec) + ' 以内，或拆成多条分发',
          })));
        }
        if (vKnown) {
          if (spec.video.orientation !== 'any' && vOrient !== spec.video.orientation) {
            push(errors, issue(Object.assign({}, tag, {
              id: 'video_orientation', type: '视频方向不符', role: 'video', fileName: vName,
              actual: vDesc, expected: orientationLabel(spec.video.orientation) + '视频',
              reason: pName + ' 只接收' + orientationLabel(spec.video.orientation) + '视频，当前是' + orientationLabel(vOrient) + '（' + vDesc + '）',
              fix: orientationLabel(spec.video.orientation) === '横版'
                ? '改用横版视频，或用剪辑软件把竖版视频加左右黑边补成 16:9'
                : '改用竖版视频，或把横版视频加黑边补成 9:16',
            })));
          }
          const hitRatio = matchesAny(vW, vH, spec.video.ratios);
          const minSide = specsMinSide(spec);
          // 首选比例按方向取：B 站横版首选 16:9、竖版首选 9:16，互不报"非首选"
          const preferred = preferredRatio(spec, vOrient);
          if (!hitRatio) {
            push(errors, issue(Object.assign({}, tag, {
              id: 'video_ratio', type: '视频宽高比不符', role: 'video', fileName: vName,
              actual: vDesc, expected: spec.video.ratios.join(' / '),
              reason: pName + ' 支持的视频比例为 ' + spec.video.ratios.join(' / ') + '，当前 ' + ratioLabel(vW, vH) + '（' + vDesc + '）不在范围内',
              fix: '把画面裁切或加边到 ' + preferred +
                (COVER_HINT[preferred] ? '（参考像素 ' + COVER_HINT[preferred].size + '）' : '') + ' 后再分发',
            })));
          } else if (preferred && preferred !== hitRatio) {
            push(warnings, issue(Object.assign({}, tag, {
              id: 'video_ratio_hint', type: '视频比例非首选', severity: 'warn', role: 'video', fileName: vName,
              actual: vDesc, expected: preferred,
              reason: pName + ' 以 ' + preferred + ' 为主，当前 ' + hitRatio + ' 可上传但可能被加边显示',
              fix: '如需最佳展示效果，可另做一版 ' + preferred + ' 的视频',
            })));
          }
          if (minSide && vW && vH && Math.min(vW, vH) < minSide) {
            push(errors, issue(Object.assign({}, tag, {
              id: 'video_resolution', type: '视频分辨率过低', role: 'video', fileName: vName,
              actual: Math.min(vW, vH) + 'px 短边', expected: '短边 ≥ ' + minSide + 'px',
              reason: pName + ' 要求视频短边不小于 ' + minSide + 'px，当前短边 ' + Math.min(vW, vH) + 'px，上传后会被判为低清或直接拒收',
              fix: '导出 ' + (COVER_HINT[preferred] ? COVER_HINT[preferred].size : '1080p') + ' 以上的视频再分发',
            })));
          }
        }
      }

      /* B2. 封面（只校验这个平台真正会收到的那一张） */
      if (aCover) {
        const cSize = num(aCover.sizeMB);
        const coverMaxMB = num(spec.cover.maxMB);
        if (cSize && coverMaxMB && cSize > coverMaxMB) {
          push(errors, issue(Object.assign({}, tag, {
            id: 'cover_size', type: '封面体积超限', role: 'cover', fileName: aName,
            actual: fmtMB(cSize), expected: '≤ ' + fmtMB(coverMaxMB),
            reason: pName + ' 封面图不能超过 ' + fmtMB(coverMaxMB) + '，当前 ' + fmtMB(cSize),
            fix: '压缩封面到 ' + fmtMB(coverMaxMB) + ' 以内（JPG 质量 85 通常可降到 1MB 以下）',
          })));
        }
        if (aKnown) {
          const minSide = num(spec.cover.minShortSide);
          const minActual = Math.min(num(aCover.width), num(aCover.height));
          if (minSide && minActual < minSide) {
            push(errors, issue(Object.assign({}, tag, {
              id: 'cover_resolution', type: '封面分辨率过低', role: 'cover', fileName: aName,
              actual: minActual + 'px 短边', expected: '短边 ≥ ' + minSide + 'px',
              reason: pName + ' 封面短边需不小于 ' + minSide + 'px，当前 ' + minActual + 'px，会被平台判为模糊封面',
              fix: '导出 ' + coverIdeal(coverPrimaryFor(spec, vOrient) || spec.cover.primary || spec.cover.ratios[0]) + ' 的封面再上传',
            })));
          }
        }
      }
    }

    const uniq = (rows) => {
      const seen = new Set();
      return rows.filter((r) => {
        const k = [r.id, r.platform, r.fileName, r.reason].join('|');
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    };
    const errorRows = uniq(errors);
    const warnRows = uniq(warnings);
    const normalizeCover = (c) => c
      ? Object.assign({}, c, { orientation: orientationOf(c.width, c.height), ratio: ratioLabel(c.width, c.height), description: describe(c) })
      : null;
    /* 每个平台最终用哪个槽：预览卡片、任务详情都靠它解释"为什么这个平台传了竖图" */
    const assignments = {};
    if (covers) {
      for (const row of list) {
        const pid = String((row && (row.id || row.platform)) || '');
        if (!pid) continue;
        const pick = coverFor(pid);
        assignments[pid] = { slot: pick.slot, wanted: pick.wanted, fallback: !!(pick.slot && pick.wanted && pick.slot !== pick.wanted) };
      }
    }
    return {
      ok: errorRows.length === 0,
      blocked: errorRows.length > 0,
      errors: errorRows,
      warnings: warnRows,
      video: video ? Object.assign({}, video, { orientation: vOrient, ratio: vKnown ? ratioLabel(vW, vH) : '', description: vDesc }) : null,
      cover: normalizeCover(cover),
      covers: covers ? { portrait: normalizeCover(covers.portrait), landscape: normalizeCover(covers.landscape) } : null,
      assignments,
      checked,
    };
  }

  function specsMinSide(spec) {
    return num(spec && spec.video && spec.video.minShortSide);
  }

  /** 给前端下拉/提示用的平台规格摘要 */
  function specSummary(platformId) {
    const spec = getSpec(platformId);
    return {
      name: spec.name,
      videoRatios: spec.video.ratios.slice(),
      videoOrientation: spec.video.orientation,
      minShortSide: spec.video.minShortSide,
      maxMB: spec.video.maxMB,
      maxSec: spec.video.maxSec,
      coverRatio: spec.cover.primary || spec.cover.ratios[0] || '',
      coverRatios: spec.cover.ratios.slice(),
      coverMaxMB: spec.cover.maxMB,
      coverGuidance: guidance ? guidance.getRule(platformId) : null,
    };
  }

  /** 一句话摘要，用于 toast / 任务 message */
  function summarize(result, max) {
    const rows = (result && result.errors) || [];
    if (!rows.length) return '';
    const first = rows[0];
    const more = rows.length > 1 ? ' 等 ' + rows.length + ' 项' : '';
    const text = first.platformName + ' · ' + first.type + '：' + first.reason + more;
    const cap = max || 160;
    return text.length > cap ? text.slice(0, cap - 1) + '…' : text;
  }

  return {
    SPECS,
    GENERIC,
    COVER_HINT,
    COVER_SLOTS,
    RATIO_TOLERANCE,
    getSpec,
    specSummary,
    ratioValue,
    ratioLabel,
    ratioMatches,
    matchesAny,
    preferredRatio,
    coverPrimaryFor,
    coverFollowsVideo,
    videoOrientation,
    coverSlotFor,
    coverSlotId,
    coverSlotRatio,
    orientationOf,
    orientationLabel,
    describe,
    fmtMB,
    fmtSec,
    coverIdeal,
    validateMedia,
    summarize,
  };
});
