'use strict';
/**
 * Photoshop 图层 MCP 工具自检（不启真实 account-hub，不需要 Photoshop，也不起子进程）
 *
 * 做法：本地起一个 stub HTTP server 冒充 account-hub 的 /api/ps/*，然后**直接驱动
 * mcp/lib/tools.js 里的 handler**（等价于 mcp/account-hub-mcp.js 的 tools/call 分支：
 * 它只做「调 handler → 把字符串包成 content[0].text → 抛异常时按 describeError 加 [CODE] 前缀」）。
 * 这样一次覆盖三层：
 *   1. 注册表：TOOLS 恰好 18 个、键形如 { name, description, inputSchema, handler }、
 *      6 个 ah_ps_* 的 inputSchema 合法（type/properties/required/additionalProperties/enum 自洽）；
 *   2. handler：默认值（document=0 / fit=cover / format=png）、参数校验（坐标二选一、缺 layer、
 *      fit/format/width 非法）、成功返回的字段裁剪（**inspect 绝不带 imageUrl**）；
 *   3. 安全闸门与错误映射：缺 confirm / confirm:false 时 stub **一个请求都收不到**；
 *      {ok:false,code,error} 变成「[PS_LAYER_NOT_FOUND] 中文原因」而不是裸 HTTP 状态。
 *
 * 另外单独守住 ah_ps_status 的降级：服务端回 200+available:false 与直接 503 PS_UNAVAILABLE
 * 两种都要变成「状态」而不是「工具失败」—— 用户得看见"请先手动打开 Photoshop"。
 *
 * 用法：node scripts/test-mcp-ps-tools.js
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
// tools.js 要等 stub 起来、AH_BASE_URL 设好之后再 require：http-client 的 BASE_URL 是
// 模块加载时求值的常量，先加载就会把请求发去 127.0.0.1:5178（真服务），测试就不再隔离。
let TOOLS = [];
let ToolError = null;
let MAX_TEXT = 0;

const NEW_TOOLS = [
  'ah_ps_status',
  'ah_ps_inspect',
  'ah_ps_replace_layer',
  'ah_ps_move_layer',
  'ah_ps_export',
  'ah_ps_templates',
];
const EXISTING_TOOLS = [
  'ah_status',
  'ah_list_platforms',
  'ah_list_accounts',
  'ah_account_detail',
  'ah_list_contents',
  'ah_list_jobs',
  'ah_job_status',
  'ah_account_watch',
  'ah_risk_status',
  'ah_distribute_preview',
  'ah_distribute_run',
  'ah_xccqc_list',
];
const WRITE_TOOLS = ['ah_ps_replace_layer', 'ah_ps_move_layer', 'ah_ps_export'];
const READ_TOOLS = ['ah_ps_status', 'ah_ps_inspect', 'ah_ps_templates'];
const EXPECTED_REQUIRED = {
  ah_ps_status: [],
  ah_ps_inspect: [],
  ah_ps_templates: [],
  ah_ps_replace_layer: ['layer', 'imagePath', 'confirm'],
  ah_ps_move_layer: ['layer', 'confirm'],
  ah_ps_export: ['confirm'],
};

const counters = { pass: 0, skip: 0 };

function logPass(message) {
  counters.pass += 1;
  console.log('PASS: ' + message);
}

const byName = new Map(); // main() 里 require 到 TOOLS 之后填充

/* ---------------- 直接驱动 handler（模拟 mcp/account-hub-mcp.js 的 tools/call） ---------------- */

/** 与 mcp/account-hub-mcp.js 的 describeError 同构：有 code 就加 "[CODE] " 前缀 */
function describeToolError(error) {
  const code = typeof error.code === 'string' ? error.code : '';
  return { code, text: (code ? '[' + code + '] ' : '') + String(error.message || error) };
}

/**
 * 调一个工具。成功返回 handler 给的字符串（MCP 侧包成 content[0].text）；
 * 失败必须抛 ToolError —— 入口层只把 Error 映射成 isError:true，不是 ToolError 说明实现跑偏了。
 */
async function callTool(name, args) {
  const tool = byName.get(name);
  assert.ok(tool, 'TOOLS 里没有 ' + name);
  try {
    const text = await tool.handler(args || {});
    assert.equal(typeof text, 'string', name + ' 的 handler 必须返回字符串（MCP 侧要包成 content[0].text）');
    return { text, isError: false, code: '' };
  } catch (error) {
    assert.ok(error instanceof ToolError, name + ' 失败时必须抛 ToolError，实际 ' + (error && error.name) + '：' + (error && error.message));
    const described = describeToolError(error);
    return { text: described.text, isError: true, code: described.code };
  }
}

