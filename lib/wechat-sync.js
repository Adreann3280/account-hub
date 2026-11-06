'use strict';

/* ================= 收件箱接收：仅手动上传 =================
   2026-11 起，AccountHub 不再自动遍历或读取微信聊天记录：
     - 不再监听微信数据目录（原来的「转发即采」）
     - 不再随服务启动 / 定时 / 手动补采触发采集
     - 不再调用微信解密快照与推送脚本
     - 不再为缺失素材回扫微信目录

   现在素材只有一个入口：在 WorkBuddy 小程序里手动选择目标文件并提交，
   由 POST /api/inbox 接收（multipart）。文件落库之后的处理链路
   （编辑 → 选账号 → 一键分发）与改造前完全一致。

   本模块只保留「接收状态」这一件事，供页面显示最近一次手动上传；
   没有任何定时器、子进程或文件监听。 */

let lastUpload = { at: null, count: 0, source: '' };
let lastBatch = null;

/**
 * 记录一次手动上传。
 * 一个请求里创建的条目合并成一批，「素材箱 → 本次上传」据此筛选。
 * items 可以是条目数组或单个条目。
 */
function noteUpload(items, meta = {}) {
  const rows = (Array.isArray(items) ? items : [items]).filter(Boolean);
  const ids = rows.map((item) => item && item.id).filter(Boolean);
  if (!ids.length) return null;
  const at = new Date().toISOString();
  lastUpload = { at, count: ids.length, source: String(meta.source || rows[0].source || 'manual') };
  lastBatch = {
    id: 'upload-' + Date.now(),
    startedAt: at,
    completedAt: at,
    itemIds: ids,
    trigger: '手动上传',
  };
  return lastBatch;
}

/** 兼容旧调用点：批量口径由 noteUpload 统一维护，单条不再单独成批 */
function recordInboxItem() {}

function status() {
  return {
    // 前端据此判断当前进程已经切到「仅手动上传」；老进程没有这个字段
    manualOnly: true,
    mode: 'manual',
    // 以下字段沿用旧口径，避免历史脚本/页面读到 undefined
    enabled: false,
    autoTrigger: false,
    watching: false,
    intervalMinutes: 0,
    chat: '',
    chatSwitchedAt: null,
    chatsAt: null,
    running: false,
    rangeSupported: false,
    chatSwitchSupported: false,
    forwardRecordsSupported: false,
    lastRunAt: lastUpload.at,
    lastStatus: lastUpload.at ? 'ok' : 'idle',
    lastSummary: lastUpload.at ? `最近一次手动上传 ${lastUpload.count} 个文件` : '',
    lastTrigger: lastUpload.at ? '手动上传' : '',
    durationMs: 0,
    nextRunAt: null,
    pendingMedia: 0,
    pendingUpgrade: 0,
    lastBatch,
    lastRepair: null,
    vault: null,
    lastGc: null,
  };
}

/** 服务启动时调用：只说明当前模式，不排任何任务 */
function start() {
  console.log('[wechat-sync] 仅手动上传：不扫描、不读取微信聊天记录');
}

/** 保留给旧调用点；现在没有后台任务可停 */
function stop() {}

/** 自动采集已整体下线；保留函数只为给旧调用方一个明确答复 */
function runOnce() {
  return Promise.resolve({
    skipped: true,
    disabled: true,
    reason: '微信聊天记录自动采集已移除，请在小程序里手动选择文件后提交上传',
  });
}

/** 会话扫描同样下线：不再读消息库，也不再返回候选会话 */
function listChats() {
  return Promise.resolve({ chats: [], at: null, cached: false, error: '已停用微信会话扫描' });
}

function updateConfig() {
  return status();
}

function switchChat() {
  return { ok: false, error: '微信会话扫描已停用，无法切换监听会话' };
}

module.exports = {
  start,
  stop,
  runOnce,
  status,
  noteUpload,
  recordInboxItem,
  listChats,
  updateConfig,
  switchChat,
};
