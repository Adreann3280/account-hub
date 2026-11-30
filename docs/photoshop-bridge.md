# Photoshop 图层替换 / 拖动 桥接

> 目标：任意 PSD，按「图层名」或「当前选中图层」把某张图的图层内容换成新图，然后在画布上拖动 / 缩放定位，写回 Photoshop 并导出。
> 本文件是**前后端 / MCP 工具的接口契约**，实现见 `lib/photoshop.js`（Node 侧）、`lib/ps-jsx.js`（ExtendScript 侧）、`scripts/ps/host.ps1`（COM 宿主）、`public/ps.html` + `public/ps.js`（编辑器）。

## 0. 运行前提与两种后端

| 后端 | 触发条件 | 说明 |
|---|---|---|
| `photoshop` | 默认 | 通过 COM 驱动本机 Photoshop。**优先 attach 已经运行的 PS**（用户自己开的那种），attach 不到才尝试 `New-Object -ComObject Photoshop.Application` 启动 |
| `mock` | `AH_PS=mock` | 无 PS 时的演示/自测后端：虚拟文档 + 虚拟图层，几何、拖动、替换、导出全部可用，仅不产生真 PSD |

环境变量：

| 变量 | 默认 | 作用 |
|---|---|---|
| `AH_PS` | `auto` | `auto` / `mock` / `off` |
| `AH_PS_POWERSHELL` | `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` | COM 宿主（必须是 Windows PowerShell 5.1：`Marshal.GetActiveObject` 在 pwsh 7 里没有） |
| `AH_PS_TIMEOUT_MS` | `60000` | 单次 JSX 调用超时 |

**启动 PS 失败时的错误（本机实测就是这种情况）**：Adobe 正版校验弹窗
「您下载并安装的软件不包含正版 Adobe 软件；为此，该产品将无法正常启动。」→ COM 报
`CO_E_SERVER_EXEC_FAILURE (0x80080005) Server execution failed`。桥接层**不做任何绕过**，
只把错误翻译成中文提示：请先手动打开 Photoshop（或改用 `AH_PS=mock`）。

---

## 1. HTTP 接口

所有接口都在 `127.0.0.1:5178`，前缀 `/api/ps`，返回 `{ ok: true, ... }` 或 `{ ok: false, error, code }`。

### GET `/api/ps/status`

```jsonc
{
  "ok": true,
  "backend": "photoshop",      // photoshop | mock
  "available": true,           // 后端可用（PS 进程可 attach 或 mock 打开）
  "running": true,             // PS 进程是否在运行
  "attached": true,            // 是不是 attach 到已有实例（false = 本次由桥接启动）
  "version": "26.0.0",         // PS 版本；mock 为 "mock"
  "documents": [               // 已打开的文档
    { "index": 0, "name": "示例-封面模板.psd", "title": "示例-封面模板.psd", "width": 1080, "height": 1080, "active": true }
  ],
  "activeDocument": 0,         // 当前活动文档 index，没有则 null
  "note": "",                  // 面向用户的补充说明（如 mock 模式提示）
  "error": ""                  // available=false 时的中文原因
}
```

### POST `/api/ps/connect`

`{ "launch": false }` → 尝试 attach（`launch:true` 时允许桥接启动 PS）。返回同 status 结构。

### POST `/api/ps/open`

`{ "path": "D:\\templates\\封面.psd", "documentTitle": "..." }` → 在 PS 里打开 PSD（mock 下创建虚拟文档）。
返回 `{ ok, document }`（结构与 inspect 的 `document` 相同）。

### GET `/api/ps/inspect?document=0`

返回当前文档的完整状态，**这是编辑器的唯一数据源**：

