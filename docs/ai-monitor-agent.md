# AI 发布监控 · 本机 Agent 模式

面板「AI 发布监控」原来把异常日志发给外部 OpenAI 兼容接口做诊断。一旦模型接口不可用（403／欠费），
诊断就断了，而发布任务还在失败。**Agent 模式改成工单队列**：面板不再调用任何外部大模型，
只把异常任务写成「工单」入队；由本机 AI Agent（WorkBuddy / 任何能跑 shell 的 Agent）
通过 HTTP 长轮询领单、读上下文、回写诊断报告。发布动作仍由「一键分发」决定，Agent 只写建议。

## 开启

1. 面板 → AI 发布监控 → 选中「本机 Agent」，勾选「后台异常监控」，保存。
   agent 模式不需要接口地址和模型名称，`configured` 恒为 true；这两个字段留空（空串或不传）时
   **沿用已存的地址/模型/apiKey**，切回 api 模式配置仍在，不会被抹掉。
2. 在本机启动 watcher（服务需在运行）：

```bash
node scripts/ai-monitor-agent.js watch --idle-exit 1200
```

3. 面板 `#aiMonitorAgentState` 显示「已接入（上次心跳 …）」即接通；
   异常任务每分钟检查一次，命中 `failed / need_confirm / blocked` 的会入队（一次一个），
   面板「待处理工单」里出现 `req_…` 工单号。
4. watcher 领到工单会打印 `{ok:true, items:[{request, context}]}` 并退出 0 —— 由 Agent
   读这份 JSON、做出判断，再用 `report` 子命令把结论写回面板。

## CLI

零依赖纯 Node，输出 JSON，`--base` 默认 `$AH_BASE` 或 `http://127.0.0.1:5178`。

```bash
node scripts/ai-monitor-agent.js status                          # settings / tasks / pending / reports / cursor
node scripts/ai-monitor-agent.js inbox [--status pending] [--cursor 0] [--wait 25]
node scripts/ai-monitor-agent.js context --id req_20261110-181500-1a2b
node scripts/ai-monitor-agent.js claim --ids req_a,req_b [--by workbuddy]
node scripts/ai-monitor-agent.js report --id req_a --file result.json
node scripts/ai-monitor-agent.js report --id req_a --text "…" --verdict 已提交待审 --next "10 分钟后回查"
node scripts/ai-monitor-agent.js watch [--wait 25] [--idle-exit 1200] [--by workbuddy] [--json]
```

- `--json` 把输出压成单行（默认缩进 JSON）；两者都是 JSON，便于机器解析。
- `report --file -` 从 stdin 读 JSON：`{text, verdict?, cause?, next?, needsCheck?, force?}`；
  命令行参数会覆盖文件里的同名字段。
- `watch` 循环：`POST heartbeat` → `GET inbox?wait=…&cursor=…`；有工单就 `claim` 后逐条取 `context`，
  一次性输出 `{ok:true, items:[…]}` 并**退出 0**；空闲累计超过 `idle-exit` 秒输出
  `{ok:true, idle:true, cursor}` 并**退出 3**；连不上服务打 stderr 并**退出 2**。
  `--by` 默认 `workbuddy`，同时跑多个 watcher 时必须给不同 `--by`：claim 对「同一 by」幂等，
  同名 watcher 会重复领同一张单、后写报告的那个拿到 409。
- 其它失败一律 `{ok:false, error}` + 退出 1。

## 接口契约

所有路由都追加在原有 5 个路由之后，原有行为不变。`settings` 对象：
`{provider:'api'|'agent', baseUrl, model, enabled, hasApiKey, configured, busy, lastError, lastCheckedAt, agentLastSeen, pendingCount}`。
agent 模式下 `configured` 恒 true、`agentLastSeen` 是内存态（进程重启后为 null），永不返回 apiKey 明文。
保存时 `provider:'agent'` 不校验 baseUrl/model，留空或字段缺失都沿用已存值；`provider:'api'` 仍按原规则
校验（HTTPS 或本机 HTTP、模型名非空）并覆盖。

### 工单文件 `<dataDir>/ai-monitor/inbox.json`

```json
{"seq":12,"items":[{"id":"req_20261110-181500-1a2b","seq":12,"jobId":"job_1","accountId":"acc_1",
  "title":"…","platform":"douyin","platformName":"抖音","contentType":"video","mode":"submit",
  "reason":"auto","status":"pending","createdAt":"ISO","claimedAt":null,"claimedBy":"",
  "doneAt":null,"reportId":null,"fingerprint":"sha256"}]}
```

原子写：tmp 文件以 0600 创建，写完后 rename 覆盖正式文件（rename 前崩溃不会留下半个 inbox.json）。
最多 200 条，超出先丢最旧的 `done`/`skipped`；**全未完成时宁可超限也不丢**。
同一 `jobId+accountId` 已有 `pending`/`claimed` 工单时不重复入队，直接返回那一条。
`reason=auto` 且 `seen[jobId/accountId]` 等于当前指纹时跳过 —— 与 api 模式同一套去重语义。

