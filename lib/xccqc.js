'use strict';
/**
 * 星车场后台（admin.xccqc.net）接口客户端
 *
 * 为什么不让 Playwright 去点这个后台：
 *   视频页是 el-upload + 阿里云 VOD SDK 分片直传（1MB/并发5，上限 2GB）+ vue-cropper 裁封面
 *   + wangEditor 富文本，UI 自动化成本极高且必须全程保持窗口；而纯 HTTP 发一条视频只要 5 个请求。
 *   登录页只有邮箱+密码、无验证码/无签名/无 CSRF，HTTP 可 100% 复现（2026-11-06 实测）。
 *
 * 认证（实测）：
 *   POST /login {email,password} → {code:10000, data:{token}}，token 是 JWT。
 *   之后每个请求带 `authorization: Bearer <token>`；前端把 token 存 cookie `Admin-Token`（只是本地存储）。
 *   没有 refresh_token，前端也不解析 exp，靠业务码 10001/10006/10007/10008 触发重登。
 *
 * 业务码（HTTP 恒 200，只看 body.code）：
 *   10000 成功 / 10099 冲突（如推荐位已被占用，可带 is_skip_verify=1 重试）/ 10100 软失败（页面自己弹提示）
 *   10004 普通业务错误 / 10001·10006·10007·10008 掉登录（本模块会自动重登一次）
 *
 * CLI（排查用）：
 *   node lib/xccqc.js --set-cred a@b.com 密码     # 只存凭据
 *   node lib/xccqc.js --check                    # 打印身份 + 三个模块列表首条
 *   node lib/xccqc.js --live                     # 直播列表
 *   node lib/xccqc.js --video                    # 视频列表
 *   node lib/xccqc.js --news                     # 资讯列表
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = 'https://star-admin-api.xccqc.net';
const CRED_FILE = path.join(__dirname, '..', 'data', 'xccqc.json');

/** 视为成功的业务码（10099/10100 由调用方按需二次处理，不算失败） */
const OK_CODES = new Set([10000, 10099, 10100]);
/** 掉登录的业务码：命中后强制重登一次再重试 */
const RELOGIN_CODES = new Set([10001, 10006, 10007, 10008]);

class XccqcError extends Error {
  constructor(code, message, payload) {
    super(message);
    this.name = 'XccqcError';
    this.code = code;
    this.payload = payload;
  }
}

/* ---------------- 凭据 ---------------- */

/** 读 data/xccqc.json（存 email / password / token）。文件不存在返回空对象。 */
function readCred() {
  try {
    return JSON.parse(fs.readFileSync(CRED_FILE, 'utf8'));
  } catch (_) {
    return {};
  }
}

/**
 * 收紧凭据文件权限。这里存的是**明文密码**，权限错等于把后台账号交出去。
 * 注意：Windows 上 fs.chmod 只切只读位，POSIX mode 是 no-op —— 之前只调 chmodSync，
 * 实际权限一直是 Authenticated Users 可读。Windows 必须走 ACL。
 */
function restrictCredential(file) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch (_) {}
    return;
  }
  try {
    const user = process.env.USERNAME;
    if (!user) return;
    const { spawnSync } = require('child_process');
    // /inheritance:r 去掉从父目录继承来的 Authenticated Users / Users 权限，
    // 只保留当前用户、SYSTEM、Administrators。
    spawnSync('icacls', [
      file, '/inheritance:r',
      '/grant:r', user + ':F',
      '/grant:r', 'SYSTEM:F',
      '/grant:r', 'Administrators:F',
    ], { stdio: 'ignore', timeout: 10000 });
  } catch (_) {}
}

