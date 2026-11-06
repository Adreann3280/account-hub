'use strict';

const policy = Object.freeze({ concurrency: 3, platformGapMs: 5000, cacheMs: 60000,
  queueTimeoutMs: 30000, timeoutMs: 90000, cleanupMs: 5000, cooldownMs: 10 * 60000, pageGapMs: 800 });

function riskResult(status, json, text, retryAfter) {
  const message = require('./authlike').pickMessage(json, text);
  if (![403, 412, 418, 429, 461, 471].includes(status) &&
      !/验证码|滑块|安全验证|访问频繁|请求频繁|操作频繁|频率限制|触发风控|访问受限|too many requests|rate.?limit|captcha|verify you are human/i.test(message)) return null;
  const seconds = Number(retryAfter);
  const until = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(retryAfter || '');
  const retryAt = Math.max(Date.now() + policy.cooldownMs, until || 0);
  return { ok: false, kind: 'risk', riskLimited: true, status, retryAt,
    reason: '平台要求验证或限制访问，已停止采集，请在账号窗口处理后等待冷却再试' };
}

function abortable(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('采集已中止'));
    if (signal.aborted) { Promise.resolve(promise).catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function boundedCleanup(run) {
  let timer;
  try { await Promise.race([Promise.resolve().then(run), new Promise(resolve => { timer = setTimeout(resolve, policy.cleanupMs); })]); }
  catch (_) {} finally { clearTimeout(timer); }
}

module.exports = { policy, riskResult, abortable, boundedCleanup };
