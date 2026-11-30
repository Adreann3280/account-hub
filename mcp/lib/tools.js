'use strict';
/**
 * account-hub MCP 工具注册表（18 个工具 = 12 个账号/分发/星车场 + 6 个 Photoshop 图层）
 *
 * 设计取舍：
 *   - 所有列表类工具只回精简字段 + 受控条数，文本用紧凑 JSON（不美化），
 *     超过 MAX_TEXT 时**先砍数组再序列化**（全项目只有 fitJson 一套截断实现，packList 也走它），
 *     所以成功返回在任何情况下都是合法 JSON（错误回执由入口层给中文说明，不走这里）——
 *     别把 500 条作品塞进上下文，也别把 JSON 切成残片。
 *   - 只读工具永远不碰 cookie/token/fingerprint/session 等敏感字段（白名单式取值）。
 *     Photoshop 的 imageUrl 同理：那是给编辑器 <img> 用的，MCP 里一律裁掉。
 *   - 写操作的安全规则在**这一层**实现，不能只靠提示词：confirm / 账号存在性校验
 *     全部在发请求之前完成，不满足就一个字节都不发给服务端。
 */
const {
  get, request, query, buildForm, appendFile, LONG_TIMEOUT_MS,
} = require('./http-client');

const MAX_TEXT = 12000;
const CONTENT_TYPES = ['video', 'imageText', 'article'];
const MODES = ['preview', 'fill', 'submit'];
const ACTIVE_JOB_STATES = new Set(['pending', 'queued', 'running', 'scheduled']);
const XCCQC_KINDS = ['live', 'video', 'news'];
const POLL_INTERVAL_MS = 5000;
const MAX_WAIT_SECONDS = 300;

/** 业务校验失败（不是服务端错误，也不是网络错误）：回 isError 文本，不发请求 */
class ToolError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ToolError';
    this.code = code || '';
  }
}

/* ---------------- 参数与输出小工具 ---------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function str(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function intArg(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.trunc(n);
  return Math.min(Math.max(floored, min), max);
}

function clip(text, max) {
  const s = text === undefined || text === null ? '' : String(text);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function firstDefined(row, keys) {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null && row[key] !== '') return row[key];
  }
  return undefined;
}

/**
 * 两个内部标记（Symbol → 永远不进 JSON 输出，但 Object.assign / 浅拷贝都会带过去）：
 *   LIST_KEY    这一层的 total/returned/truncated 说的是哪个数组（一般是 'items'）。
 *               没有它，fitJson 砍 uploadedFiles 这类旁挂数组时会把 returned/truncNote 串台。
 *   TRUNC_SOURCE truncNote 里"共 N 条"的口径后缀，例如「（服务端上限 200）」。
 */
const LIST_KEY = Symbol('listKey');
const TRUNC_SOURCE = Symbol('truncNoteSource');

/**
 * 截断计数字段同步：数组被 limit 截 / 被体积砍之后，把**同一层**的
 * total / returned / truncated / truncNote / <key>Shown / <key>Total 一起写。
 *
 * 全项目只有这一套口径：不管截断是"因为 limit"还是"因为体积"，
 * 只要 truncated:true 就一定带 truncNote + <key>Shown/<key>Total。
 * 曾经只有 fitJson 的体积分支才调它，于是 contentsLimit=20 截断时出现
 * truncated:true 却没有 truncNote、没有 itemsShown/itemsTotal —— 所以现在
 * packList / ah_account_detail 组装完就**无条件**先跑一次，fitJson 每砍一次再跑一次。
 *
 * 列表类输出统一这套字段名（全项目一致）：
 *   total     真实总条数（服务端口径，可能远大于 items.length）
 *   returned  本次实际返回条数，**恒等于 items.length**
 *   truncated returned < total
 *   truncNote 人话版说明，模型读一句就知道"没看全"
 * 另保留两个机械字段：<key>Shown / <key>Total（items → itemsShown / itemsTotal）。
 */
function syncTruncation(holder, key) {
  const has = (name) => Object.prototype.hasOwnProperty.call(holder, name);
  const arr = Array.isArray(holder[key]) ? holder[key] : [];
  holder[key + 'Shown'] = arr.length;
  // 这层的计数说的是别的数组（典型的：packList 的 items vs uploads）→ 只记机械条数，别改 returned/truncNote
  if (holder[LIST_KEY] && holder[LIST_KEY] !== key) {
    if (!Number.isFinite(holder[key + 'Total'])) holder[key + 'Total'] = arr.length;
    return;
  }
  // total 优先用 holder.total；只有 <key>Total 没有 total 的 holder 用 <key>Total 兜底
  const declared = Number.isFinite(holder.total) ? holder.total : holder[key + 'Total'];
  const total = Number.isFinite(declared) ? declared : arr.length;
  holder[key + 'Total'] = total;
  if (has('returned')) holder.returned = arr.length;
  if (has('truncated')) {
    holder.truncated = arr.length < total;
    if (holder.truncated) {
      holder.truncNote = '已截断，仅返回前 ' + arr.length + ' 条，共 ' + total + ' 条'
        + (holder[TRUNC_SOURCE] || '');
    } else if (has('truncNote')) {
      delete holder.truncNote;
    }
  }
}

/**
 * 列表类输出：统一形状 `{ ...meta, total, returned, truncated, truncNote?, items }`，
 * 然后交给 fitJson 做体积兜底 —— **全项目只有 fitJson 一套截断实现**。
 *
 * 历史教训：这里曾经在 JSON.stringify 之后往字符串尾部拼「…(已截断，共 N 条)」，
 * 序列化结果一被污染就不再是合法 JSON，模型侧 JSON.parse 直接失败（ah_list_contents limit=500 实测 8283 字符、
 * position 8268 报错）。截断信息必须放进 JSON 字段，绝不能拼在 JSON 外面。
 */
function packList(meta, items, total) {
  const totalCount = Number.isFinite(total) ? total : items.length;
  const payload = Object.assign({}, meta, {
    total: totalCount,
    returned: items.length,
    truncated: totalCount > items.length,
    items,
  });
  payload[LIST_KEY] = 'items';
  // 无条件跑一次：因 limit 截断也要带 truncNote / itemsShown / itemsTotal（不是只有体积兜底才补）
  syncTruncation(payload, 'items');
  return fitJson(payload);
}

/**
 * 体积兜底（全项目唯一实现）：**先砍数组再序列化**，任何情况下返回的都是 JSON.stringify 的输出（永远合法）。
 *
 * 按"当前序列化长度最大"的数组轮流对半砍，直到进预算。它不会去切字符串 —— 切字符串会把
 * JSON 切成残片（旧 job_status 就是这么坏的）。砍完必定调用 syncTruncation，
 * 保证 returned / truncated / truncNote 与数组实际长度一致。
 *
 * 截断后一定带上：
 *   truncatedBySize: true —— 让模型知道"不是数据就这么点，是被体积砍了"；
 *   <key>Shown / <key>Total —— 每个被砍数组的可见条数与真实条数（items → itemsShown/itemsTotal）。
 */
function fitJson(obj, max) {
  const limit = Number.isFinite(max) && max > 0 ? max : MAX_TEXT;
  if (obj === null || obj === undefined || typeof obj !== 'object') return JSON.stringify(obj);
  let out = JSON.stringify(obj);
  if (out.length <= limit) return out;

  // 浅拷贝两层：砍数组时不动调用方传进来的原对象
  const payload = Object.assign({}, obj);
  for (const [key, value] of Object.entries(payload)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) payload[key] = Object.assign({}, value);
  }
  payload.truncatedBySize = true;

  // 收集可砍的数组：顶层 + 一层嵌套（contents.items 这类形状）
  const slots = [];
  const addSlot = (holder, key) => {
    if (!Array.isArray(holder[key]) || !holder[key].length) return;
    holder[key + 'Total'] = holder[key].length;
    syncTruncation(holder, key);
    slots.push({ holder, key });
  };
  for (const key of Object.keys(payload)) {
    if (Array.isArray(payload[key])) addSlot(payload, key);
    else if (payload[key] && typeof payload[key] === 'object') {
      const inner = payload[key];
      for (const innerKey of Object.keys(inner)) addSlot(inner, innerKey);
    }
  }

  out = JSON.stringify(payload);
  let guard = 0;
  while (out.length > limit && guard < 200) {
    guard += 1;
    let pick = null;
    let pickLen = 0;
    for (const slot of slots) {
      const arr = slot.holder[slot.key];
      if (!arr.length) continue;
      const len = JSON.stringify(arr).length;
      if (len > pickLen) { pick = slot; pickLen = len; }
    }
    if (!pick) break;
    const arr = pick.holder[pick.key];
    pick.holder[pick.key] = arr.slice(0, arr.length >> 1);
    syncTruncation(pick.holder, pick.key);
    out = JSON.stringify(payload);
  }
  if (out.length <= limit) return out;

  // 极端兜底：数组全清空 + 超长字符串裁短。仍然是 JSON.stringify 的输出，模型能解析。
  const trimStrings = (holder) => {
    for (const [key, value] of Object.entries(holder)) {
      if (typeof value === 'string' && value.length > 200) holder[key] = clip(value, 200);
    }
  };
  const holders = new Set([payload]);
  for (const slot of slots) {
    slot.holder[slot.key] = [];
    syncTruncation(slot.holder, slot.key);
    holders.add(slot.holder);
  }
  for (const holder of holders) trimStrings(holder);
  return JSON.stringify(payload);
}

