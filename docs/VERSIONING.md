# AccountHub 版本与更新

仓库：<https://github.com/Adreann3280/account-hub>（私有）。当前正式版本从 `0.7.0` 开始，使用 `主版本.次版本.修订版本` 和对应的 `vX.Y.Z` 标签。

## 使用者检查与更新

需要 Node.js 24、Git，以及可读取该私有仓库的 GitHub 身份。推荐通过 GitHub CLI 执行 `gh auth login` 和 `gh auth setup-git`；已有可用 SSH 或 Git 凭据的环境可以继续使用。

在项目目录执行：

```powershell
npm run update:check
```

需要更新时，先在 AccountHub 中等待或停止采集、上传、发布等任务，再停止 `npm start` 对应的服务进程，然后执行：

```powershell
npm run update
npm start
```

更新是主动执行的命令，不会在后台替换运行中的代码。更新器使用已认证的 Git 读取此仓库的稳定版本标签，检查本地版本、干净的源码工作区和版本关系后前进到目标版本。具体检查结果以命令输出为准；检查失败时先处理提示，不要用 `git reset --hard` 或 `git clean` 绕过保护。

`data/`、账号凭据、浏览器资料、上传素材、日志和本机工具数据不受 Git 跟踪，不会随源码更新替换。`npm ci` 会按新版本锁文件重装依赖；它失败时保留错误输出，修复网络或环境后重新执行。服务不会自动重启。

源码 ZIP 适合首次安装或审核代码，先校验 `SHA256SUMS.txt` 后解压到新的空目录，并执行 `npm ci`。命令行更新需要 Git 克隆目录；直接解压 ZIP 的目录应通过 `git clone` 新建代码目录，不要覆盖或搬动已有真实账号资料。私有仓库的普通浏览器下载链接同样需要登录。

## 开发者发布新版本

1. 完成源码更改、写入 `CHANGELOG.md` 对应版本条目并提交，保持工作区干净。
2. 在 `main` 分支运行版本检查与隔离更新测试。
3. 增加版本号并创建带注释的标签，再推送主分支与标签。

例如发布修订版本：

```powershell
node scripts/verify-release.js
npm run test:updates
npm version patch
git push origin main --follow-tags
```

使用 `npm version minor` 发布功能版本，`npm version major` 发布不兼容版本。`npm version` 同时更新 `package.json` 和 `package-lock.json`，生成版本提交与 `vX.Y.Z` 标签；应提前为即将发布的版本写好更新记录。不要复用已发布标签。

推送 `main` 会运行 Source checks。推送稳定版本标签会运行 Release，检查标签与包版本一致、提交属于 `origin/main`、源码语法及敏感路径排除，再运行隔离的更新测试。工作流不会连接真实平台账号或执行发布脚本。

这些检查只使用 JavaScript、模拟 Git 仓库和本地 HTTP，因此 CI 安装依赖时跳过安装脚本，不下载或执行 FFmpeg 等媒体程序。实际安装与更新仍执行完整的 `npm ci`；媒体功能和真实平台适配需另行验证。

Release 成功后创建 GitHub Release，附带以下文件：

- `account-hub-vX.Y.Z-source.zip`：`git archive HEAD` 生成的已提交源码。
- `SHA256SUMS.txt`：源码 ZIP 的 SHA-256 校验值。
- `update.json`：版本号、标签、提交号、下载地址、大小及校验值。

工作流使用该次运行的 `GITHUB_TOKEN` 创建 Release，不需要在项目文件里配置 GitHub Token。若发布失败，在 GitHub Actions 查看失败步骤；修复环境后可以从失败的标签工作流重新运行。若 Release 已存在，不覆盖其附件，先确认发布状态。

本地打包可执行 `node scripts/build-release.js --output C:/path/outside-project`。它要求已提交的干净源码，产物目录必须位于项目之外。打包器只归档当前提交，并再次拒绝数据和凭据路径；不会复制、读取或打包 `data/` 内容。

## 可选组件

MediaCrawler 采集引擎单独安装。按 [MediaCrawler 项目说明](https://github.com/NanmiCoder/MediaCrawler) 将源码放到 `vendor/MediaCrawler/`，并在该目录执行 `uv sync`。AccountHub 在 Windows 上使用该目录的 `.venv/Scripts/python.exe`。壹伴扩展可按 [配置说明](yiban-extension.md) 在本机下载。
