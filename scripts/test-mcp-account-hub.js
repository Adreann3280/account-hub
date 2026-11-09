'use strict';
/**
 * MCP server 自检（真实 stdio，不 mock）
 *
 * 守住五件事：
 *   1. 协议层能跑通：initialize / tools/list / ping(id=0) 都是合法单行 JSON-RPC；
 *   2. 工具清单与约定完全一致（13 个，名字一个字都不能差）；
 *   3. **所有工具的成功返回都必须是合法 JSON**（真服务逐个真调）：
 *      截断说明只能出现在 JSON 字段里（truncNote / truncatedBySize），绝不能拼在 JSON 外面——
 *      packList 曾经拼过「…(已截断，共 N 条)」，ah_list_contents limit=500 实测 8283 字符、
 *      JSON.parse 在 position 8268 失败。第 2 段还会把 MAX_TEXT 调小强制走一遍截断路径；
 *   4. 写工具的安全闸门**在 MCP 层就拦住**，没有 confirm 时一个 HTTP 请求都不发。
 *      第 4 条用一个"连接必被拒"的 AH_BASE_URL 子进程验证：如果实现先发请求，
 *      回来的会是"服务未启动"，而实测回来的是"需要显式确认"—— 证明请求确实没发出去。
 *
 * 用法：node scripts/test-mcp-account-hub.js
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'mcp', 'account-hub-mcp.js');
const REQUEST_TIMEOUT_MS = 30000;
// 强制截断用的预算：改在系统临时目录的副本里，项目文件一个字都不动
const TRUNCATED_MAX_TEXT = 1500;

/* ---------------- 结果计数（PASS / SKIP 不许互相伪装） ---------------- */

const counters = { pass: 0, skip: 0, warn: 0 };

function logPass(message) {
  counters.pass += 1;
  console.log('PASS: ' + message);
}

/** 跳过不是 PASS：计数器单独记，结尾 SUMMARY 里必须看得见 */
function logSkip(message) {
  counters.skip += 1;
  counters.warn += 1;
  console.log('SKIP: ' + message);
}

/**
 * 干跑用的样例素材：先找约定的 data/samples/test-vertical.mp4，
 * 找不到就在 data/samples/ 下退而求其次挑任意 ≤20MB 的 mp4/jpg/png。
 * 都找不到返回空串（调用方必须显式 SKIP，不许静默跳过）。
 * data/ 在 .gitignore 里，换机 / 清缓存后必然走这条分支。
 */
const SAMPLE_DIR = path.join(ROOT, 'data', 'samples');
const SAMPLE_MAX_BYTES = 20 * 1024 * 1024;
const SAMPLE_EXTS = ['.mp4', '.jpg', '.png'];

function findSampleMaterial() {
  const preferred = path.join(SAMPLE_DIR, 'test-vertical.mp4');
  try {
    if (fs.statSync(preferred).isFile()) return preferred;
  } catch (error) { /* 不存在就继续找替代品 */ }
  let entries = [];
  try {
    entries = fs.readdirSync(SAMPLE_DIR, { withFileTypes: true });
  } catch (error) {
    return '';
  }
  const candidates = entries
    .filter((entry) => entry.isFile() && SAMPLE_EXTS.includes(path.extname(entry.name).toLowerCase()))
    .map((entry) => path.join(SAMPLE_DIR, entry.name))
    .filter((file) => {
      try { return fs.statSync(file).size <= SAMPLE_MAX_BYTES; } catch (error) { return false; }
    })
    .sort();
  return candidates.length ? candidates[0] : '';
}

const EXPECTED_TOOLS = [
  'ah_status',
  'ah_list_platforms',
  'ah_list_accounts',
  'ah_account_detail',
  'ah_list_contents',
  'ah_list_inbox',
  'ah_list_jobs',
  'ah_job_status',
  'ah_account_watch',
  'ah_risk_status',
  'ah_distribute_preview',
  'ah_distribute_run',
  'ah_xccqc_list',
];

