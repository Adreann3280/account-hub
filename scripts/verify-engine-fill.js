'use strict';
/**
 * 端到端演练：用真实引擎（lib/publish.js）跑 fill 模式，只填不发布。
 * 目的：验证 runItem 的完整链路 —— 视频上传校验、编辑区等待、标题写入、无正文框的跳过。
 *
 * 用法：node scripts/verify-engine-fill.js [platformId ...]
 */
const path = require('path');
const fs = require('fs');
const store = require('./../lib/store');
const { runJob } = require('../lib/publish');
const { getPlatform } = require('../lib/platforms');

const VIDEO = path.join(__dirname, '..', 'data', 'uploads', '1793683137207-ef15bf0c.mp4');
const OUT = path.join(__dirname, '..', 'data', 'verify');

(async () => {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['toutiao'];
  const now = new Date().toISOString();
  for (const pid of ids) {
    const platform = getPlatform(pid);
    const acc = store.listAccounts().find((a) => a.platform === pid);
    if (!acc) { console.log(pid + ' 无账号'); continue; }
    const content = {
      title: '星车场 · 多平台导入链路回归',
      desc: '这是用于验证标题/封面/视频导入链路的测试内容，不会点击发布。',
      topics: ['汽车', '评测'],
      contentType: 'video',
      video: { path: VIDEO, name: path.basename(VIDEO), sizeMB: (fs.statSync(VIDEO).size / 1048576).toFixed(2) },
      cover: null,
      images: [],
      overrides: {},
    };
    const job = store.createJob({
      title: content.title,
      mode: 'fill',
      status: 'pending',
      contentType: 'video',
      content,
      items: [{
        accountId: acc.id,
        accountName: acc.nickname,
        platform: acc.platform,
        platformName: platform.name,
        status: 'pending',
        message: '等待执行',
        steps: [],
        at: now,
      }],
    });
    console.log('\n================ ' + pid + ' · job ' + job.id + ' ================');
    await runJob(job.id);
    const after = store.getJob(job.id);
    const it = after.items[0];
    console.log('状态：' + it.status + ' · ' + it.message);
    for (const s of it.steps || []) {
      console.log('  ' + (s.ok ? '✓' : '✗') + ' ' + s.name + '：' + String(s.detail).slice(0, 200));
    }
    // fill 模式会保留窗口供人工确认，演练完主动关掉，避免残留 profile 锁
    await require('../lib/browser').close(acc.id).catch(() => {});
  }
  process.exit(0);
})();
