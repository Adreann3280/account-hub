/*!
 * 封面分槽下发（浏览器 / Node 共用，无 I/O）
 *
 * 操作台的发布界面只准备两张封面：竖版（9:16）与横版（16:9）。
 * 各平台到底用哪一张，由这里统一决定，前端预览、服务端存档、发布引擎三处共用同一份逻辑：
 *   1. public/app.js   —— 封面路由表、裁剪提示、"哪个平台拿到哪张"都走这里
 *   2. server.js       —— 建任务时把 covers 按平台解析成 item.cover
 *   3. lib/publish.js  —— 每个账号执行前再解析一次（定时任务 / 重试也走同一条规则）
 *
 * 优先级：人为指定（route）> 平台封面展示位方向。缺少目标图时返回缺项。
 * 平台展示位方向来自 media-spec-core 的 cover.primary，不在这里另存一份表，避免两边漂移；
 * 微博这类封面框跟视频画幅走的平台（cover.frameFollowsVideo），方向还要带上本次视频方向。
 */
(function (root, factory) {
  const spec = typeof module === 'object' && module.exports ? require('./media-spec-core') : root.MediaSpec;
  const api = factory(spec);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CoverResolve = api;
})(typeof self !== 'undefined' ? self : this, function (spec) {
  'use strict';

  const SLOTS = ['portrait', 'landscape'];
  const FALLBACK_META = {
    portrait: { id: 'portrait', name: '竖版封面', ratio: '9:16', width: 1080, height: 1920 },
    landscape: { id: 'landscape', name: '横版封面', ratio: '16:9', width: 1920, height: 1080 },
  };
  const SLOT_META = (spec && spec.COVER_SLOTS) || FALLBACK_META;



  /** 图片实际方向 → 槽位（导入一张图时按"它本来是横的还是竖的"放进对应槽） */
  function slotOfImage(width, height) {
    const w = Number(width);
    const h = Number(height);
    if (!(w > 0 && h > 0)) return '';
    return w < h ? 'portrait' : 'landscape';
  }

  /**
   * 平台封面展示位的槽位：portrait / landscape
   * @param {string} platformId
   * @param {object|string} [video] { width, height } 或 'portrait'/'landscape'；不传=按平台默认方向
   */
  function autoSlot(platformId, video) {
    if (spec && typeof spec.coverSlotId === 'function') return spec.coverSlotId(platformId, video);
    return 'landscape';
  }

  /** 平台封面展示位的比例（裁剪器默认选中它）；微博竖版视频会返回 9:16 */
  function autoRatio(platformId, video) {
    if (spec && typeof spec.coverSlotRatio === 'function') return spec.coverSlotRatio(platformId, video);
    return SLOT_META.landscape.ratio;
  }

  function has(cover) {
    return !!(cover && (cover.path || cover.url || cover.file || cover.width));
  }

  /**
   * 这个平台该用哪一张封面
   * @param {object} covers { portrait, landscape }
   * @param {string} platformId
   * @param {object} [route] { [platformId]: 'portrait'|'landscape' } 人为指定
   * @param {object|string} [video] { width, height } 或 'portrait'/'landscape'；封面框随视频方向的平台要用它
   * @returns {{slot:string, wanted:string, cover:object|null, fallback:boolean, meta:object, ratio:string}}
   */
  function resolve(covers, platformId, route, video) {
    const src = covers && typeof covers === 'object' ? covers : {};
    const want = route && (route[platformId] === 'portrait' || route[platformId] === 'landscape')
      ? route[platformId]
      : autoSlot(platformId, video);
    const ratio = autoRatio(platformId, video);
    if (has(src[want])) {
      return { slot: want, wanted: want, cover: src[want], fallback: false, meta: SLOT_META[want], ratio };
    }

    return { slot: '', wanted: want, cover: null, fallback: false, meta: SLOT_META[want], ratio };
  }

  /**
   * 路由表：给发布界面的"统一分发清单"和任务详情用
   * @param {object} covers { portrait, landscape }
   * @param {Array}  platforms [{ id, name, count }]
   * @param {object} route { [platformId]: slot }
   * @param {object|string} [video] 本次视频 { width, height } 或方向字符串
   */
  function table(covers, platforms, route, video) {
    const rows = Array.isArray(platforms) ? platforms : [];
    return rows.map((row) => {
      const id = String((row && (row.id || row.platform)) || '');
      const r = resolve(covers, id, route, video);
      return {
        platform: id,
        name: (row && (row.name || row.platformName)) || (spec ? spec.getSpec(id).name : id),
        count: (row && row.count) || 1,
        slot: r.slot,
        wanted: r.wanted,
        wantedName: SLOT_META[r.wanted].name,
        slotName: r.slot ? SLOT_META[r.slot].name : '',
        ratio: SLOT_META[r.slot || r.wanted].ratio,
        fallback: r.fallback,
        missing: !r.slot,
      };
    });
  }

  /** 一句话描述已准备的两张封面（任务详情 / 日志用） */
  function describe(covers) {
    const parts = [];
    for (const slot of SLOTS) {
      const c = covers && covers[slot];
      if (!has(c)) continue;
      const dim = c.width && c.height ? c.width + '×' + c.height : '尺寸未知';
      parts.push(SLOT_META[slot].name + ' ' + dim);
    }
    return parts.join(' / ') || '未上传封面';
  }

  return { SLOTS, SLOT_META, slotOfImage, autoSlot, autoRatio, resolve, table, describe, has };
});
