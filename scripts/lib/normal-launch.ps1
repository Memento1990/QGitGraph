# Dot-source from the verified guest-install.ps1 only. No work at import time.
function Assert-QGLaunchPlan ([string]$Root,[string]$Id,[string]$Source,[string]$Caller,[string]$Destination,[string]$Digest,[string]$Stage,[string]$Setup) {
  if ($Id -cnotmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\z' -or $Digest -cnotmatch '^[a-f0-9]{64}\z' -or
      $Root -notmatch '^[a-z]:\\(?:[^\\/:*?"<>|\x00-\x1f]+\\)*artifacts\\sandbox\\[a-f0-9-]{36}\\work\z' -or
      $Root -match '[. ]\\' -or $Root -notlike "*\artifacts\sandbox\$Id\work" -or
      $Source -ine "$Root\src\scripts\lib\normal-launch.ps1" -or $Caller -ine "$Root\src\scripts\lib\guest-install.ps1") {throw 'invalid-launch-source'}
  if ($Stage -cnotin @('fresh','upgrade','reinstall','previous','wizard')) {throw 'invalid-launch-stage'}
  $slot=if ($Stage -in @('previous','upgrade')) {'upgrade'} else {'fresh'}
  if ($Destination -ine "$Root\install-$slot") {throw 'invalid-launch-destination'}
  if ($Stage -eq 'wizard') {
    $bundle="$Root\target-binary\release\bundle\nsis"
    if ($Setup -notmatch '\\(QGitGraph_[0-9]+\.[0-9]+\.[0-9]+_x64-setup\.exe)\z' -or $Setup -ine "$bundle\$($Matches[1])") {throw 'invalid-launch-setup'}
  } elseif ($Setup) {throw 'unexpected-launch-setup'}
}

function Test-QGLaunchIdentity ($Expected,$Actual) {
  return ($Expected.Id -gt 0 -and $Expected.Ticks -gt 0 -and $Expected.Session -gt 0 -and $Expected.Image -and
    $Expected.Id -eq $Actual.Id -and $Expected.Ticks -eq $Actual.Ticks -and $Expected.Session -eq $Actual.Session -and $Expected.Image -ieq $Actual.Image)
}

function Get-QGStoredTheme ($State) {
  if ($State.trusted -isnot [array] -or $State.trusted.Count -ne 0 -or $null -ne $State.lastRepo -or
      $State.recent -isnot [array] -or $State.recent.Count -ne 0 -or $State.settings.theme -isnot [string] -or
      $State.settings.theme -cnotin @('light','dark')) {throw 'unverified-preferences-or-trust'}
  return $State.settings.theme
}

