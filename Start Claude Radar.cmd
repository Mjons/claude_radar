@echo off
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" goto :notready
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
exit /b 0

:notready
echo Claude Radar is not set up yet. Double-click Install.cmd first.
pause
exit /b 1
