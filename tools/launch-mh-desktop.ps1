param([Parameter(Mandatory=$true)][string]$Executable)
$ErrorActionPreference = 'Stop'
# The desktop shortcut runs this script with -WindowStyle Hidden, so any failure
# must be shown to the user instead of exiting silently.
function Show-MhLaunchError([string]$message) {
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
    # Pure ASCII codepoints keep Chinese title readable in Windows PowerShell 5.1 even without a UTF-8 BOM.
    $dialogTitle = ([char]0x5F57) + ([char]0x5FC3) + ([char]0x542F) + ([char]0x52A8) + ([char]0x5931) + ([char]0x8D25)
    [System.Windows.Forms.MessageBox]::Show($message, $dialogTitle, 'OK', 'Error') | Out-Null
  } catch { }
  try {
    $log = Join-Path (Split-Path -Parent $PSScriptRoot) '.mh-local-app/desktop-launch.log'
    Add-Content -LiteralPath $log -Value ((Get-Date).ToString('o') + ' ' + $message) -Encoding UTF8
  } catch { }
}
function Repair-MhProcessEnvironment {
  # Windows PowerShell 5.1 Start-Process copies the environment into a
  # case-insensitive table and throws on case-variant duplicates (e.g. NO_PROXY
  # and no_proxy set by different tools), so nothing is launched at all.
  $table = [Environment]::GetEnvironmentVariables('Process')
  foreach ($group in @($table.Keys | ForEach-Object { [string]$_ } | Group-Object { $_.ToUpperInvariant() } | Where-Object Count -gt 1)) {
    $keep = $group.Group[0]; $value = [string]$table[$keep]
    for ($i = 0; $i -lt 4 -and $null -ne [Environment]::GetEnvironmentVariable($keep, 'Process'); $i++) { [Environment]::SetEnvironmentVariable($keep, $null, 'Process') }
    [Environment]::SetEnvironmentVariable($keep, $value, 'Process')
  }
  # Inherited from an Electron-based parent (editor, agent host): it makes Huixin.exe
  # run as plain Node, reject --connect as "bad option" and exit with no window.
  foreach ($name in 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'NODE_OPTIONS') { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
}
try {
  Repair-MhProcessEnvironment
  $workspaceRoot = Split-Path -Parent $PSScriptRoot
  $huixinReleaseRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Huixin/releases'))
  $legacyReleaseRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'MH/releases'))
  $appExecutable = [IO.Path]::GetFullPath($Executable)
  $fileName = [IO.Path]::GetFileName($appExecutable)
  $inHuixin = $appExecutable.StartsWith($huixinReleaseRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -and $fileName -eq 'Huixin.exe'
  $inLegacy = $appExecutable.StartsWith($legacyReleaseRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -and $fileName -eq 'MH.exe'
  if ((-not $inHuixin -and -not $inLegacy) -or -not (Test-Path -LiteralPath $appExecutable -PathType Leaf)) { throw 'MH_PACKAGED_EXECUTABLE_OUT_OF_SCOPE' }
  $ancestor = $appExecutable
  while ($ancestor) {
    if ((Test-Path -LiteralPath $ancestor) -and ((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'MH_PACKAGED_EXECUTABLE_REPARSE_POINT_REJECTED' }
    $parent = Split-Path -Parent $ancestor
    if ($parent -eq $ancestor) { break }
    $ancestor = $parent
  }
  # Reuse the reviewed original launcher and its PID/creation-time/port checks.
  # No user state or provider key is copied to the application package.
  & (Join-Path $PSScriptRoot 'start-huixin-app.ps1') -NoWindow
  if (-not $?) { throw 'MH_LOCAL_BACKEND_START_FAILED' }
  # If the workspace desktop shell is newer than the frozen packaged release (e.g. adds native browser bridge)
  # and the local Electron runtime is available, launch the live workspace desktop shell so updates take effect directly.
  $liveDesktopDir = Join-Path $workspaceRoot 'desktop'
  $liveMain = Join-Path $liveDesktopDir 'main.cjs'
  $liveBrowserHost = Join-Path $liveDesktopDir 'browser-host.cjs'
  $packagedBrowserHost = Join-Path (Split-Path -Parent $appExecutable) 'resources\app\desktop\browser-host.cjs'
  $liveElectron = @(
    (Join-Path $env:LOCALAPPDATA 'Huixin\electron-45.7.0\electron.exe'),
    (Join-Path $env:LOCALAPPDATA 'MH\electron-45.7.0\electron.exe'),
    (Join-Path $env:LOCALAPPDATA 'Huixin\electron-33.4.11\electron.exe'),
    (Join-Path $env:LOCALAPPDATA 'MH\electron-33.4.11\electron.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  $latestLiveDesktopMtime = (Get-ChildItem -LiteralPath $liveDesktopDir -Filter '*.cjs' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1).LastWriteTimeUtc
  $liveIsNewer = (Test-Path -LiteralPath $liveMain -PathType Leaf) -and (
    ((Test-Path -LiteralPath $liveBrowserHost -PathType Leaf) -and -not (Test-Path -LiteralPath $packagedBrowserHost -PathType Leaf)) -or
    ($latestLiveDesktopMtime -and ($latestLiveDesktopMtime -gt (Get-Item -LiteralPath $appExecutable).LastWriteTimeUtc))
  )
  if ($liveElectron -and $liveIsNewer) {
    Start-Process -FilePath $liveElectron -ArgumentList @(('"' + $liveDesktopDir + '"'), '--url=http://127.0.0.1:8809/') -WorkingDirectory $workspaceRoot -WindowStyle Normal | Out-Null
    exit 0
  }
  # Both launchers share Electron's single-instance lock and second-instance
  # handler. Age and a missing main window cannot prove the owner is stale.
  $arguments = @('--connect=http://127.0.0.1:8809/', ('--data-root="' + (Join-Path $workspaceRoot '.mh-local-app') + '"'))
  Start-Process -FilePath $appExecutable -ArgumentList $arguments -WorkingDirectory (Split-Path -Parent $appExecutable) -WindowStyle Normal | Out-Null
} catch {
  Show-MhLaunchError ([string]$_.Exception.Message -replace '^MH_', 'HUIXIN_')
  exit 1
}
