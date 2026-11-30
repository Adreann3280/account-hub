'use strict';
/**
 * 独立核验器：只读回查平台事实。
 *
 * 为什么单独一层：回查要被三条路径共用 —— recheck 接口、auto-confirm 后台轮询、
 * 服务重启后的恢复。改造前这段逻辑长在 auto-confirm 里，且"作品列表里找到唯一一条"
 * 就直接写 platformStatus:'success'，于是「平台有这条记录」被当成了「已公开可见」。
 * 平台的真实状态（公开 / 审核中 / 被拒）与「发行动作做完了」是两件事，必须分开表达。
 *
 * 三条硬规则：
 *  1. **只读**。这里绝不点发布、绝不重传；找不到也只表示"再查一次"，不表示没发出去。
 *  2. **有记录 ≠ 已发布**。状态字段缺失时只能算 submitted，不能抬成 published。
 *  3. 查询入口覆盖接口列表、页面列表和平台原生 API，缺少有效记录时保留未知结论。
 */
const store = require('./store');
const { adapt } = require('./adapt');
const { createReport, clip } = require('./job-validation');
const { readCheckpoint, nextBackoffMs } = require('./job-checkpoint');
const { normalizePlatformStatus } = require('./job-status');

/** 每条回查固定写这一项，前端按 key 定位，不靠文案匹配 */
const RECONCILE_CHECK_KEY = 'reconcile';

/** 采集适配器可能把平台状态放在这些字段里（不同平台命名不同，读到哪个用哪个） */
const STATUS_FIELDS = [
  'status', 'state', 'reviewState', 'review_state', 'reviewStatus',
  'auditStatus', 'audit_status', 'auditState', 'examineStatus',
  'publishStatus', 'publish_status', 'publicationStatus', 'checkState', 'checkSate',
];

/* 判定顺序有意为 拒绝 → 公开 → 审核：
 * "审核未通过"同时含"审核"和"未通过"，先判拒绝才不会被读成"审核中"。
 * 只匹配明确措辞；纯数字状态码（1/2/3）一律不猜 —— 不同平台含义相反。
 *
 * PUBLISHED_RE 刻意收窄：改造前它含 success / public / visible / passed / 正常 / online，
 * 于是接口回包里的 state:'success'（只表示"这次请求成功"）或「账号状态：正常」
 * 都能把条目抬成"已发布"。宽正则在这里的代价是误报公开可见，比漏判严重得多：
 * 漏判只是多查一次，误报会让用户以为发出去了、不再跟踪。 */
const REJECTED_RE = /(未通过|不通过|审核失败|审核拒绝|已拒绝|违规|下架|下线|已删除|封禁|不可见|reject|denied|deleted|removed|banned|violat|fail|offline)/i;
const PUBLISHED_RE = /(已发布|发布成功|已公开|公开可见|已上线|审核通过|published|publish_success)/i;
const REVIEWING_RE = /(审核中|待审核|审核|复核|处理中|review|auditing|checking|processing|pending|wait)/i;
/* 这些字段描述的是账号 / 登录 / 授权状态，不是作品发布状态。
 * 它们在同一个回包里与作品字段混在一起，扫进来只会制造假"已发布"。 */
const NON_CONTENT_KEY_RE = /^(.*\.)?(account|user|login|auth|session|token|profile|verify)[A-Za-z_]*$/i;

const normalize = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/**
 * 标题匹配：平台会截断过长标题（头条/B站/小红书都有字数上限），
 * 所以短标题必须全等，长标题允许按前 20 字前缀核对；其余一律不认。
 */
function titleMatches(title, expected) {
  const t = normalize(title);
  if (!t) return false;
  return expected.some((e) => {
    if (t === e) return true;
    if (e.length >= 20 && t.length >= 16 && t.startsWith(e.slice(0, 20))) return true;
    return false;
  });
}

/**
 * 在作品列表里找"本次发布的那一条"（纯函数，可单测）。
 * 只在时间窗内、标题对得上、且不是提交前就存在的旧内容里找；
 * 找到多条候选时返回 null —— 猜错的代价是漏发，比多问一句贵得多。
 */
