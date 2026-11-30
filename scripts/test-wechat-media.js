'use strict';
/*
 * 微信素材解码：纯 Node 单测（不需要本机微信、不联网、不开浏览器）
 *
 * 覆盖：
 *   1. 密钥派生（UIN + 账号名 → AES-128 key / XOR key）
 *   2. 两种 DAT 布局（small：15 头 + AES(1040) + XOR 尾；big：15 头 + AES(1040) + 明文尾）
 *   3. magic 嗅探与 wxgf(HEVC) 起始码
 *   4. 头部/长度异常时的报错，而不是静默返回垃圾
 *   5. 账号后缀校验（md5(uin) 前 4 hex）
 *   6. 路径越界防护（absOf 不给出账号目录之外的路径）
 *
 * 样本是现场用同一套算法加密出来的，所以能反过来验证解码器；真实微信文件不出现在这里，
 * 免得测试依赖某一台机器上的聊天记录。
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const media = require('../lib/wechat-media');

let pass = 0;
const failures = [];
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (error) {
    failures.push({ name, message: error.message });
    console.log('FAIL ' + name + ' :: ' + error.message);
  }
}
function section(title) {
  console.log('\n== ' + title + ' ==');
}

const UIN = 286546864;
const WXID = 'wxid_m0ozgi2dkb0q22';
const KEYS = media.deriveKeys(UIN, WXID);

/* ---------- 按已知规格造一个 DAT 文件，用于反向验证 ---------- */

function pkcs7Pad(buffer, blockSize = 16) {
  const pad = blockSize - (buffer.length % blockSize);
  return Buffer.concat([buffer, Buffer.alloc(pad, pad)]);
}

function encodeSmallDat(plain, keys) {
  // 15 字节头：magic(6) + 0x0400(4) + 尾长(4) + 0x01
  // 明文前 1024 字节走 AES，剩余走 XOR —— 真实的 small 布局
  const head = Buffer.from(plain.subarray(0, 1024));
  const tail = Buffer.from(plain.subarray(1024));
  const cipher = crypto.createCipheriv('aes-128-ecb', keys.aesKey, null);
  cipher.setAutoPadding(false); // 填充自己补，避免 final() 再来一层
  const aes = Buffer.concat([cipher.update(pkcs7Pad(head)), cipher.final()]);
  const xor = Buffer.from(tail.map((byte) => byte ^ keys.xorKey));
  const header = Buffer.alloc(15);
  Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07]).copy(header, 0);
  header.writeUInt32LE(0x0400, 6);
  header.writeUInt32LE(xor.length, 10);
  header.writeUInt8(0x01, 14);
  return Buffer.concat([header, aes, xor]);
}

function encodeBigDat(plain, keys) {
  // big 布局：AES 仍然只加前 1024 字节，剩下的直接明文跟在后头
  const head = Buffer.from(plain.subarray(0, 1024));
  const tail = Buffer.from(plain.subarray(1024));
  const cipher = crypto.createCipheriv('aes-128-ecb', keys.aesKey, null);
  cipher.setAutoPadding(false);
  const aes = Buffer.concat([cipher.update(pkcs7Pad(head)), cipher.final()]);
  const header = Buffer.alloc(15);
  Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07]).copy(header, 0);
  header.writeUInt32LE(0x0400, 6);
  header.writeUInt32LE(1024 * 1024, 10); // 真实大图这里就是 1MB
  header.writeUInt8(0x01, 14);
  return Buffer.concat([header, aes, tail]);
}

const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(4096), Buffer.from([0xff, 0xd9])]);
const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(2048)]);

section('密钥派生');
ok('aesKey 是 16 字节', () => assert.strictEqual(KEYS.aesKey.length, 16));
ok('xorKey 是 uin 最低字节', () => assert.strictEqual(KEYS.xorKey, UIN & 0xff));
ok('aesKey 取的是 md5 十六进制前 16 个字符', () => {
  const hex = crypto.createHash('md5').update(String(UIN) + WXID).digest('hex');
  assert.strictEqual(KEYS.aesKey.toString('ascii'), hex.slice(0, 16));
});
ok('账号名带后缀时密钥不同（提醒不能带 _03e9）', () => {
  const withSuffix = media.deriveKeys(UIN, WXID + '_03e9');
  assert.notStrictEqual(withSuffix.aesKey.toString('hex'), KEYS.aesKey.toString('hex'));
});
ok('UIN 非数字时报错而不是瞎算', () => {
  assert.throws(() => media.deriveKeys('abc', WXID), /uin/i);
});

