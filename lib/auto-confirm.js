'use strict';
/**
 * 发布后自动核验（把「待确认」自动收口成「成功」）
 *
 * 问题：submit 模式的引擎点完「发布」后，只能靠页面文字/URL 猜结果。
 * 平台改文案、弹窗延迟、SPA 异步跳转都会让它落进 need_confirm，
 * 于是每轮分发结束都得有人回到任务表，一个个点「确认已完成」——
 * 而人眼能看到的证据（作品列表里已经出现这条内容）机器也能看到。
 *
 * 这里补上引擎做不到的那一步：任务结束后用该账号的登录态开一个无头窗口，
 * 打开平台「作品/内容列表」，拿真实数据判定到底发没发出去：
 *   命中唯一匹配 → 自动收口为 success，作品链接一并回填
 *   超时仍未命中 → 保留 need_confirm，交回人工（宁可多问一句，不能误标成功）
 *
 * 只在 job.mode === 'submit' 且条目确实"点过发布"（引擎写了 item.autoConfirm）时工作。
 * fill / preview 模式永远不自动确认 —— 那两种模式引擎根本没有提交。
 */
const store = require('./store');
const { getPlatform } = require('./platforms');
const { confirmItem } = require('./job-finalize');

// 平台作品列表有延迟（审核/落库），前几次给得密一些，后面拉长
const RETRY_MS = [20000, 40000, 90000, 180000, 300000, 600000, 900000];
const MAX_ATTEMPTS = 7;
const MAX_BATCH = 3; // 单轮最多核验几个账号：一次 tick 不能长期占着浏览器
const MAX_AGE_MS = 6 * 60 * 60 * 1000; // 超过 6 小时的待确认不再自动核验
const FIRST_DELAY_MS = 8000; // 刚提交完先让平台落库，别一上来就打空
const SKIP_RETRY_MS = 60000; // 这一次"做不了"（不是内容没出现）时的重排间隔，不消耗重试次数

let timer = null;
let busy = false;

const normalize = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/**
 * 登记一条"已点击发布、但状态没识别出来"的条目，交给后台核验。
 * @param {object} job
 * @param {object} item 任务条目
 * @param {object} opts
 * @param {string} opts.submittedAt 点击发布的时刻（ISO）
 * @param {string[]} opts.expectedTexts 期望在作品列表里看到的标题（精确匹配用）
 * @param {string[]} [opts.knownExtIds] 提交前该账号已有的作品 id，用来排除旧内容
 * @returns {boolean} 是否登记成功
 */
function register(job, item, opts = {}) {
  if (!job || !item || job.mode !== 'submit') return false;
  const account = store.getAccount(item.accountId);
  if (getPlatform(account ? account.platform : item.platform)?.publishingMode === 'manual') return false;
  const expectedTexts = [...new Set((opts.expectedTexts || []).map(normalize).filter(Boolean))];
  // 没有标题就无从核验：宁可留在待确认，也不拿"随便一条新作品"顶替
  if (!expectedTexts.length) return false;
  store.updateJobItem(job.id, item.accountId, {
    autoConfirm: {
      status: 'pending',
      attempts: 0,
      nextAttemptAt: Date.now() + FIRST_DELAY_MS,
      submittedAt: opts.submittedAt || new Date().toISOString(),
      knownExtIds: (opts.knownExtIds || []).map((v) => String(v)),
      expectedTexts,
      error: '',
    },
  });
  store.flush();
  return true;
}

/**
 * 平台会截断过长标题（头条/B站/小红书都有字数上限），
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
  const start = Date.parse(state && state.submittedAt);
  if (!Number.isFinite(start)) return null;
  const expected = (state.expectedTexts || []).map(normalize).filter(Boolean);
  if (!expected.length) return null;
  const known = new Set((state.knownExtIds || []).map(String));

  const matches = (items || []).filter((c) => {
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

/**
 * 打开平台作品列表并核对。
 *
 * 这里**不再**因为"账号窗口是有头的"就整轮放弃。
 * 发布提交刻意保留有头窗口供人工接手，于是刚发完的账号一定是有头会话；
 * 旧写法只要看到有头就抛 retryable，等于让自动核验在默认流程里永远走不到成功分支。
 * 现在的做法与 lib/auto-share.js 的 resolve() 一致：在同一个上下文里新开一张标签页，
 * 用它核验，用完只关这张页（navigateIfReused:false 保证不动用户正在看的那一页）。
 */