```jsonc
{
  "ok": true,
  "document": {
    "index": 0, "name": "封面.psd", "title": "封面.psd",
    "path": "D:\\templates\\封面.psd",
    "width": 1080, "height": 1080, "resolution": 72, "mode": "RGB", "profile": "sRGB IEC61966-2.1"
  },
  "layers": [                  // 扁平列表，按「上到下」顺序；depth 表示层级
    {
      "id": "12",              // PS 图层 id（字符串；mock 下为 mock 序号）
      "name": "主图",
      "type": "normal",        // normal | smartObject | text | group | other
      "visible": true,
      "opacity": 100,          // 0-100
      "blendMode": "正常",
      "depth": 0,              // 0 = 顶层
      "parentId": null,
      "bounds": [240, 180, 840, 780],   // 文档坐标 [left, top, right, bottom]，像素
      "editable": true,        // 可替换/可拖动（group 不可）
      "imageUrl": "/api/ps/layer-image?document=0&layer=12&v=<hash>",  // 该图层单独导出的 PNG（透明底、文档尺寸对齐）
      "hasImage": true
    }
  ],
  "meta": { "exportedAt": "2026-11-18T07:40:00.000Z", "layerImages": { "ok": 4, "failed": 0 }, "note": "" }
}
```

约定：
- `bounds` 用**文档坐标系**（左上原点，像素），整数。
- `imageUrl` 只能用于 `<img>` 显示；canvas 叠加时按 `bounds` 定位、按 `opacity` 设 alpha、按 `blendMode` 映射 `globalCompositeOperation`（映射不上的按 `source-over`）。
- `group` 类型不参与拖动/替换，只作为分组标题渲染。
- 文本层 `type: "text"` 同样有 `imageUrl`（PS 导出的就是渲染后的像素）。

### POST `/api/ps/replace-layer`

```jsonc
// 请求
{
  "document": 0,
  "layer": "12",              // 图层 id；或 "主图"（按名字找，唯一匹配才生效）
  "imagePath": "E:\\uploads\\new.png",   // 服务端可读的绝对路径
  "fit": "cover",             // cover(填满裁剪) | contain(完整放进去) | stretch(拉伸) | none(原始大小居中)
  "align": "center"           // center | left | right | top | bottom | topleft ...
}
// 返回
{ "ok": true, "layer": { "id": "12", "name": "主图", "bounds": [240,180,840,780] }, "method": "smartObject", "note": "" }
```

规则：
1. 目标层是普通像素层 → 先 `convertToSmartObject()`（保留名字/混合模式/不透明度/蒙版），再替换内容；
2. 已经是智能对象 → 直接替换内容；
3. 替换后按 `fit`/`align` 把新内容**规整到操作前的图层可视框**里，保证「换图只换内容，不改版式」；
4. `imagePath` 支持 jpg/png/webp/psd/tiff；文件不存在直接 400。
5. 返回的 `bounds` 是替换后的真实可视框，前端据此刷新 `imageUrl`（`v` 参数会变）。

### POST `/api/ps/move-layer`

```jsonc
// 绝对定位
{ "document": 0, "layer": "12", "x": 240, "y": 180 }
// 相对位移
{ "document": 0, "layer": "12", "dx": -20, "dy": 15 }
// 返回
{ "ok": true, "layer": { "id": "12", "bounds": [220, 195, 820, 795] } }
```

### POST `/api/ps/transform-layer`

```jsonc
{ "document": 0, "layer": "12", "scale": 120, "rotation": -5, "opacity": 80, "visible": true }
// scale 为百分比（相对当前大小）；width/height（像素）二选一也可以
{ "ok": true, "layer": { "id": "12", "bounds": [...], "opacity": 80 } }
```

### GET `/api/ps/layer-image?document=0&layer=12&v=xxx`

直接返回该图层的 PNG（`image/png`），透明底，画布尺寸 = 文档尺寸（未裁切，前端按 `bounds` 放）。
`v` 是缓存戳，服务端可忽略；图层几何变化后 `imageUrl` 的 `v` 会变。

### POST `/api/ps/export`

