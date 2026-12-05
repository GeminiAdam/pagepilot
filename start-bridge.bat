@echo off
:: token is a PUBLIC default local token (not a secret). It only distinguishes
:: calls that carry a token from stray ones; real isolation comes from binding
:: 127.0.0.1 only + Host header check. To isolate further, change token in
:: config/settings.json and paste the same value in the extension settings page.
rem ============================================================
rem PagePilot bridge launcher (Windows)
rem - cd to this script directory (the project root)
rem - every path inside config/settings.json stays RELATIVE to the project root
rem Keep this file ASCII-only and CRLF (cmd.exe requirement).
rem ============================================================
setlocal
cd /d "%~dp0"

if not exist "config\settings.json" (
  echo [PagePilot] config\settings.json not found, generating default config...
  if not exist "config" mkdir config
  node -e "const fs=require('fs'),crypto=require('crypto');const c={port:47891,token:'pp-bd13a47d861029cca9a9f3c2',rulesPath:'extension/configs/rules.json',scriptsDir:'scripts',hotPath:'config/hot-strategies.json',bridgeVersion:'1.0.0',resultOut:'config/last-result.json'};fs.writeFileSync('config/settings.json',JSON.stringify(c,null,2));console.log('config/settings.json created');"
)

node bridge\bridge.js --config config\settings.json
pause
