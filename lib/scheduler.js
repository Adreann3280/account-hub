'use strict';
/**
 * 定时发布调度器
 *
 * 职责很窄：每隔一段时间看一眼 store 里有没有"到点的 scheduled 任务"，
 * 有就把它推给 publish.runJob 真正执行。
 *
 * 设计约束（为什么这么写）：
 *   1. 懒加载 publish：publish -> browser -> playwright-core 这条链很重，
 *      而且 publish 也 require 了本模块可能依赖的 store，顶部硬引用容易踩循环依赖。
 *      所以只在真正要跑任务时才 require('./publish')。
 *   2. 定时任务逐个执行；视频任务内部按共享并发上限处理多个账号。
 *   3. 先抢占再执行：先把 status 从 scheduled 改成 pending 再 await，
 *      这样即使 tick 被重复触发（两次 interval 撞在一起），也不会把同一个任务跑两次。
 *   4. 单个任务异常绝不上抛：一个任务炸了只记它自己失败，整批继续。
 *   5. 定时器 unref：调度器不该成为"进程退不出去"的理由（尤其是脚本/测试里）。
 */

const store = require('./store');

const DEFAULT_INTERVAL_MS = 30000;

let timer = null;
let running = false; // tick 是否正在执行（防重入）

/**
 * 跑一轮：捞出所有到点任务，逐个执行。
 * @param {{runner?: Function}} [opts] runner 可注入（测试用假的，生产用 publish.runJob）
 * @returns {Promise<{picked:number, ok:number, failed:number}>}
 */
async function tick(opts = {}) {
  const runner = opts && opts.runner;
  const result = { picked: 0, ok: 0, failed: 0 };

  // 防重入：上一轮还没跑完（浏览器很慢）就不再开新一轮，否则任务会叠着跑
  if (running) return result;
  running = true;

  try {
    let due = [];
    try {
      due = store.listDueJobs(new Date());
    } catch (e) {
      // 库读取异常（例如数据文件正在被外部改写）不该让调度器停摆
      console.error('[scheduler] 读取待执行任务失败：', e && e.message ? e.message : e);
      return result;
    }

    result.picked = due.length;
    if (!due.length) return result;

    store.addLog(null, 'schedule', '定时发布触发 ' + due.length + ' 个任务', 'info');

    for (const job of due) {
      // 抢占：先落成 pending，runJob 只处理 status === 'pending' 的条目
      store.updateJob(job.id, { status: 'pending' });
      try {
        const type = job.contentType || (job.content && job.content.contentType) || 'video';
        const fn = runner || (type === 'imageText' ? require('./publish-image').runImageJob
          : type === 'article' ? require('./publish-article').runArticleJob : require('./publish').runJob);
        /* breakAt 在建任务时就存到任务上了：定时任务跑的时候请求早已结束，
         * 不从这里透传就等于"选了停在点发布前，到点却自己点了发布"。 */
        await fn(job.id, { breakAt: job.breakAt });
        result.ok++;
      } catch (e) {
        result.failed++;
        const msg = e && e.message ? e.message : String(e);
        store.updateJob(job.id, { status: 'failed', error: msg });
        store.addLog(null, 'schedule', '定时任务「' + (job.title || job.id) + '」执行失败：' + msg, 'error');
      }
    }

    return result;
  } finally {
    running = false;
  }
}

/**
 * 启动轮询。幂等：已在跑就直接返回 false。
 * 启动时立刻 tick 一次，把"启动前就该发、但进程没活着"的任务捞起来。
 * @param {{intervalMs?: number, runner?: Function}} [opts]
 * @returns {boolean} 是否真的启动了
 */
function start(opts = {}) {
  const intervalMs = Number(opts && opts.intervalMs) > 0 ? Number(opts.intervalMs) : DEFAULT_INTERVAL_MS;
  const runner = opts && opts.runner;

  if (timer) return false;

  timer = setInterval(() => {
    tick({ runner }).catch((e) => {
      console.error('[scheduler] tick 异常：', e && e.message ? e.message : e);
    });
  }, intervalMs);
  // 不阻塞进程退出（CLI 脚本、测试里尤其重要）
  if (typeof timer.unref === 'function') timer.unref();

  // 立即补一次；失败也不能让 start 抛出去
  tick({ runner }).catch((e) => {
    console.error('[scheduler] 首次 tick 异常：', e && e.message ? e.message : e);
  });

  return true;
}

/** 停止轮询，返回是否真的停了 */
function stop() {
  if (!timer) return false;
  clearInterval(timer);
  timer = null;
  return true;
}

/** 定时器是否在跑 */
function isRunning() {
  return !!timer;
}

module.exports = { start, stop, tick, isRunning };
