# 壹伴（Yiban）扩展 · 随公众号窗口加载

> 目标：account-hub 打开「微信公众号 · 创作平台」时，自动把壹伴小插件侧载进那个账号的浏览器窗口，用户不用自己装扩展。

## 1. 文件在哪

| 路径 | 内容 |
|---|---|
| `vendor/yiban/unpacked/` | 解包后的扩展本体（MV3，`manifest.json` 在根），运行时就加载这里 |
| `vendor/yiban/download/` | 原始 CRX（`壹伴小插件12.4.4.crx`）+ 剥头后的 ZIP + `manifest.pretty.json` + `file-list.txt` |
| `vendor/yiban/REPORT.md` | 获取过程与包内容分析（来源、manifest 细节、MV2 残留等） |

当前版本 **12.4.4**（manifest_version **3**，`minimum_chrome_version: 95`），来源 `https://cdn.yiban.io/extensions/壹伴小插件12.4.4.crx`。
Chrome 应用商店的 CRX 直链在本机不通（TLS 失败），Edge 商店没有这个 ID，所以走官网 CDN。

## 2. 怎么接进去的

Playwright 的持久化上下文只认 `--load-extension` / `--disable-extensions-except` 两个启动参数，而且必须 `headless: false`（本项目本来就是有头模式）。

- `lib/extensions.js`：读 `vendor/yiban/unpacked/manifest.json`，产出
  - `forPlatform(platform)`：该平台要不要挂（默认只有 `wechat`）
  - `launchArgs(list)` → `--disable-extensions-except=<dir>` + `--load-extension=<dir>`
  - `ignoreDefaultArgs(list, base)`：**额外追加 `--disable-extensions`**。Playwright 1.64 的默认参数里带了这个开关（`playwright-core/lib/coreBundle.js:36227`），不覆盖掉的话扩展永远加载不上。
  - `inspect(context, waitMs)`：等 `chrome-extension://…` 的 service worker 起来，返回 `{ ok, workers, ids }`
- `lib/browser.js`：`openAccount()` 启动浏览器时把上面两个参数拼进 `args`，启动后用 `extensions.inspect()` 探测；结果写进 `sessions[accId].extensions / extensionState`，`sessionInfo()` 对外透出。
- `server.js`：`GET /api/extensions` 返回扩展清单 + 当前挂着它的会话；`POST /api/accounts/:id/open` 的回执里带 `extensions: { requested, loaded, state }`，并往账号日志写一条「已侧载扩展 壹伴（已生效）」或「已请求侧载扩展 壹伴，但没检测到扩展 service worker」。

公众号账号实测：`open` 回执 `extensions.loaded = true`，
`workers = ['chrome-extension://jnclpngakknmaipmnckhldieimdgmkok/background-script.js']`。

## 3. 配置

| 变量 | 默认 | 作用 |
|---|---|---|
| `AH_YIBAN` | `on` | `on` 只给白名单平台挂；`all` 给所有平台挂；`off` 完全关闭 |
| `AH_YIBAN_PLATFORMS` | `wechat` | 逗号分隔的平台 id 白名单（`wechat,channels` 这种） |
| `AH_YIBAN_DIR` | `vendor/yiban/unpacked` | 扩展目录，换版本/换来源时指过去 |

改完要重启服务（`POST /api/system/restart {"confirm":true}`）才生效——启动参数只在开浏览器时用一次。
已经在跑的窗口不会自动获得扩展，要关掉那个账号的浏览器再重新打开。

## 4. 已知的坑

- **MV2 残留**：包内 `background-script.js` 的 `AppmsgAnalysisEnhance` 还在用 `chrome.webRequest.onBeforeRequest.addListener(..., ["blocking"])`。MV3 下这个调用会抛错且没 try/catch，结果是「文章数据分析日期增强」这一个子功能失效，**不影响扩展加载和主体功能**。
- **PAC 代理**：扩展里的 `UpgradeProxy` 会拉 `https://yiban.io/extension/proxy.pac` 并设置浏览器级 PAC。实测该地址返回 200 但 0 字节，当前不下发任何规则；如果哪天开始下发，账号的代理设置会被它改写，需要留意（介意的话把 `AH_YIBAN=off`）。
- **`web_accessible_resources` 里的 `templates/*.html`** 是空通配（包内没有这个目录），Chromium 静默忽略，不算缺失。
- 扩展对 `*://*/*` 也注入了 `content-script.js`（8.28 MB，`all_frames`），会拖慢首屏一点点；只在需要它的账号上挂（默认就是只有公众号）。

## 5. 升级 / 换版本

1. 直接跑脚本（会下载、剥 CRX3 头、解包、校验 manifest）：

   ```powershell
   node scripts\fetch-yiban.js                                  # 官方 12.4.4，写 vendor/yiban/{download,unpacked}
   node scripts\fetch-yiban.js --out tmp\yiban --url <crx 地址>  # 换版本先试到临时目录
   ```

2. 确认新 `manifest.json` 的 `manifest_version` 还是 3（脚本会提示）。
3. 重启服务，打开公众号账号，看 `GET /api/extensions` 里的 `version` 和打开回执的 `extensions.loaded`。

> `vendor/yiban/unpacked/` 和 `vendor/yiban/download/` 都在 `.gitignore` 里（33MB 二进制、可重建），
> 仓库里只保留 `vendor/yiban/REPORT.md` 这份说明。
