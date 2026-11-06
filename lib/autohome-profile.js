'use strict';

// Official creator AuthContext (main.3d7cceaf.js): GET creator/creatorinfo,
// returncode=0 -> result.nickname / userid / headimage. The public chejiahao
// homepage is a recommendation feed and must never supply the account identity.
const PROFILE_URL = 'https://creator.autohome.com.cn/openapi/ypttd/yjc/csc/creator/creatorinfo';

function parseProfile(json) {
  if (!json || ![0, '0'].includes(json.returncode) || json.success === false) return null;
  const user = json.result;
  if (!user || typeof user !== 'object' || Array.isArray(user)) return null;
  const name = typeof user.nickname === 'string' ? user.nickname.trim() : '';
  let id = typeof user.userid === 'string' && /^\d+$/.test(user.userid.trim())
    ? user.userid.trim()
    : Number.isSafeInteger(user.userid) && user.userid > 0 ? String(user.userid) : '';
  if (/^0+$/.test(id)) id = '';
  if (!name && !id) return null;
  let avatar = typeof user.headimage === 'string' ? user.headimage.trim() : '';
  if (avatar.startsWith('//')) avatar = 'https:' + avatar;
  try {
    const url = new URL(avatar);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) avatar = '';
  } catch (_) { avatar = ''; }
  return { name, id, avatar };
}

function parseVerification(json) {
  if (json && [401, '401', 403, '403'].includes(json.returncode)) return { verdict: 'out' };
  const profile = parseProfile(json);
  return profile ? { verdict: 'in', profile } : null;
}

// The creator service also supports an operator token in localStorage. Keep it
// inside the creator origin and pass it only to its own API, as the frontend does.
// Do not scrape generic names/images or navigate an existing editor/login tab.
async function readIdentity(page, opts = {}) {
  try {
    const url = new URL(page.url());
    if (url.origin !== 'https://creator.autohome.com.cn' || !url.pathname.startsWith('/web/')) return null;
    const json = await page.evaluate(async ({ endpoint, timeout }) => {
      if (location.origin !== 'https://creator.autohome.com.cn' || !location.pathname.startsWith('/web/')) return null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const headers = { accept: 'application/json' };
        const token = localStorage.getItem('__CREATRO_OA_TOKEN__');
        if (token) headers.Authorization = token;
        const response = await fetch(endpoint, { credentials: 'include', headers, signal: controller.signal });
        if (!response.ok) return null;
        return await response.json();
      } catch (_) { return null; }
      finally { clearTimeout(timer); }
    }, { endpoint: PROFILE_URL, timeout: opts.timeout || 12000 });
    return parseProfile(json);
  } catch (_) { return null; }
}

module.exports = { PROFILE_URL, parseProfile, parseVerification, readIdentity };
