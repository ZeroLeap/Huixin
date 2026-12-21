param([Parameter(Mandatory=$true)][string]$PackageDirectory, [switch]$ValidateOnly, [string]$ShortcutName = '')
$ErrorActionPreference = 'Stop'
function Resolve-HuixinShortcutName([string]$Name) {
  if (-not $Name) { return '彗心.lnk' }
  if ($Name -match '[<>:"/\\|?*\x00-\x1f]' -or $Name -notmatch '^[^. ].*\.lnk\z' -or
      $Name -match '^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)') {
    throw 'HUIXIN_INVALID_SHORTCUT_NAME'
  }
  return $Name
}
$resolvedShortcutName = Resolve-HuixinShortcutName $ShortcutName
function Assert-MhNoReparseAncestors([string]$targetPath) {
  $ancestor = [IO.Path]::GetFullPath($targetPath)
  while ($ancestor) {
    if ((Test-Path -LiteralPath $ancestor) -and ((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'MH_PACKAGE_ANCESTOR_REPARSE_POINT_REJECTED' }
    $parent = Split-Path -Parent $ancestor
    if ($parent -eq $ancestor) { break }
    $ancestor = $parent
  }
}
$workspaceRoot = Split-Path -Parent $PSScriptRoot
$allowedSource = [IO.Path]::GetFullPath((Join-Path $workspaceRoot 'dist'))
$sourceRoot = (Resolve-Path -LiteralPath $PackageDirectory).Path.TrimEnd('\', '/')
if (-not $sourceRoot.StartsWith($allowedSource + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'MH_PACKAGE_SOURCE_OUT_OF_SCOPE' }
Assert-MhNoReparseAncestors $sourceRoot
$sourceItems = @(Get-Item -LiteralPath $sourceRoot) + @(Get-ChildItem -LiteralPath $sourceRoot -Recurse -Force)
if (@($sourceItems | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }).Count -ne 0) { throw 'MH_PACKAGE_REPARSE_POINT_REJECTED' }
$manifestPath = Join-Path $sourceRoot 'package-manifest.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$isHuixin = ($manifest.application -eq 'Huixin')
$isLegacyMh = ($manifest.application -eq 'MH')
if ((-not $isHuixin -and -not $isLegacyMh) -or ($isHuixin -and $manifest.version -notmatch '^Huixin-\d{8}(?:-[A-Za-z0-9]{1,12})?-win-x64$') -or ($isLegacyMh -and $manifest.version -notmatch '^MH-\d{8}(?:-[A-Za-z0-9]{1,12})?-win-x64$') -or @($manifest.files).Count -eq 0) { throw 'MH_PACKAGE_MANIFEST_INVALID' }
$exeName = if ($isHuixin) { 'Huixin.exe' } else { 'MH.exe' }
$relSub = if ($isHuixin) { 'Huixin/releases' } else { 'MH/releases' }
$releaseRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA $relSub))
$destinationRoot = [IO.Path]::GetFullPath((Join-Path $releaseRoot $manifest.version))
if (-not $destinationRoot.StartsWith($releaseRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'MH_INSTALL_DESTINATION_OUT_OF_SCOPE' }
Assert-MhNoReparseAncestors $destinationRoot
if (Test-Path -LiteralPath $destinationRoot) {
  if (@(Get-ChildItem -LiteralPath $destinationRoot -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }).Count) { throw 'MH_INSTALL_REPARSE_POINT_REJECTED' }
}
$expected = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$records = [Collections.Generic.List[object]]::new()
foreach ($item in $manifest.files) {
  $relative = [string]$item.path
  if (-not $relative -or $relative.Contains('\') -or $relative.Contains(':') -or $relative.StartsWith('/') -or @($relative.Split('/') | Where-Object { $_ -in @('', '.', '..') }).Count -gt 0 -or $item.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or -not $expected.Add($relative)) { throw 'MH_PACKAGE_ENTRY_INVALID' }
  $sourceFile = Join-Path $sourceRoot $relative
  if ((Get-FileHash -LiteralPath $sourceFile -Algorithm SHA256).Hash -ne $item.sha256) { throw ('MH_PACKAGE_SOURCE_HASH_MISMATCH:' + $relative) }
  $records.Add([pscustomobject]@{ path=$relative; sha256=([string]$item.sha256).ToUpperInvariant() })
}
foreach ($file in @($sourceItems | Where-Object { -not $_.PSIsContainer })) {
  $relative = $file.FullName.Substring($sourceRoot.Length + 1).Replace('\', '/')
  if ($relative -ne 'package-manifest.json' -and -not $expected.Contains($relative)) { throw 'MH_PACKAGE_UNDECLARED_FILE' }
}
if (-not $expected.Contains($exeName)) { throw 'MH_PACKAGE_EXECUTABLE_MISSING' }
if ($ValidateOnly) {
  [pscustomobject]@{ valid=$true; files=$records.Count; destination=$destinationRoot; writesPerformed=$false } | ConvertTo-Json
  return
}
$reuse = Test-Path -LiteralPath $destinationRoot
if ($reuse) {
  if ((Get-FileHash -LiteralPath (Join-Path $destinationRoot 'package-manifest.json')).Hash -ne (Get-FileHash -LiteralPath $manifestPath).Hash) { throw 'MH_RELEASE_ALREADY_EXISTS_WITH_DIFFERENT_CONTENT' }
} else {
  New-Item -ItemType Directory -Path $destinationRoot | Out-Null
}
foreach ($record in $records) {
  $destination = Join-Path $destinationRoot $record.path
  if (-not $reuse) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $sourceRoot $record.path) -Destination $destination
  }
  if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $record.sha256) { throw ('MH_INSTALLED_HASH_MISMATCH:' + $record.path) }
}
if (-not $reuse) { Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $destinationRoot 'package-manifest.json') }
$desktopPath = [Environment]::GetFolderPath('Desktop')
if (-not $desktopPath -or -not (Test-Path -LiteralPath $desktopPath -PathType Container)) { throw 'MH_DESKTOP_NOT_FOUND' }
$shortcutPath = Join-Path $desktopPath $resolvedShortcutName
if ((Test-Path -LiteralPath $shortcutPath) -and ((Get-Item -LiteralPath $shortcutPath -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'HUIXIN_SHORTCUT_REPARSE_POINT_REJECTED' }
$evidenceRoot = Join-Path $workspaceRoot '.artifacts/huixin-install'
New-Item -ItemType Directory -Path $evidenceRoot -Force | Out-Null
$stamp = [datetime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
if (Test-Path -LiteralPath $shortcutPath) { Copy-Item -LiteralPath $shortcutPath -Destination (Join-Path $evidenceRoot ('Huixin-before-' + $stamp + '.lnk')) }
$launcher = Join-Path $PSScriptRoot 'launch-huixin-desktop.ps1'
$installedExe = Join-Path $destinationRoot $exeName
$shellObject = New-Object -ComObject WScript.Shell
$shortcut = $shellObject.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$shortcut.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $launcher + '" -Executable "' + $installedExe + '"'
$shortcut.WorkingDirectory = $workspaceRoot
$shortcut.Description = '彗心 · 多智能体协作工作台（保留当前本机数据）'
$shortcut.IconLocation = $installedExe + ',0'
$shortcut.WindowStyle = 7
$shortcut.Save()
$saved = $shellObject.CreateShortcut($shortcutPath)
if ($saved.TargetPath -ne $shortcut.TargetPath -or $saved.Arguments -ne $shortcut.Arguments -or -not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) { throw 'MH_SHORTCUT_VERIFICATION_FAILED' }
[pscustomobject]@{ completedAtUtc=[datetime]::UtcNow.ToString('o'); installedDirectory=$destinationRoot; executable=$installedExe; desktopShortcut=$shortcutPath; verifiedFiles=$records.Count; manifestSha256=(Get-FileHash -LiteralPath $manifestPath).Hash; reusedInstall=$reuse; sourceDataCopied=$false; existingDataMode='Original launcher, 8809, existing .mh-local-app; no credential migration' } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $evidenceRoot ('install-' + $stamp + '.json')) -Encoding UTF8
Write-Output ('MH_DESKTOP_INSTALLED ' + $shortcutPath)
Write-Output ('MH_EXECUTABLE ' + $installedExe)
