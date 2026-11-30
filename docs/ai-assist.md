# AI 辅助调试接口（`/api/ai-assist`）

account-hub 的视频发布链在百家号 / 一点号 / 懂车帝 / 汽车之家等平台上经常因为页面改版、
选择器漂移而失败。本接口让外部 AI agent（WorkBuddy、Codex、DeepSeek Harness 等）在调试期
直接观察并操作**已经打开的账号浏览器页面**，同时把用户手动接管时的全部操作录成数据集，
等规则稳定后再固化为本地选择器——但接口永久保留。

> 用户原话：「加入ai辅助接口来完成调试，不采用纯本地的形式，等到得到足够的数据集确认不会失败之后再转成本地，但是保留ai接入接口」
> 「在我没有确定一个接口完全成功之前监听我接管浏览器后进行的所有操作」

设计原则：

- **调试期 AI 兜底，稳定后转本地**：本地硬编码选择器优先，`lookup()` 的 learned 规则兜底，
  最后才是 AI 现场 snapshot/act。三家都能接，但都不是唯一路径。
- **绝不代点发布**：动作白名单 + 发布按钮硬拦截（`allowPublish` 显式传才放行）。
- **只读数据、不写业务库**：接口只写 `data/ai-assist/`，不写 `data/db.json`。

---

## 1. 安全边界

| 项 | 规则 |
| --- | --- |
| 网络 | 沿用 server 的 `uploadSafety.localRequestsOnly`，仅 127.0.0.1 / localhost 可访问 `/api/*` |
| 认证 | 可选 token：设置环境变量 `AH_AI_ASSIST_TOKEN` 后，请求需带 `x-ai-assist-token` 头（或 `?token=` / body `token`） |
| 动作 | 白名单 `click` `hover` `fill` `upload` `press` `wait` `scroll`，其他类型直接拒绝 |
| 发布 | 点击文本命中 `发布/提交/立即发布/确认发布/发表/publish/submit` 的**控件**默认拦截；`input[type=submit]` 或 form 内的 submit 按钮也拦截（表单外的普通 `<button>` 不误伤）；`allowPublish:true` 才放行。CLI 需显式 `--allow-publish` |
| 数据 | 截图、trace、录制只落 `data/ai-assist/`；`/screenshot` 只能读取该目录下文件 |
| 录制 | 只录该账号自己的浏览器会话与发布相关页面；同 host 的创作中心首页、无关标签页不录；发布页内的跨域 iframe（如汽车之家封面编辑器）属于发布流程会照录；密码输入替换为 `••••••` |
| 自动化 | `act` 默认暂停进行中的接管录制，避免把 AI 自己的操作混进用户数据集 |

---

## 2. 启动与配置

接口由 `lib/ai-assist.js` 提供，`server.js` 在 404 兜底前注册：

```js
require('./lib/ai-assist').registerRoutes(app, wrap);
```