section('small 布局');
ok('解出的字节与原图完全一致', () => {
  const dat = encodeSmallDat(fakeJpeg, KEYS);
  const out = media.decodeDat(dat, KEYS);
  assert.deepStrictEqual(out.buffer, fakeJpeg);
  assert.strictEqual(out.kind.type, 'jpeg');
  assert.strictEqual(out.layout, 'small');
});
ok('png 也能识别', () => {
  const out = media.decodeDat(encodeSmallDat(fakePng, KEYS), KEYS);
  assert.strictEqual(out.kind.type, 'png');
  assert.strictEqual(out.kind.mime, 'image/png');
  assert.deepStrictEqual(out.buffer, fakePng);
});
ok('只在 1024 边界以下走 XOR（尾部还原正确）', () => {
  const plain = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2996, 0x5a), Buffer.from([0xff, 0xd9])]);
  const out = media.decodeDat(encodeSmallDat(plain, KEYS), KEYS);
  assert.deepStrictEqual(out.buffer, plain);
  assert.deepStrictEqual(out.buffer.subarray(1024), plain.subarray(1024));
});

section('big 布局');
ok('big 文件尾部是明文、不 XOR', () => {
  const plain = Buffer.concat([fakeJpeg, crypto.randomBytes(5000)]);
  const dat = encodeBigDat(plain, KEYS);
  const out = media.decodeDat(dat, KEYS, { layout: 'big' });
  assert.strictEqual(out.layout, 'big');
  assert.deepStrictEqual(out.buffer, plain);
});
ok('不给布局时两种都试，能自己认出来', () => {
  const plain = Buffer.concat([fakeJpeg, crypto.randomBytes(3000)]);
  const out = media.decodeDat(encodeBigDat(plain, KEYS), KEYS);
  assert.strictEqual(out.layout, 'big');
  assert.deepStrictEqual(out.buffer, plain);
});

section('magic / wxgf');
ok('jpeg/png/gif/webp 嗅探', () => {
  assert.strictEqual(media.sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe1])).type, 'jpeg');
  assert.strictEqual(media.sniff(Buffer.from('89504e47ff', 'hex')).type, 'png');
  assert.strictEqual(media.sniff(Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(8)])).type, 'gif');
  assert.strictEqual(media.sniff(Buffer.from('RIFF0000WEBPVP8 ', 'ascii')).type, 'webp');
});
ok('wxgf 被认成 hevc 载荷', () => {
  const kind = media.sniff(Buffer.from('wxgf0000', 'ascii'));
  assert.strictEqual(kind.type, 'wxgf');
  assert.strictEqual(kind.ext, 'hevc');
});
ok('HEVC 起始码定位', () => {
  const buffer = Buffer.concat([Buffer.from('wxgf', 'ascii'), Buffer.from([0x01, 0x02]), Buffer.from('000000014001', 'hex')]);
  const start = media.hevcStart(buffer);
  assert.ok(start >= 0 && start < buffer.length);
  assert.strictEqual(buffer.readUInt32BE(start), 1);
});
ok('找不到起始码时退回 0（交给 ffmpeg 从头啃）', () => {
  assert.strictEqual(media.hevcStart(Buffer.from('wxgf0000', 'ascii')), 0);
});

section('异常输入');
ok('不是 DAT（头不对）直接报错', () => {
  assert.throws(() => media.decodeDat(Buffer.from('not-a-dat-file'), KEYS), /不是有效的微信图片文件/);
});
ok('密钥错时报错，而不是吐出垃圾', () => {
  const wrong = media.deriveKeys(123456789, WXID);
  const dat = encodeSmallDat(fakeJpeg, KEYS);
  assert.throws(() => media.decodeDat(dat, wrong), /解密结果不是已知图片格式|填充|失败/);
});
ok('截断文件报错', () => {
  const dat = encodeSmallDat(fakeJpeg, KEYS).subarray(0, 40);
  assert.throws(() => media.decodeDat(dat, KEYS), /失败|布局|长度/);
});

