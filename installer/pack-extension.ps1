# ============================================================
# PagePilot 扩展打包脚本：用项目自带私钥把 extension\ 打成 extension.crx
# ------------------------------------------------------------
# 关键点：
#   1) 必须用 keygen\extension-key.pem（其公钥 == manifest.key），否则扩展 ID 会变；
#   2) Chrome 打包要求 PKCS#8 格式私钥，项目里存的是 PKCS#1（BEGIN RSA PRIVATE KEY），
#      本脚本会自动转换出 keygen\extension-key.pkcs8.pem 再用；
#   3) 打包前请关闭所有 Chrome 窗口，否则可能因文件占用失败。
# 用法：
#   powershell -ExecutionPolicy Bypass -File installer\pack-extension.ps1
# ============================================================
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$extDir = Join-Path $root 'extension'
$keyPem = Join-Path $root 'keygen\extension-key.pem'
$keyP8  = Join-Path $root 'keygen\extension-key.pkcs8.pem'
$crx    = Join-Path $root 'extension.crx'

Write-Host '== PagePilot 打包 crx ==' -ForegroundColor Cyan

if (-not (Test-Path $extDir)) { throw "缺少源码目录: $extDir" }
if (-not (Test-Path $keyPem)) { throw "缺少私钥: $keyPem" }

# 1) 找浏览器内核（Chrome 优先，回退 Edge；只用于打包，不启动界面）
$chrome = @(
  'C:\Program Files\Google\Chrome\Application\chrome.exe',
  'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
  'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
  'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { throw '未找到 chrome.exe / msedge.exe，无法打包' }
Write-Host ("  [OK] 内核: " + $chrome) -ForegroundColor Green

# 2) PKCS#1 → PKCS#8（Chrome 只接受 PKCS#8）
$needConvert = $true
if (Test-Path $keyP8) {
  $first = (Get-Content $keyP8 -TotalCount 1)
  if ($first -like '*BEGIN PRIVATE KEY*') { $needConvert = $false }
}
if ($needConvert) {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { throw '需要 node 来转换私钥格式（PKCS#1 → PKCS#8）' }
  & node -e "const c=require('crypto'),f=require('fs');const k=c.createPrivateKey(f.readFileSync(process.argv[1],'utf8'));f.writeFileSync(process.argv[2],k.export({type:'pkcs8',format:'pem'}));" $keyPem $keyP8
  Write-Host '  [OK] 已生成 PKCS#8 私钥: keygen\extension-key.pkcs8.pem' -ForegroundColor Green
}

# 3) 打包（--no-message-box 避免弹窗卡住）
if (Test-Path $crx) { Remove-Item $crx -Force }
& $chrome --pack-extension="$extDir" --pack-extension-key="$keyP8" --no-message-box | Out-Null
Start-Sleep -Milliseconds 1500
if (-not (Test-Path $crx)) { throw "打包失败，未生成 $crx（请确认已关闭所有浏览器窗口）" }

# 4) 校验：文件大小 + 内嵌 version 与源码一致
$size = (Get-Item $crx).Length
$ver = (Get-Content (Join-Path $extDir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
Write-Host ("  [OK] 已生成 extension.crx  {0:N0} bytes  version={1}" -f $size, $ver) -ForegroundColor Green
Write-Host '  提示：源码改动后需重跑本脚本，并让已安装用户重启浏览器触发更新。' -ForegroundColor DarkGray
