'use strict';
const { randomUUID } = require('node:crypto');

// Only probed descriptors are cached. Uploaded preview files still belong to
// their request and are removed by upload-lifecycle after its response finishes.
function createPreviewMediaCache({ now = Date.now, ttlMs = 30 * 60 * 1000, limit = 100 } = {}) {
  const entries = new Map();
  function prune() {
    for (const [id, entry] of entries) if (entry.expiresAt <= now()) entries.delete(id);
  }
  return {
    put(files) {
      prune();
      while (entries.size >= limit) entries.delete(entries.keys().next().value);
      const id = randomUUID();
      entries.set(id, { files: structuredClone(files), expiresAt: now() + ttlMs });
      return id;
    },
    get(id) {
      prune();
      const entry = entries.get(id);
      if (!entry) return null;
      entries.delete(id); entries.set(id, entry);
      entry.expiresAt = now() + ttlMs;
      return structuredClone(entry.files);
    },
  };
}
module.exports = { createPreviewMediaCache };
