'use strict';

/**
 * MediaCrawler 桥接层。
 *
 * 设计约束（来自本机实测）：
 * - MediaCrawler 的 Playwright 默认找 chromium-1248，本机只有 1243；
 *   B站/快手/微博还会硬编码 channel=chrome，所以统一走 mediacrawler_runner.py 打补丁。
 * - MediaCrawler 的临时目录默认落在 C:\Windows\temp，本机会 EPERM，必须指到工作区。
 * - 平台即使看公开视频也要求登录，所以每次运行都要把 account-hub 账号浏览器的 cookie 传进去。
 * - cookie 只能在 5178 服务进程内取：另起 node 进程会抢账号 profile 锁。
 *
 * 这里不做「失败就假装成功」：拿不到 cookie / 未登录都返回 needLogin，
 * 由调用方决定回退原生采集还是提示用户。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const store = require('./store');
const browser = require('./browser');
const accountHome = require('./account-home');
const { getPlatform } = require('./platforms');

const PLATFORM_MAP = {
  douyin: 'dy',
  xiaohongshu: 'xhs',
  kuaishou: 'ks',
  bilibili: 'bili',
  weibo: 'wb',
  tieba: 'tieba',
  zhihu: 'zhihu',
};

const PLATFORM_LABELS = {
  dy: '抖音',
  xhs: '小红书',
  ks: '快手',
  bili: 'B站',
  wb: '微博',
  tieba: '贴吧',
  zhihu: '知乎',
};

// 按平台主域取 Cookie，避免把 m./space. 等子域的同名 Cookie 一起塞给 MC。
const COOKIE_URLS = {
  douyin: 'https://www.douyin.com',
  xiaohongshu: 'https://www.xiaohongshu.com',
  kuaishou: 'https://www.kuaishou.com',
  bilibili: 'https://www.bilibili.com',
  weibo: 'https://weibo.com',
  tieba: 'https://tieba.baidu.com',
  zhihu: 'https://www.zhihu.com',
};

const LOG_LIMIT = 200 * 1024;
const COOKIE_TTL_MS = 30 * 1000;

function secondsToIso(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  // 有的平台给毫秒，有的给秒；大于 10^12 按毫秒处理。
  const ms = n > 1e12 ? n : n * 1000;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : '';
}

function pickFirst(...values) {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && !v.trim()) continue;
    if (Array.isArray(v) && !v.length) continue;
    return v;
  }
  return '';
}

function statsFrom(raw) {
  return {
    views: Number(pickFirst(raw.video_play_count, raw.viewd_count, raw.play_count, 0)) || 0,
    likes: Number(pickFirst(raw.liked_count, raw.like_count, 0)) || 0,
    comments: Number(pickFirst(raw.comment_count, raw.video_comment, raw.comments_count, 0)) || 0,
    shares: Number(pickFirst(raw.share_count, raw.shared_count, raw.video_share_count, 0)) || 0,
    favorites: Number(pickFirst(raw.collected_count, raw.video_favorite_count, 0)) || 0,
  };
}

/**
 * 把 MediaCrawler 各平台 JSONL 行统一成 account-hub contents 行。
 * extId 必须和原生适配器一致，否则同一作品会被 upsertContents 当成两条。
 */
