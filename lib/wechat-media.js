'use strict';

/* ================= 微信本机素材：原图 / 原视频（只读） =================
   背景：微信 4.x（Weixin.exe）把聊天里的图片、视频落在本机，但都做了处理：
     · 视频：明文 mp4，只是文件名叫 32 位 hash，肉眼找不到是哪个会话发的
     · 图片：每张图三种变体，都是自定义封装（.dat），要按账号密钥解一次
   本模块负责把「磁盘上的加密/散乱文件」还原成「能看、能下载、能导进批次台」的素材。

   只读边界（重要）：
     1. 微信目录一律只读：不写、不删、不改名；文件被微信独占时降级跳过
     2. 所有写操作只落在 AccountHub 自己的 data/ 下（缓存、收件箱、状态）
     3. 暴露给 HTTP 的 id 只认扫描产出的条目，绝不拼接客户端传来的路径

   目录布局（以本机 D:\weixin\xwechat_files\wxid_xxx_03e9 为例）：
     msg\attach\<md5(会话名)>\<YYYY-MM>\Img\<32hex>.dat      原图/中图（wxgf/HEVC 或 jpg/png）
                                        <32hex>_t.dat        缩略图（jpg）
                                        <32hex>_h.dat        高清变体（png/jpg，比 base 更清晰）
     msg\attach\<md5>\<YYYY-MM>\Rec\<id>\V\*.mp4              明文视频（聊天记录里的）
     msg\video\<YYYY-MM>\<32hex>.mp4                          明文视频（压缩版）
                                   <32hex>_raw.mp4            原视频（体积最大，优先导出这个）
                                   <32hex>.jpg / _thumb.jpg   封面
     msg\attach\<md5>\<YYYY-MM>\Rec\<id>\F\**\*.jpg           以「文件」形式发出的图片，本来就是明文

   DAT（图片）封装格式（本机 2173 个样本实测定案）：
     [0..15)  文件头 07 08 56 32 08 07 | 00 04 00 00 | u32le(b10) | 01
     [15..)   AES-128-ECB 密文区，长度 aesLen = size - 15 - b10
              小图布局：aesLen 通常 1040（1024 明文 + 16 字节 PKCS#7 填充），
                        b10 是尾部长度，尾部逐字节 XOR 同一个 key
              大图布局：b10 = 1048576（1MB），AES 只覆盖前 1024 字节，
                        从偏移 1055 开始是明文，不再 XOR
     密钥（账号级，纯本地派生，不需要注入微信进程）：
        aesKey = md5(str(UIN) + 微信ID(不带 _xxxx 后缀)) 的十六进制前 16 个字符的 ASCII 字节
        xorKey = UIN & 0xFF
       UIN 的发现方式：%APPDATA%\Tencent\xwechat\net\kvcomm\<UIN>_<...>_ready.statistic 文件名首段，
       再用 md5(str(UIN)) 的前 2 个字节 hex == 账号目录后缀 校验（本机 286546864 → 03e9 ✔）。

   微信 4.2 的图片有一部分是 wxgf 封装的 HEVC 静帧，浏览器不能直接显示：
   剥到 HEVC 起始码后交给本机 ffmpeg 抽一帧转 JPEG（结果落缓存，不重复转）。
*/

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const DAT_HEADER = 15;
const SMALL_AES_LEN = 1040;
const INDEX_TTL = 8000;
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.wmv']);
const MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  hevc: 'application/octet-stream',
};

/* ---------------- 小工具 ---------------- */

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

function safeList(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return [];
  }
}

function statOrNull(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? st : null;
  } catch (_) {
    return null;
  }
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch (_) {
    return false;
  }
}

function posix(rel) {
  return String(rel).split(path.sep).join('/');
}

