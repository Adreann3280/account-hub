'use strict';

/**
 * 上传 / 发布槽位队列。
 *
 * 除了「同一账号的操作保序」之外，还按 **platform** 串行：
 * 同一任务里选中 6 个视频号时，旧实现只按 accountId 去重，于是 6 个号会排着队
 * 把同一份视频接连传上去 —— 同平台多号同 IP 同素材，是最容易被聚成一簇的形态。
 * 加上 platform 维度后，同平台一次只跑一个；不同平台仍然可以并行，吞吐损失有限。
 *
 * platform 参数可选：不传时退化成原来的「只按账号去重」，保证旧调用与测试不受影响。
 */
function createUploadQueue(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid upload concurrency');
  const pending = [];
  const activeAccounts = new Set();
  const activePlatforms = new Set();

  function pump() {
    while (activeAccounts.size < limit) {
      const index = pending.findIndex(task =>
        !activeAccounts.has(task.accountId) &&
        !(task.platform && activePlatforms.has(task.platform)));
      if (index < 0) return;
      const task = pending.splice(index, 1)[0];
      activeAccounts.add(task.accountId);
      if (task.platform) activePlatforms.add(task.platform);
      const finish = (ok, result) => {
        activeAccounts.delete(task.accountId);
        if (task.platform) activePlatforms.delete(task.platform);
        pump();
        if (ok) task.resolve(result);
        else task.reject(result);
      };
      Promise.resolve().then(task.run).then(value => finish(true, value), error => finish(false, error));
    }
  }

  return (accountId, run, platform) => new Promise((resolve, reject) => {
    pending.push({ accountId, run, platform: platform || '', resolve, reject });
    pump();
  });
}

const configured = Number(process.env.AH_VIDEO_UPLOAD_CONCURRENCY);
const concurrency = Number.isInteger(configured) && configured >= 1 && configured <= 6 ? configured : 3;
const enqueue = createUploadQueue(concurrency);

module.exports = { createUploadQueue, enqueue, concurrency };
