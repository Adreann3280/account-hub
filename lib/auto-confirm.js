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
 * 打开平台「作品/内容列表」，拿真实数据判定到底发没发出去。
 * 判定本身不在这里 —— 在 lib/job-reconcile.js。这个文件只负责"什么时候查、查完怎么写"，
 * 因为核验结论有三个调用方（recheck 接口 / 后台轮询 / 重启恢复），
 * 结论口径只允许有一份实现。
 *
 * 关键变化：命中**不再**等于成功。平台列表里出现这条内容只说明提交成功，
 * 公不公开要看该条记录的状态字段（published / reviewing / submitted 分开写）。
 *
 * 只在 job.mode === 'submit' 且条目确实"点过发布"（引擎写了 item.autoConfirm）时工作。
 * fill / preview 模式永远不自动确认 —— 那两种模式引擎根本没有提交。
 */
const store = require('./store');
const { confirmItem } = require('./job-finalize');
const reconcileLib = require('./job-reconcile');
const { matchContent, titleMatches } = reconcileLib;

// 平台作品列表有延迟（审核/落库），前几次给得密一些，后面拉长
const RETRY_MS = [20000, 40000, 90000, 180000, 300000, 600000, 900000];
const MAX_ATTEMPTS = 7;
const MAX_BATCH = 3; // 单轮最多核验几个账号：一次 tick 不能长期占着浏览器
const MAX_AGE_MS = 6 * 60 * 60 * 1000; // 超过 6 小时的待确认不再自动核验
const FIRST_DELAY_MS = 8000; // 刚提交完先让平台落库，别一上来就打空
const SKIP_RETRY_MS = 60000; // 这一次"做不了"（不是内容没出现）时的重排间隔，不消耗重试次数
// 审核中条目的跟踪上限：审核会变，但跟踪不能无限开窗口，超过就交人工
const REVIEW_MAX_POLLS = 12;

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
  const expectedTexts = [...new Set((opts.expectedTexts || []).map(normalize).filter(Boolean))];
  // 没有标题就无从核验：宁可留在待确认，也不拿"随便一条新作品"顶替
  if (!expectedTexts.length && !item.publishedExtId && !item.publishReceipt?.publishId && !item.extId) return false;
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
        /* 待确认条目是主战场；已经收口为 success 但平台仍在审核的条目继续跟踪 ——
         * 审核结果会变（reviewing → published / rejected），一次就停止跟踪等于把
         * "审核中"当成终态展示。MAX_AGE_MS 仍然是硬上限。 */
        const trackable = item.status === 'need_confirm' ||
          (item.status === 'success' && ['success', 'reviewing', 'submitted', 'scheduled'].includes(item.platformStatus));
        if (!trackable) continue;
        const state = item.autoConfirm;
        if (!state || state.status !== 'pending') continue;
        const account = store.getAccount(item.accountId);
        if ((state.nextAttemptAt || 0) > Date.now()) continue;

        /* 跨链风控冷却：该平台刚撞过验证 / 限流时，回查也停下来。
         * 回查是「打开作品管理页读列表」，一次提交后最多 7 次，属于持续打点；
         * 冷却期内继续查只会让平台的风控评分继续累积。 */
        if (require('./platform-risk').blocked(account ? account.platform : item.platform).blocked) continue;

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
        /* 账号租约：后台核验也要和采集 / 发布 / 人工接管互斥。
         * 改造前这里只判"有没有正在跑的任务"，于是核验可以和采集同时开同一个 profile 的新页面。
         * 拿不到就跳过这一轮（下一轮 NAT 秒级再来），不排队等 —— 后台核验没有时效要求，
         * 它等在这里只会把账号环境占着，让真正要发布的任务拿不到。 */
        try {
          const r = await reconcileLib.reconcile(job.id, item.accountId, {
            lookup: opts.lookup,
            expectedTexts: attempt.expectedTexts,
            knownExtIds: attempt.knownExtIds,
            submittedAt: attempt.submittedAt,
            source: 'auto',
          });
          if (!r.ok) {
            failAttempt(job, item, attempt, r.error || '回查失败');
            continue;
          }
          if (r.action === 'blocked') {
            // 结构上没有作品列表适配：再查多少次都是同一个结论，一次即放弃
            failAttempt(job, item, attempt, r.message || '该平台未接入作品列表回查', true);
            continue;
          }
          if (r.action === 'unknown') {
            if (r.retryable) throw Object.assign(new Error(r.message || '查询暂不可用'), { retryable: true });
            failAttempt(job, item, attempt, r.message || '作品列表读取失败');
            continue;
          }
          if (r.action === 'pending') {
            // 列表读到了、但还没有这次的内容：平台落库/审核有延迟，按退避再查
            failAttempt(job, item, attempt, '作品列表里还没出现本次内容（可能仍在审核）');
            continue;
          }

          const content = r.content || {};
          const url = content.shareUrl || content.url || '';
          const extId = content.extId != null ? String(content.extId) : '';

          if (r.platformStatus === 'rejected') {
            // 平台明确拒绝：绝不能走 confirmItem（那会把"被拒"写成"成功"）
            failAttempt(job, item, attempt, r.message || '平台审核未通过', true);
            store.updateJobItem(job.id, item.accountId, {
              status: 'failed',
              executionStatus: 'failed',
              platformStatus: 'rejected',
              message: String(r.message || '平台审核未通过').slice(0, 300),
            });
            store.addLog(item.accountId, 'auto-confirm', '平台审核未通过，已标记失败：' + r.message, 'error');
            store.flush();
            continue;
          }

          const reviewing = ['reviewing', 'submitted', 'scheduled'].includes(r.platformStatus);
          const message = r.platformStatus === 'reviewing'
            ? '提交完成 · 平台审核中'
            : r.platformStatus === 'published'
              ? '已发布（作品列表已出现且状态公开）'
              : r.platformStatus === 'scheduled'
                ? '已定时（平台已接受排期，未到点不算已发布）'
                : '已提交，作品状态未明示公开';
          // 审核中保持 pending 继续跟踪：审核结果会变，一次就停止跟踪会把"审核中"当终态
          const poll = Number(state.reviewPolls || 0) + 1;
          const autoConfirmState = reviewing
            ? (poll > REVIEW_MAX_POLLS
              ? { ...attempt, status: 'exhausted', reviewPolls: poll, nextAttemptAt: null, error: '审核超过跟踪时限，交人工确认' }
              : { ...attempt, status: 'pending', reviewPolls: poll, error: '', nextAttemptAt: Date.now() + RETRY_MS[Math.min(poll - 1, RETRY_MS.length - 1)] })
            : { ...attempt, status: 'saved', savedAt: new Date().toISOString(), nextAttemptAt: null, error: '' };

          if (!item.shareLink) share.enqueue(job, item, attempt);
          if (require('./work-record').validUrl(url) && !['reviewing', 'scheduled'].includes(r.platformStatus) && Number(content.meta?.permission_code) !== 1) {
            share.persist(job, item, acc, { content, url }, item.shareLink || {});
          }
          const fact = {
            platformStatus: r.platformStatus,
            executionStatus: 'completed',
            message,
            ...(extId ? { publishedExtId: extId } : {}),
            ...(url ? { shareUrl: url } : {}),
          };
          const rr = confirmItem(job.id, item.accountId, {
            source: 'auto',
            platformStatus: r.platformStatus,
            message,
            stepName: '自动核验',
            stepDetail: '后台打开作品列表核对，唯一匹配到本次提交（发布时间 ' +
              (content.publishedAt || '未知') + (r.message ? ' · ' + r.message : '') + '）' + (url ? ' · ' + url : ''),
            extra: { ...fact, autoConfirm: autoConfirmState },
          });
          if (!rr.ok) {
            /* 条目在核验期间已被别人写过（人工先点了确认；或审核中条目再次回查 ——
             * 它现在 status=success，confirmItem 按设计拒绝二次收口）。
             * 只补平台事实，不覆盖已有的执行结论。 */
            store.updateJobItem(job.id, item.accountId, { ...fact, autoConfirm: autoConfirmState });
            store.flush();
            if (!reviewing) confirmed += 1;
            continue;
          }
          store.upsertContents(acc.id, acc.platform, [content], 'live');
          confirmed += 1;
          store.addLog(item.accountId, 'auto-confirm',
            (reviewing ? '自动核验：提交完成，平台审核中' : '自动核验通过，已自动确认发布') + (url ? '：' + url : ''),
            'success');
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
  return reconcileLib.canLookup(platform);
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
