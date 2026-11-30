'use strict';
/**
 * 任务语义的唯一词表。
 *
 * 这一层存在的理由：改造前一个 `success` 同时代表"视频传完了""文案填好了""点过发布了"
 * "平台在审核""已公开可见"。后果是真实的误报：
 *   - lib/publish.js:2516 把 settled.state==='reviewing' 抬成 finalStatus='success'
 *   - lib/publish-article.js:451 用 okHit 把 success 和 reviewing 合并，且硬写 platformStatus:'success'
 *   - lib/auto-confirm.js:228 在作品列表里找到唯一一条就写 platformStatus:'success'，
 *     完全不看那条作品在平台上是什么状态
 * 三个维度拆开后，任何一处要回答"到底发出去了没有"都必须读 platformStatus，
 * 而不是看执行状态。执行状态只回答"这次任务跑到哪了"。
 *
 * 词表之外的取值一律不认：normalize* 会把未知值折成保守值（unknown/none/blocked），
 * 绝不允许"未知"被当成"成功"。
 */

/** 本次执行走到哪。completed 只表示"本次目标达成"，不表示已发布。 */
const EXECUTION_STATUSES = [
  'queued',      // 已入库，等调度
  'running',     // 正在跑
  'retry_wait',  // 等下次自动重试 / 回查
  'blocked',     // 卡住等人（登录、环境被占、需补内容、平台不支持）
  'completed',   // 本次目标已达成（见 goal）
  'failed',      // 硬失败，重试也不会自己好
  'cancelled',   // 用户取消；已提交的内容不会因此撤回
];

/** 当前步骤。顺序即执行顺序，reconcile 在最后（只读回查）。 */
const STAGES = [
  'precheck',    // 素材/账号/能力预检
  'session',     // 浏览器会话与登录身份
  'entry',       // 进入编辑器并核对页面类型
  'upload',      // 提交素材文件
  'processing',  // 等平台接收/转码
  'describe',    // 标题、正文、话题
  'cover',       // 封面（含逐槽位）
  'required',    // 分类/声明等必选项
  'validate',    // 全量回读自校验
  'save',        // 保存草稿（当前无平台支持）
  'submit',      // 点击发布，不可自动回退
  'reconcile',   // 独立回查平台事实
];

/**
 * 平台上的事实。这是唯一能回答"发出去了没有"的维度。
 * 顺序有意从"什么都没发生"到"已公开"，便于比较进度。
 */
const PLATFORM_STATUSES = [
  'none',            // 平台上还没有任何痕迹
  'editor_ready',    // 编辑器里已填好，未提交。注意：内容只在当前浏览器会话里，
                     // 不是平台草稿，会话一关就没了。绝不可当 draft_saved 用。
  'draft_saved',     // 平台确实持久化了草稿，且重开可读回（当前无平台支持）
  'submit_unknown',  // 点过发布但结果不明。只许回查，禁止再点一次
  'submitted',       // 平台已接收，拿到可关联记录
  'reviewing',       // 提交完成，平台审核中
  'published',       // 作品明确处于已发布/公开可见状态
  'rejected',        // 平台拒绝/审核不通过
  'scheduled',       // 平台已接受定时安排，未到点不算已发布
];

const EXECUTION_SET = new Set(EXECUTION_STATUSES);
const STAGE_SET = new Set(STAGES);
const PLATFORM_STATUS_SET = new Set(PLATFORM_STATUSES);

/**
 * 本次任务的目标。和"运行方式"（executionMode）完全正交。
 *
 * upload 是新增的默认目标，不是原来的 fill：
 *   fill   = 填好停在发布前，等人工确认（旧语义，收口成 need_confirm）
 *   upload = 填好 + 全量回读通过 → 自动收口 completed（platformStatus=editor_ready）
 * 两者提交动作都不做，差别只在"要不要人工点一下才算完"。
 * 因为现有 19 个平台没有任何一个提供可靠的"保存草稿并重开可读回"入口
 * （platforms.js 里 kuaishou/autohome 的 draftDialog 是"恢复草稿"弹窗，不是保存），
 * upload 目标只能承诺 editor_ready，不能承诺 draft_saved。
 */
const GOALS = ['preview', 'upload', 'submit'];

/** 旧 mode → 新 goal。旧数据靠 schemaVersion 判定，不走这里。 */
const MODE_TO_GOAL = {
  preview: 'preview',
  fill: 'upload',
  confirm: 'upload',
  submit: 'submit',
  auto: 'submit',
  '待确认': 'upload',
  '自动提交': 'submit',
};

/** 新 goal → 执行器内部仍需要的 mode（引擎按 mode 分支，暂不重写） */
const GOAL_TO_MODE = {
  preview: 'preview',
  upload: 'fill',
  submit: 'submit',
};

/** 只有 submit 目标会点发布按钮。upload / preview 永远不点。 */
function goalSubmits(goal) {
  return normalizeGoal(goal) === 'submit';
}