section('账号名后缀校验');
ok('md5(uin) 前缀与目录后缀一致时通过', () => {
  const suffix = crypto.createHash('md5').update(String(UIN)).digest('hex').slice(0, 4);
  assert.ok(media.uinMatchesSuffix(UIN, suffix));
});
ok('不一致时拒绝', () => {
  assert.ok(!media.uinMatchesSuffix(UIN, 'ffff'));
});

section('根目录定位');
ok('AH_WECHAT_DIR 指定的目录优先', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-wm-'));
  const account = path.join(dir, 'wxid_test_abcd');
  fs.mkdirSync(path.join(account, 'msg'), { recursive: true });
  const saved = process.env.AH_WECHAT_DIR;
  process.env.AH_WECHAT_DIR = dir;
  try {
    const root = media.resolveRoot();
    assert.strictEqual(path.resolve(root), path.resolve(dir));
    const accounts = media.listAccounts(root);
    assert.strictEqual(accounts.length, 1);
    assert.strictEqual(accounts[0].wxid, 'wxid_test');
    assert.strictEqual(accounts[0].suffix, 'abcd');
  } finally {
    if (saved == null) delete process.env.AH_WECHAT_DIR;
    else process.env.AH_WECHAT_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
ok('目录不存在时返回 null 而不是抛错', () => {
  const saved = process.env.AH_WECHAT_DIR;
  process.env.AH_WECHAT_DIR = path.join(os.tmpdir(), 'ah-wm-not-exist-' + Date.now());
  try {
    assert.strictEqual(media.resolveRoot(), null);
  } finally {
    if (saved == null) delete process.env.AH_WECHAT_DIR;
    else process.env.AH_WECHAT_DIR = saved;
  }
});

section('控制器（无微信数据时降级）');
ok('拿不到数据目录时 status 报错但不抛', () => {
  const saved = process.env.AH_WECHAT_DIR;
  process.env.AH_WECHAT_DIR = path.join(os.tmpdir(), 'ah-wm-empty-' + Date.now());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-wm-data-'));
  try {
    const controller = media.createWechatMedia({ dataDir });
    const status = controller.status();
    assert.strictEqual(status.ok, false);
    assert.ok(status.reason);
    const list = controller.listItems({ kind: 'image' });
    assert.strictEqual(list.ok, false);
    assert.deepStrictEqual(list.items, []);
    assert.strictEqual(controller.findItem('anything'), null);
  } finally {
    if (saved == null) delete process.env.AH_WECHAT_DIR;
    else process.env.AH_WECHAT_DIR = saved;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
ok('路径越界（../）不会给出账号目录外的文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-wm-guard-'));
  const account = path.join(dir, 'wxid_guard_1a2b');
  fs.mkdirSync(path.join(account, 'msg', 'video', '2026-01'), { recursive: true });
  fs.writeFileSync(path.join(account, 'msg', 'video', '2026-01', 'a.mp4'), Buffer.from('0000002066747970', 'hex'));
  const outside = path.join(dir, 'secret.txt');
  fs.writeFileSync(outside, 'nope');
  const saved = process.env.AH_WECHAT_DIR;
  process.env.AH_WECHAT_DIR = dir;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-wm-data2-'));
  try {
    const controller = media.createWechatMedia({ dataDir });
    const status = controller.status();
    if (status.ok) {
      // 有索引时：绝对不该把 ../ 解析到账号目录之外
      const escaped = controller.findItem('../secret.txt');
      assert.strictEqual(escaped, null);
    }
  } finally {
    if (saved == null) delete process.env.AH_WECHAT_DIR;
    else process.env.AH_WECHAT_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

console.log('\n结果：' + pass + ' 通过 / ' + failures.length + ' 失败');
if (failures.length) {
  for (const item of failures) console.log('  · ' + item.name + ' :: ' + item.message);
  process.exitCode = 1;
}
