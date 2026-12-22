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
  $proxyRaw = if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } elseif ($env:HTTP_PROXY) { $env:HTTP_PROXY } else { $null }
  if (-not $proxyRaw) {
    $ie = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
    if ($ie -and $ie.ProxyEnable -eq 1 -and $ie.ProxyServer -and ($ie.ProxyServer -notmatch '=')) {
      $proxyRaw = 'http://' + $ie.ProxyServer.Trim()
    }
  }
  if ($proxyRaw) {
    try {
      $uri = [Uri]$proxyRaw
      if ($uri.Host -and $uri.Port -gt 0 -and ($env:JAVA_TOOL_OPTIONS -notmatch 'proxyHost')) {
        $proxyProps = "-Dhttp.proxyHost=$($uri.Host) -Dhttp.proxyPort=$($uri.Port) -Dhttps.proxyHost=$($uri.Host) -Dhttps.proxyPort=$($uri.Port)"
        $env:JAVA_TOOL_OPTIONS = if ($env:JAVA_TOOL_OPTIONS) { "$($env:JAVA_TOOL_OPTIONS) $proxyProps" } else { $proxyProps }
      }
    } catch {}
  }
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
