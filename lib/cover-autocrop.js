'use strict';
/**
 * 缺方向封面自动补齐（服务端）
 *
 * 场景：平台 A 的封面位要横版 16:9，用户只上传了一张竖版 9:16 的封面。
 * 改动前 lib/publish.js 遇到这种情况会直接停掉这个平台（need_confirm「缺少横版封面」），
 * 用户得回去找一张横图、或者手动进裁剪器裁一次。人已经给了图，只是方向不对，
 * 让整个平台失败不合理 —— 所以这里按目标槽位的比例把已有的那张裁一份出来。
 *
 * 三条铁律：
 *   1) 只在**真发出**（publish）时调用：preview 是只读规划，不能往磁盘写派生图；
 *   2) 已有目标方向封面时什么都不做（不覆盖用户自己的选择）；
 *   3) 裁不出来就把话说明白交给上层退回 need_confirm —— 绝不传一张方向不对的图上去，
 *      平台那边会按默认裁剪框乱裁，用户看到的是"封面坏了"，比报错更难解释。
 *
 * 裁切本身复用 lib/cover-derive.js（同一套 ffmpeg、同一套软失败语义、同一套派生缓存），
 * 取景由 public/cover-focus.js 决定；本模块只负责"挑源图、定比例、验结果、塞回 content"。
 */

const path = require('path');
const fs = require('fs');
const coverDerive = require('./cover-derive');
const coverResolve = require('../public/cover-resolve');

const SLOTS = ['portrait', 'landscape'];

function slotMetaName(slot) {
  const meta = (coverResolve.SLOT_META || {})[slot] || {};
  return meta.name || (slot === 'portrait' ? '竖版封面' : slot === 'landscape' ? '横版封面' : '目标方向封面');
}

/** 目标槽位该用哪个比例：平台声明优先（抖音横版故意不写比例），否则用槽位默认 */
function ratioForSlot(platform, slot) {
  const slots = platform && platform.publish && platform.publish.coverSlots;
  const cfg = slots && slots[slot];
  if (cfg && cfg.ratio) return cfg.ratio;
  const meta = (coverResolve.SLOT_META || {})[slot];
  return (meta && meta.ratio) || (slot === 'portrait' ? '9:16' : '16:9');
}

/** 从 content 里挑出"能当源图"的那一张：优先另一方向的槽位，其次老的单封面字段 */
function pickSource(content, wanted) {
  const covers = (content && content.covers) || {};
  const other = wanted === 'portrait' ? 'landscape' : 'portrait';
  const candidates = [covers[other], covers[wanted], content && content.cover];
  for (const c of candidates) {
    if (c && c.path && fs.existsSync(c.path)) return c;
  }
  // 兜底：两张槽位里任何一张有 path 的都行（方向由后面的 slotOfImage 判定，不靠命名）
  for (const slot of SLOTS) {
    const c = covers[slot];
    if (c && c.path && fs.existsSync(c.path)) return c;
  }
  return null;
}

/**
 * 缺目标方向封面时，用它方向的封面裁一张补上。
 *
 * @param {object} content 发布内容（含 covers / cover / coverRoute）
 * @param {object} platform 平台定义（lib/platforms.js 的一项）
 * @param {{video?:boolean, autoFocus?:boolean, peekOnly?:boolean}} [opts]
 *   video：封面槽是否随视频画幅（透传给 cover-resolve）；
 *   autoFocus=false 强制居中裁（排障用）；peekOnly=true 只判断"要不要补"，不落盘
 * @returns {Promise<object>} 成功 { ok:true, slot, wanted, ratio, cover, path, width, height,
 *                                    derived, reused, from, note }；
 *                            不需要/做不到 { ok:false, wanted, wantedName, reason, already?, hard? }
 *                            hard=true 表示"该补但补不出来"，上层应退回 need_confirm
 */