/** 合并写入凭据（含明文密码，别让它跟着项目被拷走）。 */
function writeCred(patch) {
  const next = Object.assign(readCred(), patch);
  fs.mkdirSync(path.dirname(CRED_FILE), { recursive: true });
  fs.writeFileSync(CRED_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  restrictCredential(CRED_FILE);
  return next;
}

/** 对已存在的凭据文件补一次权限收紧（启动时调用，修复历史遗留的宽权限） */
function hardenCredentialFile() {
  try {
    if (fs.existsSync(CRED_FILE)) restrictCredential(CRED_FILE);
  } catch (_) {}
}

function hasCredential() {
  const c = readCred();
  return Boolean(c.email && c.password);
}

/** 解 JWT payload 取 exp（秒）。拿不到就当没过期，交给服务端判定。 */
function tokenExpiry(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return 0;
    const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return Number(json.exp) || 0;
  } catch (_) {
    return 0;
  }
}

function tokenAlive(token, skewSec = 60) {
  if (!token) return false;
  const exp = tokenExpiry(token);
  if (!exp) return true; // 无法解析就别自作聪明，交给服务端 10001
  return Date.now() / 1000 + skewSec < exp;
}

/* ---------------- 底层请求 ---------------- */

async function rawRequest(pathname, opts = {}) {
  const url = new URL(BASE + pathname);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      // 注意：直播列表的 state="0"（全部）必须发出去，只过滤 null/undefined/空串
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, v);
    }
  }
  const headers = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.authorization = 'Bearer ' + opts.token;

  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeout || 60000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    // 后端 APP_DEBUG 开着，未登录/异常时会吐 ThinkPHP 的 HTML 错误页，必须按非 JSON 报错
    throw new XccqcError('NOT_JSON', `星车场接口返回非 JSON（HTTP ${res.status}）：${text.replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  return json;
}

/** 带 token 的业务请求；token 失效自动重登一次。返回原始 {code,message,data}。 */
async function request(pathname, opts = {}) {
  const token = opts.token || (await ensureToken());
  let json = await rawRequest(pathname, Object.assign({}, opts, { token }));
  if (RELOGIN_CODES.has(json.code)) {
    const fresh = await ensureToken({ force: true });
    json = await rawRequest(pathname, Object.assign({}, opts, { token: fresh }));
  }
  return json;
}

/** 业务请求 + 成功判定。失败抛 XccqcError（带 code 与原始 payload）。 */
async function call(pathname, opts = {}) {
  const json = await request(pathname, opts);
  if (!OK_CODES.has(json.code)) {
    throw Object.assign(new XccqcError(json.code, json.message || `接口失败(${json.code})`, json), { path: pathname });
  }
  return json;
}

/* ---------------- 登录 ---------------- */

/** 邮箱密码换 token（不写文件） */
async function loginWith(email, password) {
  const json = await rawRequest('/login', {
    method: 'POST',
    body: { email: String(email || '').trim(), password: String(password || '') },
    timeout: 30000,
  });
  if (json.code !== 10000) throw new XccqcError(json.code, json.message || '登录失败', json);
  const token = json.data && json.data.token;
  if (!token) throw new XccqcError('NO_TOKEN', '登录返回里没有 data.token', json);
  return token;
}

/** 保存凭据（会清掉旧 token 缓存） */
function setCredential(email, password) {
  return writeCred({ email: String(email || '').trim(), password: String(password || ''), token: null, tokenAt: null });
}

/**
 * 拿可用 token：优先缓存 → 过期/强制则用邮箱密码重登。
 * 账号档案里没配凭据时抛 NO_CREDENTIAL，别静默返回空 token。
 */
async function ensureToken(opts = {}) {
  const cred = readCred();
  if (!opts.force && tokenAlive(cred.token)) return cred.token;
  if (!cred.email || !cred.password) {
    throw new XccqcError('NO_CREDENTIAL', '未配置星车场账号：先在 data/xccqc.json 写入 email/password，或调 setCredential()');
  }
  const token = await loginWith(cred.email, cred.password);
  writeCred({ token, tokenAt: new Date().toISOString() });
  return token;
}

/** 当前登录身份（GET user/info → data.{id,username,email,avatar,roles,permissions}） */
async function whoami() {
  const json = await call('/user/info');
  return json.data;
}

/* ---------------- 阿里云 STS（封面/图片上传用） ---------------- */

/**
 * POST /response/ststoken → { endpoint, bucket_name, dir_name, cname, credentials:{access_key_id,access_key_secret,security_token} }
 * 图片走 ali-oss put，视频走 VOD SDK（见 videoCreateAuth）。
 */
async function stsToken() {
  const json = await call('/response/ststoken', { method: 'POST' });
  return json.data;
}

/* ---------------- 直播（/v1/live/*） ---------------- */

/**
 * 直播列表。state：'0' 全部（默认）/ '1' 直播中 / '2' 预告 / '3' 回放 / '4' 断流 / '6' 已结束
 * 响应分页有两种形态，用 pickList() 兜底。
 */
async function liveList(query = {}) {
  const json = await call('/v1/live/list', { query: Object.assign({ state: '0', page: 1 }, query) });
  return { ...pickList(json.data), raw: json };
}

async function liveDetail(hid) {
  const json = await call('/v1/live/details', { query: { hid } });
  return json.data;
}

/**
 * 新建直播。
 * 必填（前端顺序）：title（≤25字）/ user_hid（主播）/ cover / start_time / end_time / view_num_sys
 * 时间格式 "YYYY-MM-DD HH:mm"；cate 1 推流 2 拉流（cate=2 才带 push_url）；
 * screen_type 1 横屏 2 竖屏；is_need_record 1 生成回放 2 不生成；
 * recom_num 0 不选 / 1~10（冲突返回 10099，带 is_skip_verify:1 重试即覆盖）。
 */
async function liveAdd(payload) {
  return (await call('/v1/live/add', { method: 'POST', body: payload })).data;
}

/** 编辑直播：/v1/live/add 的全字段 + hid（后端是 POST，不是 PUT） */
async function liveUpdate(payload) {
  if (!payload || !payload.hid) throw new XccqcError('BAD_ARGS', 'liveUpdate 缺 hid');
  return (await call('/v1/live/update', { method: 'POST', body: payload })).data;
}

/** 转直播中：只传 hid，后端直接置为直播中（不需要目标 state） */
async function liveStart(hid) {
  return (await call('/v1/live/update_state', { method: 'POST', body: { hid } })).data;
}

/** 下播 */
async function liveOffline(hid) {
  return (await call('/v1/live/offline', { method: 'POST', body: { hid } })).data;
}

/** 删除（前端只对「回放」开放，其它状态后端是否允许未验证） */
async function liveDelete(hid) {
  return (await call('/v1/live/del', { method: 'POST', body: { hid } })).data;
}

/** 改回放地址：record_url_id 来自 details 的 record_flv_url / record_mp4_url / record_hls_url */
async function liveUpdateRecordUrl(recordUrlId, url) {
  if (!url) throw new XccqcError('BAD_ARGS', '回放地址不能为空');
  return (await call('/v1/live/update_record_url', { method: 'POST', body: { record_url_id: recordUrlId, url } })).data;
}

/** 互动列表（只读） */
async function liveInteract(hid, query = {}) {
  const json = await call('/v1/live/interact', { query: Object.assign({ hid, page: 1 }, query) });
  return { ...pickList(json.data), raw: json };
}

/** 互动统计：{ user_count 看过人数, count_num 互动条数 } */
async function liveInteractCount(hid) {
  const json = await call('/v1/live/interactCount', { query: { hid } });
  return json.data;
}

/** 当前管理员的 front_hid（新增直播时的默认主播） */
async function personalHid() {
  const json = await call('/v1/personal');
  return (json.data && json.data.front_hid) || '';
}

/* ---------------- 视频（/v1/video/*） ---------------- */

/** 视频列表。status：'' 全部 / 3 已发布 / 5 定时发布 / 6 草稿 */
async function videoList(query = {}) {
  const json = await call('/v1/video/list', { query: Object.assign({ page: 1, page_size: 20 }, query) });
  return { ...pickList(json.data), raw: json };
}

/**
 * 申请 VOD 上传凭证（第一步）。
 * app_id/app_secret/sts_token 来自 stsToken().credentials.{access_key_id,access_key_secret,security_token}
 * → 返回 { UploadAuth, UploadAddress, VideoId }，喂给阿里云 VOD SDK 的 setUploadAuthAndAddress()。
 * 续传/凭证过期时改调 videoRefreshAuth（带 ali_vid）。
 */
async function videoCreateAuth({ app_id, app_secret, sts_token, title, filename }) {
  const json = await call('/v1/video/create/auth', {
    method: 'POST',
    body: { app_id, app_secret, sts_token, title, filename },
  });
  return json.data;
}

async function videoRefreshAuth({ app_id, app_secret, sts_token, ali_vid }) {
  const json = await call('/v1/video/refresh/auth', {
    method: 'POST',
    body: { app_id, app_secret, sts_token, ali_vid },
  });
  return json.data;
}

/** 上传完成后建视频记录 → data.hid（后续 replace 的 hid） */
async function videoCreate({ title, video_width, video_height, ali_vid }) {
  const json = await call('/v1/video/create', {
    method: 'POST',
    body: { title, video_width, video_height, ali_vid },
  });
  return (json.data || {}).hid;
}

/**
 * 补元数据 + 上线（第二步，必须做完这一步内容才可见）。
 * status：3 发布 / 5 定时发布（必须带 show_time，且 recom_num 必须为 0）/ 6 草稿
 * cover 用 OSS 上传后的完整 URL；cover_width/height 传数字。
 */
async function videoReplace(payload) {
  if (!payload || !payload.hid) throw new XccqcError('BAD_ARGS', 'videoReplace 缺 hid');
  return (await call('/v1/video/replace', { method: 'POST', body: payload })).data;
}

async function videoInfo(contentHid) {
  const json = await call('/v1/video/getInfo', { query: { content_hid: contentHid } });
  return json.data;
}

/** 删除视频（body 传 hid，不是 query） */
async function videoDelete(hid) {
  return (await call('/v1/video', { method: 'DELETE', body: { hid } })).data;
}

async function videoComments(hid, query = {}) {
  const json = await call('/v1/video/comment', { query: Object.assign({ hid, page: 1, limit: 20 }, query) });
  return { ...pickList(json.data), raw: json };
}

/** 改播放量（覆盖式赋值，不是累加；总量 = read_num + read_num_sys） */
async function videoReadnum(hid, readNum) {
  return (await call('/v1/video/readnum', { method: 'POST', body: { hid, read_num: readNum } })).data;
}

/* ---------------- 资讯 / 图文（/v1/news/*） ---------------- */

/** 资讯列表。status：'' 全部 / 1 已发布 / 2 隐藏 / 3 定时 / 4 草稿 */
async function newsList(query = {}) {
  const json = await call('/v1/news/list', { query: Object.assign({ page: 1 }, query) });
  return { ...pickList(json.data), raw: json };
}

async function newsInfo(contentHid) {
  const json = await call('/v1/news/info', { query: { content_hid: contentHid } });
  return json.data;
}

/**
 * 新建/更新图文（唯一入口，没有 POST /v1/news）。
 * 必填：title(≥6字) / cate_hid / content_html / covers[≥1] / user_hid
 * content_html 是 wangEditor 输出的 HTML；content[] 是结构化段数组
 *   [{cate:1 文本段落(内层 html), 2 图片 src, 3 视频 src, 4 列表或表格 outerHTML}]
 * recom_column：0 不选 / 1 推荐 / 2 原创 / 3 导购（定时发布时必须为 0）
 * show_time："YYYY-MM-DD HH:mm"，非定时传空串
 * 编辑时传 content_hid（原资讯 hid），新建不传。
 */
async function newsSave(payload) {
  if (!payload || !payload.title) throw new XccqcError('BAD_ARGS', 'newsSave 缺 title');
  return (await call('/v1/news/replace', { method: 'POST', body: payload })).data;
}

/** 上下架：status 1 发布 / 2 隐藏 */
async function newsStatus(hid, status) {
  return (await call('/v1/news/status', { method: 'POST', body: { hid, status } })).data;
}

async function newsDelete(hid) {
  return (await call('/v1/news', { method: 'DELETE', body: { hid } })).data;
}

async function newsComments(hid, query = {}) {
  const json = await call('/v1/comment/news', { query: Object.assign({ hid, page: 1, limit: 20 }, query) });
  return { ...pickList(json.data), raw: json };
}

/* ---------------- 发布前置数据 ---------------- */

/** 资讯分类 → [{hid,name}] */
async function newsCategories() {
  const json = await call('/v1/cate/news');
  return json.data || [];
}

/** 可选的「发布身份」（APP 用户）→ [{hid,nickname}]；为空时后台禁止新增内容 */
async function appUserList() {
  const json = await call('/app_user_list');
  return json.data || [];
}

/* ---------------- 上传：图片走 ali-oss，视频走阿里云 VOD ---------------- */

/** 后台图片 OSS 客户端（自定义域名 file.xccqc.net，cname 模式） */
function imageOssClient(sts) {
  const OSS = require('ali-oss');
  const c = sts.credentials;
  return new OSS({
    region: 'oss-cn-beijing',
    endpoint: sts.cname || `https://${sts.bucket_name}.oss-cn-beijing.aliyuncs.com`,
    cname: true,
    accessKeyId: c.access_key_id,
    accessKeySecret: c.access_key_secret,
    stsToken: c.security_token,
    bucket: sts.bucket_name,
    secure: true,
    timeout: 120000,
  });
}

