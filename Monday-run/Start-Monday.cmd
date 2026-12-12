@echo off
setlocal
cd /d "%~dp0"
claude auth status --text
if errorlevel 1 (
  claude auth login
  if errorlevel 1 goto failed
)
set "MONDAY_WORKSPACE=%~dp0workspace"
set "MONDAY_WORKSPACE_EDITS=1"
curl.exe -fsS --max-time 2 http://127.0.0.1:8787/health >nul 2>nul
if errorlevel 1 goto launch
curl.exe -fsS --max-time 2 http://127.0.0.1:5173/ | findstr /I "M.O.N.D.A.Y Monday" >nul
if errorlevel 1 goto launch
start "" "http://127.0.0.1:5173/"
exit /b 0
:launch
call npm.cmd start -- --open
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