### 路由

| 路由 | 说明 |
| --- | --- |
| `GET /api/ai-monitor/status` | `{ok, settings, tasks, reports, pending, cursor}`。`tasks[i].requestId` 指向该任务未完成工单；`pending` 只含 `pending/claimed`，按 createdAt 倒序，带 `ageSec`；`cursor` 是当前最大 seq |
| `GET /api/ai-monitor/inbox?cursor=0&wait=0&status=pending` | `{ok, cursor, items}`。返回 `seq > cursor` 且状态匹配（默认 `pending+claimed`）的工单；`wait` 0..25 秒，无新工单时挂起，期间有新工单或状态变化立即返回，超时返回 `items: []`、`cursor` 原样 |
| `GET /api/ai-monitor/context?id=<requestId>` | `{ok, request, context}`；`context` 含 `jobId/jobStatus/jobTitle/contentType/mode/account{nickname,platform,platformName,group}/item{status,executionStatus,platformStatus,stage,message,goal,steps}/recentReports`。steps 取最后 20 条、detail 截断 800，recentReports 取同账号最近 2 条、text 截断 600，**全部过 redact()**。工单不存在 404 |
| `POST /api/ai-monitor/claim` | 入 `{ids:[], by:'workbuddy'}`，出 `{ok, claimed, skipped:[{id,reason}]}`；reason 为 `not_found`/`done`/`claimed_by_other`。同一 `by` 重复 claim 幂等；claimed 超过 10 分钟可被他人接管（防 Agent 掉线卡死）。**读接口会把过期的 `claimed` 当 `pending` 返回**（`inbox`/`status.pending` 的 `status` 字段也是 `pending`），所以 watcher 重启后能自动接回卡住的工单，不需要手工 `claim --ids`；inbox.json 里的 `status` 仍是 `claimed`，只影响读取视图 |
| `POST /api/ai-monitor/report` | 入 `{id, text, verdict?, cause?, next?, needsCheck?, source?, force?}`；text 非空且 ≤16000（否则 400），工单不存在 404，已完成且无 `force` 返回 409。写出 `{id:'rep_…', requestId, jobId, accountId, at, text, source, verdict, cause, next, needsCheck}`，工单置 `done` 并记 `reportId`，同时更新 `seen` 指纹，使同一异常不会立刻被自动再入队 |
| `POST /api/ai-monitor/heartbeat` | 入 `{by}`，出 `{ok, at}`，更新 `agentLastSeen` |
| `POST /api/ai-monitor/analyze` | api 模式行为不变；agent 模式入队并返回 `{ok:true, queued:true, requestId}` |
| `POST /api/ai-monitor/test` | agent 模式返回 `{ok:true, provider:'agent', text:'本机 Agent 模式无需连接测试'}` |

`tick()` 每 60 秒：agent 模式只入队（不发网络请求）；api 模式完全保持原样；两种模式在 `enabled`
关闭时都不动。

`verdict` 建议取值：`已发布` / `已提交待审` / `未提交` / `需人工核对` / `失败`。
`verdict/cause/next` 各截断 500 字符并脱敏。

## 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| 面板显示「尚未检测到 Agent 在听」 | watcher 没启动或已空闲退出。重新 `watch`；服务重启后 `agentLastSeen` 会归零，必须重启 watcher |
| `watch` 立刻退出 2 | 连不上服务：确认 account-hub 在 5178，或用 `--base http://127.0.0.1:<端口>`、`AH_BASE` |
| `watch` 退出 3 | 空闲超过 `--idle-exit`（默认 1200 秒）没有新工单，正常退出，不是错误 |
| 工单一直 `pending`，Agent 说拿不到 | 检查 `claim` 返回的 `skipped.reason`：`claimed_by_other` 说明别的 watcher 已领（10 分钟未回写才可接管）；`done` 说明已写过报告 |
| `report` 返回 409 | 工单已完成，确认要覆盖加 `--force` |
| 任务列表有异常但没入队 | 该异常指纹已在 `seen` 里（之前诊断过且任务没变化）；或已有未完成工单；或面板「后台异常监控」没开 |
| 面板看不到报告 | 报告写回后 `/status` 的 `reports[0].source` 应为 `agent`；前端来源标签显示「本机 Agent」 |
| 上下文里出现 `[已隐藏]` | 这是脱敏结果：`token=`、`password=`、`Bearer …` 与实际 apiKey 都会被替换，属预期 |

自测：`node scripts/test-ai-monitor.js`（覆盖 api 模式回归、脱敏、去重/重启去重、工单入队与幂等领单、
上下文脱敏、报告回写、agent 模式零网络请求、长轮询计时、前端 agent 模式 UI）。
这个脚本依赖 playwright 起无头浏览器，**不在默认 `npm test` 的用例集里** —— 改 AI 发布监控模块必须单独跑它。
