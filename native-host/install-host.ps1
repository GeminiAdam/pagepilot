# ============================================================
# PagePilot 原生消息宿主安装脚本（B 通道：Native Messaging）
# ------------------------------------------------------------
# 作用：向 Chrome / Edge 注册 com.pagepilot.host，使扩展能够
#       chrome.runtime.connectNative() 自动拉起宿主进程，
#       宿主再在 127.0.0.1:47880 开 WebSocket 供 agent 调用。
# 特点：一次性注册，无常驻进程、无端口占用冲突、无需开机自启。
# 用法（普通权限即可，写入 HKCU 不需要管理员）：
#   powershell -ExecutionPolicy Bypass -File install-host.ps1
# ============================================================
$ErrorActionPreference = 'Stop'

$hostDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$batPath   = Join-Path $hostDir 'host.bat'
$jsPath    = Join-Path $hostDir 'pagepilot-host.js'
$mfPath    = Join-Path $hostDir 'com.pagepilot.host.json'
$extId     = 'eocgcngjmophgbapmcicadngnlmehijf'

Write-Host '== PagePilot 原生宿主安装 ==' -ForegroundColor Cyan

# 1. 前置检查
if (-not (Test-Path $jsPath))  { throw "缺少宿主脚本: $jsPath" }
if (-not (Test-Path $batPath)) { throw "缺少启动器: $batPath" }

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw '未找到 node，请先安装 Node.js 18+ 并确保在 PATH 中' }
Write-Host ("  [OK] node: " + $node.Source) -ForegroundColor Green

# 2. 生成清单（path 必须是绝对路径）
$manifest = [ordered]@{
  name            = 'com.pagepilot.host'
  description     = 'PagePilot 原生消息宿主：为浏览器扩展提供本地 WebSocket 入口，供 agent / 脚本调用'
  path            = $batPath
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$extId/")
}
$json = $manifest | ConvertTo-Json -Depth 5
# 用 UTF8 无 BOM 写入：Chrome 对 BOM 敏感，会解析失败
[System.IO.File]::WriteAllText($mfPath, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host ("  [OK] 清单: " + $mfPath) -ForegroundColor Green

# 3. 校验清单可解析且 path 存在
$check = Get-Content $mfPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not (Test-Path $check.path)) { throw "清单 path 指向的文件不存在: $($check.path)" }

# 4. 注册表（Chrome + Edge 各写一份，普通用户权限）
$keys = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.pagepilot.host',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.pagepilot.host'
)
foreach ($k in $keys) {
  New-Item -Path $k -Force | Out-Null
  Set-ItemProperty -Path $k -Name '(Default)' -Value $mfPath
  Write-Host ("  [OK] 注册: " + $k) -ForegroundColor Green
}

# 5. 冒烟测试：起宿主 1.5 秒，验证端口与 /health
Write-Host '  [..] 冒烟测试宿主...' -ForegroundColor DarkGray
$proc = Start-Process -FilePath $batPath -PassThru -WindowStyle Hidden
Start-Sleep -Milliseconds 1500
$portFile = Join-Path $env:LOCALAPPDATA 'PagePilot\host-port.json'
if (Test-Path $portFile) {
  $p = (Get-Content $portFile -Raw | ConvertFrom-Json).port
  try {
    $h = Invoke-RestMethod -Uri ("http://127.0.0.1:$p/health") -TimeoutSec 3
    Write-Host ("  [OK] 宿主存活 ws://127.0.0.1:{0}  pid={1}" -f $p, $h.pid) -ForegroundColor Green
  } catch {
    Write-Host '  [WARN] 宿主已启动但 /health 不可达（可能被安全软件拦截）' -ForegroundColor Yellow
  }
} else {
  Write-Host '  [WARN] 未生成端口文件，宿主可能启动失败（查看 %LOCALAPPDATA%\PagePilot\host.log）' -ForegroundColor Yellow
}
if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }

Write-Host ''
Write-Host '安装完成。后续步骤：' -ForegroundColor Cyan
Write-Host '  1) 重载扩展（chrome://extensions → 刷新 PagePilot）'
Write-Host '  2) 打开扩展选项页，把传输方式切到 native（或调用 pagepilot_transport {mode:"native"}）'
Write-Host '  3) 脚本/agent 连 ws://127.0.0.1:47880 即可调用，示例见 sdk/'
