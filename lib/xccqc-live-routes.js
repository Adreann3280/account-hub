'use strict';
/**
 * 星车场（admin.xccqc.net）直播管理 HTTP 路由 —— 挂在 /api/xccqc 下
 *
 * 只做「参数校验 + 错误码翻译」，真正的请求全在 lib/xccqc.js（含 JWT 缓存与失效自动重登）。
 *
 * 为什么不用 PUT：星车场后台所有写操作都是 POST（/v1/live/update 也是 POST），
 * 本层对外提供语义正确的 PATCH/DELETE，由本层转成后端的 POST。
 *
 * 错误 → HTTP：
 *   10001/10006/10007/10008（掉登录）→ 401 { ok:false, relogin:true, error }
 *   其它 XccqcError（10004 业务错误、NO_CREDENTIAL 等）→ 502 { ok:false, error, code }
 *   非 XccqcError（网络、代码 bug）→ 交给 server.js 的 wrap 走 500
 *   例外：走后台页面的两条路由（create-page / open-page）里，页面流程抛的普通 Error 是"上游页面没走通"，
 *         在路由内就地转成 502 { ok:false, error }，不落到 wrap 变成 500。
 *   例外之例外：create-page 撞上幂等锁（code=XCCQC_BUSY，同标题同开播时间 10 分钟内重复提交）→ 409，
 *         前端要把它当成"这一场已经建过了"，而不是当成"通道被占住了"。
 *
 * POST /api/xccqc/live/upload-cover：新建直播的封面图本地文件上传
 * （校验文件格式 → 大图压到 8 MB 以内 → 上传到 OSS → 删临时文件）。
 *
 * POST /api/xccqc/live/create-page：新建直播走「后台页面操作」（封面 + 表单在页面上填并提交），
 *   为的是带上页面里才有的开关（启用IM、直播平台）。列表/详情/互动/上下播仍走 HTTP 接口，
 *   upload-cover 与 POST /api/xccqc/live 也原样保留，作为兜底。
 *   支持 dryRun（body 字段或 query 都认）：填完表单不点提交，用来端到端验证流程/并发而不产生数据。
 * POST /api/xccqc/live/open-page：只把后台页面打开到直播列表，给用户手动接手。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const multer = require('multer');

const xccqc = require('./xccqc');
const xccqcLivePage = require('./xccqc-live-page');
const uploadSafety = require('./upload-safety');
const { compressCover } = require('./xccqc-cover-compress');
const { MAX_LENGTH, recognizeAnnouncement } = require('./xccqc-announce');

/** 掉登录业务码：命中就让前端重新填账号密码 */
const RELOGIN_CODES = new Set([10001, 10006, 10007, 10008]);
/** 列表查询可透传的字段（对应 /v1/live/list 的 query）；state 是字符串 '0' 全部/'1' 直播中/'2' 预告/'3' 回放/'4' 断流/'6' 已结束 */
const LIST_QUERY_FIELDS = ['state', 'title', 'nickname', 'hid', 'cate', 'page', 'limit', 'start_time', 'end_time'];
/** 互动列表可透传的字段（对应 /v1/live/interact 的 query） */
const INTERACT_QUERY_FIELDS = ['user_hid', 'nickname', 'content', 'page'];

/**
 * 平台封面实际能用的格式（按文件字节识别，扩展名只作提示）。
 * 直播封面不走 gif/bmp/avif：这些就算改名成 .png 平台也不收，宁可先明确拒绝。
 */
const COVER_FORMATS = new Set(['jpg', 'png', 'webp']);
const COVER_FORMAT_HINT = 'JPG/PNG/WebP';

/** 原图临时落盘，单文件字段 cover。 */
const coverUpload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => {
      cb(null, 'xccqc-cover-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') +
        path.extname(file.originalname || '').toLowerCase());
    },
  }),
  // 扩展名不再作为拒绝依据：名字叫 .png 的 WebP/JPEG（粘贴/另存常见）交给字节校验，
  // 真实格式合法就改名放行；SVG/HTML/可执行文件在字节判定里一定会被拦下。
  fileFilter: (req, file, cb) => {
    const name = typeof file.originalname === 'string' ? file.originalname : '';
    if (!name.trim() || name.includes('\0')) {
      const error = new Error('请选择要上传的封面图');
      error.status = 415;
      return cb(error);
    }
    cb(null, true);
  },
  limits: { fileSize: 64 * 1024 * 1024 + 1, files: 1 },
}).single('cover');

