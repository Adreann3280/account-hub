'use strict';
/**
 * 登录态相关的响应判定（browser.js 与 collect.js 共用，避免循环依赖）
 *
 * 各平台"未登录"的返回方式五花八门，实测：
 *   抖音   HTTP 200 + {"status_code":8,"status_message":"用户未登录"}
 *   小红书 HTTP 401（接口）/ {"code":-100,"msg":"登录已过期"}（部分接口）
 *   视频号 HTTP 200 + {"errCode":300330,"errMsg":"request failed"}
 *   B 站   HTTP 200 + {"code":-101,"message":"账号未登录"}
 *
 * 反例（2026-11-04 快手实测，**这类不能算未登录**）：
 *   快手 cp 站的 /rest/cp 接口对"非站点自身发起"的请求一律返回
 *     {"result":500002,"message":"请稍后重试"} / {"result":10001,"message":"网络不畅…"}
 *   而同一账号在页面上一切正常、发布页也能进。
 *   把它当"未登录"会让**已登录账号被判未登录**，整次分发直接中止。
 *   所以 500002 / 10001 只算"无法判断"，不进 AUTH_CODES。
 */
const AUTH_CODES = new Set([-101, -100, -400, 401, 403, 8, 300330, 10002]);
const AUTH_TEXT = /未登录|没有登录|登录已过期|登录失效|登录过期|请先登录|重新登录|需要登录|login required|not login/i;
const OK_CODES = new Set([0, 1, 200]);

function pickMessage(json, text) {
  if (json && typeof json === 'object') {
    const m =
      json.message || json.msg || json.errMsg || json.status_message || json.error ||
      (json.data && typeof json.data === 'string' ? json.data : null);
    if (m) return String(m).slice(0, 120);
  }
  return String(text || '').slice(0, 120).replace(/\s+/g, ' ');
}

function authLike(status, json, text) {
  if (status === 401 || status === 403) return true;
  if (json && typeof json === 'object') {
    for (const k of ['code', 'errCode', 'err_code', 'status_code', 'result', 'error_code']) {
      if (json[k] !== undefined && AUTH_CODES.has(Number(json[k]))) return true;
    }
  }
  return AUTH_TEXT.test(pickMessage(json, text));
}

/** 接口是否明确表示"调用成功"（用于区分"成功但没数据"和"失败"） */
function successLike(json) {
  if (!json || typeof json !== 'object') return false;
  if (json.success === true) return true;
  // 微博等平台用 {ok:1} 表示成功，不带 code/errCode。不认这个字段的话，
  // 「确实没有作品」会被 collect.js 判成接口结构异常（shape），误报采集失败。
  if (json.ok === 1 || json.ok === true) return true;
  for (const k of ['code', 'result', 'status_code', 'errCode', 'err_code']) {
    if (json[k] !== undefined && OK_CODES.has(Number(json[k]))) return true;
  }
  return false;
}

module.exports = { authLike, successLike, pickMessage, AUTH_CODES };