/**
 * 上传一张图片（封面），返回可直接入库的 URL。
 * object 名沿用后台规则：{dir_name}/admin_{时间戳}-{随机}_{宽}_{高}{后缀}
 */
async function uploadImage(filePath, opts = {}) {
  if (!fs.existsSync(filePath)) throw new XccqcError('BAD_ARGS', '图片不存在：' + filePath);
  const sts = await stsToken();
  const ext = (path.extname(filePath) || '.jpg').toLowerCase();
  const w = Number(opts.width) || 0;
  const h = Number(opts.height) || 0;
  const dir = String(sts.dir_name || 'ugc').replace(/\/+$/, '');
  const key = `${dir}/admin_${Date.now()}-${crypto.randomBytes(3).toString('hex')}_${w}_${h}${ext}`;
  const res = await imageOssClient(sts).put(key, filePath);
  if (!res || !res.url) throw new XccqcError('UPLOAD_FAILED', '封面上传失败');
  return res.url;
}

/**
 * 上传视频到阿里云 VOD，返回建记录所需的 ali_vid 与播放/截图地址。
 *
 * ⚠️ 关键实测结论（2026-11-06）：**必须用单文件 PUT**，不能用 multipartUpload。
 * 用 ali-oss 的 multipartUpload 分片上传，字节确实传上去了（HTTP 200），但 VOD 不认这次上传，
 * 随后 /v1/video/create + /v1/video/replace 全都「返回 10000 但记录不入库」，排查了两小时才定位。
 * 页面 SDK 上传走的是单次 POST，换成 put 之后立刻入库。
 * OSS put 单文件上限 5GB，超过这个体积只能退回页面 SDK 上传。
 */
