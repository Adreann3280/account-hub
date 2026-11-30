'use strict';
// 「内容与流量」→ 点作品链接的三屏联动 HTTP 入口。
//
//   POST /api/contents/:id/panels
//     → { ok, opened, total, panels: [{ key, label, url, ok, error }], reused, error }
//
// 这是「人点的」动作，所以开窗走 manualAccess：账号被自动任务占着也要立刻开出来，
// 否则用户点了没反应，还得等后台任务跑完。三块面板的地址口径全在 lib/content-panels.js。

const PANEL_LOG_ACTION = 'panels';

function installContentPanelRoutes(app, { store, wrap, panels } = {}) {
  const modules = panels || require('./content-panels');
  const handler = wrap || (fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next));

  app.post('/api/contents/:id/panels', handler(async (req, res) => {
    const data = store.load();
    const content = (data.contents || []).find(item => item.id === req.params.id);
    if (!content) return res.status(404).json({ ok: false, error: '内容不存在' });
    const account = (data.accounts || []).find(item => item.id === content.accountId);
    if (!account) {
      return res.status(409).json({ ok: false, error: '这条作品对应的账号已不存在，恢复账号后才能用它的浏览器打开' });
    }
    const result = await modules.revealContentPanels({ content, account });
    const opened = (result.panels || []).filter(panel => panel.ok);
    if (opened.length) {
      store.addLog?.(account.id, PANEL_LOG_ACTION, '三屏打开：' + opened.map(panel => panel.label).join(' / '), 'info');
    } else {
      store.addLog?.(account.id, PANEL_LOG_ACTION, '三屏打开失败：' + (result.error || '未知原因'), 'warn');
    }
    res.status(result.ok ? 200 : (result.status || 502)).json(result);
  }));
}

module.exports = { installContentPanelRoutes };
