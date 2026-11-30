@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Claude Radar - uninstall
echo.
echo  Removing the Claude Radar hooks from Claude Code settings...
node install.js --uninstall
echo.
echo  Turning off start-with-Windows and closing the widget...
if exist "node_modules\electron\dist\electron.exe" start "" /wait "%~dp0node_modules\electron\dist\electron.exe" "%~dp0." --autostart=off --quit
echo.
echo  Done. You can now delete this folder, and %USERPROFILE%\.claude-radar if you want the logs gone too.
echo  Nothing else on this PC was changed.
echo.
pause