function receiveCover(req, res, next) {
  coverUpload(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ ok: false, error: '封面原图不能超过 64 MB' });
    const message = (error.status || error.code) ? error.message : '上传请求格式错误';
    return res.status(error.status || 400).json({ ok: false, error: message });
  });
}

/** 封面图真实格式判定 + 归一化（uploadImage 用路径扩展名拼 OSS object 名，必须改成真实格式）；不支持返回 null */
async function normalizeCoverFile(file) {
  const declaredExt = path.extname(file.originalname || '').toLowerCase();
  const header = await uploadSafety.readHeader(file.path, 1024);
  const format = uploadSafety.detectFormat(header, declaredExt, Number(file.size) || 0);
  if (!format || format.kind !== 'image' || !COVER_FORMATS.has(format.ext)) return null;
  // 平台封面只认 .jpg/.jpeg/.png/.webp 这几种写法；.jfif、无扩展名、名字写错都要改成真实扩展名
  const currentExt = path.extname(file.path).toLowerCase();
  const usable = format.ext === 'jpg' ? ['.jpg', '.jpeg'] : ['.' + format.ext];
  if (!usable.includes(currentExt)) {
    await uploadSafety.normalizeFileFormat(file, format);
  }
  return format;
}

function isXccqcError(e) {
  return Boolean(e) && e.name === 'XccqcError';
}

/** 只保留白名单里的非空 query 字段；空串/undefined 不能透传（state='0' 是有效值，必须留） */
function pickQuery(query, fields) {
  const out = {};
  for (const key of fields) {
    const value = query[key];
    if (value === undefined || value === null || value === '') continue;
    out[key] = value;
  }
  return out;
}

/** 身份只回前端需要的四个字段，别把 avatar/permissions 全丢过去 */
function pickIdentity(me) {
  const d = me || {};
  return { id: d.id, username: d.username, email: d.email, roles: d.roles };
}

/** 时间格式：后台弹窗的时间框只认 'YYYY-MM-DD HH:mm' 起手的写法，别的格式进去就是一串错时间 */
const TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
/** 页面上单选组允许的取值（1/2 的语义见 lib/xccqc-live-page.js 的 *_TEXT 表） */
const PAGE_ENUMS = {
  screen_type: { label: '屏幕', values: [1, 2] },
  cate: { label: '开播类型', values: [1, 2] },
  is_need_record: { label: '是否生成回放', values: [1, 2] },
  live_platform: { label: '直播平台', values: [1, 2] },
  im: { label: '启用IM', values: [1, 2] },
};

/** 页面新建直播的客户端参数校验：返回错误文案，没问题返回空串 */
function checkPageFields(b, startTime, endTime) {
  if (!TIME_RE.test(startTime)) return '开播时间格式应为 YYYY-MM-DD HH:mm';
  if (!TIME_RE.test(endTime)) return '结束时间格式应为 YYYY-MM-DD HH:mm';
  if (endTime <= startTime) return '结束时间必须晚于开播时间';
  for (const [key, cfg] of Object.entries(PAGE_ENUMS)) {
    if (b[key] === undefined || b[key] === '') continue;
    const n = Number(b[key]);
    if (!cfg.values.includes(n)) return `「${cfg.label}」取值只能是 ${cfg.values.join(' / ')}`;
  }
  const recom = Number(b.recom_num);
  if (b.recom_num !== undefined && b.recom_num !== '' && (!Number.isInteger(recom) || recom < 0 || recom > 10)) {
    return '推荐位只能是 0~10（0 表示不选）';
  }
  // 输入框上的 min="0" 只是 UI，提交上来的 -5 会原样进后台；负数观看人数没有意义
  if (b.view_num_sys !== undefined && b.view_num_sys !== null && b.view_num_sys !== '') {
    const views = Number(b.view_num_sys);
    if (!Number.isInteger(views) || views < 0) return '观看人数只能是不小于 0 的整数';
  }
  if (Number(b.cate) === 2 && !String(b.push_url || '').trim()) return '开播类型选了「拉流」，请填写拉流地址';
  return '';
}

