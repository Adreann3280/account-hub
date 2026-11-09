'use strict';
/**
 * 页面风控信号识别（三条发布链共用）
 *
 * 2026-11-07 风控审计 P0-9 的结论：`publish.js` / `publish-image.js` /
 * `publish-article.js` 对「风控 / 验证码 / captcha / 429」**零命中**
 * （唯一一处是 publish-image.js 的注释），而 collect-policy.js 早就有完整实现。
 * 后果是：采集刚被滑块挡住，发布链当成普通失败反复重试，把「需要验证」
 * 升级成「账号异常」。
 *
 * 抽成独立模块的原因：三条发布链都要用同一套词表和同一套判定，
 * 放在 publish.js 里再被另外两条 require 会绕成环（publish.js 体积也太大了）。
 */

/**
 * 风控 / 验证类文案。
 *
 * 与「发布失败」类文案必须分开：
 *   - 发布失败 → 这条内容有问题，换一条或改一改再发
 *   - 风控命中 → 这个账号/这条 IP/这个平台已经被盯上，**任何内容都不该再发**
 */
const RISK_RE = /验证码|滑块|安全验证|人机验证|请完成验证|访问频繁|请求频繁|操作频繁|频率限制|触发风控|访问受限|账号异常|异常登录|环境异常|too many requests|rate.?limit|captcha|verify you are human/i;

/**
 * 环境级致命失败。
 *
 * 这三类都不是「内容不合规」，而是**运行环境已经坏了**，下一个账号只会重复同样结果：
 *   未登录                    → 凭据过期
 *   context/browser closed    → 浏览器崩了
 *   上传页面已中断            → 页面被踢
 * 旧逻辑「只判自己失败、绝不中断整批」会让 13 个账号在 25 秒内接连撞完
 * （job_87f824a3821c 的现场），平台侧可以直接把几个账号聚成一簇。
 */
const FATAL_RE = /未登录|Target page, context or browser has been closed|context closed|上传页面已中断|浏览器已关闭/;

/** 从一段文字里认出风控关键词，返回命中片段（空串 = 没命中） */
function matchRiskText(text) {
  const s = String(text == null ? '' : text);
  const m = s.match(RISK_RE);
  return m ? String(m[0]) : '';
}

/** 是否属于「换下一个账号也会同样失败」的环境问题 */
function isFatalEnvFailure(message) {
  const s = String(message == null ? '' : message);
  return FATAL_RE.test(s);
}

/** 读页面可见文字，看看有没有验证 / 限流提示（页面已关闭时安静返回空串） */
async function detectPageRisk(page) {
  if (!page || typeof page.evaluate !== 'function') return '';
  try {
    const text = await page.evaluate(() => (document.body ? String(document.body.innerText || '').slice(0, 4000) : ''));
    return matchRiskText(text);
  } catch (e) {
    return '';
  }
}

module.exports = { RISK_RE, FATAL_RE, matchRiskText, isFatalEnvFailure, detectPageRisk };
