@echo off
setlocal
cd /d "%~dp0"
echo NEXUS Windows runner - pilot
echo 1. Check prerequisites only
echo 2. Install or update runner files
echo 3. Install private copy of Codex CLI using npm
echo 4. Sign in to Codex with ChatGPT
echo 5. Configure dispatcher and test connection
echo 6. Start in foreground
echo 7. Enable start at sign-in and start now
echo 8. Disable start at sign-in and stop polling
echo 9. Remove runner and saved settings
choice /c 123456789 /n /m "Select 1-9: "
set "action=%errorlevel%"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0Setup.ps1" -Action %action%
pause
