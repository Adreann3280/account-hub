'use strict';
// Post-publish work is persisted separately so retries never resubmit a video.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { getPlatform } = require('./platforms');
const { accountDisplayName } = require('./account-name');
const ARCHIVE = path.join(store.DATA_DIR, 'share-links.json');
const RETRY_MS = [30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
let timer = null;
let busy = false;
const normalize = s => String(s || '').replace(/\s+/g, ' ').trim();
const validUrl = s => { try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; } };

function manualPlatformOf(item, acc) {
  return [acc && acc.platform, item && item.platform].map(getPlatform)
    .find(platform => platform && platform.publishingMode === 'manual');
}

function enqueue(job, item, opts) {
  if (manualPlatformOf(item, store.getAccount(item.accountId))) return;
  if (job.mode !== 'submit' || (job.contentType || (job.content || {}).contentType || 'video') !== 'video') return;
  if (item.shareLink && item.shareLink.status === 'saved') return;
  store.updateJobItem(job.id, item.accountId, {
    shareLink: { status: 'pending', attempts: 0, nextAttemptAt: Date.now(), submittedAt: opts.submittedAt,
      knownExtIds: opts.knownExtIds || [], expectedTexts: [...new Set((opts.expectedTexts || []).map(normalize).filter(Boolean))], error: '' },
  });
  store.flush();
}

function matchPublished(items, state, claimedIds = new Set()) {
  const start = Date.parse(state.submittedAt);
  if (!Number.isFinite(start)) return null;
  const matches = items.filter(c => {
    const time = Date.parse(c.publishedAt);
    return c.extId && !claimedIds.has(String(c.extId)) && !(state.knownExtIds || []).includes(String(c.extId)) && Number.isFinite(time) && time >= start - 2000 && time <= Date.now() + 120000 &&
      state.expectedTexts.includes(normalize(c.title));
  });
  // Ambiguous matches are never silently resolved to the first/most recent post.
  const unique = [...new Map(matches.map(c => [String(c.extId), c])).values()];
  return unique.length === 1 ? unique[0] : null;
}

async function resolve(acc, state, claimedIds) {
  const browser = require('./browser');
  const { ADAPTERS, probe } = require('./collect');
  const adapter = ADAPTERS[acc.platform];
  if (!adapter) throw new Error('该平台尚未接入作品采集');
  const platform = getPlatform(acc.platform);
  const opened = await browser.open(acc, { headless: true, newPage: true,
    navigateIfReused: false, url: platform.homeUrl });
  try {
    let content = null;
    for (const p of adapter.probes || []) {
      const r = await probe(opened.context, p, platform).catch(e => ({ ok: false, reason: e.message }));
      if (r.ok) content = matchPublished(r.items || [], state, claimedIds);
      if (content) break;
    }
    if (!content) throw new Error('作品尚未出现在列表、仍在审核，或无法唯一确认本次作品');
    let url = content.shareUrl || content.url;
    if (acc.platform === 'channels') {
      const r = await require('./share').getShareLink(acc, { objectId: content.extId, objectNonce: content.nonceId });
      if (!r.ok) throw new Error(r.reason || '平台暂未返回分享链接');
      url = r.shortUrl;
      if (r.objectNonce) content.nonceId = r.objectNonce;
    }
    if (!validUrl(url)) throw new Error('平台暂未返回有效的分享链接');
    return { content, url };
  } finally {
    // Keep the captured handles: opening an interactive window may replace the
    // account's headless session while a request is still awaiting its response.
    if (opened.page) await opened.page.close().catch(() => {});
    if (!opened.reused && opened.context.pages().length === 0) {
      await opened.context.close().catch(() => {});
    }
  }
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
        const manualPlatform = manualPlatformOf(item, acc);
        if (manualPlatform) {
          store.updateJobItem(job.id, item.accountId, { shareLink: { ...state,
            status: 'manual', nextAttemptAt: null, error: manualPlatform.publishingNotice || '请在官方平台手动处理' } });
          store.flush();
          continue;
        }
        if (item.status !== 'success' || state.nextAttemptAt > Date.now()) continue;
        if (!acc) {
          store.updateJobItem(job.id, item.accountId, { shareLink: { ...state, status: 'failed', error: '账号已删除' } });
          continue;
        }
        const next = { ...state, attempts: state.attempts + 1 };
        try {
          const claimed = new Set(jobs.flatMap(j => (j.items || []).filter(i => i.accountId === acc.id && i !== item && i.publishedExtId).map(i => String(i.publishedExtId))));
          const result = await (opts.resolve || resolve)(acc, next, claimed);
          persist(job, item, acc, result, next);
        } catch (e) {
          const exhausted = next.attempts >= 24;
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
module.exports = { enqueue, tick, start, stop, kick, isBusy, matchPublished, ARCHIVE };
