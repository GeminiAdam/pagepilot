# ============================================================
# PagePilot 扩展安装器（注册表外部扩展 · 注册表外部扩展机制）
# ------------------------------------------------------------
# 原理：Chrome / Edge 启动时会扫描
#         HKCU\Software\<厂商>\<浏览器>\Extensions\<扩展ID>
#       若键下存在 path（本地 .crx 绝对路径）与 version，
#       即静默安装该 crx，并把扩展标记为 location=EXTERNAL_REGISTRY。
#       无需命令行参数（--load-extension 已在 Chrome 137 移除），也无需商店。
#
# 注意：
#   * 只写 HKCU，不需要管理员权限；
#   * 若浏览器里已有 **同 ID 的"加载已解压"条目**，请先移除，否则会冲突；
#   * 新版 Chrome 会把非商店外部扩展标记为 DISABLE_NOT_VERIFIED（"无法验证来源"），
#     并**自动关闭**该扩展；安全检查会持续提示。每次启动/更新都可能被再次关闭。
#   * 若已改用"加载已解压"，请用 -SkipRegister 打包校验，并执行 uninstall-extension.ps1
#     清掉注册表条目，否则提示会一直出现。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File installer\install-extension.ps1
#   powershell -ExecutionPolicy Bypass -File installer\install-extension.ps1 -Browser chrome
# ============================================================
param(
  [ValidateSet('chrome', 'edge', 'both')]
  [string]$Browser = 'both',
  # 只校验 crx（版本/大小），不写注册表。
  # 用"加载已解压"时务必带这个开关：否则注册表里会多出一个非商店来源的条目，
  # Chrome 会把它标记为"无法验证来源"并自动关闭，安全检查持续提示。
  [switch]$SkipRegister
)

$ErrorActionPreference = 'Stop'

if ($SkipRegister) {
  Write-Host '== PagePilot 扩展打包校验（-SkipRegister：不写注册表）=='
  $crx = Join-Path (Split-Path -Parent $PSScriptRoot) 'extension.crx'
  if (-not (Test-Path $crx)) { throw "未找到 $crx，请先运行 build-dist.ps1 打包" }
  $size = (Get-Item $crx).Length
  Write-Host ("  [OK] crx: {0}  ({1:N0} bytes)" -f $crx, $size)
  Write-Host '  已跳过注册表写入；请在 chrome://extensions 用"加载已解压"指向 extension 目录。'
  exit 0
}
$EXT_ID = 'eocgcngjmophgbapmcicadngnlmehijf'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$crx = Join-Path $root 'extension.crx'
$manifest = Join-Path $root 'extension\manifest.json'

Write-Host '== PagePilot 扩展安装（注册表外部扩展）==' -ForegroundColor Cyan

# 1. 前置检查
if (-not (Test-Path $crx)) {
  throw "未找到 extension.crx，请先运行 installer\pack-extension.ps1"
}
if (-not (Test-Path $manifest)) { throw "未找到 extension\manifest.json" }
$version = (Get-Content $manifest -Raw -Encoding UTF8 | ConvertFrom-Json).version
Write-Host ("  [OK] crx: {0}  ({1:N0} bytes)" -f $crx, (Get-Item $crx).Length) -ForegroundColor Green
Write-Host ("  [OK] version: {0}" -f $version) -ForegroundColor Green

# 2. 写入注册表（version 必须与 crx 内清单完全一致，否则 Chrome 拒绝安装）
$targets = @()
if ($Browser -eq 'chrome' -or $Browser -eq 'both') {
  $targets += @{ Name = 'Chrome'; Key = "HKCU:\Software\Google\Chrome\Extensions\$EXT_ID" }
}
if ($Browser -eq 'edge' -or $Browser -eq 'both') {
  $targets += @{ Name = 'Edge'; Key = "HKCU:\Software\Microsoft\Edge\Extensions\$EXT_ID" }
}

foreach ($t in $targets) {
  New-Item -Path $t.Key -Force | Out-Null
  New-ItemProperty -Path $t.Key -Name 'path' -Value $crx -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $t.Key -Name 'version' -Value $version -PropertyType String -Force | Out-Null
  $chk = Get-ItemProperty $t.Key
  Write-Host ("  [OK] {0}: path={1} version={2}" -f $t.Name, $chk.path, $chk.version) -ForegroundColor Green
}

# 3. 提示后续动作
Write-Host ''
Write-Host '安装已登记。接下来：' -ForegroundColor Cyan
Write-Host '  1) 彻底退出浏览器（任务栏右下角也要退出，或任务管理器结束所有 chrome.exe / msedge.exe）'
Write-Host '  2) 重新打开浏览器 → 扩展会自动安装（无需任何点击）'
Write-Host '  3) 打开 chrome://extensions 确认 PagePilot 存在；若显示"已停用"，点一次"启用"'
Write-Host ''
Write-Host '如需卸载：powershell -ExecutionPolicy Bypass -File installer\uninstall-extension.ps1' -ForegroundColor DarkGray