/* ---------------- 极简 stdio 客户端 ---------------- */

function waitExit(child, ms) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    let done = false;
    const finish = (code) => { if (!done) { done = true; resolve(code); } };
    child.once('exit', (code) => finish(code));
    const timer = setTimeout(() => finish(null), ms);
    if (timer.unref) timer.unref();
  });
}

class McpClient {
  constructor(extraEnv, entry) {
    this.entry = entry || ENTRY;
    this.child = spawn(process.execPath, [this.entry], {
      cwd: ROOT,
      env: Object.assign({}, process.env, extraEnv || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutLines = [];
    this.invalidLines = [];
    this.stderrText = '';
    this.buffer = '';
    this.closed = false;

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => { this.stderrText += chunk; });
    this.child.on('exit', (code) => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error('MCP 子进程已退出（code=' + code + '），未收到 id=' + entry.id + ' 的响应'));
      }
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      this.stdoutLines.push(line);
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        // stdout 只能有合法 JSON-RPC。这里不能 throw（会从 data 事件里炸掉测试进程），
        // 先记下来，最后由断言报出来。
        this.invalidLines.push(line);
        continue;
      }
      if (message && Object.prototype.hasOwnProperty.call(message, 'id') && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        entry.resolve(message);
      }
    }
  }

  sendRaw(text) {
    this.child.stdin.write(text + '\n');
  }

  request(method, params, id) {
    const useId = id === undefined ? this.nextId++ : id;
    const payload = { jsonrpc: '2.0', id: useId, method };
    if (params !== undefined) payload.params = params;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(useId);
        reject(new Error('等待 ' + method + '（id=' + useId + '）响应超时'));
      }, REQUEST_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      this.pending.set(useId, { resolve, reject, timer, id: useId });
    });
    this.sendRaw(JSON.stringify(payload));
    return promise;
  }

  notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.sendRaw(JSON.stringify(payload));
  }

  async callTool(name, args) {
    const response = await this.request('tools/call', { name, arguments: args || {} });
    assert.ok(response.result, 'tools/call ' + name + ' 应有 result，实际：' + JSON.stringify(response).slice(0, 300));
    assert.ok(Array.isArray(response.result.content) && response.result.content.length,
      'tools/call ' + name + ' 的 result.content 必须是非空数组');
    const text = response.result.content[0].text;
    assert.equal(typeof text, 'string', 'tools/call ' + name + ' 的 content[0].text 必须是字符串');
    return { text, isError: response.result.isError === true, raw: response.result };
  }

  async close() {
    if (this.closed) return this.child.exitCode;
    this.closed = true;
    this.child.stdin.end();
    let code = await waitExit(this.child, 5000);
    if (code === null) {
      this.child.kill('SIGTERM');
      code = await waitExit(this.child, 3000);
    }
    if (code === null) {
      this.child.kill('SIGKILL');
      code = await waitExit(this.child, 2000);
    }
    return code;
  }
}

function parseToolJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(label + ' 的返回不是 JSON：' + text.slice(0, 400));
  }
}

/**
 * 截断字段自洽性（防回退断言）：列表类返回里 returned / <key>Shown 必须等于数组实际长度，
 * truncated 必须等于 returned < total，被截断了就一定要有 truncNote。
 * 这条守的是"ah_account_detail 返回 returned=200 / truncated=false 但 items.length=1"那类矛盾。
 */
