# AccountHub · 多账号环境管理平台（首版）

同一台电脑上，为每个媒体账号运行一个**独立浏览器环境**：独立 Cookie / 缓存 / 指纹 / 代理，互不串号；
再把各账号已发布内容的流量数据汇总到一个控制台里按账号检索。

首版适配 5 个平台：**抖音、小红书、微信视频号、快手、B 站**。

---

## 一、快速开始

```bash
cd account-hub
npm install            # 已装好可跳过
npm start              # 或双击 启动.bat
# 浏览器打开 http://127.0.0.1:5178
```

**改过 `server.js` / `lib/**` 之后要重启，双击 `重启.bat`。**
`launch.bat` 只会在「5178 没在监听」时才启动进程，服务在跑的时候它只会开一个浏览器页签 ——
所以双击 `启动.bat` 永远加载不到新的服务端代码（前端 `public/**` 刷新即生效，不受此限）。
`重启.bat` 会先找到监听 5178 的进程、连同子进程一起结束，等端口释放后再走一遍启动流程。
不用手动双击也行：控制台左下角「⟳ 重启服务」可以一键重启，新进程的输出落在 `logs/service.log`。
（遮罩文案里的端口跟着当前实例走，`AH_PORT` 起的实例不会指错；但 `重启.bat` 固定找 5178，
所以超时提示让你点的是 `启动.bat`。）
回归：`npm run test-service-restart`（只做静态断言，不会真的重启服务）。

### 比特浏览器与独立代理出口

1. 安装并登录比特浏览器，在系统设置启用 Local API。
2. 为每个账号配置独立的比特环境和固定 HTTP、HTTPS 或 SOCKS5 代理，将 WebRTC 设置为替换或禁止，关闭系统设置中的代理 bypass（静态资源直连）。
3. 在 AccountHub 的「环境与设置」填写 Local API 地址及按需填写 Token，保存后检测连接。
4. 在账号详情绑定已关闭的比特环境，点击「检测真实出口 IP」。新建账号也可选择比特环境。

绑定后由比特浏览器管理该账号的指纹和登录态。每次打开或复用环境，工作台通过浏览器页面核验实际公网 IP，要求与本机直连出口及其他已记录账号出口不同，并固定首次验证的 IP。更换代理或出口时需关闭窗口并重新绑定。后台接口请求显式使用该环境代理，兼容带认证的 SOCKS5。

静态资源直连需要在比特客户端手动关闭。公开 Local API 文档尚未提供该系统选项的读取接口，出口验证覆盖本次探测请求。实际环境的全部网络行为仍需客户端联调确认。

