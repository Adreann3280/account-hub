'use strict';

/**
 * lib/link-check.js 的离线测试。
 *
 * 覆盖点：
 * 1. extractEntries 的各种粘贴格式（声明平台、纯链接、表格、跨行、中文标点）。
 * 2. 21 个平台的 detectPlatform 正例、短链、错误平台反例。
 * 3. normalizeUrl / dedupeKey 的去重参数、大小写、hash 处理。
 * 4. fetchPageMeta 的 HTML 元信息、JSON-LD、相对地址、blocked、私网拒绝、B 站官方 API。
 * 5. imageFingerprint / hammingDistance / compareCover 的封面比对（真实样本 + 合成图）。
 * 6. checkLinks 的平台错配、重复链接、批次外平台、离网模式、封面各种判定。
 *
 * 运行：node scripts/test-link-check.js
 * 测试数据目录：AH_TEST_DATA_DIR 或系统临时目录；不会写入真实 data/。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_ROOT = process.env.AH_TEST_DATA_DIR
  ? path.resolve(process.env.AH_TEST_DATA_DIR)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'ah-link-check-test-'));
fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'run-'));
// 必须在 require lib/link-check.js 之前设置，cover-derive 会用它当 DATA_DIR。
process.env.AH_DATA_DIR = TMP;

const linkCheck = require('../lib/link-check');
const {
  PLATFORM_LINKS,
  detectPlatform,
  normalizeUrl,
  dedupeKey,
  extractEntries,
  fetchPageMeta,
  imageFingerprint,
  hammingDistance,
  compareCover,
  checkLinks,
  titleDice,
  looksLikeWorkLink,
} = linkCheck;

let pass = 0;
let fail = 0;
process.exitCode = 0;

function record(success, message, detail) {
  if (success) {
    pass += 1;
    console.log('PASS ' + message);
  } else {
    fail += 1;
    process.exitCode = 1;
    console.log('FAIL ' + message);
    if (detail) console.log('     ' + String(detail).split('\n').slice(0, 3).join('\n     '));
  }
}

async function t(name, fn) {
  try {
    await fn();
    record(true, name);
  } catch (err) {
    record(false, name, err && (err.message || err));
  }
}

function ok(cond, message) {
  assert.ok(cond, message);
}

function eq(actual, expected, message) {
  assert.strictEqual(actual, expected, `${message}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
}

function section(title) {
  console.log('\n== ' + title + ' ==');
}

function hasIssue(result, code) {
  return result.issues.some((issue) => issue.code === code);
}

function issueOf(result, code) {
  return result.issues.find((issue) => issue.code === code);
}

function codes(result) {
  return result.issues.map((issue) => issue.code);
}

/* -------------------------------------------------------------------------- */
/* ffmpeg 与样本图                                                             */
/* -------------------------------------------------------------------------- */

let FFMPEG = '';
try {
  FFMPEG = require('ffmpeg-static');
} catch (_err) {
  FFMPEG = '';
}

function ffmpeg(args) {
  assert.ok(FFMPEG, '需要 ffmpeg-static 才能运行封面测试');
  execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
    timeout: 120000,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
}

function solidPng(file, color, size) {
  if (fs.existsSync(file)) return file;
  ffmpeg(['-f', 'lavfi', '-i', `color=c=${color}:s=${size}:d=1`, '-frames:v', '1', file]);
  return file;
}

function useSample(samplePath, fallbackName, color, size) {
  if (fs.existsSync(samplePath)) return samplePath;
  return solidPng(path.join(TMP, fallbackName), color, size);
}

const COVER = useSample(path.join(ROOT, 'data', 'samples', 'cover-3x4.png'), 'cover-3x4.png', 'blue', '1080x1440');
const POSTER = useSample(path.join(ROOT, 'data', 'samples', 'cover-16x9.png'), 'cover-16x9.png', 'blue', '1920x1080');

/** 9x8 灰度 raw 放大成 1080x1440 PNG。 */
function patternPng(file, raw) {
  const rawFile = file + '.raw';
  fs.writeFileSync(rawFile, raw);
  ffmpeg([
    '-f',
    'rawvideo',
    '-pix_fmt',
    'gray',
    '-s',
    '9x8',
    '-i',
    rawFile,
    '-vf',
    'scale=1080:1440:flags=neighbor',
    '-frames:v',
    '1',
    file,
  ]);
  return file;
}

function uniformGray(value) {
  return Buffer.alloc(72, value);
}

/** 前 rows 行做 140/116 交替，其余为 128；与全 128 图的 dHash 距离 = rows*4。 */
function stripedGray(rows) {
  const raw = Buffer.alloc(72, 128);
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < 9; x += 1) raw[y * 9 + x] = x % 2 === 0 ? 140 : 116;
  }
  return raw;
}

const SYNTH_A = patternPng(path.join(TMP, 'synth-a.png'), uniformGray(128));
const SYNTH_UNCERTAIN = patternPng(path.join(TMP, 'synth-uncertain.png'), stripedGray(3));
const SYNTH_FAR = patternPng(path.join(TMP, 'synth-far.png'), stripedGray(6));
const RED_CANDIDATE = solidPng(path.join(TMP, 'candidate-red.png'), 'red', '1080x1440');

/* -------------------------------------------------------------------------- */
/* HTTP 假响应                                                                 */
/* -------------------------------------------------------------------------- */

function makeResponse(body, options = {}) {
  const status = options.status || 200;
  const headers = Object.assign({}, options.headers || {});
  const response = new Response(body, { status, headers });
  if (options.url) {
    Object.defineProperty(response, 'url', { value: options.url, configurable: true });
  }
  return response;
}

