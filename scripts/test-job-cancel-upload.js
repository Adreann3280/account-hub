'use strict';
/* 上传环节的终止验证：刷新终止到底能不能拦住「开浏览器 / 传视频」，以及正在传的那一条会变成什么状态。
 *
 * 为什么单独一个文件：这条链路的证据是「引擎在取消之后还做了什么」——
 *   ① 派发前就被终止的任务：一次浏览器都不该开，视频一个字节都不该上传；
 *   ② 正在上传时被终止：条目必须停在「已终止」，不能被收尾时的 failed 覆盖，也不许重头再传一遍；
 *   ③ 终止后重试（/api/jobs/:id/retry 会 clear 掉停止标志）：必须能重新上传，而不是永远发不出去。
 * 用的是 test-distribute-continuation.js 里那套「全部依赖都是桩」的引擎夹具（module.exports.engineFixture），
 * 不会真的打开账号环境，也不会上传任何真实内容。
 */
const assert = require('node:assert/strict');
const { engineFixture } = require('./test-distribute-continuation');
const jobCancel = require('../lib/job-cancel');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, what, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('等待超时：' + what);
}
/* 玩法与 lib/store.js 一样的最小任务仓库：取消要能落到某一条上 */
function storeOf(job) {
  return {
    DATA_DIR: 'fixture',
    getJob: (id) => (id === job.id ? job : null),
    updateJob: (id, patch) => Object.assign(job, patch),
    updateJobItem: (id, accountId, patch) => {
      const item = job.items.find((it) => it.accountId === accountId);
      if (!item) return null;
      Object.assign(item, patch);
      return item;
    },
  };
}

(async () => {
  /* ① 派发前就被终止：三套引擎都不许再开浏览器、不许上传 */
  for (const file of ['lib/publish.js', 'lib/publish-image.js', 'lib/publish-article.js']) {
    const uploads = [];
    const f = engineFixture(file, {
      uploadFiles: async (_locator, files) => { uploads.push(files); },
    });
    const job = f.create('stopped-before-dispatch', 'fill');
    jobCancel.cancelJob(storeOf(job), job, { force: true, reason: '刷新' });
    assert.equal(job.status, 'cancelled', file + '：终止后任务状态应是已终止');
    await f.run(job.id);
    assert.equal(f.opened.length, 0, file + '：已经终止的任务不许再开浏览器');
    assert.equal(uploads.length, 0, file + '：已经终止的任务不许上传素材');
    assert.equal(job.status, 'cancelled', file + '：收尾不许把「已终止」改写成 finished/failed');
    assert.equal(job.items[0].status, 'cancelled', file + '：条目应保持已终止');
    console.log('PASS dispatch:', file, '（终止后不开浏览器、不上传，终态不被改写）');
  }

  /* ② 正在上传时被终止：停在「已终止」，不重传，不被 failed 覆盖 */
  let releaseUpload = null;
  let uploadStarted = false;
  let uploadAttempts = 0;
  const mid = engineFixture('lib/publish.js', {
    uploadFiles: async () => {
      uploadAttempts += 1;
      uploadStarted = true;
      await new Promise((resolve) => { releaseUpload = resolve; });
    },
    // 取消之后，浏览器动作会被 task-control 的中断信号掐断 —— 用这个桩模拟那一刀
    waitForUploadComplete: async () => {
      throw Object.assign(new Error('该账号已转为人工接管，自动操作已停止'), { name: 'AbortError' });
    },
  });
  const running = mid.create('cancel-while-uploading', 'fill');
  const execute = mid.run(running.id);
  await waitFor(() => uploadStarted, '开始上传');
  jobCancel.cancelJob(storeOf(running), running, { force: true, reason: '刷新' });
  releaseUpload();
  await execute;

  assert.equal(uploadAttempts, 1, '终止之后不许重头再传一遍：' + uploadAttempts);
  assert.equal(running.items[0].status, 'cancelled', '正在上传的这条要停在「已终止」：' + JSON.stringify(running.items[0]));
  assert.equal(running.items[0].executionStatus, 'cancelled', '执行状态也要是已取消');
  assert.match(String(running.items[0].message), /已终止/, '要留一句人能看懂的话：' + running.items[0].message);
  assert.equal(running.status, 'cancelled', '任务终态不许被收尾改写成 finished/failed：' + running.status);
  console.log('PASS upload:', 'lib/publish.js', '（上传中被终止 → 条目停在已终止，不重传，终态不被覆盖）');

  /* ③ 终止之后重试：clear 掉停止标志就得能重新上传 */
  let reattempts = 0;
  const again = engineFixture('lib/publish.js', { uploadFiles: async () => { reattempts += 1; } });
  const job = again.create('retry-after-cancel', 'fill');
  jobCancel.cancelJob(storeOf(job), job, { force: true, reason: '刷新' });
  await again.run(job.id);
  assert.equal(reattempts, 0, '终止状态下不该上传');
  assert.equal(again.opened.length, 0);
  /* 重试路由做的那一步：清掉进程内的停止标志，条目回到 pending */
  jobCancel.clear(job.id);
  job.status = 'pending';
  job.finishedAt = null;
  job.cancelledAt = null;
  job.cancelReason = null;
  job.items[0].status = 'pending';
  job.items[0].executionStatus = 'queued';
  await again.run(job.id);
  assert.equal(again.opened.length, 1, '清除停止标志后必须能重新开浏览器');
  assert.equal(reattempts, 1, '清除停止标志后必须能把视频重新传一遍');
  console.log('PASS retry:', '（刷新终止过的任务，重试后可以重新上传）');

  console.log('PASS: 刷新终止与「上传」这条链路的完整校验（派发拦截 / 上传中断 / 重试复跑）。');
})().catch((error) => { console.error(error); process.exitCode = 1; });
