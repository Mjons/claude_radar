@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Claude Radar - setup
echo.
echo  Claude Radar setup
echo  ==================
echo.
where node >nul 2>nul
if errorlevel 1 goto :nonode

echo  [1/4] Installing Electron - one-time download, about 120 MB...
call npm install --no-fund --no-audit --loglevel=error
if errorlevel 1 goto :fail
node node_modules\electron\install.js
if errorlevel 1 goto :fail
if not exist "node_modules\electron\dist\electron.exe" goto :fail

echo.
echo  [2/4] Adding status hooks to Claude Code settings.
echo        File: %USERPROFILE%\.claude\settings.json - a backup copy is saved next to it first.
echo        They log session events, and the permission hook can pass on your Approve / Deny click.
echo        It never decides anything by itself.
node install.js
if errorlevel 1 echo        Hooks were NOT installed. The widget still runs, with approximate alerts.

echo.
set "ANS="
set "AUTOSTART=on"
set /p "ANS= [3/4] Start Claude Radar automatically when Windows starts? [Y/n] "
if /i "%ANS%"=="n" set "AUTOSTART=off"
if /i "%ANS%"=="no" set "AUTOSTART=off"

echo.
echo  [4/4] Starting Claude Radar...
rem If an older copy is already running, close it first so the new version is the one that loads.
start "" /wait "%~dp0node_modules\electron\dist\electron.exe" "%~dp0." --quit
timeout /t 2 /nobreak >nul
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0." --autostart=%AUTOSTART%
echo.
echo  Done. Look at the top-right corner of your screen.
echo  To start it by hand later, double-click "Start Claude Radar.cmd".
echo.
timeout /t 8 >nul
exit /b 0

:nonode
echo  Node.js was not found on this PC.
echo  Install the LTS version from https://nodejs.org and run Install.cmd again.
echo.
pause
exit /b 1

:fail
echo.
echo  Setup failed. The error is shown above. Fix it and run Install.cmd again.
echo.
pause
exit /b 1