function htmlResponse(html, options = {}) {
  return makeResponse(html, {
    status: options.status || 200,
    url: options.url,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function jsonResponse(value, options = {}) {
  return makeResponse(JSON.stringify(value), {
    status: options.status || 200,
    url: options.url,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function makeFakeFetch(handler) {
  const calls = [];
  const fn = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options, calls.length);
  };
  return { calls, fn };
}

/* -------------------------------------------------------------------------- */
/* 批次与页面元信息辅助                                                        */
/* -------------------------------------------------------------------------- */

function makeBatch(overrides = {}) {
  return Object.assign(
    {
      id: 'batch-link-check',
      title: '测试作品',
      baseCopy: { title: '我的作品标题', desc: '我的作品简介' },
      cover: { path: COVER },
      poster: { path: POSTER },
      platforms: [
        {
          platform: 'douyin',
          copy: { title: '我的作品标题', desc: '我的作品简介' },
          publishedUrl: '',
        },
      ],
    },
    overrides
  );
}

function makeWechatBatch(coverPath, posterPath) {
  return makeBatch({
    platforms: [
      {
        platform: 'wechat',
        copy: { title: '我的作品标题', desc: '我的作品简介' },
        publishedUrl: '',
      },
    ],
    cover: { path: coverPath || '' },
    poster: { path: posterPath || '' },
  });
}

function okMeta(overrides = {}) {
  return Object.assign(
    {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: '',
      finalUrl: '',
      title: '我的作品标题',
      description: '',
      coverUrl: '',
      coverUrls: [],
      blocked: false,
      error: '',
      shell: false,
    },
    overrides
  );
}

function imageResult(filePath) {
  return {
    ok: true,
    buffer: fs.readFileSync(filePath),
    contentType: 'image/png',
    error: '',
  };
}

/* -------------------------------------------------------------------------- */
/* 1. extractEntries                                                           */
/* -------------------------------------------------------------------------- */

async function testExtractEntries() {
  section('extractEntries 粘贴格式');

  await t('「平台名 + 链接」空格分隔', () => {
    const entries = extractEntries('抖音 https://www.douyin.com/video/111');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].declaredPlatform, 'douyin', '声明平台');
    eq(entries[0].declaredName, '抖音', '声明平台名');
    eq(entries[0].url, 'https://www.douyin.com/video/111', '规范化输入 URL');
    ok(entries[0].context.includes('抖音'), 'context 保留原行上下文');
  });

  await t('[B站] ASCII 方括号包裹', () => {
    const entries = extractEntries('[B站] https://www.bilibili.com/video/BV1xx411c7mD');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].declaredPlatform, 'bilibili', '声明平台');
    eq(entries[0].declaredName, 'B 站', '声明平台名');
  });

  await t('「平台名：链接」中文冒号', () => {
    const entries = extractEntries('小红书：https://www.xiaohongshu.com/explore/222');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].declaredPlatform, 'xiaohongshu', '声明平台');
    eq(entries[0].declaredName, '小红书', '声明平台名');
  });

  await t('【平台名】包裹 + B 站链接', () => {
    const entries = extractEntries('【B站】https://www.bilibili.com/video/BV1xx411c7mD');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].declaredPlatform, 'bilibili', '声明平台');
    eq(entries[0].declaredName, 'B 站', '声明平台名');
  });

  await t('链接在前、平台名在后', () => {
    const entries = extractEntries('https://www.kuaishou.com/short-video/333 快手');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].declaredPlatform, 'kuaishou', '声明平台');
  });

  await t('一行多个链接，各自绑定最近的平台名', () => {
    const entries = extractEntries(
      '抖音 https://www.douyin.com/video/1 小红书 https://www.xiaohongshu.com/explore/2'
    );
    eq(entries.length, 2, '应解析出 2 条');
    eq(entries[0].declaredPlatform, 'douyin', '第一条声明平台');
    eq(entries[1].declaredPlatform, 'xiaohongshu', '第二条声明平台');
  });

  await t('纯 URL 一行一个、无平台名', () => {
    const entries = extractEntries(
      'https://www.douyin.com/video/1\nhttps://www.xiaohongshu.com/explore/2\n'
    );
    eq(entries.length, 2, '应解析出 2 条');
    eq(entries[0].declaredPlatform, '', '第一条无声明');
    eq(entries[1].declaredPlatform, '', '第二条无声明');
  });

  await t('平台名独占上一行时跨行绑定', () => {
    const entries = extractEntries('微博\nhttps://weibo.com/123/abc');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].declaredPlatform, 'weibo', '上一行的平台名应绑定到本行链接');
  });

  await t('上一行本身有链接时不跨行抢平台名', () => {
    const entries = extractEntries('https://weibo.com/1/a\nhttps://weibo.com/2/b');
    eq(entries.length, 2, '应解析出 2 条');
    eq(entries[0].declaredPlatform, '', '第一条无声明');
    eq(entries[1].declaredPlatform, '', '第二条不应继承上一行的平台名');
  });

  await t('表格 / 制表符分隔', () => {
    const entries = extractEntries(
      '抖音\t\thttps://www.douyin.com/video/9\nhttps://www.douyin.com/video/10\t\t小红书'
    );
    eq(entries.length, 2, '应解析出 2 条');
    eq(entries[0].declaredPlatform, 'douyin', '制表符前的平台名');
    eq(entries[1].declaredPlatform, 'xiaohongshu', '制表符后的平台名');
  });

  await t('URL 前后有中文标点、句号结尾', () => {
    const entries = extractEntries('抖音：https://www.douyin.com/video/444。谢谢');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].declaredPlatform, 'douyin', '声明平台');
    eq(entries[0].raw, 'https://www.douyin.com/video/444', '句号不应进入 URL');
    eq(entries[0].url, 'https://www.douyin.com/video/444', 'URL 不含句号');
  });

  await t('URL 后紧跟中文时在中文处截断', () => {
    const entries = extractEntries('抖音 https://www.douyin.com/video/555小红书');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].url, 'https://www.douyin.com/video/555', 'URL 在中文处截断');
    eq(entries[0].declaredPlatform, 'douyin', '平台名取自 URL 前');
  });

  await t('平台别名：视频号 / 公众号 / 汽车头条 / 一点资讯 / xhs', () => {
    const entries = extractEntries(
      [
        '视频号 https://channels.weixin.qq.com/web/pages/feed',
        '公众号 https://mp.weixin.qq.com/s/abc',
        '汽车头条 https://www.qctt.cn/video/1',
        '一点资讯 https://www.yidianzixun.com/article/4',
        'xhs https://www.xiaohongshu.com/explore/5',
        '头条 https://www.toutiao.com/video/6',
        '抖音号：https://www.douyin.com/video/7',
      ].join('\n')
    );
    eq(entries.length, 7, '应解析出 7 条');
    eq(entries.map((entry) => entry.declaredPlatform).join(','), 'channels,wechat,qctt,yidian,xiaohongshu,toutiao,douyin', '别名映射');
  });

  await t('裸 www 链接与未知平台名', () => {
    const entries = extractEntries('某平台 www.douyin.com/video/666 抖音');
    eq(entries.length, 1, '应解析出 1 条');
    eq(entries[0].url, 'https://www.douyin.com/video/666', '裸 www 自动补协议');
    eq(entries[0].declaredPlatform, 'douyin', '绑定最近的「抖音」');
  });

  await t('没有链接时返回空数组', () => {
    eq(extractEntries('这里没有链接，只有文字').length, 0, '应返回空数组');
    eq(extractEntries('').length, 0, '空文本应返回空数组');
  });
}

/* -------------------------------------------------------------------------- */
/* 2. detectPlatform                                                           */
/* -------------------------------------------------------------------------- */

const PLATFORM_URLS = {
  douyin: 'https://www.douyin.com/video/7300000000000000000',
  xiaohongshu: 'https://www.xiaohongshu.com/explore/65f0abc',
  channels: 'https://channels.weixin.qq.com/web/pages/feed',
  kuaishou: 'https://www.kuaishou.com/short-video/3xabc',
  bilibili: 'https://www.bilibili.com/video/BV1xx411c7mD',
  weibo: 'https://weibo.com/1234567890/ABCdef',
  zhihu: 'https://www.zhihu.com/zvideo/123456789',
  toutiao: 'https://www.toutiao.com/video/7300000000000000000/',
  baijiahao: 'https://baijiahao.baidu.com/s?id=1234567890',
  sohu: 'https://www.sohu.com/a/123456789_120000000',
  yiche: 'https://www.yiche.com/video/123456789/',
  autohome: 'https://www.autohome.com.cn/news/202401/1234567.html',
  dongchedi: 'https://www.dongchedi.com/video/1234567890',
  yidian: 'https://www.yidianzixun.com/article/0abcDEF',
  xccqc: 'https://www.xccqc.net/video/123',
  qq: 'https://new.qq.com/rain/a/20240101A0000000',
  wechat: 'https://mp.weixin.qq.com/s/abcdef',
  netease: 'https://www.163.com/dy/article/ABCDEF.html',
  dayu: 'https://mp.dayu.163.com/article/123',
  qctt: 'https://www.qctt.cn/video/123456',
  xigua: 'https://www.ixigua.com/7300000000000000000',
};

