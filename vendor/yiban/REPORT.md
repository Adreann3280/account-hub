# 壹伴（yiban.io）浏览器扩展 — 获取与结构报告

- 生成时间：2026-11-18 15:2x（+08:00）
- 目标目录：`vendor/yiban/`
  - `unpacked/` — 解包后的扩展根目录（直接含 `manifest.json`、`js/`、`css/` 等）
  - `download/` — 原始下载物（CRX / ZIP）
  - `REPORT.md` — 本文件
- **未安装到任何系统浏览器**，仅落盘为文件。

---

## 1. 来源

### 1.1 成功的途径

| 项 | 值 |
|---|---|
| 最终下载 URL | `https://cdn.yiban.io/extensions/壹伴小插件12.4.4.crx` |
| 发现该链接的页面 | `https://yiban.io/download`（HTTP 200，页面内 "最新版本：v12.4.4 2026-11-09"） |
| 下载时间 | 2026-11-18 15:23:50（+08:00） |
| 原始文件名 | `壹伴小插件12.4.4.crx` |
| 字节数 | **12,091,487** B（≈ 11.53 MB） |
| Content-Type | `application/x-chrome-package` |
| 是否 Cr24 | **是**（前 4 字节 `43 72 32 34` = `Cr24`） |
| CRX version | **3**（偏移 4，小端 u32 = 3） |
| CRX header 长度 | 1310 B（偏移 8，小端 u32） |
| ZIP 起始偏移 | 1322（12 + 1310），此处为 `50 4b 03 04`（合法 ZIP local file header） |
| 剥离头后 ZIP 大小 | 12,090,165 B |
| CRX SHA-256 | `0a23967d76a674edc6a21d6df7405987b5b0814e5acf5ae859a22df529a6658e` |

落盘文件：

- `download/壹伴小插件12.4.4.crx` — 原始 CRX（12,091,487 B，SHA-256 同上）
- `download/壹伴小插件12.4.4.zip` — 剥离 CRX 头后得到的纯 ZIP（12,090,165 B），可直接用于 `Expand-Archive` / 重新 `--load-extension`
- `download/manifest.pretty.json` — 格式化后的 manifest，便于阅读
- `download/file-list.txt` — `unpacked/` 内全部 2097 个文件的相对路径 + 字节数清单

### 1.2 失败/未采用的途径（按尝试顺序）

**途径 1 — Chrome 应用商店 CRX 直链（失败：网络不可达）**