async function uploadVideo(filePath, opts = {}) {
  if (!fs.existsSync(filePath)) throw new XccqcError('BAD_ARGS', '视频不存在：' + filePath);
  const size = fs.statSync(filePath).size;
  if (size > 5 * 1024 * 1024 * 1024) {
    throw new XccqcError('TOO_LARGE', '视频超过 5GB，OSS 单次 PUT 无法上传（后台前端也只允许 2GB）');
  }
  const sts = await stsToken();
  const c = sts.credentials;
  const auth = await videoCreateAuth({
    app_id: c.access_key_id,
    app_secret: c.access_key_secret,
    sts_token: c.security_token,
    title: String(opts.title || '').slice(0, 30),
    filename: opts.filename || path.basename(filePath),
  });
  const ua = JSON.parse(Buffer.from(auth.UploadAuth, 'base64').toString('utf8'));
  const uad = JSON.parse(Buffer.from(auth.UploadAddress, 'base64').toString('utf8'));

  const OSS = require('ali-oss');
  const client = new OSS({
    region: ua.Region || 'cn-shanghai',
    endpoint: uad.Endpoint,
    accessKeyId: ua.AccessKeyId,
    accessKeySecret: ua.AccessKeySecret,
    stsToken: ua.SecurityToken,
    bucket: uad.Bucket,
    secure: true,
    // 0 = 永不超时。网络半断时 PUT 会永久挂起，拖着 item -> job 一直是 running，
    // 而自动核验/自动分享都以「没有 running 的 job」为前置，一条卡死全站停摆。
    timeout: 30 * 60 * 1000,
  });
  const started = Date.now();
  // ali-oss 的 put 没有 abort 接口，只能在外层硬超时收口：
  // 到点后上层不再等它，item 能落 failed，不会永久占着 running。
  const PUT_DEADLINE_MS = 30 * 60 * 1000;
  let deadline;
  try {
    await Promise.race([
      client.put(uad.FileName, filePath, { mime: opts.mime || 'video/mp4' }),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(Object.assign(
          new Error('视频上传超时：30 分钟内未完成，已中止等待'),
          { code: 'UPLOAD_TIMEOUT' })), PUT_DEADLINE_MS);
        if (typeof deadline.unref === 'function') deadline.unref();
      }),
    ]);
  } finally {
    if (deadline) clearTimeout(deadline);
  }

  const host = String(uad.Endpoint).replace(/^https?:\/\//, '');
  const objectUrl = `https://${uad.Bucket}.${host}/${uad.FileName}`;
  return {
    videoId: auth.VideoId,
    bucket: uad.Bucket,
    endpoint: uad.Endpoint,
    objectName: uad.FileName,
    objectUrl,
    // VOD 首帧截图地址；后台在「视频格式不支持截图」时会拒，所以它只能当兜底
    snapshot: `${objectUrl}?x-oss-process=video/snapshot,t_1000,m_fast`,
    uploadedAt: Date.now(),
    elapsedMs: Date.now() - started,
    sizeBytes: size,
  };
}