async function lookup(acc, state, claimedIds) {
  const browser = require('./browser');
  const { ADAPTERS, probe } = require('./collect');
  const adapter = ADAPTERS[acc.platform];
  if (!adapter) {
    throw Object.assign(new Error('该平台尚未接入作品采集，无法自动核验'), { permanent: true });
  }
  const platform = getPlatform(acc.platform);
  const opened = await browser.open(acc, {
    headless: true,
    newPage: true,
    navigateIfReused: false,
    bringToFront: false, // 后台核验不抢用户焦点
    url: platform.homeUrl,
  });
  try {
    let content = null;
    for (const p of adapter.probes || []) {
      const r = await probe(opened.context, p, platform).catch((e) => ({ ok: false, reason: e.message }));
      if (r.ok) content = matchContent(r.items || [], state, claimedIds);
      if (content) break;
    }
    return { content };
  } finally {
    // 只关本次核验用的那张页；有头窗口本身留给人工确认
    if (opened.page) await opened.page.close().catch(() => {});
    if (!opened.reused) {
      try {
        if (opened.context.pages().length === 0) await opened.context.close();
      } catch (e) {
        // 页面关掉后上下文可能已经跟着退出，无需再处理
      }
    }
  }
}

function patchState(job, item, state) {
  store.updateJobItem(job.id, item.accountId, { autoConfirm: state });
  store.flush();
}

// attempt 传入的是"本次已经自增过"的状态，这里不再自增，否则一次失败会记两次
function failAttempt(job, item, attempt, message, permanent = false) {
  const attempts = attempt.attempts || 1;
  const exhausted = permanent || attempts >= MAX_ATTEMPTS;
  const next = {
    ...attempt,
    attempts,
    status: exhausted ? 'exhausted' : 'pending',
    error: String(message || '').slice(0, 300),
    nextAttemptAt: exhausted ? null : Date.now() + RETRY_MS[Math.min(attempts - 1, RETRY_MS.length - 1)],
  };
  patchState(job, item, next);
  store.addLog(item.accountId, 'auto-confirm',
    (exhausted ? '自动核验未通过，需人工确认：' : '自动核验待重试：') + next.error,
    exhausted ? 'warn' : 'info');
  return next;
}