async function testDetectPlatform() {
  section('detectPlatform 平台识别');

  await t('PLATFORM_LINKS 覆盖 21 个平台且结构完整', () => {
    eq(Object.keys(PLATFORM_LINKS).length, 21, '平台数量');
    for (const [id, info] of Object.entries(PLATFORM_LINKS)) {
      ok(info.name && typeof info.name === 'string', `${id} 有 name`);
      ok(Array.isArray(info.hosts) && info.hosts.length > 0, `${id} 有 hosts`);
      ok(Array.isArray(info.pathPatterns) && info.pathPatterns.length > 0, `${id} 有 pathPatterns`);
      ok(Array.isArray(info.shortHosts), `${id} 有 shortHosts`);
    }
  });

  await t('21 个平台正例全部命中预期 id', () => {
    for (const [id, url] of Object.entries(PLATFORM_URLS)) {
      const hit = detectPlatform(url);
      ok(hit, `${id} 应识别成功：${url}`);
      eq(hit.platform, id, `${id} 识别结果`);
      ok(['host', 'path', 'short'].includes(hit.matchedBy), `${id} matchedBy 合法`);
      ok(hit.name, `${id} 返回平台名`);
    }
  });

  await t('常见短链与特殊路径识别', () => {
    const cases = [
      ['https://v.douyin.com/iAbCdEf/', 'douyin', 'short'],
      ['https://xhslink.com/a/abc', 'xiaohongshu', 'short'],
      ['https://v.kuaishou.com/abc', 'kuaishou', 'short'],
      ['https://b23.tv/BV1xx411c7mD', 'bilibili', 'short'],
      ['https://weixin.qq.com/sph/abc', 'channels', 'path'],
      ['https://m.weibo.cn/detail/123', 'weibo', 'path'],
      ['https://mp.weixin.qq.com/s/abc', 'wechat', 'path'],
    ];
    for (const [url, platform, matchedBy] of cases) {
      const hit = detectPlatform(url);
      ok(hit, `应识别 ${url}`);
      eq(hit.platform, platform, `${url} 平台`);
      eq(hit.matchedBy, matchedBy, `${url} matchedBy`);
    }
  });

  await t('错误平台 / 伪造域名不被误判', () => {
    const negatives = [
      'https://www.douyin.com.evil.com/video/1',
      'https://notdouyin.com/video/1',
      'https://v.douyin.com.evil.com/x',
      'https://www.youtube.com/watch?v=1',
      'https://example.com/',
      'https://weibo.com.cn/123/abc',
      '不是链接',
      '',
    ];
    for (const url of negatives) {
      eq(detectPlatform(url), null, `${url || '空字符串'} 不应识别为平台`);
    }
  });

  await t('微信视频号与公众号按路径区分', () => {
    eq(detectPlatform('https://channels.weixin.qq.com/web/pages/feed').platform, 'channels', '视频号 host');
    eq(detectPlatform('https://weixin.qq.com/sph/abc').platform, 'channels', '视频号 path');
    eq(detectPlatform('https://mp.weixin.qq.com/s/abc').platform, 'wechat', '公众号 path');
  });

  await t('looksLikeWorkLink 快速判断', () => {
    ok(looksLikeWorkLink('https://www.douyin.com/video/1'), '抖音作品链接应为 true');
    ok(!looksLikeWorkLink('https://example.com/'), '普通站点应为 false');
  });
}

/* -------------------------------------------------------------------------- */
/* 3. normalizeUrl / dedupeKey                                                 */
/* -------------------------------------------------------------------------- */

async function testNormalizeUrl() {
  section('normalizeUrl 去重规范化');

  await t('去 hash、追踪参数，保留 xsec_token', () => {
    const normalized = normalizeUrl(
      'HTTPS://WWW.DouYin.COM/video/123/?utm_source=abc&xsec_token=tok&spm=1&from=web#xxx'
    );
    eq(normalized, 'https://www.douyin.com/video/123?xsec_token=tok', '规范 URL');
  });

  await t('xsec_token 不同但 dedupeKey 相同', () => {
    const a = dedupeKey('https://www.douyin.com/video/123?xsec_token=aaa');
    const b = dedupeKey('https://www.douyin.com/video/123?xsec_token=bbb');
    eq(a, b, '打开参数不应影响重复判定');
  });

  await t('query 排序、大小写协议/主机、末尾斜杠', () => {
    eq(normalizeUrl('https://Example.COM/p/?b=2&a=1'), 'https://example.com/p?a=1&b=2', '排序与斜杠');
    eq(normalizeUrl('HTTP://EXAMPLE.com:80/x'), 'http://example.com/x', '协议与默认端口');
    eq(normalizeUrl('https://example.com/a/?utm_medium=x#h'), 'https://example.com/a', '追踪参数与 hash');
  });

  await t('无效 URL 返回空字符串', () => {
    eq(normalizeUrl('不是链接'), '', '普通文本');
    eq(normalizeUrl(''), '', '空字符串');
    eq(normalizeUrl(null), '', 'null');
  });

  await t('去首尾空白与中文标点', () => {
    eq(normalizeUrl('  https://www.douyin.com/video/123。 '), 'https://www.douyin.com/video/123', '句号与空白');
    eq(normalizeUrl('【https://www.douyin.com/video/123】'), 'https://www.douyin.com/video/123', '中文括号');
    eq(normalizeUrl('“https://www.douyin.com/video/123”'), 'https://www.douyin.com/video/123', '中文引号');
  });
}

/* -------------------------------------------------------------------------- */
/* 4. fetchPageMeta                                                            */
/* -------------------------------------------------------------------------- */