```jsonc
{ "document": 0, "format": "png", "width": 1080, "path": "" }   // path 省略 → 存到 data/ps/exports/
// 返回
{ "ok": true, "path": "E:\\...\\data\\ps\\exports\\封面-20261118-154000.png", "url": "/ps-exports/封面-20261118-154000.png", "bytes": 123456, "width": 1080, "height": 1080 }
```

### GET `/api/ps/templates`

列出 `data/ps/templates/*.psd`（内置示例模板），返回 `[{ name, path, width?, height?, size, mtime }]`。

### POST `/api/ps/sample`

`{ "path": "", "width": 1080, "height": 1080, "title": "星车场" }` → 生成一个演示用 PSD（背景 + 主图占位 + 标题文字），
mock 下生成虚拟文档。返回 `{ ok, document }`。

---

## 2. 错误码

| code | HTTP | 含义 / 前端动作 |
|---|---|---|
| `PS_UNAVAILABLE` | 503 | PS 起不来或没运行；提示「请先手动打开 Photoshop」+ 给出 mock 开关提示 |
| `PS_NO_DOCUMENT` | 409 | 没有打开的文档；引导去 `/ps.html` 打开 PSD |
| `PS_LAYER_NOT_FOUND` | 404 | 图层名/ id 找不到；提示从列表里选 |
| `PS_LAYER_AMBIGUOUS` | 409 | 按名字匹配到多个图层；要求改用 id |
| `PS_LAYER_READONLY` | 409 | 组/背景层不可编辑（背景层需先转普通层） |
| `PS_IMAGE_MISSING` | 400 | 替换图路径不存在 |
| `PS_IMAGE_UNSUPPORTED` | 400 | 扩展名不支持 |
| `PS_TIMEOUT` | 504 | JSX 超时（默认 60s） |
| `PS_JSX_ERROR` | 502 | PS 里抛错，`detail` 带 ExtendScript 的原始 message |

所有错误响应都带 `error`（中文，可直接展示）与 `code`。

---

## 3. 编辑器页面（public/ps.html）

布局：左侧「文档 / 图层树」，中间画布，右侧「选中图层属性 + 操作」。

必须做到：
1. **图层树**：按 `depth` 缩进；显示类型图标、可见性、不透明度；点击选中；组不可拖动。
2. **画布**：
   - 按 `document.width/height` 等比缩放显示，画布上叠加每个图层的 `imageUrl`（`position:absolute`，`left/top/width/height` 用 `bounds` × 缩放比）。
   - **选中层可拖动**：`pointerdown` 记起点，`pointermove` 实时改 CSS 变换（本地即时反馈，不等 PS），`pointerup` 提交 `POST /api/ps/move-layer`（绝对坐标，按缩放比换算回文档像素）；提交成功后刷新该层 `imageUrl`（`v` 变化）。
   - **选中层可缩放**：右下角/边缘的缩放手柄，或按住 `Shift` 滚轮；提交 `POST /api/ps/transform-layer`（`scale` 百分比）。
   - 拖动过程中按住 `Alt` → 复制一份再拖动（可选，做不到就禁用并说明）。
3. **替换图片**：拖文件到画布 = 替换**当前选中图层**；或点「替换选中层图片」。文件选择必须走 `public/app.js` 的 `openFilePicker()`（项目规则，`scripts/test-file-picker-guard.js` 会静态检查），上传走现有上传接口拿到 `imagePath` 后再调 `/api/ps/replace-layer`。
4. **顶栏**：后端状态（photoshop / mock）、文档名与尺寸、`刷新`、`导出 PNG`、打开 PSD（输入路径）。
5. **反馈**：每次写操作显示「已提交」/错误原文；PS 不可用时整页展示引导（先手动打开 PS，或用 `AH_PS=mock` 启动服务看演示）。
6. 复用 `public/styles.css` 的现有视觉（卡片、按钮、kpi 行），不要引入新框架、不要用 CDN。

