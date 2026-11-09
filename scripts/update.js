'use strict';
const { updater } = require('../lib/updates');
console.log('检查服务状态、工作区和稳定版本；本命令不会重置本地修改或复制数据目录。');
updater.apply().then(status => {
  console.log(status.updated ? '已更新到 v' + status.installedVersion + '，依赖已安装。请执行 npm start。' : '无需更新，当前版本：v' + status.currentVersion);
}).catch(error => { console.error('[' + (error.code || 'UPDATE_FAILED') + '] ' + error.message); process.exitCode = 1; });