function matchContent(items, state, claimedIds = new Set()) {
  const query = require('./work-query');
  const ids = query.knownIds(state || {});
  const available = (items || []).filter(item => ![String(item.extId || ''), ...(item.extIds || [])].some(id => claimedIds.has(id)));
  if (ids.length) {
    const exact = [...new Map(available.filter(item => query.matchesId(item, ids)).map(item => [String(item.extId), item])).values()];
    return exact.length === 1 ? exact[0] : null;
  }
  const start = Date.parse(state && state.submittedAt);
  if (!Number.isFinite(start)) return null;
  const expected = ((state && state.expectedTexts) || []).map(normalize).filter(Boolean);
  if (!expected.length) return null;
  const known = new Set(((state && state.knownExtIds) || []).map(String));

  const matches = available.filter((c) => {
    const extId = c && c.extId != null ? String(c.extId) : '';
    if (!extId || claimedIds.has(extId) || known.has(extId)) return false;
    const time = Date.parse(c.publishedAt);
    if (!Number.isFinite(time)) return false;
    if (time < start - 120000 || time > Date.now() + 300000) return false;
    return titleMatches(c.title, expected);
  });

  // 列表重复渲染同一条内容时按 extId 去重；剩下多条说明无法唯一确认
  const unique = [...new Map(matches.map((c) => [String(c.extId), c])).values()];
  return unique.length === 1 ? unique[0] : null;
}

/** 发布后核验和分享链接使用同一份查询能力定义。 */
function canLookup(platformId) {
  return require('./work-query').canQuery(platformId);
}

/**
 * 读一条作品记录上的真实状态。
 * @returns {{platformStatus:'published'|'reviewing'|'rejected'|'submitted', field:string, value:string}}
 *   找不到任何状态字段时返回 submitted：有记录说明平台收下了，但公不公开没有证据。
 */
function classifyContent(content) {
  const rows = [];
  const collectFrom = (obj, prefix) => {
    if (!obj || typeof obj !== 'object') return;
    for (const key of [...STATUS_FIELDS, 'status_desc', 'status_name']) {
      const v = obj[key];
      if (v == null || v === '') continue;
      if (typeof v !== 'string' && typeof v !== 'number') continue;
      const full = prefix ? prefix + '.' + key : key;
      // 账号/登录类字段不参与作品状态判定，见 NON_CONTENT_KEY_RE 的说明
      if (NON_CONTENT_KEY_RE.test(full)) continue;
      rows.push({ key: full, value: String(v) });
    }
  };
  collectFrom(content, '');
  // 部分适配器只把原始行塞在 raw/meta 里，解析出的顶层字段是干净的
  for (const nest of ['raw', 'meta', 'extra', 'rawRow']) collectFrom(content && content[nest], nest);

  for (const row of rows) {
    if (REJECTED_RE.test(row.value)) return { platformStatus: 'rejected', field: row.key, value: clip(row.value, 120) };
  }
  for (const row of rows) {
    if (/已定时|定时发布|scheduled|prePublish/i.test(row.value)) return { platformStatus: 'scheduled', field: row.key, value: clip(row.value, 120) };
  }
  if (['published', 'reviewing', 'rejected', 'scheduled', 'submitted'].includes(content?.platformStatus)) {
    return { platformStatus: content.platformStatus, field: 'platformStatus', value: content.platformStatus };
  }
  if (rows.some(row => /unpublished|not[ _-]?published|private|draft/i.test(row.value))) {
    return { platformStatus: 'submitted', field: 'status', value: '未明示公开' };
  }
  for (const row of rows) {
    if (PUBLISHED_RE.test(row.value)) return { platformStatus: 'published', field: row.key, value: clip(row.value, 120) };
  }
  for (const row of rows) {
    if (REVIEWING_RE.test(row.value)) return { platformStatus: 'reviewing', field: row.key, value: clip(row.value, 120) };
  }
  return { platformStatus: 'submitted', field: rows.length ? rows[0].key : '', value: clip(rows.length ? rows[0].value : '', 120) };
}

/**
 * 打开平台作品列表并按唯一命中规则核对。
 *
 * 用 headless + newPage 而不是 openStrict：核验允许搭在已有的有头会话上，
 * 它只读，不需要独占；但必须新开一页、且 navigateIfReused:false —— 绝不能把
 * 用户正在看的那一页导航走（发布提交刻意保留有头窗口供人工接手）。
 *
 * @returns {Promise<{content:object|null, probes:Array, observed:boolean}>}
 *   observed=true 表示至少有一个 probe 成功读到了列表 —— 只有这种情况才能说"平台还没有这条"。
 */