async function testFetchPageMeta() {
  section('fetchPageMeta 元信息与安全');

  await t('提取 title / og / image_src / poster / JSON-LD 并解析相对地址', async () => {
    const html = `<!doctype html><html><head>
      <title>HTML 标题 - 抖音</title>
      <meta property="og:title" content="OG 标题">
      <meta property="og:description" content="描述 &amp; 更多">
      <meta property="og:image" content="/img/cover.jpg">
      <meta name="twitter:image" content="https://cdn.example.com/twitter.png">
      <link rel="image_src" href="//cdn.example.com/image-src.png">
      </head><body>
      <p>页面正文内容</p>
      <video poster="poster.jpg"></video>
      <script type="application/ld+json">{"image":["https://cdn.example.com/ld.png"],"thumbnailUrl":"thumb.jpg"}</script>
      </body></html>`;
    const fake = makeFakeFetch(() => htmlResponse(html));
    const meta = await fetchPageMeta('https://www.douyin.com/video/123', { fetchImpl: fake.fn });
    eq(meta.ok, true, 'ok');
    eq(meta.status, 200, 'status');
    eq(meta.finalUrl, 'https://www.douyin.com/video/123', 'finalUrl');
    eq(meta.title, 'OG 标题', 'og:title 优先');
    eq(meta.description, '描述 & 更多', 'og:description');
    eq(meta.coverUrl, 'https://www.douyin.com/img/cover.jpg', 'og:image 相对地址');
    ok(meta.coverUrls.includes('https://cdn.example.com/twitter.png'), 'twitter:image');
    ok(meta.coverUrls.includes('https://cdn.example.com/image-src.png'), 'image_src 协议相对地址');
    ok(meta.coverUrls.includes('https://www.douyin.com/video/poster.jpg'), 'video poster 相对地址');
    ok(meta.coverUrls.includes('https://cdn.example.com/ld.png'), 'JSON-LD image');
    eq(meta.shell, false, '有封面时不是 JS 壳');
    eq(meta.blocked, false, '没有被拦截');
    eq(fake.calls.length, 1, '只发一次请求');
    eq(fake.calls[0].options.redirect, 'follow', '跟随跳转');
    ok(/Mozilla/i.test(fake.calls[0].options.headers['User-Agent']), '浏览器 UA');
    ok(/zh-CN/i.test(fake.calls[0].options.headers['Accept-Language']), 'zh-CN 语言');
  });

  await t('没有 og:title 时退回 <title>', async () => {
    const html = '<html><head><title>普通标题</title><meta property="og:image" content="https://cdn.example.com/a.png"></head><body>正文</body></html>';
    const fake = makeFakeFetch(() => htmlResponse(html));
    const meta = await fetchPageMeta('https://www.toutiao.com/article/1', { fetchImpl: fake.fn });
    eq(meta.title, '普通标题', 'title 回退');
    eq(meta.coverUrl, 'https://cdn.example.com/a.png', '封面');
  });

  await t('403 页面标记 blocked 但仍保留 status', async () => {
    const fake = makeFakeFetch(() => htmlResponse('请稍后再试', { status: 403 }));
    const meta = await fetchPageMeta('https://www.douyin.com/video/403', { fetchImpl: fake.fn });
    eq(meta.ok, false, 'ok=false');
    eq(meta.status, 403, '保留 HTTP 状态');
    eq(meta.blocked, true, 'blocked=true');
  });

  await t('200 验证码页标记 blocked', async () => {
    const fake = makeFakeFetch(() =>
      htmlResponse('<html><head><title>安全验证</title></head><body>请完成验证</body></html>')
    );
    const meta = await fetchPageMeta('https://www.xiaohongshu.com/explore/1', { fetchImpl: fake.fn });
    eq(meta.status, 200, 'HTTP 200');
    eq(meta.ok, true, 'HTTP 成功');
    eq(meta.blocked, true, '验证码页 blocked');
  });

  await t('网络错误软失败，不抛异常', async () => {
    const fake = makeFakeFetch(() => {
      throw new Error('ECONNRESET');
    });
    const meta = await fetchPageMeta('https://www.douyin.com/video/err', { fetchImpl: fake.fn });
    eq(meta.ok, false, 'ok=false');
    ok(/ECONNRESET/.test(meta.error), 'error 保留原因');
  });

  await t('轻量假响应（只有 status/text）也能解析', async () => {
    const meta = await fetchPageMeta('https://www.douyin.com/video/light', {
      fetchImpl: async () => ({
        status: 200,
        text: async () =>
          '<html><head><title>轻量标题</title><meta property="og:image" content="//cdn.example.com/a.png"></head><body>正文</body></html>',
      }),
    });
    eq(meta.ok, true, '无 ok 字段时按 2xx 视为成功');
    eq(meta.title, '轻量标题', 'title');
    eq(meta.coverUrl, 'https://cdn.example.com/a.png', '相对地址按 finalUrl 解析');
  });

  await t('拒绝本机 / 内网地址，且不调用 fetch', async () => {
    const fake = makeFakeFetch(() => htmlResponse('不应被请求'));
    const meta = await fetchPageMeta('http://169.254.169.254/latest/meta-data', { fetchImpl: fake.fn });
    eq(meta.ok, false, 'ok=false');
    ok(/内网|本机/.test(meta.error), 'error 说明内网');
    eq(fake.calls.length, 0, '不应发出请求');
    const fileMeta = await fetchPageMeta('file:///C:/Windows/win.ini', { fetchImpl: fake.fn });
    eq(fileMeta.ok, false, 'file:// 拒绝');
  });

  await t('跳转后指向内网同样拒绝', async () => {
    const fake = makeFakeFetch(() =>
      htmlResponse('<html><body>secret</body></html>', { url: 'http://127.0.0.1:8080/private' })
    );
    const meta = await fetchPageMeta('https://www.douyin.com/video/redir', { fetchImpl: fake.fn });
    eq(meta.ok, false, 'ok=false');
    ok(/内网|本机/.test(meta.error), '跳转内网被拒绝');
    eq(meta.finalUrl, 'http://127.0.0.1:8080/private', 'finalUrl 保留');
  });

  await t('显式 allowPrivateHosts=true 时允许本机测试地址', async () => {
    const fake = makeFakeFetch(() =>
      htmlResponse(
        '<html><head><title>本地页面</title><meta property="og:image" content="https://cdn.example.com/c.png"></head><body>本地正文</body></html>'
      )
    );
    const meta = await fetchPageMeta('http://127.0.0.1:9999/work', {
      fetchImpl: fake.fn,
      allowPrivateHosts: true,
    });
    eq(meta.ok, true, '允许后抓取成功');
    eq(fake.calls.length, 1, '确实发出了请求');

    const result = await checkLinks({
      text: '抖音 http://127.0.0.1:9999/work',
      allowPrivateHosts: true,
      fetchMeta: async () => okMeta(),
    });
    ok(!hasIssue(result.results[0], 'link-private-address'), '不再报私网地址');
    eq(result.results[0].page.skipped, false, 'page 不再 skipped');
  });

  await t('JS 壳页面识别', async () => {
    const fake = makeFakeFetch(() =>
      htmlResponse('<html><head><title>抖音</title></head><body><div id="app"></div><script src="/a.js"></script></body></html>')
    );
    const meta = await fetchPageMeta('https://www.douyin.com/video/shell', { fetchImpl: fake.fn });
    eq(meta.shell, true, '只有脚本、没有正文和封面 -> shell');
    eq(meta.coverUrl, '', '抓不到封面');
  });

  await t('B 站直链走官方 view API，取 pic/title/desc', async () => {
    const fake = makeFakeFetch(() =>
      jsonResponse({
        code: 0,
        data: {
          title: 'B 站标题',
          desc: 'B 站简介',
          pic: '//i0.hdslb.com/bfs/archive/cover.jpg',
        },
      })
    );
    const meta = await fetchPageMeta('https://www.bilibili.com/video/BV1xx411c7mD', { fetchImpl: fake.fn });
    eq(meta.ok, true, 'ok');
    eq(meta.blocked, false, 'API 成功不算拦截');
    eq(meta.source, 'bilibili-api', '数据来源');
    eq(meta.title, 'B 站标题', '标题');
    eq(meta.description, 'B 站简介', '简介');
    eq(meta.coverUrl, 'https://i0.hdslb.com/bfs/archive/cover.jpg', '封面协议升级');
    eq(fake.calls.length, 1, '只请求 API');
    ok(fake.calls[0].url.includes('bvid=BV1xx411c7mD'), '带 bvid 参数');
  });

  await t('B 站 av 号用 aid 参数', async () => {
    const fake = makeFakeFetch(() => jsonResponse({ code: 0, data: { title: 'av 标题', pic: '//i0.hdslb.com/a.jpg' } }));
    const meta = await fetchPageMeta('https://www.bilibili.com/video/av170001', { fetchImpl: fake.fn });
    eq(meta.title, 'av 标题', '标题');
    ok(fake.calls[0].url.includes('aid=170001'), '带 aid 参数');
  });

  await t('b23.tv 短链先跳转再走 API', async () => {
    const fake = makeFakeFetch((url) => {
      if (url.includes('b23.tv')) {
        return htmlResponse('<html><body><script>location.href="/x"</script></body></html>', {
          url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        });
      }
      return jsonResponse({ code: 0, data: { title: '短链标题', desc: '短链简介', pic: '//i0.hdslb.com/short.jpg' } });
    });
    const meta = await fetchPageMeta('https://b23.tv/abc123', { fetchImpl: fake.fn });
    eq(meta.title, '短链标题', '标题来自 API');
    eq(meta.finalUrl, 'https://www.bilibili.com/video/BV1xx411c7mD', '最终地址');
    eq(meta.source, 'bilibili-api', '数据来源');
    eq(fake.calls.length, 2, '先 HTML 再 API');
    ok(fake.calls[1].url.includes('bvid=BV1xx411c7mD'), '第二次请求 API');
  });

  await t('B 站 API 失败时回退 HTML', async () => {
    const fake = makeFakeFetch((url) => {
      if (url.includes('api.bilibili.com')) return jsonResponse({ code: -404 }, { status: 500 });
      return htmlResponse(
        '<html><head><title>B 站页面标题</title><meta property="og:image" content="https://i0.hdslb.com/page.jpg"></head><body>正文</body></html>'
      );
    });
    const meta = await fetchPageMeta('https://www.bilibili.com/video/BV1xx411c7mD', { fetchImpl: fake.fn });
    eq(meta.ok, true, '回退 HTML 成功');
    eq(meta.title, 'B 站页面标题', '标题来自 HTML');
    eq(meta.source, '', '不是 API 来源');
    eq(fake.calls.length, 2, 'API + HTML 两次请求');
  });
}