/* ---------------- 精简映射（白名单，绝不透传敏感字段） ---------------- */

function slimAccount(acc) {
  const row = acc || {};
  const out = { id: row.id, platform: row.platform };
  if (row.platformName) out.platformName = row.platformName;
  const name = row.nickname || row.displayName || row.rawNickname || row.name;
  if (name) out.nickname = String(name);
  if (row.loginState) out.loginState = row.loginState;
  if (row.group) out.group = row.group;
  if (row.homePage) out.homePage = row.homePage;
  const postCount = row.summary && Number.isFinite(row.summary.postCount) ? row.summary.postCount : null;
  if (postCount !== null) out.works = postCount;
  if (row.running === true) out.running = true;
  return out;
}

function slimStats(stats) {
  const s = stats || {};
  const out = {};
  for (const key of ['views', 'likes', 'comments', 'shares', 'fans']) {
    if (Number.isFinite(s[key])) out[key] = s[key];
  }
  return out;
}

/**
 * 每日指标行：只留 accountId / date 与**数值型**统计字段。
 * 指标行是采集脚本的落库结构，字段会随平台变化，所以按"类型"过滤而不是写死字段名；
 * 任何字符串/对象/数组字段一律丢弃（那里面才发现得了指纹、内部 id 之类不该外泄的东西）。
 */
function slimMetricRow(row) {
  const m = row || {};
  const out = {};
  if (m.accountId !== undefined && m.accountId !== null) out.accountId = m.accountId;
  if (m.date !== undefined && m.date !== null) out.date = m.date;
  for (const [key, value] of Object.entries(m)) {
    if (key === 'accountId' || key === 'date') continue;
    if (Number.isFinite(value)) out[key] = value;
  }
  return out;
}

function slimContent(row, withTitle = true) {
  const c = row || {};
  const out = { id: c.id, platform: c.platform, accountId: c.accountId };
  if (withTitle && c.title) out.title = clip(c.title, 120);
  if (c.publishedAt) out.publishedAt = c.publishedAt;
  if (c.url) out.url = c.url;
  const stats = slimStats(c.stats);
  if (Object.keys(stats).length) out.metrics = stats;
  return out;
}

function slimPlatform(platform, adapters) {
  const p = platform || {};
  const out = { id: p.id, name: p.name };
  if (p.role) out.role = p.role;
  if (Array.isArray(p.contentTypes)) out.contentTypes = p.contentTypes;
  if (p.liveSupported !== undefined) out.liveSupported = !!p.liveSupported;
  const adapter = (adapters || []).find((a) => a.platform === p.id);
  if (adapter) {
    out.engine = { label: adapter.label, version: adapter.version, probes: adapter.probes };
  }
  return out;
}

/* ---------------- 共用请求 ---------------- */

async function fetchAccounts() {
  const data = await get('/api/accounts');
  return Array.isArray(data.accounts) ? data.accounts : [];
}

/** accountIds 参数：必须是非空字符串数组（也容忍逗号分隔字符串，方便模型手滑） */
function accountIdsArg(value) {
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string' && value.trim()) list = value.split(/[,，\s]+/);
  const ids = list.map((v) => str(v)).filter(Boolean);
  if (!ids.length) {
    throw new ToolError('accountIds 必须是非空字符串数组，例如 ["acc_xxxxxxxxxxxx"]。先用 ah_list_accounts 查可用账号。',
      'INVALID_ACCOUNT_IDS');
  }
  return [...new Set(ids)];
}

function contentTypeArg(value, fallback) {
  const type = str(value) || fallback;
  if (!CONTENT_TYPES.includes(type)) {
    throw new ToolError('contentType 只能是 ' + CONTENT_TYPES.join(' / ') + '，收到：' + String(value), 'INVALID_CONTENT_TYPE');
  }
  return type;
}

function topicsArg(value) {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
  return list.map((v) => str(v)).filter(Boolean);
}

/** 分发请求体：JSON 与 multipart 用同一份逻辑值（数组由 buildForm 转逗号串） */
function distributeBody(args, contentType) {
  const body = {
    accountIds: accountIdsArg(args.accountIds),
    contentType,
    title: str(args.title),
    desc: str(args.desc),
    topics: topicsArg(args.topics),
  };
  if (args.declaration !== undefined && str(args.declaration)) body.declaration = str(args.declaration);
  if (args.coverRoute !== undefined && args.coverRoute) body.coverRoute = args.coverRoute;
  return body;
}

function distributeFiles(args) {
  const files = [];
  if (str(args.videoPath)) files.push(['video', str(args.videoPath)]);
  if (str(args.coverPath)) files.push(['cover', str(args.coverPath)]);
  // 双槽封面：字段名与 server.js#multipartFields 一致（coverPortrait / coverLandscape）。
  // 只有服务端收到双槽，coverRoute 才有东西可选；单封面时封面槽由服务端按平台自己算。
  if (str(args.coverPortraitPath)) files.push(['coverPortrait', str(args.coverPortraitPath)]);
  if (str(args.coverLandscapePath)) files.push(['coverLandscape', str(args.coverLandscapePath)]);
  const images = Array.isArray(args.imagePaths) ? args.imagePaths : (str(args.imagePaths) ? [args.imagePaths] : []);
  for (const image of images) if (str(image)) files.push(['images', str(image)]);
  return files;
}

/**
 * 分发请求：有本地文件走 multipart，没有则走 JSON。
 *
 * 纪律：multipart 路径下服务端只认表单里的**文本字段**和文件，
 * 所以像 mediaId 这种只被 JSON 路径（previewUploads）解析的参数，
 * 必须由调用方在"没有文件"时才塞进 body —— 不能塞进来指望它生效。
 */
async function callDistribute(pathname, body, files) {
  if (files.length) {
    const form = buildForm(body);
    const uploaded = [];
    for (const [field, filePath] of files) uploaded.push(await appendFile(form, field, filePath));
    const res = await request(pathname, { method: 'POST', form, timeoutMs: LONG_TIMEOUT_MS });
    return { res, uploaded };
  }
  const res = await request(pathname, { method: 'POST', json: body, timeoutMs: LONG_TIMEOUT_MS });
  return { res, uploaded: [] };
}

/* ---------------- 工具实现 ---------------- */

async function toolStatus() {
  const meta = await get('/api/meta');
  const platforms = Array.isArray(meta.platforms) ? meta.platforms : [];
  const adapters = Array.isArray(meta.adapters) ? meta.adapters : [];
  const contentTypeCounts = {};
  for (const p of platforms) {
    for (const type of Array.isArray(p.contentTypes) ? p.contentTypes : []) {
      contentTypeCounts[type] = (contentTypeCounts[type] || 0) + 1;
    }
  }
  const engine = meta.engine || null;
  return fitJson({
    ok: true,
    online: true,
    version: meta.version || null,
    dataDir: meta.dataDir || null,
    platformCount: platforms.length,
    browserEngine: engine ? { kind: engine.kind, version: engine.version, path: engine.path } : null,
    engines: adapters.map((a) => ({ platform: a.platform, label: a.label, version: a.version, probes: a.probes })),
    contentTypes: contentTypeCounts,
    contentScreenshots: meta.contentScreenshots || null,
  });
}

async function toolListPlatforms(args) {
  const meta = await get('/api/meta');
  const platforms = Array.isArray(meta.platforms) ? meta.platforms : [];
  const adapters = Array.isArray(meta.adapters) ? meta.adapters : [];
  const wanted = str(args.id);
  const rows = platforms
    .filter((p) => !wanted || p.id === wanted)
    .map((p) => slimPlatform(p, adapters));
  if (wanted && !rows.length) {
    // 让模型自己能纠错，而不是撞一个空数组继续瞎猜
    throw new ToolError('没有平台 id 叫 "' + wanted + '"。可用 id：' +
      platforms.map((p) => p.id).join(', '), 'UNKNOWN_PLATFORM');
  }
  return packList({ ok: true }, rows, rows.length);
}

