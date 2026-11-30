'use strict';
/**
 * MediaCrawler 桥接层回归测试（不启动 Python / 不联网）
 *
 * 覆盖：
 *   1) 采集引擎开关：默认 native、切换、非法值
 *   2) 五个平台 JSONL 字段归一化
 *   3) run() 参数、JSONL 解析、登录失败识别
 *   4) fetchDetails() 的链接→作品映射
 *   5) 批次路由在 MediaCrawler 引擎下的链接校验分流
 *
 * 跑法：node scripts/test-media-crawler.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-mc-test-'));
const { createCollectEngine } = require('../lib/collect-engine');
const mediaCrawlerMod = require('../lib/media-crawler');
const { normalizeItem } = mediaCrawlerMod;

let pass = 0;
let fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); process.exitCode = 1; }
};
const section = (t) => console.log('\n' + t);

function fakeSpawn(handler) {
  return (python, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(async () => {
      try {
        const result = await handler(args, opts);
        if (result && result.stdout) child.stdout.write(result.stdout);
        if (result && result.stderr) child.stderr.write(result.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit('close', result && typeof result.code === 'number' ? result.code : 0, null);
      } catch (e) {
        child.stderr.write(String(e && e.stack || e));
        child.stderr.end();
        child.emit('close', 1, null);
      }
    });
    return child;
  };
}

function writeJsonl(runDir, platform, type, rows) {
  const dir = path.join(runDir, 'data', platform, type);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${type}_contents_2026-11-20.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

const REAL_VENDOR = path.join(__dirname, '..', 'vendor', 'MediaCrawler');
const REAL_PY = path.join(REAL_VENDOR, '.venv', 'Scripts', 'python.exe');
const REAL_RUNNER = path.join(__dirname, '..', 'lib', 'mediacrawler_runner.py');

function makeCrawler(handler, extra) {
  return mediaCrawlerMod.createMediaCrawler(Object.assign({
    dataDir: TMP,
    workRoot: TMP,
    vendorDir: REAL_VENDOR,
    pythonPath: REAL_PY,
    runnerPath: REAL_RUNNER,
    spawn: fakeSpawn(handler),
  }, extra || {}));
}

(async () => {
  section('采集引擎开关');
  {
    const engine = createCollectEngine({ dataDir: path.join(TMP, 'engine') });
    ok(engine.get() === 'native', '默认 native');
    const saved = engine.set('mediacrawler', 'test');
    ok(saved.engine === 'mediacrawler', '切换到 mediacrawler');
    ok(engine.state().engine === 'mediacrawler', 'state() 返回当前引擎');
    let threw = null;
    try { engine.set('python'); } catch (e) { threw = e; }
    ok(threw && threw.code === 'INVALID_COLLECT_ENGINE', '非法引擎报 INVALID_COLLECT_ENGINE');
    ok(engine.get() === 'mediacrawler', '非法切换不改变当前值');
  }

  section('字段归一化');
  {
    const bili = normalizeItem('bilibili', {
      video_id: 117631419941677,
      title: '火力种田王! 超燃农村大战！',
      desc: '超燃农村生活',
      create_time: 1762167977,
      video_url: 'https://www.bilibili.com/video/av117631419941677',
      video_cover_url: 'http://i0.hdslb.com/x.jpg',
      video_play_count: 953652,
      video_comment: 892,
    });
    ok(bili.extId === '117631419941677', 'B站 extId');
    ok(bili.cover === 'http://i0.hdslb.com/x.jpg', 'B站封面');
    ok(bili.publishedAt === '2025-11-03T11:06:17.000Z', 'B站时间转 ISO');
    ok(bili.stats.views === 953652, 'B站播放量');

    const xhs = normalizeItem('xiaohongshu', {
      note_id: 'abc123', title: '标题', desc: '正文', time: 1762000000,
      image_list: 'https://img/1.jpg,https://img/2.jpg', xsec_token: 'tok',
      note_url: 'https://www.xiaohongshu.com/explore/abc123?xsec_token=tok',
      liked_count: 12,
    });
    ok(xhs.extId === 'abc123' && xhs.cover === 'https://img/1.jpg', '小红书取图集首图做封面');
    ok(xhs.nonceId === 'tok', '小红书 xsec_token 存入 nonceId');

    const dy = normalizeItem('douyin', {
      aweme_id: '7345', title: '抖音标题', desc: '抖音正文', create_time: 1762100000,
      cover_url: 'https://p3.douyinpic.com/c.jpg', aweme_url: 'https://www.douyin.com/video/7345',
    });
    ok(dy.extId === '7345' && dy.url.endsWith('/7345'), '抖音 id 与 url');

    const ks = normalizeItem('kuaishou', {
      video_id: 'ks1', title: '快手', create_time: 1762100000,
      video_cover_url: 'https://p1.kwimgs.com/c.jpg', video_url: 'https://www.kuaishou.com/short-video/ks1',
      viewd_count: 88,
    });
    ok(ks.cover === 'https://p1.kwimgs.com/c.jpg' && ks.stats.views === 88, '快手封面与播放');

    const wb = normalizeItem('weibo', {
      note_id: 'wb1', content: '<p>微博正文</p>', create_time: 1762100000,
      note_url: 'https://m.weibo.cn/detail/wb1', comments_count: 3,
    });
    ok(wb.title === '微博正文' && wb.stats.comments === 3, '微博去 HTML 与评论数');
  }

  section('run() 参数与 JSONL 解析');
  {
    let seenArgs = null;
    const crawler = makeCrawler(async (args) => {
      seenArgs = args;
      const dirIdx = args.indexOf('--save_data_path');
      writeJsonl(args[dirIdx + 1], 'bili', 'detail', [{
        video_id: 117631419941677, title: '作品', desc: '描述', create_time: 1762167977,
        video_cover_url: 'http://i0.hdslb.com/x.jpg', video_url: 'https://www.bilibili.com/video/av117631419941677',
      }]);
      return { code: 0, stdout: 'ok' };
    });
    const r = await crawler.run({
      platform: 'bilibili', type: 'detail', ids: ['BV1hzsB64EXY'], cookies: 'SESSDATA=x; bili_jct=y',
    });
    ok(r.ok === true && r.items.length === 1, 'detail 运行并解析出 1 条');
    ok(r.items[0].extId === '117631419941677', '解析后的 extId');
    ok(seenArgs.includes('--lt') && seenArgs.includes('cookie'), '参数带 cookie 登录');
    ok(seenArgs.includes('--specified_id') && seenArgs.includes('BV1hzsB64EXY'), '参数带 specified_id');
    ok(seenArgs.includes('--get_comment') && seenArgs[seenArgs.indexOf('--get_comment') + 1] === 'no', '默认不抓评论');
    ok(r.command && r.command[0] === REAL_PY, 'command 记录 python 路径');
  }

  section('登录失败识别');
  {
    const crawler = makeCrawler(async () => ({
      code: 1,
      stderr: '[BilibiliClient.pong] 账号未登录, and try to login again...\n登录流程结束后仍未登录：请确认扫码已完成、或 config.COOKIES 是否有效。',
    }));
    const r = await crawler.run({ platform: 'bilibili', type: 'detail', ids: ['BV1'], cookies: '' });
    ok(r.ok === false && r.needLogin === true, '未登录返回 needLogin');
    ok(r.code === 'MC_NEED_LOGIN', '错误码 MC_NEED_LOGIN');
  }

  section('fetchDetails 链接映射');
  {
    const crawler = makeCrawler(async (args) => {
      const dirIdx = args.indexOf('--save_data_path');
      const runDir = args[dirIdx + 1];
      writeJsonl(runDir, 'bili', 'detail', [{
        video_id: 117631419941677, title: '作品', create_time: 1762167977,
        video_cover_url: 'http://i0.hdslb.com/x.jpg',
      }]);
      return { code: 0 };
    }, {
      browser: {
        open: async () => ({ context: { cookies: async () => [{ name: 'SESSDATA', value: 'x' }] } }),
      },
      store: {
        getAccount: () => ({ id: 'acc1', platform: 'bilibili', loginState: 'logged_in' }),
        listAccounts: () => [{ id: 'acc1', platform: 'bilibili', loginState: 'logged_in' }],
      },
      accountHome: { resolvePlatformHomeLink: () => ({ url: 'https://space.bilibili.com/1' }) },
    });
    const map = await crawler.fetchDetails({ platform: 'bilibili', urls: ['https://www.bilibili.com/video/BV1hzsB64EXY'] });
    ok(map.size === 1, '一条链接映射到一条作品');
    const item = map.get('https://www.bilibili.com/video/BV1hzsB64EXY');
    ok(item && item.extId === '117631419941677', '映射到正确作品');
  }

  section('批次链接校验分流');
  {
    const app = express();
    app.use(express.json());
    const { createBatchStore } = require('../lib/batch-store');
    const storeDir = path.join(TMP, 'batch-api');
    fs.mkdirSync(storeDir, { recursive: true });
    const batchStore = createBatchStore({ dataDir: storeDir });
    const fakeMc = {
      status: () => ({ available: true, missing: [], supportedPlatforms: ['bilibili'] }),
      isSupported: (p) => p === 'bilibili',
      findAccount: () => ({ id: 'acc1', platform: 'bilibili', nickname: '测试号' }),
      fetchDetails: async () => new Map([
        ['https://www.bilibili.com/video/BV1hzsB64EXY', {
          extId: '117631419941677', title: '作品', desc: '描述',
          url: 'https://www.bilibili.com/video/av117631419941677',
          cover: '', publishedAt: '2026-11-03T02:26:17.000Z', stats: {},
        }],
      ]),
      probeUploads: async () => ({ ok: true, items: [{ extId: '1', title: '作品', url: 'https://x' }] }),
    };
    const engine = { get: () => 'mediacrawler' };
    const { installBatchRoutes } = require('../lib/batch-routes');
    installBatchRoutes(app, {
      store: Object.assign({}, batchStore, {
        listAccounts: () => [{ id: 'acc1', platform: 'bilibili', nickname: '测试号', loginState: 'logged_in' }],
        getAccount: (id) => (id === 'acc1' ? { id: 'acc1', platform: 'bilibili', nickname: '测试号', loginState: 'logged_in' } : null),
      }),
      uploadFields: (req, res, next) => next(),
      pickFile: () => null,
      fileInfo: () => null,
      wrap: (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
        if (!res.headersSent) res.status(e.status || 500).json({ ok: false, error: e.message, code: e.code });
      }),
      dataDir: storeDir,
      collectEngine: engine,
      mediaCrawler: fakeMc,
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const created = await fetch(base + '/api/batches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '测试批次' }),
    }).then((r) => r.json());
    const batch = created.batch;
    await fetch(base + `/api/batches/${batch.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseCopy: { title: '作品', desc: '', topics: '' } }),
    });
    const checked = await fetch(base + `/api/batches/${batch.id}/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'B站 https://www.bilibili.com/video/BV1hzsB64EXY', allowNetwork: true }),
    }).then((r) => r.json());
    ok(checked.ok === true, '校验接口返回 ok');
    ok(checked.engine === 'mediacrawler', '响应标记 engine=mediacrawler');
    ok(checked.report && checked.report.summary && checked.report.summary.total === 1, '校验报告 1 条');
    const verified = await fetch(base + `/api/batches/${batch.id}/verify-uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platforms: ['bilibili'] }),
    }).then((r) => r.json());
    if (!verified.ok || !verified.results || verified.results.length !== 1) console.log('    verify=', JSON.stringify(verified));
    ok(verified.ok === true && verified.results && verified.results.length === 1, '上传核对返回 1 条');
    ok(verified.results && verified.results[0].status === 'uploaded', '标题匹配判为已上传');
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
})().catch((e) => { console.error(e); process.exitCode = 1; });
