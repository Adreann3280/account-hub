(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AccountGroups = factory();
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';
  const clean = value => String(value || '').trim().normalize('NFC');

  function accountName(account) {
    const synced = clean((account.platformProfile || {}).name);
    if (synced) return synced;
    const fallback = clean(account.rawNickname || account.nickname);
    if (!fallback || /待同步昵称/.test(fallback) || ['未命名账号', '未命名', '账号'].includes(fallback) || fallback === clean(account.platformName) || fallback === clean(account.platform)) return '';
    return fallback;
  }

  function groupAccountsByName(accounts) {
    const groups = new Map();
    (accounts || []).forEach((account, index) => {
      const manualName = clean(account.nameGroup);
      const name = manualName || accountName(account);
      // Unnamed accounts never share a group, even if they have the same IP.
      const key = name ? 'name:' + name : 'account:' + (account.id || index);
      if (!groups.has(key)) groups.set(key, { key, name: name || '待同步昵称 · ' + (account.platformName || account.platform || '账号'),
        isUnknown: !name, isManual: false, accounts: [], platforms: {}, ips: [], probedAt: null });
      const group = groups.get(key);
      if (manualName) group.isManual = true;
      group.accounts.push(account);
      const pid = account.platform || '';
      group.platforms[pid] = (group.platforms[pid] || 0) + 1;
      const ip = clean(account.egressIp);
      if (ip && !group.ips.includes(ip)) group.ips.push(ip);
      if (account.egressIpAt && (!group.probedAt || account.egressIpAt > group.probedAt)) group.probedAt = account.egressIpAt;
    });
    return [...groups.values()].map(g => ({ ...g, count: g.accounts.length })).sort((a, b) =>
      Number(a.isUnknown) - Number(b.isUnknown) || b.count - a.count || a.name.localeCompare(b.name, 'zh-CN') || a.key.localeCompare(b.key));
  }
  return { accountName, groupAccountsByName };
});