function assertListShape(label, holder, arrayKey) {
  const arr = holder[arrayKey];
  if (!Array.isArray(arr)) return;
  const where = label + '.' + arrayKey;
  if (holder.returned !== undefined) {
    assert.equal(holder.returned, arr.length, where + '：returned 必须等于实际条数（' + holder.returned + ' vs ' + arr.length + '）');
  }
  if (holder[arrayKey + 'Shown'] !== undefined) {
    assert.equal(holder[arrayKey + 'Shown'], arr.length, where + '：' + arrayKey + 'Shown 必须等于实际条数');
  }
  if (holder[arrayKey + 'Total'] !== undefined) {
    assert.ok(holder[arrayKey + 'Shown'] <= holder[arrayKey + 'Total'],
      where + '：' + arrayKey + 'Shown(' + holder[arrayKey + 'Shown'] + ') 不能大于 ' + arrayKey + 'Total(' + holder[arrayKey + 'Total'] + ')');
  }
  if (holder.truncated !== undefined && Number.isFinite(holder.total)) {
    assert.equal(holder.truncated, arr.length < holder.total,
      where + '：truncated 必须等于 returned(' + arr.length + ') < total(' + holder.total + ')，实际 ' + holder.truncated);
  }
  if (holder.truncated === true) {
    assert.equal(holder[arrayKey + 'Shown'], arr.length,
      where + '：truncated=true 时必须带 ' + arrayKey + 'Shown 且等于实际条数');
    assert.ok(Number.isFinite(holder[arrayKey + 'Total']),
      where + '：truncated=true 时必须带 ' + arrayKey + 'Total');
    // 「共 N 条」后面允许跟口径后缀（如「（服务端上限 200）」），但主体必须是人话说明
    assert.match(String(holder.truncNote || ''), /^已截断，仅返回前 \d+ 条，共 \d+ 条(（[^）]+）)?$/,
      where + '：truncated=true 时必须带人话 truncNote，实际 ' + JSON.stringify(holder.truncNote));
  }
}

/** 调一个工具并断言：不报错 + text 是合法 JSON + 截断字段自洽 */
async function callJson(client, name, args) {
  const result = await client.callTool(name, args);
  assert.equal(result.isError, false, name + ' 不应报错：' + result.text.slice(0, 300));
  const body = parseToolJson(result.text, name);
  assert.ok(body && typeof body === 'object' && !Array.isArray(body), name + ' 的返回必须是 JSON 对象');
  assertListShape(name, body, 'items');
  if (body.contents) assertListShape(name + '.contents', body.contents, 'items');
  return { body, text: result.text };
}

/* ---------------- 用例 ---------------- */

