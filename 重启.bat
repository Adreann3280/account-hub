@echo off
rem ============================================================
rem  Restart AccountHub: stop whatever is listening on 5178, then start fresh.
rem  Needed because launch.bat only starts a service when the port is dead --
rem  it will NOT reload changed server code. After editing anything under
rem  lib/ or server.js, run this file instead of launch.bat.
rem ============================================================
chcp 65001 >nul
cd /d %~dp0
title AccountHub Restart

set "PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":5178" ^| findstr "LISTENING"') do set "PID=%%p"

if not defined PID (
  echo   Nothing is listening on 5178. Starting instead...
  call launch.bat
  exit /b %errorlevel%
)

echo   Stopping old service ^(PID %PID%^)...
taskkill /PID %PID% /T /F >nul 2>&1

set /a tries=0
:wait
netstat -ano | findstr ":5178" | findstr "LISTENING" >nul
if errorlevel 1 goto stopped
ping -n 2 127.0.0.1 >nul
set /a tries+=1
if %tries% lss 12 goto wait
echo   Port 5178 is still busy after 24s. Close the "AccountHub Service" window by hand.
pause
exit /b 1

:stopped
echo   Stopped. Starting the new build...
call launch.bat
exit /b %errorlevel%
