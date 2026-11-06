'use strict';

// All video jobs share these slots; one account keeps its operations in order.
function createUploadQueue(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid upload concurrency');
  const pending = [];
  const activeAccounts = new Set();

  function pump() {
    while (activeAccounts.size < limit) {
      const index = pending.findIndex(task => !activeAccounts.has(task.accountId));
      if (index < 0) return;
      const task = pending.splice(index, 1)[0];
      activeAccounts.add(task.accountId);
      const finish = (ok, result) => {
        activeAccounts.delete(task.accountId);
        pump();
        if (ok) task.resolve(result);
        else task.reject(result);
      };
      Promise.resolve().then(task.run).then(value => finish(true, value), error => finish(false, error));
    }
  }

  return (accountId, run) => new Promise((resolve, reject) => {
    pending.push({ accountId, run, resolve, reject });
    pump();
  });
}

const configured = Number(process.env.AH_VIDEO_UPLOAD_CONCURRENCY);
const concurrency = Number.isInteger(configured) && configured >= 1 && configured <= 6 ? configured : 3;
const enqueue = createUploadQueue(concurrency);

module.exports = { createUploadQueue, enqueue, concurrency };
