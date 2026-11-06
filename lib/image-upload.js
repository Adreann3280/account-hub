'use strict';
const { resizeImageFile } = require('./image-resize');

// Cover/image fields share this path across inbox ingestion, material drafts and distribution.
async function normalizeImageUploads(req, resize = resizeImageFile) {
  for (const field of ['cover', 'images']) {
    const files = req.files && req.files[field];
    if (!Array.isArray(files)) continue;
    for (let i = 0; i < files.length; i++) files[i] = await resize(files[i]);
  }
}
module.exports = { normalizeImageUploads };