async function fillMissingCover(content, platform, opts) {
  const o = opts || {};
  if (!content || !platform || !platform.id) {
    return { ok: false, wanted: '', wantedName: '目标方向封面', reason: '缺少内容或平台信息', hard: true };
  }

  // 1) 先按现有封面算一遍"平台到底要哪个方向、现在有没有"
  const picked = coverResolve.resolve(content.covers, platform.id, content.coverRoute || {}, !!o.video);
  if (picked.slot) {
    return {
      ok: false,
      already: true,
      wanted: picked.wanted,
      wantedName: slotMetaName(picked.wanted),
      reason: '已有' + slotMetaName(picked.wanted),
    };
  }
  const wanted = picked.wanted || 'landscape';
  const wantedName = slotMetaName(wanted);
  // 比例以"平台真实展示位"为准：media-spec 那套是按画幅推的默认值（抖音竖版会给 9:16），
  // 而 platforms.js 里同一个槽位是 3:4。上传时 lib/publish.js 又按 platforms 的比例预裁，
  // 这里若先按 9:16 裁一张、后面再裁成 3:4 就是白丢一圈画面，所以平台声明优先。
  const wantRatio = ratioForSlot(platform, wanted);
  const src = pickSource(content, wanted);
  if (!src) {
    return { ok: false, wanted, wantedName, reason: '没有可用的源封面', hard: true };
  }

  const from = src.path;
  const fromName = src.fileName || path.basename(from);
  if (o.peekOnly) {
    return {
      ok: true, peek: true, slot: wanted, wanted, wantedName, ratio: wantRatio,
      from, derived: false, reused: false,
      note: '缺' + wantedName + '，可用「' + fromName + '」自动裁一张 ' + wantRatio,
    };
  }

  // 2) 按目标槽位比例裁（只裁不放大、智能取景；失败全部软失败）
  const d = await coverDerive.deriveCover(from, wantRatio, {
    autoFocus: o.autoFocus === false ? false : true,
  });

  if (!d || !d.derived || !d.path || !fs.existsSync(d.path)) {
    const why = d && d.reason ? d.reason : '没有产出派生图';
    return {
      ok: false, wanted, wantedName, ratio: wantRatio, from,
      reason: '自动裁' + wantedName + '失败：' + why, hard: true,
    };
  }

  // 3) 自检方向：派生结果必须真的是目标方向，否则宁可不补
  const realSlot = coverResolve.slotOfImage(d.width, d.height);
  if (realSlot !== wanted) {
    return {
      ok: false, wanted, wantedName, ratio: wantRatio, from,
      reason: '自动裁出的图方向不对（' + d.width + '×' + d.height + ' 判成 ' + (realSlot || '未知方向') + '）',
      hard: true,
    };
  }

  let bytes = 0;
  try { bytes = fs.statSync(d.path).size; } catch (e) { bytes = 0; }

  const cover = {
    path: d.path,
    fileName: path.basename(d.path),
    width: d.width,
    height: d.height,
    bytes: bytes,
    // 标记来源：排查"这张封面哪来的"时不用翻日志
    derived: true,
    derivedFrom: from,
    derivedRatio: wantRatio,
    autoCrop: true,
  };

  // 4) 塞回 content.covers，让上层后面的流程（预裁、上传、日志）看到的就是"有目标封面"
  if (!content.covers || typeof content.covers !== 'object') content.covers = {};
  content.covers[wanted] = cover;

  const focusNote = d.focusNote || '';
  return {
    ok: true,
    slot: wanted,
    wanted,
    wantedName,
    ratio: wantRatio,
    cover,
    path: d.path,
    width: d.width,
    height: d.height,
    derived: true,
    reused: !!d.reused,
    from,
    focus: d.focus || 'center',
    note: '缺' + wantedName + '，已用「' + fromName + '」' + (focusNote ? '智能取景' : '居中') +
      '裁出 ' + d.width + '×' + d.height + focusNote + (d.reused ? '（复用已有派生图）' : ''),
  };
}

module.exports = { fillMissingCover, ratioForSlot, pickSource, slotMetaName };
