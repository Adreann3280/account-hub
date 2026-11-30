'use strict';

const { HOME_URL } = require('./qctt-entry');

// 官网页头 #userName 的个人中心链接代表当前账号，首页 .nickname 属于内容作者。
function isAccountPage(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin === new URL(HOME_URL).origin
      && !/^\/login(?:\/|$)/i.test(parsed.pathname);
  } catch (_) { return false; }
}

// 仅返回本人页头中的公开身份字段。
function readPageIdentity() {
  const root = document.querySelector('#userName');
  const link = root?.querySelector('a.username');
  if (!link) return null;
  const target = new URL(link.href, location.href);
  if (target.origin !== location.origin || !/^\/personalcenter\/info\/?$/.test(target.pathname)) return null;
  const name = (link.innerText || '').trim();
  if (!name) return null;
  const image = root.querySelector('a.avatar img');
  return {
    name,
    id: (root.getAttribute('data-id') || '').trim(),
    avatar: image?.currentSrc || image?.src || '',
  };
}

async function readIdentity(page, opts = {}) {
  const deadline = Date.now() + (opts.timeout ?? 5000);
  for (;;) {
    if (!isAccountPage(page.url())) return null;
    const identity = await page.evaluate(readPageIdentity).catch(() => null);
    if (!isAccountPage(page.url())) return null;
    if (identity?.name) return identity;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(250).catch(() => {});
  }
}

module.exports = { readIdentity };
