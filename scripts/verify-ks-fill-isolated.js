'use strict';
/**
 * 隔离环境端到端：用真实的 lib/publish.js 跑一次快手 fill（不点发布），
 * 数据目录由 AH_DATA_DIR 指到 tmp-verify，绝不碰线上 db。
 *
 * 跑法：AH_DATA_DIR=<...>/tmp-verify node scripts/verify-ks-fill-isolated.js
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const { runJob } = require('../lib/publish');
const { getPlatform } = require('../lib/platforms');

(async () => {
  const pid = 'kuaishou';
  const acc = store.listAccounts().find(a => a.platform === pid);
  if (!acc) { console.log('隔离库里没有快手账号'); process.exit(1); }
  const platform = getPlatform(pid);
  const videoPath = path.join(__dirname, '..', 'data', 'samples', 'ks-test.mp4');
  const coverPath = path.join(__dirname, '..', 'data', 'samples', 'cover-3x4.png');
  const mb = p => (fs.statSync(p).size / 1048576).toFixed(1);

  const content = {
    title: '快手链路回归',
    desc: '验证封面与文案能正常导入，不会点击发布。',
    topics: ['汽车'],
    contentType: 'video',
    video: { path: videoPath, name: path.basename(videoPath), sizeMB: Number(mb(videoPath)), width: 1080, height: 1920, duration: 4 },
    cover: { path: coverPath, name: path.basename(coverPath), sizeMB: Number(mb(coverPath)), width: 1080, height: 1440 },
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
      accountId: acc.id, accountName: acc.nickname, platform: acc.platform,
      platformName: platform.name, status: 'pending', message: '等待执行', steps: [],
      at: new Date().toISOString(),
    }],
  });
  console.log('job ' + job.id + ' · 账号 ' + acc.id);
  await runJob(job.id);
  const after = store.getJob(job.id);
  const it = after.items[0];
  console.log('状态：' + it.status + ' · ' + it.message);
  for (const s of it.steps || []) console.log('  ' + (s.ok ? '✓' : '✗') + ' ' + s.name + '：' + String(s.detail).slice(0, 200));
  await require('../lib/browser').close(acc.id).catch(() => {});
  process.exit(0);
})();
