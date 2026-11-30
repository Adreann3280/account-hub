# Word 文档导入入口修复（2026-11-12）

截图中的 `WORD_ENTRY_MISSING` 对应头条号和百家号。原定位器依赖按钮文字、title 或 aria-label，且只展开文字为“导入”的工具栏菜单。

参考用户此前解析的蚁小二 RPA：

- 同目录 `evidence/current-platform-scripts/` 中的平台脚本及 File/DataTransfer 事件交付方式。

这些缓存脚本主要覆盖视频、图文，未提供可直接复用的文章 Word 导入函数。本次复用按平台定位组件、打开入口、再定位文件框的方式；具体文章控件在当前编辑页核验。

## 修复

- 头条号：定位 `.syl-editor-toolbar .syl-toolbar-tool.doc-import button`。该按钮只有 SVG 图标；打开后是“文档导入”弹层和明确接受 DOCX 的文件框。
- 百家号：展开 `.edui-for-bjhInsertionDrawer [class*="-entry"]`，等待异步出现“导入文档”，再打开文档文件框。菜单等待最多 5 秒。
- 百家号导入弹层声明最大 10MB，增加交付前校验。AccountHub 本机接收 Word 的 100MB 上限与各平台的文档限制分别执行。
- 保留正文、图片位置、加载状态和独立封面校验，缺失或歧义入口仍阻止发布。

## 验证范围

`scripts/test-article-word-upload.js` 使用独立临时目录、本机 HTTP 页面和合成账号，覆盖无标签图标、延迟菜单、Word 文件交付、正文/配图位置、封面和提交闸门。补齐夹具对现有 publish-receipt 依赖的隔离替身，避免连接真实发布回执或后台查询。

真实编辑页仅核验入口：头条号和百家号均成功定位；正文读取前后一致，文件选择数为 0。没有上传文档、填写或发布真实文章。