async function main() {
  /* 1) 协议层 + 只读工具（真实服务） */
  const client = new McpClient();
  try {
    /* 1.1 initialize */
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-mcp-account-hub', version: '1.0.0' },
    });
    assert.ok(init.result, 'initialize 必须返回 result，实际：' + JSON.stringify(init).slice(0, 300));
    assert.equal(init.result.serverInfo.name, 'account-hub', 'initialize.serverInfo.name 必须是 account-hub');
    assert.equal(typeof init.result.serverInfo.version, 'string', 'initialize.serverInfo.version 必须是字符串');
    assert.ok(init.result.capabilities && init.result.capabilities.tools, 'initialize.capabilities.tools 必须存在');
    // 客户端请求的是服务端支持列表里的版本 → 原样回显（不在列表里的版本不回显，见下面两行）
    assert.equal(init.result.protocolVersion, '2024-11-05', '客户端请求 2024-11-05（受支持）时必须原样回显');
    logPass('initialize 返回 serverInfo/capabilities/protocolVersion');

    client.notify('notifications/initialized', {});
    // 不在支持列表里的 protocolVersion 不许原样回显（服务端只能宣称自己支持的版本）
    const init2 = await client.request('initialize', { protocolVersion: '2025-06-18' }, 9001);
    assert.equal(init2.result.protocolVersion, '2025-06-30',
      '未知 protocolVersion 必须回落到 2025-06-30，实际：' + JSON.stringify(init2.result.protocolVersion));
    const init3 = await client.request('initialize', { protocolVersion: '1.0' }, 9003);
    assert.equal(init3.result.protocolVersion, '2025-06-30',
      '乱填的 protocolVersion（"1.0"）也必须回落到 2025-06-30，实际：' + JSON.stringify(init3.result.protocolVersion));
    logPass('未知/非法 protocolVersion 回落到 2025-06-30');

    /* 1.2 ping（id=0 也要回） */
    const ping = await client.request('ping', undefined, 0);
    assert.equal(ping.id, 0, 'ping 的响应 id 必须是 0（不能用 if (id) 判断）');
    assert.deepEqual(ping.result, {}, 'ping 必须返回空对象');
    logPass('ping 响应 id=0 且 result 为 {}');

    /* 1.3 未知 method → -32601 */
    const unknown = await client.request('definitely/not/a/method');
    assert.ok(unknown.error, '未知 method 必须返回 JSON-RPC error');
    assert.equal(unknown.error.code, -32601, '未知 method 的错误码必须是 -32601');
    logPass('未知 method 返回 -32601');

    /* 1.4 坏行不 crash */
    client.sendRaw('{"jsonrpc": "2.0", id: this-is-not-json}');
    const afterBad = await client.request('ping', undefined, 9002);
    assert.equal(afterBad.id, 9002, '坏行之后服务必须继续工作');
    logPass('非法 JSON 行被忽略且进程存活');

    /* 1.5 tools/list */
    const list = await client.request('tools/list', {});
    const tools = list.result && Array.isArray(list.result.tools) ? list.result.tools : [];
    const names = tools.map((t) => t.name);
    assert.equal(names.length, 13, 'tools/list 必须恰好 13 个工具，实际 ' + names.length + '：' + names.join(','));
    assert.deepEqual(names.slice().sort(), EXPECTED_TOOLS.slice().sort(),
      '工具名单与约定不一致。实际：' + names.join(','));
    for (const tool of tools) {
      assert.ok(tool.description && tool.description.length > 10, tool.name + ' 缺少有意义的 description');
      assert.ok(tool.inputSchema && tool.inputSchema.type === 'object', tool.name + ' 的 inputSchema 必须是 object');
    }
    logPass('tools/list 恰好 13 个工具且名字全部匹配');

    /* 1.6 ah_status 必须命中真实服务 */
    const status = await client.callTool('ah_status', {});
    assert.equal(status.isError, false, 'ah_status 不应报错：' + status.text);
    const statusBody = parseToolJson(status.text, 'ah_status');
    assert.equal(statusBody.ok, true, 'ah_status 的 ok 必须是 true');
    assert.equal(statusBody.online, true, 'ah_status 的 online 必须是 true（说明本地服务在跑）');
    assert.ok(statusBody.platformCount > 0, 'ah_status 应带平台数量');
    logPass('ah_status online=true（platformCount=' + statusBody.platformCount +
      '，version=' + statusBody.version + '）');

    /* 1.7 ah_list_accounts 必须返回非空数组 */
    const accounts = await client.callTool('ah_list_accounts', { limit: 5 });
    assert.equal(accounts.isError, false, 'ah_list_accounts 不应报错：' + accounts.text);
    const accountsBody = parseToolJson(accounts.text, 'ah_list_accounts');
    assert.ok(Array.isArray(accountsBody.items), 'ah_list_accounts.items 必须是数组');
    assert.ok(accountsBody.items.length > 0, 'ah_list_accounts 至少应返回 1 个账号（当前 0 条）');
    assert.ok(accountsBody.items.length <= 5, 'limit=5 时不应返回超过 5 条');
    for (const account of accountsBody.items) {
      assert.ok(account.id, '账号条目必须有 id');
      assert.equal(account.cookie, undefined, '账号条目不能带 cookie');
      assert.equal(account.fingerprint, undefined, '账号条目不能带 fingerprint');
      assert.equal(account.session, undefined, '账号条目不能带 session');
    }
    logPass('ah_list_accounts 返回 ' + accountsBody.items.length + ' 条（共 ' +
      accountsBody.total + ' 个账号，已脱敏）');

    /* 1.8 全部工具的真调返回都必须是合法 JSON —— 防回退的核心断言
     *
     * 老 bug：packList 在 JSON.stringify 之后往尾部拼「…(已截断，共 N 条)」，
     * ah_list_contents limit=500 实测 8283 字符、JSON.parse 在 position 8268 失败。
     * 现在截断信息只允许出现在字段里（truncNote / truncatedBySize / <key>Shown/<key>Total），
     * 所以这里对每个工具都真的调一次、真的 parse 一次。
     */
    const accountsAll = await callJson(client, 'ah_list_accounts', { limit: 200 });
    const jobsAll = await callJson(client, 'ah_list_jobs', {});
    const platformsAll = await callJson(client, 'ah_list_platforms', {});
    assert.ok(platformsAll.body.items.length > 0, 'ah_list_platforms 至少应返回 1 个平台');

    // ah_account_detail：优先挑"有作品"的账号，把 contents 的截断路径真走一遍
    const detailCandidates = accountsAll.body.items
      .filter((a) => a.works > 0)
      .sort((a, b) => b.works - a.works)
      .slice(0, 3)
      .concat(accountsAll.body.items.slice(0, 1));
    let detailBody = null;
    let detailAccountId = '';
    for (const account of detailCandidates) {
      const detail = await callJson(client, 'ah_account_detail', { accountId: account.id, contentsLimit: 200 });
      detailBody = detail.body;
      detailAccountId = account.id;
      if (detailBody.contents && detailBody.contents.items.length > 0) break;
    }
    assert.ok(detailBody && detailBody.contents, 'ah_account_detail 必须返回 contents');
    assert.equal(detailBody.contents.items.length > 0, true,
      'ah_account_detail 拿不到任何作品（测不出 contents 截断路径）：accountId=' + detailAccountId);

    /* 必修：因 contentsLimit 截断时也必须带 truncNote + itemsShown/itemsTotal。
     * 老缺口：contentsLimit=200 的响应往往大到走体积兜底，truncNote 是被 fitJson 顺手补的；
     * 传小 limit（5）根本超不了预算，于是 truncated=true 却没有 truncNote —— 没有任何断言守它。
     * 这里专门挑 works > 5 的账号，只给 5 条，把"因 limit 截断"这条路径钉死。
     */
    let limitedBody = null;
    let limitedAccountId = '';
    for (const account of detailCandidates) {
      const detail = await callJson(client, 'ah_account_detail', { accountId: account.id, contentsLimit: 5 });
      if (detail.body.contents && Number(detail.body.contents.total) > 5) {
        limitedBody = detail.body;
        limitedAccountId = account.id;
        break;
      }
    }
    assert.ok(limitedBody, '没有找到作品数 > 5 的账号，测不出 contentsLimit 截断路径：' +
      detailCandidates.map((a) => a.id + '(works=' + a.works + ')').join(', '));
    const limited = limitedBody.contents;
    assert.equal(limited.items.length, 5, 'contentsLimit=5 必须只返回 5 条，实际 ' + limited.items.length +
      '（accountId=' + limitedAccountId + '）');
    assert.equal(limited.returned, limited.items.length, 'contentsLimit=5：returned(' + limited.returned +
      ') 必须等于实际条数(' + limited.items.length + ')');
    assert.equal(limited.truncated, true, 'contentsLimit=5 且 total>5 时 truncated 必须为 true，实际 ' + limited.truncated);
    assert.ok(String(limited.truncNote || '').length > 0,
      'contentsLimit=5 因 limit 截断时也必须带 truncNote（老缺口就是这样漏掉的），实际 ' + JSON.stringify(limited.truncNote));
    assert.equal(limited.itemsShown, limited.items.length, 'contentsLimit=5：itemsShown(' + limited.itemsShown +
      ') 必须等于实际条数(' + limited.items.length + ')');
    assert.ok(Number.isFinite(limited.itemsTotal) && limited.itemsTotal >= limited.items.length,
      'contentsLimit=5：itemsTotal(' + limited.itemsTotal + ') 必须是真实总条数');

    const contentsAll = await callJson(client, 'ah_list_contents', { limit: 500 });
    assert.ok(contentsAll.text.length <= 12000 + 600,
      'ah_list_contents limit=500 必须被压在 MAX_TEXT 预算内，实际 ' + contentsAll.text.length + ' 字符');
    // ah_list_inbox 的 limit 上限是 200（intArg 夹紧），这里故意传 500 一起验夹紧后仍合法
    const inboxAll = await callJson(client, 'ah_list_inbox', { limit: 500 });
    assert.ok(inboxAll.body.items.length <= 200, 'ah_list_inbox 的 limit 应被夹到 200，实际 ' + inboxAll.body.items.length);

    const firstJob = jobsAll.body.items.find((j) => j.status === 'finished') || jobsAll.body.items[0];
    assert.ok(firstJob && firstJob.id, 'ah_list_jobs 至少要返回 1 个任务，才测得了 ah_job_status');
    const jobStatus = await callJson(client, 'ah_job_status', { jobId: firstJob.id });
    assert.ok(jobStatus.body.job && jobStatus.body.job.id === firstJob.id, 'ah_job_status 必须回同一个 jobId');

    await callJson(client, 'ah_account_watch', {});
    await callJson(client, 'ah_risk_status', {});
    for (const kind of ['live', 'video', 'news']) await callJson(client, 'ah_xccqc_list', { kind });

    // ah_distribute_preview：只读干跑（绝不调 ah_distribute_run）。有样例素材就真跑一次。
    // 素材缺失时**不许静默跳过**：data/ 在 .gitignore 里，换机/清缓存后必然走到这里，
    // 早先 if (existsSync) 把整段包住，结果是 exit 0 全 PASS 但 ah_distribute_preview 一次都没被调用。
    const sampleVideo = findSampleMaterial();
    let previewText = '';
    let previewRan = false;
    if (sampleVideo) {
      const target = accountsAll.body.items.find((a) => a.loginState === 'logged_in') || accountsAll.body.items[0];
      const preview = await callJson(client, 'ah_distribute_preview', {
        accountIds: [target.id],
        contentType: 'video',
        title: '干跑自检（不发布）',
        desc: '干跑自检：只预览，不创建任务',
        videoPath: sampleVideo,
      });
      assert.equal(preview.body.dryRun, true, 'ah_distribute_preview 必须回 dryRun:true');
      assert.ok(Array.isArray(preview.body.items) && preview.body.items.length === 1,
        'ah_distribute_preview 应对 1 个目标账号回 1 条预演结果');
      previewRan = true;
      previewText = ' len=' + preview.text.length + (path.basename(sampleVideo) === 'test-vertical.mp4'
        ? '' : '(' + path.basename(sampleVideo) + ')');
    } else {
      logSkip('未找到样例素材，ah_distribute_preview 未验证（请放置 data/samples/test-vertical.mp4）');
    }
    logPass('工具真调返回全部 JSON.parse 通过且截断字段自洽（accounts ' + accountsAll.body.items.length +
      ' / contents ' + contentsAll.body.items.length + '(' + contentsAll.text.length + ' 字符)' +
      ' / detail.contents ' + detailBody.contents.items.length +
      ' / detail.contents(limit=5) ' + limited.items.length + ' truncated=' + limited.truncated +
      ' / inbox ' + inboxAll.body.items.length +
      ' / jobs ' + jobsAll.body.items.length + ' / xccqc×3 / preview' +
      (previewRan ? previewText : '(SKIP，见上)') + '）');

    // stdout 干净性：每行都必须是 JSON-RPC 2.0，否则客户端解析器会崩
    assert.deepEqual(client.invalidLines, [],
      'stdout 出现非 JSON 行（会污染 MCP 帧）：' + client.invalidLines.slice(0, 2).join(' | '));
    for (const line of client.stdoutLines) {
      const message = JSON.parse(line);
      assert.equal(message.jsonrpc, '2.0', 'stdout 每行都必须是 jsonrpc 2.0：' + line.slice(0, 200));
    }
    logPass('stdout 全部为合法单行 JSON-RPC（共 ' + client.stdoutLines.length + ' 行）');
  } finally {
    const code = await client.close();
    assert.equal(code, 0, 'MCP 进程在 stdin 关闭后应正常退出 0，实际 ' + code);
    if (client.stderrText.trim()) assert.ok(!/未捕获异常|unhandledRejection/i.test(client.stderrText),
      'stderr 出现未捕获异常：' + client.stderrText.slice(0, 400));
  }
  logPass('stdin 关闭后子进程正常退出 0');

  /* 2) 强制截断：把 MAX_TEXT 调小，逼所有列表工具走体积兜底路径
   *
   * 做法：把 mcp/ 复制到系统临时目录，只在**副本**里改 `const MAX_TEXT = ...;`，
   * 项目文件一个字都不动。这一步专门盯着"截断之后还得是合法 JSON"——
   * 大列表在真实服务上不一定每次都超预算，靠正常用例守不住这条回退。
   */
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-mcp-trunc-'));
  let trunc = null;
  try {
    const tmpMcp = path.join(tmpRoot, 'mcp');
    fs.cpSync(path.join(ROOT, 'mcp'), tmpMcp, { recursive: true });
    const tmpTools = path.join(tmpMcp, 'lib', 'tools.js');
    const original = fs.readFileSync(tmpTools, 'utf8');
    const patched = original.replace(/^const MAX_TEXT = \d+;$/m, 'const MAX_TEXT = ' + TRUNCATED_MAX_TEXT + ';');
    assert.notEqual(patched, original,
      '没能在临时副本里改写 MAX_TEXT（mcp/lib/tools.js 的常量声明被改名了？这条断言就是防它悄悄失效）');
    fs.writeFileSync(tmpTools, patched);

    trunc = new McpClient({}, path.join(tmpMcp, 'account-hub-mcp.js'));
    const big = await callJson(trunc, 'ah_list_contents', { limit: 500 });
    assert.equal(big.body.truncatedBySize, true,
      'MAX_TEXT=' + TRUNCATED_MAX_TEXT + ' 时必须走体积兜底（truncatedBySize:true），实际：' + big.text.slice(0, 300));
    assert.ok(big.text.length <= TRUNCATED_MAX_TEXT + 400,
      '截断后文本长度应进预算（≤' + (TRUNCATED_MAX_TEXT + 400) + '），实际 ' + big.text.length);
    assert.ok(big.body.items.length > 0, '对半砍之后不该把 items 砍成 0（1500 预算至少塞得下 1 条）');
    assert.ok(big.body.itemsShown < big.body.itemsTotal,
      'itemsShown(' + big.body.itemsShown + ') 必须小于 itemsTotal(' + big.body.itemsTotal + ')');
    assert.equal(big.body.truncated, true, '被体积砍过之后 truncated 必须为 true');

    const jobsTrunc = await callJson(trunc, 'ah_list_jobs', {});
    assert.equal(jobsTrunc.body.truncatedBySize, true,
      'ah_list_jobs 同样要能安全截断，实际：' + jobsTrunc.text.slice(0, 300));
    assert.ok(jobsTrunc.text.length <= TRUNCATED_MAX_TEXT + 400,
      'ah_list_jobs 截断后长度应进预算，实际 ' + jobsTrunc.text.length);

    const accountsTrunc = await callJson(trunc, 'ah_list_accounts', { limit: 200 });
    assert.equal(accountsTrunc.body.truncatedBySize, true, 'ah_list_accounts limit=200 也要能安全截断');

    logPass('MAX_TEXT=' + TRUNCATED_MAX_TEXT + ' 强制截断后仍为合法 JSON（contents ' +
      big.body.items.length + '/' + big.body.itemsTotal + ' 条、' + big.text.length + ' 字符；jobs ' +
      jobsTrunc.body.items.length + '/' + jobsTrunc.body.itemsTotal + ' 条；accounts ' +
      accountsTrunc.body.items.length + '/' + accountsTrunc.body.itemsTotal + ' 条）');
    console.log('  截断后的尾部：' + big.text.slice(-160));
  } finally {
    if (trunc) {
      const code = await trunc.close();
      assert.equal(code, 0, '临时副本的 MCP 进程也应正常退出 0，实际 ' + code);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  /* 3) 写工具闸门：用"连接必被拒"的 base，证明没发 HTTP 就拦住了 */
  const guarded = new McpClient({ AH_BASE_URL: 'http://127.0.0.1:9' });
  try {
    const noConfirm = await guarded.callTool('ah_distribute_run', {
      accountIds: ['acc_test_only_not_real'],
      contentType: 'video',
      title: '不该发出去的测试',
    });
    assert.equal(noConfirm.isError, true, '缺 confirm 时 ah_distribute_run 必须返回 isError=true');
    assert.match(noConfirm.text, /确认/, '缺 confirm 时应解释"需要显式确认"，实际：' + noConfirm.text);
    assert.ok(!/服务未启动|拒绝连接/.test(noConfirm.text),
      '缺 confirm 时不应已经发过 HTTP 请求（却收到了连接错误）：' + noConfirm.text);
    logPass('ah_distribute_run 缺 confirm 被拒且未发起 HTTP 请求');

    const submitNoLiteral = await guarded.callTool('ah_distribute_run', {
      accountIds: ['acc_test_only_not_real'],
      mode: 'submit',
      confirm: true,
      contentType: 'video',
      title: '不该发出去的测试',
    });
    assert.equal(submitNoLiteral.isError, true, 'mode=submit 且 confirm 不是 "PUBLISH" 时必须拒绝');
    assert.match(submitNoLiteral.text, /PUBLISH/, 'submit 模式应提示 confirm 必须是字符串 "PUBLISH"');
    assert.ok(!/服务未启动|拒绝连接/.test(submitNoLiteral.text), 'submit 闸门也必须在发请求之前');
    logPass('mode=submit 未逐字确认 "PUBLISH" 被拒且未发起 HTTP 请求');

    const badMode = await guarded.callTool('ah_distribute_run', {
      accountIds: ['acc_test_only_not_real'],
      mode: 'nuke',
      confirm: true,
    });
    assert.equal(badMode.isError, true, '非法 mode 必须被拒');
    assert.match(badMode.text, /preview|fill|submit/, '非法 mode 应列出可选值');
    logPass('非法 mode 被拒');

    const emptyIds = await guarded.callTool('ah_distribute_run', { accountIds: [], confirm: true });
    assert.equal(emptyIds.isError, true, 'accountIds 为空必须被拒');
    logPass('空 accountIds 被拒');
  } finally {
    const code = await guarded.close();
    assert.equal(code, 0, '第二个 MCP 进程也应正常退出 0，实际 ' + code);
  }

  console.log('\nOK');
  // 汇总行：SKIP 不许伪装成 PASS，结尾一眼能看出有没有漏验的项
  console.log('SUMMARY: pass=' + counters.pass + ' skip=' + counters.skip);
  if (counters.warn) {
    console.log('WARN: ' + counters.warn + ' 项未验证（见上面的 SKIP 行），本次 exit 0 但结论不完整');
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('FAIL:', error && error.message);
  if (error && error.stack) console.error(error.stack.split('\n').slice(0, 12).join('\n'));
  if (error && error.actual !== undefined) {
    console.error('  期望:', JSON.stringify(error.expected));
    console.error('  实际:', JSON.stringify(error.actual));
  }
  process.exit(1);
});