function hashOf(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function stampOf(ms) {
  const d = new Date(Number(ms) || Date.now());
  return (
    d.getFullYear() +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    '_' +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

function dayOf(ms) {
  const d = new Date(Number(ms) || Date.now());
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function mb(bytes) {
  return Math.round((Number(bytes) || 0) / 1048576 * 10) / 10;
}

/* ---------------- 数据根 / 账号 / UIN / 密钥 ---------------- */

function candidateRoots() {
  const list = [];
  const explicit = (process.env.AH_WECHAT_DIR || '').trim();
  if (explicit) list.push(explicit);
  list.push('D:\\weixin\\xwechat_files');
  const home = os.homedir();
  list.push(path.join(home, 'Documents', 'xwechat_files'));
  list.push(path.join(home, 'Documents', 'WeChat Files'));
  return list;
}

function resolveRoot() {
  // 显式指定了就只认它：否则测试/多开环境里一个笔误就会悄悄读回真实微信目录
  const explicit = (process.env.AH_WECHAT_DIR || '').trim();
  if (explicit) return isDir(explicit) ? path.resolve(explicit) : null;
  for (const dir of candidateRoots()) {
    if (!dir) continue;
    if (isDir(dir)) return path.resolve(dir);
  }
  return null;
}

/** wxid_xxx_03e9 这种目录名：后 4 位 hex 是 md5(UIN) 的前 2 字节，用来反查 UIN */
function listAccounts(root) {
  const base = root || resolveRoot();
  if (!base) return [];
  const out = [];
  for (const entry of safeList(base)) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const match = /^(wxid_[A-Za-z0-9_-]+)_([0-9a-f]{4})$/i.exec(name);
    if (!match) continue;
    if (!isDir(path.join(base, name, 'msg'))) continue;
    out.push({
      dirName: name,
      wxid: match[1],
      suffix: match[2].toLowerCase(),
      dir: path.join(base, name),
    });
  }
  return out;
}

function kvcommDir() {
  const explicit = (process.env.AH_WECHAT_KVCOMM || '').trim();
  if (explicit) return explicit;
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Tencent', 'xwechat', 'net', 'kvcomm');
}

/** kvcomm 目录里的文件名首段就是 UIN：286546864_4065599501_1_..._ready.statistic */
function uinCandidates() {
  const dir = kvcommDir();
  const out = [];
  for (const entry of safeList(dir)) {
    const match = /^(\d{6,11})(?:_|\.)/.exec(entry.name);
    if (!match) continue;
    const value = Number(match[1]);
    if (!Number.isSafeInteger(value) || value <= 0) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function uinMatchesSuffix(uin, suffix) {
  const hex = crypto.createHash('md5').update(String(uin), 'utf8').digest('hex');
  return hex.startsWith(String(suffix || '').toLowerCase().slice(0, 4));
}

/** 账号级密钥：aesKey 是「md5 十六进制串的前 16 个字符」而不是摘要本身，这点最容易错 */
function deriveKeys(uin, wxid) {
  const account = String(wxid || '').trim();
  if (!Number.isSafeInteger(Number(uin)) || Number(uin) <= 0) throw new Error('UIN 不合法');
  if (!account) throw new Error('微信 ID 不能为空');
  const digest = crypto.createHash('md5').update(String(uin) + account, 'utf8').digest('hex');
  return {
    uin: Number(uin),
    wxid: account,
    digest,
    aesKey: Buffer.from(digest.slice(0, 16), 'ascii'),
    xorKey: Number(uin) & 0xff,
  };
}

/* ---------------- DAT 解码 ---------------- */

function decryptAesEcb(buffer, key) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(buffer), decipher.final()]);
}

/** PKCS#7 去填充；填充字节不自洽就原样返回（避免把正常数据截断） */
function stripPkcs7(buffer) {
  if (!buffer.length) return buffer;
  const pad = buffer[buffer.length - 1];
  if (pad < 1 || pad > 16 || pad > buffer.length) return buffer;
  for (let i = buffer.length - pad; i < buffer.length; i++) {
    if (buffer[i] !== pad) return buffer;
  }
  return buffer.subarray(0, buffer.length - pad);
}

function sniff(buffer) {
  if (!buffer || buffer.length < 4) return { type: 'unknown', ext: '', mime: '' };
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { type: 'jpeg', ext: 'jpg', mime: 'image/jpeg' };
  if (buffer.readUInt32BE(0) === 0x89504e47) return { type: 'png', ext: 'png', mime: 'image/png' };
  if (buffer.length >= 12 && buffer.subarray(0, 3).toString('latin1') === 'GIF') return { type: 'gif', ext: 'gif', mime: 'image/gif' };
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return { type: 'webp', ext: 'webp', mime: 'image/webp' };
  }
  if (buffer.subarray(0, 4).toString('hex') === '77786766') return { type: 'wxgf', ext: 'hevc', mime: 'video/hevc' };
  if (buffer.length >= 8 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') return { type: 'video', ext: 'mp4', mime: 'video/mp4' };
  return { type: 'unknown', ext: '', mime: '' };
}

/**
 * 解一个 .dat：返回明文 Buffer。
 * 两种布局都试，谁的 magic 认得出来就用谁（大图/小图不能只靠 b10 猜）。
 * 两种都能解出 magic 时（big 文件的前 1024 字节和 small 一样，光看头分不出来），
 * 用「文件尾是否像完整的图片」二次判别：JPEG 该以 FFD9 收尾、PNG 该有 IEND。
 */
function decodeDat(buffer, keys, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < DAT_HEADER + 16) throw new Error('不是有效的微信图片文件');
  const head = buffer.subarray(0, 6).toString('hex');
  if (head !== '070856320807') throw new Error('微信图片头不匹配：' + head);
  const hint = buffer.readUInt32LE(10);
  // b10 == 1MB 是 big 布局的强特征，先试它；其余情况小图占多数
  const fallback = options.layout ? [options.layout] : (hint >= 1024 * 1024 ? ['big', 'small'] : ['small', 'big']);

  let lastError = null;
  const candidates = [];
  for (const layout of new Set(fallback)) {
    try {
      const plain = layout === 'small' ? decodeSmall(buffer, keys) : decodeBig(buffer, keys);
      const kind = sniff(plain);
      if (kind.type === 'unknown') {
        lastError = new Error('解密结果不是已知图片格式（layout=' + layout + '）');
        continue;
      }
      const candidate = { buffer: plain, layout, kind, tailOk: tailLooksComplete(plain, kind) };
      if (candidate.tailOk) return candidate;
      candidates.push(candidate);
    } catch (e) {
      lastError = e;
    }
  }
  if (candidates.length) return candidates[0];
  throw lastError || new Error('图片解密失败');
}

/** 文件尾是否像一张完整的图片：用来在两种布局都能解出 magic 时做取舍 */
function tailLooksComplete(buffer, kind) {
  const length = buffer.length;
  if (!length) return false;
  if (kind.type === 'jpeg') {
    // 微信里偶有截断的缩略图，末尾没 FFD9 也认，但比「有 FFD9」的候选低一档
    return buffer[length - 2] === 0xff && buffer[length - 1] === 0xd9;
  }
  if (kind.type === 'png') {
    const tail = buffer.subarray(Math.max(0, length - 16));
    return tail.includes(Buffer.from('IEND', 'ascii'));
  }
  if (kind.type === 'gif') return buffer[length - 1] === 0x3b;
  if (kind.type === 'wxgf' || kind.type === 'video') return true;
  return false;
}

function decodeSmall(buffer, keys) {
  const tailLen = buffer.readUInt32LE(10);
  const aesLen = buffer.length - DAT_HEADER - tailLen;
  if (aesLen <= 0 || aesLen % 16 !== 0) throw new Error('AES 区长度不是 16 的倍数：' + aesLen);
  const head = stripPkcs7(decryptAesEcb(buffer.subarray(DAT_HEADER, DAT_HEADER + aesLen), keys.aesKey));
  const tail = Buffer.from(buffer.subarray(DAT_HEADER + aesLen));
  for (let i = 0; i < tail.length; i++) tail[i] ^= keys.xorKey;
  return Buffer.concat([head, tail]);
}

function decodeBig(buffer, keys) {
  // 大图：AES 固定覆盖前 1024 字节（后面 16 字节是 PKCS#7 填充，要丢掉），之后全是明文
  const headLen = 1024;
  if (buffer.length < DAT_HEADER + SMALL_AES_LEN) throw new Error('文件太短，不是大图布局');
  const head = stripPkcs7(decryptAesEcb(buffer.subarray(DAT_HEADER, DAT_HEADER + SMALL_AES_LEN), keys.aesKey));
  return Buffer.concat([head, buffer.subarray(DAT_HEADER + SMALL_AES_LEN)]);
}

/** wxgf 里 HEVC 码流的起始位置：找第一个 00 00 [00] 01；找不到就从头交给 decoder */
function hevcStart(buffer) {
  const limit = Math.min(buffer.length - 4, 256);
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0 && buffer[i + 1] === 0 && buffer[i + 2] === 1) return i;
    if (buffer[i] === 0 && buffer[i + 1] === 0 && buffer[i + 2] === 0 && buffer[i + 3] === 1) return i;
  }
  return 0;
}

