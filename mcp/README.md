# account-hub MCP server（stdio，零依赖）

把 account-hub 的本地 HTTP API 封装成 MCP server，让 WorkBuddy 以「自定义连接器」的方式直接查账号、查作品、干跑和真发，以及操作本机 Photoshop 里的图层。

- **零 npm 依赖**：只用 Node 内置能力（`global fetch` / `FormData` / `Blob` / `node:fs` / `node:path`）。
- **不改现有代码**：本次 MCP 改造未修改 `server.js` 与 `lib/**`（这两个路径里有历史未提交改动，不是本次产生的），MCP 只是本机 HTTP 的一个客户端。
- **stdout 只有协议**：所有日志走 stderr，`console.log` 已被重定向，避免污染 JSON-RPC 帧。

## 文件

| 文件 | 作用 |
| --- | --- |
| `mcp/account-hub-mcp.js` | 入口：stdio 分帧 + JSON-RPC 分发（initialize / ping / tools/list / tools/call） |
| `mcp/lib/http-client.js` | HTTP 客户端：超时、错误体解析、"服务没启动"识别、multipart 上传 |
| `mcp/lib/tools.js` | 18 个工具的定义与实现（12 个账号/分发/星车场 + 6 个 Photoshop 图层，含真发与写操作闸门） |
| `scripts/test-mcp-account-hub.js` | 自检：真实 stdio 跑一遍（18 个工具） |
| `scripts/test-mcp-ps-tools.js` | Photoshop 工具自检：本地 stub 假服务 + 直接驱动 handler，不需要 Photoshop |

## 手工运行

先确保 account-hub 主服务在跑（双击项目根目录的 `重启.bat`，或 `node server.js`），然后：

```bat
echo {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}} | node mcp/account-hub-mcp.js
```

一次性问两个问题（stdin 关掉进程就退出）：

```bat
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ah_status","arguments":{}}}' | node mcp/account-hub-mcp.js
```

服务地址默认 `http://127.0.0.1:5178`，可用环境变量覆盖：`AH_BASE_URL=http://127.0.0.1:5179`。

自检（必须打印 `OK`，并以 `SUMMARY: pass=N skip=M` 结尾）：

```bat
node scripts/test-mcp-account-hub.js
:: 或
npm run test-mcp
```

`skip` 不是 PASS：`ah_distribute_preview` 的干跑需要样例素材，找不到 `data/samples/test-vertical.mp4`（或 `data/samples/` 下任意 ≤20MB 的 mp4/jpg/png）时会打印显式 `SKIP:` 行并计入 `skip`/`WARN`，脚本仍 exit 0，但结论不完整 —— 别把 `skip>0` 当成通过。

Photoshop 图层工具单独自检（**不需要 Photoshop，也不启真实服务**：本地起 stub 假服务 + 直接驱动 handler，因此不依赖 account-hub 是否在跑）：

```bat
node scripts/test-mcp-ps-tools.js
```

它守 schema 合法性、参数校验、写操作的 `confirm` 闸门（缺确认时 stub 一个请求都收不到）、`imageUrl` 裁剪与错误码映射，同样必须打印 `OK`。

## 注册到 WorkBuddy

编辑 `%USERPROFILE%\.workbuddy\mcp.json`（**整个文件**长这样，已有其它连接器就把 `account-hub` 这一段并进 `mcpServers`）：

```json
{
  "mcpServers": {
    "account-hub": {
      "type": "stdio",
      "command": "node",
      "args": ["C:\\path\\to\\account-hub\\mcp\\account-hub-mcp.js"],
      "cwd": "C:\\path\\to\\account-hub",
      "env": {
        "AH_BASE_URL": "http://127.0.0.1:5178"
      },
      "timeout": 600000,
      "disabled": false,
      "description": "account-hub 多平台分发中枢（本地 stdio，18 工具：平台/账号/作品/待发池/任务/巡检/风控/星车场 + 分发干跑与真发 + Photoshop 图层，需 account-hub 服务已启动）"
    }
  }
}
```

以上 8 个键（`type` / `command` / `args` / `cwd` / `env` / `timeout` / `disabled` / `description`）缺一不可，安装目录请替换为本机实际路径。

要点：

- `type` 必须是 `"stdio"`。
- `command` 用 WorkBuddy 自带的 node（`22.22.2-6`），不要写 `node`（PATH 里不一定有）。
- `args` 必须是**绝对路径**；`cwd` 必须是项目根（`data/` 之类相对路径依赖它）。
- `env.AH_BASE_URL` 指向本机服务（默认 `http://127.0.0.1:5178`）；漏了它就只能靠代码默认值，换端口时会连错。
- `timeout` 给足 600000：视频分发/上传几 GB 文件会跑很久。
- `disabled` 必须是 `false`，否则连接器不会加载。
- 改完 `mcp.json` 需要重启 WorkBuddy 或重新加载连接器。

### 在 WorkBuddy 里「信任」

1. 打开 WorkBuddy 设置 → 连接器 / MCP，找到刚加的 `account-hub`；
2. 首次连接会弹「信任并允许此连接器运行」——必须点信任，否则工具不会被调用（WorkBuddy 对本地 stdio server 默认是未信任状态）；
3. 信任后工具会以 `mcp__account-hub__ah_*` 的形式出现，问一句「用 ah_status 看看账号平台状态」验证。