隔离回归使用模拟 Local API、合成账号、临时数据和本地 HTTP／SOCKS5 代理，可运行 `npm run test-bitbrowser`。
接口参数参考[比特浏览器官方 API 文档](https://doc2.bitbrowser.cn/jiekou/liu-lan-qi-jie-kou.html)，静态资源直连选项见[官方 7.2 更新说明](https://www.bitbrowser.cn/updatelog/bitbrowser-7.2.0-upgrade-log)。

### 全量回归（2026-11-07）

```bash
npm test              # 66 个不依赖浏览器的用例，每个独立临时数据目录
npm test:browser      # 追加 50 个需要 Edge 的用例（会真的拉起浏览器，较慢）
node scripts/run-all.js --list          # 查看分组
node scripts/run-all.js --only cover    # 只跑文件名含 cover 的
```

失败即非零退出。每个用例注入独立的 `AH_TEST_DATA_DIR`，只碰模拟账号与本地页面，
不写真实 `data/`。

**注意**：`test-distribute.js` 会连真实服务，因此**必须显式指定目标**，否则直接报错拒绝：

```bash
AH_BASE=http://127.0.0.1:<一次性实例端口> node scripts/test-distribute.js
```

它以前默认打 `5178`（你正在用的生产实例），会读真实账号、往真实库建任务。

### 代码审查修复回归（2026-11-06）

运行 `npm run test-review-fixes`，仅使用临时数据、模拟账号与本地页面，不操作真实账号。
覆盖任务保留、隐藏草稿、原子落盘与备份恢复、北京时间日期筛选、上传安全、预览缓存和后台标签页隔离。
任务历史仅限制已结束记录为 100 条，待执行、待确认和后台核验中的任务保留。
视频预览先调用 `/api/distribute/media` 上传并缓存规格，后续文案修改仅发送 JSON；正式分发仍重新上传并校验。
预览缓存为本机进程内最多 100 组、闲置 30 分钟过期，过期或服务重启后自动重新准备。
上传只接受可识别的常用位图与视频文件，SVG/HTML 不能作为素材上传；历史主动内容受下载与 sandbox 限制。
`GET /api/storage/persistence` 可查看最近落盘错误与备份恢复来源，控制台也会提示落盘失败。
改过服务端文件后需重启服务再刷新控制台；回归测试不会重启真实服务。

### 小红书自动发布

小红书已恢复自动发布：`preview` / `fill` / `submit` 三种执行方式与定时任务都可用，
自动核验与分享链接回查同步恢复，任务结束后照常回填平台状态与分享链接。
`publish.verified` 仍为 `false`——选择器尚未用真实账号校准，首次使用请先跑一次 `preview`，
确认标题、正文、图片与话题都能定位无误后再切到 `fill` / `submit`。
升级前遗留的 `need_confirm` 条目不会自动续跑，需要人工点「确认已完成」或重新分发一次。

**注意**：恢复自动发布后，升级前仍处于 `pending` / `queued` / `running` / `scheduled`
的小红书条目**会在调度器下一轮扫描时自动执行**（此前它们被启动迁移统一压成 `need_confirm`）。
升级前请先确认库里没有这类条目；本机当前为 0 条。旧版本留下的人工发布标记可用
`node scripts/migrate-xhs-auto-resume.js --apply` 清理（先停服务；直接改磁盘会被运行中实例的
内存态覆盖，脚本检测到 5178 在监听时会拒绝 `--apply`）。

小红书是唯一启用**拟人输入**的平台（`platform.rpa`，见 `lib/rpa.js`）：标题与正文逐字符发真实按键事件
（`keydown` 计数 ≈ 字数，而不是 0），带随机打字间隔、标点停顿、句间思考停顿与鼠标轨迹点击。
代价是慢——1000 字正文约 5~8 分钟，单条视频全流程可能十几分钟。正文写入失败时**会阻止点发布**
（避免发出无文案作品），窗口保留供人工补写。其余平台仍走一次性 `fill` / `insertText`，行为未变。

发布可以**分步执行**：分发时选「停在哪一步」（`lib/publish-stages.js` 的 8 个环节：
进入发布页 / 上传素材 / 等待平台处理 / 填写文案 / 上传封面 / 必选项 / 点击发布 / 结果确认），
到该环节前停下，条目状态为 `paused`，浏览器窗口保留，确认后点「继续」再跑完。
不选时行为与原来完全一致（`breakAt` 不传就不生效）。

“内容与流量”中勾选作品，点“导出勾选”，再勾选“截图作品后台数据，导出含图片的 Excel”。
截图仅在确认导出时对勾选作品逐条执行，生成 Excel 后才保存到各作品行，并嵌入 Excel 对应行；未勾选截图时仍导出 CSV。仅浏览、勾选、刷新或打开导出设置不会生成截图。
当前截图保留后台作品列表中能确认归属且包含数字指标的作品行，页面会注明截图类型与时间。
需要登录、验证、同名作品无法区分或未在后台找到作品时，保留失败原因，不用旧图替代本次截图。
截图与账号刷新共用平台队列和冷却规则，图片仅存本机 `data/content-screenshots/`。每次重启控制台服务会清空上次的截图缓存、截图状态和时间；已导出的 Excel 内嵌图片保留。导出失败或取消时清除本次临时截图。
隔离回归：`npm run test-content-screenshots`，不连接真实账号。

素材箱下方的“素材空间自动清理”默认开启，每小时检查一次，可暂停或点“立即检查”。
仅管理 `data/uploads/` 中程序生成的文件：全库仍引用的素材、原图、封面和任务截图保留；
无引用且 SHA-256 内容相同的多余副本保留 10 分钟后清理，其余无引用素材保留 24 小时。
同组没有任何引用时，10 分钟规则仍保留最新一份，直到 24 小时后过期。
分发预览产生的独占临时文件在请求结束后直接清理，普通上传和草稿不会随响应一起删除。
上传或任务执行中暂缓清理；每次删除前重查引用和文件身份，跳过目录链接与硬链接。
系统删除保护拦截时立即停止并暂停自动清理。开关、最近结果及累计释放量保存在
`data/upload-cleanup.json`；不扫描账号 profiles、凭据或微信原始附件。
隔离回归：`npm run test-upload-cleanup`（临时文件、模拟页面及独立 HTTP 服务）。

首次启动会自动生成 5 个**示例账号**（带示例数据，界面上有"示例"标记），方便先看完整交互；
在「环境与设置 → 数据维护」有两个按钮：**只清理示例账号**（保留真实账号）与**清空全部账号**。

素材接收只走手动上传：在 WorkBuddy 小程序里选择目标文件并提交，落到收件箱后走原有的编辑、选账号与分发链路。
AccountHub 不再自动遍历或读取微信聊天记录（没有目录监听、定时采集或微信快照解密）。
入库与顺序回归：`npm run test-wechat-forwards`（使用临时数据和生成的附件）。

自检（验证隔离是否真的生效，不需要界面）：

```bash
npm run selfcheck
```

内核：默认使用本机 Playwright 缓存的 Chromium（`~/AppData/Local/ms-playwright/chromium-*`），
找不到时自动回退到系统 Edge；也可用环境变量 `AH_CHROME_PATH` 指定任意 Chromium 内核。

---

## 二、功能模块划分

| 模块 | 职责 | 代码位置 |
|---|---|---|
| **账号资产中心** | 账号 CRUD、分组/备注、平台归属、登录态、采集状态、数据来源标记；建号时**自动识别平台并回填名称** | `lib/store.js`、`lib/detect.js` + `public/app.js` |
| **环境隔离引擎** | 每账号一个持久化浏览器上下文（独立 userDataDir / 进程 / 代理），生命周期管理 | `lib/browser.js` |
| **指纹引擎** | 按 seed 确定性生成 UA/UA-CH/屏幕/CPU/内存/WebGL/Canvas/Audio/时区，并在文档创建前注入 | `lib/fingerprint.js`、`lib/inject.js` |
| **平台适配层** | **9 个平台**的登录入口、内容管理页、会话 Cookie 名、指标口径、**发布规则（字数/比例/话题/选择器）** | `lib/platforms.js` |
| **数据采集层** | 在账号自己的浏览器上下文内调用平台接口（共享 Cookie/UA/代理），探针式重试 + 诊断 | `lib/collect.js` |
| **内容适配引擎** | 一份内容按各平台规则生成标题/正文/话题/封面建议，并给出阻断与警告 | `lib/adapt.js` |
| **分发执行引擎** | 按平台道并行处理多账号的视频/图文/文章发布（同平台串行）、可选提交，全过程留步骤与截图 | `lib/publish.js`、`lib/publish-image.js`、`lib/publish-article.js` + `POST /api/distribute/*` |
| **分析看板** | 近 7/30/90 天播放与涨粉趋势、平台分布、爆款 Top、按账号/标题/平台检索内容明细 | `public/app.js` + `/api/analytics` |
| **系统与运维** | 内核检测、目录展示、操作日志、示例数据维护 | `server.js` + 设置页 |

### 9 个平台的适配参数

| 平台 | 登录入口 | 判定登录态（强凭据） | 采集 | 标题上限 | 封面 | 话题风格 |
|---|---|---|---|---|---|---|
| 抖音 | creator.douyin.com | `sessionid` / `sessionid_ss` / `sid_guard` | 1 组探针 | 30 | 9:16 | `#话题` |
| 小红书 | creator.xiaohongshu.com/login | **`access-token-creator.xiaohongshu.com` / `galaxy_creator_session_id` / `customer-sso-sid` / `x-user-id-creator`** | 页面嗅探 | 20 | 3:4 | `#话题` |
| 微信视频号 | channels.weixin.qq.com/login.html | `sessionid` / `wxuin` / `bizuin` | 1 组探针（POST） | 22 | 9:16 | `#话题` |
| 快手 | passport.kuaishou.com | 必须由作品接口确认，`userId` 不作为登录凭据 | 1 组探针 | 30 | 9:16 | `#话题` |
| B 站 | passport.bilibili.com/login | `SESSDATA` / `bili_jct` / `DedeUserID` | 2 组探针 | 80 | 16:9 | `#话题` |
| 微博 | weibo.com/login.php | `SUB` / `SUBP` | 2 组探针 | 无标题（拼进正文） | 16:9 | `#话题#` |
| 知乎 | zhihu.com/signin | `z_c0` | 2 组探针 | 50 | 16:9 | `#话题` |
| 今日头条 | mp.toutiao.com | `sessionid` / `sid_tt` / `sid_guard` | 2 组探针 | 30 | 16:9 | `#话题` |
| 百家号 | baijiahao.baidu.com | `BDUSS` / `STOKEN` | 2 组探针 | 30 | 16:9 | `#话题` |
| 汽车之家（车家号） | chejiahao.autohome.com.cn | `AutologinSession` / `ca_autologin` | 接口校验兜底 | 30 | 16:9 | `#话题` |
| 懂车帝 | mp.dcdapp.com（懂车号） | `sessionid` / `sid_guard`（字节系） | 接口校验兜底 | 30 | 9:16 | `#话题` |
| 一点号 | mp.yidianzixun.com | `yidian_user_token` / `JSESSIONID` | 接口校验兜底 | 64 | 16:9 | `#话题` |

> **懂车帝的后台域名是 `mp.dcdapp.com`（懂车号），不是 `mp.dongchedi.com` —— 后者根本不解析**（ENOTFOUND），
> 打开就是「无法访问」。登录态用字节 SSO 的 `sso.toutiao.com/check_login/`（返回 `has_login`）判定。
>
> **懂车号的视频和文章是两个发布页，别配错**：视频是 `/profile_v2/publish/video`（页面标题「视频发布-懂车号」），
> 文章是 `/profile_v2/publish/article`（「文章发布-懂车号」）。配成文章页时视频传不上去，
> 标题正文反而会被写成文章草稿。`lib/publish.js` 现在有 `classifyPublishPage` 守卫，
> 走错页会在填表之前直接失败，不会再出现"信息填错"。
>
> 后三个平台（2026-11-02 新增）的 **Cookie 名单与发布选择器都没有实测过**，
> 登录态判定主要靠 `verify` 接口兜底（Cookie 不命中时会自动调接口复核）。
> 首次接入建议先跑 `npm run diag` 拿到真实 Cookie 名，再回填 `lib/platforms.js`。

### 平台图标（真实 logo，本地托管）

12 个平台的图标**取自各自站点的 favicon**（`<link rel="icon">`），统一下载、转成 64×64 PNG 后存进
`public/icons/<platformId>.png`，由本地静态目录提供 —— 不走外链，所以断网、CDN 防盗链、墙都不影响。

| 出现位置 | 形式 |
|---|---|
| 账号管理 · 平台筛选 chips | 14px 图标 + 名称 + 数量 |
| 账号卡片 / 内容表 / 任务表 / IP 分组表 | 14px 图标 + 名称的浅灰圆角徽章 |
| 数据总览 · 平台分布 | 12px 图标 + 名称 |
| 新建账号弹窗 | 26px 图标（原先是首字母色块） |
| 一键分发的账号分组头 / 适配卡片 | 12px 图标（原先是彩色圆点） |

`lib/platforms.js` 里的 `PLATFORM_ICONS` 维护 id → 路径映射，平台对象多一个 `icon` 字段；
前端 `platIcon(p, size)` 统一渲染，**图标缺失时自动回退成原来的色点**，不会出现破图。

> 懂车帝的 favicon 直连返回 403，是通过打开其主页、读取页面声明的 `link[rel*=icon]` 才拿到的
> （`p6-dcd.byteimg.com` 上的 96×96 PNG）。以后再补平台，也按这个套路：先抓 `link[rel*=icon]`，再退回 `/favicon.ico`。

### 内容与流量 · 一键刷新

工具栏的「一键刷新」会**对当前筛选范围内的账号逐个重新采集**，然后刷新列表：

- 账号下拉选了某个账号 → 只刷它；平台下拉选了某个平台 → 刷该平台下所有账号；都不选 → 全部账号
- 串行执行（避免同时开多个浏览器被风控），按钮实时显示 `刷新中 2/3`
- 结束提示 `成功 N 个 · 需登录 N 个 · 失败 N 个 · 更新 N 条作品`

实测：头条账号刷新前 30 条作品 / 播放 3,777，刷新后 34 条 / 5,000 —— 4 条新作品入库。

### 内容与流量 · 发布时间筛选

工具栏的日期控件按作品的 `publishedAt` 过滤**本地已采集的内容**，全部是闭区间：

| 选项 | 实际区间 |
|---|---|
| 全部时间 | 不带 `from`/`to`（默认） |
| 今天 / 昨天 | 单日 |
| 近 7 / 30 / 90 天 | **含今天在内的 N 个自然日**（近 7 天 = 今天往前数 6 天 → 今天） |
| 本月 | 本月 1 号 → 今天 |
| 上月 | 上个月整月，自动处理大小月与闰年（1 月看「上月」落到去年 12 月） |
| 今年 | 1 月 1 日 → 今天 |
| 自定义日期 | 两个日期框，闭区间；只填一端表示另一端不限；起止写反按先后对调，并在提示里标注 |

- 日期一律按**本地时区**拼 `YYYY-MM-DD`。早先用 `toISOString()` 取的是 UTC 日期，东八区 08:00 之前会整体少一天（"近 7 天"漏掉今天）。
- 控件右侧常显实际生效区间，例如 `2026-10-29 ~ 2026-11-04`，避免"选了近 7 天却以为是别的范围"。
- 「清空」等于回到「全部时间」，会把下拉一并重置 —— 只清两个输入框的话，下次同步又会用近 7 天兜底填回来。
- 只作用于本页表格与 CSV 导出；「到平台搜索」仍按关键词抓取平台侧内容，不受日期限制。
- 回归：`npm run test-content-date-filter`（43 项，含跨年、闰年 2 月、凌晨时区、非法日期、只填一端）。

### 登录身份识别（昵称 / 头像）

账号卡片与抽屉里显示的**平台昵称和头像**是自动识别的，来源分三级：

| 优先级 | 来源 | 说明 |
|---|---|---|
| 1 | 平台用户信息接口 | 头条 / 抖音 / B站 / 知乎 / 微博 / **小红书** 配了 `profile.url` + 字段路径（见 `lib/platforms.js` 的 `PROFILE_HINTS`） |
| 2 | 登录校验接口 | Cookie 之外再用 `verify` 接口复核，顺带取昵称/ID/头像 |
| 3 | 页面 DOM 兜底 | 只在**页头 150px 内、24~96px 的近似方图**里找头像（并优先 src 含 avatar 的），nickname 类节点当昵称；**重定向到登录页时自动放弃** |

- 头像会**下载到本地**（`data/avatars/<accountId>.jpg`），经 `/avatars/...` 提供 ——
  平台头像 CDN 普遍有防盗链，直接引外链大概率裂图。
- 触发时机：**打开浏览器且登录成功后自动识别一次**（延迟 2.5 秒等页面渲染）；
  也可在账号抽屉点「识别身份 / 重新识别」。
- 拿不到时回退成「首字母 + 平台色块」，不会出现破图。
- 小红书用 `creator.xiaohongshu.com/api/galaxy/user/info`（返回 `userName` / `userAvatar` / `redId`），
  并把头像 URL 里的 `w/80` 换成 `w/240` 取清晰版；下载时带上平台 referer，尽量过 CDN 防盗链。
  > 之前小红书没有配这条接口，走 DOM 兜底把**内容列表里的插画缩略图**当成了头像 —— 已修正。

> 已知限制：视频号的网页端会话与 CGI 采集会话是分开的。网页端过期时（表现为一打开就跳登录页），
> 采集仍可用但拿不到昵称/头像，界面会明确提示「网页端登录已失效，请重新扫码」。

### 按 IP 分组（同 IP 即同组）

出口 IP 不再单独成视图，而是作为分组视图里的组内字段展示：同一出口下的账号可以当成一个运营单元来管，探测规则与手工覆盖仍按下表执行。

**① 判定规则**

| 环节 | 规则 |
|---|---|
| 出口 IP 的定义 | 该账号实际访问外网时对方看到的公网 IP |
| 有代理 | 通过该账号配置的代理请求回显服务 → 得到**代理出口 IP**（`source: proxy`） |
| 无代理 | 直连请求 → 等于**本机出口 IP**（`source: direct`） |
| 归一化 | IPv4 原样；IPv6 转小写并去括号；`::ffff:1.2.3.4` 还原成 `1.2.3.4` |
| 分组键 | 归一化后的 IP 字符串，**完全相同才归一组**（不做 C 段聚合） |
| 未探测 | 归入「未探测」组，永远排在最后，不会被猜成任何 IP |
| 手工覆盖 | 支持在账号编辑里手填 IP（`source: manual`），自动探测不准时兜底 |

探测走 Playwright 的 APIRequestContext（**不启动浏览器**），三账号实测 0.9 秒；
回显服务依次尝试 `myip.ipip.net`（带归属地）→ `api.ipify.org` → `ifconfig.me`。

**② 展示形式**

- 账号页固定为**同名跨平台分组**视图，不再提供「按平台」/「按 IP 分组」的视图切换
- 每个名称一组：组头显示 **名称 · 平台数 · 真实出口 IP 数 · 账号数 · 平台分布**
- 组内是一张紧凑表格：账号 / 平台 / 状态 / 作品与播放 / 最近采集 / 出口 IP / 操作
- 顶部汇总条：共 N 个账号、N 个名称分组、N 个跨平台组、N 个待同步名称账号

**③ 交互方式**

| 操作 | 位置 | 说明 |
|---|---|---|
| 探测全部 IP | 工具栏按钮 | 串行探测所有账号，避免同时打回显服务 |
| 探测出口 IP | 组头 | 只刷新该组（换了代理后常用） |
| 全部采集 / 全部打开 | 组头 | 组内逐个依次执行，不会并发拉起多个浏览器 |
| 缩略 / 详细显示 | 工具栏 | 缩略只显示平台与登录态，详细显示组内表格；选择记在本地存储 |
| 折叠 / 展开 | 组头 | 大矩阵下先看组概览，展开状态在当前会话内保留 |
| 单账号操作 | 组内行 | 打开 / 采集 / 详情 |

搜索框、平台筛选和分组筛选**同样作用于分组结果**：先筛选账号，再按名称归组，空组自动隐藏。


> 后 4 个平台（微博/知乎/头条/百家号）的采集探针与发布选择器**尚未用真实账号实测**，
> `publish.verified = false` 就是这个意思：规则是保守推断，跑一次 preview 就能看出选择器是否还对得上。

### 登录态怎么判定（这里踩过坑，务必看懂）

Cookie 分两类，**只有强凭据能判定登录**：

- **强凭据**（`sessionCookies`）：只有真正登录后平台才下发。注意小红书的 `web_session` 是**主站**的，创作服务平台登录后下发的是 `access-token-creator.xiaohongshu.com`、`galaxy_creator_session_id` 这一组 —— 认错名字就会把已登录判成未登录。
- **设备 Cookie**（`deviceCookies`）：未登录就已存在，代表"环境已建立"，例如小红书的 `a1`、`webId`、`gid`。

早期版本把 `a1`、`webId` 也当成登录依据，结果**未登录也会显示"已登录"**，随后采集必然收到 401，
界面却报"接口未取到数据"——把"没登录"误诊成"接口坏了"。现在已拆开：
未登录时界面显示「设备环境已建立，但缺少登录凭据 web_session」，采集直接返回"需登录"，不会再去撞接口。

接口层面同样做了区分：`probe()` 会把 `401/403`、`-101/-100`、`8`、`300330`、`500002` 以及
"未登录/登录已过期"文案统一识别为 `kind: 'auth'`，一旦命中就立刻中止后续探针，并把账号状态回写为 `logged_out`，
避免"登录失效"被误报成"接口结构变了"。

---

## 三、账号隔离的实现思路（四层，从硬到软）

**第 1 层：存储隔离（决定"会不会串号"）**
每个账号一个 `data/profiles/<accountId>/` 目录，直接作为 Chromium 的 `userDataDir`。
Cookie、localStorage、IndexedDB、Cache、Service Worker、HSTS、登录历史全部落在这个目录里，
物理分离 —— 这是最可靠的一层，不依赖任何脚本注入。

**第 2 层：进程隔离（决定"会不会互相影响"）**
`launchPersistentContext` 每次为账号拉起独立的浏览器进程组，内存、GPU 缓存、会话互不共享；
关闭浏览器只是退出进程，目录里的登录态仍然保留，下次打开即恢复。

**第 3 层：网络隔离（决定"平台看到哪个 IP"）**
每个账号可单独配置 `http://` 或 `socks5://` 代理（支持用户名密码），登录、采集、发布走同一条出口链路。
同时开启 `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`，避免 WebRTC 泄露真实内网/公网 IP。

**第 4 层：指纹隔离（决定"平台是否认为是同一台设备"）**
按 `seed` 确定性生成一套硬件画像，并在**页面任何 JS 执行之前**注入：

- UA 主版本与内核版本严格对齐（Chrome 153），UA-CH (`userAgentMetadata`) 通过 CDP 同步覆盖，避免 UA 与 Client Hints 打架；
- `navigator.webdriver=false`、`chrome.runtime` 补齐、plugins/mimeTypes 恢复桌面 Chrome 的 PDF 插件形态；
- 屏幕尺寸、DPR、`hardwareConcurrency`、`deviceMemory` 随账号变化；
- WebGL vendor/renderer 使用真实的 ANGLE 字符串（Intel / NVIDIA / AMD 组合），且与 UA 平台自洽；
- Canvas `toDataURL`/`getImageData` 与 AudioContext 加**确定性微噪声**（同一 seed 结果稳定，不同账号不同）；
- 时区/语言由启动参数 + CDP `setTimezoneOverride` 双层保证。

> 关键取舍：只做"一致性修复"，不做夸张伪装。过度伪装（随机化一切、伪造不存在的机型）反而更容易被判定为异常环境。
> 自检脚本实测：两个账号的 Canvas 哈希、WebGL 渲染器、屏幕、核心数均不同，`webdriver` 已隐藏。

**生命周期**：新建账号 → 分配 seed + 生成目录 → 打开浏览器到登录页 → 人工扫码/账密登录 →
`checkLogin()` 读 Cookie 判定登录态 → 采集 → 关窗（状态留存）。换机迁移只要带上 `data/` 目录和同一个 seed。

---

## 四、一键分发视频

一份素材（视频 + 封面 + 标题 + 文案 + 话题）投给 N 个账号，系统按**各平台规则自动适配**后再执行：
不同平台分道并行，同一平台逐个执行。

### 4.1 流程与三道边界

```
素材 → [内容适配] → [任务编排] → [按平台道并行执行] → [结果汇总]
        adapt.js     store.jobs    publish.js         /api/jobs/:id
```

- **内容适配**（`lib/adapt.js`）：标题按各平台上限截断（码点计数，不切坏 emoji）、
  微博把标题并进正文、话题按平台风格生成（`#话题` / `#话题#`）、正文合并后再截断且不把话题切一半；
  视频体积/时长/封面比例不合规时给出 `warn` 或 `error`，`error` 会让该平台**直接跳过**，不浪费一次执行。
- **任务编排**：一个任务 = 一份内容 + N 个账号条目，条目状态
  `pending → running → success / need_confirm / failed / skipped`，每加一步都落盘，前端 2 秒轮询就能看到进度。
- **多账号视频上传**（`lib/publish.js`）：按平台分道并行——一条道只跑同一平台的账号，同平台严格逐个；
  默认同时 3 条道（与视频上传槽位同源），空出一条道自动补入下一个平台。所有视频任务共享上传槽位上限，
  同一账号的操作仍排队。单账号失败不阻塞其他账号；每个账号都会留
  **步骤流水 + 现场截图**（`data/uploads/<jobId>/<accountId>.png`，可通过 `/uploads/...` 访问）。
  启动前可设置 `AH_VIDEO_UPLOAD_CONCURRENCY=1..6` 调整并发数，无效值回退为 3；修改后重启服务。
  该上限约束自动处理中的账号数，平台后台继续传输或转码时保留的页面不占处理名额。
  定时视频与失败重试复用此队列，已成功和待人工确认的条目不重复执行。运行 `npm run test-video-upload-concurrency` 做隔离验证，无需真实账号。

#### 派发节律：不同平台并行，同一平台串行

`lib/publish.js`（视频）、`publish-image.js`（图文）、`publish-article.js`（文章）三条链共用
`lib/platform-sync.js` 的派发编排：

- **按平台分道**：一条道只放同一平台的账号，不同道之间并发；同平台多号永远排队
  （同平台多号、同 IP、同素材是最容易被平台聚成一簇的形态）。
- **道数上限**：默认取视频上传槽位（`AH_VIDEO_UPLOAD_CONCURRENCY`，默认 3），
  可用 `AH_PUBLISH_LANES=1..6` 单独调整；`AH_PUBLISH_PARALLEL=false` 退回整任务严格串行。
- **派发间隔**：视频链保留 `AH_PUBLISH_MIN_GAP_MS`（默认 8 秒 × 0.6–1.4 抖动），
  约束的是「相邻两次派发」的节奏，不改并发结构。
- **失败即停**：平台风控冷却或环境级致命失败仍会中止整个任务（`AH_ABORT_ON_FATAL=false` 可关），
  已在跑的道收敛后其余账号转 `skipped`。
- **平台同步的目标账号不会重复发**：开跑前 `applyPlan` 就把「由源账号同步」的账号置为 `need_confirm`，
  不进入任何道；即使它的派发已经排进队列，执行前复核（`publish-common.itemStillDispatchable`）也会让它让出。
  「号上没有任何同步证据、但发布页才发现同步开关」属于例外：并行时两端会同时判定对方正在处理并转人工确认，
  这是刻意的失败安全——宁可刷新同步关系后重发，也不允许「源账号同步一次 + 目标账号直发一次」的重复投稿。

回归：`npm run test-publish-parallel`（纯内存夹具，不碰真实账号、不启动浏览器）。

#### 汽车之家视频转码防护

汽车之家的视频任务（填写、提交、定时和重试）在打开账号前先进行本地兼容处理，使用独立副本上传；原视频仍供其它平台使用。预览模式不会转换或上传。

- 本地读取实际编码，完整转换并解码复检，发现文件损坏、无有效画面或转换失败就停止上传，不降级发送原文件。
- 兼容副本为 MP4 / H.264 / 8bit yuv420p / 恒定 30fps，有音轨时转为 AAC、48kHz、双声道；保留画幅，不裁剪、不放大，上限横版 1920×1080、竖版 1080×1920，索引前置（faststart）。这是本工具的兼容策略，不代表平台只接受这些参数。
- HDR / 杜比视界提前拦截，提示先导出 SDR（Rec.709），避免直接转换导致颜色异常。
- 副本按源文件内容缓存于 `data/video-compat/autohome/`，并行账号共用同一次转换，缓存每次使用前复检。转换任务串行运行，失败清理临时文件。
- 上传开始或“上传成功”不视为转码完成。填写完毕后最多等待 90 秒；明确转码失败则结束该账号，仍在处理或状态不明则保留页面、待人工核对，均不点击发布。不会自动反复上传或重复投稿。

安装依赖 `npm install` 会安装本地 FFmpeg/FFprobe；若 GitHub 下载超时，可在 PowerShell 设置 `$env:FFMPEG_BINARIES_URL='https://cdn.npmmirror.com/binaries/ffmpeg-static'` 后重试安装。也可通过 `AH_FFMPEG_PATH`、`AH_FFPROBE_PATH` 指定可执行文件绝对路径。缺少工具时停止汽车之家上传。完整解码、转换会增加准备时间，并产生兼容副本；平台服务端故障仍可能导致转码失败。

隔离回归：`npm run test-autohome-video`（生成短合成视频、模拟平台状态，不访问真实账号或发布接口）。

#### 封面：横竖两个槽，操作台统一分配

各平台要的封面比例不一样（抖音/视频号/快手/小红书/懂车帝偏竖版，B 站/微博/头条/百家号/知乎/搜狐等偏横版），
以前只有一个「封面」框，一份内容投 12 个平台必然有一半被裁。现在发布界面固定两个槽：

- **竖版 9:16（1080×1920）** 与 **横版 16:9（1920×1080）**，拖入/点选都行；拖进哪个槽就落哪个槽，
  拖到面板空白处则按图片本来横竖自动落槽。
- **按平台自动分配**：规则在 `public/cover-resolve.js`（前端清单、服务端建任务、发布引擎执行前
  三处共用同一份）。优先级 = 人为指定 `coverRoute` > 平台封面展示位默认方向 > 另一方向兜底。
- **手动对调**：面板底部的「封面分发」清单逐平台显示用哪张，点一下即可对调，再点一次回平台默认；
  对调结果随任务存档，任务详情里能看到每个账号用了哪张。
- **缺哪个方向会提示**：某个平台拿不到它偏好的方向时，用另一张兜底并给 `cover_slot_fallback` 提示
  （不硬拦发送），同时在清单上标黄。

#### 封面裁剪器（`public/cover-studio.js`）

竖版裁成横版（或反过来）不用另开修图软件：槽位上的「裁剪」打开裁剪器，顶部选比例
（9:16 / 3:4 / 1:1 / 4:3 / 16:9），拖动平移、滚轮缩放、三分线辅助取景，点「应用裁剪」直接写回该槽。

- **绝不放大**：输出宽度取「目标像素」与「原图裁切区」的较小值。1080×1920 的竖图裁 16:9 得到
  1080×608，而不是插值到 1920×1080 —— 平台对模糊封面的判罚比尺寸不足更常见。
- 统一输出 JPG（质量 0.92）并铺白底：透明 PNG 直接转 JPG 会变黑。
- 超过 10MB 的封面仍会先在本机压缩再上报。

#### 封面怎么传（`lib/cover-upload.js`）

各平台的封面入口形态完全不同：抖音/视频号/小红书是「更换封面 → 弹窗 → 上传」，B 站要等视频解析完
才挂载封面框，搜狐号/知乎/懂车帝在视频没传上去时压根不渲染封面区。所以封面单独走一条链路：

1. 扫全页（含 iframe）的 `input[type=file]`，按 `accept`、上下文文案、类名打分；
   **`accept` 只含 video 的一律剔除**，空 `accept` 必须落在"封面"上下文里才够分。
2. 打分没命中，或命中的框被祖先 `display:none` 藏起来（弹窗没展开），就点「上传封面 / 更换封面 /
   编辑封面 / 设置封面」把入口点出来，再扫；仍没有就滚动页面按懒加载重试。
3. 提交后校验"确实收下了"（输入框留存文件 / 页面新增预览图），弹窗型封面自动补点「确定」，
   否则弹窗会挡住后面的标题正文。
4. 视频上传后会给视频框打 `data-ah-video` 标记，封面扫描永远跳过它。

> 曾经的 bug：兜底逻辑退化成"页面上第一个 file 输入框"，于是封面图被提交进**视频上传框**，
> 步骤还记成「已提交 …（启发式）」——表面成功、封面没变。现在宁可报"没找到封面入口"，
> 也绝不拿视频框顶替。回归：`npm run test-cover-upload`（6 组本地伪造页面，27 项断言）。

### 4.2 三种执行模式（默认最保守）

| 模式 | 做什么 | 适用 |
|---|---|---|
| `preview` 仅预览 | 打开发布页，探测文件框/标题框/正文框/发布按钮是否存在，**不上传不提交** | 新平台首次接入、选择器校准 |
| `fill` 填好待确认 | 上传（视频/图片）与封面、填好标题正文话题，**停在发布按钮前**由人确认 | 日常主力模式 |
| `submit` 自动提交 | 上面全部 + 点击发布，并回查平台终态；状态不明时自动核对作品列表 | 批量、且已验证过的平台 |

**「待确认」怎么收口**：`fill` 模式停在发布按钮前，条目记 `need_confirm`；`failed` 里也有相当一部分是
"引擎退出了、人在保留窗口里接手"（视频重传、人工补发布）。

- **自动确认（默认）**：`submit` 模式点完发布后，如果页面没给出可判定文案（SPA 弹窗延迟、跳转到内容管理页、
  平台改文案），引擎不再只是挂着等人 —— 它把 `submittedAt`、提交前已有的作品 id、期望标题写进
  `item.autoConfirm`，任务结束后由 `lib/auto-confirm.js` 用该账号登录态开无头窗口打开「作品列表」核对：
  在时间窗内**唯一**匹配到本次标题（长标题按前 20 字前缀，平台会截断）就自动记为 `success`，
  `confirmSource=auto`，作品链接一并回填；没命中只退避重试（20s→40s→…→15min，共 7 次），
  超时才转为 `exhausted` 交回人工。前端会显示「自动核验中 · 第 N 次」，成功后计数自动从「待确认」挪到「成功」。
- **人工兜底**：任务表里仍保留「确认已完成」按钮（自动核验中显示为「手动确认」），点一下把该条记为 `success`
  （附一步「人工确认」流水、`confirmSource=manual`），并重算「成功 N / 待确认 N」；任务级状态会在所有条目
  都不再悬挂时收敛为已结束，不会出现"任务=失败、每个账号=成功"的矛盾展示。
- 边界：`fill` / `preview` 模式**永不**自动确认（引擎根本没提交）；平台未接入作品采集（`collect.js` 无适配器）
  时也不会登记核验，避免制造注定失败的轮询；账号窗口正被人工使用时该轮跳过，不会把用户正在看的页面顶掉。

接口 `POST /api/jobs/:id/items/:accountId/confirm` 只接受 `need_confirm` / `failed` 两种状态，重复点会 409。
回归：`npm run test-job-confirm`（人工收口）与 `npm run test-auto-confirm`（自动核验）。

### 4.2.1 支持的内容类型

| 类型 | 素材 | 可发平台 |
|---|---|---|
| 视频 | 1 个视频 + 可选封面 | 抖音、小红书、微信视频号、快手、B 站、微博、知乎、今日头条、百家号、搜狐号、易车、汽车之家、懂车帝、一点号（14 个） |
| 图文 | 1~20 张图片 | 抖音、小红书、微博、今日头条、百家号、搜狐号、易车、汽车之家、一点号（9 个） |
| 文章 | 标题 + 正文，可添加正文配图 | 知乎、今日头条、百家号、搜狐号、易车、汽车之家、一点号（7 个） |

**平台能力是硬门槛，选内容类型时自动生效**：目标账号区只显示能发当前类型的平台 —— 选「图文」时
视频号、快手、B 站、懂车帝直接消失；选「文章」时抖音、小红书也不再出现；公众号 / 网易号 / 企鹅号 /
大鱼号没有接入发布，任何类型都不会出现。已选中但不支持的账号会在切换类型时自动取消并提示
（例：`已自动取消 1 个不支持图文的账号：微信视频号`），切回原类型也不会替人重新勾上。
服务端在建任务前按同一口径再过滤一次，全部不支持时直接 `422 CONTENT_TYPE_UNSUPPORTED`，
不会建出一个注定失败的任务。能力的唯一口径是 `lib/platforms.js` 里各平台的 `publish` 配置
（导出的 `contentTypes` 随 `/api/meta` 下发），前后端不再各写一套判断。
隔离回归：`npm run test-content-capability`。

图文走独立的适配规则（`publish.imageText`：标题/正文上限、图片张数与单张体积、比例、话题风格），
与视频共用同一套任务/步骤/截图/重试机制。未配置图文的平台根本不会进入目标账号列表；
接口直接传进来时会在预览阶段标红「不支持图文发布」。

纯文章走 `publish.article`（标题上限、正文上下限、编辑器选择器），由独立的 `lib/publish-article.js` 执行：
先写入标题和正文，再将所选配图按顺序插入正文末尾；每篇最多20张，图片沿用现有自动缩图与原图保留流程。
图片入口无法确认、上传失败或未进入正文时停止提交并保留窗口供人工处理，不会静默改成纯文字发布。
平台文章选择器仍需真实登录后校准，隔离回归不代表所有平台已经实测。
文章模式中选择「文章配图」可追加、预览和移除图片；素材箱同时选择文章与图片时仍生成文章草稿。
正文中可按 Ctrl+V 或点击「粘贴图文」导入剪贴板的文字与图片；拖拽 `.docx` 到正文区域或点击「导入 Word」会识别正文和内嵌图片。
图片位置显示为 `【图片 1】` 等标记，下方展示实际图文预览。可移动标记调整图片位置；发送时移除标记并按图文先后顺序填入平台。
Word 在素材箱「添加本地文件」及待上传区域也可导入，生成独立文章草稿。旧版 `.doc` 请先另存为 `.docx`；宏、加密文档及不支持的图片会明确报错。
剪贴板有真实图片数据（包括可识别的 Word RTF 内嵌 PNG/JPEG）时会一并导入；只有 `file:///` 地址且没有图片数据时，提示改用 `.docx`，并保留当前输入。
Word 文件上限25MB、正文最多20000字、每篇最多20张图片。文档仅在本机解析，不启动 Office、不访问文档引用的外部文件或网络图片。
导入回归：`npm run test-article-import`（生成文档、隔离HTTP与本地编辑器，未连接真实账号）。
隔离回归：`npm run test-article-images`，覆盖页面选图、草稿/任务保存、预览及本地编辑器插图，不连接真实账号。
**不支持文章的平台（如抖音）在目标账号区就不会出现，接口直传也会在预览阶段标红拦截**，
不会浪费一次浏览器启动。

**拖拽上传**：内容卡片支持直接把文件拖进来 ——

| 拖入的文件 | 行为 |
|---|---|
| 视频（mp4/mov/webm…） | 自动切到「视频」，放进视频框；同时拖了图片则第一张当封面 |
| 图片（1~20 张） | 自动切到「图文」，全部放进图片框 |
| `.md` / `.txt` | 自动切到「纯文章」，**首个非空行当标题（去掉 # 前缀），其余当正文** |

拖拽时整张内容卡片会有蓝色虚线高亮，不需要点任何按钮。

### 4.2.2 分平台微调（overrides）

自动适配解决 80% 的场景，剩下 20% 需要人工改：适配卡片上点「微调」可就该平台单独改标题/正文/话题，
保存后立即重新适配。**注意**：`lib/adapt.js` 的 `overrides` 参数只认数值型规则（`titleMax`/`descMax` 等），
文字微调是在 `server.js` 里先合并进内容再适配的 —— 直接把 `{title:'x'}` 传给 `adapt()` 是无效的（会被当成年限 30 解析成 NaN 丢弃）。

### 4.2.3 定时发布

建任务时填「定时发布」时间即可，任务先落 `status='scheduled'`，由 `lib/scheduler.js` 每 30 秒扫一次到期任务再执行。

> **前提**：调度器跑在服务进程里，**服务必须常驻**才会触发。关掉控制台或关机，到点不会发（重启后会对错过的任务补跑一次）。

### 4.2.3.1 视频号：正文就是「视频描述」，没有独立标题

这是最容易搞错的一个平台，之前的分发会报「未找到正文输入框」，原因有三层：

1. **视频号没有单独的标题框**。feed 上展示的那段文字就是「描述」，上限 1000 字。
   所以配置改成 `titleAsText: true` + `titleMax: 0`：标题不再按「短标题 22 字」截断，而是原样并入描述。
2. **`selectors.title` 显式置空数组**。空数组 = 明确告诉引擎"本平台没有标题框，别去找"，
   引擎会跳过标题步骤并记一条「标题已并入正文」，而不是记一条失败。
3. **描述是富文本编辑器**（`div.input-editor` / `contenteditable`），不是 `input`。
   选择器现在按 `div.input-editor[contenteditable]` → `.input-editor` → `div[contenteditable]` → `textarea` 依次尝试，
   全部落空时还有一层**通用兜底**（页面上第一个可见的富文本/textarea），并提示"建议回填 selectors.desc"。

最终写进描述框的内容是：`标题 \n 正文 \n\n #话题`，总长再由 `descMax`（1000）兜一次截断。

> 顺带修掉了微博的一个隐性 bug：`titleAsText` 平台以前会把 `adapted.title` 置空，
> 导致 `composeBody` 拿不到标题 → **微博的标题其实一直没发出去**。现在标题会被保留并合并进正文，
> `composeBody` 加了"正文已含标题则不重复拼接"的判断，标题只会出现一次。

### 4.2.5 分发流程做了什么优化

| 优化 | 说明 |
|---|---|
| 自动预览 | 改内容 / 换类型 / 勾账号后 **900ms 防抖自动重新适配**，不用每次手点「预览」。纯服务端计算，不开浏览器。 |
| 现场截图回填 | 任务跑完，每个账号的截图会**自动出现在「适配预览」对应的平台卡片底部**（带「看大图」），执行结果与适配结果在同一屏对照。轮询每 2 秒同步一次。 |
| 进度条 | 执行区顶部一条进度条 + `已处理/总数（百分比）· 正在执行 xxx`，任务结束显示「任务结束」。 |
| 内容草稿 | 标题/正文/话题/类型/微调自动存 localStorage，刷新或下次打开自动恢复并提示。 |
| 拖拽上传 | 见 4.2.1。 |

### 4.2.4 平台终态回查
`submit` 模式点完发布后，会读页面文案并分类（`classifyPublishText`）：

| 终态 | 判定依据 | 落到 item |
|---|---|---|
| `success` | 发布成功 / 已发布 / 提交成功 | `success` |
| `reviewing` | 审核中 / 待审核 | `success`（已提交，等审核） |
| `rejected` | 发布失败 / 违规 / 请上传 / 必填 | `failed`（**失败优先判定**，避免"发布失败"被误认成成功） |
| `unknown` | 都没有 | `need_confirm`（提示去后台确认） |

结果表里单独一列「平台终态」显示，与本地执行状态区分开。

`submit` 必须显式选择；未捕获到明确成功提示时不会谎报成功，而是落成 `need_confirm` 并在说明里写清
「已点击发布，未捕获明确提示，请到后台确认」。

### 4.3 结果反馈怎么读

每个账号条目都有 `status + message + steps[]`：
- 步骤粒度到「打开浏览器 / 检查登录态 / 等待页面稳定 / 上传视频 / 上传封面 / 填标题 / 填正文 / 点击发布 / 现场截图」；
- 失败项写明原因（未登录、文件不存在、未找到文件框、超限被跳过…），并支持**单账号重试**（不会重发已成功的账号）；
- 「等待页面稳定」用的是**轮询等表单出现**而不是固定 sleep —— 平台后台是 SPA，固定 4s 很容易截到白屏，
  然后把"页面慢"误判成"选择器失效"。

### 4.4 新建账号时自动识别平台

输入框支持三类写法，识别后自动选中平台、回填账号名（用户手动点过平台就不再被覆盖）：

| 输入 | 识别结果 |
|---|---|
| `小红书：Lulu穿搭笔记` | 小红书 / 名称 `Lulu穿搭笔记` / 高置信 |
| `抖音 小鹿的日常` | 抖音 / 名称 `小鹿的日常` / 高置信 |
| `https://v.douyin.com/iRxAbcd/` | 抖音 / 名称留空 / 高置信（域名命中） |
| `随便起的名字` | 未识别，手动选平台 |

登录成功后还会调平台自己的用户信息接口，把**当前登录的平台昵称与 ID** 同步到账号卡片上，
多账号场景下能一眼确认"这个窗口登的是哪个号"。

---

## 五、一次完整的使用流程

1. **新建账号**：选平台 → 填名称/分组 →（可选）填代理、指纹种子 → 创建。系统生成独立目录与指纹。
2. **登录**：点「打开浏览器登录」，弹出的是**该账号专属的浏览器窗口**，扫码或账密登录。
3. **检测登录态**：一键读 Cookie 判定，界面显示「已登录 / 未登录」。
4. **采集数据**：点「采集数据」，在同一环境内请求平台接口，写入作品与指标；失败会给出原因与探针诊断。
5. **看数据**：总览看趋势/分布/爆款；「内容与流量」里按账号、平台、时间、标题检索；
   点账号名可展开该账号的指纹明细、近 14 天曲线与作品列表。

---

## 六、交付范围

### ✅ 已交付（可直接跑）

- 9 平台账号新增/编辑/删除，分组与备注，平台筛选与搜索
- 每账号独立 `userDataDir`、独立进程、独立代理的浏览器环境，开/关/复用与状态留存
- 指纹引擎 + 注入（UA/UA-CH/屏幕/CPU/内存/WebGL/Canvas/Audio/时区/plugins/chrome）
- 登录态判定（按平台会话 Cookie 名单，带值长度校验）
- **9 平台适配表**（登录入口 / 会话凭据 / 采集探针 / 发布规则字数与比例）
- 采集框架 + 9 平台探针（B 站与新增 4 平台各 2 组，其余 1 组），探针式回退与诊断信息
- **一键分发视频**：内容自动适配 + 任务编排 + 逐账号执行 + 步骤流水与现场截图 + 单账号重试
- **建号自动识别**：输入账号名/主页链接自动判定平台并回填账号名，登录后同步平台昵称与 ID
- 数据入库（JSON 存储，原子写入）、去重更新（accountId + platform + extId）
- 分析看板：KPI、7/30/90 天趋势图、平台分布、爆款 Top8、内容明细表（10 列指标）
- 指纹自检（把"声明的指纹"和"浏览器里真实读到的指纹"对照展示）
- 操作日志、示例数据一键生成/清空、Windows 一键启动脚本

### ⛔ 未包含（明确边界）

- **发布选择器未全部实测**：9 个平台的 `publish.verified` 均为 false，`fill` / `submit` 需用真实账号跑一次校准；
  `preview` 已验证可用（视频号实测能探测到文件框 / 标题框 / 发布按钮）。
- **图文选择器未实测**：5 个平台的 `publish.imageText` 全是 `verified: false`，`fill` / `submit` 需真实账号校准。
- **不支持图文与视频混合一次分发**：一个任务只走一种内容类型。
- **三条发布链共用同一套派发节律**：视频、图文、文章都走「不同平台并行、同平台串行」，
  默认 3 条平台道；要退回严格串行设 `AH_PUBLISH_PARALLEL=false`。
- **不做定时发布**：任务即刻执行，没有排期。
- **采集接口未做长期维护**：平台接口会变，探针失败时界面会如实报错，需要按诊断更新 `lib/collect.js`。
- **无账号密码托管**：不做账密自动填充，登录一律人工完成（更安全，也避免明文密码落盘）。
- **无多人协作/权限**：本地单机工具，`127.0.0.1` 监听，无鉴权。
- **代理密码明文存 `data/db.json`**：单机自用可接受，上线前需加密。

---

## 七、已知限制与下一步

| 优先级 | 事项 | 说明 |
|---|---|---|
| P0 | 发布选择器实测校准 | 9 个平台（视频）+ 5 个平台（图文）逐一跑 `preview` → 修 `selectors` → 跑 `fill`；这是分发能不能真正落地的关键 |
| P0 | 定时任务需进程常驻 | 调度器在服务进程内，关掉服务就不会触发；若要真正无人值守，需要把服务做成开机自启 |
| P0 | 采集适配器实测校准 | 抖音/快手/视频号/B 站 + 新增 4 平台，用真实账号把接口与字段对齐 |
| P0 | 每日定时采集 | 加一个调度器，按账号错峰采集，避免同时请求 |
| P1 | 数据趋势改真实日粒度 | 现为"示例数据按日生成"，真实采集下按发布日聚合，需接入平台数据中心的按日曲线 |
| P1 | 代理池与出口 IP 自检 | 一键查询当前出口 IP/地区，与账号归属地比对 |
| P2 | 打包成 Electron 桌面端 | 现在需开着命令行；打包后可双击运行、托盘常驻 |
| P2 | 多人协作与权限 | 团队共享账号库，操作审计 |

---

## 八、合规提示

本工具用于**自有账号的集中管理与数据分析**（MCN、品牌矩阵、代运营场景）。
请勿用于刷量、虚假流量、批量注册、规避平台处罚等违规行为 —— 各平台用户协议对多账号与自动化操作有明确限制，
账号风险与法律责任由使用者承担。建议：账号均为自有或已获授权、遵守平台发布频率限制、采集仅取自己账号的数据。

---

## 九、目录结构

```
account-hub/
├─ server.js              # HTTP 服务 + REST API（127.0.0.1:5178）
├─ lib/
│  ├─ browser.js          # 环境隔离引擎（持久化上下文 / 代理 / CDP / 登录检测）
│  ├─ fingerprint.js      # 指纹生成（seed 确定性）
│  ├─ inject.js           # 注入脚本（在文档创建前抹平特征）
│  ├─ platforms.js        # 9 平台适配表（含发布规则）
│  ├─ detect.js           # 平台识别与账号名建议
│  ├─ adapt.js            # 内容适配（标题/正文/话题/封面/校验）
│  ├─ publish.js          # 视频分发引擎（preview / fill / submit + 终态回查）
│  ├─ cover-upload.js     # 封面自动上传（打分选框 / 点开入口 / 校验生效 / 关弹窗）
│  ├─ publish-image.js    # 图文分发引擎（多图上传）
│  ├─ publish-article.js  # 文章分发引擎（标题、正文与正文配图）
│  ├─ scheduler.js        # 定时发布调度器（每 30s 扫到期任务）
│  ├─ authlike.js         # 登录态响应判定（多平台返回码归一）
│  ├─ profile.js          # 登录身份识别（昵称/ID/头像，含本地缓存）
│  ├─ ip.js               # 出口 IP 探测与按 IP 分组
│  ├─ collect.js          # 采集框架 + 平台探针
│  ├─ store.js            # JSON 存储（账号/内容/指标/日志）
│  ├─ wechat-sync.js      # 收件箱接收状态（仅手动上传，不扫描微信数据）
│  ├─ wechat-vault.js     # 历史快照库：清理旧份的安全边界（仅 CLI）
│  └─ demo.js             # 示例数据
├─ public/                # 控制台前端（无框架，原生 JS）
│  ├─ index.html  styles.css  app.js
│  ├─ cover-resolve.js    # 封面横竖分槽 → 平台的分配规则（前端/服务端/引擎共用）
│  ├─ cover-studio.js     # 封面裁剪器（canvas，横竖互转、不放大）
├─ scripts/
│  ├─ selfcheck.js        # 隔离与指纹自检
│  ├─ diag.js             # 摸平台未登录 Cookie / 探针状态（调适配器用）
│  ├─ test-auth.js        # 登录态判定回归（干净环境 / 伪造无效凭据）
│  ├─ sniff.js            # 抓管理页真实接口与响应（校准采集适配器）
│  ├─ make-samples.js     # 生成测试封面与占位视频
│  ├─ test-adapt.js       # 内容适配 / 平台识别回归（61 项）
│  ├─ test-cover-upload.js # 封面自动上传回归（6 组伪造页面 / 27 项）
│  ├─ test-cover-studio.js # 封面双槽 + 裁剪器前端回归（5 组）
│  ├─ test-cover-dispatch.js # 封面分槽 → 服务端建任务回归
│  ├─ test-distribute.js  # 分发链路集成测试（17 项）
│  ├─ shot-dist.js        # 分发界面端到端截图回归
│  ├─ shot-dist-plus.js   # 图文/微调/定时界面回归
│  ├─ test-schedule.js    # 定时调度回归（45 项）
│  ├─ test-image-distribute.js # 图文适配回归（93 项）
│  ├─ test-article.js     # 纯文章适配回归（20 项）
│  ├─ test-publish-status.js   # 终态判定回归（56 项）
│  ├─ test-wechat-vault.js     # 采集快照清理的删除边界与回滚回归
│  ├─ wechat-vault-gc.js       # 查看/清理采集快照占用（默认干跑）
│  └─ shot.js             # 界面回归截图
├─ data/
│  ├─ db.json             # 账号 / 内容 / 指标 / 日志 / 分发任务（写入前自动留 .bak）
│  ├─ uploads/            # 分发任务的文件与现场截图（对外 /uploads/...）
│  ├─ samples/            # 测试素材（封面、占位视频）
│  └─ profiles/<accId>/   # 每账号独立浏览器目录（Cookie/缓存/存储）
└─ 启动.bat        # 起服务（端口已占用时只开浏览器，不会重启）
└─ 重启.bat        # 杀掉监听 5178 的进程再起，改完服务端代码用这个
```

## 附：小红书采集模式说明（0.1.2）

小红书创作者接口（`/api/galaxy/v2/creator/note/user/posted`）强制要求页面自带的 `x-s` / `x-t` 签名，
用 `context.request` 直接请求会返回 **406**。因此该平台采用**页面响应嗅探**：

1. 打开笔记管理页（`/new/note-manager`）；
2. 监听该上下文里 URL 命中 `note/user/posted` 的响应并缓存 JSON；
3. 列表是虚拟滚动、没有"下一页"按钮，需滚动内部容器才会触发第 2 页（10 条/页）；
4. 合并、去重后按真实字段映射：`display_title` / `time` / `view_count` / `likes` / `comments_count` / `collected_count` / `shared_count`。

实测（19 篇笔记的真实账号）：一次采集拿全 19 条，二次采集 `added=0 / updated=19`，幂等。

## 附：0.1.1 修复记录

| 问题 | 现象 | 修复 |
|---|---|---|
| 小红书登录态误判 | `a1`/`webId` 设备 Cookie 被当登录凭据，未登录也显示"已登录" | 拆 `sessionCookies`（强）/ `deviceCookies`（弱），只用 `web_session` 判定 |
| 失败原因误导 | 任何采集失败都报"所有接口探针均未取到数据" | 探针识别 `auth` 类响应，直接提示"登录已失效/需登录"并回写登录态为 `logged_out` |
| 状态被覆盖 | 浏览器运行时只显示"运行中"，看不到"未登录" | 两个状态并列显示 |
| 看不见的浏览器 | 采集用无头模式拉起后一直挂着，用户点"打开浏览器"复用的仍是后台窗口 | 采集结束自动关闭自己拉起的无头实例；开有头时若发现旧的无头会话则先关闭再重启 |
| 数据文件被写坏 | 未加载数据时调用 `flush()` 会把 `null` 写入 `db.json` | 未加载不写盘；读取到非法内容自动备份为 `.broken-*` 并重建；每次写入前保留 `.bak` |

配套诊断/回归脚本：

```bash
node scripts/diag.js xiaohongshu   # 看该平台未登录时有哪些 Cookie、探针返回什么
node scripts/test-auth.js          # 验证"干净环境不误报"与"无效凭据判为登录失效"
```

## 附：视频号分享链接（0.3.1）

视频号作品可以一键取出**可在微信里打开/转发的分享短链**（形如 `https://weixin.qq.com/sph/ANK9BgfwO`）。

### 怎么做的

不是破解、不调第三方解析，而是复用账号自己的浏览器环境，调视频号助手自带的能力：

```
POST /cgi-bin/mmfinderassistant-bin/post/get_object_short_link
body { exportId: <objectId>, nonceId: <objectNonce>, scene: 40 }
resp { data: { shortUrl } }
```

这个接口路径是从视频号助手前端包（`res.wx.qq.com/.../finder-helper-web/...js`）里
`getObjectShortLink → getShortLink` 的映射表反查到的；机器人不带原站 Referer/Origin 会被回 `errCode: 300333`。

`objectNonce` 是每次列表返回的一次性凭据，所以：

- **采集时顺手存**（`lib/collect.js` 的 channels 适配器写入 `nonceId`）；
- 老数据没有 nonce 时，`lib/share.js` 会自己按 `lastBuffer` 翻作品列表找到对应作品再取（默认最多 4 页）；
- 取到的链接会**回写到内容记录**（`shareUrl`），之后表里直接显示「打开链接」，不重复请求。

### 用法

内容与流量 → 视频号那一行 → 「取分享链接」。拿到后自动复制到剪贴板，表格里变成可点的「打开链接」。

接口：`POST /api/contents/:id/share-link`（按内容 ID）、`POST /api/accounts/:id/share-link`（按 objectId）。

### 实测

| 项 | 结果 |
|---|---|
| 取链接耗时 | 约 2.5 秒（复用已打开的浏览器时更快） |
| 返回 | `https://weixin.qq.com/sph/ANK9BgfwO` |
| 有效性 | 访问 301 → `channels.weixin.qq.com/finder-preview/pages/sph?id=…` |
| 缺 nonce 时 | 自动翻列表找到并回填 |

> 前提：视频号必须处于**真登录**状态。cookie 还在但服务端会话过期时，接口会回 `300333`，
> 此时界面会提示「登录态已失效，请重新扫码」——这不是代码问题，重新登录即可。

---

## 附：头条采集说明（0.2.1）

头条号是 9 个平台里最特殊的一个，踩了两个坑，记录下来避免重复踩：

1. **后台 SPA 在 Chromium 153 下自己崩溃**：`/profile_v4/manage/content/video` 只渲染出左侧导航，
   内容区白屏，控制台报 `Cannot read properties of undefined (reading 'network')`。
   已验证**与我们的指纹注入无关**（用纯净内核 + 同一份配置目录也是白屏），所以不能靠"打开管理页嗅探响应"。
2. **真实接口不在表面上**：原来推断的 `/mp/agw/creator/home/user_info`、`/mp/agw/creator/content/list`
   都是 404。把前端 JS 包（`mp-static/manage/index.*.js`）拉下来 grep `/mp/agw/` 才找到真实路径。

真正可用的接口（需带 `referer: https://mp.toutiao.com/profile_v4/manage/content/video`）：

| 用途 | 接口 | 说明 |
|---|---|---|
| 作品列表 | `GET /mp/agw/creator_center/list?app_id=1231&content_type=video&size=30` | 30 条/页，`page`/`cursor` 均被忽略 |
| 作品列表（游标） | `GET /mp/agw/creator_center/list/v2?app_id=1231&content_type=2&count=10&cursor=<end_cursor>` | **只有 v2 认 `cursor`**，固定 10 条/页 |
| 登录/账号 | `GET /mp/agw/creator_center/user_info?app_id=1231` | 200 即可判定已登录 |

### 采集策略：只取最近一页，历史按需搜索

- 该号实测有 **967 条**作品，全量翻页要 90+ 页、近两分钟，日常完全没必要。
- 所以**常规采集只取最近一页（30 条，约 6 秒）**。
- 需要找历史内容时用「内容与流量 → 到平台搜索」：按关键词逐页扫（默认最多 12 页 / 120 条），
  命中即入库，扫够 20 条命中就停。实测搜「蓝山」扫 120 条命中 1 条，约 20 秒。
- 头条接口**不支持服务端关键词过滤**（`keyword`/`search`/`q` 都被忽略），所以是"逐页扫 + 本地匹配"，
  关键词越偏门、内容越老，需要扫的页数越多。要更深可传 `maxPages`。

### 全平台按需搜索（2026-11-06：15 个平台全部支持）

原来只有抖音、头条手写了 `search`，其余平台一律回「该平台暂不支持按需搜索」。
现在改为从采集探针统一派生（`lib/collect.js#deriveSearch`），按能力分三条通道：

| 通道 | 平台 | 覆盖范围 | 实机核对 |
|---|---|---|---|
| 原生关键词（接口自带后台筛选参数） | 百家号 `search` / 企鹅号 `search` / 汽车之家 `searchtext` / 一点号 `title` / B站 `keyword` / **微博 `q`** / **知乎 `search_word`** / **视频号 `wording`（在 POST body）** / **头条 `filter_params`（JSON，键 `search_word`）** | **全库匹配**，一次拿全，最省请求 | 微博 20+20 条全命中且第 2 页不同；知乎 `极狐` 6 / `吉利` 20 全命中；视频号 `奔驰` 49 / `极狐` 17 / 乱码 0；头条 `极狐` 扫 30 命中 10（平台只给最近 30 条）；其余五个命中率 100%、与首页重合 0 |
| 页面嗅探 + **后台搜索框** | 搜狐 / 易车 / 快手 / 小红书 | 打开管理页，在后台搜索框输入关键词，截平台自己发出的搜索响应 | 四家都有搜索框且触发服务端过滤：搜狐 `titleKeyword` / 易车 POST `param.title` / 快手 POST `keyword` / 小红书 `managemaent/search?keyword`。实机：搜狐「极狐」6 条、快手「极狐」14 条、易车「阿维塔」2 条、小红书「方程豹」1 条 |
| 静态地址（只取一页，标 `partial`） | 懂车帝（图文 + 视频各 21） | ~42 条 | 响应里有 `end_cursor`+`has_more`，但 6 种参数名全试过都返回首页；后台只有日期筛选、没有搜索框 |
| 翻页 + 本地过滤 | 抖音 | 游标 30 页 | 后台**有**「搜索作品」框，但实现是「全站搜索拿 aweme_id → work_search 查详情」两步，`work_list` 七个关键词参数名全被忽略 |

**上一轮标错、本轮修正的两处**（都是「试错接口/参数名」导致，不是平台没有搜索）：
- **微博**：`ajax/statuses/mymblog` 不认 `keyword`/`q`，但个人主页「搜索我的微博」走的是独立接口 `ajax/profile/searchblog?uid=&page=&q=`，原生搜索 + 可翻页。
- **知乎**：`creators/creations/v2/all` 认的是 `search_word`，不是 `keyword`。

- 前端「到平台搜索」限并发 **3 个账号**：每个账号要拉起独立浏览器进程，19 个全并发会爆内存，也容易触发平台风控。
- **四个嗅探平台为什么不直连**：易车 POST body 带 md5 `sign`；快手 URL 带 `__NS_sig3`（body + `api_ph` cookie 参与计算，直连恒 500002）；小红书搜索在 `edith.` 域、要 `x-s`。签名只能由页面 JS 生成，硬复现等于重写平台前端，所以走「页面内输入关键词」。搜狐其实可以直连（`titleKeyword` 在 query 里、无签名），但需要 accountId 而账号身份里没存（`platformProfile.id` 为空），暂时也走页面。
- **视频号**（2026-11-06 人工陪抓破案）：之前在 headless / 有头模式下 iframe 都渲染不出来，`/post/{post_search,search,...}` 又全是 `Cannot POST`（微信对任意路径返 200，要看 `errCode=-1`）。最终由**人在有头窗口里手动点一次「搜索视频」**、脚本在旁边截请求拿到：
  `POST /micro/content/cgi-bin/mmfinderassistant-bin/post/post_search_user_page`，关键词在 body 的 **`wording`** 字段，`_log_finder_id` 传空也能用。第 1 页即返回该词全部匹配，`lastBuffer` 翻页返回空。
- **头条**（同日破案，推翻「后台没有作品搜索」的结论）：从 mp 前端 bundle 的 API 层参数表里挖到 `filter_params`，是 JSON，键为 `search_word` —— `list?...&filter_params={"search_word":"极狐"}`。硬限制：结果固定只给最近 30 条，`page`/`end_cursor`/`page_time`/`PageCursor` 全试过都返回同一批 → `maxPages:1`。平台按全文匹配、标题可能不含关键词，所以 `serverFiltered:true` 跳过标题二次过滤，并带「参数失效自检」兜底。
- 抓包工具：
  - `node scripts/probe-search-box.js <platform> [accountId] [关键词]`（`PROBE_INPUT=<序号>` 指定第几个输入框，`PROBE_HEADED=1` 用有头模式）—— 打开管理页、找搜索框打字、打印搜索前后的请求差异（含 POST body）。
  - `node scripts/find-api-in-bundle.js <platform> [正则] [页面URL]` —— 页面渲染不出来时，直接下载前端 JS 正则搜接口路径（头条「无搜索接口」的结论就是靠它）。
- 接口返回 `partial: true` + `note` 时，状态行会单独列一条「覆盖范围有限」，不要把"没搜到"当成"没发过"。
- 回归：`npm run test-collect-adapters`（含 `scripts/test-search-adapters.js`，离线断言全平台派生、翻页 cursor、关键词编码、partial 标记）。

---

## 十、素材接收：仅手动上传

**AccountHub 不再自动遍历或读取微信聊天记录。** 原来的「转发即采 / 定时兜底 / 启动首轮 /
按日期回补」全部移除，进程里没有任何监听微信目录、解密快照、推送会话的代码。

### 10.1 唯一入口：小程序手动上传

素材由人在 WorkBuddy 小程序里选择目标文件并提交，走到后端同一个收件箱接口：

```bash
curl -X POST http://127.0.0.1:5178/api/inbox \
  -F "title=素材标题" -F "contentType=video" \
  -F "video=@D:/clips/a.mp4" -F "cover=@D:/clips/a.jpg"
```

| 字段 | 说明 |
|---|---|
| `video` / `cover` / `images` | multipart 文件，字段名与分发接口一致 |
| `contentType` | `video` / `imageText` / `article` |
| `sourceMsgId` 或 `uploadId` | 可选。同一次提交重试时带同一个值即可去重；不带时服务端生成 `manual-<时间>-<随机>` |
| `source` / `sourceChat` | 可选，默认 `manual` / `手动上传` |

文件落库后的处理与改造前完全一致：进收件箱 → 人工编辑 → 选账号 → `/api/distribute/run`。
`lib/wechat-sync.js` 现在只记录「最近一次手动上传」的批次，供素材箱「本次上传」筛选。

### 10.2 已下线的接口

`POST /api/wechat-sync/run`、`GET /api/wechat-sync/chats`、`PATCH /api/wechat-sync`
现在统一返回 `410 WECHAT_AUTO_SYNC_REMOVED`，不会再触发任何采集。

### 10.3 历史快照清理（仅 CLI）

升级前采过的解密快照可能还留在 `%LOCALAPPDATA%\YichenWeChatVault\windows-live\snapshots\`。
服务端不再有采集产物要维护，`/api/wechat-sync/vault*` 接口已移除；需要腾空间时用 CLI：

```bash
npm run wechat-vault              # 干跑：看保留谁、删谁、能释放多少
npm run wechat-vault -- --apply   # 真删（只认 UUID v4 目录，保留 latest.json 指向的那份）
```

删除边界仍在 `lib/wechat-vault.js`：只处理 `snapshots` 的直接子目录、只认 UUID v4、
不跟随链接、`realpath` 必须仍在根内、确认不了就整轮跳过。回归：`npm run test-wechat-vault`。

## 十一、API 速查

```
GET    /api/meta                     平台表、内核、目录、适配器
GET    /api/accounts?q=              账号列表（含运行状态与汇总）
POST   /api/accounts                 新建账号
PATCH  /api/accounts/:id             改名称/分组/代理/重生成指纹
DELETE /api/accounts/:id?purgeProfile=1
POST   /api/accounts/:id/open        启动该账号浏览器（可指定 url）
POST   /api/accounts/:id/close
GET    /api/accounts/:id/login       检测登录态
GET    /api/accounts/:id/fingerprint 指纹自检（声明值 vs 实测值）
POST   /api/accounts/:id/collect     采集内容与流量
POST   /api/accounts/:id/fetch-search  { q, maxPages? } 按需搜索：逐页取数，命中入库

# 出口 IP 与分组
GET    /api/ip-groups                按出口 IP 分组（同 IP 一组，未探测垫底）
POST   /api/accounts/:id/profile     识别登录身份（昵称/ID/头像）
GET    /avatars/<accountId>.<ext>    账号头像（本地缓存）
POST   /api/accounts/:id/probe-ip    探测单个账号出口 IP
POST   /api/accounts/probe-ip-all    批量探测（串行）
POST   /api/contents/:id/share-link   视频号：取作品分享短链（写入 shareUrl）
POST   /api/accounts/:id/share-link   { objectId } 同上，按作品 ID 取
POST   /api/accounts/:id/seed-demo   载入示例数据
GET    /api/contents?q=&accountId=&platform=&from=&to=
GET    /api/analytics?days=30        趋势/分布/爆款
GET    /api/logs

# 素材接收（仅手动上传）
GET    /api/wechat-sync              接收状态（最近一次手动上传的批次）
POST   /api/inbox                    手动上传（multipart：video/cover/images + 文案字段）
                                     自动采集接口 /api/wechat-sync/run|chats|vault* 已下线（410）

# 一键分发
POST   /api/accounts/detect          { text } → 识别平台 + 建议账号名
POST   /api/distribute/preview       multipart(video,cover,title,desc,topics,accountIds)
                                     → 各平台适配结果（title/desc/topics/limits/warnings/blocked/unsupported）
POST   /api/distribute/run           multipart + mode=preview|fill|submit + contentType=video|imageText|article
                                     + scheduledAt(本地时间) + overrides(JSON) → { jobId, skippedAccounts }
                                     不支持的平台建任务前自动剔除；全部不支持 → 422 CONTENT_TYPE_UNSUPPORTED
GET    /api/jobs                     任务列表 + counts/summary
GET    /api/jobs/:id                 任务详情（含 items[].steps[]、screenshot、autoConfirm）
POST   /api/jobs/:id/retry           { accountId? } 单账号重试（已成功的不重发）
POST   /api/jobs/:id/items/:accountId/confirm
                                     人工收口：把 need_confirm / failed 的条目记为 success
                                     （{ platformStatus?: success|reviewing|unknown }）
                                     —— 自动核验（lib/auto-confirm.js）走同一段逻辑，source=auto
GET    /api/scheduler/status         定时队列状态 { running, scheduled }
GET    /uploads/<jobId>/<acc>.png    任务现场截图（静态）
```


### 发布成功后自动保存分享链接

视频分发的「自动提交」模式确认提交成功（含待审核）后，会自动登记后台取链任务。后台按本次提交时间、适配后的标题或正文匹配唯一作品；视频号调用已有的分享短链接口，其他已接入采集的平台保存作品返回的公开链接。不会仅凭“最新一条”选作品。

链接保存在 `data/share-links.json`，同时写回 `data/db.json` 的发布条目与内容记录。任务结果和内容详情会显示已保存的分享链接。无需点击“取分享链接”。

审核中、列表尚未同步或暂时取链失败时，后台自动重试，最多 24 次，间隔从 30 秒逐步增加到 1 小时。重启服务后继续未完成的取链任务；取链失败不会改变发布成功状态，也不会重新提交视频。登录失效、作品无法唯一匹配或平台没有返回公开链接时，会记录原因。预览与填好待确认模式不自动登记取链。

隔离回归测试（不访问真实平台、不发布视频）：先设置 `AH_TEST_DATA_DIR` 为临时目录，再执行 `npm run test-auto-share`。


### 发布结果自动核验（分发完不用再手点「确认已完成」）

引擎点完发布后只能读页面文案，平台改文案 / 弹窗延迟 / 异步跳转都会让结果落进 `need_confirm`。
`lib/auto-confirm.js` 负责把这一步补成机器可判定：

1. 引擎在"已点发布但状态未知"时写 `item.autoConfirm = { submittedAt, knownExtIds, expectedTexts }`；
2. 任务结束后（且没有别的任务在跑、auto-share 不忙、账号窗口未被人工占用）开**无头**窗口打开平台作品列表；
3. 在 `submittedAt` 附近的时间窗内找标题唯一匹配、且不在 `knownExtIds` 里的一条；
4. 命中 → `lib/job-finalize.js` 统一收口为 `success`（`confirmSource=auto`，回填 `shareUrl` / `publishedExtId`）；
   没命中 → 退避重试 7 次（20s→15min），超时转 `exhausted`，保留「手动确认」按钮。

前端把这类条目显示为「自动核验中 · 第 N 次」，并在任务结束后继续轮询直到它们收口，
历史列表的成功/待确认计数会自己刷新。`fill` / `preview` 模式不参与（引擎没有提交动作）。

回归：`npm run test-auto-confirm`（匹配规则、登记边界、命中收口、退避与上限、并发守卫）。


### 归档到腾讯文档（关闭控制台页面时）

发布成功并取到分享链接后，链接与文案会在**你关闭控制台页面那一刻**归档到腾讯文档在线表格：
<https://docs.qq.com/sheet/DVHN0cHBHdWxLa09W>（`file_id=TstppGulKkOV`，子表 `BB08J2`）。

列：`发布时间 / 账号 / 平台 / 文案 / 分享链接 / 作品ID / 同步时间`。

- 只收「submit 模式 + 视频 + shareLink.status=saved」的条目，预览、填好待确认、图文/文章都不收。
- 文案取**该平台实际发布的版本**：有分平台 overrides 时用 overrides 的标题/正文，否则用全局标题+正文。
- 前端在 `pagehide` 时用 `navigator.sendBeacon` 打 `POST /api/tencent-sync/close`，服务端把时刻记到
  `data/tencent-sync.json` 的 `closedAt`。**这就是"这一轮发完了"的分界线**，靠它避免边发边写。
- 真正的写入由 `node scripts/sync-tencent-docs.js` 完成，它只同步 `publishedAt <= closedAt` 的行。
  为什么不在服务里直接写：腾讯文档的票据由 WorkBuddy 宿主注入环境变量，本机常驻的 Node 服务拿不到，
  所以走插件的 `tencentdocs.py` 同一条通道，不落盘 token。

```bash
node scripts/sync-tencent-docs.js            # 正常同步（WorkBuddy 定时任务每小时跑一次）
node scripts/sync-tencent-docs.js --all      # 兜底补漏：忽略关闭时刻，把所有未同步的都写上
node scripts/sync-tencent-docs.js --dry-run  # 只打印要写什么
```

已同步的 key（`accountId|extId`）记在 `data/tencent-sync.json` 的 `syncedKeys`，重复跑不会写重复行。
写入起点同时参考状态里的 `nextRow` 和表格实际已用行数，两边取大，避免手动插行后错位。

> 改这一层要重启服务才生效（`/api/tencent-sync/*` 是新增路由）。若浏览器被强制结束、beacon 没发出去，
> 那一批会一直待同步，等下一次关页面或手动 `--all` 补上。

### 搜索作品链接与导出

“内容与流量”的每条作品记录在同一个单元格里显示有效的作品链接与分享链接（相同则只显示一条），并可复制。视频号缺失的分享链接会自动逐条获取；取不到时显示平台返回的原因，不编造链接。

“导出 CSV”打开导出设置，导出范围在弹窗里选：有勾选时默认“仅导出勾选的作品”，可切换成“当前表格全部作品”（没有勾选时默认整表）。字段里“作品链接 / 分享链接”合并为一列，作品链接在前、分享链接在后，同一条链接不重复写。文件使用带 BOM 的 UTF-8 编码，Excel 可直接打开。若接口命中超过当前返回上限，页面明确显示当前表格条数，导出与当前表格一致。表格数据一渲染出来导出按钮就可用；视频号分享链接在后台逐条补齐，补齐期间导出会先最多等 3 秒把链接带上，仍未补齐的行在“链接状态”里标“分享链接获取中”，不会谎称平台没提供。

回归：设置 `AH_TEST_DATA_DIR` 为临时目录，启动本地服务后运行 `npm run test-content-export`。测试会拦截作品查询和取链接口，不操作真实账号或平台数据。


### 新账号自动同步昵称和头像

创建账号后自动打开该账号独立的登录窗口。保持控制台页面打开并完成扫码登录，控制台会检测登录状态并调用身份识别接口，保存并展示平台昵称和头像。无需点击“检测登录态”或“识别身份”。名称优先使用平台返回的昵称，兼容仍在运行的旧版服务。

只拿到部分信息或请求临时失败时自动重试。待同步任务保存在控制台本地存储，刷新或重新打开控制台会继续；登录窗口关闭时暂停检测，再次打开账号浏览器后继续。平台未提供昵称或头像时保留待同步状态和原因。

隔离流程测试：设置 `AH_TEST_DATA_DIR` 为临时目录，启动本地服务后运行 `npm run test-auto-identity`。测试拦截账号操作，不创建真实账号、不打开真实平台登录窗口。


### 同名账号跨平台分组（替代原 IP 分类）

账号管理原“按 IP 分组”已改成“同名跨平台分组”：优先按平台同步昵称精确归组（去除首尾空白）；没有平台昵称时使用有效的账号名称。相同名称的账号即使真实出口 IP 不同也同组，不同名称的账号即使使用相同出口 IP 也分开。名称尚未取得的账号各自独立，避免所有待同步账号合并。

各账号真实出口 IP、代理设置和探测结果不变。组名自动取账号名称，不再提供对出口 IP 的组头重命名；组内仍可查看真实 IP、探测出口、采集和打开账号。平台筛选、分组筛选、搜索及批量操作作用于当前可见的组成员，昵称刷新后自动重新分组。

浏览器与后端共用 `public/account-groups.js` 的纯函数。旧路由 `/api/ip-groups` 在新服务中返回 `groupBy: account-name`；浏览器直接使用当前账号数据分组，因此当前运行的旧服务无需重启也能使用新视图。

回归：设置 `AH_TEST_DATA_DIR` 为临时目录，启动本地服务后运行 `npm run test-name-groups`。


### 按分组筛选（创建账号时填写的「分组」）

账号页已移除「按平台」视图切换，账号固定按同名跨平台分组展示；平台从“视图”变成工具栏里的一行筛选，新增的「分组」筛选以创建账号时填写的分组字段（`account.group`）为依据。

**① 展示形式**

- 工具栏左侧两行 chips：第一行 `平台`，第二行 `分组`；两行样式、计数、选中态完全一致，避免出现两套交互
- 分组行首项是 `全部分组`（快捷清空），其后每个分组一枚 chip，右侧灰字是该分组在当前平台与关键词下的账号数
- 分组排序：`默认分组` 置顶，`未分组` 置底，其余按账号数降序、同数量按名称；老账号没填分组时归入 `未分组`
- 汇总条在筛选生效时追加 `已筛选：抖音 · 分组 品牌A`，一眼看出当前口径

**② 默认选中与多选**

- 默认选中 `全部分组`，即不按分组过滤
- 分组是**多选**：点一枚 chip 选中，再点一次取消；选中多个分组时在分组维度取并集
- 取消到最后一个分组时自动回落到 `全部分组`，不会出现“一个都没选导致满屏空白、又找不到恢复入口”的死路
- 选择只存在内存里，刷新后回到 `全部分组`；`缩略显示 / 详细显示` 仍沿用原有的本地存储偏好
- 账号被删除或改了分组后，失效的分组选择自动丢弃，避免筛出空列表却找不到可取消的 chip

**③ 与平台筛选、搜索、同名跨平台分组的联动**

| 组合 | 规则 |
|---|---|
| 分组 × 平台 | 取交集，两者可同时生效 |
| 分组 × 搜索关键词 | 取交集，关键词仍匹配昵称、平台昵称、分组名、备注、出口 IP |
| 分组 × 同名跨平台分组 | 先按平台/分组/关键词筛账号，再按名称归组；组内只保留命中的账号，整组无命中时隐藏该组 |
| 分组 × 组头批量操作 | 「探测出口 IP / 全部采集 / 全部打开」只作用于组内当前可见的账号 |
| 计数 | 平台 chip 计数跟随分组筛选，分组 chip 计数跟随平台筛选，便于判断某个组合有没有账号 |

空结果文案按有无账号区分：有账号但筛不到时提示「没有匹配的账号，换个关键词，或清空平台 / 分组筛选」；一个账号都没有时提示去新建。

回归：`npm run test-name-groups` 覆盖分组 chips 的默认态、多选取并集、与平台/关键词取交集、汇总条文案与空组隐藏；`npm run test-account-merge-ui`、`npm run test-auto-identity` 已同步到分组视图。


### 内容与流量多选

账号、平台筛选使用复选下拉框，可全选、取消全选或逐个勾选。同一筛选项内取并集，账号与平台之间取交集，并继续应用关键词和时间范围。取消全部勾选时显示空结果，不会悄悄扩大到全部账号。多选查询兼容旧服务的单账号/单平台接口。

作品表格每行支持勾选，表头可全选当前表格，并显示已勾选条数。导出弹窗的范围默认跟当前勾选走：勾了作品就只导出这些作品，没勾才导出整表；“导出勾选（CSV）”快捷入口在有勾选时仍然可用，两者都会在弹窗里显示本次条数。刷新或重新查询时保留仍然存在的行勾选，避免勾好的记录被刷新清掉。

“一键刷新”和“到平台搜索”也只针对当前账号、平台交集内的账号逐个执行。

回归：设置 `AH_TEST_DATA_DIR` 为临时目录，启动本地服务后执行 `npm run test-content-multiselect`。测试使用拦截的模拟接口，不采集或搜索真实平台。

**账号选择器的三种切法**

「全部账号」下拉顶部可以切换按什么方式看这批账号，切换只重排选项，不动已勾选的账号，也不会重新查作品：

| 方式 | 分组依据 | 用途 |
|---|---|---|
| 按平台 | 账号所属平台（默认，与旧版一致） | 只想在某个平台里挑账号 |
| 名称分组 | 同名账号跨平台自动归组（与「账号管理」里的名称分组同一套规则，未同步昵称的账号各自成组） | 一个 IP 人设分布在多个平台时，整组一起选 |
| 自选分组 | 创建账号时填写的「分组」字段，未填的归入「未分组」 | 按业务线（探店号、种草号…）批量选账号 |

- 组头带一个复选框：勾上=选中整组账号，取消=整组排除；部分选中时显示为半选，并给出「已选 x/n」
- 组内的平台图标说明这组账号分布在哪些平台；名称分组里组内昵称必然相同，所以行内改显示平台，同平台多个账号再补 id 尾号区分
- 组头与全选项的统计都基于「当前平台筛选后的账号」，与既有的平台×账号取交集规则一致
- 搜索框按账号昵称、同步名称、自选分组名、平台名查询，只过滤选项显示，不影响已勾选范围
- 分组方式记在本地存储里，刷新后保持；关键词只在本次会话生效

回归：`npm run test-content-groups` 覆盖三种分组切法、整组勾选/取消、部分选中态计数、关键词过滤与方式记忆。


### 平台小窗口预览与发送

一键分发中，点击目标账号分组的平台名称，或适配卡片上的“预览 / 发送”，可从当前浏览器弹出平台预览小窗口。窗口展示该平台的接收账号、适配标题、正文、话题、规则提示与本地视频/图片。预览为按平台规则适配的本地展示，最终样式以平台为准。浏览器拦截弹窗时，页面会提示允许控制台弹窗。

可在小窗口勾选该平台的接收账号，然后点击“发送”。发送通过既有发布引擎以 submit 模式建立任务，只包含小窗口所选账号，使用预览时保存的内容及微调设置。修改主窗口内容后需点击“刷新预览”更新小窗口。设置有效的未来发布时间时，按钮显示“定时发送”；过期或太近的时间会阻止发送。

重复点击会被拦截。当前有未结束任务、未选择接收账号、预览未生成或所选账号的规则校验未通过时不能发送。请求结果不明确时不自动重新提交，窗口提示先检查任务历史，避免重复发布。提交后可从小窗口打开任务历史查看状态、步骤和分享链接。主控制台关闭或刷新后，旧预览连接断开，需要从主窗口重新打开。

回归：设置 `AH_TEST_DATA_DIR` 为临时目录，启动服务后运行 `npm run test-platform-window`。测试操作真实浏览器小窗口，预览与发送请求全部拦截，不发布真实内容。


### 平台与账号筛选联动

“内容与流量”先选平台，再选账号：平台列表仅展示已添加账号的平台，并标明账号数；账号下拉只显示当前所选平台的账号，按平台分组并标明归属。“账号全选”仅作用于当前平台范围。

切换平台时移除不匹配的账号勾选。若原先勾选的账号在新平台中全部不适用，默认展示新平台范围内的全部账号；用户主动清空的账号选择仍保持空结果。保留有效的多选账号，不把不同平台的同名账号混为一个账号。

查询、采集、平台搜索及导出共用账号与平台范围。作品行中的昵称和平台以所属账号的最新资料显示；资料刷新时同步更新表格及导出，保留当前作品勾选。回归已纳入 `test-content-multiselect`。


### 抖音采集修复（2026-11-02）

抖音作品采集切换到当前创作者管理页使用的 `/janus/douyin/creator/pc/work_list`，按 `max_cursor` 游标持续翻页。登录复核改为当前的创作者用户信息接口。采集器版本为 2，旧服务尚未加载修复时，控制台会明确提示重启，并阻止继续用旧接口误报“暂无作品”。

只有接口确实返回作品列表，并明确确认空列表时，才认定账号没有作品。缺少列表字段、分页失败、游标重复或超过页数上限都返回失败，不冒充完整采集。保留字符串作品 ID，采集标题、发布时间、播放、点赞、评论、分享、收藏及作品链接。按需关键词搜索也使用新接口。

真实登录环境验证读取到 79 条不同作品，所有记录均有作品链接；验证输出与运行中服务数据库分开保存，避免第二个进程覆盖服务内存中的数据库。修改后需重启原 AccountHub 服务，重新加载采集器，再从界面采集入库。回归：`npm run test-douyin-collect`（模拟接口，不接触真实账号）。


### 选择导出字段，默认直接导出

两个导出按钮都会先打开字段选择窗口。可勾选标题、账号、平台、日期、各项指标、作品/分享链接等 14 个字段，支持全选和清空，至少选择一个字段才可导出。成功导出后会记住字段偏好。

窗口里“导出前刷新账号数据”**默认不勾选**：确认后直接用当前表格里最近一次采集的数据生成文件，点一下就能拿到 CSV / Excel，不会被采集失败卡住。需要最新数据时再手动勾选——勾选后先对当前平台与账号范围重新采集，再重新加载筛选结果并导出；此时若刷新失败、范围改变或所选作品不再存在，则停止导出并显示原因。

检索（关键词 / 时间 / 账号范围）只会刷新表格数据，不会让导出按钮变灰：视频号分享链接属于后台补全，补齐后原地更新对应单元格，不阻塞导出。

回归：设置 `AH_TEST_DATA_DIR` 后运行 `npm run test-csv-options`（账号与采集接口全部模拟，不操作真实平台）。


## 素材箱（2026-11-03）

待发布收件箱新增素材箱：手动上传成功后自动显示本次上传批次的文章、视频和图片，可切换到历史素材（最近 500 条收件记录），按类型筛选或搜索。

- 点击缩略图勾选，或将缩略图拖到「待上传素材」区；同一区域可接收电脑里的图片、视频、TXT / Markdown 文件。
- 每份草稿最多 1 篇文章、1 个视频、20 张图片。选择视频时，第一张已选图片用作封面；文章提供标题、正文和话题。
- 点击「生成发布草稿」后，只有选中的文件会复制到新草稿，原收件记录和源文件独立保留。在下方草稿中选择分发账号后继续原有填充流程。
- 新安装首次上传前显示最近入库素材；空上传批次显示 0 项，不混入历史内容。轮询刷新不会切走用户正在查看的历史筛选。
- 本地文件只有在点击生成草稿时才上传到本机 AccountHub 服务；待上传区的选择暂存在当前页面，刷新整个页面前请先生成草稿。
- 独立回归：`npm run test-wechat-forwards`（收件箱入库与素材箱，使用临时数据与生成附件）。


### 收件箱分发账号的同名称选择

分发账号复用账号管理页的同名分组规则：优先使用平台同步昵称，同名跨平台账号自动归组，待同步昵称的账号分别显示。勾选组名可全选或取消整组；组内平台可分别选择，部分选中时组复选框显示半选。每组支持展开/收起，刷新列表时保留当前草稿选择及折叠状态。实际保存和填充仍使用逐个账号 ID。


## 搜狐号接入（2026-11-03）

官方后台：https://mp.sohu.com/ 。新建账号可选择「搜狐号」，输入搜狐 / 搜狐号 / sohu / 搜狐链接可自动识别。沿用独立浏览器环境、平台筛选、同名跨平台分组及收件箱分发选择。

- 文章、视频、图集入口从官方当前微前端路由核对，分别为 `/mpfe/v4/contentManagement/news/addarticle`、`addvideo`、`addatlas`。
- 登录判定要求官方账号列表接口成功业务码及正数账号数量，账号选择 Cookie `mpCreatorId` 不作为登录凭据。一个搜狐登录下有多个创作者账号时，需在官方页面选择对应账号。
- 采集读取官方管理页实际发出的 `/mpbp/bp/news/v4/users/news` 响应，只接收 status=4 的已发布内容。按需搜索走「页面嗅探 + 边滚边过滤」：滚到命中够数就停，覆盖范围取决于后台列表能加载多远，不会全量历史。
- 当前官方前端规则：标题 5–72 字；视频不超过 4G；图集 3–40 张、单图 10MB 内。AccountHub 现有单次上传最多 20 张；正文、简介及视频时长为本地预检默认值，以平台页面提示为准。
- 图集需要逐图描述。所有发布配置均标为 verified:false，身份同步、真实采集及自动填充尚需登录后实测。
- 测试：`npm run test-sohu`，不访问真实账号、不执行发布。

## 微信视频号接入（2026-11-04）

官方后台 https://channels.weixin.qq.com/ 。本轮修的是「打开已登录的视频号进不去创作者界面」，真机实测（账号 acc_e9b44b749358）两个原因：

- `/login.html` 在登录态**有效**时不会自动跳到 `/platform`，所以账号窗口原本会一直停在登录页。现在 `/api/accounts/:id/open` 在判定已登录后会显式导航到 `homeUrl`（创作者后台首页），成功/被踢回登录页都会写日志并在界面提示。
- `/platform/post/create` 是 vue-router SPA，冷启动直接打开约 2.5s 后被守卫打回 `/platform`，和搜狐号同类。视频号已声明 `entryWarmup` + `entry`（应用挂载标志、登录页标志、应用内入口「发表视频」、`preferMenu`），`lib/publish-entry.js` 会先在首页等应用挂载，再点侧栏「发表视频」进入发布页，并校验路由真的稳定停在发布页；失败时不会假装进入。
- 通用化：`appReady` / `clickPublishMenu` 现在读 `platform.entry`（默认回落到搜狐号的「发布内容 / 我的内容」），新增 `enterPlatformHome()` 供「打开浏览器」使用。被守卫送回登录页时预热立即返回 false，不再空等 12s。
- 实测结果：登录页 → `/platform` ✔；`/platform` → `/platform/post/create` ✔（via 侧栏「发表视频」，attempts=1），发布页 file 框 / 输入编辑器均在场。
- 回归：`npm run test-publish-entry`（39 项，纯逻辑不联网）；真机排查用 `node scripts/verify-channels-entry.js <accountId>`，会打开该账号浏览器，跑完自动关闭。

## 易车 / 易车号接入（2026-11-03）

官方创作者后台：https://mp.yiche.com/ 。新建账号选择「易车」，或输入易车号 / yiche / 易车链接可识别平台。创建账号后沿用独立浏览器目录、登录身份同步和同名跨平台分组；收件箱和一键分发会列出已添加的易车账号。

- 配置了文章 `/article/index-new`、视频 `/videos/video`、图集 `/releaseImages` 三类官方创作入口，选择器均为 `verified: false`，需要真实登录后校准，不能视为已经验证的自动发布能力。
- 内容采集使用文章和视频管理页自身的 `newslist` / `videolist` 响应，仅接受已发布条目；读取的是管理页实际加载的内容，不承诺全量历史分页。暂不提供按需远程搜索。
- 登录判定要求用户接口返回成功状态及账号身份字段，不使用普通设备 Cookie 判为已登录。
- 视频标题上限 50 字、文章/图集标题 5–28 字来自官方前端规则；文件体积、时长和正文上限为本地预检默认值，以易车页面实时提示为准。
- **视频表单必选项（2026-11-04 真实账号实测，视频传完才渲染表单）**：`*版权`（原创 value=0 / 非原创 value=2，两个 label 直接躺在 `.el-form-item` 里、没有 `.el-radio-group` 包裹，且文案是包含关系，只能按 innerText 完全相等匹配）由 `lib/yiche-form.js` 填；`*添加内容声明`（`.el-radio-group.content-statement-radio-group`，选项是「内容无需标注 / 含AI生成内容 / …」）走 `lib/declaration.js` 的统一通道，内部选项名到平台文案的差异用配置里的 `optionMap` 映射。两项默认全空，不填点「提交」会被平台拦下 —— 这就是"上传后还得人工补是否原创和声明"的根因。
- 上传完成易车会弹「亲爱的创作者…请上传竖版 3:4 封面」的说明弹窗（`.el-dialog__wrapper` + `.v-modal` 全屏遮罩）。实测遮罩期间 `elementFromPoint(提交按钮中心)` 命中的是弹窗本体，**提交点不动**；`lib/yiche-form.js` 的 `dismissTips()` 会在填必选项之前先点掉「我知道了」，关不掉则返回失败、由引擎转入人工确认。该提示带「近30天不再提示」，正常只会遇到一次。
- 图集页实测**没有**版权/声明两项（只有封面与分享开关），但它的图片上传框是 `input.el-upload__input[type=file]` 且 `accept` 为空，`imageText.selectors.images` 里按 `accept*=image` 写的候选匹配不到，图集自动分发尚未打通。
- 官方前端路由与字段已检查；视频表单的版权/声明已真机验证（`node scripts/verify-yiche-form.js`），标题正文与封面的自动填写仍待校准。隔离回归：`npm run test-yiche`（含 `test-yiche-form.js`，不打开账号浏览器、不发起平台请求）。

## 大图片自动缩小（2026-11-03）

上传素材、生成素材草稿、补齐图片以及分发预览/新建任务时，封面和图片统一检查磁盘真实大小。超过 10 × 1024 × 1024 字节时，调用 Windows 自带 System.Drawing 图像组件后台等比缩小，输出独立副本；不打开“照片”查看器，不安装第三方压缩工具，不覆盖原图。

- JPEG/BMP 输出 JPEG，静态 PNG 保留透明度输出 PNG；校正 EXIF 方向，不放大图片，生成文件不超过 10MB 后才继续。
- 超限 GIF、动态 PNG、WebP 等未接入的格式会显示明确错误，避免丢失动画。坏图或压缩失败不会生成待发布草稿或分发任务。
- 收件箱和任务使用缩小后的文件，并记录处理前后字节数、尺寸和原件位置。未超过阈值的文件保持原样，视频不受此规则影响。
- 已保存的旧定时任务不批量改写；旧收件箱素材重新用于分发时会经过检查。后台补抓封面直接入库时，在后续分发上传阶段检查。
- 回归：`npm run test-image-resize`；`scripts/test-image-upload-http.js` 使用独立临时数据库验证完整上传流程，不接触真实账号或执行发布。

快手接入已补齐严格登录验证、采集解析和身份同步标签页保护；`npm run test-kuaishou` 使用模拟响应验证。当前快手接入的视频选择器仍为未实测状态，图文与纯文章会在预览中明确标为尚未接入。

## 时间选择、国内平台与名称优先（2026-11-03）

- 发布时间支持立即/定时切换、日期和时间分开填写、30分钟/1小时/2小时后及明日09:00快捷选项。统一按北京时间解释和显示，提交明确时区的时间；过去、非法或不完整时间会阻止提交，不会降级为立即执行。定时执行需电脑和 AccountHub 服务持续运行。定时图文、文章和视频各自进入对应执行器。
- 待发布收件箱先多选账号名称，选名称只显示其平台，不会勾选任何目标账号；随后选择对应平台/具体账号。取消名称会清除该名称下的目标。保存、刷新和已有提交记录仍按精确账号 ID 恢复。
- 新增微信公众号（https://mp.weixin.qq.com/）、网易号（https://mp.163.com/）、企鹅号（https://om.qq.com/userAuth/index）、大鱼号（https://mp.dayu.com/）四个独立账号环境入口。当前需在平台后台手动发布，自动登录识别、采集和自动填充未接入；应用不会把未知登录态显示为已登录，也不会把未配置的分发类型预览为可用。
- 离线检查：`npm run test-schedule-picker`、`npm run test-domestic-platforms`、`npm run test-inbox-name-first`。均不调用真实账号或执行发布。

## 相同账号自动合并（2026-11-03）

登录身份同步、登录态检测或手动识别身份时，只要发现**同平台且平台账号 ID 完全相同**，就保留最早添加的账号并自动合并重复记录，界面提醒“这个账号已经添加过了，已自动合并”。空 ID、不同平台或不同 ID 不参与合并。

作品、指标、任务、收件箱目标、日志和分享链接的账号引用会一并归并；相同作品、同日指标和同任务目标去重，已成功的发布状态不会回退。重复浏览器窗口会关闭，但其浏览器目录保留作备份，不自动删除登录数据。后台同步产生的合并会在下一次账号刷新时提醒，同一事件不重复提示。

隔离回归：`npm run test-account-merge`（界面测试默认连接 `127.0.0.1:5178`，可用 `AH_TEST_ORIGIN` 指定隔离服务）。测试不操作真实账号或平台。

### 易车登录状态修复

易车 `home/userinfo` 检测按当前官方前端使用带签名参数的 POST，包含客户端字段和请求头，不再普通 GET。签名是公开前端请求格式，并非登录凭据；认证仍依赖账号自身浏览器环境的 Cookie。只有成功响应且存在非空 `mediaName` 才判已登录，`status=10002` 判未登录，接口繁忙、非法请求、网络/结构异常判未知。每次检测都保存状态、原因和检查时间，避免继续显示旧结论。昵称头像同步也复用相同请求和严格身份解析。回归：`npm run test-yiche`。

### 易车头像采集修复

易车创作者接口返回的头像地址是尺寸模板：`.../106587737_{0}_xxx.jpg`，`{0}` 必须替换成具体像素宽（易车只提供 60 / 120），原样请求是 404。之前只有「用户信息接口」这一条路会按平台声明的 `avatarReplace` 替换，「检测登录态」走的登录校验接口（`avator` 字段）没替换，于是把必然 404 的地址直接写进账号档案，界面上就是裂图；头像也因此下载不下来。

现在头像地址在**任何来源**（用户信息接口、登录校验接口、页面兜底）都会统一规范化：替换尺寸占位符、补全 `//` 协议；替换后仍残留 `{n}` 占位符的地址直接丢弃，不落库。同时账号写入时不再用远程地址覆盖已经下载到本地的 `/avatars/...` 头像，探测结果不含头像时也保留旧头像。

回归：`npm run test-yiche`（含 `test-yiche-avatar.js`，离线校验占位符替换、两条接口路径一致、本地头像不被覆盖）。
### 账号隔离保护

- 启动前校验账号目录边界及真实路径，阻止路径穿越或跨目录链接；同账号并发打开串行处理，避免同时争用环境。禁止通过额外启动配置覆盖隔离参数。
- 新建及重建指纹禁止重复种子；正在启动或运行时禁止修改代理和指纹，关闭窗口后再修改。不自动改写已有账号指纹、代理或登录数据。
- 启动时读取本机浏览器可执行文件版本，匹配 UA 和 UA-CH 的版本信息。读取失败显示尚未确认，不把固定版本当作检测结论。
- Canvas 扰动按种子及像素位置稳定计算，读取/导出不修改原画面；自检计算完整 SHA-256，并检查连续读取是否一致。
- 账号详情显示直连、共享代理、重复种子及最近 24 小时实测相同公网 IP 的提示。手工填写或过期 IP 不作为当前出口证据，不自动发起网络探测，也不会自动购买或切换代理。

以上是本地环境隔离和配置一致性保护，不是平台反关联认证，不能保证账号无法被关联；独立目录也不会自动分离公网出口。离线回归：`npm run test-environment`，不打开真实账号、不操作平台。

### 待发布收件箱：分区保存（2026-11-04）

素材队列按视频、图片、文章分区显示；每条草稿独立保存，各区可通过「保存本区修改」保存当前可见草稿的未保存修改。搜索及状态筛选继续生效，保存一个分区不会保存另一个分区的修改。标题和文案由用户手动填写。

图片自动识别、在线识别配置、识别接口和后台扫描已移除，保留现有草稿的标题、文案与素材。验证：npm run test-inbox-media。

## B 站竖版放行 + 收件箱同步到一键分发（2026-11-04）

### 一、B 站竖版视频被误判「视频方向不符」

**根因**：`public/media-spec-core.js` 里 B 站的规格写的是 `orientation: 'landscape'`，视频比例白名单也只有 `16:9 / 4:3 / 1:1`。720×1280 的竖版素材进来先被方向规则拦（`video_orientation`），就算放过方向，`9:16` 也不在白名单里会被 `video_ratio` 二次拦。B 站实际横竖都收（竖版走「竖屏」稿件），这条规则属于写死的主推方向，不是平台限制。

**规则改动**（只改 `SPECS.bilibili`，其它平台一个字没动）：

| 项 | 改前 | 改后 |
| --- | --- | --- |
| `video.orientation` | `landscape` | `any` |
| `video.ratios` | `16:9 / 4:3 / 1:1` | `16:9 / 9:16 / 4:3 / 1:1` |
| `video.prefer` | 无 | `{ landscape: 16:9, portrait: 9:16, square: 1:1 }` |
| `cover.ratios` | `16:9 / 4:3` | `16:9 / 9:16 / 4:3` |

- 新增 `preferredRatio(spec, orientation)`：**首选比例按方向取**。原来「首选」恒等于 `ratios[0]`，竖版素材即使放行也会被提示「非首选、可能加边」，对 B 站竖屏稿件是假警报；比例真不符时，修正建议现在也给对方向（竖版建议 9:16，而不是 16:9）。
- 新增 `coverPrimaryFor(spec, orientation)`：封面缺失时按视频方向给建议。竖版视频不再被建议「16:9 横图」。
- **封面跨平台硬规则保持不变**：竖版视频只能配竖版封面（720×1280 配 1920×1080 仍拦），B 站的 `cover.primary` 仍是 16:9（分发布时间按平台主推展示，与 `lib/platforms.js` 的 `publish.coverRatio` 一致性断言照旧通过）。
- 体积 / 时长 / 短边 / 其它平台白名单全部未改；短边 720 ≥ 540，720×1280 可发。

**生效范围**：同一份规则被三处使用 —— 前端选文件时、`/api/distribute/preview` 与 `/run`、`lib/publish.js` 执行前闸门。前端刷新即生效，**服务端进程要把 `media-spec-core` 重新 require，必须重启 `npm start`**，否则服务端仍按旧规则返回 422。

顺带修了一个口径问题：`previewDistribute` 现在会把服务端探针读到的真实宽高补进前端。浏览器解不出元数据时（webm / HEVC / 加密 mp4），规格面板不再一直停在「待校验」，封面建议也不会再和视频真实方向打架。

### 二、收件箱发布改为「同步到一键分发」再确认

**之前**：卡片上的「确认并填好待发布」直接 `POST /api/distribute/run`，点完任务就建好了，没有二次核对的余地。

**现在**：收件箱只负责把内容送进一键分发，任务必须由人在分发页确认后才建。

1. 收件箱卡片头部新增「选中」勾选圈，列表上方新增工具条：`已选 N 条 / 全选本页 / 清空选择 / 同步到一键分发`。单卡的按钮也改名为「同步到一键分发 ↗」，走同一条路径。
2. 一键分发页顶部新增「待确认」篮子：`待确认 · 当前标题 · 第 i / N 条` + 可点击的条目标签 + `上一条 / 下一条 / 清空待确认`。
3. 同步时带过去的是：标题、文案、话题、**收件箱里勾选的那几个目标账号**、视频 / 封面 / 图片文件。执行模式固定落在「填好待确认」（要自动提交得自己切）。表单里改完直接点「开始分发」，任务建好后自动载入下一条。
4. 状态流转：同步时收件箱记 **编辑中**；「开始分发」成功建任务后才回写 **已提交** + `jobId` + 最终发出去的标题/文案/话题/账号。回写失败只提示，不影响已建好的任务。
5. 全有或全无：任一条缺账号、缺视频、视频还没落盘，就整体不同步并说明是哪一条、缺什么，避免「一半进了分发页一半没有」。
6. 素材按需取回：只有当前正在核对的那一条才 `fetch` 成 `File`，多条大视频不会同时进内存；切条时清空上一份文件与校验结论，不会串素材。
7. 刷新页面会丢篮子（`File` 无法持久化），收件箱记录仍在，重新勾选同步即可。

**改动文件**：`public/media-spec-core.js`（规格与首选比例）、`public/app.js`（篮子状态、预填、回写、`window.DistPrefill`、预览采纳服务端参数）、`public/inbox.js`（多选、`stageMany`、去掉直接建任务）、`public/index.html`（工具条与篮子结构）、`public/inbox.css` / `public/styles.css`（样式）、`scripts/test-media-spec.js`、新增 `scripts/test-inbox-stage.js`、`package.json`（`test-media-spec`、`test-inbox-stage`）。

### 验证方式

- `npm run test-media-spec` —— 31 项，含新增：720×1280 竖版通过且不报方向/比例/分辨率、横版不回归、竖版配横版封面仍被拦、首选比例按方向取、`publicSpecs` 的 B 站方向为 `any`。
- `npm run test-inbox-stage` —— 29 项，隔离临时数据库 + 独立端口 5194 + 拦截 `/api/distribute/run`：多选 → 同步后**没有**创建任务 → 标题/文案/话题/账号/视频封面全部预填正确、模式为 `fill` → 服务端探针读到 720×1280 且 B 站 `mediaErrors` 为空 → 点「开始分发」才发 `mode=fill` 的请求 → 收件箱回写 `submitted` + `jobId` → 自动载入下一条且素材换成它自己的。
- `npm run test-inbox-name-first` —— 收件箱账号名称分组逻辑未回归。
- 界面截图：`shots/60-inbox-multiselect.png`（多选与同步条）、`shots/61-dist-basket.png`（待确认篮子 + 规格面板用服务端参数判为通过）。
- 手工复核：`npm start` 重启服务 → `Ctrl+F5` 刷新 → 收件箱勾两条 →「同步到一键分发」→ 核对标题/账号/规格 →「开始分发」→ 回来看到「已提交」和任务号。

## GitHub 与版本更新（0.7.0 起）

源码仓库：[Adreann3280/account-hub](https://github.com/Adreann3280/account-hub)（私有）。账号数据、Cookie、浏览器资料、上传素材和本机工具记忆均保留在本机，不上传 GitHub 或打包进 Release。

- 检查稳定版本：`npm run update:check`，需要具有该私有仓库访问权限的 Git 身份。
- 安装更新：先停止业务任务和 AccountHub 服务，再运行 `npm run update`，成功后执行 `npm start`。
- 发布版本：提前写好 `CHANGELOG.md`，提交源码，执行 `npm version patch`（或 `minor` / `major`），然后 `git push origin main --follow-tags`。
- GitHub Actions 检查源码与更新机制；稳定标签触发源码 ZIP、SHA-256 和 `update.json` 发布。

详细流程、首次安装和失败处理见 [docs/VERSIONING.md](docs/VERSIONING.md)，每次正式版本变化见 [CHANGELOG.md](CHANGELOG.md)。
