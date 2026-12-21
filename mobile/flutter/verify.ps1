# 彗心随行：静态检查 + 单元/组件测试 + 真实中继联调 + 截图。中文路径会让 Dart 分析服务器崩溃，所以先映射到空闲盘符。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File mobile/flutter/verify.ps1 [-Letter R] [-NoShots]
param([string]$Letter = 'R', [switch]$NoShots)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$project = Split-Path (Split-Path $here -Parent) -Parent
$drive = $Letter + ':'
$mapped = (subst) -match ('^' + $Letter + ':\\: => ')
if ($mapped -and -not ((subst) -match [regex]::Escape($here))) { throw "盘符 $drive 已被占用，请换一个 -Letter" }
if (-not $mapped) { subst $drive $here }
$failed = @()
try {
  Set-Location ($drive + '\mh_remote')
  Write-Output '== flutter analyze'
  flutter analyze; if ($LASTEXITCODE -ne 0) { $failed += 'analyze' }
  Write-Output '== unit + widget tests'
  flutter test test/protocol_test.dart test/clients_test.dart test/widgets_test.dart; if ($LASTEXITCODE -ne 0) { $failed += 'unit' }
  Write-Output '== live relay integration'
  $env:MH_REMOTE_DIR = Join-Path $project 'remote'
  flutter test test/integration/live_server_test.dart; if ($LASTEXITCODE -ne 0) { $failed += 'live' }
  if (-not $NoShots) {
    Write-Output '== screenshots'
    $env:MH_SHOTS_DIR = Join-Path $project 'previews\flutter'
    flutter test test/golden/screenshots_test.dart; if ($LASTEXITCODE -ne 0) { $failed += 'shots' }
  }
} finally {
  Set-Location $here
  if (-not $mapped) { subst $drive /d }
}
if ($failed.Count) { Write-Output ('FAILED: ' + ($failed -join ', ')); exit 1 } else { Write-Output 'ALL PASSED' }
