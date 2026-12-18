param(
  [Parameter(Mandatory=$true)][string]$RunId,
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}$')][string]$ManifestHash,
  [Parameter(Mandatory=$true)][ValidateSet('final','scripts','desktop','ux','performance','installation','integration',IgnoreCase=$false)][string]$Scope
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$inp=$env:QG_LOCAL_INPUT; $work=$env:QG_LOCAL_WORK
$base=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$runRoot=Join-Path $base $RunId
$out=Join-Path $runRoot 'output';$tools=Join-Path $work 'tools';$reports=Join-Path $work 'reports'
if ($RunId -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or $RunId -cne $env:QG_SANDBOX_RUN_ID -or
    $base -notlike '*\artifacts\sandbox' -or $work -ine "$runRoot\work" -or $inp -ine $PSScriptRoot -or
    (Test-Path -LiteralPath $work) -or !(Test-Path -LiteralPath $out -PathType Container)) {throw 'NOT_LOCAL_INSTANCE'}
$lock=[Threading.Mutex]::new($false,'Global\QGitGraph.LocalValidation')
if (!$lock.WaitOne(0)) {throw 'local validation already running'}
$kits=$env:QG_LOCAL_KITS|ConvertFrom-Json
$gitdir=Join-Path $work 'git'

$mode=if($Scope -eq 'final'){'release'}else{'diagnostic'}
$compare=$Scope -in @('final','performance')
$s = [ordered]@{ id=$RunId; inputs=$ManifestHash; mode=$mode;scope=$Scope; source='automated-test'; status='running'; stage='boot'; start=[DateTime]::UtcNow.ToString('o'); results=@() }
function Record([string]$step) { $s.stage=$step }
function Check([bool]$ok,[string]$code) { if(!$ok){throw $code} }
function Marker([string]$path) {
  if (!(Test-Path -LiteralPath $path -PathType Leaf)) {return 'absent'}
  foreach ($line in Get-Content -LiteralPath $path -Tail 80) {
    if ($line -cmatch '^QG_DIAG=((timeout|assertion|selector|interaction|stale|driver|other):(test-vue-desktop|desktop|ux-flow|ux-evidence|sandbox|benchmark-release|benchmark-stats|run|release|unknown):[0-9]{1,4}:[0-9]{1,4})$') {return $Matches[1]}
  }
  return 'absent'
}
function Run([string]$name,[string]$exe,[string[]]$arguments) {
  Record $name
  $timer=[Diagnostics.Stopwatch]::StartNew()
  $ErrorActionPreference='Continue'
  & $exe @arguments 1> "$work/$name.log" 2> "$work/$name.err"
  $code=$LASTEXITCODE
  $ErrorActionPreference='Stop'
  $s.results+=@{name=$name;exit=$code;seconds=$timer.Elapsed.TotalSeconds}
  if ($code -ne 0) {
    if ($name -eq 'desktop') {
      $s.desktopCheck=Marker "$work/desktop.log"
      $s.completedScreens=@(Get-ChildItem -LiteralPath "$work/src/artifacts/graph/ux" -Filter 'ux-*.png' -File -ErrorAction SilentlyContinue).Count
    }
    if ($name -eq 'performance') {$s.performanceCheck=Marker "$work/performance.log"}
    if ($code -eq 2 -and $name -in @('desktop','performance')) { $s.status='blocked' }
    throw ('failed: '+$name)
  }
}
function Unpack([string]$name,[string]$dest) {
  Record ('unpack-'+$name)
  if (!(Test-Path $dest)) { $null=New-Item -ItemType Directory -Path $dest }
  $archive = $paths[($name+'.tar')]
  # The optional VC background helper is not part of either build or the application.
  $exclude=@()
  if ($name -eq 'vc') {$exclude=@('--exclude=bin/Hostx64/x64/vctip.exe')}
  & "$env:SystemRoot/System32/tar.exe" -xf $archive @exclude -C $dest
  Check ($LASTEXITCODE -eq 0) ('unpack-'+$name)
  if ($name -eq 'vc') {Check (!(Test-Path "$dest/bin/Hostx64/x64/vctip.exe")) 'unexpected-compiler-helper'}
}
function MicrosoftSignature([string]$p) {
  try {
    $sig=Get-AuthenticodeSignature -LiteralPath $p -ErrorAction Stop
    if ($sig.Status -ne 'Valid') {return $sig.Status.ToString()}
    if ($sig.SignerCertificate.Subject -notmatch '(^|,\s*)O=Microsoft Corporation(,|$)') {return 'publisher-mismatch'}
    return 'Valid'
  } catch {return 'signature-error'}
}
function CheckRelease {
  Check ((Get-FileHash $app).Hash -ieq $s.binary) 'changed release'
  if ($compare) {Check ((Get-FileHash $before).Hash -ieq $s.before) 'changed baseline'}
}
function WaitGuestProcesses {
  # WebView2 may still be closing. Wait only; never terminate by name.
  $drain=[Diagnostics.Stopwatch]::StartNew()
  do {
    $running=@(Get-CimInstance Win32_Process | Where-Object {
      $_.ExecutablePath -and ($_.ExecutablePath.StartsWith(($work+'\'),[StringComparison]::OrdinalIgnoreCase) -or $_.ExecutablePath.StartsWith(($gitdir+'\'),[StringComparison]::OrdinalIgnoreCase))
    })
    if ($running.Count) {Start-Sleep -Milliseconds 500}
  } while ($running.Count -and $drain.Elapsed.TotalSeconds -lt 25)
  return $running
}
try {
  Record 'isolation'
  $env:CARGO_NET_OFFLINE='true';$env:npm_config_offline='true';$env:GIT_ALLOW_PROTOCOL='file'
  Check ($env:CARGO_NET_OFFLINE -eq 'true' -and $env:GIT_ALLOW_PROTOCOL -eq 'file') 'offline dependencies'
  Check ((Get-FileHash "$inp/inputs.json").Hash -ieq $ManifestHash) 'input manifest'
  $paths=@{};$hashes=@{}
  foreach ($item in ([IO.File]::ReadAllText("$inp/inputs.json")|ConvertFrom-Json)) {
    Check ($item.name -match '^[a-zA-Z0-9_.-]+$' -and $item.folder -match '^QG(Input|Kit[0-9]+)$') 'invalid input'
    $folder=if ($item.folder -ceq 'QGInput') {$inp} else {$kits.($item.folder)}
    $p=Join-Path $folder $item.name
    Check ((Get-FileHash -LiteralPath $p).Hash -ieq $item.sha256) ('hash: '+$item.name)
    Check (!$paths.ContainsKey($item.name)) 'duplicate input'
    $paths[$item.name]=$p;$hashes[$item.name]=$item.sha256
  }
  Check (@(Get-ChildItem -LiteralPath $out -Force).Count -eq 0) 'nonempty output'
  $null=New-Item -ItemType Directory -Path $work,"$work/tmp",$tools,$reports
  $env:TMP=Join-Path $work 'tmp';$env:TEMP=$env:TMP;$env:TMPDIR=$env:TMP
  $env:QG_SANDBOX_RUN_ID=$RunId
  [IO.File]::WriteAllText("$work/.fixture-run",$RunId)
  # GitService clears inherited GIT_* values. A non-repository gitfile stops parent discovery even then.
  $boundary="$work/.git"
  $guard=[IO.File]::Open($boundary,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try {$bytes=[Text.Encoding]::ASCII.GetBytes("not-a-repository:$RunId");$guard.Write($bytes,0,$bytes.Length)} finally {$guard.Dispose()}
  $env:HOME=Join-Path $work 'home';$null=New-Item -ItemType Directory -Path $env:HOME
  $env:XDG_CONFIG_HOME=Join-Path $env:HOME '.config';$env:GIT_CEILING_DIRECTORIES=$work
  Unpack 'project' "$work/src"; Unpack 'git' $gitdir
  Copy-Item -LiteralPath $paths['node.exe'],$paths['VCRUNTIME140.dll'] -Destination $tools
  $env:PATH="$tools;$gitdir\cmd;$gitdir\usr\bin;"+$env:PATH
  $env:GIT_CONFIG_NOSYSTEM='1';$env:GIT_CONFIG_GLOBAL='NUL';$env:GIT_ALLOW_PROTOCOL='file';$env:GIT_TERMINAL_PROMPT='0';$env:GCM_INTERACTIVE='Never'
  $env:RAYON_NUM_THREADS='3';$env:RUST_TEST_THREADS='3';$env:NODE_OPTIONS='--max-old-space-size=2304';$node=Join-Path $tools 'node.exe'
  $env:npm_config_offline='true';$env:CI='true'
  function SourceCheck([string]$which,[string]$phase) {
    Run "source-$which-$phase" $node @($paths['guest-source.mjs'],$which,$phase)
  }
  $ceiling=$env:GIT_CEILING_DIRECTORIES
  try {
    $env:GIT_CEILING_DIRECTORIES=$null
    $ErrorActionPreference='Continue'
    $probe=& "$gitdir/cmd/git.exe" -C "$work/tmp" rev-parse --show-toplevel 2>&1
    $code=$LASTEXITCODE
  } finally {$env:GIT_CEILING_DIRECTORIES=$ceiling;$ErrorActionPreference='Stop'}
  Check ($code -eq 128 -and ($probe -join ' ') -match 'invalid gitfile format' -and [IO.File]::ReadAllText($boundary) -ceq "not-a-repository:$RunId") 'discovery boundary'
  SourceCheck 'project' 'source'
  Unpack 'deps' "$work/src";SourceCheck 'project' 'deps'
  Check ((Test-Path "$inp/promoted.sha256") -eq $paths.ContainsKey('promoted.sha256') -and ($compare -or !$paths.ContainsKey('promoted.sha256'))) 'unexpected promotion marker'
  Check ($paths.ContainsKey('before.json') -eq $compare -and $paths.ContainsKey('before.tar') -eq $compare) 'baseline input mismatch'
  $verified=$true
  Set-Location -LiteralPath "$work/src"
  if ($Scope -in @('final','installation')) {
    Record 'installation'
    $s.status='blocked'
    & "$work/src/scripts/lib/guest-evergreen.ps1" -Scope $Scope -Result $s
    & "$work/src/scripts/lib/local-preflight.ps1" -Result $s
    Check ($s.evergreenCheck -eq 'Valid' -and $s.evergreenSetup -eq 'existing') 'runtime preflight'
    $s.Remove('installReason')
    $s.status='running'
  }
  if ($Scope -ne 'scripts') {
    $sources=@('project')
    if ($compare) {
      Unpack 'before' "$work/before";SourceCheck 'before' 'source'
      Unpack 'deps' "$work/before";SourceCheck 'before' 'deps'
      $sources=@('before','project')
    }
    Unpack 'rust' "$work/rust";Unpack 'vc' "$work/vc";Unpack 'sdk' "$work/sdk";Unpack 'registry' "$work/cargo/registry"
    Copy-Item -LiteralPath $paths['MSVCP140.dll'],$paths['VCRUNTIME140_1.dll'] -Destination $tools
    $env:CARGO_HOME="$work\cargo";$env:CARGO_BUILD_JOBS='3';$env:CARGO_NET_OFFLINE='true';$env:CARGO_TARGET_DIR="$work\target";$env:CARGO_PROFILE_DEV_DEBUG='0';$env:CARGO_PROFILE_TEST_DEBUG='0'
    $env:PATH="$work\rust\bin;$work\vc\bin\Hostx64\x64;$work\sdk\bin\10.0.26100.0\x64;"+$env:PATH
    $env:LIB="$work\vc\lib\x64;$work\sdk\Lib\10.0.26100.0\um\x64;$work\sdk\Lib\10.0.26100.0\ucrt\x64"
    $env:INCLUDE="$work\vc\include;$work\sdk\Include\10.0.26100.0\um;$work\sdk\Include\10.0.26100.0\shared;$work\sdk\Include\10.0.26100.0\ucrt"
    $env:WindowsSdkDir="$work\sdk\";$env:WindowsSDKVersion='10.0.26100.0\';$env:VCToolsInstallDir="$work\vc\";$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER="$work\vc\bin\Hostx64\x64\link.exe"
    Run 'version' 'cargo.exe' @('-V');Run 'compiler' 'rustc.exe' @('-V');Run 'git-version' "$gitdir/cmd/git.exe" @('--version');Run 'node-version' $node @('-v')
    $releaseArgs=@('build','--release','--locked','--offline','--manifest-path','src-tauri/Cargo.toml','--bin','qgitgraph','--features','tauri/custom-protocol')
    $build=[ordered]@{runId=$RunId;inputs=$ManifestHash;args=$releaseArgs;tools=@{};os=[Environment]::OSVersion.VersionString}
    foreach($v in @('version','compiler','node-version','git-version')){$build.tools[$v]=[string](Get-Content "$work/$v.log" -First 1)}
    foreach($which in $sources) {
      $key=if($which -eq 'before'){'before'}else{'binary'}
      if ($key -eq 'before') {Set-Location -LiteralPath "$work/before"} else {Set-Location -LiteralPath "$work/src"}
      $env:CARGO_TARGET_DIR="$work\target-$key"
      $app=Join-Path $env:CARGO_TARGET_DIR 'release/qgitgraph.exe'
      Check (!(Test-Path $env:CARGO_TARGET_DIR) -and !(Test-Path 'dist')) 'stale build'
      Run "types-$key" $node @('node_modules/vue-tsc/bin/vue-tsc.js','--noEmit','--pretty','false')
      Run "vite-$key" $node @('node_modules/vite/bin/vite.js','build')
      Check (Test-Path 'dist/index.html' -PathType Leaf) 'missing frontend'
      Run "notices-$key" $node @('scripts/generate-notices.mjs','--check')
      Run "release-$key" 'cargo.exe' $releaseArgs
      SourceCheck $which 'built'
      $exe=Get-Item -LiteralPath $app
      Check ($exe.Length -gt 0 -and !($exe.Attributes -band [IO.FileAttributes]::ReparsePoint) -and !(Test-Path "$env:CARGO_TARGET_DIR/release/qgitgraph-test-probe.exe")) 'invalid release'
      $version=(Get-Content 'package.json' -Raw|ConvertFrom-Json).version
      $cfg=[IO.File]::ReadAllText((Resolve-Path 'src-tauri/tauri.conf.json').Path)|ConvertFrom-Json
      Check ($cfg.version -eq $version -and $cfg.productName -eq 'QGitGraph' -and $cfg.identifier -eq 'app.qgitgraph.desktop') 'config version'
      Check ($exe.VersionInfo.ProductName -eq 'QGitGraph' -and $exe.VersionInfo.ProductVersion -in @($version,"$version.0")) 'release version'
      $s[$key]=(Get-FileHash $app).Hash.ToLowerInvariant()
      $build[$key]=@{source=$hashes["$which.json"];sha256=$s[$key];bytes=$exe.Length;version=$version;modified=([DateTimeOffset]$exe.LastWriteTimeUtc).ToUnixTimeMilliseconds()}
      if ($key -eq 'before') {$before=$app}
    }
    [IO.File]::WriteAllText("$reports/release-build.json",($build|ConvertTo-Json -Depth 5))
  }
  if ($Scope -in @('final','integration')) {
    $env:CARGO_TARGET_DIR="$work\target-tests"
    Run 'vitest' $node @('node_modules/vitest/vitest.mjs','run','--no-cache','--minWorkers=1','--maxWorkers=3','--reporter=json',"--outputFile=$reports/frontend.json")
  }
  if ($Scope -in @('final','scripts')) {
    $cmd=@('--test','--test-reporter=tap','--test-concurrency=3')+@(Get-ChildItem 'scripts/lib/*.test.mjs'|ForEach-Object {$_.FullName})+@('tests/notices-license.test.mjs');Run 'scripts' $node $cmd
    $counts=@{}
    foreach($line in Get-Content "$work/scripts.log"){if($line -match '^# (tests|pass|fail|skipped) ([0-9]+)$'){$counts[$Matches[1]]=[int]$Matches[2]}}
    Check ($counts.tests -gt 0 -and $counts.pass -eq $counts.tests -and $counts.fail -eq 0 -and $counts.skipped -eq 0) 'script test results'
    [IO.File]::WriteAllText("$reports/scripts.json",($counts|ConvertTo-Json))
  }
  if ($Scope -in @('final','integration')) {
    Run 'rust-tests' $node @('scripts/record-rust-tests.mjs',"$reports/rust")
    Run 'ipc-contract' $node @('scripts/ipc-contract.mjs')
    Run 'rustfmt' 'cargo.exe' @('fmt','--manifest-path','src-tauri/Cargo.toml','--','--check')
    Run 'clippy' 'cargo.exe' @('clippy','--offline','--locked','--manifest-path','src-tauri/Cargo.toml','--features','host-tests','--all-targets','--','-D','warnings')
  }
  if ($Scope -notin @('scripts','integration')) {
    Record 'webview';$runtime="$work\runtime";Unpack 'web' $runtime
    Copy-Item -LiteralPath $paths['tauri-driver.exe'],$paths['msedgedriver.exe'] -Destination $tools
    $driver=Join-Path $tools 'msedgedriver.exe';$browser="$runtime/msedgewebview2.exe"
    $s.webSig=MicrosoftSignature $browser;$s.edgeSig=MicrosoftSignature $driver
    Check ($s.webSig -eq 'Valid' -and $s.edgeSig -eq 'Valid') 'Microsoft signatures'
    $s.version=(Get-Item $browser).VersionInfo.ProductVersion;Check ($s.version -eq (Get-Item $driver).VersionInfo.ProductVersion) 'driver mismatch'
    $s.policy='local-process-only'

    $tauri=Join-Path $tools 'tauri-driver.exe';$git="$gitdir/cmd/git.exe"
    $run=Join-Path $work 'src/artifacts/graph';$performance=Join-Path $work 'src/artifacts/performance'
    Check (!(Test-Path $run) -and !(Test-Path $performance)) 'stale evidence'
    CheckRelease
    $common=@('--binary',$app,'--driver',$driver,'--tauri-driver',$tauri,'--git',$git)
  }
  if ($Scope -in @('final','desktop','ux')) {
    $s.preDesktopProcesses=@(WaitGuestProcesses).Count
    Check ($s.preDesktopProcesses -eq 0) 'processes before desktop'
    $desktopArgs=@('scripts/test-vue-desktop.mjs','--suite','full','--output',$run)
    if ($Scope -in @('final','ux')) {$desktopArgs+='--ux'}
    Run 'desktop' $node ($desktopArgs+$common)
  }
  if ($compare) {
    Check (@(WaitGuestProcesses).Count -eq 0) 'processes before performance'
    Run 'performance' $node (@('scripts/benchmark-release.mjs','--before',$before,'--output',$performance)+$common)
  }
  if ($Scope -ne 'scripts') {
    SourceCheck 'project' 'built'
    if ($compare) {SourceCheck 'before' 'built'}
    CheckRelease
    if ($Scope -eq 'ux') {Record 'desktop'} else {Record $Scope}
  }
  if ($Scope -in @('final','installation')) {
    Record 'installation'
    Check (@(WaitGuestProcesses).Count -eq 0) 'processes before installation'
    & "$work/src/scripts/lib/guest-install.ps1" -Inputs $paths -BinaryHash $s.binary -RunId $RunId
    $install=[IO.File]::ReadAllText("$reports/installation-report.json")|ConvertFrom-Json
    if ($install.line -is [int] -or $install.line -is [long]) {$s.installLine=$install.line}
    if ($install.evergreenCheck -is [string] -and $install.evergreenCheck -cin @('registration-missing','invalid-version','runtime-missing','version-mismatch','publisher-mismatch','signature-error','Valid','NotSigned','NotTrusted','HashMismatch','UnknownError','NotSupportedFileFormat','Incompatible')) {$s.evergreenCheck=$install.evergreenCheck}
    if ($install.reason -is [string] -and $install.reason -cin @('missing-pinned-nsis','existing-tauri-cache','invalid-nsis-kit','unsupported-installer','stale-bundle','offline-bundle-unavailable','missing-installer','no-registered-evergreen','no-signed-evergreen','existing-install','existing-install-location','existing-registration-or-shortcut','running-application','missing-pinned-0.2.2','old-installer-hash','install-previous','install-candidate','installed-hash','registration-mismatch','shortcut-target','unexpected-payload','installed-ui-or-license','changed-preferences','uninstall','cleanup','preflight')) { $s.installReason=$install.reason }
    if ($install.installer) {
      $bundle="$work/target-binary/release/bundle/nsis/QGitGraph_$($build.binary.version)_x64-setup.exe"
      $s.installer=(Get-FileHash -LiteralPath $bundle).Hash.ToLowerInvariant()
      Check ($s.installer -eq $install.installer.sha256) 'changed installer'
    }
    CheckRelease
    if ($install.status -eq 'blocked') { $s.status='blocked';throw 'installation prerequisites' }
    Check ($install.status -eq 'passed' -and $s.installer) 'installation failed'
  }
  $s.status='passed'
} catch {
  if ($s.status -ne 'blocked') {$s.status='failed'}
  $s.line=$_.InvocationInfo.ScriptLineNumber
} finally {
  try {
    if($verified){
      $s.exportStage='process-check'
      $running=@(WaitGuestProcesses)
      $s.remainingProcesses=$running.Count
      if ($running.Count) {
        # Only fixed classifications; never export executable paths, arguments or PID lists.
        $s.remainingKinds=@($running | ForEach-Object {
          $observed=$_
          switch ($observed.Name.ToLowerInvariant()) {
            'mspdbsrv.exe' {'compiler-server'}
            'tauri-driver.exe' {'tauri-driver'}
            'msedgedriver.exe' {'edge-driver'}
            'msedgewebview2.exe' {'webview'}
            'qgitgraph.exe' {'application'}
            'node.exe' {'node'}
            'esbuild.exe' {'esbuild'}
            'vctip.exe' {'vc-compiler-helper'}
            'mspdbsrv.exe.local' {'vc-debug-helper'}
            'msbuild.exe' {'build-worker'}
            'cargo.exe' {'cargo'}
            'rustc.exe' {'compiler'}
            'git.exe' {'git'}
            'ssh-agent.exe' {'ssh-agent'}
            'gpg-agent.exe' {'gpg-agent'}
            default {
              $base=$observed.ExecutablePath.Substring($work.Length+1).Split([IO.Path]::DirectorySeparatorChar)[0]
              if ($base -in @('target-tests','target-binary','target-before','vc','sdk','rust','runtime','tools','src','before','tmp','cargo')) { 'under-'+$base } else {'unclassified'}
            }
          }
        } | Select-Object -First 8)
      }
      Check ($running.Count -eq 0) 'guest process cleanup incomplete'
      $s.exportStage='report-check'
      $context=@{id=$RunId;status=$s.status;mode=$mode;scope=$Scope;inputs=$ManifestHash;source=$hashes['project.json']}
      if ($compare) {$context.beforeSource=$hashes['before.json']}
      foreach ($key in @('binary','before','installer')) {if ($s[$key]) {$context[$key]=$s[$key]}}
      [IO.File]::WriteAllText("$work/context.json",($context|ConvertTo-Json))
      $ErrorActionPreference='Continue'
      & $node "$work/src/scripts/lib/guest-export.mjs" 1> "$work/export.log" 2> "$work/export.err"
      $exportCode=$LASTEXITCODE
      $ErrorActionPreference='Stop'
      $s.exportCode=$exportCode
      if ($exportCode -ne 0) { $s.exportCheck=Marker "$work/export.log" }
      Check ($exportCode -eq 0) 'report export failed'
      $s.exportStage='returned'
    }
  } catch { $s.status='failed';$s.exportError='report export failed';$s.exportLine=$_.InvocationInfo.ScriptLineNumber }
  $s.finished=[DateTime]::UtcNow.ToString('o')
  try {
    $done=[IO.File]::Open("$out/done.json",[IO.FileMode]::CreateNew,[IO.FileAccess]::Write)
    try {$bytes=[Text.Encoding]::UTF8.GetBytes(($s|ConvertTo-Json -Depth 7));$done.Write($bytes,0,$bytes.Length)} finally {$done.Dispose()}
  } finally {
    $lock.ReleaseMutex();$lock.Dispose()
  }
}
