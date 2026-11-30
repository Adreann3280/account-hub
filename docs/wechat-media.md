# 微信素材（原图 / 原视频）

把本机微信 4.x 收到的**原图**和**原视频**列出来，导出到 `data/wechat-inbox/`，或者直接建成发布批次。

一句话边界：**只读文件系统，不注入微信进程、不改微信数据、不联网。**

---

## 为什么不用 WeChatRobot

`https://github.com/TonyChen56/WeChatRobot` 是「DLL 注入 + 内存 hook」路线：把 `WeChatSDK.dll`
注入 `WeChat.exe`，再起一个 HTTP 机器人进程收发消息。它只适配微信 3.x，README 开头就写着
「本项目已停止维护，仅供学习参考」；本机微信是 4.2，注入式 hook 没有适配，且有封号风险。

微信 4.x 的图片与视频本身就能离线读：

| 类型 | 落盘位置 | 是否需要解密 |
|---|---|---|
| 视频 | `msg\video\<YYYY-MM>\<hash>.mp4`、`<hash>_raw.mp4`（原片） | 否，标准 mp4 |
| 视频（会话附件） | `msg\attach\<hash>\<月>\Rec\<id>\V\*.mp4` | 否 |
| 图片 | `msg\attach\<hash>\<月>\Img\<hash>[_h|_t].dat` | 是，V2 封装 |
| 图片（以文件形式发的） | `msg\attach\<hash>\<月>\Rec\<id>\F\**\*.jpg` | 否 |
| 会话名 | 解密快照 `contact\contact.db` 的 `contact` 表 | 可选，没有就显示会话 hash |

`msg\attach\<hash>` 的 hash 就是 **md5(会话 username)**，所以会话名可以反查出来。

---

## 图片解密规格（微信 4.x，Windows / macOS 同构）

DAT 文件 = `15 字节头` + `AES-128-ECB 密文区` + `XOR 尾部`：

```
偏移 0..5   07 08 56 32 08 07          固定 magic
偏移 6..9   00 04 00 00                = 1024，恒为 0x400
偏移 10..13 小端 uint32                 这个值决定走哪套布局
偏移 14     01
```

密钥是账号级的，由 UIN 与 wxid 派生：

```js
aesKey = Buffer.from(md5(String(uin) + wxid).toString('hex').slice(0, 16), 'ascii'); // 十六进制串前 16 个字符
xorKey = uin & 0xff;
```

两种布局：

- **small**（`偏移10..13` 是尾长，多数文件 176/…，`size-15-尾长` 通常是 1040）：
  AES 解出 1040 字节 → 按 PKCS#7 去掉 16 字节填充 → 前 1024 字节是明文头 →
  剩下 `尾长` 字节逐字节 XOR `xorKey` → 拼起来。
- **big**（`偏移10..13` = 1048576，高清原图常见）：
  前 1040 字节同上（1024 明文 + 16 填充），**其后全部是明文，不再 XOR**。

判别方式不靠猜：`decodeDat` 两套都试，用解出来的 magic（`FFD8FF` jpeg / `89504E47` png /
`77786766` wxgf）加「尾部是否完整」（jpeg 末两字节 `FFD9`、png 含 `IEND`）来表决。

**wxgf** 是 HEVC 单帧载荷：`77 78 67 66` + 头若干字节 + HEVC 码流。整段喂给
`ffmpeg -f hevc -i - -frames:v 1 out.jpg` 就能出图（本机无需精确裁头）。

### UIN 从哪来

不用扫内存：`%APPDATA%\Tencent\xwechat\net\kvcomm\<UIN>_*_ready.statistic` 的文件名首段就是 UIN。
校验方式是 `md5(str(uin))` 的前 4 个十六进制字符 == 账号目录后缀
（`wxid_m0ozgi2dkb0q22_03e9` 的 `03e9`）。找不到时按 `AH_WECHAT_UIN` → 上次缓存 → kvcomm 的顺序回退。

---

## 代码分布

| 文件 | 职责 |
|---|---|
| `lib/wechat-media.js` | 根目录/账号/UIN 发现、密钥派生、DAT 解码、wxgf 取帧、扫描、导出、导批次、自动下载 |
| `lib/wechat-media-routes.js` | `/api/wechat-media/*`，文件流带 Range（视频可以拖进度条） |
| `public/wechat-media.js` | 「微信素材」面板：筛选、缩略图、多选、导出、导入批次台、自动下载 |
| `public/wechat-media.css` | 面板样式 |
| `scripts/test-wechat-media.js` | 纯 Node 回归：合成样本 → 解码 → 断言 |
| `scripts/manual-wechat-media-smoke.js` | 真 Chromium 冒烟（需先起隔离服务） |

