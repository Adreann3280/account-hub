'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
let active = 0;
if (isMainThread) {
  module.exports = { convertWord(buffer, filename) {
    if (active >= 2) return Promise.reject(Object.assign(new Error('已有文档正在识别，请稍后重试'), { status: 429 }));
    active++;
    return new Promise((resolve, reject) => {
      let settled = false, timer;
      let worker;
      try { worker = new Worker(__filename, { workerData: { buffer, filename },
        resourceLimits: { maxOldGenerationSizeMb: 384, stackSizeMb: 4 } }); }
      catch (error) { active--; reject(error); return; }
      const finish = (error, result) => {
        if (settled) return; settled = true; clearTimeout(timer);
        worker.terminate().catch(() => {});
        if (error) reject(error); else resolve(result);
      };
      worker.once('message', message => finish(message.error ? Object.assign(new Error(message.error),
        { code: message.code, status: message.status || 422 }) : null, message.result));
      worker.once('error', error => finish(Object.assign(new Error('Word识别失败，请检查文档格式或减少内容后重试'), { status: 422, cause: error })));
      worker.once('exit', code => {
        active--;
        if (!settled) finish(Object.assign(new Error('Word识别进程提前结束：' + code), { status: 422 }));
      });
      timer = setTimeout(() => finish(Object.assign(new Error('Word识别超时，请减少图片或拆分文档后重试'), { status: 422 })), 15000);
    });
  } };
} else {
  require('./word-import').importWord(Buffer.from(workerData.buffer), { filename: workerData.filename })
    .then(result => parentPort.postMessage({ result }))
    .catch(error => parentPort.postMessage({ error: error.message, code: error.code, status: error.status }));
}
