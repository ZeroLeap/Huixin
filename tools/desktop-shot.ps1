# Huixin desktop shell screenshot for visual checks: opens the frameless window off-screen, captures, quits.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools\desktop-shot.ps1 -Url 'http://127.0.0.1:8793/#/home' -Out previews\v05\x.png [-Eval 'js'] [-Wait 3500]
param([string]$Url = 'http://127.0.0.1:8793/', [string]$Out = 'previews\v05\desktop-shot.png', [string]$Eval = '', [int]$Wait = 3500)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$electron = @(
  (Join-Path $env:LOCALAPPDATA 'Huixin\electron-45.7.0\electron.exe'),
  (Join-Path $env:LOCALAPPDATA 'MH\electron-45.7.0\electron.exe'),
  (Join-Path $env:LOCALAPPDATA 'Huixin\electron-33.4.11\electron.exe'),
  (Join-Path $env:LOCALAPPDATA 'MH\electron-33.4.11\electron.exe')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $electron) { throw 'Electron runtime missing; run tools\start-huixin-app.ps1 once to unpack it.' }
$outPath = if ([IO.Path]::IsPathRooted($Out)) { $Out } else { Join-Path $root $Out }
$a = @((Join-Path $root 'desktop'), ('--url=' + $Url), ('--shot=' + $outPath), ('--wait=' + $Wait))
if ($Eval) { $a += ('--eval=' + $Eval) }
& $electron @a 2>&1 | Where-Object { $_ -match '^(eval|console)' -and $_ -notmatch 'Security Warning' }
Write-Output ('SHOT ' + $outPath)