function normalizeGoal(input, fallbackMode) {
  const raw = input == null ? '' : String(input).trim();
  if (GOALS.includes(raw)) return raw;
  const viaMode = MODE_TO_GOAL[raw];
  if (viaMode) return viaMode;
  const fb = fallbackMode == null ? '' : String(fallbackMode).trim();
  if (GOALS.includes(fb)) return fb;
  return MODE_TO_GOAL[fb] || '';
}

function modeForGoal(goal) {
  return GOAL_TO_MODE[normalizeGoal(goal)] || 'fill';
}

/**
 * 是不是走新语义的任务。旧任务（改造前建的）没有 schemaVersion，
 * 必须继续按旧 fill/submit 行为跑完，否则"旧的 fill 任务"会突然自动收口成完成。
 */
const SCHEMA_VERSION = 2;
function isGoalJob(job) {
  return !!(job && Number(job.schemaVersion) >= SCHEMA_VERSION && job.goal);
}

/** 任务实际生效的目标：新任务读 goal，旧任务按 mode 推导（但保留旧行为开关）。 */
function goalOf(job) {
  if (!job) return 'upload';
  if (isGoalJob(job)) return normalizeGoal(job.goal, job.mode);
  return '';
}

/** 旧任务按 mode 推导出的"等价目标"，只用于展示，不改变执行行为。 */
function effectiveGoal(job) {
  const explicit = goalOf(job);
  if (explicit) return explicit;
  return normalizeGoal('', job && job.mode) || 'upload';
}

function normalizeExecutionStatus(value, fallback) {
  const v = value == null ? '' : String(value);
  if (EXECUTION_SET.has(v)) return v;
  if (fallback != null && EXECUTION_SET.has(String(fallback))) return String(fallback);
  return 'blocked';
}

function normalizeStage(value) {
  const v = value == null ? '' : String(value);
  return STAGE_SET.has(v) ? v : '';
}

function normalizePlatformStatus(value) {
  const v = value == null ? '' : String(value).toLowerCase();
  // 旧数据里 platformStatus 存的是 classifyPublishText 的四种 state，值域重叠但不完全一致：
  // success 在旧数据里其实可能是 reviewing（页面显示"提交成功，正在审核"）。
  // 这里映射成新词表，并为旧数据保留一个显式分支，避免把历史 reviewing 读成 published。
  if (v === 'success') return 'submitted';
  if (PLATFORM_STATUS_SET.has(v)) return v;
  return 'none';
}

/**
 * 旧 status 字段 → 执行状态。读取旧任务时用，不改写库里的旧值。
 * 注意 need_confirm / paused → blocked：它们是"等人"，不是失败，也不是完成。
 */
const LEGACY_STATUS_TO_EXECUTION = {
  pending: 'queued',
  queued: 'queued',
  scheduled: 'queued',
  running: 'running',
  success: 'completed',
  need_confirm: 'blocked',
  paused: 'blocked',
  failed: 'failed',
  skipped: 'cancelled',
  cancelled: 'cancelled',
};

/** 条目当前执行状态：新字段优先，旧字段兜底。 */
function executionStatusOf(item) {
  if (!item) return 'queued';
  const explicit = normalizeExecutionStatus(item.executionStatus, '');
  if (explicit && item.executionStatus) return explicit;
  return LEGACY_STATUS_TO_EXECUTION[item.status] || 'blocked';
}

function isExecutionDone(status) {
  const v = normalizeExecutionStatus(status);
  return v === 'completed' || v === 'failed' || v === 'cancelled';
}

/** 执行状态是否"还在自己推进"（前端轮询据此决定要不要继续问） */
function isExecutionActive(status) {
  const v = normalizeExecutionStatus(status);
  return v === 'queued' || v === 'running' || v === 'retry_wait';
}

/**
 * 平台事实是否已经"到了不能再重试"的程度。
 * submit_unknown 也算：结果不明时重发会产生第二次投稿。
 */
function platformTerminal(status) {
  const v = normalizePlatformStatus(status);
  return v === 'submit_unknown' || v === 'submitted' || v === 'reviewing'
    || v === 'published' || v === 'rejected' || v === 'scheduled';
}

/** 平台状态是否构成"已经写出去了"的证据（用于禁止重发） */
function platformWroteOut(status) {
  const v = normalizePlatformStatus(status);
  return v === 'submitted' || v === 'reviewing' || v === 'published'
    || v === 'scheduled' || v === 'submit_unknown';
}

/**
 * 平台状态 → 内容库的 publicationStatus。
 *
 * 内容库只有四个值（uploaded / published / reviewing / failed），比平台状态粗得多。
 * 这里必须**只把真正公开可见的算 published**：
 * 改造前 distribution-content.js 是「不是 reviewing 就算 published」，
 * 于是"页面说发布成功但拿不到作品记录"（现在的 submitted）在内容库和导出报表里
 * 变成了一条已发布作品 —— 那正是设计文档 §8 要禁的误报。
 * 拿不到的、没证据的，一律退回 uploaded（已上传待发布），等回查确认再升级。
 */
