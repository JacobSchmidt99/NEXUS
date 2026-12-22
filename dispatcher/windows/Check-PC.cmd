@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "NODE_OPTIONS="
set "NODE_PATH="
where.exe node.exe >nul 2>nul || (echo Node.js 24 or later required. & pause & exit /b 1)
node.exe "%~dp0setup.mjs" --check
pause
