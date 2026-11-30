'use strict';
const { resizeImageFile } = require('./image-resize');
const { normalizeArticleImages } = require('./article-image-normalize');
const { normalizeImageTextImages } = require('./image-text-normalize');

/**
 * 上传图片统一化入口。按 contentType 走两套完全不同的规则：
 *
 *   imageText（图文）→ lib/image-text-normalize.js
 *     用户要求：一律 jpg；>3MB 压到 3MB 以内；≤3MB 的原图一个字节都不动。
 *     易车「发布图集」要求 jpg/jpeg/png、单张 ≤10MB、宽 ≤5000px，3MB 上限留足余量。
 *
 *   article（文章正文配图）→ lib/article-image-normalize.js
 *     保留透明通道出 PNG、最长边压到 1600px（那边是正文里的小图，目标不同）。
 *
 *   video / 其它 → 旧行为：正文图仍走文章统一化，封面等字段只在 >10MB 时缩图（lib/image-resize.js）。
 *
 * contentType 来自 req.body：multer 的 fields() 回调在整包 multipart 解析完之后才触发，
 * 而前端是先 append 图片、后 append contentType（public/dist-batch.js），
 * 所以只能在中间件回调里读，不能在 diskStorage 里读。
 */
function contentTypeOf(req) {
  const raw = String((req && req.body && req.body.contentType) || '').trim();
  if (raw === 'imageText' || raw === 'article') return raw;
  return 'video';
}

const TARGET_FIELDS = new Set(['cover', 'images', 'coverPortrait', 'coverLandscape']);

async function normalizeImageUploads(req, resize = resizeImageFile, options = {}) {
  const kind = contentTypeOf(req);
  const fields = Object.keys(req.files || {})
    .filter(field => TARGET_FIELDS.has(field) || field.startsWith('articleCover_'));
  for (const field of fields) {
    const files = req.files && req.files[field];
    if (!Array.isArray(files)) continue;

    // 图文：所有图片（含封面槽）都走 jpg + 3MB 规则
    if (kind === 'imageText') {
      const { files: normalized, warnings } = await normalizeImageTextImages(req, files, options);
      for (let i = 0; i < files.length; i++) files[i] = normalized[i] || files[i];
      for (const warning of warnings) {
        console.warn('[image-text] ' + field + ' 第 ' + (warning.index + 1) + ' 张未能统一化，保留原图：' + warning.error);
        try { files[warning.index] = await resize(files[warning.index]); } catch (_) { /* 原图可用就先放行 */ }
      }
      continue;
    }

    // 正文配图（文章，以及 video/其它类型沿用旧行为）：保留透明通道 + 限最长边
    if (field === 'images') {
      const { files: normalized, warnings } = await normalizeArticleImages(req, files, options);
      for (let i = 0; i < files.length; i++) files[i] = normalized[i] || files[i];
      for (const warning of warnings) {
        console.warn('[article-image] 第 ' + (warning.index + 1) + ' 张未能统一化，保留原图：' + warning.error);
        try { files[warning.index] = await resize(files[warning.index]); } catch (_) { /* 原图可用就先放行 */ }
      }
      continue;
    }

    for (let i = 0; i < files.length; i++) files[i] = await resize(files[i]);
  }
}

module.exports = { normalizeImageUploads, contentTypeOf };