function installXccqcLiveRoutes(app, wrap) {
  // 复用 server.js 的 wrap 兜住未知异常；已知的星车场业务码在这里翻译成 401/502
  const handle = (fn) => wrap(async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (!isXccqcError(e)) throw e;
      if (RELOGIN_CODES.has(e.code)) {
        return res.status(401).json({ ok: false, relogin: true, error: e.message });
      }
      return res.status(502).json({ ok: false, error: e.message, code: e.code });
    }
  });

  /* ---------- 账号状态与凭据 ---------- */

  // GET /api/xccqc/status —— 前端进入页面先问这里：没配凭据不算错误
  app.get('/api/xccqc/status', handle(async (req, res) => {
    if (!xccqc.hasCredential()) return res.json({ ok: true, configured: false, identity: null });
    // 配了凭据不代表 token 还有效，真打一次 user/info 才知道（掉登录会自动重登一次）
    const me = await xccqc.whoami();
    res.json({ ok: true, configured: true, identity: pickIdentity(me) });
  }));

  // POST /api/xccqc/credentials —— 保存邮箱密码并立刻验证；验证失败是「凭据错」而不是服务器错，回 400
  app.post('/api/xccqc/credentials', handle(async (req, res) => {
    const b = req.body || {};
    const email = String(b.email || '').trim();
    const password = String(b.password || '');
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: !email ? '请填写星车场登录邮箱' : '请填写星车场登录密码' });
    }
    xccqc.setCredential(email, password);
    let me;
    try {
      me = await xccqc.whoami();
    } catch (e) {
      if (!isXccqcError(e)) throw e;
      return res.status(400).json({ ok: false, error: e.message, code: e.code });
    }
    res.json({ ok: true, configured: true, identity: pickIdentity(me) });
  }));

  /* ---------- 直播列表 / 详情 / 新建 ---------- */

  // GET /api/xccqc/live —— 对应 GET /v1/live/list；state 一定是字符串
  app.get('/api/xccqc/live', handle(async (req, res) => {
    const r = await xccqc.liveList(pickQuery(req.query || {}, LIST_QUERY_FIELDS));
    res.json({ ok: true, total: r.total, page: r.page, pageSize: r.pageSize, list: r.list });
  }));

  /* ---------- 视频 / 资讯（只读，给工具箱与排查用） ---------- */

  // GET /api/xccqc/video —— 对应 GET /v1/video/list
  // status：'' 全部 / 3 已发布 / 5 定时发布 / 6 草稿；首屏后端认 page + page_size
  app.get('/api/xccqc/video', handle(async (req, res) => {
    const q = pickQuery(req.query || {}, ['title', 'user_hid', 'user_nickname', 'status', 'page', 'page_size', 'limit']);
    const r = await xccqc.videoList(q);
    res.json({ ok: true, total: r.total, page: r.page, pageSize: r.pageSize, list: r.list });
  }));

  // GET /api/xccqc/news —— 对应 GET /v1/news/list
  // status：'' 全部 / 1 已发布 / 2 隐藏 / 3 定时 / 4 草稿
  app.get('/api/xccqc/news', handle(async (req, res) => {
    const q = pickQuery(req.query || {}, ['start_time', 'end_time', 'title', 'cate_hid', 'brand_id', 'style_id', 'nickname', 'status', 'page', 'limit']);
    const r = await xccqc.newsList(q);
    res.json({ ok: true, total: r.total, page: r.page, pageSize: r.pageSize, list: r.list });
  }));

  // GET /api/xccqc/live/defaults —— 必须放在 /live/:hid 之前，否则会被 :hid 吃掉
  // 返回新建直播用的默认主播（personalHid = 当前管理员 front_hid）与可选主播列表（appUserList）
  app.get('/api/xccqc/live/defaults', handle(async (req, res) => {
    const [userHid, users] = await Promise.all([xccqc.personalHid(), xccqc.appUserList()]);
    // fixedUserHid 是新建直播的固定主播（前端只做展示，后端 createByPage 还会强制用它）
    res.json({ ok: true, userHid, users, fixedUserHid: xccqcLivePage.FIXED_USER_HID });
  }));

  app.post('/api/xccqc/live/recognize-announcement', handle(async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > MAX_LENGTH) {
      return res.status(400).json({ ok: false, error: '请输入 1 至 12000 字的公告内容' });
    }
    try {
      res.json({ ok: true, ...(await recognizeAnnouncement(text)) });
    } catch (error) {
      console.warn('[xccqc] 公告语义模型不可用:', error.message);
      res.status(503).json({ ok: false, error: '语义模型暂不可用' });
    }
  }));

  // POST /api/xccqc/live/upload-cover —— 新建直播的封面上传（multipart 单文件字段 cover）
  // 放在 POST /api/xccqc/live 之前，避免与 :hid 类路由产生歧义；临时文件无论成败都删
  app.post('/api/xccqc/live/upload-cover', receiveCover, handle(async (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, error: '请选择封面图' });
    try {
      const format = await normalizeCoverFile(req.file);
      if (!format) return res.status(415).json({ ok: false, error: `封面图的实际内容不是支持的图片格式（支持 ${COVER_FORMAT_HINT}），请换一张图片后重试` });
      if (!xccqc.hasCredential()) {
        return res.status(502).json({ ok: false, error: '请先在直播管理页配置星车场后台凭据' });
      }
      const compressed = await compressCover(req.file, format);
      const b = req.body || {};
      const width = compressed?.width ?? (Number(b.width) || 0);
      const height = compressed?.height ?? (Number(b.height) || 0);
      const url = await xccqc.uploadImage(req.file.path, { width, height });
      res.json({ ok: true, url, width, height, size: req.file.size });
    } catch (error) {
      if (error.status === 422) return res.status(422).json({ ok: false, error: error.message });
      throw error;
    } finally {
      // XccqcError 原样 throw 交给 handle 的既有翻译（401/502）；临时文件必须清理
      await fs.promises.unlink(req.file.path).catch(() => {});
    }
  }));

  // POST /api/xccqc/live/create-page —— 新建直播走后台页面：封面在页面上传、表单在页面上填、
  // 「提交」在页面上点。这样才带得上 API 里没有的开关（启用IM / 直播平台）。
  // 这个请求会跑 60~180s（开头要登录，封面要上传），multipart 错误处理与 upload-cover 一致。
  app.post('/api/xccqc/live/create-page', receiveCover, handle(async (req, res) => {
    const b = req.body || {};
    // dryRun：multipart 字段（body.dryRun）和 query（?dryRun=1）都认 —— 带文件时用 query 更省事。
    // 语义是"填完表单、截个图，但不点提交"，用来端到端验证页面流程与并发而**不产生任何直播**。
    const dryRunRaw = b.dryRun !== undefined && b.dryRun !== null && b.dryRun !== ''
      ? b.dryRun
      : (req.query || {}).dryRun;
    const dryRun = /^(1|true|yes)$/i.test(String(dryRunRaw === undefined || dryRunRaw === null ? '' : dryRunRaw).trim());
    // force：用户在前端 409 之后点「仍要再建一场」，或脚本明确要"同标题同时间再来一条"。
    // 与 dryRun 一样 body / query 都认。它只跳过幂等锁，不跳过任何校验。
    const forceRaw = b.force !== undefined && b.force !== null && b.force !== ''
      ? b.force
      : (req.query || {}).force;
    const force = /^(1|true|yes)$/i.test(String(forceRaw === undefined || forceRaw === null ? '' : forceRaw).trim());
    try {
      if (!req.file) return res.status(400).json({ ok: false, error: '请选择封面图' });
      // 页面流程靠 data/xccqc.json 的邮箱密码登录，没凭据必然失败：先明确告诉前端去配，
      // 别让它跑完 30s 登录超时再回一句"页面操作失败"
      if (!xccqc.hasCredential()) {
        return res.status(401).json({ ok: false, relogin: true, error: '请先在直播管理页配置星车场后台凭据' });
      }
      const title = String(b.title || '').trim();
      if (!title) return res.status(400).json({ ok: false, error: '请填写直播标题' });
      if (title.length > 25) return res.status(400).json({ ok: false, error: '直播标题不能超过 25 个字' });
      // 后台介绍 textarea 是 maxlength=500，超了页面回读必然不一致，只会抛一大段没法读的文案
      const description = String(b.description || '').trim();
      if (description.length > 500) return res.status(400).json({ ok: false, error: '直播介绍不能超过 500 个字' });
      const startTime = String(b.start_time || '').trim();
      const endTime = String(b.end_time || '').trim();
      if (!startTime || !endTime) {
        return res.status(400).json({ ok: false, error: '缺少必填项：' + (!startTime ? '开播时间' : '结束时间') });
      }
      // 这些值是"客户端参数错"，必须在开浏览器之前按 400 拦掉：
      // 让它们流进页面流程只会变成一条 502「后台页面操作失败」，把排查方向带偏。
      const bad = checkPageFields(b, startTime, endTime);
      if (bad) return res.status(400).json({ ok: false, error: bad });
      const format = await normalizeCoverFile(req.file);
      if (!format) {
        return res.status(415).json({ ok: false, error: `封面图的实际内容不是支持的图片格式（支持 ${COVER_FORMAT_HINT}），请换一张图片后重试` });
      }
      await compressCover(req.file, format);

      const r = await xccqcLivePage.createLiveByPage({
        title,
        description,
        user_hid: b.user_hid,
        start_time: startTime,
        end_time: endTime,
        screen_type: b.screen_type,
        cate: b.cate,
        push_url: b.push_url,
        is_need_record: b.is_need_record,
        view_num_sys: b.view_num_sys,
        recom_num: b.recom_num,
        live_platform: b.live_platform,
        im: b.im,
      }, req.file.path, { dryRun, force });
      // dryRun 明确打标：调用方（脚本/前端/人）不能把它当成"真的建好了一条"
      if (dryRun) return res.json({ ok: true, dryRun: true, message: r.message, notes: r.notes, hostNow: r.hostNow });
      // 提交结果未确认（弹窗关了但没等到成功提示）：既不是"建成了"也不是"失败了"。
      // 必须把这个状态单独透给前端，否则它会把一句"已创建"的 toast 打给一条可能不存在的直播；
      // 服务端此时已经释放了幂等锁，所以文案要允许用户"核对后确实没有就再试"。
      if (r.confirmed === false) {
        return res.json({ ok: true, confirmed: false, message: r.message, hid: r.hid || '' });
      }
      // hid 用于让前端把列表定到刚建的那一条（列表按 start_time 升序，新建的永远在最后一页）
      res.json({ ok: true, message: r.message, hid: r.hid || '' });
    } catch (e) {
      // 掉登录的业务码仍然交给 handle() 翻成 401；页面流程抛的普通 Error 是「后台页面没走通」，
      // 属于上游失败，按 502 返回，别让它变成 500 裸崩。
      if (isXccqcError(e)) throw e;
      if (e.status === 422) return res.status(422).json({ ok: false, error: e.message });
      // 撞上幂等锁（同标题同开播时间 10 分钟内重复提交）→ 409：前端要把它当成"这一场刚建过"，
      // 而不是当成"页面没走通"再盲目重试一次
      if (e && e.code === xccqcLivePage.BUSY_CODE) {
        return res.status(409).json({ ok: false, error: e.message, code: e.code });
      }
      console.error('[xccqc] 页面新建直播失败:', (e && e.message) || e);
      res.status(502).json({ ok: false, error: (e && e.message) || '星车场后台页面操作失败' });
    } finally {
      // 没带封面时 req.file 是 undefined，不能无条件取 .path（否则在 finally 里抛 TypeError）
      if (req.file) await fs.promises.unlink(req.file.path).catch(() => {});
    }
  }));

  // POST /api/xccqc/live/open-page —— 只打开后台直播列表页面（复用/新开有头窗口），
  // 页面流程失败时给用户一个能自己动手的入口，所以不关页面。
  app.post('/api/xccqc/live/open-page', handle(async (req, res) => {
    try {
      const r = await xccqcLivePage.openLivePage();
      // loggedIn=false 表示窗口停在 #/login：前端要把话说清楚，别让用户以为已经进列表了。
      // 这里按 === true 判，缺字段时宁可报"没登录上"——B3 要的就是别把"不知道"说成"已打开列表"
      res.json({ ok: true, url: r.url, loggedIn: r.loggedIn === true });
    } catch (e) {
      if (isXccqcError(e)) throw e;
      console.error('[xccqc] 打开后台页面失败:', (e && e.message) || e);
      res.status(502).json({ ok: false, error: (e && e.message) || '打开星车场后台页面失败' });
    }
  }));

  // POST /api/xccqc/live —— 对应 POST /v1/live/add
  // 必填：title（≤25 字）/ cover / start_time / end_time（格式 'YYYY-MM-DD HH:mm'）
  // 选填：user_hid（缺省用当前管理员的 front_hid）、view_num_sys（缺省 0）
  app.post('/api/xccqc/live', handle(async (req, res) => {
    const body = req.body || {};
    const missing = ['title', 'cover', 'start_time', 'end_time']
      .filter((k) => !String(body[k] === undefined || body[k] === null ? '' : body[k]).trim());
    if (missing.length) {
      return res.status(400).json({ ok: false, error: `缺少必填项：${missing.join('、')}`, missing });
    }
    if (String(body.title).trim().length > 25) {
      return res.status(400).json({ ok: false, error: '直播标题不能超过 25 个字' });
    }
    const payload = Object.assign({}, body);
    if (!payload.user_hid) payload.user_hid = await xccqc.personalHid();
    if (payload.view_num_sys === undefined || payload.view_num_sys === null || payload.view_num_sys === '') {
      payload.view_num_sys = 0;
    }
    const data = await xccqc.liveAdd(payload);
    res.json({ ok: true, data });
  }));

  // GET /api/xccqc/live/:hid —— 对应 GET /v1/live/details（record_flv_url / record_mp4_url / record_hls_url 里带改回放要用的 id）
  app.get('/api/xccqc/live/:hid', handle(async (req, res) => {
    const data = await xccqc.liveDetail(req.params.hid);
    res.json({ ok: true, live: data });
  }));

  // PATCH /api/xccqc/live/:hid —— 编辑；后端是 POST /v1/live/update 且要全字段 + hid，所以把 :hid 合进 body
  app.patch('/api/xccqc/live/:hid', handle(async (req, res) => {
    const payload = Object.assign({}, req.body || {}, { hid: req.params.hid });
    const data = await xccqc.liveUpdate(payload);
    res.json({ ok: true, data });
  }));

  // POST /api/xccqc/live/:hid/start —— 对应 POST /v1/live/update_state，只传 hid 即可转「直播中」
  app.post('/api/xccqc/live/:hid/start', handle(async (req, res) => {
    const data = await xccqc.liveStart(req.params.hid);
    res.json({ ok: true, data });
  }));

  // POST /api/xccqc/live/:hid/offline —— 对应 POST /v1/live/offline；下播后状态转「已结束/回放」
  app.post('/api/xccqc/live/:hid/offline', handle(async (req, res) => {
    const data = await xccqc.liveOffline(req.params.hid);
    res.json({ ok: true, data });
  }));

  // DELETE /api/xccqc/live/:hid —— 对应 POST /v1/live/del（后端只接受 POST）；前端只对「回放」开放
  app.delete('/api/xccqc/live/:hid', handle(async (req, res) => {
    const data = await xccqc.liveDelete(req.params.hid);
    res.json({ ok: true, data });
  }));

  // POST /api/xccqc/live/:hid/record-url —— 对应 POST /v1/live/update_record_url
  // recordUrlId 取自详情里的 record_flv_url / record_mp4_url / record_hls_url
  app.post('/api/xccqc/live/:hid/record-url', handle(async (req, res) => {
    const b = req.body || {};
    const recordUrlId = b.recordUrlId === undefined || b.recordUrlId === null ? '' : String(b.recordUrlId).trim();
    const url = String(b.url || '').trim();
    if (!recordUrlId) return res.status(400).json({ ok: false, error: '缺少 recordUrlId（取自详情的 record_*_url 字段）' });
    if (!url) return res.status(400).json({ ok: false, error: '缺少回放地址 url' });
    const data = await xccqc.liveUpdateRecordUrl(recordUrlId, url);
    res.json({ ok: true, data });
  }));

  // GET /api/xccqc/live/:hid/interact —— 对应 GET /v1/live/interact + GET /v1/live/interactCount
  // 列表和统计合成一次返回，省一次前端往返（count.user_count 看过人数 / count.count_num 互动条数）
  app.get('/api/xccqc/live/:hid/interact', handle(async (req, res) => {
    const hid = req.params.hid;
    const [r, count] = await Promise.all([
      xccqc.liveInteract(hid, pickQuery(req.query || {}, INTERACT_QUERY_FIELDS)),
      xccqc.liveInteractCount(hid),
    ]);
    res.json({
      ok: true,
      count: { user_count: (count && count.user_count) || 0, count_num: (count && count.count_num) || 0 },
      total: r.total,
      page: r.page,
      pageSize: r.pageSize,
      list: r.list,
    });
  }));
}

module.exports = { installXccqcLiveRoutes };
