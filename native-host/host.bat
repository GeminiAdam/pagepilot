@echo off
rem ============================================================
rem PagePilot Native Messaging Host launcher
rem Chrome starts this script; stdin/stdout become the native pipe.
rem Keep this file ASCII-only and CRLF (non-ASCII paths may fail).
rem ============================================================
setlocal
set "HOST_DIR=%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [pagepilot] node not found, install Node.js 18+ and add it to PATH 1>&2
  exit /b 1
)

node "%HOST_DIR%pagepilot-host.js" %*
endlocal