/** 用 ffprobe 读宽高（拿不到就返回 0，调用方用兜底值） */
function probeVideo(filePath) {
  try {
    const { execFileSync } = require('child_process');
    const ffprobe = require('ffprobe-static').path;
    const out = execFileSync(
      ffprobe,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,duration', '-of', 'json', filePath],
      { encoding: 'utf8', timeout: 20000 }
    );
    const s = (JSON.parse(out).streams || [])[0] || {};
    return { width: Number(s.width) || 0, height: Number(s.height) || 0, duration: Number(s.duration) || 0 };
  } catch (_) {
    return { width: 0, height: 0, duration: 0 };
  }
}

/**
 * 发一条视频（完整四步，全部 HTTP，不需要浏览器）：
 *   1. uploadVideo → VOD 拿到 ali_vid
 *   2. /v1/video/create 建记录 → hid
 *   3. 封面上传 OSS（没给封面就用 VOD 首帧截图兜底，可能被后台拒）
 *   4. /v1/video/replace 补标题/简介/封面/状态
 *
 * @param {object} opts
 *   videoPath   本地视频路径（必填）
 *   title       6~30 汉字（必填）
 *   summary     简介 ≤100 字
 *   coverPath   封面本地路径（强烈建议给，VOD 截图经常拉不出来）
 *   status      3 发布 / 5 定时发布 / 6 草稿（默认 3）
 *   showTime    定时发布时间 'YYYY-MM-DD HH:mm'（status=5 时必填，且 recom_num 必须 0）
 *   recomNum    推荐位 0~10
 *   userHid     发布身份，缺省取 app_user_list[0]
 *   screenType  1 横屏 / 2 竖屏，缺省按视频宽高判断
 *   onStep      (name, detail) 进度回调
 * @returns {{hid:string, videoUrl:string, cover:string, status:number}}
 */
