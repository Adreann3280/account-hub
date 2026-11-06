'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

async function imageFormat(filename) {
  const handle = await fs.open(filename, 'r');
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead >= 3 && header[0] === 255 && header[1] === 216 && header[2] === 255) return 'jpeg';
    if (bytesRead >= 2 && header.toString('ascii', 0, 2) === 'BM') return 'bmp';
    if (bytesRead >= 8 && header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      // APNG must not be silently flattened to a static image.
      let offset = 8;
      for (let count = 0; count < 10000; count++) {
        const chunk = Buffer.alloc(8);
        const read = await handle.read(chunk, 0, 8, offset);
        if (read.bytesRead !== 8) throw new Error('PNG 文件结构不完整');
        const type = chunk.toString('ascii', 4, 8);
        if (type === 'acTL') throw new Error('超过 10MB 的动态 PNG 暂不支持自动缩图，请先转换为静态图片');
        if (type === 'IDAT') return 'png';
        if (type === 'IEND') break;
        offset += 12 + chunk.readUInt32BE(0);
      }
      throw new Error('无法读取 PNG 图像数据');
    }
    throw new Error('超过 10MB 的图片仅支持静态 JPEG、PNG、BMP 自动缩图；GIF、WebP 等请先转换格式');
  } finally { await handle.close(); }
}

async function resizeImageFile(file) {
  if (!file || !file.path) return file;
  const originalBytes = (await fs.stat(file.path)).size;
  if (originalBytes <= MAX_IMAGE_BYTES) return file;
  if (process.platform !== 'win32') throw new Error('图片超过 10MB，自动缩图需要 Windows 图像组件');
  const format = await imageFormat(file.path);
  const extension = format === 'png' ? '.png' : '.jpg';
  const output = path.join(path.dirname(file.path), 'resized-' + randomUUID() + extension);
  try {
    const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, '../scripts/resize-image.ps1'), '-InputPath', path.resolve(file.path),
      '-OutputPath', path.resolve(output), '-MaxBytes', String(MAX_IMAGE_BYTES)],
    { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
    const info = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
    const size = (await fs.stat(output)).size;
    if (!size || size > MAX_IMAGE_BYTES || !(info.width > 0 && info.height > 0)) throw new Error('缩图结果未达到 10MB 限制');
    const originalname = path.parse(path.basename(file.originalname || file.filename || file.path)).name + extension;
    return { ...file, path: output, filename: path.basename(output), originalname, size,
      mimetype: format === 'png' ? 'image/png' : 'image/jpeg',
      imageResize: { originalPath: file.path, originalBytes, bytes: size, width: info.width, height: info.height,
        originalWidth: info.originalWidth, originalHeight: info.originalHeight, engine: 'windows-system-drawing' } };
  } catch (error) {
    // Only remove the newly generated output; the original upload is retained.
    await fs.unlink(output).catch(() => {});
    throw new Error('图片自动缩小失败，原图已保留：' + String(error.stderr || error.message).trim().slice(0, 300));
  }
}
module.exports = { MAX_IMAGE_BYTES, resizeImageFile };