/* -------------------------------------------------------------------------- */
/* 5. imageFingerprint / hammingDistance / compareCover                        */
/* -------------------------------------------------------------------------- */

async function testImageFingerprint() {
  section('封面 dHash 与比对');

  await t('imageFingerprint 读取真实样本', async () => {
    const fp = await imageFingerprint(COVER);
    eq(fp.ok, true, 'ok');
    eq(fp.bits.length, 64, 'bits 长度');
    ok(/^[0-9a-f]{16}$/.test(fp.hash), 'hash 16 位 hex');
    if (fs.existsSync(path.join(ROOT, 'data', 'samples', 'cover-3x4.png'))) {
      eq(fp.width, 1080, 'width');
      eq(fp.height, 1440, 'height');
    }
  });

  await t('imageFingerprint 失败软返回', async () => {
    const fp = await imageFingerprint(path.join(TMP, 'not-exist.png'));
    eq(fp.ok, false, 'ok=false');
    ok(/不存在/.test(fp.error), 'error 说明不存在');
  });

  await t('hammingDistance 接受 bits 字符串与 8 字节 Buffer', async () => {
    const fp = await imageFingerprint(COVER);
    const buffer = Buffer.from(fp.bits, 'latin1');
    eq(hammingDistance(fp.bits, fp.bits), 0, '自身距离 0');
    eq(hammingDistance(fp.bits, buffer), 0, 'Buffer 与字符串一致');
    const flipped = fp.bits.slice(0, 2) + (fp.bits[2] === '1' ? '0' : '1') + fp.bits.slice(3);
    eq(hammingDistance(fp.bits, flipped), 1, '翻转一位距离 1');
  });

  await t('compareCover：相同图 matched=true', async () => {
    const result = await compareCover({
      expectedPaths: [{ path: COVER, source: 'cover' }],
      candidatePath: COVER,
      ratios: ['3:4'],
      outDir: path.join(TMP, 'covers-same'),
    });
    eq(result.checked, true, 'checked');
    eq(result.matched, true, 'matched');
    eq(result.distance, 0, 'distance');
    eq(result.source, 'cover', 'source');
    eq(result.expected.length, 1, '期望图数量');
  });

  await t('compareCover：不同纯色图 matched=false（dHash + 颜色兜底）', async () => {
    const result = await compareCover({
      expectedPaths: [{ path: COVER, source: 'cover' }],
      candidatePath: RED_CANDIDATE,
      ratios: ['3:4'],
      outDir: path.join(TMP, 'covers-red'),
    });
    eq(result.checked, true, 'checked');
    eq(result.matched, false, '不同颜色应为 false');
    ok(result.distance <= 18, 'dHash 距离本身可能很小');
    ok(result.reason && /颜色|不同/.test(result.reason), 'reason 说明颜色差异');
  });

  await t('compareCover：合成图距离 12 -> matched=null', async () => {
    const a = await imageFingerprint(SYNTH_A);
    const b = await imageFingerprint(SYNTH_UNCERTAIN);
    eq(hammingDistance(a.bits, b.bits), 12, '合成图距离应为 12');
    const result = await compareCover({
      expectedPaths: [{ path: SYNTH_A, source: 'cover' }],
      candidatePath: SYNTH_UNCERTAIN,
      ratios: ['3:4'],
      outDir: path.join(TMP, 'covers-uncertain'),
    });
    eq(result.checked, true, 'checked');
    eq(result.matched, null, '11-18 应为不确定');
    eq(result.distance, 12, 'distance');
    ok(/11-18|不确定/.test(result.reason), 'reason 说明不确定区间');
  });

  await t('compareCover：合成图距离 24 -> matched=false', async () => {
    const result = await compareCover({
      expectedPaths: [{ path: SYNTH_A, source: 'cover' }],
      candidatePath: SYNTH_FAR,
      ratios: ['3:4'],
      outDir: path.join(TMP, 'covers-far'),
    });
    eq(result.checked, true, 'checked');
    eq(result.matched, false, '>18 应为 false');
    eq(result.distance, 24, 'distance');
  });

  await t('compareCover：poster 来源与 16:9', async () => {
    const result = await compareCover({
      expectedPaths: [{ path: POSTER, source: 'poster' }],
      candidatePath: POSTER,
      ratios: ['16:9'],
      outDir: path.join(TMP, 'covers-poster'),
    });
    eq(result.checked, true, 'checked');
    eq(result.matched, true, 'matched');
    eq(result.source, 'poster', 'source');
  });

  await t('compareCover：缺少期望图 / 候选图时 checked=false', async () => {
    const noExpected = await compareCover({
      expectedPaths: [],
      candidatePath: COVER,
      ratios: ['3:4'],
      outDir: path.join(TMP, 'covers-none'),
    });
    eq(noExpected.checked, false, '无期望图');
    const noCandidate = await compareCover({
      expectedPaths: [{ path: COVER, source: 'cover' }],
      candidatePath: '',
      ratios: ['3:4'],
      outDir: path.join(TMP, 'covers-nocandidate'),
    });
    eq(noCandidate.checked, false, '无候选图');
    const missingExpected = await compareCover({
      expectedPaths: [{ path: path.join(TMP, 'missing.png'), source: 'cover' }],
      candidatePath: COVER,
      ratios: ['3:4'],
      outDir: path.join(TMP, 'covers-missing'),
    });
    eq(missingExpected.checked, false, '期望图不存在');
  });
}

