@echo off
chcp 65001 >nul
cd /d %~dp0
echo.
echo   启动 AccountHub ...
echo   控制台地址： http://127.0.0.1:5178
echo   关闭此窗口即停止服务（会同时关闭所有账号浏览器）
echo.
start "" http://127.0.0.1:5178
node server.js
pause