function normalizeItem(platform, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = PLATFORM_MAP[platform] || platform;
  let extId = '';
  let title = '';
  let desc = '';
  let url = '';
  let cover = '';
  let publishedAt = '';
  let extra = {};

  if (code === 'dy') {
    extId = String(pickFirst(raw.aweme_id, raw.awemeId, ''));
    title = String(pickFirst(raw.title, raw.desc, '')).trim();
    desc = String(pickFirst(raw.desc, '')).trim();
    url = String(pickFirst(raw.aweme_url, extId ? `https://www.douyin.com/video/${extId}` : ''));
    cover = String(pickFirst(raw.cover_url, raw.cover, ''));
    publishedAt = secondsToIso(raw.create_time);
  } else if (code === 'xhs') {
    extId = String(pickFirst(raw.note_id, raw.noteId, ''));
    title = String(pickFirst(raw.title, raw.desc, '')).trim();
    desc = String(pickFirst(raw.desc, '')).trim();
    url = String(pickFirst(raw.note_url, extId ? `https://www.xiaohongshu.com/explore/${extId}` : ''));
    const images = String(pickFirst(raw.image_list, raw.imageList, ''));
    cover = String(pickFirst(raw.cover_url, raw.cover, images.split(',')[0], ''));
    publishedAt = secondsToIso(pickFirst(raw.time, raw.create_time));
    if (raw.xsec_token) extra.nonceId = String(raw.xsec_token);
  } else if (code === 'bili') {
    extId = String(pickFirst(raw.video_id, raw.bvid, raw.aid, ''));
    title = String(pickFirst(raw.title, '')).trim();
    desc = String(pickFirst(raw.desc, '')).trim();
    url = String(pickFirst(raw.video_url, extId ? `https://www.bilibili.com/video/av${extId}` : ''));
    cover = String(pickFirst(raw.video_cover_url, raw.cover, ''));
    publishedAt = secondsToIso(pickFirst(raw.create_time, raw.pubdate));
  } else if (code === 'ks') {
    extId = String(pickFirst(raw.video_id, raw.photo_id, ''));
    title = String(pickFirst(raw.title, raw.desc, '')).trim();
    desc = String(pickFirst(raw.desc, '')).trim();
    url = String(pickFirst(raw.video_url, extId ? `https://www.kuaishou.com/short-video/${extId}` : ''));
    cover = String(pickFirst(raw.video_cover_url, raw.cover, ''));
    publishedAt = secondsToIso(pickFirst(raw.create_time, raw.time));
  } else if (code === 'wb') {
    extId = String(pickFirst(raw.note_id, raw.id, ''));
    title = String(pickFirst(raw.content, raw.text, '')).replace(/<[^>]+>/g, '').trim();
    desc = title;
    url = String(pickFirst(raw.note_url, extId ? `https://m.weibo.cn/detail/${extId}` : ''));
    cover = String(pickFirst(raw.cover_url, raw.cover, ''));
    publishedAt = secondsToIso(pickFirst(raw.create_time, raw.created_at));
  } else {
    extId = String(pickFirst(raw.note_id, raw.video_id, raw.id, raw.aweme_id, ''));
    title = String(pickFirst(raw.title, raw.content, raw.desc, '')).trim();
    desc = String(pickFirst(raw.desc, raw.content, '')).trim();
    url = String(pickFirst(raw.note_url, raw.video_url, raw.url, ''));
    cover = String(pickFirst(raw.cover_url, raw.video_cover_url, raw.cover, ''));
    publishedAt = secondsToIso(raw.create_time);
  }

  if (!extId && !title) return null;
  if (!extId) extId = title;
  return Object.assign({
    extId,
    title: title || desc || extId,
    desc,
    url,
    cover,
    publishedAt: publishedAt || new Date().toISOString(),
    stats: statsFrom(raw),
    source: 'mediacrawler',
    sourceKeyword: String(raw.source_keyword || ''),
  }, extra);
}

