'use strict';
/**
 * 自校验报告。
 *
 * 为什么需要独立一层：改造前"校验"散落在各处，每个地方自己决定算不算通过
 * （`coverOk && !coverNeedsConfirm`、`count === expected`、`report.ok && report.verified`…），
 * 前端只能看到一句 message 和一个 success。出问题时没人能回答"到底哪一项没过、期望是什么、
 * 实际读到什么"。
 *
 * 这里只做三件事：记检查项、算结论、脱敏。具体"某项怎么查"由平台适配器决定，
 * 不在这里写平台逻辑 —— 否则又会变成一份没人敢改的大 if。
 *
 * 两条硬规则：
 *  1. required 项只要不是 pass，结论就不能是 pass。缺项不等于满分通过。
 *  2. unverified（平台没给足够证据）不等于 pass，也不等于 fail。如实保留。
 *     "图片数量一样、宽高一样"证明不了图片内容对 —— 这种情况就是 unverified。
 */

const STATUSES = ['pass', 'fail', 'pending', 'skip', 'unverified'];

const MAX_CHECKS = 80;
const MAX_TEXT = 400;
const MAX_EVIDENCE = 300;

/** 裁掉超长文本，保留头尾（中间省略）——证据链需要开头和结尾 */
function clip(value, max) {
  const s = value == null ? '' : String(value);
  const n = max || MAX_TEXT;
  if (s.length <= n) return s;
  const head = Math.max(1, Math.floor((n - 5) * 0.6));
  const tail = Math.max(1, n - 5 - head);
  return s.slice(0, head) + ' … ' + s.slice(s.length - tail);
}

/**
 * URL 脱敏：去掉会带令牌的查询参数，保留能定位资源的路径。
 * 平台把 access_token / sig / ticket 放在 query 里是常态，报告要能存盘、能贴到工单里。
 */
const SENSITIVE_QUERY = /^(token|access_token|refresh_token|id_token|auth|authorization|sig|signature|sign|ticket|key|api_key|apikey|secret|password|passwd|pwd|session|sessionid|sid|code|state|nonce|expires|expire|ts|timestamp|x-signature|x-amz-signature|x-amz-credential|x-amz-security-token)$/i;

