'use strict';
const path = require('node:path');
const net = require('node:net');
function proxyKey(server) {
  const raw = String(server || '').trim();
  if (!raw) return '';
  try { const url = new URL(raw.includes('://') ? raw : 'http://' + raw); return url.protocol.toLowerCase() + '//' + url.host.toLowerCase(); }
  catch { return raw.toLowerCase().replace(/\/$/, ''); }
}
function profilePath(root, id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('账号目录标识无效，已阻止打开环境');
  const base = path.resolve(root), target = path.resolve(base, id);
  if (path.dirname(target) !== base) throw Error('账号目录必须位于独立环境目录内');
  return target;
}
function inspectEnvironment(account, accounts, now = Date.now()) {
  const peers = accounts.filter(a => a.id !== account.id && !a.deleted && !a.archived);
  const checks = [{ level: 'info', text: '每个账号使用独立浏览器目录；Cookie 与本地存储分别保存' }];
  if (account.fingerprint?.seed && peers.some(a => a.fingerprint?.seed === account.fingerprint.seed)) checks.push({ level: 'warn', text: '存在相同指纹种子的账号，环境参数可能重复' });
  const proxy = proxyKey(account.proxy?.server);
  if (!proxy) checks.push({ level: 'warn', text: '当前为直连；独立浏览器目录不会分离公网出口' });
  else if (peers.some(a => proxyKey(a.proxy?.server) === proxy)) checks.push({ level: 'warn', text: '其他账号配置了同一代理地址；实际是否共享出口需以 IP 探测为准' });
  const ip = String(account.egressIp || '').trim().toLowerCase();
  const recent = a => a.egressIpSource !== 'manual' && Number.isFinite(Date.parse(a.egressIpAt)) && now - Date.parse(a.egressIpAt) >= 0 && now - Date.parse(a.egressIpAt) < 24 * 3600000;
  if (net.isIP(ip) && recent(account) && peers.some(a => String(a.egressIp || '').trim().toLowerCase() === ip && recent(a))) checks.push({ level: 'warn', text: '最近出口探测显示与其他账号相同的公网 IP' });
  else if (!net.isIP(ip) || !recent(account)) checks.push({ level: 'info', text: '出口尚未验证或记录已过期；配置不同代理不等于出口一定不同' });
  return { checkedAt: new Date(now).toISOString(), warnings: checks.filter(c => c.level === 'warn').length, checks,
    note: '这是本地隔离检查，不是平台反关联认证；网络、账号资料和使用行为仍可能形成关联。' };
}
module.exports = { profilePath, inspectEnvironment };
