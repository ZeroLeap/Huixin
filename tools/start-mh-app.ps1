param([switch]$NoWindow)
$ErrorActionPreference = 'Stop'
$workspaceRoot = Split-Path -Parent $PSScriptRoot
$applicationRoot = Join-Path $workspaceRoot '.mh-local-app'
$instanceFile = Join-Path $applicationRoot 'instance.json'
$entry = Join-Path $PSScriptRoot 'huixin-local-app.cjs'
$appUrl = 'http://127.0.0.1:8809/'
function Get-HuixinLauncherScope([string]$CommandLine, [string]$ToolsRoot) {
  # A flag or another workspace ending in the same file name does not identify this listener.
  $command = $CommandLine.Replace('/', '\')
  if ($command -notmatch '^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|([^\s"]+))(?=\s|$)') { return }
  $script = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
  foreach ($name in 'huixin-local-app.cjs', 'mh-local-app.cjs') {
    if ($script -eq (Join-Path $ToolsRoot $name)) { return 'absolute' }
    if ($script -in @("tools\$name", ".\tools\$name")) { return 'relative' }
  }
}
function Test-HuixinHealthIdentity($Health, $Instance, [string]$CommandScope) {
  if ($Health.ok -isnot [bool] -or -not $Health.ok -or $Health.noModelCalls -isnot [bool] -or $Health.noModelCalls) { return $false }
  if ($Health.bootId) { return [bool]($Instance.instanceId -and $Health.bootId -ceq $Instance.instanceId) }
  # A relative command alone cannot prove the running instance's working directory.
  return $CommandScope -ne 'relative'
}
function Get-MhSavedProcessTicks($value) {
  # PowerShell 7 ConvertFrom-Json may already materialize an ISO string as DateTime.
  # Passing that object through Parse(string) loses its Kind and subsecond digits.
  if ($value -is [DateTimeOffset]) { return $value.UtcDateTime.Ticks }
  if ($value -is [DateTime]) { return $value.ToUniversalTime().Ticks }
  return [DateTimeOffset]::Parse([string]$value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).UtcDateTime.Ticks
}
function Get-HuixinPortListener([int]$Port) {
  # Cold launch normally has no listener. Only pay for Windows owner lookup
  # when the port is occupied. State 2 is Listen in MSFT_NetTCPConnection.
  $endpoints = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
  if ($endpoints.Port -notcontains $Port) { return }
  Get-CimInstance -Namespace root/StandardCimv2 -Query "SELECT OwningProcess, LocalAddress FROM MSFT_NetTCPConnection WHERE LocalPort=$Port AND State=2" -ErrorAction Stop
}
function Test-HuixinInstanceScope($Record, [string]$WorkspaceRoot, [int]$Port) {
  return $Record.application -eq 'mh-local-app' -and $Record.port -eq $Port -and $Record.workspace -and
    ([IO.Path]::GetFullPath([string]$Record.workspace).TrimEnd('\', '/') -ieq [IO.Path]::GetFullPath($WorkspaceRoot).TrimEnd('\', '/'))
}
function Get-HuixinPendingWindowArguments($Started, [int]$LauncherId, [string]$WorkspaceRoot) {
  $stamp = $Started.StartTime.ToUniversalTime().ToString('o')
  return @(('"' + (Join-Path $WorkspaceRoot 'desktop') + '"'), ('--pending-host=' + $Started.Id + ',' + $stamp + ',' + $LauncherId))
}
function Wait-HuixinPublishedHost($Started, [string]$WorkspaceRoot, [string]$InstanceFile, [uri]$Address) {
  # mh-local-app publishes instance.json only after listening and activating
  # its writer. On Windows, probing a closed port can stall for a full second.
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $attempts = 0
  $lastFailure = $null
  while ($timer.ElapsedMilliseconds -lt 75000 -and $attempts -lt 60) {
    if ($Started.HasExited) { throw 'Huixin startup failed; see .mh-local-app/server.err.log' }
    $delay = 60
    if (Test-Path -LiteralPath $InstanceFile -PathType Leaf) {
      try {
        $saved = Get-Content -LiteralPath $InstanceFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($saved.pid -eq $Started.Id -and $saved.instanceId -and (Test-HuixinInstanceScope $saved $WorkspaceRoot $Address.Port)) {
          $attempts++
          $delay = 250
          $health = Invoke-RestMethod -Uri ([uri]::new($Address, 'api/health')) -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 1
          if ($health.bootId -and (Test-HuixinHealthIdentity $health $saved 'absolute')) { return $health }
        }
        $lastFailure = $null
      } catch { $lastFailure = $_ }
    }
    if ($Started.WaitForExit($delay)) { throw 'Huixin startup failed; see .mh-local-app/server.err.log' }
  }
  if ($lastFailure) { throw $lastFailure }
  throw 'Huixin startup has not been confirmed; no process was killed.'
}
New-Item -ItemType Directory -Path $applicationRoot -Force | Out-Null
$reuse = $false
$listener = @(Get-HuixinPortListener 8809)
if (Test-Path -LiteralPath $instanceFile) {
  $saved = Get-Content -LiteralPath $instanceFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if (Test-HuixinInstanceScope $saved $workspaceRoot 8809) {
    $existing = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
    $ownedListener = $listener | Where-Object { $_.OwningProcess -eq $saved.pid -and $_.LocalAddress -eq '127.0.0.1' }
    $timeMatches = $existing -and $saved.processCreatedAtUtc -and $existing.StartTime.ToUniversalTime().Ticks -eq (Get-MhSavedProcessTicks $saved.processCreatedAtUtc)
    # A directly started host has no creation time yet.
    $commandScope = $null
    if ($existing -and $ownedListener -and -not $saved.processCreatedAtUtc) {
      $osProcess = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$saved.pid) -Property CommandLine -ErrorAction SilentlyContinue
      if ($osProcess.CommandLine) { $commandScope = Get-HuixinLauncherScope $osProcess.CommandLine $PSScriptRoot }
    }
    if ($existing -and $existing.ProcessName -eq 'node' -and $ownedListener -and ($timeMatches -or $commandScope)) {
      try {
        $health = Invoke-RestMethod -Uri ($appUrl + 'api/health') -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 3
        $reuse = Test-HuixinHealthIdentity $health $saved $commandScope
      } catch { $reuse = $false }
      if ($reuse -and $commandScope) {
        $saved | Add-Member -NotePropertyName processCreatedAtUtc -NotePropertyValue $existing.StartTime.ToUniversalTime().ToString('o') -Force
        [IO.File]::WriteAllText($instanceFile, ($saved | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
      }
    }
  }
}
$pendingWindow = $false
if (-not $NoWindow) {
  # An inherited ELECTRON_RUN_AS_NODE turns electron.exe into plain Node (no window).
  [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $null, 'Process')
  $electronDir = Join-Path $env:LOCALAPPDATA 'Huixin\electron-45.7.0'
  $electronCandidates = @(
    (Join-Path $env:LOCALAPPDATA 'Huixin\electron-45.7.0\electron.exe'),
    (Join-Path $env:LOCALAPPDATA 'MH\electron-45.7.0\electron.exe'),
    (Join-Path $env:LOCALAPPDATA 'Huixin\electron-33.4.11\electron.exe'),
    (Join-Path $env:LOCALAPPDATA 'MH\electron-33.4.11\electron.exe')
  )
  $electron = ($electronCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1)
  if (-not $electron) { $electron = Join-Path $electronDir 'electron.exe' }
}
if (-not $reuse) {
  if ($listener) {
    $owner = @($listener)[0].OwningProcess
    $ownerProcess = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$owner) -Property Name, CommandLine -ErrorAction SilentlyContinue
    $ownerText = if ($ownerProcess) { $ownerProcess.Name + ' (PID ' + $owner + ')' } else { 'PID ' + $owner }
    throw ('8809 is occupied by ' + $ownerText + '; no process was stopped. If it is an old Huixin backend, close it in Task Manager and launch again.')
  }
  # Windows PowerShell 5.1 Start-Process builds a case-insensitive environment table
  # and throws on case-variant duplicates (NO_PROXY and no_proxy inherited from a
  # parent tool). Collapse them to one name, keeping the first value, before spawning.
  $envTable = [Environment]::GetEnvironmentVariables('Process')
  $groups = @($envTable.Keys | ForEach-Object { [string]$_ } | Group-Object { $_.ToUpperInvariant() } | Where-Object Count -gt 1)
  foreach ($group in $groups) {
    $keep = $group.Group[0]; $value = [string]$envTable[$keep]
    for ($i = 0; $i -lt 4 -and $null -ne [Environment]::GetEnvironmentVariable($keep, 'Process'); $i++) { [Environment]::SetEnvironmentVariable($keep, $null, 'Process') }
    [Environment]::SetEnvironmentVariable($keep, $value, 'Process')
  }
  $nodeCommand = (Get-Command node -CommandType Application | Select-Object -First 1).Source
  $started = Start-Process -FilePath $nodeCommand -ArgumentList @('"' + $entry + '"') -WorkingDirectory $workspaceRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $applicationRoot 'server.log') -RedirectStandardError (Join-Path $applicationRoot 'server.err.log') -PassThru
  if (-not $NoWindow -and -not $started.HasExited -and (Test-Path -LiteralPath $electron -PathType Leaf)) {
    # No URL is handed to this shell. The creation stamp is published only
    # after this launcher has checked the new instance and the health response.
    try {
      $pending = Get-HuixinPendingWindowArguments $started $PID $workspaceRoot
      Start-Process -FilePath $electron -ArgumentList $pending -WorkingDirectory $workspaceRoot -WindowStyle Normal | Out-Null
      $pendingWindow = $true
    } catch { Write-Warning ('Could not open the startup window. Retrying after host validation. ' + $_.Exception.Message) }
  }
  $health = Wait-HuixinPublishedHost $started $workspaceRoot $instanceFile $appUrl
  # Record OS creation time, so a reused PID cannot be mistaken for this instance.
  $saved = Get-Content -LiteralPath $instanceFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($started.HasExited -or $saved.pid -ne $started.Id -or $saved.instanceId -cne $health.bootId -or
      -not (Test-HuixinInstanceScope $saved $workspaceRoot 8809)) { throw 'HUIXIN_INSTANCE_IDENTITY_MISMATCH' }
  $saved | Add-Member -NotePropertyName processCreatedAtUtc -NotePropertyValue $started.StartTime.ToUniversalTime().ToString('o') -Force
  [IO.File]::WriteAllText($instanceFile, ($saved | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
}
if (-not $NoWindow -and -not $pendingWindow) {
  # Desktop shell (frameless window, Codex-style title bar). Electron cannot start from a non-ASCII
  # folder, so its runtime lives under LOCALAPPDATA; it is unpacked from the local Electron cache, no download.
  if (-not (Test-Path -LiteralPath $electron -PathType Leaf)) {
    $zip = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'electron\Cache') -Recurse -Filter 'electron-v45.7.0-win32-x64.zip' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $zip) {
      $zip = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'electron\Cache') -Recurse -Filter 'electron-v33.4.11-win32-x64.zip' -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($zip) {
        $electronDir = Join-Path $env:LOCALAPPDATA 'Huixin\electron-33.4.11'
        $electron = Join-Path $electronDir 'electron.exe'
      }
    }
    if ($zip) { Expand-Archive -LiteralPath $zip.FullName -DestinationPath $electronDir -Force }
  }
  $chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
  if (Test-Path -LiteralPath $electron -PathType Leaf) {
    Start-Process -FilePath $electron -ArgumentList @(('"' + (Join-Path $workspaceRoot 'desktop') + '"'), ('--url=' + $appUrl)) | Out-Null
  } elseif (Test-Path -LiteralPath $chrome) {
    # The user explicitly requested the app window. Keep its profile persistent.
    $browserArgs = @(
      ('--app=' + $appUrl)
      ('--user-data-dir="' + (Join-Path $applicationRoot 'browser-profile') + '"')
      '--no-first-run'
      '--no-default-browser-check'
    )
    Start-Process -FilePath $chrome -ArgumentList $browserArgs -WindowStyle Normal | Out-Null
  } else { Start-Process $appUrl | Out-Null }
}
Write-Output ('MH_APP_READY ' + $appUrl)
