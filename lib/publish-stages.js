'use strict';
/**
 * 发布分步断点（可停、可见的阶段化执行）。
 *
 * 为什么要有这个文件：视频/图文两条链原来都是"一把梭"—— 从打开发布页一路跑到点发布，
 * 中间只有 steps 日志，没有"现在走到第几段"这个稳定的语义，也没有任何地方能停下来等人。
 * 于是想要"停在点发布之前、人看一眼再发"只能靠 fill 模式把整条链路砍成两半，
 * 连上传/填写也要重跑一遍。
 *
 * 这里只放**纯逻辑**：阶段定义、执行上下文、阶段落痕、断点异常。
 * 刻意不 require store / platforms：store 由调用方注入（测试可以塞桩），
 * 这样任何把 store 换掉的沙箱都能安全装载本模块。
 *
 * 铁律：默认（不传 breakAt）不得改变任何行为。
 * pass() 在不命中断点时只做一件事——往 item.stageTrace 追加一条并落盘，返回值没人用；
 * 命中断点才抛 StagePause，且**只在 ok 为真时**抛（失败要继续走失败路径，
 * 不能被一个断点掩盖成"暂停"）。
 */

/** 阶段顺序即执行顺序：index + 1 就是界面上说的"第 N 步" */
const STAGE_DEFS = [
  { id: 'entry',      label: '进入发布页',   desc: '打开编辑器并校验页面类型' },
  { id: 'upload',     label: '上传素材',     desc: '提交视频/图片文件' },
  { id: 'processing', label: '等待平台处理', desc: '等待接收/转码/压缩完成' },
  { id: 'describe',   label: '填写文案',     desc: '标题、正文、话题' },
  { id: 'cover',      label: '上传封面',     desc: '裁切页封面并校验生效' },
  { id: 'required',   label: '必选项',       desc: '版权/创作声明/分类' },
  { id: 'submit',     label: '点击发布',     desc: '提交，不可自动回退' },
  { id: 'verify',     label: '结果确认',     desc: '核对发布结果' },
];

const STAGE_IDS = STAGE_DEFS.map((s) => s.id);

/** 重跑同一段时覆盖旧记录，但整条 trace 不能无限长 */
const MAX_TRACE = 40;

/** 阶段 id 列表（顺序同 STAGE_DEFS） */
function stageIds() {
  return STAGE_IDS.slice();
}

/** 该阶段是第几步（1 起）；未知返回 0 */
function stageIndex(id) {
  return STAGE_IDS.indexOf(String(id == null ? '' : id)) + 1;
}

/**
 * breakAt 归一化：不在白名单里一律当"不停"。
 * 前端可能传空串、'null'、旧缓存里的老名字 —— 非法值静默忽略，
 * 绝不能因为一个脏参数把整批任务拦在建任务接口的 400 上。
 */
function normalizeBreakAt(value) {
  const s = String(value == null ? '' : value).trim();
  return STAGE_IDS.includes(s) ? s : null;
}

/** 断点命中：不是"发布失败"，只是"停在这里等人" */
class StagePause extends Error {
  constructor(stageId, label) {
    super('已停在「' + (label || stageId) + '」，等待人工确认');
    this.name = 'StagePause';
    this.isStagePause = true;
    this.stageId = String(stageId == null ? '' : stageId);
    this.label = label || '';
  }
}

/**
 * 判定异常是不是断点。
 * 不只靠 instanceof：本模块可能被跨 vm 上下文装载（测试），两个上下文的构造器不是同一个，
 * instanceof 会假阴性 —— 那样断点会被当成"执行异常"判成失败，是最坏的结果。
 */
function isPause(err) {
  if (!err) return false;
  return err instanceof StagePause || err.isStagePause === true || err.name === 'StagePause';
}

/** 断点异常 → 条目补丁（纯函数，便于直接单测） */
function mapPauseToItem(err) {
  const stageId = err && err.stageId ? String(err.stageId) : '';
  const n = stageIndex(stageId);
  const label = (err && err.label)
    || (n > 0 ? STAGE_DEFS[n - 1].label : stageId || '未知环节');
  return {
    status: 'paused',
    pausedAt: stageId,
    message: '已停在第 ' + (n > 0 ? n : STAGE_IDS.length) + ' 步：' + label
      + '，浏览器窗口保留，确认后点「继续」',
  };
}

/**
 * 执行上下文。store/job/item/acc 都可为空（测试里经常只关心 breakAt）。
 * @param {{store?:object, job?:object, item?:object, acc?:object, breakAt?:string, label?:string}} opts
 */
function createContext(opts = {}) {
  const o = opts || {};
  return {
    store: o.store || null,
    job: o.job || null,
    item: o.item || null,
    acc: o.acc || null,
    breakAt: normalizeBreakAt(o.breakAt),
    label: o.label ? String(o.label) : '',
  };
}

function clipDetail(detail, max = 120) {
  const t = String(detail == null ? '' : detail).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) : t;
}

/**
 * 记一段已经走过的阶段，必要时停下来。
 *
 * @param {object} ctx   createContext() 的产物
 * @param {string} id    STAGE_DEFS 里的 id
 * @param {{ok?:boolean, detail?:string, force?:boolean}} [opts]
 *        ok=false 表示这一段没成功（不会被当成断点）；force=true 表示只留痕不停
 * @returns {Promise<Array>} 落盘后的 trace（调用方一般不用）
 * @throws {StagePause} 命中断点（ctx.breakAt === id 且 ok 为真且未 force）
 */
async function pass(ctx, id, { ok = true, detail = '', force = false } = {}) {
  const c = ctx || {};
  const stageId = String(id == null ? '' : id);
  const def = STAGE_DEFS.find((s) => s.id === stageId) || { id: stageId, label: stageId };
  const entry = {
    id: stageId,
    ok: ok !== false,
    detail: clipDetail(detail),
    at: new Date().toISOString(),
  };

  const item = c.item || {};
  const prev = Array.isArray(item.stageTrace) ? item.stageTrace : [];
  // 同 id 覆盖：重跑时前端看到的是"这一段又跑了一次"，而不是 8 条同名记录越堆越多
  const trace = prev.filter((t) => t && t.id !== entry.id).concat([entry]);
  while (trace.length > MAX_TRACE) trace.shift();
  // 先改内存里的条目：store 写盘失败时前端仍能在本次任务里看到进度
  item.stageTrace = trace;
  try {
    if (c.store && c.job && item.accountId != null) {
      c.store.updateJobItem(c.job.id, item.accountId, { stageTrace: trace });
    }
  } catch (e) {
    /* 写盘失败不该让发布流程崩：断点/证据是"可观测性"，不是发布的必要条件。 */
  }

  if (entry.ok && !force && c.breakAt && c.breakAt === stageId) {
    throw new StagePause(stageId, def.label);
  }
  return trace;
}

module.exports = {
  STAGE_DEFS,
  MAX_TRACE,
  stageIds,
  stageIndex,
  normalizeBreakAt,
  StagePause,
  isPause,
  mapPauseToItem,
  createContext,
  pass,
};