/* -------------------------------------------------------------------------- */
/* 6. checkLinks                                                               */
/* -------------------------------------------------------------------------- */

async function testCheckLinksBasics() {
  section('checkLinks 基础判定');

  await t('声明平台与实际链接不一致 -> platform-mismatch', async () => {
    const result = await checkLinks({
      text: '抖音 https://www.xiaohongshu.com/explore/abc',
      allowNetwork: false,
    });
    eq(result.ok, true, '整体 ok');
    eq(result.results.length, 1, '结果数');
    const item = result.results[0];
    eq(item.platform, 'xiaohongshu', '实际平台');
    eq(item.declaredPlatform, 'douyin', '声明平台');
    eq(item.status, 'error', 'status');
    ok(hasIssue(item, 'platform-mismatch'), '含 platform-mismatch');
    eq(issueOf(item, 'platform-mismatch').level, 'error', 'level=error');
    eq(item.page.skipped, true, '离网模式 page.skipped');
    eq(item.page.ok, false, '离网模式 page.ok=false');
    eq(result.summary.error, 1, 'summary.error');
  });

  await t('重复规范 URL：只判第一条，后续 duplicate-url', async () => {
    const result = await checkLinks({
      text: [
        '抖音 https://www.douyin.com/video/111?utm_source=a',
        '抖音 https://www.douyin.com/video/111?xsec_token=t',
      ].join('\n'),
      allowNetwork: false,
    });
    const [first, second] = result.results;
    eq(first.status, 'ok', '第一条正常');
    eq(first.issues.length, 0, '第一条无 issue');
    eq(second.status, 'error', '第二条 error');
    ok(hasIssue(second, 'duplicate-url'), '第二条 duplicate-url');
    eq(result.summary.total, 2, '总数');
    eq(result.summary.error, 1, 'error 数');
  });

  await t('allowNetwork=false 时不发任何请求', async () => {
    let calls = 0;
    const result = await checkLinks({
      text: '抖音 https://www.douyin.com/video/1',
      allowNetwork: false,
      fetchMeta: async () => {
        calls += 1;
        return okMeta();
      },
      batch: makeBatch(),
    });
    eq(calls, 0, '不应调用 fetchMeta');
    const item = result.results[0];
    eq(item.page.skipped, true, 'page.skipped');
    eq(item.page.ok, false, 'page.ok');
    eq(item.cover.checked, false, 'cover.checked=false');
    eq(item.status, 'ok', 'link 本身识别正常');
  });

  await t('平台未知：无声明 -> warn；有声明 -> 按声明处理', async () => {
    const plain = await checkLinks({
      text: 'https://example.com/work/1',
      allowNetwork: false,
    });
    eq(plain.results[0].platform, '', '无法识别');
    eq(plain.results[0].status, 'warn', 'warn');
    ok(hasIssue(plain.results[0], 'platform-unknown'), 'platform-unknown');

    const declared = await checkLinks({
      text: '抖音 https://example.com/work/2',
      allowNetwork: false,
    });
    const item = declared.results[0];
    eq(item.declaredPlatform, 'douyin', '声明平台');
    eq(item.platform, 'douyin', '采用声明平台');
    eq(item.status, 'warn', '仍 warn');
    ok(hasIssue(item, 'platform-unknown'), 'platform-unknown');
  });

  await t('本机 / 内网链接 -> link-private-address，且不请求', async () => {
    let calls = 0;
    const result = await checkLinks({
      text: '抖音 http://127.0.0.1:3000/video/9',
      allowNetwork: true,
      fetchMeta: async () => {
        calls += 1;
        return okMeta();
      },
    });
    eq(calls, 0, '不应请求本机地址');
    const item = result.results[0];
    ok(hasIssue(item, 'link-private-address'), '含 link-private-address');
    eq(issueOf(item, 'link-private-address').level, 'error', 'level=error');
    eq(item.page.skipped, true, 'page.skipped');
    eq(item.status, 'error', 'status=error');
  });

  await t('无效 URL -> invalid-url', async () => {
    const result = await checkLinks({
      text: '抖音 https://[bad',
      allowNetwork: false,
    });
    const item = result.results[0];
    eq(item.status, 'error', 'status');
    ok(hasIssue(item, 'invalid-url'), 'invalid-url');
    eq(item.platform, '', '无平台');
  });

  await t('404 / 网络错误 -> link-unreachable；403/429 -> link-blocked', async () => {
    const notFound = await checkLinks({
      text: '抖音 https://www.douyin.com/video/404',
      fetchMeta: async () => okMeta({ ok: false, status: 404, error: 'HTTP 404' }),
    });
    ok(hasIssue(notFound.results[0], 'link-unreachable'), '404 unreachable');
    eq(notFound.results[0].status, 'error', '404 status');

    const network = await checkLinks({
      text: '抖音 https://www.douyin.com/video/err',
      fetchMeta: async () => {
        throw new Error('ECONNRESET');
      },
    });
    ok(hasIssue(network.results[0], 'link-unreachable'), '网络错误 unreachable');
    eq(network.results[0].status, 'error', '网络错误 status');

    const blocked = await checkLinks({
      text: '抖音 https://www.douyin.com/video/403',
      fetchMeta: async () => okMeta({ ok: false, status: 403, blocked: true, error: 'HTTP 403' }),
    });
    ok(hasIssue(blocked.results[0], 'link-blocked'), '403 blocked');
    eq(blocked.results[0].status, 'warn', '403 不为 error');

    const rateLimited = await checkLinks({
      text: '抖音 https://www.douyin.com/video/429',
      fetchMeta: async () => okMeta({ ok: false, status: 429, error: 'HTTP 429' }),
    });
    ok(hasIssue(rateLimited.results[0], 'link-blocked'), '429 blocked');
  });

  await t('HTTP 200 的验证码页 -> link-blocked warn', async () => {
    const result = await checkLinks({
      text: '抖音 https://www.douyin.com/video/captcha',
      fetchMeta: async () => okMeta({ status: 200, blocked: true, title: '安全验证' }),
    });
    const item = result.results[0];
    ok(hasIssue(item, 'link-blocked'), 'link-blocked');
    eq(issueOf(item, 'link-blocked').level, 'warn', 'level=warn');
    eq(item.status, 'warn', 'status=warn');
  });

  await t('最多 3 条并发，单条失败不影响其他条', async () => {
    const text = [
      '抖音 https://www.douyin.com/video/1',
      '小红书 https://www.xiaohongshu.com/explore/2',
      '快手 https://www.kuaishou.com/short-video/3',
      'B站 https://www.bilibili.com/video/BV1xx411c7mD',
      '微博 https://weibo.com/1/a',
    ].join('\n');
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const result = await checkLinks({
      text,
      fetchMeta: async (url) => {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        active -= 1;
        if (url.includes('xiaohongshu')) throw new Error('模拟单条失败');
        return okMeta({ finalUrl: url, title: '' });
      },
    });
    eq(calls, 5, '所有链接都尝试抓取');
    ok(maxActive <= 3, `最大并发 ${maxActive} 不超过 3`);
    ok(maxActive >= 2, `确实并发了（最大 ${maxActive}）`);
    eq(result.results.length, 5, '结果数');
    eq(result.summary.error, 1, '单条失败只影响自己');
    eq(result.summary.ok, 4, '其余 4 条正常');
  });

  await t('跳转 -> link-redirect，并重新判定平台', async () => {
    const result = await checkLinks({
      text: '抖音 https://www.douyin.com/video/1',
      fetchMeta: async () =>
        okMeta({ finalUrl: 'https://www.xiaohongshu.com/explore/1', title: '小红书标题' }),
    });
    const item = result.results[0];
    eq(item.platform, 'xiaohongshu', '按最终地址修正平台');
    ok(hasIssue(item, 'link-redirect'), 'link-redirect');
    eq(issueOf(item, 'link-redirect').level, 'info', 'redirect 是 info');
    ok(hasIssue(item, 'platform-mismatch'), '平台变化 -> mismatch');
    eq(item.status, 'error', 'mismatch -> error');
  });

  await t('批次外平台 -> platform-not-in-batch', async () => {
    const result = await checkLinks({
      text: '抖音 https://www.douyin.com/video/1',
      batch: makeBatch({
        platforms: [{ platform: 'xiaohongshu', copy: { title: '我的作品标题' }, publishedUrl: '' }],
      }),
      fetchMeta: async () => okMeta({ title: '我的作品标题' }),
    });
    const item = result.results[0];
    ok(hasIssue(item, 'platform-not-in-batch'), 'platform-not-in-batch');
    eq(issueOf(item, 'platform-not-in-batch').level, 'warn', 'level=warn');
    eq(item.status, 'warn', 'status=warn');
  });

  await t('同一批次同平台多条 -> platform-duplicate', async () => {
    const result = await checkLinks({
      text: [
        '抖音 https://www.douyin.com/video/1',
        '抖音 https://www.douyin.com/video/2',
      ].join('\n'),
      fetchMeta: async () => okMeta(),
    });
    eq(result.results.length, 2, '两条结果');
    for (const item of result.results) {
      ok(hasIssue(item, 'platform-duplicate'), '每条都提示 platform-duplicate');
      eq(item.status, 'warn', 'status=warn');
    }
  });

  await t('summary 汇总与结果按输入顺序', async () => {
    const result = await checkLinks({
      text: [
        '抖音 https://www.xiaohongshu.com/explore/aaa',
        '抖音 https://www.douyin.com/video/bbb?utm_source=x',
        '抖音 https://www.xiaohongshu.com/explore/aaa?utm_medium=y',
      ].join('\n'),
      allowNetwork: false,
    });
    eq(result.summary.total, 3, 'total');
    eq(result.summary.error, 2, 'error');
    eq(result.summary.ok, 1, 'ok');
    ok(typeof result.checkedAt === 'string' && !Number.isNaN(Date.parse(result.checkedAt)), 'checkedAt 是合法时间');
    eq(result.results.map((item) => item.index).join(','), '0,1,2', 'index 顺序');
    eq(result.results[0].status, 'error', '第一条 mismatch');
    eq(result.results[1].status, 'ok', '第二条正常');
    eq(result.results[2].status, 'error', '第三条 duplicate');
  });
}

