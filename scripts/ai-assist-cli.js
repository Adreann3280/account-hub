#!/usr/bin/env node
'use strict';
/**
 * account-hub AI 辅助调试 CLI
 * ============================================================================
 * 给 Codex / DeepSeek Harness / 任何只能跑 shell 的 agent 用：所有输出都是 JSON，
 * 失败以非 0 退出码 + { ok:false, error } 表示，方便模型直接 parse。
 *
 * 用法（默认连 http://127.0.0.1:5178）：
 *   node scripts/ai-assist-cli.js sessions
 *   node scripts/ai-assist-cli.js snapshot --account acc_xxx
 *   node scripts/ai-assist-cli.js act --account acc_xxx --actions '[{"type":"scroll","value":300}]'
 *   node scripts/ai-assist-cli.js takeover-start --account acc_xxx --note "手动补封面"
 *   node scripts/ai-assist-cli.js takeover-stop --recording rec_xxx
 *   node scripts/ai-assist-cli.js learn --platform baijiahao --step cover --selector "#cover-upload"
 *
 * 环境变量：
 *   AH_PORT / AH_BASE   服务地址（默认 http://127.0.0.1:5178）
 *   AH_AI_ASSIST_TOKEN  服务端设置了 token 时必须一致
 *
 * 安全：本 CLI 不会自己点发布；act 的发布按钮拦截在服务端硬编码，--allow-publish 才放行。
 */

const fs = require('fs');
const path = require('path');