## 18 个工具

| 工具 | 类型 | 说明 |
| --- | --- | --- |
| `ah_status` | 只读 | 服务在线/版本/数据目录/平台数/采集引擎/内容形态汇总 |
| `ah_list_platforms` | 只读 | 平台清单（id/name/role/contentTypes/engine/liveSupported） |
| `ah_list_accounts` | 只读 | 账号列表，已脱敏（无 cookie/token/指纹），支持平台/登录态/分组/关键词过滤 |
| `ah_account_detail` | 只读 | 单账号 + 指标 + 最近作品 |
| `ah_list_contents` | 只读 | 已采集作品查询（服务端最多 500 条，返回里带真实 total） |
| `ah_list_jobs` | 只读 | 最近 20 个分发任务 + 汇总计数 |
| `ah_job_status` | 只读 | 任务进度；`waitSeconds>0` 轮询（5s 间隔，上限 300s） |
| `ah_account_watch` | 只读 | 登录态巡检状态 + 掉线/不确定账号 |
| `ah_risk_status` | 只读 | 平台风控冷却状态 |
| `ah_distribute_preview` | **干跑，无副作用** | 预演分发：逐账号 isError/mediaErrors/mediaWarnings/同步冲突；素材可用本地文件或 `mediaId`（两者同时传时忽略 `mediaId`；传 `coverPortraitPath`+`coverLandscapePath` 才能用 `coverRoute`） |
| `ah_distribute_run` | **真发，有副作用** | 建任务并异步执行，会打开浏览器；**素材必须上传本地文件**（`videoPath` 等，没有 `mediaId`） |
| `ah_xccqc_list` | 只读 | 星车场后台直播/视频/资讯列表 |
| `ah_ps_status` | 只读 | Photoshop 桥接状态：后端（photoshop/mock）、`available`、是否 attach、版本、已打开文档；`available:false` 时把中文原因与下一步动作放进返回（**不抛错**） |
| `ah_ps_inspect` | 只读 | 文档尺寸 + 图层树（`id/name/type/bounds/visible/opacity/blendMode/depth/parentId/editable/hasImage`）；**默认裁掉 `imageUrl`**（那是给编辑器 `<img>` 用的） |
| `ah_ps_replace_layer` | **写，需 `confirm:true`** | 把 `layer` 的图片内容换成 `imagePath`（普通层先转智能对象），按 `fit` 规整回原可视框；`layer` 传 id 或唯一图层名 |
| `ah_ps_move_layer` | **写，需 `confirm:true`** | 移动图层：`x`+`y`（绝对定位）或 `dx`+`dy`（相对位移），二选一，必须两个轴给齐 |
| `ah_ps_export` | **写，需 `confirm:true`** | 文档合成导出成 png/jpeg 落盘（默认 `data/ps/exports/`），返回路径；`width` 可选 |
| `ah_ps_templates` | 只读 | 内置 PSD 模板列表（name/path/宽高/大小/修改时间） |

## 安全说明（哪些会真的发出去）

**只有 `ah_distribute_run` 会真的动账号**：它会打开目标账号的浏览器窗口、上传素材、填表单。

- `mode='fill'`（默认）：填好停在发布按钮前，**不会点发布**，等人工确认。
- `mode='submit'`：真的点「发布」按钮，内容会立即发出去。
- `mode='preview'`：建任务但不发（等价于不产生任何平台侧动作）。

三道闸门都在 **MCP 层**（不是靠提示词）：

1. `accountIds` 必须是非空字符串数组，并且先 `GET /api/accounts` 逐个校验存在性；有不存在的 id 直接报错并列出可用 id —— 除这一次只读的 `GET /api/accounts` 做校验外，不发出任何写请求。
2. `confirm` 必须为 `true`，否则直接拒绝并解释「真发会打开浏览器并点发布按钮，需要显式确认」。
3. `mode='submit'` 时 `confirm` 必须是字符串 `"PUBLISH"`（要用户逐字确认，不是随手一点）。

闸门检查发生在任何 HTTP 请求之前 —— 没确认就连不上服务端（自检脚本用「连接必被拒」的 base 验证了这一点）。

其它约束：

- `ah_distribute_preview` 是无副作用的干跑，**真发前必须先跑它**；`mediaErrors` 非空时真发会被服务端 422 拦下。
- 只读工具的输出是白名单字段，不含 cookie / token / fingerprint / session / proxy。
- MCP 本身不做网络暴露：只连 `127.0.0.1`，不监听任何端口，也不改 `~/.workbuddy/mcp.json`。

## Photoshop 图层（`/api/ps/*`）

这 6 个工具只是本机 HTTP 的客户端，契约在 `docs/photoshop-bridge.md`；服务端负责把请求翻译成 ExtendScript 交给 Photoshop。