**重启 server 后生效**（`node server.js` / 现有启动方式）。环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AH_AI_ASSIST_TOKEN` | 空 | 设置后所有 `/api/ai-assist/*` 需要 token |
| `AH_AI_ASSIST_DIR` | `<data>/ai-assist` | 截图/trace/录制/规则库根目录（测试时指向临时目录） |
| `AH_AI_TAKEOVER` | `1` | 自动接管录制开关：`0` 关闭 |
| `AH_PORT` / `AH_BASE` | `http://127.0.0.1:5178` | CLI 连接地址 |

数据目录结构：

```
data/ai-assist/
  snapshots/<accountId>/<pageId>-<ts>.png      # snapshot 截图
  traces/<date>/<accountId>.jsonl              # snapshot/act/takeover 事件流水（含 jobId、step）
  takeover/<date>/<accountId>-<recordingId>/
    recording.json                             # 动作序列 + 截图索引 + 建议
    shots/*.png                                # before/after 截图
  learned.json                                 # 规则库（原子写）
```

健康检查：

```bash
curl -s http://127.0.0.1:5178/api/ai-assist/health
```

```json
{
  "ok": true,
  "enabled": true,
  "tokenRequired": false,
  "autoTakeover": true,
  "dataDir": "C:/path/to/account-hub/data/ai-assist",
  "learnedRules": 0,
  "actions": ["click", "hover", "fill", "upload", "press", "wait", "scroll"]
}
```

---

## 3. 三家接入

### 3.1 WorkBuddy（HTTP）

WorkBuddy 直接调 HTTP，最省事：

```bash
# 1) 看哪些账号浏览器正在运行、当前任务卡在哪一步
curl -s http://127.0.0.1:5178/api/ai-assist/sessions

# 2) 快照：拿到 ref / 选择器 / 输入框 / 按钮 / 弹窗 / 截图
curl -s "http://127.0.0.1:5178/api/ai-assist/snapshot?accountId=acc_example"

# 3) 用 ref 操作（ref 在同一 page 生命周期内稳定，失效会自动重采一次）
curl -s -X POST http://127.0.0.1:5178/api/ai-assist/act \
  -H 'content-type: application/json' \
  -d '{"accountId":"acc_example","actions":[
        {"ref":"rm3kf2a91x0","type":"click"},
        {"type":"wait","value":500}
      ]}'

# 4) dry-run 预演（不产生任何点击）
curl -s -X POST http://127.0.0.1:5178/api/ai-assist/act \
  -H 'content-type: application/json' \
  -d '{"accountId":"acc_example","dryRun":true,"actions":[{"ref":"rm3kf2a91x0","type":"click"}]}'
```

设了 token 时加 `-H 'x-ai-assist-token: <token>'`。

### 3.2 Codex（shell 调 CLI）

Codex 只需要 shell，CLI 输出纯 JSON、失败非 0 退出码：

```bash
node scripts/ai-assist-cli.js sessions
node scripts/ai-assist-cli.js snapshot --account acc_example
node scripts/ai-assist-cli.js act --account acc_example \
  --actions '[{"ref":"rm3kf2a91x0","type":"click"},{"type":"wait","value":500}]'
node scripts/ai-assist-cli.js act --account acc_example --actions @actions.json
node scripts/ai-assist-cli.js takeover-start --account acc_example --note "手动补封面"
node scripts/ai-assist-cli.js takeover-stop --recording rec_20261109-221912-767_livyf
```

Codex 的推荐循环：`snapshot` → 读 `inputs/buttons/elements` → `act`（优先 `dryRun`）→ 读返回的
`postSnapshot`（默认返回）→ 失败就重新 `snapshot` 换 ref。

> 注意：如果 Codex 宿主进程本身还负责跑 account-hub server，不要用同步 `execFileSync` 调 CLI，
> 会阻塞事件循环导致 CLI `fetch failed`；用异步 `execFile` / `spawn`。

### 3.3 DeepSeek Harness（CLI 或 MCP）

DSH 可以直接走 CLI（同上），也可以把下面 6 个操作包成 MCP 工具：

| MCP tool | HTTP |
| --- | --- |
| `ah_sessions` | `GET /api/ai-assist/sessions` |
| `ah_snapshot` | `GET /api/ai-assist/snapshot?accountId=&pageId=` |
| `ah_act` | `POST /api/ai-assist/act` |
| `ah_learn` | `POST /api/ai-assist/learn` |
| `ah_takeover_start` | `POST /api/ai-assist/takeover/start` |
| `ah_takeover_stop` | `POST /api/ai-assist/takeover/stop` |

在 DSH 内同进程调试时也可以直接 `require('./lib/ai-assist')` 用模块函数
（`snapshot/act/lookup/learn`），无需 HTTP。MCP 只是 HTTP 的薄包装，安全边界与 token 完全一致。

---

## 4. HTTP API 参考

所有响应均为 JSON；错误为 `{ "ok": false, "error": "..." }` + 对应 HTTP 状态码。

### `GET /api/ai-assist/sessions`

返回运行中的账号浏览器：

```json
{
  "ok": true,
  "count": 1,
  "sessions": [{
    "accountId": "acc_example",
    "platform": "baijiahao",
    "name": "百家号账号名称",
    "pages": [{ "pageId": "pg_1", "url": "https://baijiahao.baidu.com/...", "title": "发布视频" }],
    "jobId": "job_xxx", "step": "人工确认", "itemStatus": "need_confirm"
  }]
}
```

`?all=1` 会包含没有在运行的账号（页面为空）。

### `GET /api/ai-assist/snapshot?accountId=&pageId=&includeHidden=1`

对页面做结构化快照并截图。`pageId` 省略时取该账号当前活动页。核心字段：

```json
{
  "ok": true,
  "accountId": "acc_example",
  "pageId": "pg_1",
  "url": "https://baijiahao.baidu.com/builder/rc/edit?type=videoV2",
  "title": "发布视频",
  "screenshotPath": "E:/.../data/ai-assist/snapshots/acc_xxx/pg_1-20261109-221725-526.png",
  "screenshotRel": "data/ai-assist/snapshots/...",
  "screenshotUrl": "/api/ai-assist/screenshot?path=...",
  "text": "页面可见正文……",
  "viewport": { "width": 1574, "height": 863 },
  "scroll": { "x": 0, "y": 0, "height": 2400 },
  "frames": [{ "index": 0, "url": "..." }],
  "inputs":  [{ "ref": "r...", "type": "file", "selector": "#root > ... > input", "visible": false }],
  "buttons": [{ "ref": "r...", "role": "button", "text": "上传封面", "selector": "button.xxx" }],
  "dialogs": [],
  "elements": [
    { "ref": "r...", "role": "button", "text": "…", "selector": "…", "bbox": { "x": 1, "y": 2, "width": 3, "height": 4 }, "visible": true }
  ],
  "refCount": 10,
  "truncated": false,
  "jobId": "job_xxx",
  "step": "人工确认",
  "itemStatus": "need_confirm"
}
```

- `ref` 由 frameIndex + 稳定 CSS selector 哈希而来，同一元素跨快照稳定；页面重渲染后旧 ref
  在 `act` 时会自动重采一次再解析。
- `screenshotPath` 是绝对路径；`screenshotRel` 可拼 `/api/ai-assist/screenshot?path=` 取图。
- 上传页会等待 `input[type=file]` 挂载（最多 3s），避免刚打开时 `inputs: []`。
- 默认只暴露**可见**节点（关闭的弹窗/隐藏的「确定」不会出现在 `elements`/`buttons` 里），
  但隐藏的 `input[type=file]` 会保留在 `inputs` 中供 `upload` 使用；需要看隐藏 DOM 时传 `includeHidden=1`。
- 跨域 iframe（如汽车之家封面编辑器 `iframe[name="mofangIframe"]`）会被逐帧采集，
  `ref` 自带 `frameIndex`/`frameUrl`，`act` 会回到对应 frame 执行。

### `POST /api/ai-assist/act`

```json
{
  "accountId": "acc_example",
  "pageId": "pg_1",
  "dryRun": false,
  "allowPublish": false,
  "record": false,
  "postSnapshot": true,
  "actions": [
    { "type": "click",  "ref": "r...", "value": null },
    { "type": "fill",   "selector": "input[placeholder*=标题]", "value": "文案" },
    { "type": "upload", "selector": "input[type=file]", "files": ["E:/media/a.mp4"] },
    { "type": "press",  "value": "Control+A" },
    { "type": "wait",   "value": 500 },
    { "type": "scroll", "value": 300 }
  ]
}
```

动作语义：

| type | 目标 | 说明 |
| --- | --- | --- |
| `click` | ref / selector | 点击；命中发布词控件会被拦截。div 等非 button 控件同样可点 |
| `hover` | ref / selector | 悬停；一点号等平台 hover 缩略图后才出现「编辑/更换」 |
| `fill` | ref / selector | 清空后填值（React 受控输入也会触发 input 事件）；`contenteditable`（含 Lexical 编辑器）自动改走「聚焦 + Control+A + 键盘插入」，避免被框架重渲染冲掉 |
| `upload` | ref / selector | `setInputFiles`；允许定位 `display:none` 的 file input。同页多个 file input 用各自 ref 区分（如百家号横/竖封面） |
| `press` | 可选 ref / selector | 键盘按键或组合键，如 `Enter`、`Control+A` |
| `wait` | 无 | 等待 `value` 毫秒（默认 500） |
| `scroll` | 可选 | `value` 为纵向像素，或 `{x,y}` |

返回：

```json
{
  "ok": true,
  "dryRun": false,
  "results": [{ "index": 0, "type": "click", "ok": true, "ref": "r...", "text": "上传封面" }],
  "postSnapshot": { "...": "默认附带，postSnapshot:false 可关" },
  "tookAt": "2026-11-09T14:19:21.462Z"
}
```

失败即停：遇第一个失败的 action 就返回 `ok:false` 和 `error`；`dryRun` 只解析目标 + 预演发布拦截，
不产生真实点击/输入。`record:true` 时动作仍由真实 Playwright 输入产生，并保留进当前接管录制
（用于自测/人工配合）；默认 `record:false` 会临时暂停录制。

### `POST /api/ai-assist/learn`

```json
{ "platform": "baijiahao", "step": "cover", "selector": "div.cover-upload",
  "ref": "", "evidence": "接管录制 rec_xxx", "note": "用户手动验证", "success": true }
```

同一 `platform + step + selector` 会累加 `successCount` / `failCount`，`updatedAt` 更新。
返回 `{ ok:true, rule:{...} }`。

### `GET /api/ai-assist/learned?platform=&step=`

返回 `{ ok:true, rules:[...], total:n }`，按 `successCount` 降序。规则结构：

```json
{
  "id": "lr_97d3d7fa2210",
  "platform": "dongchedi", "step": "cover",
  "selector": "div.arco-upload", "ref": "",
  "evidence": "snapshot@10", "note": "e2e v3 cover entry",
  "success": true, "successCount": 4, "failCount": 0,
  "createdAt": "…", "updatedAt": "…"
}
```

### 接管录制

```bash
# 显式开始（用户要点浏览器时）
curl -s -X POST http://127.0.0.1:5178/api/ai-assist/takeover/start \
  -H 'content-type: application/json' \
  -d '{"accountId":"acc_example","note":"手动补封面和描述"}'
# → { "ok":true, "recordingId":"rec_...", "pageId":"pg_1", "jobId":"job_...", "step":"人工确认" }

# 列表 / 详情
curl -s http://127.0.0.1:5178/api/ai-assist/takeover
curl -s http://127.0.0.1:5178/api/ai-assist/takeover/rec_...

# 结束（也可用 accountId 停该账号当前录制）
curl -s -X POST http://127.0.0.1:5178/api/ai-assist/takeover/stop \
  -H 'content-type: application/json' \
  -d '{"recordingId":"rec_...","reason":"done"}'
```

`stop` 返回 `{ ok, recording:{ id, accountId, platform, status, startedAt, stoppedAt, actions, counts,
screenshots, suggestions, learnPayloads, dir, pages, ... } }`。

录制的动作：

| type | 内容 |
| --- | --- |
| `click` | selector、元素文本、bbox、frameUrl、trusted |
| `input` / `fill` | 最终值（450ms 防抖）、inputType；password → `••••••` |
| `upload` / `filechooser` | 文件名、大小、类型 |
| `press` | 组合键与功能键（普通字符由 input 记录，避免重复泄露） |
| `navigate` | pushState / replaceState / popstate / hashchange / 页面跳转 |
| `submit` / `dialog` | 表单提交；alert/confirm/prompt 弹窗处理 |
| 截图 | 每个动作前/后限流截图（`shots/`），`pauseUntil` 期间跳过 |

自动模式：当账号最新任务 item 状态为 `need_confirm`、没有自动确认在跑、账号不在执行步骤、
且该账号没有进行中的录制时，`monitorTick` 每 8 秒检查一次并自动开始录制（`AH_AI_TAKEOVER=1`，
默认开）。item 状态变化、账号开始新任务或浏览器被关闭时自动停止并导出。自动化自身的 `act`
默认暂停录制并延迟 1.5s 恢复，避免混入数据集。

停止后的 `suggestions` 是去重后的候选规则（按命中次数、步骤分类、选择器去重），每条带
`learnPayload`，可直接 `POST /api/ai-assist/learn`：

```bash
node scripts/ai-assist-cli.js takeover-stop --recording rec_xxx --reason done > stop.json
# 取 suggestions[].learnPayload 批量 POST learn（或人工挑选）
```

### 用户接管演示（最小命令序列）

适用于「AI 走到一半、人工接手点两下」的演示/取证。Windows PowerShell 示例，`acc_xxx` 换成
`GET /api/ai-assist/sessions` 里的账号 id。

```powershell
# 1) 看当前有哪些账号浏览器、页面
node scripts/ai-assist-cli.js sessions

# 2) 开始录制（返回 recordingId；之后的所有人工操作都会记录）
node scripts/ai-assist-cli.js takeover-start --account acc_xxx --note "手动补封面"
# → {"ok":true,"recordingId":"rec_...","pageId":"pg_1",...}

# 3) 这时去浏览器里手动操作两步（点封面、填描述……），不用任何命令

# 4) 结束并导出
node scripts/ai-assist-cli.js takeover-stop --recording rec_... --reason done > "$env:TEMP\takeover.json"

# 5) 看动作序列、截图、可固化规则
$r = (Get-Content "$env:TEMP\takeover.json" -Raw | ConvertFrom-Json).recording
$r.status; $r.counts
$r.actions | Select-Object type, text, selector, value
$r.screenshots | Select-Object -First 5
$r.suggestions | Select-Object step, hits, learnPayload

# 6) 固化其中一条（把 suggestions[].learnPayload 原样 POST 即可）
$body = '{"platform":"baijiahao","step":"cover","selector":"#cover-upload","success":true}'
curl.exe -s -X POST http://127.0.0.1:5178/api/ai-assist/learn -H "content-type: application/json" -d $body
```

> 只想验证录制链路时，也可以用 `AH_AI_TAKEOVER=1` 的自动模式：任务停在 `need_confirm` 时会自动
> 开始录，人工点完点「确认已完成」后自动停止并导出，无需手动 start/stop。

---

## 5. 模块级接口（t9/t10 使用）

`lib/ai-assist.js` 同时给发布链提供只读规则查询，无需 HTTP：

```js
const aiAssist = require('./ai-assist');

const rule = aiAssist.lookup({ platform: 'baijiahao', step: 'cover' }); // rule | null
const rules = aiAssist.lookupAll({ platform: 'baijiahao', step: 'cover', successOnly: true }); // rule[]

aiAssist.learn({ platform: 'baijiahao', step: 'cover', selector: '#cover-upload', success: true });
```

`step` 约定：`upload | cover | title | description | topic | declaration | publish`。
建议优先级：平台硬编码 selector → `lookup()` → snapshot ref/AI 兜底；learned 规则失败时
`learn({ success:false })` 降权。规则库是只读数据文件，不写 `data/db.json`。

---

## 6. CLI 参考

```bash
node scripts/ai-assist-cli.js health
node scripts/ai-assist-cli.js sessions [--all]
node scripts/ai-assist-cli.js snapshot --account <id> [--page <pg>]
node scripts/ai-assist-cli.js act --account <id> --actions <json|@file|-> \
     [--page <pg>] [--dry-run] [--allow-publish] [--record] [--no-post-snapshot]
node scripts/ai-assist-cli.js learn --platform <p> --step <s> --selector <css> \
     [--ref <r>] [--evidence <txt>] [--note <txt>] [--success=false]
node scripts/ai-assist-cli.js learned [--platform <p>] [--step <s>]
node scripts/ai-assist-cli.js takeover-start --account <id> [--note <txt>] [--page <pg>]
node scripts/ai-assist-cli.js takeover-stop --recording <id> [--reason <txt>]
node scripts/ai-assist-cli.js takeover-list [--limit <n>]
node scripts/ai-assist-cli.js takeover-get <recordingId>
```

全局参数：`--base <url>`（默认 `AH_BASE` 或 `http://127.0.0.1:5178`）、`--token <token>`
（默认 `AH_AI_ASSIST_TOKEN`）。输出 JSON；`ok:false` 或 HTTP >= 400 时退出码 1。

---

## 7. 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `snapshot.inputs` 为空 | 页面还没挂载 file input；接口已等待 3s，仍为空就手动再 snapshot 一次，或检查是否在 iframe |
| `找不到 ref` | 页面跳转/重渲染；重新 snapshot，或改用 selector |
| 点击被拦 `已阻止点击发布/提交类按钮` | 目标控件文本命中发布词；确认不是误伤后传 `allowPublish:true`（CLI `--allow-publish`） |
| `act` 后录制里没有这次动作 | 默认预期：`act` 会暂停录制；需要保留时传 `record:true` |
| CLI `fetch failed` | server 未启动/端口不对；或宿主把 CLI 同步执行阻塞了事件循环（改异步） |
| 接管录制 `actions` 为空 | 确认目标页在该账号会话内且是发布相关页；确认 `AH_AI_TAKEOVER` 未被置 0；显式 start 后要点页面而不是别的标签页 |
| 想只录某个页面 | `takeover/start` 传 `pageId`；录制会跟随该账号同域发布页跳转，不录其他站点 |

---

## 8. 验证记录

- 单元/冒烟：`node scripts/run-all.js`（`npm test`）86/91 通过；4 项失败与本模块无关（并行改动基线）：
  `test-manual-platform-identity.js`（`#fBrowserProvider`）、`test-publish-page-guard.js`（汽车之家文章入口）、
  `test-schedule-routing.js` / `test-yiche-login.js`（vm 装载片段里的 `articleCoverErrors` / `loginTtl` 作用域）。
- 真实页面验收（懂车帝 `acc_example`）：snapshot 发现 file input → upload → 再 snapshot；
  发布按钮 dry-run/真实点击均被拦；接管录制 8 个动作（click/input/press/upload，密码掩码）、
  3 张限流截图、选择器建议与 learnPayload；trace 172 行。
- 生产 5178 重启后复验（2026-11-09 22:32）：`/api/meta` 0.7.0、`/api/ai-assist/health` ok、sessions 正常；
  真实发布页 snapshot（10 ref / 1 file input / 截图）、act(wait)、takeover start→get→stop、
  `data:` 页面发布按钮 dry-run 与真实点击均被拦；learn→learned 写入/查询通过后已清空测试规则；
  CLI `health` / `sessions` 正常。自动模式在重启后对 4 个 `need_confirm` 账号自动开录并随状态变化停止。
- 其它隔离实例验收：e2e3 27 项、e2e4 13 项（hover/contenteditable/隐藏节点/隐藏 file input）、
  e2e5 7 项（录制范围 + 跨域 iframe）。
- 证据：`data/ai-assist/snapshots/acc_example/`、`data/ai-assist/takeover/2026-11-09/`、
  `data/ai-assist/traces/2026-11-09/acc_example.jsonl`、`data/ai-assist/e2e-report.json`、
  `data/ai-assist/e2e4-report.json`。

---

## 9. 发布链接入：learned 规则优先 + AI 快照回退（t9）

`lib/publish.js` 在视频发布链里消费 `data/ai-assist/learned.json`，原则是「规则只是补充证据，空规则/开关关闭时行为与之前完全一致」。

### 9.1 开关与环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `AH_AI_LEARN_MIN` | `2` | 一条规则至少被验证成功几次才会被发布链采用 |
| `AH_AI_ASSIST` | 关闭 | `=1` 时，规则缺失/没解决问题才导出快照并让任务停在 `need_confirm` |

规则降级条件：`successCount >= AH_AI_LEARN_MIN` 且 `failCount < successCount`。失败次数追平成功次数后该规则自动失效（不会越用越错）。

### 9.2 接入点（step 名称与行为）

| step | 位置 | 行为 |
| --- | --- | --- |
| `upload-start`（兼容旧写法 `upload`） | `waitUploadStarted` + 上传未开始的救援分支 | 规则 selector 在页面上出现 → 追加「已开始接收」证据；若原本判失败，用该 selector 再 `setInputFiles` 一次 |
| `upload-done` | `waitForUploadComplete` 的 `readyProbe` | 规则 selector 出现 → 追加「上传完成」证据（原有平台证据优先） |
| `cover` | 封面步骤软失败之后 | 用规则 selector 作为 `inputSelectors` 再调用一次 `coverUpload.uploadCover`（不接管 cover-upload 的弹窗流程） |
| `title` / `desc` | `runItem` 文案段 | 规则 selector 插到候选选择器最前面，其余通用兜底不变 |

每次真正采用规则都会：
1. 回写一次 `learn({platform, step, selector, success})`（成功 +1 / 失败 +1）；
2. 在任务步骤里追加一条 `AI 规则命中`，文案形如 `上传视频 → #selector`、`填写标题 → #selector`。

`AH_AI_ASSIST=1` 且规则没解决问题时，会追加 `导出 AI 快照` 步骤（快照路径/ref 数），并把这些情况并入原有完整性检查，终态是 `need_confirm`（不会自动提交，也不会把封面/文案软失败升级成 `failed`）：

- 视频未开始上传：`视频未开始上传，已停止后续确认和发布；已导出 AI 快照 …，可用 /api/ai-assist 接入调试`
- 封面没生效：缺失项 `封面未生效（已导出 AI 快照）`
- 标题/正文没填上：缺失项 `文案未填（已导出 AI 快照）`

### 9.3 接入外部 AI 的闭环

1. 任务停到 `need_confirm`，详情里带快照路径；
2. 打开 `/api/ai-assist`（或 `POST /api/ai-assist/snapshot`）查看 `elements[].ref`，用 `POST /api/ai-assist/act` 让外部 AI/人工操作；
3. 确认可用后 `POST /api/ai-assist/learn` 写入 `{platform, step, selector}`；
4. 同一条规则再成功一次（`successCount` 达 `AH_AI_LEARN_MIN`）后，发布链才会自动采用。

### 9.4 回滚方式

- 运行期：`rm data/ai-assist/learned.json`（或把对应规则的 `successCount` 清零），发布链立刻回到「不使用规则」；
- 代码期：`git revert` 本次 `lib/publish.js` 改动即可，未新增依赖、未改任何平台配置与既有判据。