const HELP = `account-hub AI 辅助调试 CLI（全部输出 JSON）

命令：
  sessions [--all]                         列出运行中的账号浏览器、页面、当前任务
  snapshot --account <id> [--page <pg>]    页面快照（ref / 选择器 / 输入框 / 按钮 / 弹窗 / 截图）
  act --account <id> --actions <json>      执行动作（白名单：click hover fill upload press wait scroll）
       [--page <pg>] [--dry-run] [--allow-publish] [--record] [--no-post-snapshot]
  learn --platform <p> --step <s> --selector <css>
       [--ref <r>] [--evidence <txt>] [--note <txt>] [--success=false]
  learned [--platform <p>] [--step <s>]    查询已学习规则
  takeover-start --account <id> [--note <txt>] [--page <pg>]
  takeover-stop --recording <id> [--reason <txt>]
  takeover-list [--limit <n>]
  takeover-get <recordingId>

通用参数：
  --base <url>     服务地址（默认 env AH_BASE / http://127.0.0.1:5178）
  --token <token>  调试 token（默认 env AH_AI_ASSIST_TOKEN）
  --help           显示本帮助

示例：
  node scripts/ai-assist-cli.js snapshot --account acc_example
  node scripts/ai-assist-cli.js act --account acc_example --dry-run --actions '[
    {"ref":"r1abc","type":"click"},
    {"selector":"input[type=file]","type":"upload","files":["E:/media/a.mp4"]}
  ]'
  node scripts/ai-assist-cli.js act --account acc_example --actions @actions.json
`;

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.flags.help = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { out.flags[key] = true; continue; }
      out.flags[key] = next;
      i++;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function readActions(raw) {
  if (raw == null || raw === true) return null;
  let text = String(raw);
  if (text === '-') {
    try { text = fs.readFileSync(0, 'utf8'); } catch (e) { text = ''; }
  } else if (text.startsWith('@')) {
    const file = path.resolve(text.slice(1));
    text = fs.readFileSync(file, 'utf8');
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : parsed.actions;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || '';
  if (!cmd || cmd === 'help' || args.flags.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const base = String(args.flags.base || process.env.AH_BASE || ('http://127.0.0.1:' + (process.env.AH_PORT || 5178))).replace(/\/+$/, '');
  const token = args.flags.token || process.env.AH_AI_ASSIST_TOKEN || '';
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-ai-assist-token'] = String(token);

  const request = async (method, urlPath, body) => {
    const res = await fetch(base + urlPath, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = { ok: false, error: '服务返回的不是 JSON：' + text.slice(0, 300) }; }
    return { status: res.status, json };
  };

  let result = null;
  if (cmd === 'sessions') {
    result = await request('GET', '/api/ai-assist/sessions' + (args.flags.all ? '?all=1' : ''));
  } else if (cmd === 'snapshot') {
    const accountId = args.flags.account;
    if (!accountId) throw new Error('snapshot 需要 --account');
    const qs = new URLSearchParams({ accountId: String(accountId) });
    if (args.flags.page) qs.set('pageId', String(args.flags.page));
    if (args.flags['include-hidden']) qs.set('includeHidden', '1');
    result = await request('GET', '/api/ai-assist/snapshot?' + qs.toString());
  } else if (cmd === 'act') {
    const accountId = args.flags.account;
    if (!accountId) throw new Error('act 需要 --account');
    const actions = readActions(args.flags.actions);
    if (!actions || !actions.length) throw new Error('act 需要 --actions（JSON 数组、@文件 或 - 从 stdin 读）');
    const body = {
      accountId: String(accountId),
      actions,
      dryRun: !!args.flags['dry-run'],
      allowPublish: !!args.flags['allow-publish'],
      record: !!args.flags.record,
      postSnapshot: !args.flags['no-post-snapshot'],
    };
    if (args.flags.page) body.pageId = String(args.flags.page);
    result = await request('POST', '/api/ai-assist/act', body);
  } else if (cmd === 'learn') {
    const body = {
      platform: args.flags.platform, step: args.flags.step, selector: args.flags.selector,
      ref: args.flags.ref || '', evidence: args.flags.evidence || '', note: args.flags.note || '',
      success: String(args.flags.success) !== 'false',
    };
    result = await request('POST', '/api/ai-assist/learn', body);
  } else if (cmd === 'learned') {
    const qs = new URLSearchParams();
    if (args.flags.platform) qs.set('platform', String(args.flags.platform));
    if (args.flags.step) qs.set('step', String(args.flags.step));
    result = await request('GET', '/api/ai-assist/learned' + (qs.toString() ? '?' + qs.toString() : ''));
  } else if (cmd === 'takeover-start') {
    if (!args.flags.account) throw new Error('takeover-start 需要 --account');
    const body = { accountId: String(args.flags.account), note: args.flags.note ? String(args.flags.note) : '' };
    if (args.flags.page) body.pageId = String(args.flags.page);
    result = await request('POST', '/api/ai-assist/takeover/start', body);
  } else if (cmd === 'takeover-stop') {
    const recordingId = args.flags.recording || args._[1];
    if (!recordingId) throw new Error('takeover-stop 需要 --recording <id>');
    result = await request('POST', '/api/ai-assist/takeover/stop', { recordingId: String(recordingId), reason: args.flags.reason ? String(args.flags.reason) : 'manual' });
  } else if (cmd === 'takeover-list') {
    const qs = args.flags.limit ? '?limit=' + encodeURIComponent(String(args.flags.limit)) : '';
    result = await request('GET', '/api/ai-assist/takeover' + qs);
  } else if (cmd === 'takeover-get') {
    const id = args._[1] || args.flags.recording;
    if (!id) throw new Error('takeover-get 需要 <recordingId>');
    result = await request('GET', '/api/ai-assist/takeover/' + encodeURIComponent(String(id)));
  } else if (cmd === 'health') {
    result = await request('GET', '/api/ai-assist/health');
  } else {
    throw new Error('未知命令：' + cmd + '（运行 --help 查看用法）');
  }

  if (!result.json) {
    process.stdout.write(JSON.stringify({ ok: false, error: '空响应', status: result.status }) + '\n');
    return 1;
  }
  process.stdout.write(JSON.stringify(result.json, null, 2) + '\n');
  return result.json.ok === false || result.status >= 400 ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }).catch((e) => {
  process.stdout.write(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }, null, 2) + '\n');
  process.exitCode = 1;
});
