# ============================================================
# PagePilot 一键安装（幂等，可重复执行）
#
# 做四件事：
#   1) 检查 Node 版本
#   2) 生成 config\settings.json（若不存在）
#   3) 把 skills\pagepilot 复制到 %USERPROFILE%\.workbuddy\skills
#   4) 启动桥做一次连通自检，然后关掉
#
# 扩展必须人工加载（Chrome 137+ 已移除 --load-extension）：
#   chrome://extensions -> 开发者模式 -> 加载已解压的扩展程序 -> 选 extension 目录
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1 -SkipSkill      # 不装 skill
#   powershell -ExecutionPolicy Bypass -File install.ps1 -WithNativeHost # 同时注册原生宿主
#   powershell -ExecutionPolicy Bypass -File install.ps1 -NoCheck        # 跳过连通自检
# ============================================================
param(
  [switch]$SkipSkill,
  [switch]$WithNativeHost,
  [switch]$NoCheck
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $root
$fail = 0

function Step($n, $t) { Write-Host "`n[$n] $t" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    OK   $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    WARN $m" -ForegroundColor Yellow }
function Bad($m)  { Write-Host "    FAIL $m" -ForegroundColor Red; $script:fail++ }

try {
  # ---------- 1. Node ----------
  Step '1/4' 'check Node.js'
  $node = (Get-Command node -ErrorAction SilentlyContinue)
  if (-not $node) {
    Bad 'Node.js not found. Install Node 18+ from https://nodejs.org and re-run.'
  } else {
    $v = (& node -v).TrimStart('v')
    $major = [int]($v.Split('.')[0])
    if ($major -lt 18) { Bad "Node $v is too old (need 18+)" } else { Ok "node $v" }
  }

  # ---------- 2. config ----------
  Step '2/4' 'prepare config\settings.json'
  $cfg = Join-Path $root 'config\settings.json'
  if (Test-Path $cfg) {
    Ok 'already exists, kept as-is'
  } else {
    $example = Join-Path $root 'config\settings.example.json'
    if (Test-Path $example) {
      Copy-Item $example $cfg
      Ok 'created from settings.example.json'
    } else {
      # 与 start-bridge.bat 保持同一份默认值
      $cfgObj = @{}
      $cfgObj['port'] = 47891
      $cfgObj['token'] = 'pp-bd13a47d861029cca9a9f3c2'
      $cfgObj['rulesPath'] = 'extension/configs/rules.json'
      $cfgObj['scriptsDir'] = 'scripts'
      $cfgObj['hotPath'] = 'config/hot-strategies.json'
      $cfgObj['bridgeVersion'] = '1.0.0'
      $cfgObj['resultOut'] = 'config/last-result.json'
      $json = $cfgObj | ConvertTo-Json
      New-Item -ItemType Directory -Force -Path (Join-Path $root 'config') | Out-Null
      Set-Content -Path $cfg -Value $json -Encoding utf8
      Ok 'created with defaults'
    }
  }

  # ---------- 3. skill ----------
  Step '3/4' 'install skill (pagepilot)'
  if ($SkipSkill) {
    Warn 'skipped (-SkipSkill)'
  } else {
    $src = Join-Path $root 'skills\pagepilot'
    $dstRoot = Join-Path $env:USERPROFILE '.workbuddy\skills'
    if (-not (Test-Path $src)) {
      Warn "skills\pagepilot not found, skipped"
    } elseif (-not (Test-Path $dstRoot)) {
      Warn "$dstRoot not found (WorkBuddy not installed?), skipped"
    } else {
      $dst = Join-Path $dstRoot 'pagepilot'
      if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
      Copy-Item $src $dst -Recurse
      Ok "installed to $dst"
    }
  }

  # ---------- 4. native host (optional) ----------
  Step '4/4' 'native messaging host'
  if ($WithNativeHost) {
    $hostPs1 = Join-Path $root 'native-host\install-host.ps1'
    if (Test-Path $hostPs1) {
      & powershell -NoProfile -ExecutionPolicy Bypass -File $hostPs1 | Out-Null
      if ($LASTEXITCODE -eq 0) { Ok 'registered' } else { Warn "install-host.ps1 exited $LASTEXITCODE" }
    } else {
      Warn 'native-host\install-host.ps1 not found'
    }
  } else {
    Warn 'skipped (add -WithNativeHost to enable the WS/native transport)'
  }

  # ---------- self check ----------
  if (-not $NoCheck -and $node) {
    Write-Host "`n[check] start bridge and probe /api/health" -ForegroundColor Cyan
    $port = (Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json).port  # PS5.1 默认按 ANSI 读，必须显式 UTF8
    $proc = Start-Process -FilePath 'node' -ArgumentList @('bridge\bridge.js','--config','config\settings.json','--no-mcp') -PassThru -WindowStyle Hidden
    $okHealth = $false
    try {
      for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 400
        try {
          $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -UseBasicParsing -TimeoutSec 2
          if ($r.StatusCode -eq 200) { $okHealth = $true; break }
        } catch { }
      }
      if ($okHealth) { Ok "bridge healthy on 127.0.0.1:$port" } else { Bad "bridge did not answer on port $port" }
    } finally {
      if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    }
  }

  # ---------- next steps ----------
  Write-Host "`nNext steps" -ForegroundColor Cyan
  Write-Host '  1) Load the extension (manual, once):'
  Write-Host '       chrome://extensions -> enable Developer mode -> Load unpacked -> select the "extension" folder'
  Write-Host "  2) Start the bridge:  .\start-bridge.bat"
  Write-Host '  3) Open the extension popup; it should say "bridge connected"'

  if ($fail -gt 0) {
    Write-Host "`n$fail step(s) failed." -ForegroundColor Red
    exit 1
  }
  Write-Host "`nDone." -ForegroundColor Green
} finally {
  Pop-Location
}
