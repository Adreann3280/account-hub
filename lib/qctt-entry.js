'use strict';

const HOME_URL = 'https://www.qctt.cn/';
const LOGIN_URL = 'https://www.qctt.cn/login/';
// 官网「创作中心」按钮使用此入口，返回该账号的后台地址或登录地址。
// 来源 https://www.qctt.cn/desktop/js/tougaoTo.js，2026-11-13 核对。
const CREATOR_GATE_URL = 'https://www.qctt.cn/intoadmin?from=1';

function creatorTarget(result) {
  if (![1, 3].includes(Number(result?.status))) {
    const detail = String(result?.msg || '请在汽车头条官网确认头条客认证状态').replace(/<[^>]*>/g, '').slice(0, 300);
    throw new Error('汽车头条创作中心暂不可进入，' + detail);
  }
  if (typeof result.msg !== 'string' || !result.msg.trim()) throw new Error('汽车头条返回的创作中心地址为空');
  const target = new URL(result.msg, HOME_URL);
  if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password
    || !(target.hostname === 'qctt.cn' || target.hostname.endsWith('.qctt.cn'))) {
    throw new Error('汽车头条返回的创作中心地址无效');
  }
  return target.href;
}

async function enterCreator(page) {
  // 使用当前账号的浏览器请求上下文，复用其 Cookie 与代理。
  const response = await page.context().request.get(CREATOR_GATE_URL, { timeout: 20000 });
  if (!response.ok()) throw new Error('汽车头条创作中心请求失败，HTTP ' + response.status());
  const target = creatorTarget(await response.json());
  const landing = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (landing && !landing.ok()) throw new Error('汽车头条后台打开失败，HTTP ' + landing.status());
  const url = page.url();
  const requiresLogin = /^\/login(?:\/|$)/i.test(new URL(url).pathname);
  return { ok: true, kind: requiresLogin ? 'login' : 'creator', requiresLogin };
}

module.exports = { HOME_URL, LOGIN_URL, CREATOR_GATE_URL, creatorTarget, enterCreator };
