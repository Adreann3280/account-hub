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
 */

const xccqc = require('./xccqc');

/** 掉登录业务码：命中就让前端重新填账号密码 */
const RELOGIN_CODES = new Set([10001, 10006, 10007, 10008]);
/** 列表查询可透传的字段（对应 /v1/live/list 的 query）；state 是字符串 '0' 全部/'1' 直播中/'2' 预告/'3' 回放/'4' 断流/'6' 已结束 */
const LIST_QUERY_FIELDS = ['state', 'title', 'nickname', 'hid', 'cate', 'page', 'limit', 'start_time', 'end_time'];
/** 互动列表可透传的字段（对应 /v1/live/interact 的 query） */
const INTERACT_QUERY_FIELDS = ['user_hid', 'nickname', 'content', 'page'];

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
    res.json({ ok: true, userHid, users });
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