async function tick(opts = {}) {
  if (busy) return { skipped: 'busy' };
  busy = true;
  try {
    const jobs = store.load().jobs || [];
    // 分发/重试正在跑时不动浏览器：那会跟执行器抢同一个账号 profile
    if (jobs.some((j) => j.status === 'running')) return { skipped: 'job-running' };
    const share = require('./auto-share');
    if (typeof share.isBusy === 'function' && share.isBusy()) return { skipped: 'auto-share-busy' };

    let handled = 0;
    let confirmed = 0;
    for (const job of jobs) {
      if (handled >= MAX_BATCH) break;
      if (job.mode !== 'submit') continue;
      for (const item of job.items || []) {
        if (handled >= MAX_BATCH) break;
        if (item.status !== 'need_confirm') continue;
        const state = item.autoConfirm;
        if (!state || state.status !== 'pending') continue;
        const account = store.getAccount(item.accountId);
        const platform = getPlatform(account ? account.platform : item.platform);
        if (platform && platform.publishingMode === 'manual') {
          patchState(job, item, { ...state, status: 'manual', nextAttemptAt: null, error: platform.publishingNotice });
          continue;
        }
        if ((state.nextAttemptAt || 0) > Date.now()) continue;

        const submittedAt = Date.parse(state.submittedAt);
        if (!Number.isFinite(submittedAt) || Date.now() - submittedAt > MAX_AGE_MS) {
          patchState(job, item, { ...state, status: 'exhausted', nextAttemptAt: null, error: '超过自动核验时限' });
          continue;
        }
        const acc = store.getAccount(item.accountId);
        if (!acc) {
          patchState(job, item, { ...state, status: 'exhausted', nextAttemptAt: null, error: '账号已删除' });
          continue;
        }

        handled += 1;
        const attempt = { ...state, attempts: (state.attempts || 0) + 1 };
        try {
          const claimed = new Set(
            jobs.flatMap((j) => (j.items || [])
              .filter((i) => i.accountId === acc.id && i !== item && i.publishedExtId)
              .map((i) => String(i.publishedExtId)))
          );
          const { content } = await (opts.lookup || lookup)(acc, attempt, claimed);
          if (!content) {
            failAttempt(job, item, attempt, '作品列表里还没出现本次内容（可能仍在审核）');
            continue;
          }
          const url = content.shareUrl || content.url || '';
          const r = confirmItem(job.id, item.accountId, {
            source: 'auto',
            platformStatus: 'success',
            message: '自动核验通过：作品列表已出现该内容' + (url ? '，链接已回填' : ''),
            stepName: '自动核验',
            stepDetail: '后台打开作品列表核对，唯一匹配到本次提交（发布时间 ' +
              (content.publishedAt || '未知') + '）' + (url ? ' · ' + url : ''),
            extra: {
              publishedExtId: String(content.extId),
              ...(url ? { shareUrl: url } : {}),
              autoConfirm: { ...attempt, status: 'saved', savedAt: new Date().toISOString(), nextAttemptAt: null, error: '' },
            },
          });
          if (!r.ok) {
            // 条目状态在核验期间被别人改过（例如人工先点了确认），保留现状即可
            patchState(job, item, { ...attempt, status: 'saved', nextAttemptAt: null, error: '' });
            continue;
          }
          confirmed += 1;
          store.addLog(item.accountId, 'auto-confirm',
            '自动核验通过，已自动确认发布' + (url ? '：' + url : ''), 'success');
          store.flush();
        } catch (e) {
          const permanent = !!(e && (e.permanent || /尚未接入作品采集/.test(e.message || '')));
          /* 「这一次没条件核验」和「核验了但没查到」是两件事：
           * 前者（e.retryable）不该吃重试预算——否则一次窗口占用就能把整条
           * 核验拖到 exhausted，把本可自动收口的条目推回人工。 */
          if (e && e.retryable && !permanent) {
            const message = String((e && e.message) || e).slice(0, 300);
            patchState(job, item, {
              ...state,
              attempts: state.attempts || 0,
              status: 'pending',
              error: message,
              nextAttemptAt: Date.now() + SKIP_RETRY_MS,
            });
            store.addLog(item.accountId, 'auto-confirm', '自动核验暂不可用，稍后重试（不计次数）：' + message, 'info');
            continue;
          }
          failAttempt(job, item, attempt, e && e.message ? e.message : String(e), permanent);
        }
      }
    }
    return { handled, confirmed };
  } finally {
    busy = false;
  }
}

function kick() {
  tick().catch((e) => console.error('[auto-confirm]', e && e.message));
}

function start() {
  if (timer) return;
  timer = setInterval(kick, 20000);
  if (timer.unref) timer.unref();
  kick();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

function isBusy() {
  return busy;
}

/** 前端/接口用：这个任务里还有几条在等自动核验 */
function pendingCount(job) {
  return ((job && job.items) || []).filter(
    (i) => i.status === 'need_confirm' && i.autoConfirm && i.autoConfirm.status === 'pending'
  ).length;
}

/**
 * 该平台是否具备"事后核验"的能力。
 * 没有作品采集适配器的平台（尚未接入 collect.js）不要在此处登记，
 * 否则只会攒出一堆注定失败的核验任务，把真实结论拖到超时才交回人工。
 */
function canVerify(platform) {
  if (getPlatform(platform)?.publishingMode === 'manual') return false;
  try {
    const { ADAPTERS } = require('./collect');
    const a = ADAPTERS[platform];
    return !!(a && Array.isArray(a.probes) && a.probes.length);
  } catch (e) {
    return false;
  }
}

module.exports = {
  register,
  canVerify,
  start,
  stop,
  kick,
  tick,
  isBusy,
  pendingCount,
  matchContent,
  titleMatches,
};