/** 成功返回必须是合法 JSON（项目不变式：截断说明只能出现在字段里，不能拼在 JSON 外面） */
async function callJson(name, args) {
  const result = await callTool(name, args);
  assert.equal(result.isError, false, name + ' 不应报错，实际：' + result.text.slice(0, 500));
  assert.equal(result.text.includes('\n'), false, name + ' 的成功返回必须是紧凑单行 JSON：' + result.text.slice(0, 300));
  try {
    return JSON.parse(result.text);
  } catch (error) {
    throw new Error(name + ' 的返回不是合法 JSON：' + result.text.slice(0, 500));
  }
}

/** 失败必须走错误分支，文本以 [错误码] 开头并匹配预期片段 */
async function callError(name, args, pattern, expectedCode) {
  const result = await callTool(name, args);
  assert.equal(result.isError, true, name + ' 应当报错，实际返回：' + result.text.slice(0, 500));
  assert.match(result.text, /^\[[A-Z0-9_]+\]/, name + ' 的错误文本必须以 [错误码] 开头，实际：' + result.text);
  if (expectedCode) {
    assert.equal(result.code, expectedCode, name + ' 的错误码应为 ' + expectedCode + '，实际 ' + result.code);
  }
  if (pattern) {
    assert.match(result.text, pattern, name + ' 的错误文本应匹配 ' + pattern + '，实际：' + result.text);
  }
  return result.text;
}

/**
 * 本地 JSON Schema 自检：只校验本项目实际用到的子集，够挡住"随手写坏一个字段"。
 * strict=true 时额外要求每个参数都有像样的中文描述（只对新增的 6 个 PS 工具强制：
 * 老工具里有些 one-liner 描述，不为它们改历史代码）。
 */
function assertSchema(label, schema, strict) {
  assert.ok(schema && typeof schema === 'object', label + ' 必须有 inputSchema');
  assert.equal(schema.type, 'object', label + '.inputSchema.type 必须是 object');
  assert.ok(schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties),
    label + '.inputSchema.properties 必须是对象');
  assert.equal(schema.additionalProperties, false, label + ' 必须显式 additionalProperties:false');
  if (schema.required !== undefined) {
    assert.ok(Array.isArray(schema.required), label + '.required 必须是数组');
    assert.equal(new Set(schema.required).size, schema.required.length, label + '.required 不能有重复项');
    for (const key of schema.required) {
      assert.ok(Object.prototype.hasOwnProperty.call(schema.properties, key),
        label + '.required 里的 ' + key + ' 不在 properties 里');
    }
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    assert.ok(prop && typeof prop === 'object', label + '.' + key + ' 必须是对象');
    if (prop.type === undefined) {
      // 老工具里有联类型（ah_distribute_run.confirm 是 boolean|string 的 anyOf），允许，但分支必须合法
      assert.ok(Array.isArray(prop.anyOf) && prop.anyOf.length > 0,
        label + '.' + key + ' 必须有 type，或至少给 anyOf');
      for (const branch of prop.anyOf) {
        assert.ok(branch && ['string', 'number', 'boolean', 'object', 'array'].includes(branch.type),
          label + '.' + key + '.anyOf 里每个分支都要有合法 type');
      }
    } else {
      assert.ok(['string', 'number', 'boolean', 'object', 'array'].includes(prop.type),
        label + '.' + key + ' 的 type 必须是合法 JSON Schema 类型，实际：' + String(prop.type));
    }
    assert.equal(typeof prop.description, 'string', label + '.' + key + ' 必须有 description（给模型看的说明）');
    assert.ok(prop.description.length > 0, label + '.' + key + ' 的 description 不能为空');
    if (strict) assert.ok(prop.description.length > 4, label + '.' + key + ' 的 description 不能是占位符');
    if (prop.enum) {
      assert.ok(Array.isArray(prop.enum) && prop.enum.length >= 2, label + '.' + key + '.enum 至少两个值');
      for (const value of prop.enum) {
        assert.equal(typeof value, prop.type, label + '.' + key + '.enum 里 ' + JSON.stringify(value) + ' 与 type 不一致');
      }
      if (strict) assert.ok(prop.description.length > 8, label + '.' + key + ' 有 enum，description 必须解释每个值');
    }
  }
  assert.equal(JSON.stringify(schema), JSON.stringify(JSON.parse(JSON.stringify(schema))), label + ' 的 schema 必须可 JSON 序列化');
}

/* ---------------- stub: 冒充 account-hub 的 /api/ps/* ---------------- */

