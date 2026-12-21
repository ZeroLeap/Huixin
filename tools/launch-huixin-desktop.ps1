param([Parameter(Mandatory=$true)][string]$Executable)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'launch-mh-desktop.ps1') @PSBoundParameters
if (-not $?) { exit 1 }
