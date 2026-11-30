'use strict';
/**
 * 发布批次仓库 回归测试（纯本地，不联网、不开浏览器）
 *
 * 覆盖：
 *   1) 新批次默认 14 个平台行，文案从基准文案铺底
 *   2) 单行/整表更新、状态白名单、非法平台被丢弃
 *   3) 视频/封面搬进批次目录，宽高时长来自真实字节探测
 *   4) 换素材（同类型不同扩展名）会清掉旧文件
 *   5) 视频/封面/海报的 assetPath 只认 basename，路径穿越拿不到文件
 *   6) 删除批次连素材目录一起删
 *   7) 排序持久化
 *   8) 坏 JSON 不覆盖原文件（留 .broken-* 备份），空库继续可用
 *   9) 批次 id 形状校验，防止目录穿越
 *
 * 跑法：node scripts/test-batch-store.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-batch-store-'));
process.env.AH_DATA_DIR = TMP;

const { createBatchStore, DEFAULT_PLATFORMS, isBatchId } = require('../lib/batch-store');
const mediaSpec = require('../lib/media-spec');

const SAMPLES = path.join(__dirname, '..', 'data', 'samples');
const VIDEO = path.join(SAMPLES, 'test-vertical.mp4');
const COVER = path.join(SAMPLES, 'cover-3x4.png');
const LANDSCAPE = path.join(SAMPLES, 'cover-16x9.png');

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

/** 模拟 multer 落盘：复制到 uploads 临时名，返回 {path,name,size,originalname} */
function stagedUpload(src, name) {
  const dir = path.join(TMP, 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, Date.now() + '-' + Math.random().toString(16).slice(2, 8) + path.extname(name));
  fs.copyFileSync(src, target);
  return { path: target, name, originalname: name, size: fs.statSync(target).size };
}

const store = createBatchStore({ dataDir: TMP });

section('1. 新建批次');
const batch = store.create({ title: '极狐阿尔法 S 试驾', baseCopy: { title: '试驾标题', desc: '正文', topics: '#汽车' } });
ok(isBatchId(batch.id), '批次 id 形状合法：' + batch.id);
ok(batch.platforms.length === DEFAULT_PLATFORMS.length, '默认平台行数 = ' + DEFAULT_PLATFORMS.length);
ok(batch.platforms.every((row) => row.copy.desc === '正文'), '每行文案从基准文案铺底');
ok(batch.platforms.every((row) => row.name && row.name.length > 0), '平台行带中文名');
ok(store.list().length === 1, '列表返回 1 条');
ok(fs.existsSync(path.join(TMP, 'batches.json')), 'batches.json 已落盘');
ok(fs.existsSync(path.join(TMP, 'batches', batch.id)), '批次素材目录已创建');

section('2. 更新文案与状态');
const updated = store.updatePlatform(batch.id, 'douyin', {
  copy: { title: '抖音标题', desc: '抖音正文', topics: '#抖音' },
  status: 'uploaded',
  publishedUrl: 'https://www.douyin.com/video/123',
});
const douyin = updated.platforms.find((row) => row.platform === 'douyin');
ok(douyin.copy.title === '抖音标题', '单行文案已保存');
ok(douyin.status === 'uploaded', '单行状态已保存');
ok(douyin.publishedUrl === 'https://www.douyin.com/video/123', '发布链接已保存');
ok(updated.platforms.find((row) => row.platform === 'xiaohongshu').copy.title === '试驾标题', '改一行不影响其他行');

let threw = false;
try { store.updatePlatform(batch.id, 'douyin', { status: '乱写' }); } catch (e) { threw = e.status === 400; }
ok(threw, '非法状态被拒绝（400）');

const replaced = store.update(batch.id, {
  platforms: [
    { platform: 'douyin', copy: { title: 'A' }, status: 'todo' },
    { platform: 'bilibili', copy: { title: 'B' }, status: 'ready' },
    { platform: '不存在的平台', copy: { title: 'X' } },
  ],
});
ok(replaced.platforms.length === 2, '整表更新只保留真实平台');
ok(replaced.platforms[1].platform === 'bilibili', '整表更新保持顺序');
ok(replaced.platforms[1].status === 'ready', '整表更新保留状态');

threw = false;
try { store.update(batch.id, { status: '乱写' }); } catch (e) { threw = e.status === 400; }
ok(threw, '批次级非法状态被拒绝');