async function lookupPublished(acc, state, claimedIds) {
  return require('./work-query').lookup(acc, state, claimedIds);
}

/**
 * 回查时用来匹配标题的候选文本。
 * 平台展示的是**适配后**的标题（被截断 / 标题并入正文），拿原始标题去比对会漏命中，
 * 所以这里把原始标题和 adapt 后的标题都作为候选。
 */
function expectedTitles(job, item) {
  const content = (job && job.content) || {};
  const platform = item.platform || '';
  const override = (content.overrides && content.overrides[platform]) || {};
  const raw = [override.title, content.title, job && job.title].map(normalize).filter(Boolean);
  let adapted = '';
  try {
    const rules = Object.assign({}, override);
    delete rules.title; delete rules.desc; delete rules.topics;
    adapted = normalize(adapt({ title: override.title || content.title || job.title || '', desc: content.desc || '', topics: content.topics || [] }, platform, rules).title);
  } catch (e) {
    adapted = '';
  }
  return [...new Set([...raw, adapted].filter(Boolean))];
}

function stateOfItem(job, item, opts) {
  const cp = readCheckpoint(item);
  const ac = (item && item.autoConfirm) || {};
  const submittedAt = opts.submittedAt || ac.submittedAt || cp.submissionAttemptedAt ||
    cp.submissionSettledAt || item.confirmedAt || item.at || (job && job.createdAt) || '';
  const expectedTexts = Array.isArray(opts.expectedTexts) && opts.expectedTexts.length
    ? opts.expectedTexts.map(normalize).filter(Boolean)
    : expectedTitles(job, item);
  const knownExtIds = Array.isArray(opts.knownExtIds) && opts.knownExtIds.length
    ? opts.knownExtIds.map(String)
    : ((cp.baselineIds && cp.baselineIds.length ? cp.baselineIds : ac.knownExtIds) || []).map(String);
  return { submittedAt, expectedTexts, knownExtIds,
    queryKey: job.id + ':' + item.accountId + ':' + (cp.attempt || 0) + ':' + submittedAt,
    contentType: job.contentType || job.content?.contentType || 'video',
    publishedExtId: opts.publishedExtId || item.publishReceipt?.publishId || item.publishedExtId || item.extId || '',
    extIds: item.publishReceipt?.extIds || [], force: !!opts.force,
    lease: opts.lease,
    shareUrl: item.publishReceipt?.shareUrl || item.shareUrl || '',
  };
}

/** 同账号其它条目已占用的平台作品 id：核验时排除，避免两条条目抢同一条作品 */
function claimedIdsFor(db, accountId, selfItem) {
  const set = new Set();
  const jobs = (typeof db.load === 'function' ? db.load().jobs : []) || [];
  for (const j of jobs) {
    for (const it of (j.items || [])) {
      if (it === selfItem || String(it.accountId) !== String(accountId)) continue;
      if (it.publishedExtId) set.add(String(it.publishedExtId));
    }
  }
  return set;
}

