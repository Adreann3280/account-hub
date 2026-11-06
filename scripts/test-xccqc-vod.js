'use strict';
/**
 * 星车场视频上传链路实测：STS → create/auth → OSS 分片直传 VOD → /v1/video/create → 轮询 video_url
 *
 * 只做「建记录」，不做 /v1/video/replace（也就是不会真的发布出去），验证完可以
 *   node scripts/test-xccqc-vod.js --delete <hid>
 * 清掉。
 *
 * 用法：node scripts/test-xccqc-vod.js [视频路径] [标题]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const OSS = require('ali-oss');
const x = require('../lib/xccqc');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function probeVideo(file) {
  try {
    const ffprobe = require('ffprobe-static').path;
    const out = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,duration', '-of', 'json', file], { encoding: 'utf8' });
    const s = (JSON.parse(out).streams || [])[0] || {};
    return { width: Number(s.width) || 0, height: Number(s.height) || 0, duration: Number(s.duration) || 0 };
  } catch (e) {
    return { width: 0, height: 0, duration: 0 };
  }
}

(async () => {
  if (process.argv[2] === '--delete') {
    const hid = process.argv[3];
    console.log(await x.videoDelete(hid));
    return;
  }

  const file = path.resolve(ROOT, process.argv[2] || 'data/samples/ks-test.mp4');
  const title = process.argv[3] || '接口联调测试视频';
  if (!fs.existsSync(file)) throw new Error('视频不存在：' + file);

  const sizeMB = fs.statSync(file).size / 1024 / 1024;
  const meta = probeVideo(file);
  console.log(`文件 ${path.basename(file)} ${sizeMB.toFixed(2)}MB ${meta.width}x${meta.height} ${meta.duration.toFixed(1)}s`);

  const sts = await x.stsToken();
  const cred = sts.credentials;
  console.log('STS 到期:', cred.expiration);

  const auth = await x.videoCreateAuth({
    app_id: cred.access_key_id,
    app_secret: cred.access_key_secret,
    sts_token: cred.security_token,
    title,
    filename: path.basename(file),
  });
  const ua = JSON.parse(Buffer.from(auth.UploadAuth, 'base64').toString('utf8'));
  const uad = JSON.parse(Buffer.from(auth.UploadAddress, 'base64').toString('utf8'));
  console.log('VOD VideoId:', auth.VideoId);
  console.log('VOD 目标:', uad.Bucket, '@', uad.Endpoint, '→', uad.FileName);

  const client = new OSS({
    region: ua.Region || 'cn-shanghai',
    endpoint: uad.Endpoint,
    accessKeyId: ua.AccessKeyId,
    accessKeySecret: ua.AccessKeySecret,
    stsToken: ua.SecurityToken,
    bucket: uad.Bucket,
    secure: true,
    timeout: 600000,
  });

  const t0 = Date.now();
  let lastPct = -1;
  const r = await client.multipartUpload(uad.FileName, file, {
    partSize: 1024 * 1024,
    parallel: 3,
    progress: (p) => {
      const pct = Math.floor(p * 100);
      if (pct !== lastPct && pct % 25 === 0) {
        lastPct = pct;
        console.log(`  上传 ${pct}%`);
      }
    },
  });
  console.log(`上传完成 ${((Date.now() - t0) / 1000).toFixed(1)}s, status=${r.res.status}, name=${r.name}`);

  const hid = await x.videoCreate({
    title,
    video_width: meta.width,
    video_height: meta.height,
    ali_vid: auth.VideoId,
  });
  console.log('已建视频记录 hid =', hid);

  for (let i = 0; i < 15; i++) {
    await sleep(6000);
    const info = await x.videoInfo(hid).catch(() => null);
    if (info) {
      console.log(`  [${(i + 1) * 6}s] status=${info.status} video_url=${String(info.video_url || '').slice(0, 80)}`);
      if (info.video_url) {
        console.log('VOD 落库成功，视频地址已生成');
        break;
      }
    } else {
      const l = await x.videoList({ page: 1 });
      const hit = (l.list || []).find((v) => v.hid === hid);
      console.log(`  [${(i + 1) * 6}s] 列表命中=${!!hit} status=${hit && hit.status} video_url=${String((hit && hit.video_url) || '').slice(0, 80)}`);
      if (hit && hit.video_url) break;
    }
  }
  console.log('清理命令：node scripts/test-xccqc-vod.js --delete ' + hid);
})().catch((e) => {
  console.error('FAIL', e.code || '', e.message);
  process.exit(1);
});