async function publishVideo(opts = {}) {
  const onStep = typeof opts.onStep === 'function' ? opts.onStep : () => {};
  const videoPath = opts.videoPath;
  if (!videoPath || !fs.existsSync(videoPath)) throw new XccqcError('BAD_ARGS', '视频文件不存在：' + videoPath);

  const title = String(opts.title || '').trim();
  if (title.length < 6 || title.length > 30) throw new XccqcError('BAD_ARGS', `标题必须 6~30 个汉字，当前 ${title.length} 个`);
  const summary = String(opts.summary || '').trim();
  if (summary.length > 100) throw new XccqcError('BAD_ARGS', `简介最多 100 字，当前 ${summary.length} 字`);

  const status = Number(opts.status) || 3;
  if (![3, 5, 6].includes(status)) throw new XccqcError('BAD_ARGS', 'status 只能是 3 发布 / 5 定时 / 6 草稿');
  if (status === 5 && !opts.showTime) throw new XccqcError('BAD_ARGS', '定时发布必须给 showTime');

  const meta = probeVideo(videoPath);
  const screenType = Number(opts.screenType) || (meta.width && meta.height ? (meta.width >= meta.height ? 1 : 2) : 1);

  onStep('上传视频到 VOD', `${path.basename(videoPath)} ${(fs.statSync(videoPath).size / 1048576).toFixed(1)}MB`);
  const v = await uploadVideo(videoPath, { title });
  onStep('视频上传完成', `ali_vid=${v.videoId}${v.elapsedMs ? ' · ' + (v.elapsedMs / 1000).toFixed(1) + 's' : ''}`);

  const hid = await videoCreate({
    title,
    video_width: meta.width || (screenType === 2 ? 1080 : 1920),
    video_height: meta.height || (screenType === 2 ? 1920 : 1080),
    ali_vid: v.videoId,
  });
  if (!hid) throw new XccqcError('CREATE_FAILED', '视频记录创建失败（没拿到 hid）');
  onStep('创建视频记录', 'hid=' + hid);

  let cover = '';
  if (opts.coverPath && fs.existsSync(opts.coverPath)) {
    const cmeta = opts.coverWidth && opts.coverHeight ? { width: opts.coverWidth, height: opts.coverHeight } : { width: meta.width, height: meta.height };
    cover = await uploadImage(opts.coverPath, cmeta);
    onStep('上传封面', cover);
  } else {
    cover = v.snapshot;
    onStep('上传封面', '未提供封面，退回 VOD 首帧截图（部分视频格式会被后台拒绝）');
  }

  let userHid = String(opts.userHid || '').trim();
  if (!userHid) {
    const users = await appUserList();
    userHid = (users[0] && users[0].hid) || '';
  }
  if (!userHid) throw new XccqcError('NO_USER', '没有可用的发布身份（app_user_list 为空）');

  const body = {
    hid,
    title,
    style_ids: '',
    screen_type: screenType,
    cover,
    cover_width: Number(opts.coverWidth) || meta.width || 1920,
    cover_height: Number(opts.coverHeight) || meta.height || 1080,
    summary,
    recom_num: Number(opts.recomNum) || 0,
    status,
    user_hid: userHid,
    show_time: status === 5 ? String(opts.showTime) : '',
  };
  const r = await request('/v1/video/replace', { method: 'POST', body });
  if (r.code === 10100) throw new XccqcError(10100, r.message || '视频发布被拒绝', r);
  if (r.code !== 10000) throw new XccqcError(r.code, r.message || '视频发布失败', r);
  onStep('提交视频信息', status === 5 ? '定时发布 ' + body.show_time : status === 6 ? '已存草稿' : '已发布');

  return { hid, videoUrl: v.objectUrl, cover, status, screenType, videoId: v.videoId };
}

