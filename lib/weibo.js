'use strict';
/**
 * 微博专用：确认「当前登录的是谁」
 *
 * 三个坑（本机实测）：
 *   1. `/ajax/profile/info` 不带 uid 直接返回 400，所以拿昵称前必须先知道 uid；
 *   2. Cookie 里没有 uid（SUB / SUBP 只是会话凭据），唯一稳定来源是首页内联脚本的 $CONFIG；
 *   3. 首页 DOM 不可信 —— 信息流里每条微博作者的类名都带 nick（`_nick_xxxx`），
 *      通用兜底会把「某个博主的昵称」当成当前账号名写进账号档案。
 *
 * 所以微博的身份必须走 $CONFIG：它同时给出 uid / screen_name / 头像，
 * 再拿 uid 请求一次 profile 接口，保证昵称不会落后于改名。
 */

/** 读 $CONFIG（会被序列化后在渲染进程执行，不能引用 Node 侧变量） */
function readConfig() {
  try {
    if (typeof $CONFIG === 'undefined' || !$CONFIG) return null;
    var user = $CONFIG.user || {};
    var uid = String($CONFIG.uid || user.idstr || user.id || '');
    var name = String(user.screen_name || $CONFIG.nick || '');
    var avatar = String(user.avatar_large || user.avatar_hd || user.profile_image_url || '');
    if (!uid && !name) return null;
    return { uid: uid, name: name, avatar: avatar };
  } catch (e) {
    return null;
  }
}

/**
 * 读当前登录身份。$CONFIG 可能晚于 domcontentloaded 才挂上，这里轮询等一会儿。
 * @returns {Promise<{uid:string,name:string,avatar:string}|null>}
 */
async function readIdentity(page, opts = {}) {
  const deadline = Date.now() + (opts.timeout || 8000);
  for (;;) {
    const got = await page.evaluate(readConfig).catch(() => null);
    if (got && (got.uid || got.name)) return got;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(400).catch(() => {});
  }
}

/**
 * 给 profile 接口补 uid：拿不到 uid 就返回空串，让上层跳过这条接口，
 * 不要退化成「不带参数请求 → 400 → 只能靠 DOM 猜」。
 */
function profileUrl(base) {
  return async (page) => {
    const got = await readIdentity(page);
    if (!got || !got.uid) return '';
    return base + (base.includes('?') ? '&' : '?') + 'uid=' + encodeURIComponent(got.uid);
  };
}

module.exports = { readIdentity, profileUrl };
