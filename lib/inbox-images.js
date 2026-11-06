'use strict';
const path = require('node:path');
const { probeImage } = require('./media-spec');

function imageId(file) {
  const stem = path.parse(String(file && file.name || '')).name.toLowerCase();
  return /^[a-f0-9]{24}$/.test(stem) ? stem : '';
}

function pixels(file) {
  const meta = file && file.path && probeImage(file.path);
  return meta && meta.width > 0 && meta.height > 0 ? meta.width * meta.height : 0;
}

function betterImage(previous, incoming, oldHints = {}, newHints = {}) {
  const before = pixels(previous), after = pixels(incoming);
  if (!after) return false;
  const id = imageId(incoming);
  const wasPending = (oldHints?.imageUpgrade?.messageIds || []).includes(id);
  const nowOriginal = newHints?.imageChecked && !(newHints?.imageUpgrade?.messageIds || []).includes(id);
  return after > before || (id && wasPending && nowOriginal && after >= before);
}

// Match by the stable image-message UID, never by list position or upload timestamp.
function mergeImages(previous, incoming, oldHints, newHints) {
  const images = (previous || []).slice();
  for (const file of incoming || []) {
    const id = imageId(file);
    const index = images.findIndex(old => id ? imageId(old) === id : old.name === file.name);
    if (index < 0) images.push(file);
    else if (betterImage(images[index], file, oldHints, newHints)) images[index] = file;
  }
  return images;
}

module.exports = { imageId, betterImage, mergeImages };