- **PS 起不来是常态，不是 bug**：本机 Photoshop 若因 Adobe 正版校验失败（COM `CO_E_SERVER_EXEC_FAILURE` / `0x80080005`）拉不起来，`ah_ps_status` 返回 `available:false` + 中文原因 + `nextAction`（先让用户手动打开 PS；或用 `AH_PS=mock` 启动 account-hub 走 mock 后端）。桥接层不绕过正版校验，工具也不会把这种情况当异常。
- **写操作要确认**：`ah_ps_replace_layer` / `ah_ps_move_layer` / `ah_ps_export` 都要求 `confirm:true`；缺了或为 `false` 时 MCP 层直接拒绝并说明后果，**一个 HTTP 请求都不发**（导出会真的落盘，所以要确认；只读的 status/inspect/templates 不需要）。
- **图层寻址**：`layer` 优先用 `ah_ps_inspect` 返回的 `layers[].id`（最稳）；传名字必须唯一，重名会以 `PS_LAYER_AMBIGUOUS` 被拒。`group` 不可替换/拖动，`editable:false` 的层要先在 PS 里栅格化。
- **省 token**：`ah_ps_inspect` 不返回 `imageUrl`（一层几百字符，MCP 里用不上），但保留 `id`/`name`/`bounds`；层太多时用 `layersLimit`（上限 2000）看前 N 层，`truncated:true` 会带 `truncNote`。
- **错误码**：服务端 `{ok:false,code,error}` 会变成 `[PS_UNAVAILABLE]` / `[PS_NO_DOCUMENT]` / `[PS_LAYER_NOT_FOUND]` / `[PS_LAYER_AMBIGUOUS]` / `[PS_LAYER_READONLY]` / `[PS_IMAGE_MISSING]` / `[PS_IMAGE_UNSUPPORTED]` / `[PS_TIMEOUT]` / `[PS_JSX_ERROR]` 前缀的中文回执，`error` 原文保留。

## 已知边界

- 服务端 `/api/contents` 无分页且最多回 500 条，`ah_list_contents` 只能在这 500 条里筛选；返回里的 `total` 是服务端真实总数，`truncated:true` 表示没看全。
- `ah_account_detail` 的服务端接口最多带 200 条作品（返回里 `serverLimit:200` 提示）；`metrics` 只保留 `accountId`/`date` 与数值型统计字段，其余字段（含任何字符串/对象字段）一律丢弃。
- 体积兜底：全项目只有 `fitJson` 一套截断实现（`packList` 也走它），**先砍数组再序列化**，从不切字符串。截断信息全部在字段里，不会往 JSON 外面拼任何东西：
  - 列表类工具（`packList`）：`total`（真实总数）/ `returned`（本次返回条数，恒等于 `items.length`）/ `truncated` / `truncNote`（如「已截断，仅返回前 31 条，共 5606 条」）。**只要 `truncated:true`，`truncNote` 与 `itemsShown`/`itemsTotal` 一定存在**，不管截断是"因为 `limit`"还是"因为体积"；被体积砍过的再加 `truncatedBySize: true`。
  - `ah_account_detail` 的 `contents` 同理：`total`/`returned`/`truncated`/`truncNote`/`itemsShown`/`itemsTotal`，`returned` 恒等于 `items.length`。注意 `total` 是**服务端返回条数（上限 200，见 `serverLimit`）**，不是账号真实作品数（实测某账号 `works=2000`、接口只回 200 条），所以 `truncNote` 会带上口径后缀，如「已截断，仅返回前 20 条，共 200 条（服务端上限 200）」。
  - **成功返回（`isError` 不为 true）在任何情况下都是合法 JSON**，包括被截断的情况，可以直接 `JSON.parse`；只有 `isError: true` 的错误回执是给人/模型读的中文说明文本（不是 JSON）。
- `coverRoute`（`{平台id: "portrait"|"landscape"}`）**服务端是读的**：`server.js#validateMediaForAccounts` 会 `parseCoverRoute`，按平台取竖版/横版封面，`lib/publish.js` 里「人为指定优先」。之前用不出效果的真实原因是 **MCP 只上传单封面槽 `cover`，从不发 `coverPortrait`/`coverLandscape`**，服务端收不到双槽封面文件，route 自然无处生效。现在 `ah_distribute_preview` / `ah_distribute_run` 都支持可选的 `coverPortraitPath` / `coverLandscapePath`（字段名对齐服务端 `upload.fields` 的 `coverPortrait` / `coverLandscape`，两条工具走同一条 multipart 组装路径），要按平台指定封面就同时传这两个路径 + `coverRoute`；只传单封面 `coverPath` 时 `coverRoute` 仍不生效。
- `mediaId` 只有 `ah_distribute_preview` 的**纯 JSON** 请求能用（服务端 `previewUploads` 读 `req.body.mediaId`）；`ah_distribute_run` 没有这个参数，服务端 `/api/distribute/run` 也不解析它 —— 真发必须上传本地文件（`videoPath` / `imagePaths` / `coverPath` / `coverPortraitPath` / `coverLandscapePath`）。
- `protocolVersion` 只回自己支持的版本：命中 `2025-06-30` / `2025-03-26` / `2024-11-05` 就回显，其它（含 `"1.0"` 这种乱填值）一律回落到 `2025-06-30`。