数据目录：

```
data/wechat-inbox/<YYYY-MM-DD>/<时间>_<会话名>_<hash8>.<ext>   导出的原图/原视频
data/derived/wechat-media/<sha1>.jpg                          解码缓存（源文件变了自动失效）
data/wechat-media.json                                        UIN、自动下载状态、上次同步时间
```

---

## HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/wechat-media/status` | 数据根、账号、UIN、密钥就绪、图片/视频数量、ffmpeg、自动下载状态 |
| GET | `/api/wechat-media/items?kind=&month=&q=&limit=&offset=` | 素材清单（按时间倒序，`kind=image\|video`） |
| GET | `/api/wechat-media/thumb?id=` | 缩略图（优先 `_t`，失败退回原图） |
| GET | `/api/wechat-media/image?id=` | 解码后的原图 |
| GET | `/api/wechat-media/video?id=` | 原视频（优先 `_raw.mp4`，支持 Range） |
| GET | `/api/wechat-media/file?id=` | 按类型取原文件（图片解码 / 视频直出） |
| POST | `/api/wechat-media/export` | `{ ids }` → 复制到 `data/wechat-inbox/` |
| POST | `/api/wechat-media/batch` | `{ ids, title? }` → 建批次并把图片当封面、视频当视频 |
| POST | `/api/wechat-media/sync` | `{ enabled, intervalSec }` 开关自动下载 |
| POST | `/api/wechat-media/sync/now` | 立刻同步一轮 |

`id` 是相对**账号目录**的 posix 路径（例：`msg/attach/<hash>/2026-11/Img/<hash>`），
路由层会做越界校验，`../` 一律 404。

---

## 面板怎么用

1. 左侧「微信素材」→ 自动列出本机最近的原图/原视频（首屏 48 条，可继续加载）。
2. 单选/多选 → **导出**（进收件箱）或 **导入批次台**（建批次，视频进视频位、图片进封面位）。
3. 需要持续收新素材：打开「自动下载」，填间隔（≥15 秒）。**只从开启那一刻往后取**，
   首次开启只记基线，不会把历史素材一口气全导出来。
4. 点卡片在新标签页预览原图/原视频。

---

## 环境变量

| 变量 | 作用 |
|---|---|
| `AH_WECHAT_DIR` | 微信数据根（默认 `D:\weixin\xwechat_files`，其次 `文档\xwechat_files`）；一旦设置就只认它 |
| `AH_WECHAT_ACCOUNT` | 多账号时指定 `wxid_..._xxxx` 目录 |
| `AH_WECHAT_UIN` | 跳过自动发现，直接给 UIN |
| `AH_FFMPEG` | wxgf 取帧用的 ffmpeg；不配备就用 `PATH` / `~/.local/bin` |
| `YICHEN_VAULT_DIR` | 解密快照根（用来查会话名）；没有就显示会话 hash |

---

## 常见问题

- **导出报「文件正被微信占用」**：微信会对正在播放/上传的媒体加独占句柄，面板自动退避重试
  3 次（250/500/900ms）+ 一次属性修正；仍失败就稍后再试或先退出微信。
- **导出过一次后再导出同名文件报 EPERM**：微信的媒体文件带 `ReadOnly` 属性，
  `copyFile` 会把属性抄到目标上；代码在复制成功后 `chmod 644`，并对已存在的只读目标先放权限再重试。
- **`keyReady=false`**：说明找不到 UIN。看 `/api/wechat-media/status` 的 `reason`，
  或手动 `AH_WECHAT_UIN`。账号目录后缀与 `md5(uin)` 对不上时不会硬套密钥（避免解出乱码）。
- **wxgf 图片打不开**：本机没有 ffmpeg。装 ffmpeg 或设 `AH_FFMPEG`；此时面板仍能看到缩略图。
- **会话名显示成 hash**：没有解密快照（`contact.db`）时的降级显示，不影响导出。

---

## 测试

```bash
node scripts/test-wechat-media.js        # 纯 Node，合成样本回归（不需要本机微信）
node scripts/run-all.js                  # 全量回归，会自动带上上面这个
```

真浏览器冒烟（隔离数据目录，不动真实 `data/`）：

```bash
set AH_PORT=5180
set AH_DATA_DIR=%TEMP%\ah-wechat-test
set AH_NO_SEED=1
node server.js
# 另开一个窗口
set AH_UI_BASE=http://127.0.0.1:5180
node scripts/manual-wechat-media-smoke.js
```
