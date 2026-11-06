'use strict';
const { getPlatform } = require('./platforms');

// All views use the identity read from the platform, never a manual alias.
function accountDisplayName(acc) {
  if (!acc) return '已删除账号';
  const name = String((acc.platformProfile || {}).name || '').trim();
  if (name) return name;
  const platform = getPlatform(acc.platform);
  return (platform ? platform.name : acc.platform || '账号') + ' · 待同步昵称';
}
module.exports = { accountDisplayName };
