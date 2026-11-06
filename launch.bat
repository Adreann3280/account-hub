@echo off
cd /d %~dp0
title AccountHub Launcher

rem Only HTTP 200 counts as "service is up": a half-open port or a proxy may
rem answer 502/503, and a closed port makes curl print nothing at all.
set "CODE="
for /f %%c in ('curl -s -o nul -w "%%{http_code}" --max-time 3 http://127.0.0.1:5178/') do set "CODE=%%c"
if "%CODE%"=="200" goto running

echo.
echo   Service is not running. Starting it in a minimized window...
echo.

rem Node runs in its own minimized console. Close that window to stop the service.
start "AccountHub Service" /min cmd /c "node server.js"

set /a tries=0
:wait
set /a tries+=1
ping -n 2 127.0.0.1 >nul
set "CODE="
for /f %%c in ('curl -s -o nul -w "%%{http_code}" --max-time 2 http://127.0.0.1:5178/') do set "CODE=%%c"
if "%CODE%"=="200" goto open
if %tries% lss 30 goto wait

echo.
echo   Start timeout. Check that Node.js is installed, or run "node server.js"
echo   in the project folder to see the error.
echo.
pause
exit /b 1

:open
start "" http://127.0.0.1:5178
exit /b 0

:running
echo.
echo   Service is already running on 5178 - opening it as-is.
echo   The launcher never restarts a live process, so server-side changes
echo   (server.js / lib/*) will NOT be picked up here. Use 重启.bat instead.
echo.
goto open