扩展 ID 已查到：`ibefaeehajgcpooopoegkifhgecigeeg`（来源：`https://chromewebstore.google.com/detail/.../ibefaeehajgcpooopoegkifhgecigeeg`，即 [Chrome Web Store 页面](https://chromewebstore.google.com/detail/%E5%A3%B9%E4%BC%B4-%C2%B7-%E5%B0%8F%E6%8F%92%E4%BB%B6/ibefaeehajgcpooopoegkifhgecigeeg)）。

请求：
```
https://clients2.google.com/service/update2/crx?response=redirect&prodversion=130.0&acceptformat=crx2,crx3&x=id%3Dibefaeehajgcpooopoegkifhgecigeeg%26uc
```
结果：

- DNS 解析正常（`clients2.google.com` → 64.233.188.100/101/102/113/138/139）
- 直连：TCP 连接超时，Node fetch 报 `UND_ERR_CONNECT_TIMEOUT`（约 10 s 后失败）；`curl.exe` 报 `exit 28` / `HTTP 000`
- 走本机系统代理 `127.0.0.1:22491`：`CONNECT` 隧道能建立（`HTTP/1.1 200 Connection established`），但 TLS 握手阶段失败 —— curl 的 schannel 后端报 `schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS (0x8009030e)`
- 结论：本机到 Google 系域名的链路不可用，非扩展本身问题。

**途径 3 — Edge 加载项商店 CRX 直链（失败：404）**

```
https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=redirect&x=id%3Dibefaeehajgcpooopoegkifhgecigeeg%26installsource%3Dondemand%26uc
```
→ **HTTP 404**，响应体 0 字节。

原因：Edge 加载项商店自己的 ID 与 Chrome 不同。壹伴 Edge 版 ID 为 `opgmkccdkhgbenppbopeekfdlancpdgf`（来自 yiban 下载页的 `microsoftedge.microsoft.com/addons/detail/opgmkccdkhgbenppbopeekfdlancpdgf` 链接）。因途径 2 已成功，未再重试。

**未采用的备选源**

| 站点 | 状态 | 说明 |
|---|---|---|
| `https://www.crx4chrome.com/extensions/ibefaeehajgcpooopoegkifhgecigeeg/` | HTTP 200（27.5 KB HTML） | 第三方镜像，仅页面，未取文件 |
| `https://www.ilovechrome.com/zh-cn/extension/ibefaeehajgcpooopoegkifhgecigeeg/` | HTTP **403**（5.7 KB） | 被拦 |
| `https://cdn.yiban.io/extensions/壹伴小插件12.4.2_360.crx` | HTTP 200，11,964,880 B，Cr24/v3 | 360 浏览器专版，**未采用**（与主版本不同构建，只保留主版本） |

> 备注：本次 shell 环境里 `curl.exe`（schannel）与 `Invoke-WebRequest` 均因 `SEC_E_NO_CREDENTIALS` 无法完成 TLS，实际下载与探测全部改用 **Node 24 内置 `fetch`（自带 TLS 栈）** 完成。

---

## 2. 扩展元信息（`unpacked/manifest.json`）

| 字段 | 值 |
|---|---|
| **manifest_version** | **3** |
| name | `__MSG_extensionName__` →（`_locales/zh_CN/messages.json`）**「壹伴 · 小插件」** |
| description | `__MSG_extensionDescription__` → **「简单好用的公众号效率工具」** |
| version | **12.4.4** |
| default_locale | `zh_CN`（另含 `_locales/en`，内容与 zh_CN 相同） |
| author | **未声明**（manifest 无 `author` 字段） |
| homepage_url | **未声明**（manifest 无 `homepage_url` 字段）；实际官网为 <https://yiban.io/> |
| minimum_chrome_version | `95` |
| update_url | `https://clients2.google.com/service/update2/crx` |
| key | 未声明（无签名公钥固定项） |
| icons | 16 / 48 / 128 均指向同一文件 `assets/icons/icon.png` |
| action | popup = `pages/popup-page.html`，icon = `assets/icons/icon.png` |
| options_page / options_ui | 无 |
| devtools_page / commands / declarative_net_request(静态) | 无 |

`update_url` 指向 Chrome 商店，说明这是商店发行版的同款包（官网 CDN 分发同一构建）。

---

## 3. content_scripts

共 **5 组**，`run_at` 全部为 `document_start`。

### 3.1 全部 matches 列表

| # | matches | exclude_matches | run_at | all_frames | css |
|---|---|---|---|---|---|
| 0 | `https://mp.weixin.qq.com/*`<br>`*://*/*` | — | `document_start` | **true** | `assets/css/global.css`, `content-script.css` |
| 1 | `*://mp.weixin.qq.com/*` | — | `document_start` | false | — |
| 2 | `*://mp.weixin.qq.com/*` | `*://mp.weixin.qq.com/cgi-bin/appmsg*` | `document_start` | false | — |
| 3 | `*://mp.weixin.qq.com/cgi-bin/appmsg*` | — | `document_start` | false | — |
| 4 | `*://*.feishu.cn/wiki*`<br>`*://*.feishu.cn/docx*`<br>`*://*.notion.so/*`<br>`*://*.notion.site/*`<br>`*://*.notion.com/*` | — | `document_start` | **true** | `assets/libs/highlight.css` |

**matches 并集（9 条）**

```
https://mp.weixin.qq.com/*
*://mp.weixin.qq.com/*
*://mp.weixin.qq.com/cgi-bin/appmsg*
*://*/*                      <-- 全站注入
*://*.feishu.cn/wiki*
*://*.feishu.cn/docx*
*://*.notion.so/*
*://*.notion.site/*
*://*.notion.com/*
```

### 3.2 是否覆盖 `mp.weixin.qq.com`

**是。** 4 组直接命中 `mp.weixin.qq.com`（第 0、1、2、3 组），并且第 0 组额外带 `*://*/*`，即：

- 在**任意 http/https 页面**上都会注入 `content-script.js` + 14 个第三方库（`all_frames: true`，含 iframe）
- 在公众号后台额外启用 image/docx 相关工具链（第 1 组）、jszip（第 2 组）、富文本/Word 导入（第 3 组，仅 `cgi-bin/appmsg`）

### 3.3 各组注入的 JS 明细

**组 0**（全站 + 公众号，`all_frames: true`）
```
assets/libs/chuangkitApiV4.js
assets/libs/crypto-js-3.1.9-1.min.js
assets/libs/FotorFrame.min.js
assets/libs/gaoding-open-sdk.min.js
assets/libs/jquery.min.js
assets/libs/jquery-qrcode.min.js
assets/libs/Readability.min.js
assets/libs/wangEditorForChat.min.js
assets/libs/emoji.min.js
assets/libs/highcharts.min.js
assets/libs/echarts.min.js
assets/libs/Sortable.min.js
content-script.js                <-- 主入口
assets/libs/medium-editor.min.js
assets/libs/turndown-7.2.1.js
```

**组 1**：`assets/libs/html2canvas.min.js`, `assets/libs/jimp.min.js`, `assets/libs/datepicker.min.js`, `assets/libs/zh-CN.js`, `assets/libs/spectrum.min.js`

**组 2**：`assets/libs/jszip.min.js`

**组 3**：`assets/libs/dark-mode-v2.js`, `assets/libs/mammoth.browser.min.js`, `assets/libs/jszip.min.js`, `assets/libs/docx-preview.min.js`

**组 4**：`assets/libs/highlight.min.js`

---

## 4. 权限清单

### 4.1 `permissions`（12 项）

```
sidePanel
tabs
storage
unlimitedStorage
cookies
notifications
contextMenus
webRequest
proxy
alarms
declarativeNetRequestWithHostAccess
declarativeNetRequestFeedback
```

### 4.2 `host_permissions`

```json
["<all_urls>"]
```

### 4.3 `optional_permissions`

**无**（manifest 未声明该字段）。

### 4.4 `externally_connectable.matches`（14 项）

```
*://yiban.io/*                     *://*.yiban.io/*
*://bosshost/*                     *://10.0.0.54/*
*://yb.miemie.la/*                 *://demo.miemie.la/*
https://localhost:17070/*          http://localhost:7070/*
http://local.yiban.io:7070/*       http://localhost:1380/*
*://mp.weixin.qq.com/*             *://om.qq.com/article/articlePublish
*://tool-gifcrop.soogif.com/gifCrop/res/*
*://frame.getgetai.com/*
```

### 4.5 `web_accessible_resources`

```json
[
  {
    "resources": ["templates/*.html", "assets/*", "mpa-editor.js",
                  "editor-bootstrap.js", "content-script.css", "data-poster.js"],
    "matches": ["<all_urls>"]
  },
  {
    "resources": ["lark-iframe-cors.js"],
    "matches": ["*://*.feishu.cn/*"]
  }
]
```

---

## 5. 关键文件清单

### 5.1 背景页

| 项 | 值 |
|---|---|
| 类型 | **MV3 service worker**（`background.type = "module"`） |
| 路径 | `unpacked/background-script.js` |
| 大小 | 382,055 B |
| 形态 | 单文件 IIFE 打包（`"use strict";(()=>{...})()`），无外部 import，以 `type: module` 注册 |

### 5.2 内容脚本入口

| 项 | 值 |
|---|---|
| 主入口 JS | `unpacked/content-script.js`（**8,283,706 B**，全包最大文件） |
| 主入口 CSS | `unpacked/content-script.css`（491,013 B）+ `assets/css/global.css` |
| 注入方式 | content_scripts 组 0，`document_start`，`all_frames: true` |

### 5.3 其余顶层入口

| 文件 | 大小 (B) | 作用 |
|---|---|---|
| `popup-page.js` | 1,001,682 | 工具栏弹窗逻辑（`pages/popup-page.html`） |
| `popup-page.css` | 35,008 | 弹窗样式 |
| `side-panel-page.js` | 2,081,979 | Chrome 侧边栏（`chrome.sidePanel`） |
| `side-panel-page.css` | 151,204 | 侧边栏样式 |
| `mpa-editor.js` | 2,797,147 | 公众号 MPA 编辑器（`mpa-editor.js.LICENSE.txt` 1,028 B 为其依赖许可） |
| `editor-bootstrap.js` | 603,973 | 编辑器引导/WAR 注入 |
| `intelligent-writing-bootstrap.js` | 53,221 | AI 写作引导 |
| `data-poster.js` | 47,286 | 海报生成（WAR） |
| `lark-iframe-cors.js` | 49,142 | 飞书 iframe CORS（WAR，仅 feishu.cn） |

### 5.4 页面

- `pages/popup-page.html`（558 B）
- `pages/side-panel-page.html`（907 B）

### 5.5 目录结构总览

```
unpacked/
├── manifest.json                     2,928 B
├── background-script.js            382,055 B   MV3 service worker
├── content-script.js             8,283,706 B   内容脚本主入口
├── content-script.css              491,013 B
├── popup-page.js/css             1,001,682 / 35,008 B
├── side-panel-page.js/css        2,081,979 / 151,204 B
├── mpa-editor.js                 2,797,147 B
├── editor-bootstrap.js             603,973 B
├── intelligent-writing-bootstrap.js 53,221 B
├── data-poster.js                   47,286 B
├── lark-iframe-cors.js              49,142 B
├── mpa-editor.js.LICENSE.txt         1,028 B
├── pages/                              2 files
├── _locales/en|zh_CN/messages.json     2 files
├── _metadata/verified_contents.json  329,780 B  (CWS 内容校验清单，侧载时被忽略)
└── assets/                          2,078 files / 17.55 MB
    ├── css/       204 files /  6.21 MB
    ├── libs/       41 files /  5.69 MB
    ├── imgs/     1,592 files /  4.56 MB
    ├── external/  220 files /  1.05 MB
    └── icons/      21 files /  0.03 MB
```

---

## 6. 体积与文件数

| 指标 | 值 |
|---|---|
| ZIP 条目总数 | 2,224（含 127 个目录条目） |
| **解压后文件数** | **2,097** |
| **解压后总字节** | **34,712,782 B = 33.10 MB** |
| 压缩后 CRX | 12,091,487 B ≈ 11.53 MB |
| 压缩比 | ≈ 2.87 : 1 |
| 顶层文件（14 个） | 15,981,372 B = 15.24 MB |
| `assets/` | 17.55 MB（52.9%） |
| `_metadata/` | 0.31 MB |

最大 5 个文件：`content-script.js`(7.90 MB)、`mpa-editor.js`(2.67 MB)、`side-panel-page.js`(1.99 MB)、`assets/libs/html-to-docx.browser.js`(1.60 MB)、`assets/libs/echarts.min.js`(1.21 MB)。

**完整性校验**：manifest 中 40 处文件引用（background、action popup/icon、icons、5 组 content_scripts 的 js/css、WAR 非通配项）**全部存在，0 缺失**。

---

## 7. 兼容性判断（基准：Chromium 145 / Playwright `chromium-1243`）

### 结论：**MV3，可用 `--load-extension` 侧载，基本没问题。**

`manifest_version` 为 **3**，符合 Chromium 145 的要求；`minimum_chrome_version: 95` 远低于 145。判定依据：

- 背景是 **service worker**（`"service_worker": "background-script.js"`, `"type": "module"`），不是 MV2 的 `background.scripts` / `background.page`，因此 **不存在** `chrome.extension.getBackgroundPage()` 依赖问题（全包扫描确认：`chrome.extension.getBackgroundPage`、`chrome.extension.getViews`、`chrome.extension.sendRequest`、`chrome.tabs.executeScript` 命中数均为 0）。
- 使用 MV3 专属 API，反证其为真正的 MV3 构建：
  - `chrome.sidePanel.*`（`open` / `setOptions`，Chrome 114+）—— 出现在 `background-script.js`、`popup-page.js`
  - `chrome.declarativeNetRequest.updateDynamicRules` + `RuleActionType.MODIFY_HEADERS`（Chrome 128+ 支持 requestHeaders 修改）—— `background-script.js` 3 处
  - `permissions` 里的 `declarativeNetRequestWithHostAccess` / `declarativeNetRequestFeedback` 是 MV3 概念
- **无 MV3 版本可下载的问题不存在** —— 拿到的就是 MV3 发行版（12.4.4，2026-11-09 发布）。

### 7.1 但有一处 MV2 残留实现（功能级缺陷，不影响加载）

`background-script.js` 的 `AppmsgAnalysisEnhance.registerAppmsgListReqHijack()` 里仍是 **阻塞式 webRequest**：

```js
chrome.webRequest.onBeforeRequest.addListener(
  i.onRequestListener,
  { urls: ["*://mp.weixin.qq.com/misc/appmsganalysis?*"] },
  ["blocking"]            // <-- MV3 不允许
);
```

其 listener 返回 `{ redirectUrl: d.genApiUrl("https://mp.weixin.qq.com/misc/appmsganalysis", ...) }`，用于劫持并重定向「公众号数据统计」请求以注入 `beginDate`/`endDate` 参数。

- MV3 下 `webRequest` 只能**观察**，`"blocking"` 会直接抛错（`'blocking' is not allowed`），且该调用**外层没有 try/catch**。
- 后果：这一子功能（文章数据分析日期增强）在 MV3 下失效，扩展其余部分不受影响。

其他 `chrome.webRequest.*.addListener` 用法（`onBeforeRequest` 不带 `["blocking"]`、带 `["requestBody"]`、`onCompleted`）在 MV3 下是合法的观察式用法，正常。

### 7.2 侧载时需要知道的几点

1. `host_permissions: ["<all_urls>"]` + content_scripts 组 0 的 `*://*/*` → 扩展会向**每一个** http/https 页面（含所有 iframe）注入 `content-script.js` + 14 个库。在 Playwright 里会明显拖慢任意页面，建议侧载后只在需要的页面启用。
2. `web_accessible_resources[0].resources` 里的 `templates/*.html` 在包内**无对应 `templates/` 目录**（其他 40 处引用均存在）。这是空通配，Chromium 只会静默不匹配，不会报错。
3. `_metadata/verified_contents.json`（329,780 B）是 Chrome 商店的内容校验清单，unpacked 侧载时被忽略，可保留也可删除。
4. `background-script.js` 以 `"type": "module"` 注册，但内容是 IIFE，无 import/export —— 能正常工作，无需改写。

---

## 8. 包内行为记录（仅记录，不下结论）

### 8.1 自动下载 / 安装行为

- **未发现 `chrome.downloads` 调用**，`permissions` 里也没有 `downloads`。
- `createObjectURL` 共 12 个文件引用（`content-script.js` 34 次、`background-script.js` 2 次等），配 `a.download` / `download="..."`（`content-script.js` 2 处、`mpa-editor.js` 6 处），属于**用户触发的图片/文档导出**，不是静默下载。
- 未见 `chrome.management.installExtension`、未见把 crx 写入磁盘再安装的代码。

### 8.2 代理相关（`chrome.proxy` 权限的唯一使用者）

`background-script.js` 内 `pluginName = "UpgradeProxy"` 的插件：

- 触发条件：`newestVersion`（服务端下发） > 本地 `extensionVersion`，且 `fetch("https://www.google.com/", ...)` 拿不到 404（即判定「连不上 Google API」）
- 行为：`fetch("${hosts.web}/extension/proxy.pac")` → 取到 PAC 文本后 `chrome.proxy.settings.set({ value: { mode: "pac_script", pacScript: { data } }, scope: "regular" })`，即设置**浏览器级 PAC 代理**
- `hosts.web` = `https://yiban.io`，故 PAC 地址为 `https://yiban.io/extension/proxy.pac`
- **实测该 URL 当前返回 HTTP 200、响应体 0 字节（空）**，因此该代理功能当前实际不下发任何代理规则；`checkPacScriptIsValid()` 在连不上 Google 时也会 `clearProxyConfigs()` 回滚

### 8.3 卸载回传

```js
chrome.runtime.setUninstallURL(
  "https://yiban.io/extension_uninstalled?installedAt=<ts>&userId=<id>&v=<ver>"
);
```

### 8.4 外链域名统计（全包 js/html/css 扫描，去重 100 个 host）

高频：`cdn.yiban.io`(640)、`www.w3.org`(413，SVG 命名空间)、`mp.weixin.qq.com`(170)、`mmbiz.qpic.cn`(81)、`schemas.openxmlformats.org`(69，docx)、`mmbiz.qlogo.cn`(67)、`yiban.io`(65)、`github.com`(50，多为库文档链接)、`img.t.sinajs.cn`(20)。

壹伴自有域：`yiban.io`、`cdn.yiban.io`、`assets.yiban.io`、`api.yiban.io`、`upload.yiban.io`、`t.yiban.io`、`note.yiban.io`、`notecdn.yiban.io`、`bandu.yiban.io`、`ab.yiban.io`、`wximg.yiban.io`。

第三方：`mpa.oss-cn-hangzhou.aliyuncs.com`(12)、`www.chuangkit.com`(6，创客贴 SDK)、`sdk.fotor.com.cn`(2，Fotor)、`open-v3.gaoding.com` / `sso.my.gaoding.com`（稿定设计，含 dev/fat/stage 环境地址）、`frame.getgetai.com`、`web.huixieai.cn`(9)、`ip.taobao.com`（`http://ip.taobao.com/service/getIpInfo.php?ip=myip` 取 IP 归属地）、`clients2.google.com`(2，`update_url`)。

---

## 9. 附：复现步骤

```powershell
# 1) 下载
#    https://cdn.yiban.io/extensions/壹伴小插件12.4.4.crx   (HTTP 200, 12,091,487 B, Cr24 v3)

# 2) 剥离 CRX3 头（magic 4 + version 4 + headerLen 4 + header）
#    zipStart = 12 + readUInt32LE(8) = 12 + 1310 = 1322
#    fs.writeFileSync("out.zip", crx.subarray(1322))
#    校验 out.zip 前 4 字节 == 50 4B 03 04

# 3) 解包（yauzl@3.4.0，逐 entry openReadStream 落盘）
#    → 2097 files / 34,712,782 B / 33.10 MB
```

已清理临时脚本，`download/` 内只保留：`壹伴小插件12.4.4.crx`、`壹伴小插件12.4.4.zip`、`manifest.pretty.json`、`file-list.txt`。
