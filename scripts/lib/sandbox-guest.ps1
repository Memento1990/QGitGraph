param([Parameter(Mandatory=$true)][string]$RunId, [Parameter(Mandatory=$true)][string]$ManifestHash, [switch]$ScriptsOnly)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$inp = 'C:\QGInput'; $out = 'C:\QGOutput'; $work = 'C:\QG'; $tools = 'C:\QG\tools'; $reports = 'C:\QG\reports'
if ($env:USERNAME -ine 'WDAGUtilityAccount' -or (Test-Path $work) -or !(Test-Path $inp) -or !(Test-Path $out)) { throw 'NOT_DISPOSABLE_SANDBOX' }
$s = [ordered]@{ id=$RunId; source='automated-test'; status='running'; stage='boot'; start=[DateTime]::UtcNow.ToString('o'); results=@() }
function Record([string]$step) { $s.stage=$step }
function Check([bool]$ok,[string]$code) { if(!$ok){throw $code} }
function Run([string]$name,[string]$exe,[string[]]$arguments) {
  Record $name
  $timer=[Diagnostics.Stopwatch]::StartNew()
  $ErrorActionPreference='Continue'
  & $exe @arguments 1> "$work/$name.log" 2> "$work/$name.err"
  $code=$LASTEXITCODE
  $ErrorActionPreference='Stop'
  $s.results+=@{name=$name;exit=$code;seconds=$timer.Elapsed.TotalSeconds}
  if ($code -ne 0) {
    $s.diagnostic=@(Get-Content "$work/$name.log","$work/$name.err" -ErrorAction SilentlyContinue | Where-Object {$_ -match '^(error|Diff in|not ok|failed|.*: error TS|.*[.]{3} FAILED)'} | Select-Object -First 6 | ForEach-Object {([string]$_).Substring(0,[Math]::Min(220,$_.Length))})
    throw ('failed: '+$name)
  }
}
function Unpack([string]$name,[string]$dest) {
  Record ('unpack-'+$name)
  if (!(Test-Path $dest)) { $null=New-Item -ItemType Directory -Path $dest }
  $archive = $paths[($name+'.tar')]
  & "$env:SystemRoot/System32/tar.exe" -xf $archive -C $dest
  Check ($LASTEXITCODE -eq 0) ('unpack-'+$name)
}
function Signed([string]$p) { $sig=Get-AuthenticodeSignature -LiteralPath $p;return ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -match 'O=Microsoft Corporation') }
try {
  Record 'isolation'
  Check (@(Get-NetAdapter -ErrorAction Stop|Where-Object Status -eq Up).Count -eq 0) 'network enabled'
  Check ((Get-FileHash "$inp/inputs.json").Hash -ieq $ManifestHash) 'input manifest'
  $paths=@{}
  foreach ($item in ([IO.File]::ReadAllText("$inp/inputs.json")|ConvertFrom-Json)) {
    Check ($item.name -match '^[a-zA-Z0-9_.-]+$' -and $item.folder -match '^QG(Input|Kit[0-9]+)$') 'invalid input'
    $p=Join-Path ('C:/'+$item.folder) $item.name
    Check ((Get-FileHash -LiteralPath $p).Hash -ieq $item.sha256) ('hash: '+$item.name)
    $paths[$item.name]=$p
  }
  $null=New-Item -ItemType Directory -Path $work,"$work/tmp",$tools,$reports
  $env:TMP='C:\QG\tmp';$env:TEMP=$env:TMP;$env:TMPDIR=$env:TMP
  $env:QG_SANDBOX_RUN_ID=$RunId
  [IO.File]::WriteAllText("$work/.fixture-run",$RunId)
  $gitdir=Join-Path $env:ProgramFiles 'Git';Check (!(Test-Path $gitdir)) 'existing Git'
  Unpack 'project' "$work/src"; Unpack 'git' $gitdir
  Copy-Item -LiteralPath $paths['node.exe'],$paths['VCRUNTIME140.dll'] -Destination $tools
  $env:PATH="$tools;$gitdir\cmd;$gitdir\usr\bin;"+$env:PATH
  $env:GIT_CONFIG_NOSYSTEM='1';$env:GIT_CONFIG_GLOBAL='NUL';$env:GIT_ALLOW_PROTOCOL='file';$env:GIT_TERMINAL_PROMPT='0';$env:GCM_INTERACTIVE='Never'
  $env:RAYON_NUM_THREADS='3';$env:RUST_TEST_THREADS='3';$env:NODE_OPTIONS='--max-old-space-size=2304';$node=Join-Path $tools 'node.exe'
  Set-Location C:/QG/src
  Unpack 'deps' "$work/src"
  if (!$ScriptsOnly) {
    Run 'types' $node @('node_modules/vue-tsc/bin/vue-tsc.js','--noEmit','--pretty','false')
    Run 'vitest' $node @('node_modules/vitest/vitest.mjs','run','--no-cache','--minWorkers=1','--maxWorkers=3','--reporter=json','--outputFile=C:/QG/reports/frontend.json')
    Run 'build' $node @('node_modules/vite/bin/vite.js','build')
    Unpack 'rust' "$work/rust";Unpack 'vc' "$work/vc";Unpack 'sdk' "$work/sdk";Unpack 'registry' "$work/cargo/registry"
    Copy-Item -LiteralPath $paths['MSVCP140.dll'],$paths['VCRUNTIME140_1.dll'] -Destination $tools
    $env:CARGO_HOME='C:\QG\cargo';$env:CARGO_BUILD_JOBS='3';$env:CARGO_NET_OFFLINE='true';$env:CARGO_TARGET_DIR='C:\QG\target';$env:CARGO_PROFILE_DEV_DEBUG='0';$env:CARGO_PROFILE_TEST_DEBUG='0'
    $env:PATH='C:\QG\rust\bin;C:\QG\vc\bin\Hostx64\x64;C:\QG\sdk\bin\10.0.26100.0\x64;'+$env:PATH
    $env:LIB='C:\QG\vc\lib\x64;C:\QG\sdk\Lib\10.0.26100.0\um\x64;C:\QG\sdk\Lib\10.0.26100.0\ucrt\x64'
    $env:INCLUDE='C:\QG\vc\include;C:\QG\sdk\Include\10.0.26100.0\um;C:\QG\sdk\Include\10.0.26100.0\shared;C:\QG\sdk\Include\10.0.26100.0\ucrt'
    $env:WindowsSdkDir='C:\QG\sdk\';$env:WindowsSDKVersion='10.0.26100.0\';$env:VCToolsInstallDir='C:\QG\vc\';$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER='C:\QG\vc\bin\Hostx64\x64\link.exe'
    Run 'verify' $node @('scripts/generate-notices.mjs','--check')
  }
  $cmd=@('--test','--test-concurrency=3')+@(Get-ChildItem 'scripts/lib/*.test.mjs'|ForEach-Object {$_.FullName})+@('tests/notices-license.test.mjs');Run 'scripts' $node $cmd
  $counts=@{}
  foreach($line in Get-Content "$work/scripts.log"){if($line -match '^# (tests|pass|fail|skipped) ([0-9]+)$'){$counts[$Matches[1]]=[int]$Matches[2]}}
  Check ($counts.tests -gt 0 -and $counts.pass -gt 0 -and $counts.fail -eq 0) 'script test results'
  [IO.File]::WriteAllText("$reports/scripts.json",($counts|ConvertTo-Json))
  if (!$ScriptsOnly) {
    Run 'version' 'cargo.exe' @('-V');Run 'compiler' 'rustc.exe' @('-V');Run 'rust-tests' $node @('scripts/record-rust-tests.mjs','C:/QG/reports/rust')
    Run 'rustfmt' 'cargo.exe' @('fmt','--manifest-path','src-tauri/Cargo.toml','--','--check')
    Run 'clippy' 'cargo.exe' @('clippy','--offline','--locked','--manifest-path','src-tauri/Cargo.toml','--features','host-tests','--all-targets','--','-D','warnings')
    Run 'app-build' 'cargo.exe' @('build','--locked','--offline','--manifest-path','src-tauri/Cargo.toml','--bin','qgitgraph','--features','tauri/custom-protocol')
    Record 'webview';$runtime='C:\QG\runtime';Unpack 'web' $runtime
    Copy-Item -LiteralPath $paths['tauri-driver.exe'],$paths['msedgedriver.exe'] -Destination $tools
    $driver=Join-Path $tools 'msedgedriver.exe';$browser="$runtime/msedgewebview2.exe"
    $s.webSig=(Get-AuthenticodeSignature $browser).Status.ToString();$s.edgeSig=(Get-AuthenticodeSignature $driver).Status.ToString()
    Check ((Signed $driver) -and (Signed $browser)) 'Microsoft signatures'
    $s.version=(Get-Item $browser).VersionInfo.ProductVersion;Check ($s.version -eq (Get-Item $driver).VersionInfo.ProductVersion) 'driver mismatch'
    $s.policy='guest-only, app-specific; disposable system';$leaf='HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2'
    foreach($k in @('BrowserExecutableFolder','AdditionalBrowserArguments')){$key=Join-Path $leaf $k;if(!(Test-Path $key)){$null=New-Item -Path $key -Force};$val=if($k -eq 'BrowserExecutableFolder'){$runtime}else{'--remote-debugging-port=0'};$null=New-ItemProperty -LiteralPath $key -Name 'qgitgraph.exe' -Value $val -PropertyType String}
    $app=Join-Path $env:CARGO_TARGET_DIR 'debug/qgitgraph.exe';$s.binary=(Get-FileHash $app).Hash.ToLowerInvariant();$run=Join-Path $work 'src/artifacts/graph'
    Run 'desktop' $node @('scripts/test-vue-desktop.mjs','--suite','full','--binary',$app,'--output',$run,'--driver',$driver,'--tauri-driver',(Join-Path $tools 'tauri-driver.exe'),'--git',"$gitdir/cmd/git.exe")
  }
  $s.status='passed'
} catch {
  $s.status='failed';$s.error=$_.Exception.Message;$s.line=$_.InvocationInfo.ScriptLineNumber
} finally {
  try {
    if($node -and (Test-Path 'C:/QG/src/scripts/lib/sandbox.mjs')){
      & $node 'C:/QG/src/scripts/lib/sandbox.mjs' *> "$work/export.log"
      Check ($LASTEXITCODE -eq 0) 'report export failed'
    }
  } catch { $s.status='failed';$s.exportError=$_.Exception.Message }
  $s.finished=[DateTime]::UtcNow.ToString('o')
  [IO.File]::WriteAllText("$out/done.json",($s|ConvertTo-Json -Depth 7))
  if ($env:USERNAME -ieq 'WDAGUtilityAccount'){& "$env:SystemRoot/System32/shutdown.exe" /s /t 5 | Out-Null}
}