入口：`工具箱`（`public/index.html` 的 `#view-tools`）里加一张卡片链到 `/ps.html`。

---

## 4. 怎么用（上手）

### 4.1 打开编辑器

浏览器打开 `http://127.0.0.1:5178/ps.html`，或从左侧「工具箱」里的 **Photoshop · 图层模板** 卡片点进去。

- 顶栏徽标三种状态：**已连接**（真实 PS）、**模拟模式**（`AH_PS=mock` 或页面里点了「模拟」）、**未连接**（PS 没开 / 起不来，页面会给出中文引导）。
- 本机 PS 因为 Adobe 正版校验弹「不包含正版 Adobe 软件」起不来（`CO_E_SERVER_EXEC_FAILURE`）。**桥接层不做任何绕过**：
  只要你自己把 PS 打开（任何方式起得来都行），点顶栏「连接 Photoshop」，`Marshal.GetActiveObject` 就会 attach 上去，功能完全可用。
- 想先看效果：点顶栏「模拟」（等价 `POST /api/ps/mock {"enabled":true}`），或启动服务前设 `AH_PS=mock`。

### 4.2 一次完整的替换 + 拖动

1. **打开模板**：点「示例模板」生成一份演示文档，或在「打开 PSD」里填绝对路径（`data/ps/templates/` 下放你的 PSD 就会出现在下拉里）。
2. **选图层**：左侧图层树点一下（组不能换图；背景层可以，JSX 会先复制副本再动）。
3. **换图**：把图片拖到画布上，或点「替换选中层图片」。上传落 `data/ps/inputs/`；`fit` 默认 `cover`（可选 `contain/fill/none`），替换后自动按原可视框回位。
4. **拖动定位**：在画布上按住选中层拖 → 松手才写回 PS；右下角手柄或 `Shift` + 滚轮缩放。
5. **导出**：顶栏「导出 PNG」，文件落 `data/ps/exports/`，回执里有 `url` 可以直接在浏览器打开。

### 4.3 用 MCP 工具（AI 侧）

`mcp/account-hub-mcp.js` 已注册 6 个工具：`ah_ps_status`、`ah_ps_inspect`、`ah_ps_templates`、`ah_ps_replace_layer`、`ah_ps_move_layer`、`ah_ps_export`。
写操作必须带 `confirm: true`，否则本机直接拦下（`CONFIRM_REQUIRED`），不会发请求。

### 4.4 自测

```powershell
node scripts\test-ps-bridge.js     # 33 项：JSX 生成 + 模拟后端 + 扩展接线 + 路由静态断言
node scripts\test-ps-ui.js         # 100 项：编辑器页面/脚本静态断言
node scripts\test-mcp-ps-tools.js  # 18 项：MCP 工具入参与 confirm 拦截
```

三者都在 `scripts/run-all.js` 的自动发现范围里（`npm test` 会跑到）。

### 4.5 排障

| 现象 | 原因 / 处理 |
|---|---|
| 点「连接 Photoshop」报「没有检测到正在运行的 Photoshop」 | PS 没开，或开了但被正版弹窗挡在启动前。先手动打开 PS。 |
| 报 `PS_TIMEOUT` | JSX 卡在某个模态对话框（缺字体、缺配置文件、脚本警告）。切到 PS 手动关掉弹窗再重试，或调大 `AH_PS_TIMEOUT_MS`。 |
| 报 `PS_LAYER_AMBIGUOUS` | 图层名重复，改用图层 id。 |
| 换完图但画布上那层没变 | 真实后端下图层图是「隔离导出」的缓存；刷新一次（`inspector` 会重新导出）。模拟模式下应立刻变。 |
| 模拟模式文档越积越多 | 上限 8 份，超出自动丢最早的；`POST /api/ps/mock {"enabled":true,"reset":true}` 可清回默认示例。 |