/* ---------------- 工具 ---------------- */

/**
 * 列表分页兜底：源码里存在两套形态
 *   A. data = { data|list: [...], total, per_page, current_page }
 *   B. 分页字段在响应根：{ data: [...], count, limit, current }
 * 统一成 { list, total, page, pageSize }。
 */
function pickList(data) {
  if (Array.isArray(data)) return { list: data, total: data.length, page: 1, pageSize: data.length };
  if (!data || typeof data !== 'object') return { list: [], total: 0, page: 1, pageSize: 0 };
  const list = Array.isArray(data.data) ? data.data : Array.isArray(data.list) ? data.list : [];
  return {
    list,
    total: Number(data.total ?? data.count ?? list.length) || 0,
    page: Number(data.current_page ?? data.current ?? data.page ?? 1) || 1,
    pageSize: Number(data.per_page ?? data.limit ?? data.page_size ?? list.length) || 0,
  };
}

module.exports = {
  BASE,
  XccqcError,
  // 认证
  setCredential,
  hasCredential,
  readCred,
  hardenCredentialFile,
  loginWith,
  ensureToken,
  whoami,
  tokenAlive,
  // OSS / VOD
  stsToken,
  // 直播
  liveList,
  liveDetail,
  liveAdd,
  liveUpdate,
  liveStart,
  liveOffline,
  liveDelete,
  liveUpdateRecordUrl,
  liveInteract,
  liveInteractCount,
  personalHid,
  // 视频
  videoList,
  videoCreateAuth,
  videoRefreshAuth,
  videoCreate,
  videoReplace,
  videoInfo,
  videoDelete,
  videoComments,
  videoReadnum,
  // 资讯
  newsList,
  newsInfo,
  newsSave,
  newsStatus,
  newsDelete,
  newsComments,
  newsCategories,
  appUserList,
  // 上传与发布（视频走 VOD，图片走 OSS）
  uploadImage,
  uploadVideo,
  probeVideo,
  publishVideo,
  // 工具
  request,
  call,
  pickList,
};

