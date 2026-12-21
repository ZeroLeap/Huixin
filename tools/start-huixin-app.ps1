param([switch]$NoWindow)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'start-mh-app.ps1') @PSBoundParameters |
  ForEach-Object { $_ -replace '^MH_APP_READY ', 'HUIXIN_APP_READY ' }
