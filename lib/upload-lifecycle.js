'use strict';
const nativeFs = require('node:fs');
const path = require('node:path');

/**
 * Keeps in-flight uploads out of storage GC, and disposes preview-only files.
 * begin() precedes multipart parsing; the storage filename callback track()s a
 * newly chosen path before opening it; complete() follows parsing/normalizing.
 * Preview deletion waits for BOTH response completion and complete(), including
 * when a client closes the connection while an image is still being resized.
 */
function createUploadLifecycle({ uploadDir, fs = nativeFs, isReferenced = () => false } = {}) {
  if (!uploadDir) throw new Error('uploadDir is required');
  const root = path.resolve(uploadDir);
  const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const rootKey = key(root);
  const states = new WeakMap(), active = new Set();

  function directPath(filename) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) return null;
    const resolved = path.resolve(filename);
    return key(path.dirname(resolved)) === rootKey ? resolved : null;
  }

  function existingFile(filename) {
    const resolved = directPath(filename);
    if (!resolved) return null;
    try {
      // Neither the uploads root nor the file may redirect to another location.
      const rootStat = fs.lstatSync(root);
      const stat = fs.lstatSync(resolved);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || stat.isSymbolicLink() || !stat.isFile()) return null;
      const realRoot = fs.realpathSync(root), realFile = fs.realpathSync(resolved);
      if (key(path.dirname(realFile)) !== key(realRoot)) return null;
      return { path: resolved, stat };
    } catch (_) { return null; }
  }

  function remember(state) {
    for (const [filename, previous] of state.owned) {
      if (previous) continue;
      const file = existingFile(filename);
      if (file) state.owned.set(filename, file.stat);
    }
  }

  function capture(req) {
    const state = states.get(req);
    if (!state || state.released) return;
    // A normalized image is owned only if its source was allocated by this
    // request. Business objects referencing existing media do not confer ownership.
    for (const file of Object.values(req.files || {}).flat()) {
      const original = directPath(file && file.imageResize && file.imageResize.originalPath);
      const output = directPath(file && file.path);
      if (original && output && state.owned.has(original) &&
          /^resized-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpg)$/i.test(path.basename(output)) &&
          existingFile(output)) state.owned.set(output, state.owned.get(output) || null);
    }
    remember(state);
  }

  function dispose(state) {
    const result = { deleted: 0, deletedBytes: 0, skipped: 0, errors: 0 };
    for (const [filename, snapshot] of state.owned) {
      const file = existingFile(filename);
      if (!file) continue;
      const stat = file.stat;
      // Recheck references immediately before unlink. A reused path, linked file,
      // or file changed since upload completion belongs to another lifecycle.
      if (!snapshot || stat.dev !== snapshot.dev || stat.ino !== snapshot.ino ||
          stat.size !== snapshot.size || stat.mtimeMs !== snapshot.mtimeMs || stat.nlink > 1) {
        result.skipped++; continue;
      }
      try {
        if (isReferenced(filename)) { result.skipped++; continue; }
        fs.unlinkSync(filename);
        result.deleted++; result.deletedBytes += stat.size;
      } catch (error) {
        if (error && error.code !== 'ENOENT') result.errors++;
      }
    }
    return result;
  }

  function release(state) {
    if (state.released || state.processing || !state.responseDone) return;
    capture(state.req);
    state.released = true;
    state.cleanupResult = state.preview ? dispose(state) : null;
    active.delete(state);
    state.res.removeListener('finish', state.onResponseDone);
    state.res.removeListener('close', state.onResponseDone);
    if (typeof state.req.removeListener === 'function') state.req.removeListener('aborted', state.onResponseDone);
  }

  function begin(req, res, next) {
    if (!states.has(req)) {
      const state = { req, res, processing: true, responseDone: false, preview: false,
        released: false, owned: new Map(), cleanupResult: null };
      state.onResponseDone = () => { state.responseDone = true; release(state); };
      states.set(req, state); active.add(state);
      res.once('finish', state.onResponseDone);
      res.once('close', state.onResponseDone);
      if (typeof req.once === 'function') req.once('aborted', state.onResponseDone);
    }
    if (next) next();
  }

  function track(req, filename) {
    const state = states.get(req), resolved = directPath(filename);
    if (!state || state.released || !state.processing || !resolved) return false;
    if (state.owned.has(resolved)) return true;
    // Called BEFORE multer writes the generated path. Existing shared media is
    // never adopted, even if a later req.files object contains that path.
    try { fs.lstatSync(resolved); return false; }
    catch (error) { if (!error || error.code !== 'ENOENT') return false; }
    state.owned.set(resolved, null);
    return true;
  }

  function complete(req) {
    const state = states.get(req);
    if (!state || state.released) return;
    capture(req);
    state.processing = false;
    release(state);
  }

  function cleanupPreview(req) {
    const state = states.get(req);
    if (!state || state.released) return null;
    state.preview = true;
    release(state);
    return state.cleanupResult;
  }

  function activePaths() {
    const result = new Set();
    for (const state of active) {
      for (const filename of state.owned.keys()) result.add(filename);
    }
    return result;
  }

  return { begin, track, capture, complete, cleanupPreview, activePaths,
    isBusy: () => active.size > 0 };
}

module.exports = { createUploadLifecycle };