function nowMsOf(input) {
  if (typeof input === 'function') {
    const v = input();
    const t = v instanceof Date ? v.getTime() : Date.parse(v);
    return Number.isFinite(t) ? t : Date.now();
  }
  if (input instanceof Date) return input.getTime();
  if (input != null) {
    const t = Date.parse(input);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

/** 平台状态 → 本次执行是否算达成目标。只有 reject 是失败，其余都是"平台有事实" */
function executionFor(platformStatus) {
  if (platformStatus === 'rejected') return 'failed';
  if (platformStatus === 'published' || platformStatus === 'reviewing' ||
      platformStatus === 'submitted' || platformStatus === 'scheduled') return 'completed';
  return 'retry_wait'; // unknown
}

const MESSAGE = {
  published: '回查确认：平台作品已公开可见',
  reviewing: '回查确认：平台审核中',
  submitted: '回查确认：已找到作品记录，但平台未明示公开状态',
  scheduled: '回查确认：平台已接受定时安排，未到点不算已发布',
  rejected: '回查发现平台未通过该内容',
  unknown: '回查未找到本次作品（可能仍在落库），稍后再查',
};

/**
 * 回查一条任务条目的平台事实，并按结论写回条目。
 *
 * @param {string} jobId
 * @param {string} accountId
 * @param {{store?:object, lookup?:Function, now?:Date|string|Function, expectedTexts?:string[],
 *          knownExtIds?:string[], submittedAt?:string, source?:string}} [opts]
 * @returns {Promise<{ok:boolean, action:'confirmed'|'pending'|'unknown'|'blocked',
 *   platformStatus:string, checks:Array, message:string, nextRunAt:string|null,
 *   content?:object, code?:number, error?:string}>}
 *
 * action 决策表：
 *   confirmed —— 拿到了确定的平台事实（published / reviewing / submitted / scheduled / rejected）
 *   pending   —— 列表读到了，但还没出现本次内容（多半在落库），按退避再查
 *   unknown   —— 这次没读到列表（登录失效 / 接口异常 / 风控），结论未知
 *   blocked   —— 该平台没有作品列表适配，结构上做不到回查
 */
async function reconcile(jobId, accountId, opts = {}) {
  const db = opts.store || store;
  const job = db.getJob(jobId);
  if (!job) return { ok: false, code: 404, error: '任务不存在', action: 'blocked', platformStatus: 'none', checks: [], message: '', nextRunAt: null };

  const accId = String(accountId);
  const item = (job.items || []).find((it) => String(it.accountId) === accId);
  if (!item) return { ok: false, code: 404, error: '该账号不在这个任务里', action: 'blocked', platformStatus: 'none', checks: [], message: '', nextRunAt: null };

  const currentPlatform = normalizePlatformStatus(item.platformStatus);
  const acc = typeof db.getAccount === 'function' ? db.getAccount(accId) : null;
  if (!acc) {
    return {
      ok: true, action: 'blocked', platformStatus: currentPlatform, checks: [], nextRunAt: null,
      message: '账号已删除，无法回查',
    };
  }
  if (!canLookup(acc.platform)) {
    // 结构上做不到：不写任何东西。把「没查过」写成一条校验记录会覆盖掉真实的校验报告。
    return {
      ok: true, action: 'blocked', platformStatus: currentPlatform, checks: [], nextRunAt: null,
      message: '该平台未接入作品列表回查',
    };
  }

  const state = stateOfItem(job, item, opts);
  const claimed = claimedIdsFor(db, accId, item);
  const lookup = typeof opts.lookup === 'function' ? opts.lookup : lookupPublished;

  let found = null;
  let observed = false;
  let probes = [];
  let lookupError = '';
  let permanentError = '';
  let retryable = false;
  try {
    const r = await lookup(acc, state, claimed);
    found = (r && r.content) || null;
    probes = (r && Array.isArray(r.probes)) ? r.probes : [];
    /* "读到了列表但没有这条"和"根本没读到列表"是两个结论，不能合并：
     *   前者是 pending（平台还在落库/审核，退避再查）
     *   后者是 unknown（登录失效/接口挂了，退避再查但要记 unverified）
     * lookup 正常返回一个对象 = 它确实读了（里面 observed 字段可以更精确地否认）；
     * 抛异常或什么都没返回 = 没读到。默认按"读了"处理，因为 lookup 的契约就是"去读列表"，
     * 而 lookupPublished 在自己所有 probe 都失败时会显式返回 observed:false。 */
    observed = r && typeof r === 'object'
      ? (r.observed === undefined ? true : !!r.observed)
      : false;
  } catch (e) {
    retryable = !!e.retryable;
    // permanent = 结构上做不到（无适配 / 未知平台）：再查多少次都是同一结论，不写库
    if (e && e.permanent) permanentError = String(e.message || e).slice(0, 200);
    else lookupError = String((e && e.message) || e).slice(0, 200);
    observed = false;
  }
  if (permanentError) {
    return { ok: true, action: 'blocked', platformStatus: currentPlatform, checks: [], nextRunAt: null, message: permanentError };
  }

  const cls = found ? classifyContent(found) : null;
  const platformStatus = cls ? cls.platformStatus : 'unknown';
  const action = cls && platformStatus !== 'unknown'
    ? 'confirmed'
    : (observed ? 'pending' : 'unknown');

  const contentType = job.contentType || (job.content && job.content.contentType) || 'video';
  const report = createReport({
    jobId: job.id, accountId: accId, platform: acc.platform, contentType, goal: job.goal || job.mode || '',
  });
  /* 回查不推翻填表阶段的检查项：把已有报告里的项重放一遍，再追加本次回查结论。
   * 直接新建一份只含 reconcile 一项的报告，会让"当初哪一项没填对"的证据凭空消失。 */
  const prior = item.validationReport && Array.isArray(item.validationReport.checks)
    ? item.validationReport.checks : [];
  for (const c of prior) {
    if (!c || !c.key || c.key === RECONCILE_CHECK_KEY) continue;
    report.push(c);
  }
  if (cls && platformStatus !== 'rejected') {
    report.pass('submit', {
      label: '提交结果确认', required: true, source: 'reconcile',
      expected: '平台已接收本次内容', actual: '作品列表已找到本次内容',
      evidence: '作品 ' + clip(found.extId, 60),
      detail: '以平台作品记录补齐先前未捕获的提交回执',
    });
  }
  const checkStatus = cls
    ? (platformStatus === 'rejected' ? 'fail' : 'pass')
    : (observed ? 'pending' : 'unverified');
  const message = cls
    ? (platformStatus === 'rejected'
      ? MESSAGE.rejected + '（' + (cls.field ? cls.field + '=' + cls.value : '平台未给出原因') + '）'
      : MESSAGE[platformStatus] || MESSAGE.submitted)
    : (observed ? MESSAGE.unknown : '回查未完成：' + (lookupError || '未能读取平台作品列表'));
  report.push({
    key: RECONCILE_CHECK_KEY,
    label: '平台结果回查',
    required: true,
    status: checkStatus,
    source: 'reconcile',
    expected: '作品列表出现本次内容且状态可判定',
    actual: cls
      ? '找到作品 ' + clip(found.extId, 60) + (cls.field ? ' · ' + cls.field + '=' + cls.value : ' · 状态字段缺失')
      : (observed ? '作品列表已读取，未出现本次内容' : '未能读取作品列表'),
    evidence: clip(probes.map((p) => p.name + ':' + (p.ok ? p.items + '条' : (p.reason || '失败'))).join(' / '), 300),
    detail: message,
  });
  const reportJson = report.toJSON();
  // pending 的结论没有"完成时刻"：toJSON 已经给了 null，不要用当前时间假装查完了
  const finishedAt = reportJson.finishedAt || null;

  const attempt = Number(item.reconcileAttempt || 0) + 1;
  const cpPatch = { lastReconcileAt: new Date().toISOString(), nextRunAt: null };
  let nextRunAt = null;
  if (platformStatus === 'unknown') {
    nextRunAt = new Date(nowMsOf(opts.now) + nextBackoffMs(Math.max(0, attempt - 1))).toISOString();
    cpPatch.nextRunAt = nextRunAt;
  }

  const patch = {
    executionStatus: executionFor(platformStatus),
    message,
    validation: {
      status: reportJson.status,
      counts: reportJson.counts,
      requiredMissing: reportJson.requiredMissing,
      finishedAt,
    },
    validationReport: reportJson,
    reconcileAttempt: attempt,
    checkpoint: Object.assign(readCheckpoint(item), cpPatch),
  };
  // 找不到时不写 platformStatus：把 submit_unknown 覆盖成 none 会让「可安全重发」的错误结论成立，
  // 这正是整套检查点机制要防的事。只有拿到明确事实才落这个字段。
  if (cls) {
    if (opts.source !== 'auto') patch.status = platformStatus === 'rejected' ? 'failed' : 'success';
    patch.platformStatus = platformStatus;
    patch.publishedExtId = String(found.extId);
    const url = found.shareUrl || found.url;
    if (require('./work-record').validUrl(url)) patch.shareUrl = url;
  }
  if (platformStatus === 'rejected') patch.status = 'failed';

  try {
    db.updateJobItem(job.id, accId, patch);
    if (typeof db.flush === 'function' && opts.flush !== false) db.flush();
  } catch (e) {
    return { ok: false, code: 500, error: '回查结论写入失败：' + (e && e.message), action, platformStatus, checks: report.checks, message, nextRunAt };
  }

  return {
    ok: true,
    action,
    platformStatus,
    checks: report.checks,
    message,
    nextRunAt,
    retryable,
    // 命中到的作品原样带回：调用方要回填 publishedExtId / shareUrl。
    // 对外接口（/validation、/recheck）会再过一遍 job-validation.redact()。
    ...(found ? { content: found } : {}),
  };
}

module.exports = {
  RECONCILE_CHECK_KEY,
  reconcile,
  lookupPublished,
  matchContent,
  titleMatches,
  classifyContent,
  canLookup,
  expectedTitles,
  stateOfItem,
};
