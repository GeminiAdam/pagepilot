# ============================================================
# PagePilot 扩展卸载器：移除注册表外部扩展登记
# ------------------------------------------------------------
# 作用：删除 HKCU 下 Chrome / Edge 的 Extensions\<扩展ID> 键，
#       浏览器下次启动即不再自动安装该扩展。
#       已安装的扩展副本仍留在浏览器里，需要卸载请到 chrome://extensions 手动移除。
# 用法：
#   powershell -ExecutionPolicy Bypass -File installer\uninstall-extension.ps1
# ============================================================
param(
  [ValidateSet('chrome', 'edge', 'both')]
  [string]$Browser = 'both'
)

$ErrorActionPreference = 'Continue'
$EXT_ID = 'eocgcngjmophgbapmcicadngnlmehijf'

$keys = @()
if ($Browser -eq 'chrome' -or $Browser -eq 'both') { $keys += @{ Name = 'Chrome'; Key = "HKCU:\Software\Google\Chrome\Extensions\$EXT_ID" } }
if ($Browser -eq 'edge' -or $Browser -eq 'both') { $keys += @{ Name = 'Edge'; Key = "HKCU:\Software\Microsoft\Edge\Extensions\$EXT_ID" } }

Write-Host '== PagePilot 扩展卸载（移除注册表登记）==' -ForegroundColor Cyan
foreach ($k in $keys) {
  if (Test-Path $k.Key) {
    Remove-Item -Path $k.Key -Recurse -Force
    Write-Host ("  [OK] 已移除 {0}: {1}" -f $k.Name, $k.Key) -ForegroundColor Green
  } else {
    Write-Host ("  [--] 不存在 {0}: {1}" -f $k.Name, $k.Key) -ForegroundColor DarkGray
  }
}
Write-Host ''
Write-Host '提示：浏览器里已安装的扩展不会自动消失，如需彻底移除请到 chrome://extensions / edge://extensions 手动删除。' -ForegroundColor DarkYellow
