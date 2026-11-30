# -*- coding: utf-8 -*-
"""MediaCrawler 子进程入口（account-hub 桥接层）。

只做三件事：
1. 把浏览器启动参数改到本机实际存在的 Chromium（MediaCrawler 默认找 1248，
   本机只有 1243；B 站/快手/微博还会硬编码 channel="chrome"）。
2. 覆盖 MediaCrawler 的 CDP / 登录态默认值，让它用 --cookies 走普通 Playwright。
3. 用 MediaCrawler 自己的 app_runner 跑 main.main，保证爬虫的浏览器上下文被清理。

不修改 vendor/MediaCrawler 里的任何文件；所有覆盖都发生在这个进程内。
"""

from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MC_DIR = os.environ.get("AH_MC_DIR") or os.path.join(os.path.dirname(HERE), "vendor", "MediaCrawler")
CHROMIUM = os.environ.get("AH_MC_CHROMIUM") or ""

# 必须在 import main/config 之前把临时目录固定到工作区：Playwright 默认往
# C:\Windows\temp 建 playwright-artifacts-*，在本机会 EPERM。
tmp_dir = os.environ.get("AH_MC_TMP")
if tmp_dir:
    os.makedirs(tmp_dir, exist_ok=True)
    mpl_dir = os.path.join(tmp_dir, "matplotlib")
    os.makedirs(mpl_dir, exist_ok=True)
    os.environ["TEMP"] = tmp_dir
    os.environ["TMP"] = tmp_dir
    os.environ["MPLCONFIGDIR"] = mpl_dir

sys.path.insert(0, MC_DIR)
os.chdir(MC_DIR)

# MediaCrawler 内部用绝对导入（import config / import cmd_arg），cwd 必须是项目根。
from playwright.async_api import BrowserType  # noqa: E402

_orig_launch = BrowserType.launch
_orig_launch_persistent = BrowserType.launch_persistent_context


def _clean_kwargs(kwargs):
    # channel="chrome" 会绕过我们指定的 executable_path，直接删掉。
    kwargs.pop("channel", None)
    if CHROMIUM:
        kwargs["executable_path"] = CHROMIUM
    return kwargs


async def _launch(self, **kwargs):
    return await _orig_launch(self, **_clean_kwargs(kwargs))


async def _launch_persistent(self, user_data_dir, **kwargs):
    return await _orig_launch_persistent(self, user_data_dir, **_clean_kwargs(kwargs))


BrowserType.launch = _launch
BrowserType.launch_persistent_context = _launch_persistent

import main as mc_main  # noqa: E402
import config  # noqa: E402

# 这些没有 CLI 开关，必须在 parse_cmd 之前改；CLI 会覆盖其余同名字段。
config.ENABLE_CDP_MODE = False
config.CDP_CONNECT_EXISTING = False
config.SAVE_LOGIN_STATE = False
config.HEADLESS = True
config.CDP_HEADLESS = True
config.ENABLE_GET_COMMENTS = False
config.ENABLE_GET_SUB_COMMENTS = False
config.ENABLE_GET_MEDIA = False
config.SAVE_DATA_OPTION = "jsonl"
config.AUTO_CLOSE_BROWSER = True
# 只读最近一页/少量作品，避免一条链接校验把账号主页翻个底朝天。
config.CRAWLER_MAX_NOTES_COUNT = int(os.environ.get("AH_MC_MAX_NOTES", "15"))
config.MAX_CONCURRENCY_NUM = 1
config.CRAWLER_MAX_SLEEP_SEC = 1


if __name__ == "__main__":
    from tools.app_runner import run

    try:
        run(mc_main.main, mc_main.async_cleanup)
    except KeyboardInterrupt:
        pass