async function toolListAccounts(args) {
  const rows = await fetchAccounts();
  const wantedPlatform = str(args.platform);
  const wantedState = str(args.loginState);
  const wantedGroup = str(args.group);
  const keyword = str(args.q).toLowerCase();
  const limit = intArg(args.limit, 50, 1, 500);

  const filtered = rows.filter((acc) => {
    if (wantedPlatform && acc.platform !== wantedPlatform) return false;
    if (wantedState && acc.loginState !== wantedState) return false;
    if (wantedGroup && acc.group !== wantedGroup) return false;
    if (keyword) {
      const haystack = [acc.id, acc.nickname, acc.displayName, acc.rawNickname, acc.platform, acc.platformName, acc.group, acc.note]
        .filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });

  const items = filtered.slice(0, limit).map(slimAccount);
  return packList({ ok: true }, items, filtered.length);
}

async function toolAccountDetail(args) {
  const accountId = str(args.accountId);
  if (!accountId) throw new ToolError('accountId 必填。先用 ah_list_accounts 查账号 id。', 'INVALID_ACCOUNT_ID');
  const limit = intArg(args.contentsLimit, 20, 0, 200);
  const data = await get('/api/accounts/' + encodeURIComponent(accountId));
  const account = slimAccount(data.account);
  if (data.account && data.account.note) account.note = clip(data.account.note, 200);
  if (data.account && data.account.createdAt) account.createdAt = data.account.createdAt;
  if (data.account && data.account.lastLoginCheckAt) account.lastLoginCheckAt = data.account.lastLoginCheckAt;
  const contents = Array.isArray(data.contents) ? data.contents : [];
  const metrics = Array.isArray(data.metrics) ? data.metrics.slice(0, limit).map(slimMetricRow) : [];
  const shown = contents.slice(0, limit).map((c) => slimContent(c));
  // total = **服务端返回条数**（上限 200），不是账号真实作品数：实测 acc_example 的 works=2000，
  // 而 /api/accounts/:id 只回 200 条。所以 truncNote 里"共 N 条"要带服务端上限口径，别说成"全部作品"。
  const contentsHolder = {
    total: contents.length,
    ...(contents.length >= 200 ? { serverLimit: 200 } : {}),
    returned: shown.length,
    truncated: contents.length > shown.length,
    items: shown,
  };
  if (contents.length >= 200) contentsHolder[TRUNC_SOURCE] = '（服务端上限 200）';
  contentsHolder[LIST_KEY] = 'items';
  // 无条件同步：contentsLimit 截断（不够 200、走不到体积兜底）时也必须带
  // truncNote + itemsShown/itemsTotal；被 fitJson 砍数组时同一套逻辑再跑一遍，不留两套口径。
  syncTruncation(contentsHolder, 'items');
  return fitJson({
    ok: true,
    account,
    metrics,
    contents: contentsHolder,
  });
}

async function toolListContents(args) {
  const limit = intArg(args.limit, 30, 1, 500);
  const data = await get('/api/contents' + query({
    q: str(args.q),
    platform: str(args.platform),
    accountId: str(args.accountId),
    from: str(args.from),
    to: str(args.to),
  }));
  const rows = Array.isArray(data.contents) ? data.contents : [];
  const total = Number.isFinite(data.total) ? data.total : rows.length;
  const items = rows.slice(0, limit).map((c) => slimContent(c));
  // 服务端最多回 500 条且无分页：这里如实告诉模型"总数比看到的多"
  return packList({ ok: true, serverLimit: 500 }, items, total);
}


async function toolListJobs() {
  const data = await get('/api/jobs');
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  const items = jobs.map((job) => {
    const row = {
      id: job.id,
      title: clip(job.title, 80),
      mode: job.mode,
      status: job.status,
      createdAt: job.createdAt,
    };
    if (job.scheduledAt) row.scheduledAt = job.scheduledAt;
    if (job.finishedAt) row.finishedAt = job.finishedAt;
    row.items = job.counts || null;
    return row;
  });
  return packList({ ok: true, summary: data.summary || null }, items, items.length);
}

function slimJobItem(item) {
  const row = {
    accountId: item.accountId,
    accountName: item.accountName,
    platform: item.platform,
    status: item.status,
    message: clip(item.message, 160),
    screenshot: !!item.screenshot,
  };
  const steps = Array.isArray(item.steps) ? item.steps.slice(-3) : [];
  if (steps.length) {
    row.steps = steps.map((s) => ({ name: s.name, ok: s.ok !== false, detail: clip(s.detail, 140) }));
  }
  if (item.syncFromAccountId) row.syncFromAccountId = item.syncFromAccountId;
  return row;
}

async function toolJobStatus(args) {
  const jobId = str(args.jobId);
  if (!jobId) throw new ToolError('jobId 必填。先用 ah_list_jobs 查最近任务。', 'INVALID_JOB_ID');
  const waitSeconds = intArg(args.waitSeconds, 0, 0, MAX_WAIT_SECONDS);
  const startedAt = Date.now();
  const fetchJob = () => get('/api/jobs/' + encodeURIComponent(jobId));

  let data = await fetchJob();
  while (waitSeconds > 0 && data.job && ACTIVE_JOB_STATES.has(String(data.job.status))) {
    const remainMs = waitSeconds * 1000 - (Date.now() - startedAt);
    if (remainMs <= 0) break;
    await sleep(Math.min(POLL_INTERVAL_MS, remainMs));
    data = await fetchJob();
  }

  const job = data.job || {};
  const items = (Array.isArray(job.items) ? job.items : []).map(slimJobItem);
  const result = {
    ok: true,
    terminal: !ACTIVE_JOB_STATES.has(String(job.status)),
    waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
    job: {
      id: job.id,
      title: clip(job.title, 80),
      mode: job.mode,
      status: job.status,
      contentType: job.content ? job.content.contentType : undefined,
      scheduledAt: job.scheduledAt || null,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt || null,
      counts: job.counts || null,
    },
    items,
  };
  if (!result.terminal) {
    result.nextAction = '任务仍在执行，继续用 ah_job_status 传 waitSeconds 轮询（每次最多 300s）';
  }
  // 30+ 账号的 items 会轻松越过 MAX_TEXT：先砍 items 再序列化，绝不切字符串（切了就是非法 JSON）
  return fitJson(result);
}

async function toolAccountWatch() {
  const data = await get('/api/account-watch');
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  const lost = accounts.filter((a) => a.loginState === 'logged_out').map((a) => ({
    accountId: a.accountId,
    nickname: a.nickname,
    platform: a.platform,
    platformName: a.platformName,
    loginState: a.loginState,
    lastWatchAt: a.lastWatchAt || null,
    reason: clip(a.watchReason, 120),
  }));
  const uncertain = accounts.filter((a) => a.watchState === 'uncertain').map((a) => ({
    accountId: a.accountId,
    nickname: a.nickname,
    platform: a.platform,
    reason: clip(a.watchReason, 120),
  }));
  return fitJson({
    ok: true,
    enabled: data.enabled,
    intervalMs: data.intervalMs,
    running: !!data.running,
    lastRun: data.lastRun || null,
    nextRunAt: data.nextRunAt || null,
    platforms: data.platforms || [],
    accountCount: accounts.length,
    lostCount: Number.isFinite(data.lostCount) ? data.lostCount : lost.length,
    uncertainCount: Number.isFinite(data.uncertainCount) ? data.uncertainCount : uncertain.length,
    lost,
    uncertain,
  });
}

async function toolRiskStatus() {
  const data = await get('/api/risk');
  const paused = Array.isArray(data.paused) ? data.paused : [];
  return fitJson({
    ok: true,
    cooldownMs: data.cooldownMs,
    pausedCount: paused.length,
    paused: paused.map((row) => ({
      platform: row.platform,
      retryAt: row.retryAt || null,
      remainMs: row.remainMs,
      reason: clip(row.reason, 120),
      source: row.source || '',
    })),
    hint: paused.length ? '这些平台正在风控冷却，任何采集/发布/巡检都会被直接拦下；等冷却结束或人工过完验证后重试' : '当前没有平台处于冷却',
  });
}

/** 同步计划精简：手工关联覆盖了哪些账号、哪些关联配置要提醒，必须单独拎出来 */
function slimSyncPlan(plan) {
  const p = plan || {};
  return {
    direct: Array.isArray(p.directAccountIds) ? p.directAccountIds : [],
    covered: (Array.isArray(p.covered) ? p.covered : []).map((r) => ({
      accountId: r.accountId, viaAccountId: r.viaAccountId,
    })),
    conflicts: Array.isArray(p.conflicts) ? p.conflicts : [],
    unknown: Array.isArray(p.unknown) ? p.unknown : [],
    unselectedSyncTargets: (Array.isArray(p.unselectedSyncTargets) ? p.unselectedSyncTargets : [])
      .map((r) => ({ accountId: r.accountId, viaAccountId: r.viaAccountId })),
  };
}

/** 素材规格问题：mediaSpec 每行字段很啰嗦，只留"哪个平台、什么问题、怎么修"，并按条数封顶 */
function slimMediaRows(rows, limit) {
  const list = (Array.isArray(rows) ? rows : []).slice(0, limit).map((row) => {
    const out = { type: row.type };
    if (row.platformName) out.platform = row.platformName;
    if (row.role) out.role = row.role;
    if (row.reason) out.reason = clip(row.reason, 160);
    if (row.fix) out.fix = clip(row.fix, 120);
    return out;
  });
  const source = Array.isArray(rows) ? rows.length : 0;
  return { rows: list, omitted: Math.max(0, source - list.length), total: source };
}

async function toolDistributePreview(args) {
  const contentType = contentTypeArg(args.contentType, 'video');
  const body = distributeBody(args, contentType);
  const files = distributeFiles(args);
  // mediaId 只有"纯 JSON 请求"服务端才读（server.js#previewUploads 只处理 application/json）；
  // 一旦带本地文件走 multipart，mediaId 不会被解析 —— 这种情况必须明说，不能静默丢掉。
  const mediaId = str(args.mediaId);
  const mediaIdIgnored = !!mediaId && files.length > 0;
  if (mediaId && !mediaIdIgnored) body.mediaId = mediaId;
  const { res, uploaded } = await callDistribute('/api/distribute/preview', body, files);

  const rawItems = Array.isArray(res.items) ? res.items : [];
  const mediaErrors = slimMediaRows(res.mediaErrors, 20);
  const mediaWarnings = slimMediaRows(res.mediaWarnings, 20);
  const syncPlan = slimSyncPlan(res.syncPlan);

  const items = rawItems.map((item) => {
    const errors = (Array.isArray(item.warnings) ? item.warnings : [])
      .filter((w) => w.level === 'error').map((w) => clip(w.message, 180));
    const warnings = (Array.isArray(item.warnings) ? item.warnings : [])
      .filter((w) => w.level !== 'error').map((w) => clip(w.message, 180));
    const row = {
      accountId: item.accountId,
      accountName: item.accountName,
      platform: item.platform,
      platformName: item.platformName,
      ok: !item.blocked,
      blocked: !!item.blocked,
    };
    if (item.support === false) row.support = false;
    if (errors.length) row.errors = errors;
    if (warnings.length) row.warnings = warnings;
    if (Array.isArray(item.mediaErrors) && item.mediaErrors.length) {
      row.mediaErrors = item.mediaErrors.map((e) => ({ type: e.type, reason: clip(e.reason, 120), fix: clip(e.fix, 120) }));
    }
    if (item.title !== undefined) row.title = clip(item.title, 100);
    if (item.charCount) row.charCount = item.charCount;
    return row;
  });

  const blockedCount = items.filter((r) => r.blocked).length;
  const headlines = [];
  if (mediaErrors.total) headlines.push('素材有 ' + mediaErrors.total + ' 个致命问题，真发会被服务端 422 拦下');
  if (syncPlan.conflicts.length) headlines.push('检测到 ' + syncPlan.conflicts.length + ' 处关联配置提醒（同步环或多源指向同一账号），不会阻断发送，但可能重复投递');
  if (blockedCount) headlines.push(blockedCount + ' 个账号当前不可发（见 items.errors）');
  if (mediaIdIgnored) headlines.push('已忽略 mediaId，以本地文件为准（服务端只在纯 JSON 的 preview 请求里读 mediaId）');
  if (!headlines.length) headlines.push('全部 ' + items.length + ' 个账号可发（无阻断项）');

  return packList({
    ok: true,
    dryRun: true,
    contentType: res.contentType || contentType,
    mediaOk: res.mediaOk !== false,
    ...(mediaIdIgnored ? { mediaIdIgnored: true } : {}),
    mediaErrors: mediaErrors.rows,
    mediaWarnings: mediaWarnings.rows,
    uploadedFiles: uploaded,
    syncPlan,
    summary: {
      total: items.length,
      ok: items.length - blockedCount,
      blocked: blockedCount,
      mediaErrorCount: mediaErrors.total,
      mediaWarningCount: mediaWarnings.total,
      syncConflictCount: syncPlan.conflicts.length,
      mediaRowsOmitted: mediaErrors.omitted + mediaWarnings.omitted,
    },
    headline: headlines.join('；'),
  }, items, items.length);
}

/** 账号存在性校验：除了这一次只读的 GET /api/accounts，不发出任何请求 */
async function assertAccountsExist(accountIds) {
  const accounts = await fetchAccounts();
  const known = new Set(accounts.map((a) => a.id));
  const missing = accountIds.filter((id) => !known.has(id));
  if (!missing.length) return;
  const available = accounts.slice(0, 20).map((a) => a.id + '(' + (a.platform || '?') + '/' + (a.nickname || '') + ')');
  throw new ToolError(
    'accountIds 里有 ' + missing.length + ' 个账号不存在：' + missing.join(', ') +
    '\n可用账号（最多列 20 个，共 ' + accounts.length + ' 个）：' + (available.length ? available.join(' | ') : '（当前没有任何账号）') +
    '\n请先用 ah_list_accounts 拿准确 id，别自己编。',
    'UNKNOWN_ACCOUNT_IDS');
}

function modeArg(value) {
  const mode = str(value) || 'fill';
  if (!MODES.includes(mode)) {
    throw new ToolError('mode 只能是 ' + MODES.join(' / ') + '（收到：' + String(value) + '）。' +
      'fill=填好停在发布按钮前，submit=真的点发布', 'INVALID_MODE');
  }
  return mode;
}

/** confirm 参数在错误文本里的样子（没传时是 null，不是 undefined 拼出来的字符串） */
function shownConfirm(args) {
  const confirm = args && args.confirm;
  return JSON.stringify(confirm === undefined ? null : confirm);
}

/**
 * 写操作确认闸门的**唯一核心**：confirm 不是 true 就抛 ToolError。
 * 调用方必须保证它在任何 HTTP 请求之前执行 —— 没确认就一个字节都不发给服务端。
 *   effect 这次写到底会动什么（人话，模型要能原样转述给用户）
 *   note   附加说明，**自带"（当前收到：xxx）"与建议动作**，让每个工具都能说清自己的后果
 * ah_distribute_run（真发）与 ah_ps_* 的写工具共用它，不各写一份。
 */
function requireConfirm(args, effect, note) {
  if (args.confirm === true) return;
  throw new ToolError(effect + '，需要显式确认：请把 confirm 设为 true 再调用' + (note || ''), 'CONFIRM_REQUIRED');
}

/**
 * 分发确认闸门。放在任何 HTTP 请求之前 —— 没有显式确认，网络上一个字节都不发。
 * submit 要逐字 "PUBLISH"：一句话说不清"点发布"的后果，那就让用户手动敲。
 */
function assertConfirm(args, mode) {
  const confirm = args.confirm;
  if (mode === 'submit') {
    if (confirm !== 'PUBLISH') {
      throw new ToolError('mode=submit 会真的点「发布」按钮，必须把 confirm 设为字符串 "PUBLISH" 才执行。' +
        '（用户需要逐字确认；当前收到：' + JSON.stringify(confirm === undefined ? null : confirm) + '）', 'CONFIRM_REQUIRED');
    }
    return;
  }
  requireConfirm(args, '真发会打开浏览器并点发布按钮',
    '（mode=' + mode + '，当前收到：' + shownConfirm(args) + '）。建议先用 ah_distribute_preview 做干跑。');
}

async function toolDistributeRun(args) {
  // 顺序很重要：参数形状 → 确认 → 账号存在性 → 才发请求
  const accountIds = accountIdsArg(args.accountIds);
  const mode = modeArg(args.mode);
  assertConfirm(args, mode);
  const contentType = contentTypeArg(args.contentType, 'video');
  const body = distributeBody(args, contentType);
  body.mode = mode;
  if (str(args.scheduledAt)) body.scheduledAt = str(args.scheduledAt);
  await assertAccountsExist(accountIds);

  const files = distributeFiles(args);
  const { res, uploaded } = await callDistribute('/api/distribute/run', body, files);

  // 真发这条路服务端从不解析 mediaId（只有 /api/distribute/preview 的 JSON 分支读它）。
  // 模型手滑传了就明确回一句"已忽略"，别让它以为素材是复用来的。
  const mediaIdIgnored = !!str(args.mediaId);

  return fitJson({
    ok: true,
    jobId: res.jobId,
    mode: res.mode || mode,
    contentType: res.contentType || contentType,
    scheduledAt: res.scheduledAt || null,
    skippedAccounts: res.skippedAccounts || [],
    syncPlan: slimSyncPlan(res.syncPlan),
    uploadedFiles: uploaded,
    ...(mediaIdIgnored ? {
      mediaIdIgnored: true,
      notice: 'mediaId 已忽略：真发走 /api/distribute/run，服务端不解析 mediaId；素材必须用 videoPath / imagePaths / coverPath / coverPortraitPath / coverLandscapePath 上传。',
    } : {}),
    nextAction: res.mode === 'preview'
      ? '任务已建（preview 模式不会真发）。'
      : '任务已创建，异步执行中：用 ah_job_status 传 jobId 轮询（建议 waitSeconds=60~300）。' +
        (res.scheduledAt ? '定时任务到点才执行。' : '') +
        'fill 模式会停在发布按钮前，需要人工确认后才真正发布；submit 模式会直接点发布。',
  });
}

async function toolXccqcList(args) {
  const kind = str(args.kind);
  if (!XCCQC_KINDS.includes(kind)) {
    throw new ToolError('kind 只能是 live / video / news，收到：' + JSON.stringify(args.kind), 'INVALID_KIND');
  }
  const page = intArg(args.page, 1, 1, 1000);
  const limit = intArg(args.limit, 20, 1, 100);
  const params = { page, limit };
  if (str(args.title)) params.title = str(args.title);
  const data = await get('/api/xccqc/' + kind + query(params));
  const rows = Array.isArray(data.list) ? data.list : [];
  const timeKeys = kind === 'live'
    ? ['start_time', 'end_time', 'created_at', 'updated_at']
    : ['publish_time', 'release_time', 'created_at', 'updated_at'];
  const items = rows.slice(0, limit).map((row) => {
    const out = {};
    const id = firstDefined(row, ['hid', 'id', 'live_hid', 'video_hid', 'news_hid']);
    if (id !== undefined) out.id = String(id);
    if (row.title !== undefined) out.title = clip(row.title, 120);
    if (row.status !== undefined) out.status = row.status;
    for (const key of timeKeys) {
      if (row[key] !== undefined && row[key] !== '') out[key] = row[key];
    }
    return out;
  });
  const total = Number.isFinite(data.total) ? data.total : rows.length;
  return packList({ ok: true, kind, page, pageSize: data.pageSize || limit }, items, total);
}

/* ---------------- Photoshop 图层（/api/ps/*，契约见 docs/photoshop-bridge.md） ----------------
 * 三条纪律：
 *   1. 读工具只回模型做决定真正要用的字段：inspect 一律裁掉 imageUrl（那是给编辑器 <img> 用的，
 *      MCP 里既显示不了、每层还要白吃几百字符）。图层字段走白名单，服务端以后加字段也漏不进来。
 *   2. ah_ps_status 永远不抛错：PS 起不来（Adobe 正版校验 → CO_E_SERVER_EXEC_FAILURE）是
 *      **可预期的业务状态**，不是异常。available:false 时把中文原因和下一步动作放进返回文本，
 *      模型才可能原样转述给用户（"请先手动打开 Photoshop"）。
 *   3. 写操作（replace / move / export）的 confirm 闸门与 ah_distribute_run 共用 requireConfirm()。
 */

const PS_FITS = ['cover', 'contain', 'stretch', 'none'];
const PS_ALIGNS = ['center', 'left', 'right', 'top', 'bottom', 'topleft', 'topright', 'bottomleft', 'bottomright'];
const PS_FORMATS = ['png', 'jpeg'];
const PS_DESC_HINT = ' 若 ah_ps_status 返回 available:false（本机 Photoshop 因 Adobe 正版校验起不来时就是这样），'
  + '不要反复重试：先让用户手动打开 Photoshop，或用 AH_PS=mock 重启 account-hub 服务（mock 下几何/替换/导出都能演示）。';
const PS_NEXT_WHEN_UNAVAILABLE = '请先手动打开 Photoshop（桥接不做、也不能做正版校验绕过），然后再调一次 ah_ps_status；'
  + '只想先走通流程的话，用 AH_PS=mock 重启 account-hub 服务。';

/**
 * PS 端点错误 → ToolError：http-client 已经把 {ok:false,code,error} 解析成 ApiError，
 * 这里统一成 ToolError（只带 code、不带 HTTP 状态），MCP 侧读到的就是
 * 「[PS_LAYER_NOT_FOUND] 找不到图层…」这种中文码 + 原因，而不是一个 HTTP 状态码。
 */
async function psCall(pathname, options) {
  try {
    return await request(pathname, options);
  } catch (error) {
    if (!error || error.name !== 'ApiError') throw error;
    throw new ToolError(String(error.message || ''),
      error.code || (error.status ? 'HTTP_' + error.status : 'PS_REQUEST_FAILED'));
  }
}

/** 文档元信息（inspect 用）：只留身份与尺寸字段 */
function slimPsDocument(doc) {
  const d = doc || {};
  const out = {};
  if (d.index !== undefined && d.index !== null) out.index = d.index;
  const name = str(d.name) || str(d.title);
  if (name) out.name = clip(name, 160);
  if (str(d.path)) out.path = str(d.path);
  if (Number.isFinite(d.width)) out.width = d.width;
  if (Number.isFinite(d.height)) out.height = d.height;
  if (Number.isFinite(d.resolution)) out.resolution = d.resolution;
  if (str(d.mode)) out.mode = str(d.mode);
  if (str(d.profile)) out.profile = clip(str(d.profile), 80);
  return out;
}

/** status.documents 的一行：只要 index/name/尺寸/是否活动文档 */
function slimPsDocBrief(doc) {
  const d = doc || {};
  const out = {};
  if (d.index !== undefined && d.index !== null) out.index = d.index;
  const name = str(d.name) || str(d.title);
  if (name) out.name = clip(name, 160);
  if (Number.isFinite(d.width)) out.width = d.width;
  if (Number.isFinite(d.height)) out.height = d.height;
  if (d.active !== undefined) out.active = !!d.active;
  return out;
}

/**
 * 图层行（白名单）：**绝不带 imageUrl**（省 token，见文件头纪律 1）。
 * 也不编造缺省值：服务端没给的字段就不要凭空补，否则回显里会冒出 type:"normal"/depth:0 这种假信息。
 */
function slimPsLayer(layer) {
  const l = layer || {};
  const out = {};
  if (l.id !== undefined && l.id !== null) out.id = String(l.id);
  if (str(l.name)) out.name = clip(str(l.name), 120);
  if (str(l.type)) out.type = str(l.type);
  if (l.visible !== undefined) out.visible = !!l.visible;
  if (Number.isFinite(l.opacity)) out.opacity = l.opacity;
  if (str(l.blendMode)) out.blendMode = str(l.blendMode);
  if (Number.isFinite(l.depth)) out.depth = l.depth;
  if (l.parentId !== undefined && l.parentId !== null) out.parentId = String(l.parentId);
  if (Array.isArray(l.bounds)) {
    out.bounds = l.bounds.slice(0, 4).map((v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0));
  }
  if (l.editable !== undefined) out.editable = !!l.editable;
  if (l.hasImage !== undefined) out.hasImage = !!l.hasImage;
  return out;
}

/** layer 参数：id（首选）或唯一图层名；空值直接参数错误 —— 不做"当前选中层"这种隐式默认。 */
function psLayerArg(args) {
  const layer = str(args.layer);
  if (!layer) {
    throw new ToolError('layer 必填：填 ah_ps_inspect 返回的图层 id（如 "12"，最稳），或唯一匹配的图层名（如 "主图"）。'
      + '不给就默认"当前选中层"这种隐式行为不做 —— 改错图层的代价比多传一个参数大。', 'INVALID_LAYER');
  }
  return layer;
}

function psFitArg(value) {
  const fit = str(value) || 'cover';
  if (!PS_FITS.includes(fit)) {
    throw new ToolError('fit 只能是 ' + PS_FITS.join(' / ') + '（收到：' + String(value) + '）。'
      + 'cover=填满并裁掉溢出（默认，最接近"只换内容不改版式"）、contain=完整放进去、stretch=拉伸、none=原始大小居中。',
    'INVALID_FIT');
  }
  return fit;
}

function psFormatArg(value) {
  const format = str(value) || 'png';
  if (!PS_FORMATS.includes(format)) {
    throw new ToolError('format 只能是 ' + PS_FORMATS.join(' / ') + '（收到：' + String(value) + '），默认 png。', 'INVALID_FORMAT');
  }
  return format;
}

/** 坐标参数：undefined / null / '' / 非数字都算"没给"（给了但写错比没给更危险，所以宁可报错） */
function hasCoord(args, key) {
  const value = args[key];
  if (value === undefined || value === null || value === '') return false;
  return Number.isFinite(Number(value));
}

function psCoordsText(args) {
  const show = (key) => JSON.stringify(args[key] === undefined ? null : args[key]);
  return 'x=' + show('x') + ' y=' + show('y') + ' dx=' + show('dx') + ' dy=' + show('dy');
}

async function toolPsStatus() {
  let data = null;
  let unavailable = null;
  try {
    data = await psCall('/api/ps/status');
  } catch (error) {
    // 契约里 status 用 ok:true + available:false 报"PS 起不来"，但服务端也可能直接回 503 PS_UNAVAILABLE。
    // status 的职责就是**报告状态**：两种都必须回给模型看，不能变成"工具调用失败"。
    if (!(error instanceof ToolError) || error.code !== 'PS_UNAVAILABLE') throw error;
    unavailable = error;
  }

  if (unavailable) {
    return fitJson({
      ok: true,
      backend: 'photoshop',
      available: false,
      running: false,
      attached: false,
      version: null,
      documentCount: 0,
      documents: [],
      activeDocument: null,
      note: '',
      error: clip(String(unavailable.message || ''), 600),
      nextAction: PS_NEXT_WHEN_UNAVAILABLE,
    });
  }

  const docs = (Array.isArray(data.documents) ? data.documents : []).map(slimPsDocBrief);
  const available = data.available !== false;
  const out = {
    ok: true,
    backend: str(data.backend) || 'unknown',
    available,
    running: !!data.running,
    attached: !!data.attached,
    version: data.version === undefined ? null : data.version,
    documentCount: docs.length,
    documents: docs,
    activeDocument: data.activeDocument === undefined ? null : data.activeDocument,
    note: clip(str(data.note), 300),
  };
  if (!available) {
    // 不抛错：把中文原因原样带出来，模型才可能说"请先手动打开 Photoshop"
    out.error = clip(str(data.error) || 'Photoshop 当前不可用（服务端没给具体原因）', 600);
    out.nextAction = PS_NEXT_WHEN_UNAVAILABLE;
  } else if (!docs.length) {
    out.nextAction = 'PS 已连上但没有打开的文档：让用户在 Photoshop 里打开目标 PSD（内置模板见 ah_ps_templates），再跑 ah_ps_inspect。';
  } else {
    out.nextAction = '文档已就绪：先 ah_ps_inspect（用 documents[].index 填 document）拿到图层 id，再做替换/拖动/导出。';
  }
  return fitJson(out);
}

async function toolPsInspect(args) {
  const document = intArg(args.document, 0, 0, 999);
  const limit = intArg(args.layersLimit, 300, 1, 2000);
  // inspect 会顺带为每层导出 PNG（imageUrl 的 v 会因此变化），层多时远超 60s，所以用长超时
  const data = await psCall('/api/ps/inspect' + query({ document }), { timeoutMs: LONG_TIMEOUT_MS });
  const all = Array.isArray(data.layers) ? data.layers : [];
  const layers = all.slice(0, limit).map(slimPsLayer);
  const out = {
    ok: true,
    document: slimPsDocument(data.document),
    total: all.length,
    returned: layers.length,
    truncated: all.length > layers.length,
    layers,
  };
  if (out.truncated) {
    out.truncNote = '已截断，仅返回前 ' + layers.length + ' 层，共 ' + all.length + ' 层（用 layersLimit 放大，上限 2000）';
  }
  const meta = data.meta;
  if (meta && typeof meta === 'object') {
    const m = {};
    if (str(meta.exportedAt)) m.exportedAt = str(meta.exportedAt);
    if (meta.layerImages && typeof meta.layerImages === 'object') {
      const counts = {};
      if (Number.isFinite(meta.layerImages.ok)) counts.ok = meta.layerImages.ok;
      if (Number.isFinite(meta.layerImages.failed)) counts.failed = meta.layerImages.failed;
      if (Object.keys(counts).length) m.layerImages = counts;
    }
    if (str(meta.note)) m.note = clip(str(meta.note), 200);
    if (Object.keys(m).length) out.meta = m;
  }
  return fitJson(out);
}

async function toolPsReplaceLayer(args) {
  // 顺序与 ah_distribute_run 一致：参数形状 → confirm → 才发请求
  const document = intArg(args.document, 0, 0, 999);
  const layer = psLayerArg(args);
  const imagePath = str(args.imagePath);
  if (!imagePath) {
    throw new ToolError('imagePath 必填：替换进去的图片在本机的绝对路径（支持 jpg/png/webp/psd/tiff；文件不存在服务端回 400 PS_IMAGE_MISSING）。'
      + '请先把文件放到本机可读的位置再调用。', 'INVALID_IMAGE_PATH');
  }
  const fit = psFitArg(args.fit);
  const align = str(args.align);
  if (align && !PS_ALIGNS.includes(align)) {
    throw new ToolError('align 只能是 ' + PS_ALIGNS.join(' / ') + '（收到：' + align + '）；不传则服务端按 center 处理。', 'INVALID_ALIGN');
  }
  requireConfirm(args, '替换图层「' + layer + '」的内容会真的改掉 Photoshop 里打开的文档',
    '（当前收到：' + shownConfirm(args) + '）。写操作没有干跑模式，替换后该层内容会按 fit=' + fit + ' 重排；'
    + '执行前先用 ah_ps_inspect 确认目标图层的 id/name。');

  const body = { document, layer, imagePath, fit };
  if (align) body.align = align;
  const data = await psCall('/api/ps/replace-layer', { method: 'POST', json: body, timeoutMs: LONG_TIMEOUT_MS });
  const out = { ok: true, document, target: layer, fit };
  if (align) out.align = align;
  if (data.layer && typeof data.layer === 'object') out.layer = slimPsLayer(data.layer);
  if (str(data.method)) out.method = str(data.method);
  if (str(data.note)) out.note = clip(str(data.note), 300);
  out.nextAction = '内容已换、版式没动：需要微调用 ah_ps_move_layer，满意后 ah_ps_export 落盘；想复核就再跑一次 ah_ps_inspect。';
  return fitJson(out);
}

async function toolPsMoveLayer(args) {
  const document = intArg(args.document, 0, 0, 999);
  const layer = psLayerArg(args);
  const absolute = hasCoord(args, 'x') && hasCoord(args, 'y');
  const relative = hasCoord(args, 'dx') && hasCoord(args, 'dy');
  const coords = psCoordsText(args);
  if (absolute && relative) {
    throw new ToolError('(x,y) 绝对定位与 (dx,dy) 相对位移只能二选一，不能同时给 —— 同时给时该听谁的没有正确答案。'
      + '当前收到：' + coords, 'AMBIGUOUS_MOVE_TARGET');
  }
  if (!absolute && !relative) {
    throw new ToolError('需要 (x,y) 绝对定位或 (dx,dy) 相对位移二选一，且两个轴给齐。当前收到：' + coords
      + '。只给一个轴不算数（多半是写漏了），宁可直接报错也不猜你要移到哪。', 'INVALID_MOVE_TARGET');
  }
  const applied = absolute
    ? { x: Math.round(Number(args.x)), y: Math.round(Number(args.y)) }
    : { dx: Math.round(Number(args.dx)), dy: Math.round(Number(args.dy)) };
  requireConfirm(args, '移动图层「' + layer + '」会真的改掉 Photoshop 里打开的文档几何',
    '（当前收到：' + shownConfirm(args) + '）。写操作没有干跑模式，先 ah_ps_inspect 确认目标图层。');

  const data = await psCall('/api/ps/move-layer', {
    method: 'POST', json: Object.assign({ document, layer }, applied), timeoutMs: LONG_TIMEOUT_MS,
  });
  const out = {
    ok: true,
    document,
    target: layer,
    mode: absolute ? 'absolute' : 'relative',
    applied,
  };
  if (data.layer && typeof data.layer === 'object') out.layer = slimPsLayer(data.layer);
  out.nextAction = '位置已提交：用 ah_ps_inspect 复核 bounds，满意后 ah_ps_export 落盘。';
  return fitJson(out);
}

async function toolPsExport(args) {
  const document = intArg(args.document, 0, 0, 999);
  const format = psFormatArg(args.format);
  let width = null;
  if (args.width !== undefined && args.width !== null && args.width !== '') {
    // 先按原值判范围：intArg 会把 0 夹到下限 1，静默导出 1px 图比报错更难查
    const numeric = Number(args.width);
    if (!Number.isFinite(numeric) || numeric < 1 || numeric > 20000) {
      throw new ToolError('width 必须是 1~20000 的整数像素（收到：' + JSON.stringify(args.width) + '）；不传就按文档原始尺寸导出。',
        'INVALID_WIDTH');
    }
    width = intArg(args.width, 0, 1, 20000);
  }
  requireConfirm(args, '导出会在磁盘上真的生成文件（默认写 data/ps/exports/，并让 Photoshop 跑一次合成）',
    '（当前收到：' + shownConfirm(args) + '）。只读查询（status/inspect/templates）不需要 confirm，导出因为落盘所以要。');

  const body = { document, format };
  if (width) body.width = width;
  const data = await psCall('/api/ps/export', { method: 'POST', json: body, timeoutMs: LONG_TIMEOUT_MS });
  const out = {
    ok: true,
    document,
    format: str(data.format) || format,
    path: str(data.path),
    url: str(data.url),
    // 服务端回的是 size（文件字节数），有些版本用 bytes：两个都认，别把回执写成 null
    bytes: Number.isFinite(data.size) ? data.size : (Number.isFinite(data.bytes) ? data.bytes : null),
    width: Number.isFinite(data.width) ? data.width : null,
    height: Number.isFinite(data.height) ? data.height : null,
  };
  out.nextAction = out.path ? '文件已落盘：' + out.path : '导出完成但服务端没回路径：去 data/ps/exports/ 找最新文件。';
  return fitJson(out);
}

async function toolPsTemplates() {
  const data = await psCall('/api/ps/templates');
  // 契约写的是"返回 [{ name, path, ... }]"，但服务端也可能包一层 { templates: [...] }：两种都认
  const rows = Array.isArray(data)
    ? data
    : (Array.isArray(data.templates) ? data.templates : (Array.isArray(data.items) ? data.items : []));
  const items = rows.map((row) => {
    const t = row || {};
    const out = {};
    if (str(t.name)) out.name = clip(str(t.name), 160);
    if (str(t.path)) out.path = str(t.path);
    if (Number.isFinite(t.width)) out.width = t.width;
    if (Number.isFinite(t.height)) out.height = t.height;
    if (Number.isFinite(t.size)) out.size = t.size;
    if (str(t.mtime)) out.mtime = str(t.mtime);
    return out;
  });
  return packList({
    ok: true,
    hint: '内置模板在 data/ps/templates/：先在 Photoshop 里打开目标 PSD（或用 /api/ps/open），再用 ah_ps_inspect 看图层。',
  }, items, items.length);
}

/* ---------------- 注册表 ---------------- */

const ACCOUNT_ID_ITEM = { type: 'string', description: '账号 id，形如 acc_xxxxxxxxxxxx' };

const PS_LAYER_ITEM = {
  type: 'string',
  description: '图层 id（ah_ps_inspect 返回的 layers[].id，如 "12"，最稳）或唯一匹配的图层名（如 "主图"；重名会报 PS_LAYER_AMBIGUOUS）',
};
const PS_DOCUMENT_ITEM = {
  type: 'number',
  description: '文档序号（ah_ps_status 的 documents[].index），默认 0 = 列表里第一个文档',
};
const PS_CONFIRM_ITEM = {
  type: 'boolean',
  description: '写操作闸门：必须显式传 true 才执行；缺了或为 false 时 MCP 层直接拒绝，不会向服务端发任何请求',
};

const TOOLS = [
  {
    name: 'ah_status',
    description: 'account-hub 服务是否在线 + 版本/数据目录/平台数量/采集引擎与内容形态汇总。任何操作前的第一跳。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolStatus,
  },
  {
    name: 'ah_list_platforms',
    description: '列出支持的平台（抖音/快手/视频号/B站…）及每个平台支持的内容形态、发布模式、采集引擎版本。不要自己编平台 id，先查这里。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '只查某个平台 id（如 douyin / kuaishou / channels）' } },
      additionalProperties: false,
    },
    handler: toolListPlatforms,
  },
  {
    name: 'ah_list_accounts',
    description: '列出账号（已脱敏：不含 cookie/token/指纹）。支持按平台、登录态、分组、关键词过滤。分发前必须先用它拿准确的 accountId。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', description: '平台 id，如 douyin' },
        loginState: { type: 'string', description: '登录态，如 logged_in / logged_out / unknown' },
        group: { type: 'string', description: '分组名，如 默认分组' },
        q: { type: 'string', description: '关键词（匹配 id/昵称/平台/分组/备注）' },
        limit: { type: 'number', description: '最多返回多少条，默认 50，上限 500' },
      },
      additionalProperties: false,
    },
    handler: toolListAccounts,
  },
  {
    name: 'ah_account_detail',
    description: '单个账号详情：基础信息 + 指标 + 最近作品（精简）。',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: ACCOUNT_ID_ITEM,
        contentsLimit: { type: 'number', description: '最近作品条数，默认 20，上限 200' },
      },
      required: ['accountId'],
      additionalProperties: false,
    },
    handler: toolAccountDetail,
  },
  {
    name: 'ah_list_contents',
    description: '查询已采集的作品（跨账号），支持关键词/平台/账号/日期区间过滤。返回精简条目与真实总数。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '标题关键词' },
        platform: { type: 'string', description: '平台 id' },
        accountId: ACCOUNT_ID_ITEM,
        from: { type: 'string', description: '起始日期 YYYY-MM-DD' },
        to: { type: 'string', description: '结束日期 YYYY-MM-DD' },
        limit: { type: 'number', description: '最多返回多少条，默认 30' },
      },
      additionalProperties: false,
    },
    handler: toolListContents,
  },
  {
    name: 'ah_list_jobs',
    description: '最近 20 个分发任务 + 全局汇总计数（成功/失败/待确认）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolListJobs,
  },
  {
    name: 'ah_job_status',
    description: '某个分发任务的进度：任务状态 + 每个账号的 status/message/最后 3 步。waitSeconds>0 会轮询等待（间隔 5s，上限 300s）。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '任务 id，形如 job_xxxxxxxxxxxx' },
        waitSeconds: { type: 'number', description: '最长等待秒数（0=立即返回），上限 300' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    handler: toolJobStatus,
  },
  {
    name: 'ah_account_watch',
    description: '登录态巡检状态：开关、间隔、上次/下次巡检、掉线账号清单、结论不确定的账号。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolAccountWatch,
  },
  {
    name: 'ah_risk_status',
    description: '平台风控冷却状态：冷却时长、当前处于冷却（不能碰）的平台及原因。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolRiskStatus,
  },
  {
    name: 'ah_distribute_preview',
    description: '【干跑·无副作用】按目标账号预演一次分发：逐平台返回是否可以发、字数/封面槽位、素材规格问题（mediaErrors）、平台同步关联（syncPlan，来自账号管理页手工维护的关联表，覆盖的账号本次不直发）。真发前必须先跑这个。素材可传本地文件，或用 mediaId 复用已上传素材（mediaId 只在**没有本地文件**时生效，同时传了文件会被忽略并在返回里注明）。',
    inputSchema: {
      type: 'object',
      properties: {
        accountIds: { type: 'array', items: { type: 'string' }, description: '目标账号 id 列表（必填）' },
        contentType: { type: 'string', enum: CONTENT_TYPES, description: '内容形态，默认 video' },
        title: { type: 'string', description: '标题' },
        desc: { type: 'string', description: '正文/简介（article 时为正文，必填）' },
        topics: { type: 'array', items: { type: 'string' }, description: '话题列表' },
        declaration: { type: 'string', description: '创作声明（不在白名单里会被当未设置）' },
        coverRoute: { type: 'object', description: '分平台指定封面槽 {平台id: portrait|landscape}；只在传了 coverPortraitPath/coverLandscapePath 双槽封面时才生效，只传 coverPath 单封面时此参数不生效' },
        mediaId: { type: 'string', description: '已上传素材的 mediaId（只在**不传任何本地文件**时生效；同时传了 videoPath/coverPath 等会被忽略并在返回里注明）' },
        videoPath: { type: 'string', description: '本地视频绝对路径（contentType=video 时必须）' },
        coverPath: { type: 'string', description: '本地封面绝对路径（单封面槽 cover）' },
        coverPortraitPath: { type: 'string', description: '竖版封面（9:16，字段名 coverPortrait）绝对路径，可选；与 coverLandscapePath 一起传才能让 coverRoute 生效' },
        coverLandscapePath: { type: 'string', description: '横版封面（16:9，字段名 coverLandscape）绝对路径，可选' },
        imagePaths: { type: 'array', items: { type: 'string' }, description: '本地图片绝对路径（imageText 用）' },
      },
      required: ['accountIds'],
      additionalProperties: false,
    },
    handler: toolDistributePreview,
  },
  {
    name: 'ah_distribute_run',
    description: '【真发·有副作用】创建分发任务并异步执行：会打开账号浏览器、上传素材、填表单；fill 停在发布按钮前，submit 会真的点发布。'
      + '素材必须用本地文件上传：contentType=video 必须传 videoPath（服务端没有视频文件会直接 400），imageText 必须传 imagePaths，article 不需要媒体文件；'
      + '服务端 /api/distribute/run 不解析 mediaId，所以这里没有 mediaId 参数（mediaId 只被 ah_distribute_preview 的纯 JSON 请求支持）。'
      + '必须 confirm=true（submit 需 confirm="PUBLISH"）。建完用 ah_job_status 轮询。',
    inputSchema: {
      type: 'object',
      properties: {
        accountIds: { type: 'array', items: { type: 'string' }, description: '目标账号 id 列表（必填，会校验是否存在）' },
        contentType: { type: 'string', enum: CONTENT_TYPES, description: '内容形态，默认 video' },
        title: { type: 'string', description: '标题' },
        desc: { type: 'string', description: '正文/简介' },
        topics: { type: 'array', items: { type: 'string' }, description: '话题列表' },
        declaration: { type: 'string', description: '创作声明' },
        mode: { type: 'string', enum: MODES, description: 'preview / fill（默认，停在发布按钮前）/ submit（真点发布）' },
        coverRoute: { type: 'object', description: '分平台指定封面槽 {平台id: portrait|landscape}；只在传了 coverPortraitPath/coverLandscapePath 双槽封面时才生效，只传 coverPath 单封面时此参数不生效' },
        videoPath: { type: 'string', description: '本地视频绝对路径（contentType=video 时必须，缺了服务端会 400）' },
        coverPath: { type: 'string', description: '本地封面绝对路径（单封面槽 cover）' },
        coverPortraitPath: { type: 'string', description: '竖版封面（9:16，字段名 coverPortrait）绝对路径，可选；与 coverLandscapePath 一起传才能让 coverRoute 生效' },
        coverLandscapePath: { type: 'string', description: '横版封面（16:9，字段名 coverLandscape）绝对路径，可选' },
        imagePaths: { type: 'array', items: { type: 'string' }, description: '本地图片绝对路径（imageText 用，最多 20 张）' },
        scheduledAt: { type: 'string', description: '定时发布时间，如 2026-11-08 09:00（无时区按北京时间）' },
        confirm: { description: 'true=确认执行；mode=submit 时必须为字符串 "PUBLISH"',
          anyOf: [{ type: 'boolean' }, { type: 'string' }] },
      },
      required: ['accountIds', 'confirm'],
      additionalProperties: false,
    },
    handler: toolDistributeRun,
  },
  {
    name: 'ah_xccqc_list',
    description: '星车场（xccqc）后台列表：直播 / 视频 / 资讯。只读，不走浏览器。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: XCCQC_KINDS, description: 'live / video / news' },
        page: { type: 'number', description: '页码，默认 1' },
        limit: { type: 'number', description: '每页条数，默认 20' },
        title: { type: 'string', description: '标题关键词' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    handler: toolXccqcList,
  },
  {
    name: 'ah_ps_status',
    description: 'Photoshop 桥接状态：后端（photoshop/mock）、是否可用（available）、是否 attach 到用户已打开的 PS、版本、已打开的文档列表与活动文档。'
      + '做图层操作前先调它。available:false 时返回文本里带中文原因（本机 PS 因 Adobe 正版校验起不来就是这样），本工具不报错。' + PS_DESC_HINT,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolPsStatus,
  },
  {
    name: 'ah_ps_inspect',
    description: '读取已打开文档的尺寸 + 图层树（扁平列表，按上→下顺序；字段 id/name/type/bounds/visible/opacity/blendMode/depth/parentId/editable/hasImage）。'
      + 'bounds 是文档坐标 [left,top,right,bottom]（像素）。默认裁掉 imageUrl（那是给编辑器 <img> 用的，MCP 里用不上又费 token），但保留 id/name/bounds。'
      + '替换/拖动前先用它拿到准确的图层 id：group 不可拖动/替换，只读层（editable:false）要先在 PS 里栅格化。' + PS_DESC_HINT,
    inputSchema: {
      type: 'object',
      properties: {
        document: PS_DOCUMENT_ITEM,
        layersLimit: { type: 'number', description: '最多返回多少层，默认 300，上限 2000；超过时返回 truncated:true 并带 truncNote' },
      },
      additionalProperties: false,
    },
    handler: toolPsInspect,
  },
  {
    name: 'ah_ps_replace_layer',
    description: '【写操作·需 confirm:true】把某图层的图片内容换成 imagePath 指向的新图：普通像素层会先转智能对象再替换，'
      + '替换后按 fit 把新内容规整回操作前的图层可视框（换图不改版式）。layer 传图层 id（首选）或唯一图层名。'
      + '文件不存在 / 扩展名不支持 / 图层找不到，分别以 [PS_IMAGE_MISSING] / [PS_IMAGE_UNSUPPORTED] / [PS_LAYER_NOT_FOUND] 返回。' + PS_DESC_HINT,
    inputSchema: {
      type: 'object',
      properties: {
        layer: PS_LAYER_ITEM,
        imagePath: { type: 'string', description: '新图的本机绝对路径（服务端可读；支持 jpg/png/webp/psd/tiff）' },
        fit: {
          type: 'string',
          enum: PS_FITS,
          description: '新图怎么放进原可视框：cover（默认，填满并裁掉溢出）/ contain（完整放进去）/ stretch（拉伸）/ none（原始大小居中）',
        },
        align: {
          type: 'string',
          enum: PS_ALIGNS,
          description: 'fit 之后的对齐方式，默认 center（服务端契约里的可选参数）',
        },
        document: PS_DOCUMENT_ITEM,
        confirm: PS_CONFIRM_ITEM,
      },
      required: ['layer', 'imagePath', 'confirm'],
      additionalProperties: false,
    },
    handler: toolPsReplaceLayer,
  },
  {
    name: 'ah_ps_move_layer',
    description: '【写操作·需 confirm:true】在文档坐标系里移动图层：绝对定位给 (x,y)（图层可视框左上角，像素），相对位移给 (dx,dy)；'
      + '两组只能二选一，且两个轴都要给齐，否则本机直接报参数错误、不向服务端发请求。' + PS_DESC_HINT,
    inputSchema: {
      type: 'object',
      properties: {
        layer: PS_LAYER_ITEM,
        x: { type: 'number', description: '绝对定位：目标图层可视框左上角的 X（像素），必须与 y 一起给' },
        y: { type: 'number', description: '绝对定位：目标图层可视框左上角的 Y（像素），必须与 x 一起给' },
        dx: { type: 'number', description: '相对位移：水平像素（负=左移），必须与 dy 一起给，且不能与 x/y 同时出现' },
        dy: { type: 'number', description: '相对位移：垂直像素（负=上移），必须与 dx 一起给' },
        document: PS_DOCUMENT_ITEM,
        confirm: PS_CONFIRM_ITEM,
      },
      required: ['layer', 'confirm'],
      additionalProperties: false,
    },
    handler: toolPsMoveLayer,
  },
  {
    name: 'ah_ps_export',
    description: '【写操作·需 confirm:true】把文档合成导出成 png/jpeg 并落盘，返回完整路径（默认 data/ps/exports/，返回的 url 可在浏览器直接打开）。'
      + 'width 可选，不给就按文档原始尺寸；高度按文档比例自动算。' + PS_DESC_HINT,
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: PS_FORMATS, description: 'png（默认）/ jpeg' },
        width: { type: 'number', description: '导出宽度像素（可选，1~20000；高度按文档比例自动算）' },
        document: PS_DOCUMENT_ITEM,
        confirm: PS_CONFIRM_ITEM,
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    handler: toolPsExport,
  },
  {
    name: 'ah_ps_templates',
    description: '列出内置 PSD 模板（data/ps/templates/*.psd）：name/path/宽高/大小/修改时间。只读，不需要 confirm。'
      + '模板要先在 Photoshop 里打开（或用 POST /api/ps/open）才能 inspect / 替换。' + PS_DESC_HINT,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolPsTemplates,
  },
];

module.exports = { TOOLS, ToolError, MAX_TEXT };
