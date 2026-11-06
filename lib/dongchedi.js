'use strict';

// The creator frontend loads /motor/mp_index/api/user/info and reads the
// logged-in identity from data.user, not media or recommended author cards.
const PROFILE_URL = 'https://mp.dcdapp.com/motor/mp_index/api/user/info';

function parseProfile(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (json.status !== 0 && json.status !== 'success' && json.message !== 'success') return null;
  const user = json.data && json.data.user;
  if (!user || typeof user !== 'object' || Array.isArray(user)) return null;
  const name = typeof user.screen_name === 'string' ? user.screen_name.trim() : '';
  const rawId = typeof user.id === 'string' || (typeof user.id === 'number' && Number.isSafeInteger(user.id))
    ? String(user.id).trim() : '';
  const id = /^[1-9]\d{0,39}$/.test(rawId) ? rawId : '';
  if (name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) return null;
  if (!name && !id) return null;
  let avatar = typeof user.https_avatar_url === 'string' ? user.https_avatar_url.trim() : '';
  if (avatar.startsWith('//')) avatar = 'https:' + avatar;
  try {
    const url = new URL(avatar);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || /\s/.test(avatar)) avatar = '';
  } catch (_) { avatar = ''; }
  return { name, id, avatar };
}

// Some creator requests require a site browser context. This fallback still
// reads the same current-user endpoint; it never guesses a DOM name or image.
async function readIdentity(page) {
  try {
    const url = new URL(page.url());
    if (url.origin !== 'https://mp.dcdapp.com' || !/^\/profile_v2(?:\/|$)/.test(url.pathname)) return null;
    const json = await page.evaluate(async () => {
      if (location.origin !== 'https://mp.dcdapp.com' || !/^\/profile_v2(?:\/|$)/.test(location.pathname)) return null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const response = await fetch('/motor/mp_index/api/user/info', {
          credentials: 'include', headers: { accept: 'application/json' }, signal: controller.signal,
        });
        return response.ok ? await response.json() : null;
      } finally { clearTimeout(timer); }
    });
    return parseProfile(json);
  } catch (_) { return null; }
}

module.exports = { PROFILE_URL, parseProfile, readIdentity };
