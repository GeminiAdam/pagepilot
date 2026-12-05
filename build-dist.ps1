# ============================================================
# PagePilot 构建脚本：从唯一源码 extension 生成两个分发目录
#   dist/pagepilot-core  —— 轻量版（执行环境，供同事/AI/脚本）
#   dist/pagepilot-full  —— 完整版（+抓包/热策略/逆向工作台）
# 用法：powershell -ExecutionPolicy Bypass -File build-dist.ps1
# ============================================================
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src  = Join-Path $root 'extension'
$dist = Join-Path $root 'dist'

# 两版差异文件表：core 不打包 full 专属页
$fullOnlyFiles = @('reverse.html', 'reverse.js')

# 公共文件（background/popup/options/icons/rules 等；清单按版本单独处理）
# options 两版都要：传输方式（bridge/ws/native）与桥地址都在这个页面配置
$common = @(
  'background.js',
  'popup.html',
  'popup.js',
  'options.html',
  'options.js',
  'reader.html',
  'reader.js'
)

Write-Host '== PagePilot 构建 ==' -ForegroundColor Cyan

foreach ($edition in @('core', 'full')) {
  $outDir = Join-Path $dist "pagepilot-$edition"
  if (Test-Path $outDir) { Remove-Item $outDir -Recurse -Force }
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null

  # 复制公共文件
  foreach ($f in $common) {
    $p = Join-Path $src $f
    if (Test-Path $p) { Copy-Item $p -Destination $outDir -Force }
  }
  # 复制目录：icons / configs / vendor（渲染库本地打包，两版共用）
  # sw/（RPC 内核 + 三条传输通道）与 scripts/（运行时下发脚本，纯插件模式下需内置）两版都要
  foreach ($d in @('icons', 'configs', 'vendor', 'sw', 'scripts')) {
    $dp = Join-Path $src $d
    if (Test-Path $dp) { Copy-Item $dp -Destination $outDir -Recurse -Force }
  }
  # full 版附加页
  if ($edition -eq 'full') {
    foreach ($f in $fullOnlyFiles) {
      $p = Join-Path $src $f
      if (Test-Path $p) { Copy-Item $p -Destination $outDir -Force }
    }
  }

  # 分发目录不携带自测脚本（源码里保留，供开发运行）
  $testFiles = @('sw\selftest-rpc.js')
  foreach ($t in $testFiles) {
    $tp = Join-Path $outDir $t
    if (Test-Path $tp) { Remove-Item $tp -Force }
  }

  # manifest：直接从源码取对应版本的清单 → manifest.json
  $mfSrc = Join-Path $src ("manifest.$edition.json")
  if (Test-Path $mfSrc) {
    Copy-Item $mfSrc -Destination (Join-Path $outDir 'manifest.json') -Force
  }

  # JSON 校验
  $check = Get-Content (Join-Path $outDir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  Write-Host ("  [OK] pagepilot-{0}  v{1}  name={2}" -f $edition, $check.version, $check.name) -ForegroundColor Green
}

# 顺手把扩展源码根也可作为 full 目录（含 .full/.core 清单预览），提示用户主用 dist
Write-Host ''
Write-Host '完成。分发目录：' -ForegroundColor Cyan
Write-Host "  $dist\pagepilot-core"
Write-Host "  $dist\pagepilot-full"
Write-Host '同事加载 pagepilot-core；开发自用加载 pagepilot-full。'