/* ---------------- ffmpeg ---------------- */

function resolveFfmpeg() {
  const explicit = (process.env.AH_FFMPEG || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return 'ffmpeg';
}

function runFfmpeg(args, timeoutMs = 60000) {
  const bin = resolveFfmpeg();
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) resolve({ ok: false, error: String(stderr || error.message || error).slice(0, 400) });
      else resolve({ ok: true, stdout: Buffer.from(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/* ---------------- 会话名（contact.db 快照，可选增强） ---------------- */

function vaultRoot() {
  const explicit = (process.env.YICHEN_VAULT_DIR || '').trim();
  if (explicit) return explicit;
  const local = process.env.LOCALAPPDATA || '';
  if (!local) return null;
  return path.join(local, 'YichenWeChatVault', 'windows-live');
}

function snapshotContactDb() {
  const root = vaultRoot();
  if (!root) return null;
  const latest = readJson(path.join(root, 'latest.json'), null);
  let snap = null;
  if (latest && typeof latest.snapshot === 'string' && latest.snapshot) snap = latest.snapshot;
  else {
    // latest.json 缺失时退而求其次：取 snapshots 下 mtime 最新的 UUID 目录
    const snapshots = path.join(root, 'snapshots');
    let best = null;
    for (const entry of safeList(snapshots)) {
      if (!entry.isDirectory()) continue;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entry.name)) continue;
      const dir = path.join(snapshots, entry.name);
      const st = statOrNull(path.join(dir, 'contact', 'contact.db'));
      if (st && (!best || st.mtimeMs > best.mtimeMs)) best = { dir, mtimeMs: st.mtimeMs };
    }
    if (best) snap = best.dir;
  }
  if (!snap) return null;
  const file = path.join(snap, 'contact', 'contact.db');
  return statOrNull(file) ? file : null;
}

/**
 * 把 msg/attach 的会话目录（= md5(会话 user_name)）映射成昵称。
 * contact.db 是 YichenWeChatVault 采集出来的**已解密**快照；没有快照就返回空表，界面退回显示 hash。
 */
function chatNameMap(cacheMs = 300000) {
  const file = snapshotContactDb();
  if (!file) return { ok: false, reason: '没有找到已解密的 contact.db 快照', map: {} };
  const st = statOrNull(file);
  const cacheKey = file + '|' + (st ? st.mtimeMs : 0);
  if (nameCache.key === cacheKey && Date.now() - nameCache.at < cacheMs) {
    return { ok: true, reason: '', map: nameCache.map };
  }
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (_) {
    return { ok: false, reason: '当前 Node 不支持 node:sqlite', map: {} };
  }
  const map = {};
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('select username, nick_name, remark from contact').all();
    for (const row of rows) {
      const username = String(row.username || '').trim();
      if (!username) continue;
      const label = String(row.remark || '').trim() || String(row.nick_name || '').trim() || username;
      map[crypto.createHash('md5').update(username, 'utf8').digest('hex')] = label;
    }
  } catch (_) {
    return { ok: false, reason: 'contact.db 读不出来（可能被占用）', map: {} };
  } finally {
    try { if (db) db.close(); } catch (_) { /* 忽略 */ }
  }
  nameCache = { key: cacheKey, at: Date.now(), map };
  return { ok: true, reason: '', map };
}

let nameCache = { key: '', at: 0, map: {} };

/* ---------------- 素材扫描 ---------------- */

const IMG_NAME_RE = /^([0-9a-f]{32})(_[a-z]+)?(\.dat)?$/i;
const REC_IMG_RE = /^(\d+)(_t)?$/;

function pickImageVariant(group) {
  // 原图优先 _h（更清晰）> base（中图/原图）> _t（缩略）
  if (group.h) return 'h';
  if (group.base) return 'base';
  if (group.t) return 't';
  return null;
}

function variantRank(name) {
  if (name === 'h') return 3;
  if (name === 'base') return 2;
  if (name === 't') return 1;
  return 0;
}

function scanImages(accountDir, names) {
  const attach = path.join(accountDir, 'msg', 'attach');
  const images = [];
  for (const chatEntry of safeList(attach)) {
    if (!chatEntry.isDirectory()) continue;
    const chatHash = chatEntry.name;
    const chatDir = path.join(attach, chatHash);
    for (const monthEntry of safeList(chatDir)) {
      if (!monthEntry.isDirectory()) continue;
      const month = monthEntry.name;
      if (!/^\d{4}-\d{2}$/.test(month)) continue;
      const monthDir = path.join(chatDir, month);

      // 1) 常规图片：Img/<32hex>[_h|_t].dat
      const imgDir = path.join(monthDir, 'Img');
      const groups = new Map();
      for (const entry of safeList(imgDir)) {
        if (!entry.isFile()) continue;
        const match = IMG_NAME_RE.exec(entry.name);
        if (!match) continue;
        const base = match[1].toLowerCase();
        const suffix = (match[2] || '').replace(/^_/, '').toLowerCase();
        const group = groups.get(base) || { base };
        if (suffix === 'h' || suffix === 't') group[suffix] = path.join(imgDir, entry.name);
        else group.base = path.join(imgDir, entry.name);
        groups.set(base, group);
      }
      for (const [base, group] of groups) {
        const chosen = pickImageVariant(group);
        if (!chosen) continue;
        const st = statOrNull(group[chosen]);
        if (!st) continue;
        images.push({
          id: posix(path.join('msg', 'attach', chatHash, month, 'Img', base)),
          kind: 'image',
          source: 'dat',
          chatHash,
          chat: names[chatHash] || '',
          month,
          base,
          variants: {
            h: group.h ? posix(path.relative(accountDir, group.h)) : null,
            base: group.base ? posix(path.relative(accountDir, group.base)) : null,
            t: group.t ? posix(path.relative(accountDir, group.t)) : null,
          },
          preferred: chosen,
          sizeBytes: st.size,
          mtime: st.mtimeMs,
        });
      }

      // 2) Rec/<id>/Img/<n>[_t]：聊天记录里的图片，命名是序号
      const recDir = path.join(monthDir, 'Rec');
      for (const rec of safeList(recDir)) {
        if (!rec.isDirectory()) continue;
        const recImg = path.join(recDir, rec.name, 'Img');
        if (isDir(recImg)) {
          const recGroups = new Map();
          for (const entry of safeList(recImg)) {
            if (!entry.isFile()) continue;
            const match = REC_IMG_RE.exec(entry.name);
            if (!match) continue;
            const group = recGroups.get(match[1]) || { base: match[1] };
            if (match[2]) group.t = path.join(recImg, entry.name);
            else group.base = path.join(recImg, entry.name);
            recGroups.set(match[1], group);
          }
          for (const [base, group] of recGroups) {
            const chosen = pickImageVariant(group);
            const st = chosen ? statOrNull(group[chosen]) : null;
            if (!st) continue;
            images.push({
              id: posix(path.join('msg', 'attach', chatHash, month, 'Rec', rec.name, 'Img', base)),
              kind: 'image',
              source: 'rec',
              chatHash,
              chat: names[chatHash] || '',
              month,
              base,
              variants: {
                h: null,
                base: group.base ? posix(path.relative(accountDir, group.base)) : null,
                t: group.t ? posix(path.relative(accountDir, group.t)) : null,
              },
              preferred: chosen,
              sizeBytes: st.size,
              mtime: st.mtimeMs,
            });
          }
        }
        // 3) Rec/<id>/F/**：以「文件」形式收到的图片，本来就是明文
        const recFiles = path.join(recDir, rec.name, 'F');
        if (isDir(recFiles)) {
          for (const file of walkFiles(recFiles, 4)) {
            const ext = path.extname(file).toLowerCase();
            if (!IMAGE_EXT.has(ext)) continue;
            const st = statOrNull(file);
            if (!st || !st.size) continue;
            const rel = posix(path.relative(accountDir, file));
            images.push({
              id: rel,
              kind: 'image',
              source: 'plain',
              chatHash,
              chat: names[chatHash] || '',
              month,
              base: path.basename(file),
              variants: { h: null, base: rel, t: null },
              preferred: 'base',
              plain: true,
              ext: ext.replace('.', ''),
              sizeBytes: st.size,
              mtime: st.mtimeMs,
            });
          }
        }
      }
    }
  }
  return images;
}

function walkFiles(dir, depth, out = []) {
  for (const entry of safeList(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) walkFiles(full, depth - 1, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function scanVideos(accountDir, names) {
  const videos = [];
  const videoRoot = path.join(accountDir, 'msg', 'video');
  for (const monthEntry of safeList(videoRoot)) {
    if (!monthEntry.isDirectory()) continue;
    const month = monthEntry.name;
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    const dir = path.join(videoRoot, month);
    const groups = new Map();
    for (const entry of safeList(dir)) {
      if (!entry.isFile()) continue;
      const match = /^([0-9a-f]{32})(_raw|_thumb)?(\.mp4|\.jpg|\.jpeg|\.png)$/i.exec(entry.name);
      if (!match) continue;
      const base = match[1].toLowerCase();
      const tag = (match[2] || '').toLowerCase();
      const ext = match[3].toLowerCase();
      const group = groups.get(base) || { base };
      if (ext === '.mp4' && tag === '_raw') group.raw = path.join(dir, entry.name);
      else if (ext === '.mp4') group.base = path.join(dir, entry.name);
      else if (tag === '_thumb') group.thumb = path.join(dir, entry.name);
      else group.cover = path.join(dir, entry.name);
      groups.set(base, group);
    }
    for (const [base, group] of groups) {
      const main = statOrNull(group.raw || group.base);
      if (!main) continue;
      const thumb = statOrNull(group.thumb) ? group.thumb : statOrNull(group.cover) ? group.cover : null;
      videos.push({
        id: posix(path.join('msg', 'video', month, base)),
        kind: 'video',
        source: 'video',
        chatHash: '',
        chat: '',
        month,
        base,
        variants: {
          raw: group.raw ? posix(path.relative(accountDir, group.raw)) : null,
          base: group.base ? posix(path.relative(accountDir, group.base)) : null,
          thumb: thumb ? posix(path.relative(accountDir, thumb)) : null,
        },
        preferred: group.raw ? 'raw' : 'base',
        sizeBytes: main.size,
        mtime: main.mtimeMs,
      });
    }
  }

  // 聊天记录里的明文视频：msg/attach/<chat>/<月>/Rec/<id>/V/*.mp4
  const attach = path.join(accountDir, 'msg', 'attach');
  for (const chatEntry of safeList(attach)) {
    if (!chatEntry.isDirectory()) continue;
    const chatHash = chatEntry.name;
    for (const monthEntry of safeList(path.join(attach, chatHash))) {
      if (!monthEntry.isDirectory()) continue;
      const month = monthEntry.name;
      if (!/^\d{4}-\d{2}$/.test(month)) continue;
      const recDir = path.join(attach, chatHash, month, 'Rec');
      for (const rec of safeList(recDir)) {
        if (!rec.isDirectory()) continue;
        const vDir = path.join(recDir, rec.name, 'V');
        if (!isDir(vDir)) continue;
        for (const entry of safeList(vDir)) {
          if (!entry.isFile()) continue;
          const ext = path.extname(entry.name).toLowerCase();
          if (!VIDEO_EXT.has(ext)) continue;
          const file = path.join(vDir, entry.name);
          const st = statOrNull(file);
          if (!st || !st.size) continue;
          const rel = posix(path.relative(accountDir, file));
          videos.push({
            id: rel,
            kind: 'video',
            source: 'rec',
            chatHash,
            chat: names[chatHash] || '',
            month,
            base: entry.name,
            variants: { raw: rel, base: rel, thumb: null },
            preferred: 'base',
            sizeBytes: st.size,
            mtime: st.mtimeMs,
          });
        }
      }
    }
  }
  return videos;
}

/* ---------------- 控制器 ---------------- */

function createWechatMedia(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, '..', 'data'));
  const inboxDir = path.join(dataDir, 'wechat-inbox');
  const cacheDir = path.join(dataDir, 'derived', 'wechat-media');
  const tempDir = path.join(dataDir, 'tmp');
  const stateFile = path.join(dataDir, 'wechat-media.json');
  const batches = options.batches || null;

  let indexCache = { key: '', at: 0, data: null };
  let syncTimer = null;
  let syncing = false;

  function state() {
    const data = readJson(stateFile, {}) || {};
    return {
      sync: Object.assign({ enabled: false, intervalSec: 60, lastSyncAt: 0, exportedCount: 0, lastError: '' }, data.sync),
      savedUin: data.savedUin && typeof data.savedUin === 'object' ? data.savedUin : {},
      seen: data.seen && typeof data.seen === 'object' ? data.seen : {},
    };
  }

  function saveState(next) {
    const current = state();
    writeJson(stateFile, Object.assign({}, current, next || {}));
  }

  function account() {
    const root = resolveRoot();
    if (!root) return { root: null, account: null, accounts: [] };
    const accounts = listAccounts(root);
    const explicit = (process.env.AH_WECHAT_ACCOUNT || '').trim();
    let chosen = null;
    if (explicit) chosen = accounts.find((item) => item.dirName === explicit || item.wxid === explicit) || null;
    if (!chosen) {
      // 默认取最近有活动的账号：比 msg 目录的 mtime 更准的是 attach 目录
      let best = null;
      for (const item of accounts) {
        const st = statOrNull(path.join(item.dir, 'msg')) || null;
        const probe = st || statOrNull(path.join(item.dir, 'msg', 'attach'));
        const at = probe ? probe.mtimeMs : 0;
        if (!best || at > best.at) best = { account: item, at };
      }
      chosen = best ? best.account : null;
    }
    return { root, account: chosen, accounts };
  }

  /** UIN：环境变量 > 账号目录后缀反查 kvcomm 文件名 > 缓存 */
  function resolveUin(accountInfo) {
    if (!accountInfo) return { uin: null, reason: '没有找到微信账号目录' };
    const envUin = Number((process.env.AH_WECHAT_UIN || '').trim());
    if (Number.isSafeInteger(envUin) && envUin > 0) return { uin: envUin, reason: 'env' };
    const cached = state().savedUin[accountInfo.dirName];
    if (cached && uinMatchesSuffix(cached, accountInfo.suffix)) return { uin: Number(cached), reason: 'cache' };
    for (const candidate of uinCandidates()) {
      if (uinMatchesSuffix(candidate, accountInfo.suffix)) {
        const current = state();
        current.savedUin[accountInfo.dirName] = candidate;
        saveState({ savedUin: current.savedUin });
        return { uin: candidate, reason: 'kvcomm' };
      }
    }
    return { uin: null, reason: 'kvcomm 里没有找到与账号后缀 ' + accountInfo.suffix + ' 匹配的 UIN，可设置环境变量 AH_WECHAT_UIN' };
  }

  function keys(accountInfo) {
    const found = resolveUin(accountInfo);
    if (!found.uin) return { ok: false, reason: found.reason };
    try {
      return { ok: true, keys: deriveKeys(found.uin, accountInfo.wxid) };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  function buildIndex(force = false) {
    const info = account();
    if (!info.account) return { ok: false, reason: '没有找到微信数据目录（可设置 AH_WECHAT_DIR）', items: [] };
    const key = info.account.dir + '|' + info.root;
    if (!force && indexCache.key === key && Date.now() - indexCache.at < INDEX_TTL) return indexCache.data;
    const namesResult = chatNameMap();
    const names = namesResult.map || {};
    const images = scanImages(info.account.dir, names);
    const videos = scanVideos(info.account.dir, names);
    const items = images.concat(videos).sort((a, b) => b.mtime - a.mtime);
    const data = {
      ok: true,
      root: info.root,
      baseDir: info.account.dir,
      account: info.account.dirName,
      wxid: info.account.wxid,
      suffix: info.account.suffix,
      accounts: info.accounts.map((item) => item.dirName),
      chatNames: { ok: namesResult.ok, reason: namesResult.reason, count: Object.keys(names).length },
      items,
      images: images.length,
      videos: videos.length,
      scannedAt: Date.now(),
    };
    indexCache = { key, at: Date.now(), data };
    return data;
  }

  function publicItem(item) {
    const isVideo = item.kind === 'video';
    return {
      id: item.id,
      kind: item.kind,
      chat: item.chat || '',
      chatHash: item.chatHash || '',
      month: item.month,
      size: item.sizeBytes,
      sizeText: mb(item.sizeBytes) + ' MB',
      mtime: item.mtime,
      iso: new Date(item.mtime).toISOString(),
      source: item.source,
      label: isVideo
        ? '视频 ' + (item.preferred === 'raw' ? '原片' : '压缩')
        : item.preferred === 'h'
          ? '原图'
          : item.preferred === 't'
            ? '缩略图'
            : '图片',
      thumbUrl: '/api/wechat-media/thumb?id=' + encodeURIComponent(item.id),
      fileUrl: '/api/wechat-media/file?id=' + encodeURIComponent(item.id),
      downloadUrl: '/api/wechat-media/file?id=' + encodeURIComponent(item.id) + '&download=1',
      previewUrl: isVideo ? '/api/wechat-media/video?id=' + encodeURIComponent(item.id) : '/api/wechat-media/image?id=' + encodeURIComponent(item.id),
    };
  }

  function findByRel(rel) {
    const index = buildIndex(false);
    if (!index.ok) return null;
    const target = String(rel || '');
    return index.items.find((item) => item.id === target) || null;
  }

  function absOf(rel) {
    const index = buildIndex(false);
    if (!index.ok) return null;
    // 条目 id 是相对「账号目录」的 posix 路径（msg/attach/...），不是相对微信根目录
    const base = path.resolve(index.baseDir || index.root);
    const abs = path.resolve(base, rel);
    if (abs !== base && !abs.startsWith(base + path.sep)) return null;
    return abs;
  }

  function cachePath(item, suffix) {
    const st = statOrNull(absOf(item.variants[item.preferred] || '') || '');
    const key = hashOf(item.id + '|' + (st ? st.mtimeMs + '|' + st.size : ''));
    return path.join(cacheDir, key + '.' + suffix);
  }

  /** 读原图并解成浏览器能显示的格式（HEVC 会走 ffmpeg 转 JPEG），结果落盘缓存 */
  async function readImage(item) {
    if (!item || item.kind !== 'image') throw new Error('不是图片条目');
    const info = account();
    const keyInfo = keys(info.account);
    if (!keyInfo.ok) throw new Error('拿不到图片密钥：' + keyInfo.reason);

    if (item.plain) {
      const abs = absOf(item.variants.base);
      if (!abs) throw new Error('文件不存在');
      return { file: abs, mime: MIME[item.ext] || 'application/octet-stream', ext: item.ext, cached: true };
    }

    // 缓存文件名带源文件 mtime/size，命中就直接用
    for (const ext of ['jpg', 'png', 'webp', 'gif']) {
      const file = cachePath(item, ext);
      if (fs.existsSync(file)) {
        const mime = MIME[ext] || 'image/jpeg';
        return { file, mime, ext, cached: true };
      }
    }

    const order = ['h', 'base', 't'].filter((name) => item.variants[name]);
    let lastError = null;
    for (const name of order) {
      const abs = absOf(item.variants[name]);
      const st = abs ? statOrNull(abs) : null;
      if (!st) continue;
      try {
        const raw = fs.readFileSync(abs);
        const decoded = decodeDat(raw, keyInfo.keys);
        let buffer = decoded.buffer;
        let ext = decoded.kind.ext;
        if (decoded.kind.type === 'wxgf') {
          const jpeg = await hevcToJpeg(buffer);
          if (!jpeg) continue;
          buffer = jpeg;
          ext = 'jpg';
        }
        fs.mkdirSync(cacheDir, { recursive: true });
        const out = cachePath(item, ext);
        fs.writeFileSync(out, buffer);
        return { file: out, mime: MIME[ext] || 'image/jpeg', ext, cached: false };
      } catch (e) {
        lastError = e;
      }
    }
    throw new Error('图片解密失败：' + (lastError ? lastError.message : '没有可用的变体'));
  }

  async function hevcToJpeg(buffer) {
    const start = hevcStart(buffer);
    const stream = buffer.subarray(start);
    if (stream.length < 1024) return null;
    fs.mkdirSync(tempDir, { recursive: true });
    const src = path.join(tempDir, 'wxgf-' + process.pid + '-' + Date.now() + '.hevc');
    const dst = src.replace(/\.hevc$/, '.jpg');
    try {
      fs.writeFileSync(src, stream);
      const result = await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'hevc', '-i', src,
        '-frames:v', '1', '-q:v', '2', dst,
      ]);
      if (!result.ok || !fs.existsSync(dst)) return null;
      const out = fs.readFileSync(dst);
      return sniff(out).type === 'jpeg' ? out : null;
    } finally {
      try { fs.unlinkSync(src); } catch (_) { /* 忽略 */ }
      try { fs.unlinkSync(dst); } catch (_) { /* 忽略 */ }
    }
  }

  /** 缩略图：优先现成的 _t；没有就把原图缩到 480 宽（ffmpeg），再不行直接回原图 */
  async function readThumb(item) {
    if (!item) throw new Error('条目不存在');
    if (item.kind === 'video') {
      const thumbRel = item.variants.thumb;
      if (thumbRel) {
        const abs = absOf(thumbRel);
        if (abs && fs.existsSync(abs)) return { file: abs, mime: 'image/jpeg' };
      }
      return null;
    }
    if (item.variants.t) {
      const tItem = Object.assign({}, item, { preferred: 't' });
      try {
        const decoded = await readImageWithVariant(tItem, 't');
        if (decoded) return decoded;
      } catch (_) { /* 缩略图解不开就退回原图 */ }
    }
    const original = await readImage(item);
    return original;
  }

  async function readImageWithVariant(item, variant) {
    const info = account();
    const keyInfo = keys(info.account);
    if (!keyInfo.ok) return null;
    const rel = item.variants[variant];
    if (!rel) return null;
    const abs = absOf(rel);
    const st = abs ? statOrNull(abs) : null;
    if (!st) return null;
    const cacheFile = path.join(cacheDir, hashOf(item.id + '|t|' + st.mtimeMs + '|' + st.size) + '.jpg');
    if (fs.existsSync(cacheFile)) return { file: cacheFile, mime: 'image/jpeg' };
    const decoded = decodeDat(fs.readFileSync(abs), keyInfo.keys);
    if (decoded.kind.type === 'wxgf') return null;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, decoded.buffer);
    return { file: cacheFile, mime: MIME[decoded.kind.ext] || 'image/jpeg' };
  }

  /** 文件名里的短标签：去掉 base 自带的扩展名（Rec 里的视频常叫 2.mp4），只留前 8 个字符 */
  function shortStem(item) {
    const base = String((item && item.base) || 'item').replace(/\.[A-Za-z0-9]{1,6}$/, '');
    return base.slice(0, 8) || 'item';
  }

  const COPY_RETRY_DELAYS = [250, 500, 900];

  function sleepSync(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, until - Date.now()));
    }
  }

  /**
   * 从微信目录往外复制。微信常以独占句柄打开正在播放 / 上传的媒体，
   * 这时 copyFileSync 会抛 EPERM；退避重试几次，仍失败就给一句人能看懂的话，
   * 不要把裸 EPERM 抛到界面上（面板只会显示"导入失败: EPERM: operation not permitted"）。
   */
  /** 微信的媒体文件带 ReadOnly 属性，copyFile 会把属性一起抄过来，下次覆盖目标就 EPERM */
  function makeWritable(file) {
    try {
      const st = fs.statSync(file);
      if (!(st.mode & 0o200)) fs.chmodSync(file, 0o644);
    } catch {
      /* 目标不存在时不用管 */
    }
  }

  function copyFromWechat(src, out) {
    let last = null;
    for (let attempt = 0; attempt <= COPY_RETRY_DELAYS.length; attempt += 1) {
      try {
        fs.copyFileSync(src, out);
        makeWritable(out);
        return;
      } catch (e) {
        last = e;
        const retriable = e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES';
        if (!retriable) break;
        // 目标已存在且被上一次复制带成只读时 CopyFileEx 直接拒绝，先放开权限再重试
        makeWritable(out);
        if (attempt === COPY_RETRY_DELAYS.length) break;
        sleepSync(COPY_RETRY_DELAYS[attempt]);
      }
    }
    if (last && (last.code === 'EPERM' || last.code === 'EBUSY')) {
      throw new Error('文件正被微信占用（可能正在播放或上传），稍后重试，或先退出微信再试');
    }
    if (last && last.code === 'EACCES') throw new Error('没有权限读取该文件：' + src);
    throw last || new Error('复制失败：' + src);
  }

  /** 原视频路径（优先 _raw） */
  function videoSource(item) {
    if (!item || item.kind !== 'video') throw new Error('不是视频条目');
    const rel = item.variants.raw || item.variants.base;
    const abs = rel ? absOf(rel) : null;
    const st = abs ? statOrNull(abs) : null;
    if (!st) throw new Error('视频文件不存在（可能没下载到本机）');
    const ext = path.extname(abs).replace('.', '').toLowerCase();
    return { file: abs, mime: MIME[ext] || 'video/mp4', size: st.size, name: path.basename(abs) };
  }

  /** 导出（下载）到收件箱：图片走解码，视频直接拷贝原件 */
  async function exportItem(item, destDir) {
    const dir = destDir || path.join(inboxDir, dayOf(item.mtime));
    fs.mkdirSync(dir, { recursive: true });
    const stamp = stampOf(item.mtime);
    const tag = (item.chat || item.chatHash || item.month || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 24) || 'wechat';
    const stem = shortStem(item);
    if (item.kind === 'video') {
      const src = videoSource(item);
      const ext = path.extname(src.file).replace('.', '').toLowerCase() || 'mp4';
      const out = path.join(dir, stamp + '_' + tag + '_' + stem + '.' + ext);
      copyFromWechat(src.file, out);
      return { path: out, name: path.basename(out), size: fs.statSync(out).size, kind: 'video' };
    }
    const image = await readImage(item);
    const ext = image.ext || 'jpg';
    const out = path.join(dir, stamp + '_' + tag + '_' + stem + '.' + ext);
    copyFromWechat(image.file, out);
    return { path: out, name: path.basename(out), size: fs.statSync(out).size, kind: 'image' };
  }

  async function exportItems(ids) {
    const list = Array.isArray(ids) ? ids : [];
    const results = [];
    for (const id of list) {
      const item = findByRel(id);
      if (!item) {
        results.push({ id, ok: false, error: '条目不存在' });
        continue;
      }
      try {
        const done = await exportItem(item);
        results.push(Object.assign({ id, ok: true }, done));
      } catch (e) {
        results.push({ id, ok: false, error: e.message });
      }
    }
    return results;
  }

  /** 导进批次台：视频建批次并塞进 video，图片塞进 cover（批次台只接受 jpg/png 等） */
  async function toBatch(ids, patch = {}) {
    if (!batches || typeof batches.create !== 'function') throw new Error('批次台没初始化');
    const list = Array.isArray(ids) ? ids : [];
    const created = [];
    for (const id of list) {
      const item = findByRel(id);
      if (!item) {
        created.push({ id, ok: false, error: '条目不存在' });
        continue;
      }
      try {
        const exported = await exportItem(item);
        const title = (patch.title || '') || (item.chat ? item.chat + ' · ' + item.month : '微信素材 ' + item.month);
        const batch = batches.create({ title });
        // saveAsset 会「搬走」文件，所以只能喂收件箱里的副本，绝不能喂微信原目录
        const saved = batches.saveAsset(batch.id, item.kind === 'video' ? 'video' : 'cover', {
          path: exported.path,
          name: exported.name,
        });
        created.push({ id, ok: true, batchId: batch.id, title: batch.title, asset: saved.asset, preview: exported });
      } catch (e) {
        created.push({ id, ok: false, error: e.message });
      }
    }
    return created;
  }

  /* ---------- 自动下载（把新素材持续存到 data/wechat-inbox） ---------- */

  async function syncTick(options = {}) {
    if (syncing) return { ok: true, skipped: '上次同步还没跑完' };
    syncing = true;
    const current = state();
    const info = account();
    try {
      if (!info.account) return { ok: false, reason: '没有找到微信账号目录' };
      const index = buildIndex(true);
      if (!index.ok) return { ok: false, reason: index.reason };
      const lastSyncAt = Number(options.since || current.sync.lastSyncAt || 0);
      const explicit = Array.isArray(options.ids) ? new Set(options.ids) : null;
      const fresh = index.items.filter((item) => {
        if (explicit) return explicit.has(item.id);
        if (!lastSyncAt) return false; // 首次开启只记基线，不倒灌历史
        return item.mtime > lastSyncAt;
      });
      let exported = 0;
      const errors = [];
      for (const item of fresh) {
        try {
          await exportItem(item);
          exported++;
        } catch (e) {
          errors.push({ id: item.id, error: e.message });
        }
      }
      const nextAt = options.since
        ? Math.max(Number(options.since) || 0, Date.now())
        : Math.max(lastSyncAt, Date.now());
      const nextState = state();
      nextState.sync.lastSyncAt = nextAt;
      nextState.sync.exportedCount = Number(nextState.sync.exportedCount || 0) + exported;
      nextState.sync.lastError = errors.length ? errors[0].error : '';
      saveState({ sync: nextState.sync });
      return { ok: true, scanned: index.items.length, exported, errors: errors.slice(0, 5) };
    } finally {
      syncing = false;
    }
  }

  function setSync(options = {}) {
    const current = state();
    const enabled = options.enabled === undefined ? current.sync.enabled : options.enabled === true;
    const intervalSec = Math.max(15, Math.min(3600, Number(options.intervalSec) || current.sync.intervalSec || 60));
    current.sync.enabled = enabled;
    current.sync.intervalSec = intervalSec;
    // 首次开启：把基线设成现在，避免把历史几百张图一次性倒出来
    if (enabled && !current.sync.lastSyncAt) current.sync.lastSyncAt = Date.now();
    saveState({ sync: current.sync });
    restartTimer();
    return current.sync;
  }

  function restartTimer() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    const current = state();
    if (!current.sync.enabled) return;
    syncTimer = setInterval(() => {
      syncTick().catch(() => {});
    }, Math.max(15, Number(current.sync.intervalSec) || 60) * 1000);
    if (syncTimer.unref) syncTimer.unref();
  }

  /* ---------- 状态 ---------- */

  function status() {
    const info = account();
    const index = buildIndex(false);
    const keyInfo = info.account ? keys(info.account) : { ok: false, reason: '没有微信账号目录' };
    const current = state();
    const ffmpeg = resolveFfmpeg();
    const inboxCount = (() => {
      let count = 0;
      for (const entry of safeList(inboxDir)) {
        const dir = path.join(inboxDir, entry.name);
        if (entry.isDirectory()) count += safeList(dir).filter((e) => e.isFile()).length;
        else if (entry.isFile()) count++;
      }
      return count;
    })();
    return {
      ok: Boolean(info.root),
      reason: info.root ? '' : (index.reason || '没有找到微信数据目录'),
      root: info.root,
      dataDir,
      inboxDir,
      account: info.account ? info.account.dirName : '',
      accounts: info.accounts.map((item) => item.dirName),
      uin: keyInfo.ok ? keyInfo.keys.uin : null,
      keyReady: Boolean(keyInfo.ok),
      keyReason: keyInfo.ok ? '' : keyInfo.reason,
      chatNames: index.chatNames || { ok: false, reason: '未扫描', count: 0 },
      counts: { images: index.images || 0, videos: index.videos || 0, total: (index.items || []).length },
      ffmpeg: { path: ffmpeg, available: ffmpeg === 'ffmpeg' ? true : fs.existsSync(ffmpeg) },
      sync: Object.assign({}, current.sync, { running: Boolean(syncTimer), inboxCount }),
      scannedAt: index.scannedAt || 0,
    };
  }

  function listItems(query = {}) {
    const index = buildIndex(query.fresh === '1' || query.fresh === true);
    if (!index.ok) return { ok: false, reason: index.reason, items: [], total: 0 };
    const kind = String(query.kind || 'all');
    const month = String(query.month || '');
    const q = String(query.q || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, Number(query.limit) || 100));
    const offset = Math.max(0, Number(query.offset) || 0);
    let items = index.items;
    if (kind === 'image' || kind === 'video') items = items.filter((item) => item.kind === kind);
    if (/^\d{4}-\d{2}$/.test(month)) items = items.filter((item) => item.month === month);
    if (q) {
      items = items.filter((item) => {
        const hay = (item.chat + ' ' + item.chatHash + ' ' + item.base + ' ' + item.month).toLowerCase();
        return hay.includes(q);
      });
    }
    const months = {};
    for (const item of index.items) months[item.month] = (months[item.month] || 0) + 1;
    return {
      ok: true,
      total: items.length,
      offset,
      limit,
      months,
      counts: { images: index.images, videos: index.videos },
      items: items.slice(offset, offset + limit).map(publicItem),
    };
  }

  // 启动时按上次状态恢复自动下载
  restartTimer();

  return {
    status,
    listItems,
    findItem: (id) => findByRel(id),
    readImage,
    readThumb,
    videoSource,
    exportItems,
    toBatch,
    syncTick,
    setSync,
    resolveRoot,
    buildIndex,
    _internals: { account, keys, resolveUin, chatNameMap, state },
  };
}

module.exports = {
  createWechatMedia,
  // 纯函数，供测试与别的脚本复用
  deriveKeys,
  decodeDat,
  sniff,
  hevcStart,
  uinMatchesSuffix,
  stripPkcs7,
  resolveRoot,
  listAccounts,
  uinCandidates,
};