const STUB_LAYERS = [
  {
    id: '12', name: '主图', type: 'normal', visible: true, opacity: 100, blendMode: '正常',
    depth: 0, parentId: null, bounds: [240, 180, 840, 780], editable: true,
    imageUrl: '/api/ps/layer-image?document=0&layer=12&v=aaa111', hasImage: true,
  },
  {
    id: '13', name: '标题', type: 'text', visible: false, opacity: 80, blendMode: '正片叠底',
    depth: 1, parentId: null, bounds: [100, 60, 980, 170], editable: true,
    imageUrl: '/api/ps/layer-image?document=0&layer=13&v=bbb222', hasImage: true,
  },
  {
    id: '5', name: '装饰组', type: 'group', visible: true, opacity: 100, blendMode: '正常',
    depth: 2, parentId: null, bounds: [0, 0, 1080, 1080], editable: false,
    imageUrl: '/api/ps/layer-image?document=0&layer=5&v=ccc333', hasImage: false,
  },
];

const STUB_TEMPLATES = [
  {
    name: '示例-封面模板.psd',
    path: 'E:\\workbuddy\\2026-10-29-22-15-25\\account-hub\\data\\ps\\templates\\示例-封面模板.psd',
    width: 1080, height: 1080, size: 204800, mtime: '2026-11-18T06:00:00.000Z',
  },
  {
    name: '示例-竖版海报.psd',
    path: 'E:\\workbuddy\\2026-10-29-22-15-25\\account-hub\\data\\ps\\templates\\示例-竖版海报.psd',
    width: 1080, height: 1920, size: 512000, mtime: '2026-11-18T06:10:00.000Z',
  },
];

function reply(status, body) {
  return { status, body };
}

function route(state, call) {
  const { method, path: pathname, body } = call;

  if (method === 'GET' && pathname === '/api/ps/status') {
    if (state.statusMode === 'unavailable-503') {
      // 契约里 status 用 ok:true+available:false 报不可用，但服务端也可能直接抛 503
      return reply(503, {
        ok: false,
        code: 'PS_UNAVAILABLE',
        error: 'Photoshop 启动失败：CO_E_SERVER_EXEC_FAILURE (0x80080005)。请先手动打开 Photoshop。',
      });
    }
    if (state.statusMode === 'unavailable-ok') {
      return reply(200, {
        ok: true, backend: 'photoshop', available: false, running: false, attached: false,
        version: null, documents: [], activeDocument: null, note: '',
        error: 'Adobe 正版校验未通过：「您下载并安装的软件不包含正版 Adobe 软件」，Photoshop 无法启动。',
      });
    }
    return reply(200, {
      ok: true, backend: 'mock', available: true, running: true, attached: true, version: 'mock',
      documents: [
        { index: 0, name: '示例-封面模板.psd', title: '示例-封面模板.psd', width: 1080, height: 1080, active: false },
        { index: 1, name: '封面.psd', title: '封面.psd', width: 1080, height: 1080, active: true },
      ],
      activeDocument: 1,
      note: 'mock 后端：不会产生真 PSD',
      error: '',
    });
  }

  if (method === 'GET' && pathname === '/api/ps/inspect') {
    if (call.query.document === '7') {
      return reply(409, {
        ok: false,
        code: 'PS_NO_DOCUMENT',
        error: '没有打开的文档（document=7）：请先在 Photoshop 里打开目标 PSD。',
      });
    }
    const index = Number(call.query.document || 0);
    return reply(200, {
      ok: true,
      document: {
        index,
        name: '封面.psd',
        title: '封面.psd',
        path: 'D:\\templates\\封面.psd',
        width: 1080,
        height: 1080,
        resolution: 72,
        mode: 'RGB',
        profile: 'sRGB IEC61966-2.1',
      },
      layers: STUB_LAYERS,
      meta: { exportedAt: '2026-11-18T07:40:00.000Z', layerImages: { ok: 2, failed: 1 }, note: '装饰组（group）不可替换' },
    });
  }

  if (method === 'POST' && pathname === '/api/ps/replace-layer') {
    if (String(body && body.layer) === '不存在') {
      return reply(404, {
        ok: false,
        code: 'PS_LAYER_NOT_FOUND',
        error: '找不到图层「不存在」，请从 ah_ps_inspect 的图层列表里选一个。',
      });
    }
    const id = String(body.layer) === '主图' ? '12' : String(body.layer);
    return reply(200, {
      ok: true,
      layer: { id, name: '主图', bounds: [240, 180, 840, 780] },
      method: 'smartObject',
      note: '已按 fit=' + String(body.fit) + ' 规整回原可视框',
    });
  }

  if (method === 'POST' && pathname === '/api/ps/move-layer') {
    return reply(200, { ok: true, layer: { id: String(body.layer), bounds: [220, 195, 820, 795] } });
  }

  if (method === 'POST' && pathname === '/api/ps/export') {
    const ext = body.format === 'jpeg' ? 'jpg' : 'png';
    return reply(200, {
      ok: true,
      path: 'E:\\workbuddy\\2026-10-29-22-15-25\\account-hub\\data\\ps\\exports\\封面-20261118-154000.' + ext,
      url: '/ps-exports/封面-20261118-154000.' + ext,
      bytes: 123456,
      width: Number.isFinite(body.width) ? body.width : 1080,
      height: 1080,
    });
  }

  if (method === 'GET' && pathname === '/api/ps/templates') {
    return state.templatesWrapped
      ? reply(200, { ok: true, templates: STUB_TEMPLATES.slice(0, 1) })
      : reply(200, STUB_TEMPLATES);
  }

  return reply(404, { ok: false, code: 'STUB_UNROUTED', error: 'stub 没有实现 ' + method + ' ' + pathname });
}