/* ---------------- CLI ---------------- */

if (require.main === module) {
  const argv = process.argv.slice(2);
  (async () => {
    if (argv[0] === '--set-cred') {
      const [email, password] = [argv[1], argv[2]];
      if (!email || !password) throw new Error('用法：node lib/xccqc.js --set-cred <email> <password>');
      setCredential(email, password);
      console.log('已写入 data/xccqc.json');
      return;
    }
    if (argv[0] === '--check' || argv.length === 0) {
      const me = await whoami();
      console.log('身份:', JSON.stringify({ id: me.id, username: me.username, email: me.email, roles: me.roles }));
      const [live, video, news] = await Promise.all([liveList({ limit: 3 }), videoList({ page: 1 }), newsList({ page: 1 })]);
      console.log(`直播 ${live.total} 条，首条：`, live.list[0] && { hid: live.list[0].hid, title: live.list[0].title, state: live.list[0].state });
      console.log(`视频 ${video.total} 条，首条：`, video.list[0] && { hid: video.list[0].hid, title: video.list[0].title, status: video.list[0].status });
      console.log(`资讯 ${news.total} 条，首条：`, news.list[0] && { hid: news.list[0].hid, title: news.list[0].title, status: news.list[0].status });
      return;
    }
    if (argv[0] === '--live') {
      const r = await liveList({ page: 1, limit: 10 });
      console.log(JSON.stringify({ total: r.total, list: r.list }, null, 2));
      return;
    }
    if (argv[0] === '--video') {
      const r = await videoList({ page: 1 });
      console.log(JSON.stringify({ total: r.total, list: r.list }, null, 2));
      return;
    }
    if (argv[0] === '--news') {
      const r = await newsList({ page: 1 });
      console.log(JSON.stringify({ total: r.total, list: r.list }, null, 2));
      return;
    }
    console.log('未知参数。支持：--set-cred / --check / --live / --video / --news');
  })().catch((e) => {
    console.error('失败:', e.code || '', e.message);
    process.exit(1);
  });
}