section('3. 视频 / 封面素材');
const videoUpload = stagedUpload(VIDEO, '试驾原片.mp4');
const withVideo = store.saveAsset(batch.id, 'video', videoUpload);
ok(withVideo.asset.fileName === 'video.mp4', '视频落在批次目录 video.mp4');
ok(withVideo.asset.width === 1080 && withVideo.asset.height === 1920, '视频宽高来自字节探测：1080×1920');
ok(withVideo.asset.durationSec === 3, '视频时长来自字节探测：3s');
ok(!fs.existsSync(videoUpload.path), '临时上传文件已移走');
const videoPath = store.assetPath(batch.id, 'video');
ok(!!videoPath && fs.existsSync(videoPath), 'assetPath 能拿到视频绝对路径');

const coverUpload = stagedUpload(COVER, '封面.png');
const withCover = store.saveAsset(batch.id, 'cover', coverUpload);
ok(withCover.asset.fileName === 'cover.png', '封面落在批次目录 cover.png');
ok(withCover.asset.width === 1080 && withCover.asset.height === 1440, '封面宽高来自字节探测');
ok(!!store.assetPath(batch.id, 'cover'), 'assetPath 能拿到封面绝对路径');

const cover2 = stagedUpload(LANDSCAPE, '封面2.jpg');
const withCover2 = store.saveAsset(batch.id, 'cover', cover2);
ok(withCover2.asset.fileName === 'cover.jpg', '换封面后文件名跟随新格式');
ok(!fs.existsSync(path.join(TMP, 'batches', batch.id, 'cover.png')), '旧封面文件已删除');
ok(fs.existsSync(path.join(TMP, 'batches', batch.id, 'cover.jpg')), '新封面文件存在');

threw = false;
try { store.saveAsset(batch.id, 'cover', stagedUpload(VIDEO, '伪装.exe')); } catch (e) { threw = e.status === 415; }
ok(threw, '不受支持的扩展名当封面传 → 415 拒绝');

section('4. 海报与路径安全');
const posterSrc = path.join(TMP, 'poster-src.jpg');
fs.copyFileSync(LANDSCAPE, posterSrc);
const withPoster = store.savePoster(batch.id, posterSrc);
ok(withPoster.poster && withPoster.poster.fileName === 'poster.jpg', '海报落在批次目录 poster.jpg');
ok(!fs.existsSync(posterSrc), '海报源文件被搬走（不是复制残留）');

// 篡改 JSON 里的 fileName 做路径穿越，assetPath 必须只认 basename 且文件不存在就返回 null
const dbFile = path.join(TMP, 'batches.json');
const raw = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
raw.batches[0].video.fileName = '../../../db.json';
fs.writeFileSync(dbFile, JSON.stringify(raw, null, 2));
const forged = createBatchStore({ dataDir: TMP });
ok(forged.assetPath(batch.id, 'video') === null, '路径穿越拿不到批次目录外的文件');

section('5. 排序与统计');
const b2 = store.create({ title: '第二批', baseCopy: { title: '第二批标题' } });
const b3 = store.create({ title: '第三批', baseCopy: { title: '第三批标题' } });
store.reorder([b3.id, batch.id, b2.id]);
const ordered = store.list().map((item) => item.id);
ok(ordered[0] === b3.id && ordered[1] === batch.id && ordered[2] === b2.id, '排序持久化');
const stats = store.stats();
ok(stats.total === 3 && stats.videos === 1 && stats.covers === 1, '统计口径正确');

section('6. 删除批次');
const removed = store.remove(b3.id);
ok(removed.ok && !fs.existsSync(path.join(TMP, 'batches', b3.id)), '删除批次同时删素材目录');
ok(store.get(b3.id) === null, '删除后查不到');
ok(!store.list().some((item) => item.id === b3.id), '删除后不在列表里');

section('7. 坏 JSON 恢复');
const store2 = createBatchStore({ dataDir: path.join(TMP, 'broken') });
store2.create({ title: '正常批次' });
fs.writeFileSync(path.join(TMP, 'broken', 'batches.json'), '{ 这不是 JSON');
const recovered = createBatchStore({ dataDir: path.join(TMP, 'broken') });
ok(recovered.list().length === 0, '坏 JSON 时以空库继续，不抛错');
const backups = fs.readdirSync(path.join(TMP, 'broken')).filter((name) => name.includes('.broken-'));
ok(backups.length === 1, '坏文件已备份为 .broken-*（保留排查线索）');

section('8. 非法 id');
ok(!isBatchId('../../etc/passwd'), '带路径分隔符的 id 不合法');
ok(store.get('../../etc/passwd') === null, '非法 id 查询返回 null，不会碰目录');
threw = false;
try { store.remove('../../etc/passwd'); } catch (e) { threw = e.status === 404; }
ok(threw, '非法 id 删除按"不存在"拒绝，不会删除目录');

console.log('\n通过 ' + pass + '，失败 ' + fail);
if (fail) process.exitCode = 1;
