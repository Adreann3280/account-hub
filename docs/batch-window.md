# 批次台（batch-window）

面向「同一批素材分发到多个平台」的轻量工作面：把视频、封面、基准文案收进一个批次，按平台生成待办行，逐行微调后复制到平台后台；再把平台返回的发布链接贴回来，用链接校验器检查「发错平台 / 链接不对 / 封面不对」。

## 打开方式

- 顶部工具栏「▣ 批次台」按钮；窗口可以拖动标题栏移动、右下角缩放，位置与尺寸记在 localStorage（`ah.batchWindowState.v1`）。
- 也可以从控制台任意页面打开；它不依赖当前视图。
- 想把它变成真正的独立窗口：把标题栏**拖出浏览器视口**松手，或者点标题栏右侧的「⧉」。详见下节。

## 拖成独立窗口

浏览器不允许网页把 DOM 元素直接拖成系统窗口（能拖出去的只有标签页），所以这里做的是等价物：

| 动作 | 结果 |
| --- | --- |
| 按住标题栏把指针拖出浏览器视口，松手 | 打开独立窗口（拖动过程中底部出现提示药丸，指针出界时变蓝、文案变「松手：变成独立窗口」） |
| 点标题栏「⧉」 | 同上，给不方便拖的场景兜底 |
| 独立窗里点「↩」 | 关闭独立窗，回到控制台的内嵌小窗（同一个批次、同一个 tab） |
| 独立窗里点「×」 | 先等自动保存在飞 → 再关窗（`window.close` 之后在飞的 fetch 会被中止，所以不能直接关） |

- 独立窗就是 `public/batch.html`，也能直接在地址栏打开。
- 它的标记与内嵌小窗**完全同一份**（`public/index.html` 里 `batch-window:start/end` 之间那段，两边逐字一致，`scripts/test-batch-detached.js` 会比对），只靠根节点上的 `.detached` 切行为：铺满整页、不自带拖动/缩放/几何记忆、Escape 不关窗、隐藏「⧉ / 收起 / 缩放手柄」、只留「↩」和「×」。
- 拖出后内嵌小窗自动收起：同一批次没必要开两个编辑器。两侧读写的是同一套 HTTP 接口，数据不需要同步，靠 `BroadcastChannel('ah-batch-window')` 互相提醒：
  - `changed`：对方写成功了；我这边如果没在看着（窗口收起着）就在 400ms 后静默重拉清单，不打断正在输入的人。
  - `ping` / `pong`：独立窗开着时，刷新过操作台再点「▣ 批次台」会先探活——有回应就只把那个窗口提到前面，不另开一份；没人回应才清标记、开内嵌小窗。标记是 localStorage `ah.batchDetached.v1`（12 小时自动过期，避免崩掉的窗口把入口永久锁死）。
  - `return` / `closed`：独立窗要收回、或已经关掉。
- 独立窗被浏览器拦截（弹窗拦截器）时不会静默失败：提示里会说明「允许本页弹出窗口，或直接在地址栏打开 /batch.html」，并且把拖动时被甩到视口边上的内嵌小窗放回原位。

## 一个批次是什么

一个批次 = 一条视频 + 一张封面 + 一份基准文案 + 每个平台一行文案。批次不直接调用现有发布链，它只负责「准备 + 核对」，实际发布仍由人工在平台后台完成，或走既有一键分发。

```json
{
  "id": "batxxxxxxxx",
  "title": "火力种田王",
  "status": "draft",
  "baseCopy": { "title": "", "desc": "", "topics": "" },
  "platforms": [
    {
      "platform": "douyin",
      "status": "todo",
      "copy": { "title": "", "desc": "", "topics": "" },
      "publishedUrl": "",
      "lastCheck": null
    }
  ],
  "video": { "path": "...", "width": 1080, "height": 1920, "durationSec": 3 },
  "cover": { "path": "...", "width": 1080, "height": 1440 },
  "poster": { "path": "..." }
}
```

平台行状态：`todo` / `ready` / `uploading` / `uploaded` / `skipped`。批次状态：`draft` / `active` / `done` / `archived`。

## 使用流程

1. 打开批次台，把视频拖进左上角虚线区（支持一次拖多个，每个视频生成一个批次）；也可以点「新建」先建空批次。
2. 拖入封面图（每个批次一张，所有平台共用；平台需要的比例由 `/api/batches/:id/cover?ratio=3:4` 现场裁切）。
3. 填基准标题/正文/话题，点「把基准文案填入所选平台」或逐行改。每行有平台字数上限提示，超限标红。
4. 用「管理平台」只保留这次实际要发的平台；被移除且有内容的行会二次确认。
5. 逐行复制文案、打开发布页；发完把作品链接贴回该行「发布链接」，1.6 秒后自动校验。
6. 也可以切到「链接校验」页，把整段「平台名 + 链接」文本贴进去，粘贴后自动校验，结果按错误 → 提醒 → 正常排序。