function Assert-QGLaunchPath ([string]$File,[switch]$Directory) {
  if ($File -notmatch '^[a-zA-Z]:\\[^:]+\z' -or [IO.Path]::GetFullPath($File) -ine $File -or
      [IO.DriveInfo]::new($File.Substring(0,3)).DriveType -ne 'Fixed') {throw 'invalid-launch-path'}
  $current=$File.Substring(0,3)
  foreach ($part in $File.Substring(3).Split('\')) {
    $current=[IO.Path]::Combine($current,$part)
    $item=Get-Item -Force -LiteralPath $current -ErrorAction Stop
    if ($item.FullName -ine $current -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType -or
        $item.PSIsContainer -ne ($Directory -or $current -ine $File)) {throw 'redirected-launch-path'}
  }
}

function Assert-QGLaunchContext ($Source,$Caller,$Destination,$Digest,$Stage,$Setup) {
  $root=$env:QG_LOCAL_WORK; $id=$env:QG_SANDBOX_RUN_ID
  Assert-QGLaunchPlan $root $id $Source $Caller $Destination $Digest $Stage $Setup
  if ($RunId -cne $id -or $env:TEMP -ine "$root\tmp" -or ![Environment]::Is64BitProcess -or ![Environment]::UserInteractive -or
      [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {throw 'invalid-launch-context'}
  foreach ($file in @($Source,$Caller,"$root\.fixture-run")) {Assert-QGLaunchPath $file}
  Assert-QGLaunchPath "$root\tmp" -Directory
  if ([IO.File]::ReadAllText("$root\.fixture-run") -cne $id) {throw 'launch-marker-mismatch'}
  if ($Stage -eq 'wizard') {
    if (Test-Path -LiteralPath $Destination) {throw 'existing-wizard-destination'}
    $image=$Setup
  } else {$image="$Destination\qgitgraph.exe"}
  Assert-QGLaunchPath $image
  if ((Get-FileHash -LiteralPath $image -Algorithm SHA256).Hash -ine $Digest) {throw 'launch-hash-mismatch'}
  if (Get-Process -Name qgitgraph,tauri-driver,msedgedriver -ErrorAction SilentlyContinue) {throw 'launch-conflict'}
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
}

function Get-QGLaunchIdentity ($Process) {
  if ($Process.HasExited) {throw 'launch-process-exited'}
  return @{Id=$Process.Id;Ticks=$Process.StartTime.ToUniversalTime().Ticks;Image=$Process.MainModule.FileName;Session=$Process.SessionId}
}

function Assert-QGLaunchOwner ($Owner) {
  if (!(Test-QGLaunchIdentity $Owner.Identity (Get-QGLaunchIdentity $Owner.Process))) {throw 'launch-identity-changed'}
}

function Start-QGLaunchProcess ($File,$Image,[string]$Arguments='') {
  $info=[Diagnostics.ProcessStartInfo]::new($File,$Arguments)
  $info.UseShellExecute=$File.EndsWith('.lnk',[StringComparison]::OrdinalIgnoreCase)
  $info.WorkingDirectory=[IO.Path]::GetDirectoryName($Image)
  $start=[DateTime]::UtcNow.Ticks
  $process=[Diagnostics.Process]::Start($info)
  try {
    if (!$process) {throw 'missing-launch-handle'}
    $null=$process.Handle
    $identity=Get-QGLaunchIdentity $process
    $row=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
    if ($identity.Image -ine $Image -or $identity.Ticks -lt $start -or $identity.Session -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
        !$row -or $row.ParentProcessId -ne $PID -or $row.ExecutablePath -ine $Image -or
        [Math]::Abs($row.CreationDate.ToUniversalTime().Ticks-$identity.Ticks) -gt 10) {throw 'unowned-launch'}
    if ($info.UseShellExecute -and $row.CommandLine.Trim() -notin @($Image,"`"$Image`"")) {throw 'unexpected-launch-arguments'}
    return @{Process=$process;Identity=$identity;Browser=$null}
  } catch {if ($process) {$process.Dispose()};throw}
}

function Wait-QGLaunchValue ([scriptblock]$Read,[int]$Seconds=30) {
  $clock=[Diagnostics.Stopwatch]::StartNew()
  do {
    $result=& $Read
    if ($null -ne $result) {return $result}
    Start-Sleep -Milliseconds 180
  } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
  throw 'launch-observation-timeout'
}

function Assert-QGNoWebOverride {
  foreach ($scope in @('Machine','User','Process')) {
    if ([Environment]::GetEnvironmentVariables($scope).Keys -match '^WEBVIEW2_') {throw 'webview-environment-override'}
  }
  foreach ($hive in @('HKLM:','HKCU:')) {
    foreach ($view in @('SOFTWARE','SOFTWARE\WOW6432Node')) {
      $key="$hive\$view\Policies\Microsoft\Edge\WebView2"
      if (Test-Path -LiteralPath $key) {throw 'webview-policy-not-isolated'}
    }
  }
}

function Get-QGLaunchRuntime ($Owner) {
  $appId=$Owner.Identity.Id
  $row=Wait-QGLaunchValue {
    Assert-QGLaunchOwner $Owner
    $children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$appId AND Name='msedgewebview2.exe'")
    if ($children.Count -gt 1) {throw 'ambiguous-webview-root'}
    if ($children.Count) {$children[0]}
  }
  $browser=[Diagnostics.Process]::GetProcessById($row.ProcessId)
  try {
    $null=$browser.Handle
    $identity=Get-QGLaunchIdentity $browser
    $image=$identity.Image
    $data=[Environment]::GetFolderPath('LocalApplicationData')+'\app.qgitgraph.desktop'
    if ($identity.Session -ne $Owner.Identity.Session -or $identity.Ticks -lt $Owner.Identity.Ticks -or $row.ExecutablePath -ine $image -or
        [Math]::Abs($row.CreationDate.ToUniversalTime().Ticks-$identity.Ticks) -gt 10 -or
        $row.CommandLine -notmatch '(?:^|\s)--embedded-browser-webview=1(?:\s|$)' -or $row.CommandLine -match '--(?:type=|remote-debugging|enable-automation)' -or
        $row.CommandLine -notmatch ('(?:^|\s)"?--user-data-dir="?'+[regex]::Escape($data)+'(?:\\EBWebView)?"?(?:\s|$)') -or
        [regex]::Matches($row.CommandLine,'(?i)--user-data-dir=').Count -ne 1) {throw 'unexpected-webview-tree'}
    $client='Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $version=$null
    foreach ($key in @("HKLM:\SOFTWARE\WOW6432Node\$client","HKCU:\SOFTWARE\$client")) {
      if (Test-Path -LiteralPath $key) {$version=(Get-Item -LiteralPath $key).GetValue('pv')}
      if ($version) {break}
    }
    if ($version -isnot [string] -or $version -cnotmatch '^[1-9][0-9]*(\.[0-9]+){3}\z') {throw 'missing-evergreen-registration'}
    $bases=if ($key.StartsWith('HKLM:')) {@('ProgramFilesX86','ProgramFiles')} else {@('LocalApplicationData')}
    $expected=foreach ($base in $bases) {[Environment]::GetFolderPath($base)+"\Microsoft\EdgeWebView\Application\$version\msedgewebview2.exe"}
    if ($image -notin $expected) {throw 'unregistered-webview-image'}
    Assert-QGLaunchPath $image
    $signature=Get-AuthenticodeSignature -LiteralPath $image
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|,\s*)CN=Microsoft Corporation(?:,|$)' -or
        $browser.MainModule.FileVersionInfo.ProductVersion -cne $version) {throw 'unverified-evergreen-image'}
    $hash=(Get-FileHash -LiteralPath $image -Algorithm SHA256).Hash.ToLowerInvariant()
    $Owner.Browser=@{Process=$browser;Identity=$identity}
    Assert-QGLaunchOwner $Owner.Browser
    return $hash
  } catch {$browser.Dispose();throw}
}

function Assert-QGControlOwner ($Owner,$Control) {
  Assert-QGLaunchOwner $Owner
  if ($Owner.Browser) {Assert-QGLaunchOwner $Owner.Browser}
  $item=$Control.Current
  if (!$item.IsEnabled -or $item.IsOffscreen) {throw 'unavailable-launch-control'}
  if ($item.ProcessId -eq $Owner.Identity.Id) {return}
  if (!$Owner.Browser) {throw 'foreign-wizard-control'}
  if ($item.ProcessId -eq $Owner.Browser.Identity.Id) {return}
  # Some WebView2 providers expose content from the renderer, not the browser.
  $browser=$Owner.Browser.Identity
  $child=Get-CimInstance Win32_Process -Filter "ProcessId=$($item.ProcessId) AND ParentProcessId=$($browser.Id) AND Name='msedgewebview2.exe'"
  if (!$child -or $child.SessionId -ne $browser.Session -or $child.ExecutablePath -ine $browser.Image -or
      $child.CreationDate.ToUniversalTime().Ticks -lt $browser.Ticks -or $child.CommandLine -notmatch '(?:^|\s)--type=renderer(?:\s|$)') {throw 'foreign-webview-control'}
  Assert-QGLaunchOwner $Owner.Browser
  Assert-QGLaunchOwner $Owner
}

function Get-QGLaunchControl ($Owner,$Kind,$Label,[string]$AutomationId='') {
  Assert-QGLaunchOwner $Owner
  $Owner.Process.Refresh()
  $handle=$Owner.Process.MainWindowHandle
  if ($handle -eq [IntPtr]::Zero) {return}
  $window=[Windows.Automation.AutomationElement]::FromHandle($handle)
  if (!$window -or $window.Current.ProcessId -ne $Owner.Identity.Id) {throw 'foreign-launch-window'}
  if ($Owner.Browser) {
    if ($window.Current.ClassName -cne 'Tauri Window' -or $window.Current.Name -cne 'QGitGraph') {throw 'unexpected-app-window'}
  } elseif ($window.Current.ClassName -ne '#32770' -or $window.Current.Name -notmatch 'QGitGraph') {throw 'unexpected-setup-window'}
  $filter=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::$Kind)
  $controls=@($window.FindAll([Windows.Automation.TreeScope]::Descendants,$filter) | Where-Object {
    $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and (!$AutomationId -or $_.Current.AutomationId -ceq $AutomationId) -and $_.Current.Name.Replace('&','') -match $Label
  })
  if ($controls.Count -gt 1) {throw 'ambiguous-launch-control'}
  if ($controls.Count) {Assert-QGControlOwner $Owner $controls[0];return $controls[0]}
}

function Invoke-QGLaunchButton ($Owner,$Label,[string]$AutomationId='') {
  $button=Wait-QGLaunchValue {Get-QGLaunchControl $Owner Button $Label $AutomationId}
  $pattern=$button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
  Assert-QGControlOwner $Owner $button
  $pattern.Invoke()
}

function Read-QGLaunchTheme ([switch]$AllowMissing) {
  $directory=[Environment]::GetFolderPath('ApplicationData')+'\app.qgitgraph.desktop'
  if ($AllowMissing -and !(Test-Path -LiteralPath $directory)) {return}
  Assert-QGLaunchPath $directory -Directory
  if (Test-Path -LiteralPath "$directory\native-trust.json") {throw 'unexpected-native-trust'}
  $state="$directory\state.json"
  if ($AllowMissing -and !(Test-Path -LiteralPath $state)) {return}
  Assert-QGLaunchPath $state
  if ((Get-Item -LiteralPath $state).Length -gt 4MB) {throw 'unexpected-preference-size'}
  Get-QGStoredTheme ([IO.File]::ReadAllText($state) | ConvertFrom-Json)
}

function Invoke-QGNormalLaunch ([string]$Path,[string]$ExpectedHash,[string]$Phase) {
  $ErrorActionPreference='Stop'
  Assert-QGLaunchContext $PSCommandPath $MyInvocation.PSCommandPath $Path $ExpectedHash $Phase ''
  $image="$Path\qgitgraph.exe"
  $link=[Environment]::GetFolderPath('Programs')+'\QGitGraph.lnk'
  $runtime=$null
  $clean=$Phase -in @('fresh','previous')
  $theme=Read-QGLaunchTheme -AllowMissing:$clean
  if (($clean -and $theme) -or (!$clean -and $theme -cne 'light')) {throw 'unexpected-initial-preferences'}
  foreach ($pass in 1..2) {
    Assert-QGNoWebOverride
    Assert-QGLaunchPath $image
    Assert-QGLaunchPath $link
    if (Get-Process -Name qgitgraph,tauri-driver,msedgedriver -ErrorAction SilentlyContinue) {throw 'restart-conflict'}
    $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($link)
    if ($shortcut.TargetPath -ine $image -or $shortcut.Arguments -or (Get-FileHash -LiteralPath $image).Hash -ine $ExpectedHash) {throw 'invalid-start-menu-link'}
    $owner=Start-QGLaunchProcess $link $image
    try {
      $observed=Get-QGLaunchRuntime $owner
      if (!$observed -or ($runtime -and $runtime -cne $observed)) {throw 'runtime-changed'}
      $runtime=$observed
      # A second launch must invert the saved non-default theme, not just leave the file untouched.
      $toggle='^(Toggle theme|\u5207\u6362\u4e3b\u9898)$'
      $null=Wait-QGLaunchValue {Get-QGLaunchControl $owner Button $toggle}
      if ($pass -eq 2 -and (Read-QGLaunchTheme) -cne 'light') {throw 'preferences-not-restored'}
      do {
        $next=if ($theme -ceq 'light') {'dark'} else {'light'}
        Invoke-QGLaunchButton $owner $toggle
        $theme=Wait-QGLaunchValue {
          Assert-QGLaunchOwner $owner
          $saved=Read-QGLaunchTheme -AllowMissing
          if ($saved -ceq $next) {$saved}
        }
      } until ($theme -ceq 'light')
      Invoke-QGLaunchButton $owner '^(Close window|\u5173\u95ed\u7a97\u53e3)$'
      if (!$owner.Process.WaitForExit(20000) -or $owner.Process.ExitCode -ne 0 -or !$owner.Browser.Process.WaitForExit(15000) -or
          (Read-QGLaunchTheme) -cne $theme) {throw 'unverified-normal-exit'}
    } finally {
      if ($owner.Browser) {$owner.Browser.Process.Dispose()}
      $owner.Process.Dispose()
    }
  }
  return [pscustomobject]@{phase=$Phase;binary=$ExpectedHash;shortcut=$true;driver=$false;profileOverride=$false;runtime=$runtime;runtimeVerified=$true;preferencesRestored=$true;trusted=$false}
}

function Invoke-QGWizard ([string]$Installer,[string]$Hash,[string]$Path) {
  $ErrorActionPreference='Stop'
  Assert-QGLaunchContext $PSCommandPath $MyInvocation.PSCommandPath $Path $Hash 'wizard' $Installer
  $release="$env:QG_LOCAL_WORK\target-binary\release\qgitgraph.exe"
  Assert-QGLaunchPath $release
  $expected=(Get-FileHash -LiteralPath $release).Hash
  $owner=Start-QGLaunchProcess $Installer $Installer "/D=$Path"
  try {
    # The pinned English currentUser template has no license or Start Menu folder page.
    Invoke-QGLaunchButton $owner '^Next\s*>?$' '1'
    $edit=Wait-QGLaunchValue {Get-QGLaunchControl $owner Edit '.*' '1019'}
    $value=$edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    if ($value.Current.Value -ine $Path -or (Test-Path -LiteralPath $Path)) {throw 'wizard-destination-mismatch'}
    Invoke-QGLaunchButton $owner '^Install$' '1'
    $next=Wait-QGLaunchValue {Get-QGLaunchControl $owner Button '^(Next\s*>?|Finish)$' '1'} 120
    if ($next.Current.Name.Replace('&','') -match '^Next') {Invoke-QGLaunchButton $owner '^Next\s*>?$' '1'}
    $run=Wait-QGLaunchValue {Get-QGLaunchControl $owner CheckBox '^Run QGitGraph(?: [0-9.]+)?$'}
    $toggle=$run.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if ($toggle.Current.ToggleState -eq 'On') {Assert-QGControlOwner $owner $run;$toggle.Toggle()}
    Assert-QGControlOwner $owner $run
    if ($toggle.Current.ToggleState -ne 'Off') {throw 'wizard-auto-launch-not-disabled'}
    Invoke-QGLaunchButton $owner '^Finish$' '1'
    if (!$owner.Process.WaitForExit(30000) -or $owner.Process.ExitCode -ne 0) {throw 'wizard-exit-unverified'}
    Assert-QGLaunchPath "$Path\qgitgraph.exe"
    if ((Get-FileHash -LiteralPath "$Path\qgitgraph.exe").Hash -ine $expected -or
        (Get-FileHash -LiteralPath $Installer).Hash -ine $Hash -or (Get-Process -Name qgitgraph -ErrorAction SilentlyContinue)) {throw 'wizard-result-unverified'}
    return [pscustomobject]@{completed=$true;installer=$Hash}
  } finally {$owner.Process.Dispose()}
}
