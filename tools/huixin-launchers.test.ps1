$ErrorActionPreference = 'Stop'
# Parse scripts and load only the functions under test. No real launch, profile, or host.
foreach ($file in 'start-mh-app.ps1', 'start-huixin-app.ps1', 'launch-mh-desktop.ps1', 'launch-huixin-desktop.ps1',
                 'install-mh-desktop.ps1', 'install-huixin-desktop.ps1', 'desktop-shot.ps1') {
  $parseErrors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot $file), [ref]$null, [ref]$parseErrors)
  if ($parseErrors) { throw $parseErrors[0] }
  if ($file -like 'launch-*-desktop.ps1' -and $ast.Find({
    param($item)
    $item -is [Management.Automation.Language.CommandAst] -and $item.GetCommandName() -in 'Stop-Process','taskkill','taskkill.exe'
  }, $true)) { throw 'A desktop launcher must not kill a previous instance' }
  foreach ($predicate in $ast.FindAll({ param($item)
    $item -is [Management.Automation.Language.FunctionDefinitionAst] -and
      $item.Name -in 'Get-HuixinLauncherScope', 'Test-HuixinHealthIdentity', 'Resolve-HuixinShortcutName',
                     'Test-HuixinInstanceScope', 'Wait-HuixinPublishedHost', 'Get-HuixinPendingWindowArguments'
  }, $true)) {
    . ([ScriptBlock]::Create($predicate.Extent.Text))
  }
}
$tools = Join-Path $PSScriptRoot 'synthetic workspace\tools'
foreach ($name in 'mh-local-app.cjs', 'huixin-local-app.cjs') {
  if ((Get-HuixinLauncherScope ('"C:\node path\node.exe" "' + $tools + '\' + $name + '" --wait-pid=5') $tools) -ne 'absolute') { throw 'Absolute path rejected' }
  if ((Get-HuixinLauncherScope "node tools/$name" $tools) -ne 'relative') { throw 'Relative path rejected' }
  if ((Get-HuixinLauncherScope "node .\tools\$name" $tools) -ne 'relative') { throw 'Dot-relative path rejected' }
  foreach ($bad in "node tools/$name.old", "node other/tools/$name", "node x.js tools/$name", "node --eval tools/$name", ('node "tools/' + $name + '"evil')) {
    if (Get-HuixinLauncherScope $bad $tools) { throw 'Mistook an unrelated process for a valid launcher' }
  }
}
$health = @{ ok = $true; noModelCalls = $false }
$instance = @{ instanceId = 'fixture' }
if (Test-HuixinHealthIdentity $health $instance 'relative') { throw 'Relative entry accepted without instance identity' }
if (-not (Test-HuixinHealthIdentity $health $instance 'absolute')) { throw 'Legacy absolute entry rejected' }
$health.bootId = 'other'
if (Test-HuixinHealthIdentity $health $instance 'absolute') { throw 'Foreign instance accepted' }
$health.bootId = 'fixture'
if (-not (Test-HuixinHealthIdentity $health $instance 'relative')) { throw 'Exact instance rejected' }
$health.noModelCalls = $true
if (Test-HuixinHealthIdentity $health $instance 'relative') { throw 'Fixture server accepted' }
& {
  # Simulate unpublished, partial and stale files before the new instance publishes.
  $workspace = Join-Path $PSScriptRoot 'synthetic workspace'
  $stamp = ([DateTime]::new(2026, 10, 25, 0, 50, 33, [DateTimeKind]::Utc)).AddTicks(744964)
  $started = [pscustomobject]@{ Id = 42; StartTime = $stamp.ToLocalTime(); HasExited = $false; Poll = 0; Requests = 0 }
  $arguments = Get-HuixinPendingWindowArguments $started 77 $workspace
  if ($arguments.Count -ne 2 -or $arguments[0] -ne ('"' + (Join-Path $workspace 'desktop') + '"') -or
      $arguments[1] -cne '--pending-host=42,2026-10-25T00:50:33.0744964Z,77') { throw 'Invalid pending shell command' }
  $started | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {
    $this.Poll++
    return $this.Poll -gt 12
  }
  function Test-Path { param($LiteralPath, $PathType) return $started.Poll -gt 0 }
  function Get-Content {
    param($LiteralPath, [switch]$Raw, $Encoding)
    $record = @{ application = 'mh-local-app'; workspace = $workspace; port = 18224; pid = 42; instanceId = 'current' }
    switch ($started.Poll) {
      1 { return '{"pid":' }
      2 { $record.pid = 41 }
      3 { $record.application = 'other' }
      4 { $record.workspace = $workspace + '-other' }
      5 { $record.port = 18225 }
      6 { $record.instanceId = '' }
    }
    return ($record | ConvertTo-Json -Compress)
  }
  function Invoke-RestMethod {
    param($Uri, [switch]$UseBasicParsing, $MaximumRedirection, $TimeoutSec)
    $started.Requests++
    if ($Uri.AbsoluteUri -ne 'http://127.0.0.1:18224/api/health' -or $MaximumRedirection -ne 0) { throw 'Unexpected request' }
    $boot = if ($started.Poll -eq 7) { 'old' } else { 'current' }
    return @{ ok = $true; noModelCalls = $started.Poll -eq 8; bootId = $boot }
  }
  $result = Wait-HuixinPublishedHost $started $workspace 'synthetic.json' 'http://127.0.0.1:18224/'
  if ($result.bootId -ne 'current' -or $started.Poll -ne 9 -or $started.Requests -ne 3) { throw 'Probed too early or accepted an unrelated instance' }
  $started.HasExited = $true
  try { Wait-HuixinPublishedHost $started $workspace 'synthetic.json' 'http://127.0.0.1:18224/'; throw 'Exited child accepted' }
  catch { if ($_.Exception.Message -notlike 'Huixin startup failed*') { throw } }
  if ($started.Requests -ne 3) { throw 'Exited child probed' }
}
if ((Resolve-HuixinShortcutName '') -ne (([char]0x5F57) + ([char]0x5FC3) + '.lnk')) { throw 'Wrong default shortcut' }
if ((Resolve-HuixinShortcutName 'Huixin beta.lnk') -ne 'Huixin beta.lnk') { throw 'Valid shortcut rejected' }
foreach ($bad in '..\other.lnk', 'sub/path.lnk', 'C:\other.lnk', 'foo:bar.lnk', 'con.lnk', 'other.exe', 'foo.lnk ') {
  try { Resolve-HuixinShortcutName $bad; throw 'Invalid shortcut accepted' }
  catch { if ($_.Exception.Message -ne 'HUIXIN_INVALID_SHORTCUT_NAME') { throw } }
}
Write-Output 'HUIXIN_LAUNCHER_TESTS_PASS'
