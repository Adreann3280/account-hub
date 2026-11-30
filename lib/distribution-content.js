'use strict';

const path = require('node:path');
const { adapt } = require('./adapt');
const { parseTopics } = require('./publish-common');
const coverResolve = require('../public/cover-resolve');

const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const hasJob = (row, jobId) => row.distributionJobId === jobId || (row.distributionJobIds || []).includes(jobId);

function jobContent(job, platform, uploadDir) {
  const content = job.content || {};
  const override = content.overrides && content.overrides[platform] || {};
  const rules = { ...override };
  delete rules.title;
  delete rules.desc;
  delete rules.topics;
  const overrideTopics = parseTopics(override.topics);
  const title = String(override.title || '').trim() || content.title || job.title || '';
  const adapted = adapt({
    title,
    desc: String(override.desc || '').trim() || content.desc || '',
    topics: overrideTopics.length ? overrideTopics : content.topics || [],
  }, platform, rules);
  // 微博的封面位跟视频画幅走，所以要连 content.video 一起交给解析器
  const cover = content.covers ? coverResolve.resolve(content.covers, platform, content.coverRoute || {}, content.video).cover : content.cover;
  let coverUrl = cover && cover.url || '';
  if (!coverUrl && cover && typeof cover.path === 'string') {
    const relative = path.relative(uploadDir, cover.path);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      coverUrl = '/uploads/' + relative.split(path.sep).map(encodeURIComponent).join('/');
    }
  }
  return { title: adapted.title || title, desc: adapted.desc, cover: coverUrl };
}

function samePublication(local, collected) {
  if (!normalize(local.title) || normalize(local.title) !== normalize(collected.title)) return false;
  const published = Date.parse(collected.publishedAt);
  const start = Date.parse(local.publishedAt || local.uploadedAt);
  if (!Number.isFinite(published) || !Number.isFinite(start)) return false;
  // A title by itself cannot identify a work. Allow delayed manual publication,
  // but never let an old same-title work consume a freshly uploaded record.
  const after = local.publishedAt ? 120000 : 6 * 3600000;
  return published >= start - 120000 && published <= start + after;
}

function findCollectedMatch(contents, accountId, platform, incoming, batch) {
  const candidates = contents.filter(row => row.accountId === accountId && row.platform === platform &&
    row.source === 'distribution' && !row.extId && samePublication(row, incoming));
  if (candidates.length !== 1) return null;
  const candidate = candidates[0];
  const matchingIds = new Set(batch.filter(item => samePublication(candidate, item))
    .map(item => String(item.extId || item.title)));
  return matchingIds.size === 1 ? candidate : null;
}

/** Updates only local registration fields. Collected IDs, metrics and evidence win. */
function registerContent(contents, job, item, account, { now, makeId, uploadDir }) {
  if (!account || job.mode === 'preview' ||
      (job.contentType || job.content && job.content.contentType || 'video') !== 'video') return false;
  const completed = item.status === 'success';
  const confirmed = completed && (job.mode === 'submit' || ['manual', 'auto'].includes(item.confirmSource) ||
    ['published', 'reviewing', 'submitted', 'scheduled', 'success'].includes(item.platformStatus));
  let row = contents.find(value => value.accountId === account.id && hasJob(value, job.id));
  if (item.syncFromAccountId ? !confirmed : item.videoUpload !== 'ready' && !completed && !row) return false;

  const metadata = jobContent(job, account.platform, uploadDir);
  const extId = completed ? String(item.publishedExtId || item.extId || '') : '';
  const publishedAt = validDate(item.publishedAt) || validDate(item.autoConfirm && item.autoConfirm.submittedAt) ||
    validDate(item.syncSubmittedAt) || validDate(item.syncSubmitAttemptedAt) || validDate(item.confirmedAt) ||
    validDate(item.at) || validDate(job.finishedAt) || validDate(job.createdAt);
  const draft = { ...metadata, publishedAt: confirmed ? publishedAt : null,
    uploadedAt: row && row.uploadedAt || validDate(item.uploadedAt) || validDate(item.at) || validDate(job.createdAt) || now };

  let observed = extId && contents.find(value => value.accountId === account.id && value.platform === account.platform && value.extId === extId);
  if (!observed && confirmed && !extId) {
    const candidates = contents.filter(value => value.accountId === account.id && value.platform === account.platform &&
      value.source !== 'demo' && value.source !== 'distribution' && value.extId &&
      (!value.distributionJobId || hasJob(value, job.id)) && samePublication(draft, value));
    if (candidates.length === 1) observed = candidates[0];
  }
  // Refresh tombstones suppress stale task evidence. Only a later real
  // collection can restore the association without inventing another row.
  if (item.contentRemovedAt && (!observed || observed.source !== 'live')) return false;
  if (observed && observed !== row) {
    if (row) contents.splice(contents.indexOf(row), 1);
    row = observed;
  }
  if (!row) {
    row = { id: makeId(), accountId: account.id, platform: account.platform,
      extId, source: 'distribution', stats: {}, collectedAt: null, url: '',
      ...draft };
    contents.push(row);
  }

  const patch = {
    distributionJobId: row.distributionJobId || job.id,
    distributionJobIds: [...new Set([...(row.distributionJobIds || []), row.distributionJobId, job.id].filter(Boolean))],
    contentType: 'video',
    uploadedAt: row.uploadedAt || draft.uploadedAt,
  };
  if (item.syncFromAccountId) patch.syncFromAccountId = item.syncFromAccountId;
  if (row.source === 'distribution') {
    let publicationStatus = 'uploaded';
    /* 只把真正公开可见的算 published。改造前是「不是 reviewing 就算 published」，
     * 于是"页面说发布成功、但拿不到作品记录"（现在的 submitted）会在内容库和导出报表里
     * 变成一条已发布作品 —— 一条没有平台证据的成功记录。
     * 映射集中在 job-status.publicationStatusOf，四值口径只写一处。 */
    if (confirmed) publicationStatus = require('./job-status').publicationStatusOf(item.platformStatus, { hasWorkId: !!extId });
    else if (item.status === 'failed') publicationStatus = 'failed';
    Object.assign(patch, metadata, {
      publicationStatus,
      publishedAt: row.publishedAt || (confirmed ? publishedAt : null),
      extId: extId || row.extId || '',
    });
  } else {
    patch.publicationStatus = row.publicationStatus === 'reviewing' ? 'reviewing' : 'published';
    if (!row.desc) patch.desc = metadata.desc;
  }
  if (item.shareUrl && !row.shareUrl) patch.shareUrl = item.shareUrl;
  if (item.shareUrl && !row.url) patch.url = item.shareUrl;
  const changed = Object.keys(patch).some(key => JSON.stringify(row[key]) !== JSON.stringify(patch[key]));
  Object.assign(row, patch);
  return changed;
}

module.exports = { registerContent, findCollectedMatch, samePublication };
