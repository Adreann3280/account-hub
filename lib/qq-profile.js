'use strict';

// Penguin's own base_main bundle uses g_userInfo.mediaName / mediaId / header
// (om.gtimg.cn/om/om_3.0/resources/build/base_main_13d04a8a.js, 2026-11-05).
// for the signed-in creator. Avatar siblings can contain a placeholder "A";
// never fall back to generic nickname selectors or the login QQ nickname.
function parseIdentity(user) {
  if (!user || typeof user !== 'object' || Array.isArray(user)) return null;
  const name = typeof user.mediaName === 'string' ? user.mediaName.trim() : '';
  const id = typeof user.mediaId === 'string' ? user.mediaId.trim()
    : Number.isSafeInteger(user.mediaId) && user.mediaId > 0 ? String(user.mediaId) : '';
  if (!name || !id || /^(?:0+|-\d+|null|undefined|NaN)$/i.test(id)) return null;
  let avatar = typeof user.header === 'string' ? user.header.trim() : '';
  if (avatar.startsWith('//')) avatar = 'https:' + avatar;
  try {
    const url = new URL(avatar);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) avatar = '';
  } catch (_) { avatar = ''; }
  return { name, id, avatar };
}

function isCreatorPage(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'om.qq.com'
      && !parsed.username && !parsed.password
      && !/\/userAuth(?:\/|$)|login|signin|passport/i.test(parsed.pathname);
  } catch (_) { return false; }
}

// Serialized into the page: return only public identity fields, never cookies
// or the full g_userInfo object (which may also contain authentication data).
function readPageIdentity() {
  if (location.protocol !== 'https:' || location.hostname !== 'om.qq.com'
      || /\/userAuth(?:\/|$)|login|signin|passport/i.test(location.pathname)) return null;
  const user = window.g_userInfo;
  if (!user || typeof user !== 'object' || Array.isArray(user)) return null;
  return { mediaName: user.mediaName, mediaId: user.mediaId, header: user.header };
}

async function readIdentity(page, opts = {}) {
  const timeout = opts.timeout ?? 5000;
  const deadline = Date.now() + timeout;
  for (;;) {
    if (!isCreatorPage(page.url())) return null;
    const user = await page.evaluate(readPageIdentity).catch(() => null);
    const identity = parseIdentity(user);
    if (!isCreatorPage(page.url())) return null;
    if (identity) return identity;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(250).catch(() => {});
  }
}

module.exports = { parseIdentity, readIdentity };
