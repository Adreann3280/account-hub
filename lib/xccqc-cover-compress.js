'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const ffmpeg = require('ffmpeg-static');
const { probeImage } = require('./article-image-normalize');

const run = promisify(execFile);
const MAX_COVER_BYTES = 8 * 1024 * 1024;

/** Returns the new dimensions when compression was needed. The caller owns file.path. */
async function compressCover(file, format) {
  if (file.size <= MAX_COVER_BYTES) return null;
  const ext = format.ext === 'jpg' ? 'jpg' : 'webp';
  const output = path.join(path.dirname(file.path), 'xccqc-cover-' + randomUUID() + '.' + ext);
  try {
    const source = await probeImage(file.path);
    if (!source || source.width * source.height > 100_000_000) throw new Error('Invalid cover dimensions');
    const codec = ext === 'jpg' ? ['-c:v', 'mjpeg', '-q:v', '3', '-pix_fmt', 'yuvj444p'] :
      ['-c:v', 'libwebp', '-quality', '90'];
    for (const edge of [2560, 1600, 1080]) {
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-threads', '2',
        '-i', file.path, '-map', '0:v:0', '-frames:v', '1', '-filter_threads', '1',
        '-vf', `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease:flags=lanczos`,
        ...codec, '-threads', '1', '-map_metadata', '-1', '-f', 'image2', '-update', '1', output],
      { timeout: 30000, windowsHide: true });
      const { size } = await fs.stat(output);
      if (!size || size > MAX_COVER_BYTES) continue;
      const dimensions = await probeImage(output);
      if (!dimensions) throw new Error('Invalid compressed cover');
      await fs.unlink(file.path);
      Object.assign(file, { path: output, filename: path.basename(output), size });
      return dimensions;
    }
    throw new Error('Compressed cover exceeds size limit');
  } catch (cause) {
    await fs.unlink(output).catch(() => {});
    throw Object.assign(new Error('封面无法压缩到 8 MB 以内，请检查图片或换一张封面'), { status: 422, cause });
  }
}

module.exports = { compressCover };