## 链接校验规则

校验是只读的：只发 GET 请求抓公开页，不登录、不写平台。

- **平台识别**：按域名和路径判断平台；支持抖音、小红书、视频号、快手、B 站、微博、知乎、头条、百家号、搜狐、易车、汽车之家、懂车帝、一点号等。文本里「平台名 + 链接」会覆盖域名推断，并检查两者是否矛盾（`platform-mismatch`）。
- **重复**：规范化 URL（去 hash、追踪参数、排序 query）后去重，同批次同平台多条会提示 `platform-duplicate`。
- **可达性**：404/网络错误 → `link-unreachable`；403/429/验证码页 → `link-blocked`；跳转 → `link-redirect`。
- **封面**：抓页面 `og:image` / `twitter:image` / `image_src` / `video poster` / JSON-LD image，下载后用 ffmpeg 缩成 9×8 灰度算 64 位 dHash；批次封面按平台比例裁切后取最小汉明距离。≤10 判一致，11–18 判不确定，>18 判不同；纯色图再用平均颜色差兜底，避免 dHash 对纯色图失效。
- **B 站**：直链优先走官方 `api.bilibili.com/x/web-interface/view` 取真实封面，避免 HTML 里的透明占位图；接口失败再回退 HTML。
- **JS 壳页面**（如抖音）：公开 HTML 里没有封面时标记 `cover-unverifiable`，提示人工核对，而不是误报封面缺失。
- **标题**：页面标题与本批次标题做 bigram Dice，低于 0.35 提示 `title-mismatch`。
- **安全**：拒绝本机/内网/`169.254.169.254` 等地址（`link-private-address`），默认不跟随到内网；单页最多读 8MB，超时默认 12 秒。

## HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/batches` | 批次列表 + 统计 + 平台元数据 |
| POST | `/api/batches` | 新建批次 |
| POST | `/api/batches/reorder` | 排序（必须放在 `/:id` 前） |
| PATCH | `/api/batches/:id` | 改标题/基准文案/状态/平台集合 |
| PATCH | `/api/batches/:id/platforms/:platform` | 只改一行，避免整表覆盖 |
| DELETE | `/api/batches/:id` | 删除批次和素材 |
| POST | `/api/batches/:id/assets` | multipart：`video` 或 `cover` |
| DELETE | `/api/batches/:id/assets/:kind` | 删除视频/封面 |
| POST | `/api/batches/:id/poster` | 从视频第 N 秒重取海报 |
| GET | `/api/batches/:id/video` | Range 播放 |
| GET | `/api/batches/:id/cover?ratio=3:4` | 按比例派生封面 |
| GET | `/api/batches/:id/poster` | 海报 |
| POST | `/api/batches/:id/check` | 校验并写回每行 `lastCheck` |
| POST | `/api/batch-link-check` | 不绑定批次，只校验文本 |

## 数据位置

- `data/batches.json`：批次索引，原子写；坏 JSON 自动备份为 `batches.broken-<时间戳>.json` 后空库继续。
- `data/batches/<批次 id>/`：`video.<ext>`、`cover.<ext>`、`poster.jpg`。
- 封面派生缓存在 `data/derived/batch-covers/`。

## 已知限制

- 抖音/小红书等前端渲染页面抓不到公开封面，只能提示人工核对；这类平台的链接可达性和平台匹配仍会检查。
- 封面比对是感知哈希，不是像素级比对：同一张图被平台重新压缩、加文字/边框后仍可能判「不同」，以黄色提醒为准。
- 批次台不代发；如需自动发布，走「一键分发」或蚁小二 RPA 方案。
- 一个批次对应一条视频；一批多条视频时，拖入多个文件会生成多个批次。

## 测试

```bash
node scripts/test-batch-store.js
node scripts/test-batch-routes.js
node scripts/test-link-check.js
node scripts/test-batch-detached.js   # 独立窗口：两份标记是否还逐字一致 + 按钮/CSS/手势逻辑是否齐
```

UI 冒烟脚本 `scripts/manual-batch-ui-smoke.js` 需要先起服务：

```bash
set AH_PORT=5199
set AH_DATA_DIR=%TEMP%\ah-batch-ui
set AH_NO_SEED=1
node server.js
node scripts/manual-batch-ui-smoke.js
```

独立窗口的 UI 冒烟（真 Chromium，覆盖 ⧉ 开窗、独立窗渲染同一批次、启动器不重复开、↩ 收回、拖出视口的手势判定与拦截提示）。它用 5198，是为了能和上面那个 5199 的冒烟同时存在：

```bash
set AH_PORT=5198
set AH_DATA_DIR=%TEMP%\ah-batch-detached
set AH_NO_SEED=1
node server.js
node scripts/manual-batch-detached-smoke.js
```