function publicationStatusOf(platformStatus, opts) {
  const raw = platformStatus == null ? '' : String(platformStatus).trim();
  const v = normalizePlatformStatus(raw);
  if (v === 'published') return 'published';
  if (v === 'reviewing') return 'reviewing';
  if (v === 'rejected') return 'failed';
  /* 旧数据（改造前登记的条目）根本没有 platformStatus 字段，但可能有真实平台作品 ID
   * 和 auto/manual 的核验来源 —— 那是有作品记录作为证据的，按已发布算。
   * 只在这个字段**完全缺失**时才走这条：一旦写了 submitted / none，
   * 就说明我们明确知道"只有记录、没确认公开"，不能被作品 ID 顶成已发布。 */
  if (!raw && opts && opts.hasWorkId) return 'published';
  return 'uploaded';
}

const PLATFORM_STATUS_LABEL = {
  none: '平台无记录',
  editor_ready: '已填好未提交',
  draft_saved: '草稿已保存',
  submit_unknown: '结果未明',
  submitted: '已提交',
  reviewing: '平台审核中',
  published: '已发布',
  rejected: '未通过',
  scheduled: '已定时',
};

const EXECUTION_LABEL = {
  queued: '排队中',
  running: '执行中',
  retry_wait: '等待重试',
  blocked: '待处理',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const GOAL_LABEL = {
  preview: '仅检查',
  upload: '后台上传',
  submit: '后台发布',
};

/**
 * 给人看的一行结论。原则：执行状态和平台状态都如实说，不合并成一句"成功"。
 * 返回 { label, detail, tone }，tone 供前端选 pill 颜色。
 */
function describeItem(item, goal) {
  if (!item) return { label: '—', detail: '', tone: 'gray' };
  const exec = executionStatusOf(item);
  const plat = normalizePlatformStatus(item.platformStatus);
  const g = normalizeGoal(goal) || 'upload';
  const toneOfExec = {
    queued: 'gray', running: 'run', retry_wait: 'run',
    blocked: 'warn', completed: 'ok', failed: 'bad', cancelled: 'gray',
  };
  /* 平台事实优先于执行状态：一次"人工确认"或一次旧逻辑会把 executionStatus 写成 completed，
   * 但如果平台状态是"结果未明"或"被拒"，completed 就是假的。
   * 改造前这里是先判 completed 再判平台状态，于是 submit_unknown 永远落进最后的
   * 「已完成」分支，界面上看不到"结果未明"。 */
  if (plat === 'submit_unknown') {
    return { label: '结果未明', detail: '已点过发布，只回查不重发', tone: 'bad' };
  }
  if (plat === 'rejected') {
    return { label: '未通过', detail: '平台拒绝或审核不通过', tone: 'bad' };
  }
  if (exec === 'completed') {
    if (plat === 'published') return { label: '已发布', detail: '平台作品处于公开可见状态', tone: 'ok' };
    if (plat === 'reviewing') return { label: '提交完成 · 审核中', detail: '平台审核继续后台跟踪', tone: 'run' };
    if (plat === 'scheduled') return { label: '已定时', detail: '未到点，不算已发布', tone: 'run' };
    if (plat === 'submitted') return { label: '已提交', detail: '平台已接收，尚未确认公开', tone: 'run' };
    if (plat === 'editor_ready') return { label: '已填好未提交', detail: '内容在当前浏览器会话里，未持久化为平台草稿', tone: 'warn' };
    if (plat === 'draft_saved') return { label: '草稿已保存', detail: '重开可读回', tone: 'ok' };
    return { label: g === 'preview' ? '检查完成' : '已完成', detail: '', tone: toneOfExec.completed };
  }
  return {
    label: EXECUTION_LABEL[exec] || exec,
    detail: '',
    tone: toneOfExec[exec] || 'gray',
  };
}

module.exports = {
  SCHEMA_VERSION,
  EXECUTION_STATUSES,
  STAGES,
  PLATFORM_STATUSES,
  GOALS,
  EXECUTION_LABEL,
  PLATFORM_STATUS_LABEL,
  GOAL_LABEL,
  MODE_TO_GOAL,
  GOAL_TO_MODE,
  goalSubmits,
  normalizeGoal,
  modeForGoal,
  isGoalJob,
  goalOf,
  effectiveGoal,
  normalizeExecutionStatus,
  normalizeStage,
  normalizePlatformStatus,
  executionStatusOf,
  isExecutionDone,
  isExecutionActive,
  platformTerminal,
  platformWroteOut,
  publicationStatusOf,
  describeItem,
};
