'use strict';
const net = require('node:net');
const store = require('./store');

function isolationError(message, code = 'BITBROWSER_ISOLATION_FAILED') {
  return Object.assign(new Error(message), { code, status: 409 });
}

function assertUniqueProfile(profileId, accountId) {
  if (store.listAccounts().some(a => a.id !== accountId && a.browserBinding?.provider === 'bitbrowser' && a.browserBinding.profileId === profileId)) {
    throw isolationError('该比特环境已绑定其他账号，请为每个账号选择独立环境', 'BITBROWSER_PROFILE_IN_USE');
  }
}

async function prepareBinding(profileId, accountId) {
  const bitbrowser = require('./bitbrowser');
  if (typeof profileId !== 'string' || !profileId.trim()) throw isolationError('请选择比特浏览器环境');
  profileId = profileId.trim();
  assertUniqueProfile(profileId, accountId);
  const detail = await bitbrowser.detail(profileId);
  const profile = bitbrowser.validateProfile(detail);
  await assertProfileClosed(profileId);
  // Recheck after the API round trip so concurrent bind requests cannot share a profile.
  assertUniqueProfile(profileId, accountId);
  return {
    provider: 'bitbrowser', profileId, profileName: String(detail.name || profileId),
    proxyType: profile.proxyType, proxyHost: profile.host, proxyPort: profile.port,
  };
}

async function assertProfileClosed(profileId) {
  const pids = await require('./bitbrowser').request('/browser/pids/alive', { ids: [profileId] });
  if (pids && Number(pids[profileId]) > 0) throw isolationError('该比特环境已在运行，请先在比特浏览器中关闭窗口后重试', 'BITBROWSER_PROFILE_RUNNING');
}

function publicIp(raw) {
  let ip = String(raw || '').trim().toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return '';
    return ip;
  }
  if (version === 6 && !/^(::|::1|f[cd]|fe[89ab])/i.test(ip)) {
    // URL serialization gives equivalent IPv6 forms the same collision key.
    return new URL('http://[' + ip + ']').hostname.slice(1, -1);
  }
  return '';
}

const ECHO_URLS = ['https://api.ipify.org?format=json', 'https://myip.ipip.net/', 'https://ifconfig.me/ip'];
async function probeBrowserIp(context) {
  const page = await context.newPage();
  try {
    for (const url of ECHO_URLS) {
      try {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 });
        if (!response?.ok()) continue;
        const text = await page.locator('body').innerText({ timeout: 3000 });
        let raw;
        try { raw = JSON.parse(text).ip; }
        catch { raw = text.match(/\d{1,3}(?:\.\d{1,3}){3}/)?.[0] || text.trim(); }
        const ip = publicIp(raw);
        if (ip) return ip;
      } catch { /* Try the next echo service through the same browser proxy. */ }
    }
    throw isolationError('无法通过比特环境核验公网出口，已阻止打开平台，请检查代理连接');
  } finally {
    await page.close().catch(() => {});
  }
}

let directProbe = null;
let directCheckedAt = 0;
async function directIp() {
  if (!directProbe || Date.now() - directCheckedAt > 60000) {
    directCheckedAt = Date.now();
    directProbe = require('./ip').probeEgressIp({ proxy: null }, { timeout: 6000 }).then(result => {
      const ip = result.ok && publicIp(result.ip);
      if (!ip) throw isolationError('无法确认本机公网出口，已阻止打开平台，请检查网络后重试');
      return ip;
    }).catch(error => { directProbe = null; throw error; });
  }
  return directProbe;
}

async function verifyEgress(account, context) {
  const [ip, localIp] = await Promise.all([probeBrowserIp(context), directIp()]);
  if (ip === localIp) throw isolationError('比特环境出口与本机直连 IP 相同，请配置独立代理', 'BITBROWSER_DIRECT_EGRESS');
  const current = store.getAccount(account.id);
  if (!current || current.browserBinding?.profileId !== account.browserBinding.profileId) throw isolationError('账号绑定已变更，请重新打开环境');
  const pinnedIp = current.networkIsolation?.ip;
  if (pinnedIp && publicIp(pinnedIp) !== ip) throw isolationError('实际出口 IP 已改变，请检查固定代理，确认换 IP 时重新绑定环境', 'BITBROWSER_IP_CHANGED');
  const conflict = store.listAccounts().find(peer => peer.id !== account.id && (
    publicIp(peer.networkIsolation?.ip) === ip ||
    (peer.egressIpSource !== 'manual' && publicIp(peer.egressIp) === ip)
  ));
  if (conflict) throw isolationError('实际出口 IP 与其他账号重复，请更换独立代理', 'BITBROWSER_DUPLICATE_EGRESS');
  const verifiedAt = new Date().toISOString();
  const networkIsolation = { status: 'verified', ip, verifiedAt };
  // Collision check and reservation are synchronous, including across concurrent opens.
  store.updateAccount(account.id, { networkIsolation, egressIp: ip, egressIpAt: verifiedAt, egressIpSource: 'bitbrowser', egressIpRegion: '' });
  store.flush();
  return networkIsolation;
}

function recordFailure(accountId, error) {
  const acc = store.getAccount(accountId);
  if (acc) store.updateAccount(accountId, { networkIsolation: { ...acc.networkIsolation, status: 'failed', error: error.message } });
}

module.exports = { isolationError, assertUniqueProfile, assertProfileClosed, prepareBinding, publicIp, probeBrowserIp, verifyEgress, recordFailure };