async function startStub() {
  const state = { statusMode: 'ready', templatesWrapped: false, calls: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://127.0.0.1');
      const call = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        rawBody: raw,
        body: null,
      };
      try {
        call.body = raw ? JSON.parse(raw) : null;
      } catch (error) {
        call.body = raw;
      }
      state.calls.push(call);

      let out;
      try {
        out = route(state, call);
      } catch (error) {
        out = reply(500, { ok: false, code: 'STUB_ERROR', error: String((error && error.stack) || error) });
      }
      res.writeHead(out.status || 200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out.body === undefined ? null : out.body));
    });
  });

  const address = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });

  return {
    state,
    baseUrl: 'http://127.0.0.1:' + address.port,
    close: () => new Promise((done) => {
      // fetch 的 keep-alive 连接会让 server.close() 一直等，先断掉
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

/* ---------------- 主流程 ---------------- */

async function main() {
  // stub 必须先起、AH_BASE_URL 必须先设，再 require tools.js —— http-client 的 BASE_URL
  // 是模块加载时求值的常量，先加载就会把请求发去 127.0.0.1:5178。
  const stub = await startStub();
  process.env.AH_BASE_URL = stub.baseUrl;
  const registry = require(path.join(ROOT, 'mcp', 'lib', 'tools.js'));
  TOOLS = registry.TOOLS;
  ToolError = registry.ToolError;
  MAX_TEXT = registry.MAX_TEXT;
  for (const tool of TOOLS) byName.set(tool.name, tool);

  // 0. 注册表本身
  assert.equal(typeof ToolError, 'function', 'tools.js 必须导出 ToolError');
  assert.ok(Number.isFinite(MAX_TEXT) && MAX_TEXT > 0, 'tools.js 必须导出 MAX_TEXT');
  assert.equal(TOOLS.length, 18, 'TOOLS 必须恰好 18 个（12 原有 + 6 个 Photoshop），实际 ' + TOOLS.length);
  for (const tool of TOOLS) {
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'handler', 'inputSchema', 'name'],
      tool.name + ' 必须只有 { name, description, inputSchema, handler } 四个键');
    assert.equal(typeof tool.handler, 'function', tool.name + ' 的 handler 必须是函数');
    assert.equal(typeof tool.description, 'string', tool.name + ' 缺 description');
    assertSchema(tool.name, tool.inputSchema, false);
  }
  for (const name of NEW_TOOLS.concat(EXISTING_TOOLS)) {
    assert.ok(byName.has(name), 'TOOLS 缺 ' + name);
  }
  logPass('TOOLS 恰好 18 个工具（12 原有 + 6 个 ah_ps_*），18 个 inputSchema 全部通过子集校验');

  // 1. PS 工具的描述与 schema 要点
  for (const name of NEW_TOOLS) {
    const tool = byName.get(name);
    assert.ok(tool.description.length >= 40, name + ' 的 description 太短，模型读不懂用途');
    assert.match(tool.description, /available:false/, name + ' 的描述必须提示 available:false 这种状态');
    assert.match(tool.description, /AH_PS=mock/, name + ' 的描述必须提示用 AH_PS=mock 起服务');
    assertSchema(name, tool.inputSchema, true);
  }
  logPass('6 个 ah_ps_* 的描述都写了 available:false 与「先手动打开 PS / AH_PS=mock」的处置办法');

  for (const name of WRITE_TOOLS) {
    const description = byName.get(name).description;
    assert.match(description, /【写操作·需 confirm:true】/, name + ' 的描述必须标明「写操作·需 confirm:true」');
    assert.match(description, /confirm/, name + ' 的描述必须解释 confirm 的作用');
  }
  for (const name of READ_TOOLS) {
    assert.doesNotMatch(byName.get(name).description, /confirm:true/, name + ' 是只读工具，不该要求 confirm:true');
  }
  logPass('3 个写工具的 description 标了【写操作·需 confirm:true】，3 个只读工具没有误标');

  for (const [name, expected] of Object.entries(EXPECTED_REQUIRED)) {
    const actual = (byName.get(name).inputSchema.required || []).slice().sort();
    assert.deepEqual(actual, expected.slice().sort(),
      name + '.required 必须是 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual));
  }
  const replaceSchema = byName.get('ah_ps_replace_layer').inputSchema;
  assert.deepEqual(replaceSchema.properties.fit.enum, ['cover', 'contain', 'stretch', 'none'],
    'fit.enum 必须是 cover/contain/stretch/none');
  assert.match(replaceSchema.properties.fit.description, /默认/, 'fit.description 必须写清默认值 cover');
  assert.match(replaceSchema.properties.layer.description, /id/, 'layer.description 必须说清可以用图层 id');
  assert.match(replaceSchema.properties.layer.description, /图层名/, 'layer.description 必须说清也可以传唯一图层名');
  assert.match(replaceSchema.properties.imagePath.description, /绝对路径/, 'imagePath 必须是本机绝对路径');
  const exportSchema = byName.get('ah_ps_export').inputSchema;
  assert.deepEqual(exportSchema.properties.format.enum, ['png', 'jpeg'], 'format.enum 必须是 png/jpeg');
  assert.match(exportSchema.properties.format.description, /png（默认）/, 'format.description 要写清默认 png');
  const moveSchema = byName.get('ah_ps_move_layer').inputSchema;
  for (const key of ['x', 'y', 'dx', 'dy']) {
    assert.ok(moveSchema.properties[key], 'ah_ps_move_layer 必须有 ' + key + ' 参数');
    assert.match(moveSchema.properties[key].description, /二选一|一起给|位移|像素/,
      key + ' 的 description 要写清坐标系与"两个轴一起给"');
  }
  assert.match(moveSchema.properties.dx.description, /不能与 x\/y 同时出现/,
    'dx 的 description 必须写清不能与 x/y 同时出现');
  const inspectSchema = byName.get('ah_ps_inspect').inputSchema;
  assert.equal(Object.prototype.hasOwnProperty.call(inspectSchema.properties, 'imageUrl'), false,
    'ah_ps_inspect 不提供 imageUrl 开关：默认就该裁掉');
  assert.ok(inspectSchema.properties.layersLimit, 'ah_ps_inspect 必须有 layersLimit 兜底参数');
  logPass('写工具 required 强制 confirm；fit/format 的 enum 与默认值、layer 的 id/名字、move 二选一都写进 schema');

  try {
    /* ---------- 2. ah_ps_status ---------- */
    let before = stub.state.calls.length;
    let body = await callJson('ah_ps_status', {});
    assert.equal(stub.state.calls.length, before + 1, 'ah_ps_status 必须且只发一次请求');
    let call = stub.state.calls[stub.state.calls.length - 1];
    assert.equal(call.method, 'GET', 'status 是只读 GET');
    assert.equal(call.path, '/api/ps/status');
    assert.equal(call.rawBody, '', 'GET 不该有请求体');
    assert.equal(body.available, true);
    assert.equal(body.backend, 'mock');
    assert.equal(body.documentCount, 2);
    assert.equal(body.documents.length, 2);
    assert.equal(body.documents[1].active, true);
    assert.equal(body.activeDocument, 1);
    assert.equal(body.note, 'mock 后端：不会产生真 PSD');
    assert.match(body.nextAction, /ah_ps_inspect/, '有文档时要告诉模型下一步用 inspect');
    logPass('ah_ps_status：GET /api/ps/status，文档列表 / 活动文档 / note 原样透出');

    stub.state.statusMode = 'unavailable-ok';
    body = await callJson('ah_ps_status', {});
    assert.equal(body.available, false, '服务端说 available:false 就必须透出 false');
    assert.match(body.error, /正版/, 'available:false 时中文原因必须进返回文本');
    assert.match(body.error, /Photoshop/, '错误原因要能让人看懂是 PS 起不来');
    assert.match(body.nextAction, /手动打开/, '必须给出"请先手动打开 Photoshop"的动作');
    assert.match(body.nextAction, /AH_PS=mock/, '必须给出 AH_PS=mock 的替代方案');
    assert.deepEqual(body.documents, [], '不可用时不该伪造文档列表');
    logPass('ah_ps_status：available:false 不抛错，中文原因 +「手动打开 PS / AH_PS=mock」都在返回里');

    stub.state.statusMode = 'unavailable-503';
    body = await callJson('ah_ps_status', {});
    assert.equal(body.available, false, '503 PS_UNAVAILABLE 也要降级成 available:false');
    assert.match(body.error, /CO_E_SERVER_EXEC_FAILURE|请先手动打开/, '503 的中文原因不能丢');
    assert.match(body.nextAction, /AH_PS=mock/, '503 也要给出 mock 兜底');
    stub.state.statusMode = 'ready';
    logPass('ah_ps_status：服务端直接 503 PS_UNAVAILABLE 也降级为状态（不变成工具失败）');

    /* ---------- 3. ah_ps_inspect ---------- */
    body = await callJson('ah_ps_inspect', {});
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.equal(call.method, 'GET');
    assert.equal(call.path, '/api/ps/inspect');
    assert.equal(call.query.document, '0', '不传 document 时按契约默认 0，且要显式带上');
    assert.equal(body.document.index, 0);
    assert.equal(body.document.width, 1080);
    assert.equal(body.document.height, 1080);
    assert.equal(body.document.resolution, 72);
    assert.equal(body.document.name, '封面.psd');
    assert.equal(body.total, 3);
    assert.equal(body.returned, 3);
    assert.equal(body.truncated, false);
    assert.equal(body.layers.length, 3);
    const [mainLayer, titleLayer, groupLayer] = body.layers;
    assert.equal(mainLayer.id, '12');
    assert.equal(mainLayer.name, '主图');
    assert.equal(mainLayer.type, 'normal');
    assert.deepEqual(mainLayer.bounds, [240, 180, 840, 780], 'bounds 必须原样保留（写操作就靠它）');
    assert.equal(mainLayer.visible, true);
    assert.equal(mainLayer.opacity, 100);
    assert.equal(mainLayer.depth, 0);
    assert.equal(mainLayer.editable, true);
    assert.equal(mainLayer.hasImage, true);
    assert.equal(titleLayer.type, 'text');
    assert.equal(titleLayer.visible, false);
    assert.equal(groupLayer.type, 'group');
    assert.equal(groupLayer.editable, false);
    for (const layer of body.layers) {
      assert.equal(layer.imageUrl, undefined, 'inspect 绝不能返回 imageUrl（MCP 里没用又费 token）：' + JSON.stringify(layer));
      assert.ok(layer.id && layer.name && Array.isArray(layer.bounds), 'id/name/bounds 必须保留：' + JSON.stringify(layer));
    }
    assert.deepEqual(body.meta.layerImages, { ok: 2, failed: 1 }, 'meta.layerImages 的数量要保留（能看出有层导出失败）');
    logPass('ah_ps_inspect：GET ?document=0，尺寸 + 3 层图层树，id/name/bounds 保留、imageUrl 全部裁掉');

    body = await callJson('ah_ps_inspect', { document: 2 });
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.equal(call.query.document, '2', 'document 参数要传到 query 上');
    assert.equal(body.document.index, 2);
    body = await callJson('ah_ps_inspect', { layersLimit: 1 });
    assert.equal(body.total, 3, 'total 是真实层数，不随截断变小');
    assert.equal(body.returned, 1);
    assert.equal(body.layers.length, 1);
    assert.equal(body.truncated, true);
    assert.match(body.truncNote, /已截断/);
    logPass('ah_ps_inspect：document 透传；layersLimit=1 时 total/returned/truncated/truncNote 自洽');

    const inspectError = await callError('ah_ps_inspect', { document: 7 }, /没有打开的文档/, 'PS_NO_DOCUMENT');
    assert.match(inspectError, /^\[PS_NO_DOCUMENT\]/, '错误文本要以 [错误码] 开头');
    logPass('ah_ps_inspect：409 PS_NO_DOCUMENT 变成「[PS_NO_DOCUMENT] 中文原因」的 ToolError');

    /* ---------- 4. ah_ps_replace_layer ---------- */
    before = stub.state.calls.length;
    let errorText = await callError('ah_ps_replace_layer',
      { layer: '12', imagePath: 'E:\\uploads\\new.png' }, /请把 confirm 设为 true/, 'CONFIRM_REQUIRED');
    assert.match(errorText, /confirm/, '缺 confirm 的错误必须直说需要 confirm:true');
    assert.equal(stub.state.calls.length, before, '缺 confirm 时一个 HTTP 请求都不许发');

    await callError('ah_ps_replace_layer',
      { layer: '12', imagePath: 'E:\\uploads\\new.png', confirm: false }, /confirm/, 'CONFIRM_REQUIRED');
    assert.equal(stub.state.calls.length, before, 'confirm:false 同样不许发请求');

    await callError('ah_ps_replace_layer', { imagePath: 'E:\\uploads\\new.png', confirm: true }, /layer 必填/, 'INVALID_LAYER');
    await callError('ah_ps_replace_layer', { layer: '12', confirm: true }, /imagePath 必填/, 'INVALID_IMAGE_PATH');
    await callError('ah_ps_replace_layer',
      { layer: '12', imagePath: 'E:\\uploads\\new.png', fit: 'zoom', confirm: true }, /fit 只能是/, 'INVALID_FIT');
    await callError('ah_ps_replace_layer',
      { layer: '12', imagePath: 'E:\\uploads\\new.png', align: 'middle', confirm: true }, /align 只能是/, 'INVALID_ALIGN');
    assert.equal(stub.state.calls.length, before, '参数本身错时也不许发请求（先校验、后 confirm、最后才发）');
    logPass('ah_ps_replace_layer：缺 confirm / confirm:false / 缺 layer / 缺 imagePath / fit 与 align 非法 —— 全部本机拦下，零请求');

    body = await callJson('ah_ps_replace_layer',
      { layer: '12', imagePath: 'E:\\uploads\\new.png', confirm: true });
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/api/ps/replace-layer');
    assert.deepEqual(call.body, { document: 0, layer: '12', imagePath: 'E:\\uploads\\new.png', fit: 'cover' },
      'POST body 只能带契约字段：fit 默认 cover、document 默认 0');
    assert.equal(body.ok, true);
    assert.equal(body.target, '12');
    assert.equal(body.fit, 'cover');
    assert.equal(body.layer.id, '12', '要回显真实的图层 id');
    assert.deepEqual(body.layer.bounds, [240, 180, 840, 780], '回显替换后的可视框');
    assert.equal(body.method, 'smartObject');
    assert.match(body.nextAction, /ah_ps_move_layer|ah_ps_export/, '要告诉模型接下来能做什么');

    body = await callJson('ah_ps_replace_layer',
      { layer: '主图', imagePath: 'E:\\uploads\\cover.jpg', fit: 'contain', align: 'left', document: 2, confirm: true });
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.deepEqual(call.body,
      { document: 2, layer: '主图', imagePath: 'E:\\uploads\\cover.jpg', fit: 'contain', align: 'left' },
      '按名字替换时原样传名字，可选 fit/align/document 都要带上');
    assert.equal(body.layer.id, '12', '按名字替换后用服务端返回的真实 id');
    assert.equal(body.align, 'left');

    errorText = await callError('ah_ps_replace_layer',
      { layer: '不存在', imagePath: 'E:\\uploads\\new.png', confirm: true }, /找不到图层/, 'PS_LAYER_NOT_FOUND');
    assert.match(errorText, /^\[PS_LAYER_NOT_FOUND\]/);
    logPass('ah_ps_replace_layer：写请求体符合契约（id/名字两种写法都通），404 PS_LAYER_NOT_FOUND 带码回中文');

    /* ---------- 5. ah_ps_move_layer ---------- */
    before = stub.state.calls.length;
    errorText = await callError('ah_ps_move_layer', { layer: '12', confirm: true }, /\(x,y\)/, 'INVALID_MOVE_TARGET');
    assert.match(errorText, /\(dx,dy\)/, '缺坐标时要提示 (dx,dy) 相对位移');
    await callError('ah_ps_move_layer', { layer: '12', x: 10, confirm: true }, /二选一/, 'INVALID_MOVE_TARGET');
    await callError('ah_ps_move_layer',
      { layer: '12', dx: 3, dy: 4, x: 10, y: 20, confirm: true }, /只能二选一/, 'AMBIGUOUS_MOVE_TARGET');
    await callError('ah_ps_move_layer', { layer: '12', x: 10, y: 20 }, /confirm/, 'CONFIRM_REQUIRED');
    assert.equal(stub.state.calls.length, before, '参数错误 / 缺 confirm 时一个请求都不发');
    logPass('ah_ps_move_layer：缺坐标、只给一个轴、x/y 与 dx/dy 并存、缺 confirm —— 全部本机拒绝，零请求');

    body = await callJson('ah_ps_move_layer', { layer: '12', x: 10, y: 20, confirm: true });
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/api/ps/move-layer');
    assert.deepEqual(call.body, { document: 0, layer: '12', x: 10, y: 20 }, '绝对定位 body 是 {document,layer,x,y}');
    assert.equal(body.mode, 'absolute');
    assert.deepEqual(body.applied, { x: 10, y: 20 });
    assert.deepEqual(body.layer.bounds, [220, 195, 820, 795], '要回显移动后的 bounds 供核对');

    body = await callJson('ah_ps_move_layer', { layer: '12', dx: -15, dy: 8.6, confirm: true });
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.deepEqual(call.body, { document: 0, layer: '12', dx: -15, dy: 9 }, '相对位移 body 是 {document,layer,dx,dy}，像素取整');
    assert.equal(body.mode, 'relative');
    assert.deepEqual(body.applied, { dx: -15, dy: 9 });
    logPass('ah_ps_move_layer：绝对 (x,y) 与相对 (dx,dy) 各走一条路径，请求体与回显都符合契约');

    /* ---------- 6. ah_ps_export ---------- */
    before = stub.state.calls.length;
    await callError('ah_ps_export', {}, /请把 confirm 设为 true/, 'CONFIRM_REQUIRED');
    assert.equal(stub.state.calls.length, before, '导出没有 confirm 时不许发请求（会真的落盘）');
    await callError('ah_ps_export', { format: 'webp', confirm: true }, /format 只能是/, 'INVALID_FORMAT');
    await callError('ah_ps_export', { width: 'abc', confirm: true }, /width 必须是/, 'INVALID_WIDTH');
    await callError('ah_ps_export', { width: 0, confirm: true }, /width 必须是/, 'INVALID_WIDTH');
    assert.equal(stub.state.calls.length, before, 'format / width 非法时也不许发请求');
    logPass('ah_ps_export：缺 confirm / format 非法 / width 非法 全部本机拦下，零请求');

    body = await callJson('ah_ps_export', { confirm: true });
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.equal(call.path, '/api/ps/export');
    assert.deepEqual(call.body, { document: 0, format: 'png' }, 'format 默认 png，没传 width 就不该发 width');
    assert.match(body.path, /\.png$/, '必须返回落盘路径');
    assert.equal(body.format, 'png');
    assert.equal(body.width, 1080);

    body = await callJson('ah_ps_export', { format: 'jpeg', width: 540, document: 1, confirm: true });
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.deepEqual(call.body, { document: 1, format: 'jpeg', width: 540 }, 'width/document 要原样带给服务端');
    assert.equal(body.width, 540, '按请求宽度导出');
    assert.match(body.path, /\.jpg$/, '返回的落盘路径要透出');
    assert.match(body.nextAction, /已落盘/, '要明确告诉用户文件落在哪');
    logPass('ah_ps_export：默认 png / 可选 jpeg + width，confirm 闸门与落盘路径回显都正确');

    /* ---------- 7. ah_ps_templates ---------- */
    body = await callJson('ah_ps_templates', {});
    call = stub.state.calls[stub.state.calls.length - 1];
    assert.equal(call.method, 'GET');
    assert.equal(call.path, '/api/ps/templates');
    assert.equal(body.total, 2);
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0].name, '示例-封面模板.psd');
    assert.equal(body.items[0].width, 1080);
    assert.equal(body.items[0].size, 204800);
    assert.ok(body.items[0].path.endsWith('.psd'), '模板要给绝对路径');
    stub.state.templatesWrapped = true;
    body = await callJson('ah_ps_templates', {});
    assert.equal(body.items.length, 1, '服务端包一层 {templates:[...]} 也要能列出来');
    assert.equal(body.items[0].name, '示例-封面模板.psd');
    logPass('ah_ps_templates：数组与 {templates:[...]} 两种返回都能列出模板（name/path/宽高/大小）');

    /* ---------- 8. 请求卫生 ---------- */
    assert.ok(stub.state.calls.length >= 14, '这一轮应该真的打了一串请求，实际 ' + stub.state.calls.length);
    for (const seen of stub.state.calls) {
      assert.ok(seen.path.startsWith('/api/ps/'), 'stub 只该收到 /api/ps/* 请求，实际收到 ' + seen.method + ' ' + seen.path);
    }
    logPass(stub.state.calls.length + ' 次请求全部命中 /api/ps/*（没有打到别的端点）');
  } finally {
    await stub.close();
  }

  console.log('');
  console.log('SUMMARY: pass=' + counters.pass + ' skip=' + counters.skip);
  if (counters.skip) console.log('WARN: 有 ' + counters.skip + ' 项被跳过（不计入 PASS）');
  console.log('OK');
}

main().then(() => {
  process.exit(0); // stub 的连接/定时器可能还挂着，断言已跑完，直接退
}).catch((error) => {
  console.error('');
  console.error('FAIL: ' + (error && error.stack ? error.stack : error));
  console.error('SUMMARY: pass=' + counters.pass + ' skip=' + counters.skip + ' (失败)');
  process.exit(1);
});
