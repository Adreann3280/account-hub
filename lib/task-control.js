'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const scope = new AsyncLocalStorage();
const active = new Set();
const holds = new Map();
const guardedConnections = new WeakSet();
const guardedContexts = new WeakSet();
const key = (jobId, accountId) => String(jobId) + ':' + String(accountId);
async function run(jobId, accountId, fn) {
  const task = { jobId, accountId, cancelled: holds.get(accountId) === key(jobId, accountId), controller: new AbortController(), operations: new Set() };
  if (task.cancelled) task.controller.abort(new Error('该账号已转为人工接管，自动操作已停止'));
  active.add(task);
  try { return await scope.run(task, fn); } finally { active.delete(task); }
}
/* reason 用于区分两种中止：账号转人工接管（默认），还是用户点了刷新把整批任务终止
 * （lib/job-cancel.js）。中止链路完全一样，只是报错文案要能让用户看懂是谁停的。 */
function cancel(jobId, accountId, reason) {
  const message = reason || '该账号已转为人工接管，自动操作已停止';
  for (const task of active) if (task.jobId === jobId && task.accountId === accountId) {
    task.cancelled = true;
    task.controller.abort(new Error(message));
  }
}
function cancelled() { return scope.getStore()?.cancelled === true; }
function hold(jobId, accountId) {
  const existing = holds.get(accountId);
  if (existing && existing !== key(jobId, accountId)) throw Object.assign(new Error('该账号已由另一项任务接管'), { status: 409 });
  holds.set(accountId, key(jobId, accountId)); cancel(jobId, accountId);
}
function release(jobId, accountId) {
  if (holds.get(accountId) === key(jobId, accountId)) holds.delete(accountId);
}
function assertOpen(accountId, manualAccess) {
  if (cancelled() || holds.has(accountId) && !manualAccess) {
    throw Object.assign(new Error('该账号已转为人工接管，自动操作已停止'), { code: 'MANUAL_TAKEOVER_ACTIVE', status: 409 });
  }
}
// Playwright 1.64 transports each browser action with an AbortSignal. Attach
// the current task's signal once at that boundary, including locator retries.
function protectContext(context) {
  const connection = context?._connection;
  if (!connection || typeof connection.sendMessageToServer !== 'function') return false;
  if (!guardedConnections.has(connection)) {
    const original = connection.sendMessageToServer;
    connection.sendMessageToServer = async function (object, method, params, options = {}) {
      const task = scope.getStore();
      if (!task) return original.call(this, object, method, params, options);
      assertOpen(task.accountId);
      const signal = options.signal ? AbortSignal.any([options.signal, task.controller.signal]) : task.controller.signal;
      const operation = original.call(this, object, method, params, { ...options, signal });
      task.operations.add(operation);
      try { return await operation; }
      finally { task.operations.delete(operation); }
    };
    guardedConnections.add(connection);
  }
  guardedContexts.add(context);
  return true;
}
async function quiesce(accountId) {
  const operations = [...active].filter(task => task.accountId === accountId && task.cancelled)
    .flatMap(task => [...task.operations]);
  await Promise.allSettled(operations);
}
module.exports = { run, cancel, cancelled, hold, release, assertOpen, current: () => scope.getStore(),
  protectContext, quiesce, supportsInPlace: context => guardedContexts.has(context),
  cleanup: fn => scope.exit(fn),
  isActive: accountId => [...active].some(task => task.accountId === accountId && !task.cancelled),
  isHeld: accountId => holds.has(accountId) };
