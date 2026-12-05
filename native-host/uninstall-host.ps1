# ============================================================
# PagePilot 原生宿主卸载脚本
# 移除 Chrome / Edge 的注册表项，并清理端口缓存与宿主进程
# 用法：powershell -ExecutionPolicy Bypass -File uninstall-host.ps1
# ============================================================
$ErrorActionPreference = 'Continue'

$keys = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.pagepilot.host',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.pagepilot.host'
)
foreach ($k in $keys) {
  if (Test-Path $k) {
    Remove-Item -Path $k -Recurse -Force
    Write-Host ("  [OK] 已移除 " + $k) -ForegroundColor Green
  } else {
    Write-Host ("  [--] 不存在 " + $k) -ForegroundColor DarkGray
  }
}

# 结束可能残留的宿主进程（只匹配本项目的宿主脚本）
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*pagepilot-host.js*' } |
  ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force; Write-Host ("  [OK] 已结束宿主 pid=" + $_.ProcessId) -ForegroundColor Green } catch {}
  }

$portFile = Join-Path $env:LOCALAPPDATA 'PagePilot\host-port.json'
if (Test-Path $portFile) { Remove-Item $portFile -Force; Write-Host '  [OK] 已清理端口缓存' -ForegroundColor Green }

Write-Host '卸载完成。扩展侧请把传输方式切回 bridge。' -ForegroundColor Cyan