async function testCheckLinksCovers() {
  section('checkLinks 封面与标题');

  await t('页面封面与本批次封面一致 -> 无 cover issue', async () => {
    const result = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(COVER, ''),
      fetchMeta: async () =>
        okMeta({ coverUrl: 'https://cdn.example.com/cover.png', coverUrls: ['https://cdn.example.com/cover.png'] }),
      fetchImage: async () => imageResult(COVER),
    });
    const item = result.results[0];
    eq(item.platform, 'wechat', '平台');
    eq(item.cover.checked, true, 'checked');
    eq(item.cover.matched, true, 'matched');
    eq(item.cover.expectedCount, 1, 'expectedCount');
    eq(item.status, 'ok', 'status');
    ok(!hasIssue(item, 'cover-mismatch'), '无 cover-mismatch');
    ok(!hasIssue(item, 'cover-missing'), '无 cover-missing');
  });

  await t('封面明显不同 -> cover-mismatch error', async () => {
    const result = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(COVER, ''),
      fetchMeta: async () => okMeta({ coverUrl: 'https://cdn.example.com/cover.png' }),
      fetchImage: async () => imageResult(RED_CANDIDATE),
    });
    const item = result.results[0];
    eq(item.cover.checked, true, 'checked');
    eq(item.cover.matched, false, 'matched=false');
    ok(hasIssue(item, 'cover-mismatch'), 'cover-mismatch');
    eq(issueOf(item, 'cover-mismatch').level, 'error', 'level=error');
    eq(item.status, 'error', 'status=error');
  });

  await t('封面距离 11-18 -> cover-uncertain warn', async () => {
    const result = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(SYNTH_A, ''),
      fetchMeta: async () => okMeta({ coverUrl: 'https://cdn.example.com/cover.png' }),
      fetchImage: async () => imageResult(SYNTH_UNCERTAIN),
    });
    const item = result.results[0];
    eq(item.cover.checked, true, 'checked');
    eq(item.cover.matched, null, 'matched=null');
    eq(item.cover.distance, 12, 'distance=12');
    ok(hasIssue(item, 'cover-uncertain'), 'cover-uncertain');
    eq(issueOf(item, 'cover-uncertain').level, 'warn', 'level=warn');
    eq(item.status, 'warn', 'status=warn');
  });

  await t('发布页封面等于视频首帧 -> cover-from-video-frame info', async () => {
    const result = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch('', POSTER),
      fetchMeta: async () => okMeta({ coverUrl: 'https://cdn.example.com/poster.png' }),
      fetchImage: async () => imageResult(POSTER),
    });
    const item = result.results[0];
    eq(item.cover.source, 'poster', 'source=poster');
    eq(item.cover.matched, true, 'matched');
    ok(hasIssue(item, 'cover-from-video-frame'), 'cover-from-video-frame');
    eq(issueOf(item, 'cover-from-video-frame').level, 'info', 'level=info');
    eq(item.status, 'ok', 'info 不影响 status');
  });

  await t('页面能打开但没有封面 -> cover-missing warn', async () => {
    const result = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(COVER, ''),
      fetchMeta: async () => okMeta({ coverUrl: '' }),
    });
    const item = result.results[0];
    ok(hasIssue(item, 'cover-missing'), 'cover-missing');
    eq(issueOf(item, 'cover-missing').level, 'warn', 'level=warn');
    eq(item.status, 'warn', 'status=warn');
    eq(item.cover.checked, false, 'cover.checked=false');
  });

  await t('JS 壳页面抓不到封面 -> cover-unverifiable，不报 cover-missing', async () => {
    const result = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(COVER, ''),
      fetchMeta: async () => okMeta({ shell: true, coverUrl: '' }),
    });
    const item = result.results[0];
    ok(hasIssue(item, 'cover-unverifiable'), 'cover-unverifiable');
    ok(!hasIssue(item, 'cover-missing'), '不应报 cover-missing');
    eq(
      issueOf(item, 'cover-unverifiable').message,
      '平台页面由脚本渲染，抓不到封面，请人工核对',
      'message'
    );
    eq(item.status, 'warn', 'status=warn');
  });

  await t('批次没有封面 -> cover-unverifiable', async () => {
    const result = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch('', ''),
      fetchMeta: async () => okMeta(),
    });
    const item = result.results[0];
    ok(hasIssue(item, 'cover-unverifiable'), 'cover-unverifiable');
    eq(issueOf(item, 'cover-unverifiable').message, '本批次没有封面，无法比对', 'message');
    eq(item.cover.expectedCount, 0, 'expectedCount=0');
  });

  await t('封面下载失败 / 非图片 / 超过 12MB -> cover-missing', async () => {
    const failed = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(COVER, ''),
      fetchMeta: async () => okMeta({ coverUrl: 'https://cdn.example.com/cover.png' }),
      fetchImage: async () => ({ ok: false, buffer: null, contentType: '', error: '模拟下载失败' }),
    });
    ok(hasIssue(failed.results[0], 'cover-missing'), '下载失败 cover-missing');

    const notImage = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(COVER, ''),
      fetchMeta: async () => okMeta({ coverUrl: 'https://cdn.example.com/cover.png' }),
      fetchImage: async () => ({
        ok: true,
        buffer: Buffer.from('<html>not image</html>'),
        contentType: 'text/html',
        error: '',
      }),
    });
    ok(hasIssue(notImage.results[0], 'cover-missing'), '非图片 cover-missing');

    const tooLarge = await checkLinks({
      text: '公众号 https://mp.weixin.qq.com/s/abc',
      batch: makeWechatBatch(COVER, ''),
      fetchMeta: async () => okMeta({ coverUrl: 'https://cdn.example.com/cover.png' }),
      fetchImage: async () => ({
        ok: true,
        buffer: Buffer.alloc(12 * 1024 * 1024 + 1),
        contentType: 'image/png',
        error: '',
      }),
    });
    ok(hasIssue(tooLarge.results[0], 'cover-missing'), '超 12MB cover-missing');
    ok(/12MB/.test(issueOf(tooLarge.results[0], 'cover-missing').message), 'message 提到 12MB');
  });

  await t('封面下载拒绝本机 / 内网地址，且不调用全局 fetch', async () => {
    const originalFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      throw new Error('不应请求内网封面');
    };
    try {
      const result = await checkLinks({
        text: '公众号 https://mp.weixin.qq.com/s/abc',
        batch: makeWechatBatch(COVER, ''),
        fetchMeta: async () => okMeta({ coverUrl: 'http://127.0.0.1:9999/cover.png' }),
      });
      eq(calls, 0, '内网封面不应发出请求');
      ok(hasIssue(result.results[0], 'cover-missing'), '抓不到封面 -> cover-missing');
    } finally {
      global.fetch = originalFetch;
    }
  });

  await t('标题相似度：一致不报，差异大报 title-mismatch', async () => {
    const matched = await checkLinks({
      text: '抖音 https://www.douyin.com/video/1',
      batch: makeBatch(),
      fetchMeta: async () => okMeta({ title: '我的作品标题 - 抖音' }),
    });
    eq(matched.results[0].titleSimilarity, 1, '相似度');
    ok(!hasIssue(matched.results[0], 'title-mismatch'), '一致不报');

    const mismatched = await checkLinks({
      text: '抖音 https://www.douyin.com/video/1',
      batch: makeBatch(),
      fetchMeta: async () => okMeta({ title: '完全无关的标题' }),
    });
    const item = mismatched.results[0];
    ok(item.titleSimilarity < 0.35, '相似度 < 0.35');
    ok(hasIssue(item, 'title-mismatch'), 'title-mismatch');
    eq(issueOf(item, 'title-mismatch').level, 'warn', 'level=warn');

    const empty = await checkLinks({
      text: '抖音 https://www.douyin.com/video/1',
      batch: makeBatch(),
      fetchMeta: async () => okMeta({ title: '' }),
    });
    eq(empty.results[0].titleSimilarity, null, '空标题不计算');
    ok(!hasIssue(empty.results[0], 'title-mismatch'), '空标题跳过');
  });

  await t('titleDice 字符 bigram Dice 系数', () => {
    eq(titleDice('我的作品标题', '我的作品标题'), 1, '完全相同');
    eq(titleDice('我的作品标题！', '我的作品标题'), 1, '标点不影响');
    eq(titleDice('', '我的作品标题'), 0, '空字符串');
    eq(titleDice('完全无关的标题', '我的作品标题') < 0.35, true, '差异大');
  });

  await t('B 站 API 结果在 checkLinks 中正常使用', async () => {
    const fake = makeFakeFetch(() =>
      jsonResponse({
        code: 0,
        data: { title: 'B 站标题', desc: 'B 站简介', pic: '//i0.hdslb.com/bfs/archive/cover.jpg' },
      })
    );
    const result = await checkLinks({
      text: 'B站 https://www.bilibili.com/video/BV1xx411c7mD',
      fetchMeta: (url, options) => fetchPageMeta(url, { fetchImpl: fake.fn, timeoutMs: options.timeoutMs }),
      fetchImage: async () => ({ ok: false, buffer: null, contentType: '', error: '未使用' }),
    });
    const item = result.results[0];
    eq(item.page.ok, true, 'page.ok');
    eq(item.page.blocked, false, 'API 成功不 blocked');
    eq(item.page.title, 'B 站标题', '标题');
    eq(item.status, 'ok', '无批次无问题');
    eq(fake.calls.length, 1, '只请求 API');
  });
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

(async () => {
  console.log('link-check 离线测试');
  console.log('临时目录：' + TMP);

  try {
    await testExtractEntries();
    await testDetectPlatform();
    await testNormalizeUrl();
    await testFetchPageMeta();
    await testImageFingerprint();
    await testCheckLinksBasics();
    await testCheckLinksCovers();
  } catch (err) {
    record(false, '测试运行异常', err && (err.stack || err.message || err));
  }

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
  if (fail > 0) process.exitCode = 1;
})();
