$ErrorActionPreference = 'Stop'
$taskAst = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'start-mh-app.ps1'), [ref]$null, [ref]$null)
$taskFunction = $taskAst.Find({ param($item) $item -is [Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -eq 'Get-MhSavedProcessTicks' }, $true)
if (-not $taskFunction) { throw 'Missing production timestamp parser' }
. ([ScriptBlock]::Create($taskFunction.Extent.Text))
$taskExpected = ([DateTime]::new(2026, 10, 25, 0, 50, 33, [DateTimeKind]::Utc)).AddTicks(744964)
$taskValues = @('2026-10-25T00:50:33.0744964Z', $taskExpected, $taskExpected.ToLocalTime(), ([DateTimeOffset]::new($taskExpected)).ToOffset([TimeSpan]::FromHours(8)))
foreach ($taskValue in $taskValues) {
  if ((Get-MhSavedProcessTicks $taskValue) -ne $taskExpected.Ticks) { throw 'Creation timestamp identity changed' }
}
$taskJson = '{"created":"2026-10-25T00:50:33.0744964Z"}' | ConvertFrom-Json
if ((Get-MhSavedProcessTicks $taskJson.created) -ne $taskExpected.Ticks) { throw 'JSON timestamp identity changed' }
$taskRejected = $false
try { Get-MhSavedProcessTicks 'invalid-created-at' | Out-Null } catch { $taskRejected = $true }
if (-not $taskRejected) { throw 'Invalid timestamp accepted' }
Write-Output 'MH_INSTANCE_TIME_PASS 6'
