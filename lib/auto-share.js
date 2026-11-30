'use strict';
// Post-publish work is persisted separately so retries never resubmit a video.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { accountDisplayName } = require('./account-name');
const ARCHIVE = path.join(store.DATA_DIR, 'share-links.json');
const RETRY_MS = [30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
let timer = null;
let busy = false;
const normalize = s => String(s || '').replace(/\s+/g, ' ').trim();
const validUrl = s => { try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; } };

function enqueue(job, item, opts = {}) {
  if (job.mode !== 'submit') return;
  if (item.shareLink && item.shareLink.status === 'saved') return;
  store.updateJobItem(job.id, item.accountId, {
    shareLink: { status: 'pending', attempts: 0, nextAttemptAt: Date.now(), submittedAt: opts.submittedAt,
      knownExtIds: opts.knownExtIds || [], expectedTexts: [...new Set((opts.expectedTexts || []).map(normalize).filter(Boolean))], error: '' },
  });
  store.flush();
}

function matchPublished(items, state, claimedIds = new Set()) {
  return require('./job-reconcile').matchContent(items, state, claimedIds);
}

async function resolve(acc, state, claimedIds) {
  const reconcile = require('./job-reconcile');
  const result = await reconcile.lookupPublished(acc, state, claimedIds);
  const content = result.content;
  if (!content) throw new Error('作品尚未出现在列表，或无法唯一确认本次作品');
  const status = reconcile.classifyContent(content).platformStatus;
  if (['rejected', 'scheduled', 'reviewing'].includes(status) || Number(content.meta?.permission_code) === 1) {
    throw new Error('作品尚未公开可分享（' + status + '）');
  }
  let url = content.shareUrl || content.url;
  if (acc.platform === 'channels' && !validUrl(url)) {
    const leaseApi = require('./account-lease');
    const lease = await leaseApi.acquire(acc.id, { owner: 'work-share:' + acc.id, waitMs: 0, ttlMs: 120000, reason: '取得作品分享链接' })
      .catch(e => { throw Object.assign(e, { retryable: true }); });
    try {
      const r = await require('./share').getShareLink(acc, { objectId: content.extId, objectNonce: content.nonceId, lease });
      if (!r.ok) throw Object.assign(new Error(r.reason || '平台暂未返回分享链接'), { retryable: !!(r.retryable || r.riskLimited) });
      url = r.shortUrl;
      if (r.objectNonce) content.nonceId = r.objectNonce;
    } finally { leaseApi.release(lease); }
  }
  if (!validUrl(url)) throw new Error('平台暂未返回有效的分享链接');
  return { content, url };
}

function persist(job, item, acc, result, state) {
  const { content, url } = result;
  if (!content || !content.extId || !validUrl(url)) throw new Error('分享链接结果无效');
  let archive = [];
  if (fs.existsSync(ARCHIVE)) {
    archive = JSON.parse(fs.readFileSync(ARCHIVE, 'utf8'));
    if (!Array.isArray(archive)) throw new Error('本地分享链接文件格式错误');
  }
  const savedAt = new Date().toISOString();
  const record = { jobId: job.id, accountId: acc.id, accountName: accountDisplayName(acc), platform: acc.platform,
    extId: String(content.extId), title: content.title, shareUrl: url, publishedAt: content.publishedAt, savedAt };
  const index = archive.findIndex(r => r.jobId === job.id && r.accountId === acc.id);
  if (index < 0) archive.push(record); else archive[index] = record;
  fs.mkdirSync(store.DATA_DIR, { recursive: true });
  fs.writeFileSync(ARCHIVE + '.tmp', JSON.stringify(archive, null, 2), 'utf8');
  fs.renameSync(ARCHIVE + '.tmp', ARCHIVE);
  store.upsertContents(acc.id, acc.platform, [Object.assign({}, content, { shareUrl: url })], 'live');
  store.updateJobItem(job.id, item.accountId, { shareUrl: url, publishedExtId: String(content.extId),
    shareLink: Object.assign({}, state, { status: 'saved', savedAt, error: '', nextAttemptAt: null, localFile: ARCHIVE }) });
  store.addLog(acc.id, 'auto-share', '发布后自动保存分享链接：' + url, 'success');
  store.flush();
}

async function tick(opts = {}) {
  if (busy) return;
  busy = true;
  try {
    const jobs = store.load().jobs || [];
    // Do not move an account's browser while a distribution is executing.
    if (jobs.some(j => j.status === 'running')) return;
    // 自动核验同样会开账号浏览器，两边串行，避免抢同一个 profile
    if (require('./auto-confirm').isBusy()) return;
    for (const job of jobs) {
      for (const item of job.items || []) {
        const state = item.shareLink;
        if (!state || !['pending', 'retrying'].includes(state.status)) continue;
        const acc = store.getAccount(item.accountId);
        if (item.status !== 'success' || state.nextAttemptAt > Date.now()) continue;
        if (['reviewing', 'scheduled', 'rejected'].includes(item.platformStatus)) continue;
        if (!acc) {
          store.updateJobItem(job.id, item.accountId, { shareLink: { ...state, status: 'failed', error: '账号已删除' } });
          continue;
        }
        /* 跨链风控冷却：该平台在验证 / 限流冷却期内，取分享链接也要停 */
        if (require('./platform-risk').blocked(acc.platform).blocked) continue;
        const next = { ...state, ...require('./job-reconcile').stateOfItem(job, item, state), attempts: state.attempts + 1 };
        try {
          const claimed = new Set(jobs.flatMap(j => (j.items || []).filter(i => i.accountId === acc.id && i !== item && i.publishedExtId).map(i => String(i.publishedExtId))));
          const result = validUrl(item.shareUrl) && item.publishedExtId && item.platformStatus === 'published'
            ? { content: { extId: item.publishedExtId, title: job.content?.title || '', publishedAt: state.submittedAt }, url: item.shareUrl }
            : await (opts.resolve || resolve)(acc, next, claimed);
          persist(job, item, acc, result, next);
        } catch (e) {
          const exhausted = !e.retryable && (e.permanent || next.attempts >= 24);
          if (e.retryable) next.attempts = state.attempts;
          const error = String(e.message || e).slice(0, 300);
          store.updateJobItem(job.id, item.accountId, { shareLink: { ...next,
            status: exhausted ? 'failed' : 'retrying', error,
            nextAttemptAt: exhausted ? null : Date.now() + RETRY_MS[Math.min(next.attempts - 1, RETRY_MS.length - 1)] } });
          store.addLog(acc.id, 'auto-share', (exhausted ? '分享链接自动获取已停止：' : '分享链接待后台重试：') + error, exhausted ? 'error' : 'info');
          store.flush();
        }
      }
    }
  } finally { busy = false; }
}
function kick() { tick().catch(e => console.error('[auto-share]', e.message)); }
function start() { if (!timer) { timer = setInterval(kick, 30000); timer.unref(); kick(); } }
function stop() { if (timer) clearInterval(timer); timer = null; }
function isBusy() { return busy; }
module.exports = { enqueue, persist, tick, start, stop, kick, isBusy, matchPublished, ARCHIVE };
