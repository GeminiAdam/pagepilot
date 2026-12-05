# ============================================================
# PagePilot 发布包构建：生成同事可直接使用的目录 + zip
#   dist/pagepilot-<版本>/           ← 解压后即项目根，扩展用"加载已解压"指向 extension/
#   dist/pagepilot-<版本>.zip
#
# 刻意排除：
#   keygen/       签名私钥，绝不能外发
#   extension.crx 已签名产物，加载已解压用不到
#   installer/    内含注册表安装器（会触发"无法验证来源"），不在发布包提供
#   config/settings.json  含本机 token，改为发布模板
#   MEMORY.md / 构建脚本等内部文件
#
# 用法：powershell -ExecutionPolicy Bypass -File build-release.ps1
# ============================================================
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dist = Join-Path $root 'dist'

$mf = Get-Content (Join-Path $root 'extension\manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = $mf.version
$outName = "pagepilot-$ver"
$outDir = Join-Path $dist $outName

Write-Host "== PagePilot 发布包构建 v$ver ==" -ForegroundColor Cyan
if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
New-Item -ItemType Directory -Path $outDir -Force | Out-Null

# 1) 扩展（full 版，去掉自测脚本）
Copy-Item (Join-Path $root 'extension') -Destination (Join-Path $outDir 'extension') -Recurse -Force
Remove-Item (Join-Path $outDir 'extension\sw\selftest-rpc.js') -Force -ErrorAction SilentlyContinue
# 发布包只保留生效的 manifest.json；两版清单模板属开发产物
Remove-Item (Join-Path $outDir 'extension\manifest.core.json') -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $outDir 'extension\manifest.full.json') -Force -ErrorAction SilentlyContinue

# 2) 运行桥所需
foreach ($d in @('bridge', 'native-host', 'scripts', 'sdk', 'docs')) {
  $p = Join-Path $root $d
  if (Test-Path $p) { Copy-Item $p -Destination (Join-Path $outDir $d) -Recurse -Force }
}
# 自测脚本属开发工具，发布包不提供
foreach ($t in @('bridge\selftest.js', 'bridge\test-scheduler.js', 'bridge\test-sniff-lifecycle.js', 'bridge\test-sdk-contract.js', 'bridge\test-bridge-store.js', 'native-host\selftest-host.js')) {
  Remove-Item (Join-Path $outDir $t) -Force -ErrorAction SilentlyContinue
}

# 3) 配置模板（不带本机 token）
New-Item -ItemType Directory -Path (Join-Path $outDir 'config') -Force | Out-Null
Copy-Item (Join-Path $root 'config\settings.example.json') -Destination (Join-Path $outDir 'config\settings.example.json') -Force

# 4) 启动脚本
foreach ($f in @('start-bridge.bat', 'start-bridge.sh')) {
  $p = Join-Path $root $f
  if (Test-Path $p) { Copy-Item $p -Destination $outDir -Force }
}

# 5) 同事用的安装说明与辅助脚本
$readme = @"
PagePilot 安装说明（v$ver）
========================================

一、准备
  1) 浏览器：Chrome 或 Edge **120 及以上**（扩展清单声明 minimum_chrome_version=120）
  2) 安装 Node.js 18 或更高版本（https://nodejs.org 选 LTS）
     安装后在命令行执行 node -v 能看到版本号即可。
     说明：只用界面功能（阅读器 / 逆向工作台 / 复制）可以不装 Node；需要 AI 或脚本调用才装。

二、加载扩展（约 1 分钟）
  1) 双击运行  打开扩展管理页.bat
     （等价于手动打开 chrome://extensions 或 edge://extensions）
  2) 打开右上角"开发者模式"
  3) 点"加载已解压的扩展程序"，选择本目录下的 extension 文件夹
  4) 列表中出现 PagePilot 即完成

三、启动本地桥（默认通道）
  1) 双击运行  start-bridge.bat
     首次运行会自动生成 config\settings.json（含端口与 Token）
  2) 保持该窗口开启（关掉窗口 = 桥停止）
  3) 回到扩展弹窗，状态应显示"桥已连接"

四、验证
  在弹窗点"打开本地文件阅读器"能打开即可；
  或在任意网页选中文字，右键选择"复制所选（忽略站点限制）"验证复制能力。

五、常见问题
  * 扩展显示"已关闭"：到 chrome://extensions 点一次"启用"。
    请勿使用注册表方式安装，Chrome 会把非商店来源的扩展自动关闭。
  * 桥未连接：确认 start-bridge.bat 窗口仍在运行；端口被占用时它会自动顺延到 47892-47899。
  * 端口/间隔等参数：扩展弹窗 → 设置 → "调度与节奏"。
  * 需要抓包/热策略：本发布包已是完整版，无需额外操作。

六、安全提示
  * 本目录不含任何签名私钥，也不要把它放在公共共享盘。
  * 桥只监听 127.0.0.1，仅本机可访问；Token 用于防止其他本地程序误用。
  * 如需多人各自采集，请每人本机安装一份，不要共用同一台机器的桥。
"@
Set-Content -Path (Join-Path $outDir '安装说明.txt') -Value $readme -Encoding UTF8

$bat = @"
@echo off
rem 打开浏览器的扩展管理页，并打开本目录下的 extension 供"加载已解压"
setlocal
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
set "CHROME86=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if exist "%CHROME%" (
  start "" "%CHROME%" "chrome://extensions/"
) else if exist "%CHROME86%" (
  start "" "%CHROME86%" "chrome://extensions/"
) else if exist "%EDGE%" (
  start "" "%EDGE%" "edge://extensions/"
) else (
  echo 未找到 Chrome/Edge 安装路径，请手动打开 chrome://extensions
  pause
)
start "" explorer "%~dp0extension"
endlocal
"@
Set-Content -Path (Join-Path $outDir '打开扩展管理页.bat') -Value $bat -Encoding Default

# 6) 打包 zip
$zip = Join-Path $dist "$outName.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path $outDir -DestinationPath $zip -CompressionLevel Optimal

$size = [math]::Round((Get-Item $zip).Length / 1MB, 2)
Write-Host "  [OK] 目录: $outDir"
Write-Host "  [OK] 压缩包: $zip  ($size MB)" -ForegroundColor Green
Write-Host ''
Write-Host '分发方式：把 zip 发给同事 → 解压 → 按"安装说明.txt"操作（不需要管理员权限）。'