function sanitizeUrl(raw) {
  const s = clip(raw, 800);
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    // 不是完整 URL（相对路径、blob:、data:），只挡明显的凭据片段
    return s.replace(/([?&](?:token|access_token|sig|signature|ticket|key|password)=)[^&#]*/gi, '$1***');
  }
  // 不会出现在报告里的协议
  if (u.protocol === 'data:' || u.protocol === 'javascript:') return u.protocol + '***';
  const drop = [];
  for (const k of [...u.searchParams.keys()]) {
    if (SENSITIVE_QUERY.test(k)) drop.push(k);
  }
  for (const k of drop) u.searchParams.set(k, '***');
  // userinfo 里可能有 用户名:密码
  if (u.username || u.password) {
    u.username = u.username ? '***' : '';
    u.password = u.password ? '***' : '';
  }
  return u.toString();
}

/**
 * 文本脱敏。报告里不该出现的东西比 URL 更多：
 * Cookie 头、Authorization、代理密码、登录态串。
 *
 * 规则顺序有讲究：先把文本里的 URL 抽出来走 sanitizeUrl（token 通常挂在 query 上），
 * 再打 cookie 形态的 KEY=value，最后才是通用的 password=xxx。
 * 反过来做的话 `https://x?token=abc` 会先被通用规则改成 `token=***`，
 * 但 URL 剩下的部分（含其它敏感参数）仍然原样留在报告里。
 */
const URL_IN_TEXT = /https?:\/\/[^\s"'<>）)】\]]+/g;

/** 各平台登录态 cookie 的真实名字。这些值本身等价于账号密码，一个都不许进报告。 */
const COOKIE_KEYS = [
  'SESSDATA', 'bili_jct', 'buvid3', 'buvid4', 'DedeUserID',
  'ct0', 'auth_token', 'csrf_token', 'kdt_id',
  'sessionid', 'session_id', 'sessionid_ss', 'sid_guard', 'sid_tt', 'uid_tt', 'odin_tt', 'ttwid',
  'msToken', 's_v_web_id', 'passport_csrf_token', 'd_ticket',
  'SUB', 'SUBP', 'wvr_uid', 'xsecappid',
  'koa:sess', 'koa:sess.sig', 'cna', 'tracknick', 'lgc', 'cookie2', '_tb_token_',
  'PHPSESSID', 'JSESSIONID', 'ASP.NET_SessionId',
];
const COOKIE_RE = new RegExp(
  '\\b(' + COOKIE_KEYS.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') +
  ')\\s*=\\s*[^\\s;&"\'，,]{2,}',
  'gi',
);

const TEXT_RULES = [
  [/\b(cookie|set-cookie)\s*[:=]\s*[^\r\n]{4,}/gi, '$1: ***'],
  [/\bauthorization\s*[:=]\s*[^\r\n]{4,}/gi, 'authorization: ***'],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
  [COOKIE_RE, '$1=***'],
  [/\b(x-auth[\w-]*|x-csrf[\w-]*|x-xsrf[\w-]*|x-api-key)\s*[:=]\s*[^\s,;&"']{4,}/gi, '$1: ***'],
  [/\b(proxy[_-]?(?:password|passwd|pwd|auth))\s*[:=]\s*[^\s,;]{1,}/gi, '$1=***'],
  /* URL userinfo（http://user:pass@host:port）。代理串最常长这样，
   * 而 sanitizeUrl 只在整串是 URL 时才生效，文本里嵌的代理串走不到那里。 */
  [/\b[a-zA-Z0-9._%+-]+:[^\s@/:"'&]{2,}@(?=[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|127\.|localhost)/g, '***:***@'],
  /* JSON 形态：{ "password": "hunter2" }。对象形态由 redact 的 key 名单挡，
   * 但拼接进字符串的 JSON 片段只能靠正则。 */
  [/"(password|passwd|pwd|secret|token|access_token|refresh_token|id_token|authorization|cookie|api_key)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"'],
  [/\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*[^\s,;&"']{3,}/gi, '$1=***'],
  // 一长串 base64/hex，典型的是登录态或签名
  [/\b[A-Za-z0-9+/=_-]{80,}\b/g, '[redacted]'],
];

function sanitizeText(value) {
  let s = clip(value, MAX_TEXT);
  if (!s) return '';
  // 文本里嵌的 URL 先单独脱敏，否则 query 上的 token 只能被通用规则擦掉一个 key，
  // 其余参数（含签名、账号 ID）仍然会落盘。
  s = s.replace(URL_IN_TEXT, (u) => sanitizeUrl(u));
  for (const [re, to] of TEXT_RULES) s = s.replace(re, to);
  return s;
}

/** 深层脱敏：报告里任何一层都不许漏 */
function redact(value, depth) {
  const d = depth || 0;
  if (d > 6) return '[deep]';
  if (value == null) return value;
  if (typeof value === 'string') {
    return /^https?:\/\//i.test(value) ? sanitizeUrl(value) : sanitizeText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 40).map((v) => redact(v, d + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(cookie|cookies|authorization|auth|password|passwd|token|accessToken|refreshToken|proxyPassword|storageState|sessionStorage|localStorage)$/i.test(k)) {
        out[k] = '***';
        continue;
      }
      out[k] = redact(v, d + 1);
    }
    return out;
  }
  return String(value);
}

function normStatus(s) {
  const v = s == null ? '' : String(s);
  return STATUSES.includes(v) ? v : 'pending';
}

/**
 * 建一份报告。同一条目的执行过程只建一份，逐项 append。
 * @param {{jobId?:string, accountId?:string, platform?:string, contentType?:string, goal?:string}} meta
 */
function createReport(meta = {}) {
  const checks = [];
  const startedAt = new Date().toISOString();
  let frozen = false;

  function push(check) {
    if (frozen) return null;
    if (!check || !check.key) return null;
    const key = String(check.key).slice(0, 60);
    const entry = {
      key,
      label: sanitizeText(check.label || key),
      required: check.required !== false,
      status: normStatus(check.status),
      source: String(check.source || '').slice(0, 40),
      expected: check.expected == null ? '' : redact(check.expected),
      actual: check.actual == null ? '' : redact(check.actual),
      evidence: check.evidence == null ? '' : sanitizeText(check.evidence).slice(0, MAX_EVIDENCE),
      detail: check.detail == null ? '' : sanitizeText(check.detail),
      at: check.at || new Date().toISOString(),
    };
    // 同 key 覆盖：一个检查项可能先 pending 后 pass（比如草稿重开）
    const i = checks.findIndex((c) => c.key === key);
    if (i >= 0) checks[i] = entry;
    else if (checks.length < MAX_CHECKS) checks.push(entry);
    return entry;
  }

  return {
    get checks() { return checks; },
    push,
    /** 便捷写法：report.pass('title', {...}) */
    pass(key, opts) { return push(Object.assign({}, opts, { key, status: 'pass' })); },
    fail(key, opts) { return push(Object.assign({}, opts, { key, status: 'fail' })); },
    pending(key, opts) { return push(Object.assign({}, opts, { key, status: 'pending' })); },
    skip(key, opts) { return push(Object.assign({}, opts, { key, status: 'skip' })); },
    unverified(key, opts) { return push(Object.assign({}, opts, { key, status: 'unverified' })); },
    replace(check) { return push(check); },
    freeze() { frozen = true; },
    summarize,
    toJSON(opts) {
      const o = opts || {};
      const sum = summarize();
      return redact({
        jobId: meta.jobId || '',
        accountId: meta.accountId || '',
        platform: meta.platform || '',
        contentType: meta.contentType || '',
        goal: meta.goal || '',
        status: sum.verdict,
        startedAt,
        finishedAt: o.finishedAt || (sum.verdict === 'pending' ? null : new Date().toISOString()),
        counts: {
          total: sum.total, pass: sum.pass, fail: sum.fail,
          pending: sum.pending, skip: sum.skip, unverified: sum.unverified,
        },
        requiredMissing: sum.requiredMissing,
        checks: checks.map((c) => Object.assign({}, c)),
        note: sum.note,
      });
    },
  };

  function summarize() {
    let pass = 0; let fail = 0; let pending = 0; let skip = 0; let unverified = 0;
    const requiredMissing = [];
    for (const c of checks) {
      if (c.status === 'pass') pass += 1;
      else if (c.status === 'fail') fail += 1;
      else if (c.status === 'skip') skip += 1;
      else if (c.status === 'unverified') unverified += 1;
      else pending += 1;
      /* required 项写 skip 不算通过：skip 的语义是"本次不适用"，
       * 但一个必需项既然必需，就不可能"不适用"。允许它算过等于留了一条后门：
       * 任何一项查不动的时候写个 skip，整份报告就满分通过。 */
      if (c.required && c.status === 'skip') {
        requiredMissing.push({ key: c.key, label: c.label, status: 'unverified' });
        continue;
      }
      if (c.required && c.status !== 'pass') {
        requiredMissing.push({ key: c.key, label: c.label, status: c.status });
      }
    }
    const requiredFail = requiredMissing.some((m) => m.status === 'fail');
    const requiredPending = requiredMissing.some((m) => m.status === 'pending');
    const requiredUnverified = requiredMissing.some((m) => m.status === 'unverified');
    let verdict;
    if (!checks.length) verdict = 'empty';
    else if (requiredFail) verdict = 'fail';
    // pending 与 unverified 都不算通过，但也不能报成失败：一个是"还没查完"，一个是"平台没给证据"。
    // 这两种状态会阻止收口为 completed（除非目标允许），并如实显示在操作台。
    else if (requiredPending) verdict = 'pending';
    else if (requiredUnverified) verdict = 'unverified';
    else verdict = 'pass';
    const note = verdict === 'unverified'
      ? '存在无法从平台取得证据的必需项（' + requiredMissing.filter((m) => m.status === 'unverified').map((m) => m.label).join('、') + '）'
      : verdict === 'pending'
        ? '仍有必需项未完成：' + requiredMissing.filter((m) => m.status === 'pending').map((m) => m.label).join('、')
        : verdict === 'fail'
          ? '未通过：' + requiredMissing.filter((m) => m.status === 'fail').map((m) => m.label).join('、')
          : '';
    return {
      total: checks.length, pass, fail, pending, skip, unverified,
      requiredMissing, verdict, note,
    };
  }
}

/** 空报告（平台不支持校验时用它，明确写"未验证"而不是假装通过） */
function unsupportedReport(meta, reason) {
  const r = createReport(meta);
  r.unverified('platform.validation', {
    label: '平台自校验',
    required: true,
    source: 'capability',
    detail: reason || '该平台暂无可用校验适配',
  });
  return r;
}

module.exports = {
  STATUSES,
  createReport,
  unsupportedReport,
  redact,
  sanitizeText,
  sanitizeUrl,
  clip,
};