function normalizeIdList(value) {
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function looksLoggedOut(text) {
  const s = String(text || '');
  return /登录流程结束后仍未登录|账号未登录|请确认扫码|未登录|login required|please login|not logged in/i.test(s);
}

function createMediaCrawler(options = {}) {
  const dataDir = options.dataDir || store.DATA_DIR;
  const vendorDir = options.vendorDir || path.join(__dirname, '..', 'vendor', 'MediaCrawler');
  const pythonPath = options.pythonPath || path.join(vendorDir, '.venv', 'Scripts', 'python.exe');
  const runnerPath = options.runnerPath || path.join(__dirname, 'mediacrawler_runner.py');
  const chromiumPath = options.chromiumPath || (browser.EXEC && browser.EXEC.path) || '';
  const spawnImpl = options.spawn || spawn;
  const fsImpl = options.fs || fs;
  const browserImpl = options.browser || browser;
  const storeImpl = options.store || store;
  const homeImpl = options.accountHome || accountHome;
  const defaultTimeout = Number(options.timeoutMs || process.env.AH_MC_TIMEOUT_MS || 180000);
  // Python 以低完整性级别运行，data/ 目录没有 Low Mandatory Label，Python 无法写入；
  // 项目根目录带 Low Label，把 MC 的临时目录和输出目录放到根目录下的隐藏目录。
  const workRoot = options.workRoot || path.join(__dirname, '..');
  const runsRoot = options.runsRoot || path.join(workRoot, '.mc-runs');
  const tmpRoot = options.tmpRoot || path.join(workRoot, '.mc-tmp');
  const cookieCache = new Map();

  function exists(file) {
    try { return fsImpl.existsSync(file); } catch (e) { return false; }
  }

  function status() {
    const missing = [];
    if (!exists(path.join(vendorDir, 'main.py'))) missing.push('vendor/MediaCrawler');
    if (!exists(pythonPath)) missing.push('Python 虚拟环境（vendor/MediaCrawler/.venv）');
    if (!exists(runnerPath)) missing.push('桥接脚本（lib/mediacrawler_runner.py）');
    return {
      engine: 'mediacrawler',
      available: missing.length === 0,
      missing,
      vendorDir,
      pythonPath,
      chromiumPath,
      runnerPath,
      platforms: Object.keys(PLATFORM_MAP).map((id) => ({
        platform: id,
        code: PLATFORM_MAP[id],
        name: PLATFORM_LABELS[PLATFORM_MAP[id]],
        supported: ['dy', 'xhs', 'ks', 'bili', 'wb'].includes(PLATFORM_MAP[id]),
      })),
      supportedPlatforms: Object.keys(PLATFORM_MAP).filter((id) =>
        ['dy', 'xhs', 'ks', 'bili', 'wb'].includes(PLATFORM_MAP[id])),
    };
  }

  function ensureAvailable() {
    const s = status();
    if (s.available) return s;
    const err = new Error('MediaCrawler 尚未就绪：缺少 ' + s.missing.join('、'));
    err.status = 503;
    err.code = 'MC_NOT_INSTALLED';
    throw err;
  }

  function codeFor(platform) {
    return PLATFORM_MAP[platform] || '';
  }

  function isSupported(platform) {
    return !!PLATFORM_MAP[platform];
  }

  function findAccount(platform, accountId, platformCode) {
    if (accountId) {
      const acc = storeImpl.getAccount(accountId);
      if (acc) return acc;
    }
    const accounts = storeImpl.listAccounts().filter((a) => a.platform === platform);
    return accounts.find((a) => a.loginState === 'logged_in') || accounts[0] || null;
  }

  function accountHomeUrl(acc) {
    const r = homeImpl.resolvePlatformHomeLink(acc.platform, acc);
    return (r && r.url) || '';
  }

  async function cookiesForAccount(acc) {
    if (!acc) {
      const err = new Error('没有可用的账号，无法获取 MediaCrawler 登录态');
      err.status = 400;
      err.code = 'MC_NO_ACCOUNT';
      throw err;
    }
    const cached = cookieCache.get(acc.id);
    if (cached && Date.now() - cached.at < COOKIE_TTL_MS) return cached.value;

    let opened;
    try {
      const home = accountHomeUrl(acc) || (getPlatform(acc.platform) || {}).homeUrl;
      opened = await Promise.race([
        browserImpl.open(acc, { headless: true, url: home || undefined }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('打开账号浏览器超时')), 45000)),
      ]);
    } catch (e) {
      const err = new Error('读取账号 Cookie 失败：' + (e.message || e));
      err.status = 502;
      err.code = 'MC_COOKIE_FAILED';
      throw err;
    }
    let cookies = [];
    try {
      const cookieUrl = COOKIE_URLS[acc.platform];
      cookies = cookieUrl ? await opened.context.cookies([cookieUrl]) : await opened.context.cookies();
    } catch (e) {
      const err = new Error('读取账号 Cookie 失败：' + (e.message || e));
      err.status = 502;
      err.code = 'MC_COOKIE_FAILED';
      throw err;
    }
    // 同一 Cookie 名可能出现在多个子域/路径下；MC 只按 name 建字典，重复项会互相覆盖。
    const seen = new Set();
    const parts = [];
    for (const c of cookies) {
      if (!c || !c.name || c.value === undefined || c.value === '') continue;
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      parts.push(`${c.name}=${c.value}`);
    }
    const value = parts.join('; ');
    if (!value) {
      const err = new Error('账号浏览器里没有 Cookie，请先在账号管理里打开浏览器确认登录');
      err.status = 400;
      err.code = 'MC_NO_COOKIE';
      throw err;
    }
    cookieCache.set(acc.id, { at: Date.now(), value });
    return value;
  }

  function buildArgs(o) {
    const code = codeFor(o.platform);
    if (!code) {
      const err = new Error(`MediaCrawler 不支持平台 ${o.platform}`);
      err.status = 400;
      err.code = 'MC_PLATFORM_UNSUPPORTED';
      throw err;
    }
    const args = [
      '--platform', code,
      '--lt', 'cookie',
      '--cookies', o.cookies || '',
      '--save_data_option', 'jsonl',
      '--save_data_path', o.runDir,
      '--headless', 'yes',
      '--get_comment', 'no',
      '--get_sub_comment', 'no',
      '--get_media', o.getMedia ? 'yes' : 'no',
      '--crawler_max_notes_count', String(o.maxNotes || 15),
      '--max_concurrency_num', '1',
      '--enable_ip_proxy', 'no',
    ];
    if (o.type === 'detail') args.push('--type', 'detail', '--specified_id', normalizeIdList(o.ids).join(','));
    else if (o.type === 'creator') args.push('--type', 'creator', '--creator_id', normalizeIdList(o.creatorIds).join(','));
    else args.push('--type', 'search', '--keywords', String(o.keywords || ''), '--start', '1');
    return args;
  }

  function spawnRun(args, env, timeoutMs) {
    return new Promise((resolve) => {
      const started = Date.now();
      let child;
      try {
        child = spawnImpl(pythonPath, [runnerPath].concat(args), {
          cwd: vendorDir,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        return resolve({ ok: false, error: e.message || String(e), code: 'MC_SPAWN_FAILED', durationMs: 0 });
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const append = (target, chunk) => {
        if (target.length >= LOG_LIMIT) return target;
        return (target + chunk.toString('utf8')).slice(0, LOG_LIMIT);
      };
      if (child.stdout) child.stdout.on('data', (c) => { stdout = append(stdout, c); });
      if (child.stderr) child.stderr.on('data', (c) => { stderr = append(stderr, c); });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch (e) {}
        resolve({
          ok: false,
          error: `MediaCrawler 运行超时（${Math.round(timeoutMs / 1000)} 秒）`,
          code: 'MC_TIMEOUT',
          stdout, stderr,
          durationMs: Date.now() - started,
        });
      }, Math.max(1000, timeoutMs));

      const done = (codeValue, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: codeValue === 0,
          exitCode: codeValue,
          signal: signal || '',
          stdout, stderr,
          durationMs: Date.now() - started,
        });
      };
      child.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: e.message || String(e), code: 'MC_SPAWN_FAILED', stdout, stderr, durationMs: Date.now() - started });
      });
      child.on('close', done);
    });
  }

  function walkFiles(dir, out) {
    let entries = [];
    try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkFiles(full, out);
      else if (/\.jsonl$/i.test(ent.name)) out.push(full);
    }
    return out;
  }

  function parseRunOutput(runDir, platform) {
    const code = codeFor(platform) || platform;
    const preferred = path.join(runDir, code);
    const files = [];
    if (exists(preferred)) walkFiles(preferred, files);
    if (!files.length) walkFiles(runDir, files);
    const items = [];
    const seen = new Set();
    for (const file of files) {
      let text = '';
      try { text = fsImpl.readFileSync(file, 'utf8'); } catch (e) { continue; }
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const normalized = normalizeItem(platform, JSON.parse(trimmed));
          if (!normalized) continue;
          const key = normalized.extId + '|' + normalized.url;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(normalized);
        } catch (e) {
          // 半行/坏行跳过，不能让一条脏数据毁掉整次采集
        }
      }
    }
    return items;
  }

  function tailLog(res) {
    const text = [res && res.stderr, res && res.stdout].filter(Boolean).join('\n').trim();
    return text ? text.slice(-2000) : '';
  }

  async function run(o = {}) {
    ensureAvailable();
    const type = o.type === 'detail' || o.type === 'creator' ? o.type : 'search';
    if (type === 'search' && !String(o.keywords || '').trim()) {
      const err = new Error('MediaCrawler 搜索需要关键词');
      err.status = 400;
      err.code = 'MC_NO_KEYWORD';
      throw err;
    }
    const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const runDir = path.join(runsRoot, runId);
    fsImpl.mkdirSync(runDir, { recursive: true });
    fsImpl.mkdirSync(tmpRoot, { recursive: true });
    const args = buildArgs(Object.assign({}, o, { type, runDir }));
    const env = Object.assign({}, process.env, {
      AH_MC_DIR: vendorDir,
      AH_MC_CHROMIUM: chromiumPath,
      AH_MC_TMP: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      MPLCONFIGDIR: path.join(tmpRoot, 'matplotlib'),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      NO_COLOR: '1',
    });
    const res = await spawnRun(args, env, Number(o.timeoutMs || defaultTimeout));
    const items = parseRunOutput(runDir, o.platform);
    const logText = tailLog(res);
    const base = {
      engine: 'mediacrawler',
      runDir,
      items,
      total: items.length,
      durationMs: res.durationMs,
      exitCode: res.exitCode,
      stdout: (res.stdout || '').slice(-4000),
      stderr: (res.stderr || '').slice(-4000),
      command: [pythonPath, runnerPath].concat(args),
    };
    if (items.length) {
      return Object.assign({ ok: true }, base);
    }
    if (res.code === 'MC_TIMEOUT') return Object.assign({ ok: false, reason: res.error, code: res.code }, base);
    if (res.code === 'MC_SPAWN_FAILED') return Object.assign({ ok: false, reason: res.error, code: res.code }, base);
    if (looksLoggedOut(logText)) {
      return Object.assign({
        ok: false,
        needLogin: true,
        reason: 'MediaCrawler 未登录：账号 Cookie 可能已失效，请先在账号管理里重新登录',
        code: 'MC_NEED_LOGIN',
      }, base);
    }
    return Object.assign({
      ok: false,
      reason: logText ? 'MediaCrawler 未返回数据：' + logText.split(/\r?\n/).filter(Boolean).slice(-3).join(' / ') : 'MediaCrawler 未返回数据',
      code: 'MC_EMPTY',
    }, base);
  }

  async function collectAccount(acc, opts = {}) {
    if (!acc || !isSupported(acc.platform)) {
      return { ok: false, engine: 'mediacrawler', reason: `MediaCrawler 不支持平台 ${acc && acc.platform}`, code: 'MC_PLATFORM_UNSUPPORTED' };
    }
    const home = accountHomeUrl(acc);
    if (!home) {
      return { ok: false, engine: 'mediacrawler', reason: '该账号没有可用的主页链接，MediaCrawler 无法按创作者采集', code: 'MC_NO_HOME' };
    }
    let cookies;
    try {
      cookies = await cookiesForAccount(acc);
    } catch (e) {
      return { ok: false, engine: 'mediacrawler', needLogin: true, reason: e.message, code: e.code || 'MC_COOKIE_FAILED' };
    }
    const r = await run({
      platform: acc.platform,
      type: 'creator',
      creatorIds: [home],
      cookies,
      maxNotes: Number(opts.maxNotes || opts.limit || 15),
      timeoutMs: opts.timeoutMs,
      getMedia: false,
    });
    if (!r.ok) return Object.assign({ engine: 'mediacrawler', needLogin: !!r.needLogin }, r);
    const saved = storeImpl.upsertContents(acc.id, acc.platform, r.items, 'live');
    return {
      ok: true,
      engine: 'mediacrawler',
      items: r.items.length,
      added: saved.added,
      updated: saved.updated,
      total: saved.total,
      runDir: r.runDir,
      cached: false,
    };
  }

  async function searchAccount(acc, opts = {}) {
    const q = String(opts.q || opts.keyword || '').trim();
    if (!q) {
      const err = new Error('请输入搜索关键词');
      err.status = 400;
      throw err;
    }
    if (!acc || !isSupported(acc.platform)) {
      return { ok: false, engine: 'mediacrawler', reason: `MediaCrawler 不支持平台 ${acc && acc.platform}`, code: 'MC_PLATFORM_UNSUPPORTED' };
    }
    let cookies;
    try {
      cookies = await cookiesForAccount(acc);
    } catch (e) {
      return { ok: false, engine: 'mediacrawler', needLogin: true, reason: e.message, code: e.code || 'MC_COOKIE_FAILED' };
    }
    const r = await run({
      platform: acc.platform,
      type: 'search',
      keywords: q,
      cookies,
      maxNotes: Number(opts.limit || 15),
      timeoutMs: opts.timeoutMs,
    });
    if (!r.ok) return Object.assign({ engine: 'mediacrawler', needLogin: !!r.needLogin }, r);
    const saved = storeImpl.upsertContents(acc.id, acc.platform, r.items, 'live');
    return {
      ok: true,
      engine: 'mediacrawler',
      q,
      fetched: r.items.length,
      pages: 1,
      matched: r.items.length,
      items: r.items,
      added: saved.added,
      updated: saved.updated,
      runDir: r.runDir,
    };
  }

  /**
   * 按链接取详情：链接校验用。一次 run 处理同一平台的一批链接，避免每条链接
   * 都启动一个 Python/Chromium。返回 Map<url, normalizedItem>。
   */
  async function fetchDetails(o = {}) {
    const urls = normalizeIdList(o.urls);
    if (!urls.length) return new Map();
    const platform = o.platform;
    if (!isSupported(platform)) {
      const err = new Error(`MediaCrawler 不支持平台 ${platform}`);
      err.status = 400;
      err.code = 'MC_PLATFORM_UNSUPPORTED';
      throw err;
    }
    const acc = findAccount(platform, o.accountId);
    let cookies = '';
    try {
      cookies = await cookiesForAccount(acc);
    } catch (e) {
      const err = new Error(e.message);
      err.status = e.status || 400;
      err.code = e.code || 'MC_COOKIE_FAILED';
      err.needLogin = true;
      throw err;
    }
    const r = await run({
      platform,
      type: 'detail',
      ids: urls,
      cookies,
      maxNotes: urls.length,
      timeoutMs: o.timeoutMs,
    });
    const map = new Map();
    if (!r.ok) {
      const err = new Error(r.reason || 'MediaCrawler 详情抓取失败');
      err.status = 502;
      err.code = r.code || 'MC_DETAIL_FAILED';
      err.needLogin = !!r.needLogin;
      err.partial = r;
      throw err;
    }
    const byExt = new Map(r.items.map((it) => [String(it.extId), it]));
    for (const url of urls) {
      const id = extractIdFromUrl(url);
      const hit = id && byExt.get(String(id)) || r.items.find((it) => it.url && url.includes(String(it.extId)));
      if (hit) map.set(url, hit);
    }
    // 只有一条链接时，平台重定向/ID 形式不同也能对上
    if (!map.size && r.items.length === 1) map.set(urls[0], r.items[0]);
    return map;
  }

  async function probeUploads(acc, o = {}) {
    if (!acc) return { ok: false, reason: '未指定账号', code: 'MC_NO_ACCOUNT' };
    const home = accountHomeUrl(acc);
    if (!home) return { ok: false, reason: '该账号没有主页链接，无法核对上传', code: 'MC_NO_HOME' };
    let cookies;
    try {
      cookies = await cookiesForAccount(acc);
    } catch (e) {
      return { ok: false, needLogin: true, reason: e.message, code: e.code || 'MC_COOKIE_FAILED' };
    }
    const r = await run({
      platform: acc.platform,
      type: 'creator',
      creatorIds: [home],
      cookies,
      maxNotes: Number(o.limit || 15),
      timeoutMs: o.timeoutMs,
    });
    if (!r.ok) return Object.assign({ needLogin: !!r.needLogin }, r);
    return { ok: true, engine: 'mediacrawler', items: r.items, total: r.items.length, runDir: r.runDir };
  }

  return {
    platformMap: PLATFORM_MAP,
    status,
    isSupported,
    codeFor,
    normalizeItem,
    run,
    collectAccount,
    searchAccount,
    fetchDetails,
    probeUploads,
    findAccount,
    cookiesForAccount,
    parseRunOutput,
    buildArgs,
    _internal: { runsRoot, tmpRoot, spawnRun },
  };
}

function extractIdFromUrl(url) {
  const s = String(url || '');
  let m = s.match(/bilibili\.com\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
  if (m) return m[1].replace(/^av/i, '');
  m = s.match(/douyin\.com\/video\/(\d+)/);
  if (m) return m[1];
  m = s.match(/xiaohongshu\.com\/(?:explore|discovery\/item)\/([0-9a-f]+)/i);
  if (m) return m[1];
  m = s.match(/kuaishou\.com\/short-video\/([0-9A-Za-z_-]+)/);
  if (m) return m[1];
  m = s.match(/weibo\.(?:com|cn)\/(?:detail|\d+)\/([0-9A-Za-z]+)/);
  if (m) return m[1];
  return '';
}

const singleton = createMediaCrawler();

module.exports = Object.assign({}, singleton, {
  PLATFORM_MAP,
  PLATFORM_LABELS,
  createMediaCrawler,
  normalizeItem,
  extractIdFromUrl,
});
