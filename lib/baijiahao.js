'use strict';

// builder/app/appinfo: the logged-in creator lives under data.user.
// Homepage recommendation cards also contain names/avatars; never use those.
function parseProfile(json) {
  if (!json || ![0, '0'].includes(json.errno)) return null;
  const user = json.data && json.data.user;
  if (!user || typeof user !== 'object' || Array.isArray(user)) return null;
  const scalar = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  const name = scalar(user.name);
  const id = scalar(user.id);
  let avatar = scalar(user.avatar) || scalar(user.avatar_unify);
  if (avatar.startsWith('//')) avatar = 'https:' + avatar;
  if (!/^https?:\/\//i.test(avatar)) avatar = '';
  if (!name && !id) return null;
  return { name, id, avatar };
}

function parseVerification(json) {
  const profile = parseProfile(json);
  return profile ? { verdict: 'in', profile } : null;
}

module.exports = { parseProfile, parseVerification };
