'use strict';
/**
 * 下载并解包壹伴（Yiban）浏览器扩展 —— 让 vendor/yiban 可以从零重建。
 *
 * 为什么需要它：vendor/yiban/unpacked 是 33 MB 的第三方扩展产物，不适合进仓库；
 * 但不带上它，「公众号窗口自动挂壹伴」在别的机器上就没有扩展可加载。于是把步骤写成脚本：
 *
 *   node scripts/fetch-yiban.js                 # 默认写 vendor/yiban/{download,unpacked}
 *   node scripts/fetch-yiban.js --out tmp/yiban # 写到别处试（不碰正式目录）
 *   node scripts/fetch-yiban.js --url <crx>     # 换版本/换来源
 *
 * 只做两件事：下载 CRX（可能带 CRX3 头）→ 剥头 → 按 ZIP 解包。不执行扩展里的任何代码、
 * 不读浏览器配置、不装扩展；装不装、挂给哪个平台由 lib/extensions.js 的 AH_YIBAN* 决定。
 */
const fs = require('node:fs');
const path = require('node:path');
const yauzl = require('yauzl');

const ROOT = path.join(__dirname, '..');
const DEFAULT_URL = 'https://cdn.yiban.io/extensions/壹伴小插件12.4.4.crx';

function argOf(name, fallback) {
  const idx = process.argv.indexOf('--' + name);
  if (idx < 0) return fallback;
  const value = process.argv[idx + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

function log(message) {
  process.stdout.write('[yiban] ' + message + '\n');
}

async function download(url) {
  // 中文文件名要编码，否则 fetch 会抛 invalid URL
  const encoded = encodeURI(url);
  log('下载 ' + encoded);
  const res = await fetch(encoded, { redirect: 'follow' });
  if (!res.ok) throw new Error('下载失败：HTTP ' + res.status + ' ' + res.statusText + '（' + encoded + '）');
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length < 1024) throw new Error('下载到的内容太小（' + buffer.length + ' 字节），可能不是 CRX');
  return buffer;
}

/** CRX3 = 'Cr24' + 版本号(4) + 头长度(4) + 头 + ZIP；CRX2 = 'Cr24' + 版本号(4) + 公钥长度 + 签名长度。 */
function stripCrx(buffer) {
  if (buffer.subarray(0, 4).toString('ascii') !== 'Cr24') {
    // 有些镜像直接给 ZIP：认出来就原样用
    if (buffer[0] === 0x50 && buffer[1] === 0x4b) return { zip: buffer, headerBytes: 0, version: 0 };
    throw new Error('不是 CRX/ZIP：开头 4 字节是 ' + buffer.subarray(0, 4).toString('hex'));
  }
  const version = buffer.readUInt32LE(4);
  let offset;
  if (version === 3) {
    offset = 12 + buffer.readUInt32LE(8);
  } else if (version === 2) {
    offset = 16 + buffer.readUInt32LE(8) + buffer.readUInt32LE(12);
  } else {
    throw new Error('不认识的 CRX 版本：' + version);
  }
  if (buffer[offset] !== 0x50 || buffer[offset + 1] !== 0x4b) {
    throw new Error('剥掉 CRX 头之后不是 ZIP（偏移 ' + offset + '）');
  }
  return { zip: buffer.subarray(offset), headerBytes: offset, version };
}

function safeEntryName(name) {
  const normalized = name.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\u0000')) return '';
  const parts = normalized.split('/').filter((part) => part && part !== '.' && part !== '..');
  return parts.join('/');
}

function extract(zipBuffer, outDir) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zipBuffer, { lazyEntries: true }, (openError, zipfile) => {
      if (openError) return reject(openError);
      const counts = { files: 0, dirs: 0, bytes: 0, skipped: 0 };
      const fail = (error) => { try { zipfile.close(); } catch (_) {} reject(error); };
      zipfile.on('error', fail);
      zipfile.on('end', () => resolve(counts));
      zipfile.on('entry', (entry) => {
        const name = safeEntryName(entry.fileName);
        if (!name) {
          counts.skipped += 1;
          return zipfile.readEntry();
        }
        const target = path.join(outDir, name);
        if (!target.startsWith(outDir + path.sep) && target !== outDir) {
          counts.skipped += 1; // 防 zip-slip
          return zipfile.readEntry();
        }
        if (/\/$/.test(entry.fileName)) {
          fs.mkdirSync(target, { recursive: true });
          counts.dirs += 1;
          return zipfile.readEntry();
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError) return fail(streamError);
          const sink = fs.createWriteStream(target);
          stream.on('error', fail);
          sink.on('error', fail);
          sink.on('close', () => {
            counts.files += 1;
            counts.bytes += entry.uncompressedSize || 0;
            zipfile.readEntry();
          });
          stream.pipe(sink);
        });
      });
      zipfile.readEntry();
    });
  });
}

function readManifest(dir) {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (error) {
    return null;
  }
}

(async () => {
  const url = argOf('url', DEFAULT_URL);
  const outRoot = path.resolve(argOf('out', path.join(ROOT, 'vendor', 'yiban')));
  const downloadDir = path.join(outRoot, 'download');
  const unpackedDir = path.join(outRoot, 'unpacked');

  const crx = await download(url);
  log('下载完成：' + crx.length.toLocaleString('en-US') + ' 字节');

  const stripped = stripCrx(crx);
  log('CRX 版本 ' + stripped.version + '，头部 ' + stripped.headerBytes + ' 字节，ZIP ' + stripped.zip.length.toLocaleString('en-US') + ' 字节');

  fs.mkdirSync(downloadDir, { recursive: true });
  const crxName = decodeURIComponent(new URL(encodeURI(url)).pathname.split('/').pop() || 'yiban.crx');
  fs.writeFileSync(path.join(downloadDir, crxName), crx);
  fs.writeFileSync(path.join(downloadDir, crxName.replace(/\.crx$/i, '') + '.zip'), stripped.zip);
  log('原始文件已存 ' + path.relative(ROOT, downloadDir));

  // 先清空旧的 unpacked：换版本时残留的旧文件会让 manifest 引用的资源对不上
  if (fs.existsSync(unpackedDir)) fs.rmSync(unpackedDir, { recursive: true, force: true });
  fs.mkdirSync(unpackedDir, { recursive: true });

  const counts = await extract(stripped.zip, unpackedDir);
  log('解包完成：' + counts.files + ' 个文件 / ' + counts.bytes.toLocaleString('en-US') + ' 字节' + (counts.skipped ? '（跳过 ' + counts.skipped + ' 项）' : ''));

  const manifest = readManifest(unpackedDir);
  if (!manifest) throw new Error('解包后没读到 manifest.json：' + unpackedDir);
  log('manifest：version ' + manifest.version + '，manifest_version ' + manifest.manifest_version + '，name ' + manifest.name);
  if (manifest.manifest_version !== 3) {
    log('注意：这不是 MV3 扩展，现代 Chromium 侧载可能失败（本项目只验证了 MV3 的 12.4.4）。');
  }
  log('目录 ' + unpackedDir + ' 已就绪；重启 AccountHub 服务后打开公众号账号即会挂载。');
})().catch((error) => {
  console.error('[yiban] 失败：' + (error && error.message));
  process.exitCode = 1;
});
