param([Parameter(Mandatory=$true)][string]$PackageDirectory, [switch]$ValidateOnly, [string]$ShortcutName = '')
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'install-mh-desktop.ps1') @PSBoundParameters |
  ForEach-Object { $_ -replace '^MH_(DESKTOP_INSTALLED|EXECUTABLE) ', 'HUIXIN_$1 ' }
