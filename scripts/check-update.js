'use strict';
const { updater } = require('../lib/updates');
updater.check().then(status => {
  console.log('当前版本：v' + status.currentVersion + '；最新版本：v' + status.latestVersion);
  console.log(status.updateAvailable ? '有可用更新。停止服务后执行 npm run update，成功后执行 npm start。' : '当前已是最新稳定版本或更新的开发版本。');
  console.log('发布说明：' + status.releaseUrl);
}).catch(error => { console.error('[' + (error.code || 'UPDATE_FAILED') + '] ' + error.message); process.exitCode = 1; });
