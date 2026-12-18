param([Parameter(Mandatory=$true)][hashtable]$Inputs,[Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}$')][string]$BinaryHash,[Parameter(Mandatory=$true)][string]$RunId)
$ErrorActionPreference='Stop'
$root=$env:QG_LOCAL_WORK;$src="$root\src";$node="$root\tools\node.exe"
if (!$root -or $RunId -cne $env:QG_SANDBOX_RUN_ID -or $RunId -cnotmatch '^[a-f0-9-]{36}$' -or
    $root -notlike "*\artifacts\sandbox\$RunId\work" -or [IO.File]::ReadAllText("$root/.fixture-run") -cne $RunId -or
    $PSScriptRoot -ine "$src\scripts\lib" -or $env:TEMP -ine "$root\tmp") {throw 'NOT_LOCAL_INSTANCE'}
& "$PSScriptRoot/local-preflight.ps1" -Result ([ordered]@{})
. "$PSScriptRoot/install.ps1"
. "$PSScriptRoot/normal-launch.ps1"
$profiles=@('ApplicationData','LocalApplicationData') | ForEach-Object {Join-Path ([Environment]::GetFolderPath($_)) 'app.qgitgraph.desktop'}
$state=Join-Path $profiles[0] 'state.json'
# Only profiles absent at preflight and created by the witnessed normal launch are eligible.
function Assert-OwnedProfile {
  foreach ($dir in $profiles) {
    $info=Get-Item -LiteralPath $dir -Force
    Require ($info.PSIsContainer -and $info.CreationTimeUtc -ge $start -and !($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) 'unexpected-profile'
  }
  Require (!(Test-Path -LiteralPath (Join-Path $profiles[0] 'native-trust.json'))) 'unexpected-trust'
}
$start=[DateTime]::UtcNow
$report=[ordered]@{schemaVersion=1;kind='installer';source='automated-test';runId=$RunId;status='blocked';startedAt=[DateTime]::UtcNow.ToString('o');binary=@{sha256=$BinaryHash};results=@();reason='preflight';cleanup='not-started'}
$report.normalLaunch=@()
$ledger=[pscustomobject]@{schemaVersion=1;runId=$RunId;roots=@();known=@()};$ledgerFile="$root/installer-ledger.json"
function Require([bool]$ok,[string]$why) {if(!$ok){$report.reason=$why;throw $why}}
function HashFile([string]$file) {
  $item=Get-Item -LiteralPath $file
  Require (!$item.PSIsContainer -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) 'invalid-file'
  return (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
}
function NoExisting([string]$path,[switch]$After) {
  $known=@($path,"$env:LOCALAPPDATA\QGitGraph","$env:LOCALAPPDATA\Programs\QGitGraph","$env:ProgramFiles\QGitGraph","${env:ProgramFiles(x86)}\QGitGraph")
  Require (@($known|Where-Object {Test-Path -LiteralPath $_}).Count -eq 0) 'existing-install'
  foreach ($hive in @('HKCU:','HKLM:')) {
    foreach ($publisher in @('QGitGraph contributors','QGitGraph','qgitgraph.desktop')) {
      $key="$hive\Software\$publisher\QGitGraph"
      if (Test-Path -LiteralPath $key) {
        $prior=(Get-Item -LiteralPath $key).GetValue('')
        Require (!$prior -or ($After -and $prior -ieq $path -and !(Test-Path -LiteralPath $prior)) -or ($prior -ieq "$root\install-fresh" -and $path -ieq "$root\install-upgrade" -and !(Test-Path -LiteralPath $prior))) 'existing-install-location'
      }
    }
  }
  Require (@(Get-QGProductRegistrations 'QGitGraph').Count -eq 0 -and @(Get-QGProductShortcuts 'QGitGraph').Count -eq 0) 'existing-registration-or-shortcut'
  Require (@(Get-CimInstance Win32_Process -Filter "Name='qgitgraph.exe'").Count -eq 0) 'running-application'
}
function InspectInstall([string]$path,[string]$expected,[string]$version) {
  $app="$path\qgitgraph.exe";$uninstall="$path\uninstall.exe"
  Require (!((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint)) 'redirected-target'
  Require ((HashFile $app) -eq $expected) 'installed-hash'
  $registration=@(Get-QGProductRegistrations 'QGitGraph')
  Require ($registration.Count -eq 1 -and $registration[0].key.StartsWith('HKEY_CURRENT_USER\') -and
    (Test-QGSamePath $registration[0].installLocation $path) -and (Test-QGSamePath $registration[0].uninstallString $uninstall) -and
    $registration[0].displayVersion -eq $version) 'registration-mismatch'
  $links=@(Get-QGProductShortcuts 'QGitGraph')
  Require ($links.Count -gt 0 -and @($links|Where-Object {!(Test-QGSamePath $_.target $app)}).Count -eq 0) 'shortcut-target'
  $entries=@(Get-ChildItem -LiteralPath $path -Force)
  Require (@($entries|Where-Object {$_.Name -notin @('qgitgraph.exe','uninstall.exe','LICENSE','THIRD_PARTY_NOTICES.md','notices') -or $_.Attributes -band [IO.FileAttributes]::ReparsePoint}).Count -eq 0) 'unexpected-payload'
  return [pscustomobject]@{runId=$RunId;productName='QGitGraph';destination=$path;absentBefore=$true;installCompleted=$true;uninstaller=$uninstall;uninstallerSha256=(HashFile $uninstall);shortcuts=$links.Count}
}
function Smoke([string]$phase) {
  $ErrorActionPreference='Continue'
  & $node "$PSScriptRoot/guest-install-ui.mjs" $phase $BinaryHash 1> "$root/smoke-$phase.log" 2> "$root/smoke-$phase.err"
  $smokeExit=$LASTEXITCODE
  $ErrorActionPreference='Stop'
  Require ($smokeExit -eq 0) 'installed-ui-or-license'
}
try {
  Require ($Inputs.ContainsKey('nsis.tar')) 'missing-pinned-nsis'
  $oldName='QGitGraph_0.2.2_x64-setup.exe'
  Require ($Inputs.ContainsKey($oldName)) 'missing-pinned-0.2.2'
  $old="$root\previous-setup.exe"
  [IO.File]::Copy($Inputs[$oldName],$old,$false)
  $oldDigest='b53d44b5e7ec18558b9fda58ae66fcc030159ad787c16f86a896f656c5ef4ff5'
  Require ((HashFile $old) -eq $oldDigest) 'old-installer-hash'
  $cache=Join-Path $root 'bundle-cache/tauri'
  Require (!(Test-Path $cache)) 'existing-tauri-cache'
  $null=New-Item -ItemType Directory -Path $cache
  & "$env:SystemRoot/System32/tar.exe" -xf $Inputs['nsis.tar'] -C $cache
  Require ($LASTEXITCODE -eq 0 -and (Test-Path "$cache/NSIS/Bin/makensis.exe") -and (Test-Path "$cache/NSIS/Plugins/x86-unicode/additional/nsis_tauri_utils.dll")) 'invalid-nsis-kit'
  $config=[IO.File]::ReadAllText("$src/src-tauri/tauri.conf.json")|ConvertFrom-Json
  Require ($config.productName -eq 'QGitGraph' -and $config.identifier -eq 'app.qgitgraph.desktop' -and $config.bundle.windows.nsis.installMode -eq 'currentUser' -and $config.bundle.windows.webviewInstallMode.type -eq 'downloadBootstrapper') 'unsupported-installer'
  $env:CARGO_TARGET_DIR="$root\target-binary"
  Require ((HashFile "$env:CARGO_TARGET_DIR/release/qgitgraph.exe") -eq $BinaryHash -and !(Test-Path "$env:CARGO_TARGET_DIR/release/bundle")) 'stale-bundle'
  # Bundle the exact measured release; no rebuild, alternate installer, or shared runtime setup.
  $report.reason='offline-bundle-unavailable'
  $ErrorActionPreference='Continue'
  $previousLocal=$env:LOCALAPPDATA
  try {
    $env:LOCALAPPDATA=Split-Path $cache -Parent
    & $node "$src/node_modules/@tauri-apps/cli/tauri.js" bundle --bundles nsis --no-binary-patching 1> "$root/nsis.log" 2> "$root/nsis.err"
    $bundleExit=$LASTEXITCODE
  } finally {$env:LOCALAPPDATA=$previousLocal}

  $ErrorActionPreference='Stop'
  Require ($bundleExit -eq 0) 'offline-bundle-unavailable'
  $installer="$env:CARGO_TARGET_DIR\release\bundle\nsis\QGitGraph_$($config.version)_x64-setup.exe"
  Require (Test-Path -LiteralPath $installer -PathType Leaf) 'missing-installer'
  $report.installer=@{sha256=(HashFile $installer);bytes=(Get-Item $installer).Length}
  # Match NSIS's x64 lookup order. The fixed driver runtime alone is not an Evergreen registration.
  $report.reason='no-registered-evergreen'
  $report.evergreenCheck='registration-missing'
  $client='Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  foreach ($runtime in @("HKLM:\SOFTWARE\WOW6432Node\$client","HKCU:\SOFTWARE\$client")) {
    if (!(Test-Path -LiteralPath $runtime)) {continue}
    $pv=(Get-Item -LiteralPath $runtime).GetValue('pv')
    if (!$pv) {continue}
    $report.evergreenCheck='invalid-version'
    Require ($pv -is [string] -and $pv -cmatch '^[1-9][0-9]*\.[0-9]+\.[0-9]+\.[0-9]+$') 'no-registered-evergreen'
    $bases=if ($runtime.StartsWith('HKLM:')) {@(${env:ProgramFiles(x86)},$env:ProgramFiles)} else {$env:LOCALAPPDATA}
    $report.reason='no-signed-evergreen';$report.evergreenCheck='runtime-missing'
    foreach ($base in $bases) {
      if (!$base) {continue}
      $browser="$base\Microsoft\EdgeWebView\Application\$pv\msedgewebview2.exe"
      if (!(Test-Path -LiteralPath $browser -PathType Leaf)) {continue}
      $report.evergreenCheck=MicrosoftSignature $browser
      Require ($report.evergreenCheck -eq 'Valid') 'no-signed-evergreen'
      if ((Get-Item -LiteralPath $browser).VersionInfo.ProductVersion -ne $pv) {$report.evergreenCheck='version-mismatch'}
      break
    }
    # Never mask an invalid machine registration with a lower-priority user installation.
    break
  }
  Require ($report.evergreenCheck -eq 'Valid') $report.reason
  foreach ($phase in @('fresh','upgrade')) {
    $path="$root\install-$phase";$upgrade=$phase -eq 'upgrade'
    $report.status='blocked';$report.reason='preflight'
    NoExisting $path
    foreach ($dir in $profiles) {Require (!(Test-Path -LiteralPath $dir)) 'existing-profile'}
    $item=[ordered]@{label=$phase;status='failed'}
    $arguments="/S /D=$path"
    if ($upgrade) {
      Require ((HashFile $old) -eq $oldDigest) 'old-installer-hash'
      $report.status='failed';$report.reason='install-previous'
      Require ((Invoke-QGProgram $old $arguments $ledger $ledgerFile) -eq 0) 'install-previous'
      $oldHash='c6df936601ae2464cfbae0383cf4762f65f6c4b02d553c7e036c4ea7fd496259'
      $previous=InspectInstall $path $oldHash '0.2.2'
      Smoke 'seed'
      $report.previousLaunch=Invoke-QGNormalLaunch $path $oldHash 'previous'
      Assert-OwnedProfile
      $item.from='0.2.2';$item.configBefore=HashFile $state
      Require ((HashFile $previous.uninstaller) -eq $previous.uninstallerSha256) 'changed-old-uninstaller'
      $null=InspectInstall $path $oldHash '0.2.2'
      $arguments="/S /UPDATE /D=$path"
    }
    $report.status='failed';$report.reason='install-candidate'
    Require ((HashFile $installer) -eq $report.installer.sha256) 'installer-changed'
    if ($upgrade) {Require ((Invoke-QGProgram $installer $arguments $ledger $ledgerFile) -eq 0) 'install-candidate'}
    else {$report.wizard=Invoke-QGWizard $installer $report.installer.sha256 $path}
    $witness=InspectInstall $path $BinaryHash $config.version
    $item.installed=$BinaryHash;$item.shortcuts=$witness.shortcuts;$item.registration=$true
    if ($upgrade) {
      $item.configAfter=HashFile $state
      Require ($item.configAfter -eq $item.configBefore) 'changed-preferences'
    }
    $report.normalLaunch+=@(Invoke-QGNormalLaunch $path $BinaryHash $phase)
    Assert-OwnedProfile
    Smoke $phase;$item.ui=$true
    $beforeReinstall=HashFile $state
    if($upgrade){$item.preferences=$true}
    $report.reason='uninstall'
    $null=InspectInstall $path $BinaryHash $config.version
    $null=Remove-QGOwnedInstall $witness $ledger $ledgerFile
    NoExisting $path -After
    Assert-OwnedProfile
    Require ((HashFile $state) -eq $beforeReinstall) 'changed-preferences'
    if (!$upgrade) {
      Require ((HashFile $installer) -eq $report.installer.sha256) 'installer-changed'
      Require ((Invoke-QGProgram $installer $arguments $ledger $ledgerFile) -eq 0) 'install-candidate'
      $reinstalled=InspectInstall $path $BinaryHash $config.version
      Require ((HashFile $state) -eq $beforeReinstall) 'changed-preferences'
      $report.normalLaunch+=@(Invoke-QGNormalLaunch $path $BinaryHash 'reinstall')
      Assert-OwnedProfile
      $null=InspectInstall $path $BinaryHash $config.version
      $null=Remove-QGOwnedInstall $reinstalled $ledger $ledgerFile
      NoExisting $path -After
      $report.reinstall=@{preserved=$true;uninstalled=$true}
    }
    # Only retain synthetic profiles created in this run, on their original volume.
    Assert-OwnedProfile
    for ($i=0;$i -lt $profiles.Count;$i++) {
      $dest=$profiles[$i]+".test-$RunId-$phase"
      Require (!(Test-Path -LiteralPath $dest)) 'existing-profile'
      [IO.Directory]::Move($profiles[$i],$dest)
    }
    $item.uninstalled=$true;$item.status='passed';$report.results+=@($item)
  }
  $report.status='passed';$report.reason=$null
} catch {
  if ($report.status -ne 'blocked') {$report.status='failed'}
  $report.line=$_.InvocationInfo.ScriptLineNumber
} finally {
  try {
    $cleanup=Stop-QGOwned $ledger
    Require (!@($cleanup.remaining).Count -and !@($cleanup.errors).Count) 'cleanup'
    $report.cleanup='passed'
  } catch {$report.cleanup='failed';$report.status='failed'}
  $report.finishedAt=[DateTime]::UtcNow.ToString('o')
  [IO.File]::WriteAllText("$root/reports/installation-report.json",($report|ConvertTo-Json -Depth 6))
}
