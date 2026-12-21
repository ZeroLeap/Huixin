# 构建彗心随行 APK。中文路径会让 Flutter/Kotlin 工具出错，所以先把本目录映射到一个空闲盘符再构建。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File mobile/flutter/build-apk.ps1 [-Letter R] [-Release]
param([string]$Letter = 'R', [switch]$Release)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$drive = $Letter + ':'
$mapped = (subst) -match ('^' + $Letter + ':\\: => ')
if ($mapped -and -not ((subst) -match [regex]::Escape($here))) { throw "盘符 $drive 已被占用，请换一个 -Letter" }
if (-not $mapped) { subst $drive $here }
try {
  $env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
  Set-Location ($drive + '\mh_remote')
  flutter pub get
  if ($LASTEXITCODE -ne 0) { throw 'flutter pub get 失败' }
  if ($Release) { flutter build apk --release } else { flutter build apk --debug }
  if ($LASTEXITCODE -ne 0) { throw 'flutter build apk 失败' }
  $apk = Join-Path $here ('mh_remote\build\app\outputs\flutter-apk\' + ($(if ($Release) { 'app-release.apk' } else { 'app-debug.apk' })))
  $h = (Get-FileHash -Algorithm SHA256 $apk).Hash
  $size = (Get-Item $apk).Length
  Write-Output ("APK  " + $apk)
  Write-Output ("SIZE " + $size)
  Write-Output ("SHA256 " + $h)
} finally {
  Set-Location $here
  if (-not $mapped) { subst $drive /d }
}
