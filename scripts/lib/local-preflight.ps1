param([Parameter(Mandatory=$true)]$Result)
$ErrorActionPreference='Stop'
# Read-only: never move a real profile to simulate a clean account.
$Result.installReason='preflight'
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
$Result.elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$Result.existingProfile=$false
foreach ($kind in @('ApplicationData','LocalApplicationData')) {
  $dir=[Environment]::GetFolderPath($kind)
  if (!$dir -or !(Test-Path -LiteralPath $dir -PathType Container)) {throw 'missing profile root'}
  if (Test-Path -LiteralPath (Join-Path $dir 'app.qgitgraph.desktop')) {$Result.existingProfile=$true}
}
if ($Result.existingProfile) {$Result.installReason='existing-profile';throw 'existing profile'}
if ($Result.elevated) {$Result.installReason='elevated-token';throw 'elevated token'}
if (![Environment]::UserInteractive -or (Get-Process -Id $PID).SessionId -eq 0) {throw 'interactive session required'}
. (Join-Path $PSScriptRoot 'install.ps1')
if (@(Get-QGProductRegistrations 'QGitGraph').Count -or @(Get-QGProductShortcuts 'QGitGraph').Count) {
  $Result.installReason='existing-registration-or-shortcut';throw 'existing product'
}
foreach ($path in @("$env:LOCALAPPDATA/QGitGraph","$env:LOCALAPPDATA/Programs/QGitGraph","$env:ProgramFiles/QGitGraph","${env:ProgramFiles(x86)}/QGitGraph")) {
  if (Test-Path -LiteralPath $path) {$Result.installReason='existing-install';throw 'existing product'}
}
if (@(Get-Process -Name qgitgraph -ErrorAction SilentlyContinue).Count) {$Result.installReason='running-application';throw 'running product'}
