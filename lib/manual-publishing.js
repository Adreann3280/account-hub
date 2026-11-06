'use strict';

// Run before schedulers start. Old queued jobs must obey the current publishing
// policy, including records created before manual publishing was introduced.
function reconcile(deps = {}) {
  const store = deps.store || require('./store');
  const getPlatform = deps.getPlatform || require('./platforms').getPlatform;
  const active = new Set(['pending', 'queued', 'running', 'scheduled']);
  const result = { jobs: 0, items: 0, backgroundTasks: 0 };
  const now = new Date().toISOString();

  for (const job of store.load().jobs || []) {
    let changed = false;
    for (const item of job.items || []) {
      const acc = store.getAccount(item.accountId);
      // Honor both the stored destination and today's account platform. A
      // deleted/changed account must not revive an old automated XHS task.
      const platform = [acc && acc.platform, item.platform].map(getPlatform)
        .find(value => value && value.publishingMode === 'manual');
      if (!platform) continue;
      const notice = platform.publishingNotice || '请在官方平台手动上传、填写并发布';
      const patch = {};
      if (active.has(item.status)) {
        Object.assign(patch, {
          status: 'need_confirm', manualPublishing: true, autoConfirm: null,
          message: notice,
          steps: (item.steps || []).concat([{
            name: '切换人工发布', ok: true,
            detail: '已停止旧任务的自动上传、填写及提交。' + notice,
          }]),
        });
      } else if (item.autoConfirm && item.autoConfirm.status === 'pending') {
        patch.autoConfirm = { ...item.autoConfirm, status: 'manual', nextAttemptAt: null, error: notice };
        if (item.status === 'need_confirm') {
          patch.manualPublishing = true;
          patch.message = notice;
        }
        result.backgroundTasks++;
      }
      if (item.shareLink && ['pending', 'retrying'].includes(item.shareLink.status)) {
        patch.shareLink = { ...item.shareLink, status: 'manual', nextAttemptAt: null, error: notice };
        result.backgroundTasks++;
      }
      if (!Object.keys(patch).length) continue;
      store.updateJobItem(job.id, item.accountId, patch);
      result.items++;
      changed = true;
    }
    if (!changed) continue;
    if (active.has(job.status) && !(job.items || []).some(item => active.has(item.status))) {
      store.updateJob(job.id, { status: 'finished', finishedAt: now, error: null });
    }
    result.jobs++;
  }
  if (result.jobs) store.flush();
  return result;
}

module.exports = { reconcile };
