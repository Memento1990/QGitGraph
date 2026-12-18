import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const file = fileURLToPath(new URL('./normal-launch.ps1', import.meta.url));
const source = () => readFileSync(file, 'utf8');
function body(name) {
  const block = source().split(`function ${name} `)[1];
  assert(block, `missing ${name}`);
  return block.split('\nfunction ')[0];
}

// Never run the library or the launch functions. Only isolated, command-free
// predicates from the parsed AST receive synthetic strings/objects.
test('pure: definitions only, strict run binding, theme/trust and process identity', { skip: process.platform !== 'win32' }, () => {
  source();
  const ps = String.raw`
$ErrorActionPreference='Stop'
$tokens=$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($env:QG_PURE_SOURCE,[ref]$tokens,[ref]$errors)
if ($errors.Count -or $ast.BeginBlock -or $ast.ProcessBlock -or $ast.ParamBlock -or $ast.DynamicParamBlock) { throw 'not a function library' }
foreach ($fn in $ast.EndBlock.Statements) {
  if ($fn -isnot [Management.Automation.Language.FunctionDefinitionAst]) { throw 'top-level side effect' }
  if ($fn.Name -notin @('Assert-QGLaunchPlan','Test-QGLaunchIdentity','Get-QGStoredTheme')) {continue}
  if ($fn.Find({param($a) $a -is [Management.Automation.Language.CommandAst] -or $a -is [Management.Automation.Language.InvokeMemberExpressionAst] -or $a -is [Management.Automation.Language.RedirectionAst]},$true)) {throw 'impure predicate'}
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Reject([scriptblock]$case) {try {& $case} catch {return};throw 'unsafe input accepted'}
$id='01234567-89ab-4def-9abc-0123456789ab'
$root="D:\test root\artifacts\sandbox\$id\work"
$lib="$root\src\scripts\lib"
$argsOk=@{Root=$root;Id=$id;Source="$lib\normal-launch.ps1";Caller="$lib\guest-install.ps1";Destination="$root\install-fresh";Digest=('a'*64);Stage='fresh';Setup=''}
Assert-QGLaunchPlan @argsOk
foreach($pair in @(@('Root','D:\work'),@('Root',"$root\..\work"),@('Source',"$root\normal-launch.ps1"),@('Caller',"$lib\other.ps1"),@('Destination',"$root\install-fresh2"),@('Destination',"$root\install-upgrade"),@('Destination',"$root\install-fresh\..\escape"),@('Stage','arbitrary'),@('Digest',('a'*63)),@('Id',('a'*36)),@('Id',('f'+$id.Substring(1))),@('Setup',"$root\previous-setup.exe"))) {
  $bad=$argsOk.Clone();$bad[$pair[0]]=$pair[1];Reject {Assert-QGLaunchPlan @bad}
}
$argsOk.Stage='reinstall';Assert-QGLaunchPlan @argsOk
$argsOk.Stage='previous';Reject {Assert-QGLaunchPlan @argsOk}
$argsOk.Destination="$root\install-upgrade";Assert-QGLaunchPlan @argsOk
$argsOk.Stage='upgrade';Assert-QGLaunchPlan @argsOk
$argsOk.Stage='wizard';$argsOk.Destination="$root\install-fresh"
$argsOk.Setup="$root\target-binary\release\bundle\nsis\QGitGraph_0.3.0_x64-setup.exe";Assert-QGLaunchPlan @argsOk
foreach($other in @('',"$root\setup.exe",($argsOk.Setup+'.exe'),($argsOk.Setup -replace '0.3.0','..\outside'))) {$argsOk.Setup=$other;Reject {Assert-QGLaunchPlan @argsOk}}
$identity=@{Id=42;Ticks=100;Image='D:\fixture\qgitgraph.exe';Session=2}
if (!(Test-QGLaunchIdentity $identity $identity)) {throw 'exact identity rejected'}
foreach($key in $identity.Keys) {$changed=$identity.Clone();$changed[$key]=0;if(Test-QGLaunchIdentity $identity $changed){throw 'foreign process accepted'}}
if((Test-QGLaunchIdentity $identity $null) -or (Test-QGLaunchIdentity @{} @{})){throw 'missing process accepted'}
$state=@{settings=@{theme='light'};trusted=@();lastRepo=$null;recent=@()}
if ((Get-QGStoredTheme $state) -cne 'light') {throw 'theme not read'}
foreach($invalid in @(@('x'),$null,'',@{})) {$state.trusted=$invalid;Reject {Get-QGStoredTheme $state}}
$state.trusted=@();$state.settings.theme='unknown';Reject {Get-QGStoredTheme $state}
$state.settings.theme='dark';$state.lastRepo='other';Reject {Get-QGStoredTheme $state}
`;
  const result = spawnSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 15000, env: { ...process.env, QG_PURE_SOURCE: file } });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

test('static: scope precedes sensitive operations; no global input, forced shutdown or fake launch', () => {
  for (const name of ['Invoke-QGNormalLaunch', 'Invoke-QGWizard']) {
    const entry = body(name);
    assert.match(entry, /Assert-QGLaunchContext .*\$PSCommandPath .*\$MyInvocation\.PSCommandPath/);
    assert(entry.indexOf('Assert-QGLaunchContext') < entry.indexOf('Start-QGLaunchProcess'));
  }
  for (const term of ['QG_LOCAL_WORK', 'QG_SANDBOX_RUN_ID', '.fixture-run', 'ReparsePoint', 'Get-FileHash', 'GetFullPath', 'IsInRole']) assert(source().includes(term));
  assert.doesNotMatch(source(), /Stop-Process|taskkill|\.Kill\(|SendKeys|mouse_event|keybd_event|Set-ItemProperty|Remove-Item|Start-Job|--profile-dir|--test-home|--remote-debugging-port=|\/S\s+\/D=|SetForegroundWindow/i);
});

test('static: real shell link, observed Evergreen child, restart and trust assertions bind the evidence', () => {
  for (const term of ['QGitGraph.lnk', '.TargetPath', '.Arguments', 'UseShellExecute', 'ParentProcessId', 'CreationDate', 'CommandLine', 'WEBVIEW2_', 'EdgeUpdate', 'Get-AuthenticodeSignature', 'Microsoft Corporation', 'ProductVersion', 'msedgewebview2.exe', 'native-trust.json', 'state.json', 'Toggle theme', 'Close window', 'WaitForExit']) assert(source().includes(term), term);
  const entry = body('Invoke-QGNormalLaunch');
  assert.match(entry, /Start-QGLaunchProcess \$link/);
  assert.match(entry, /foreach\s*\(\$pass in 1\.\.2\)/);
  assert.match(entry, /runtime=\$\w+.*runtimeVerified=\$true/s);
  assert.match(entry, /driver=\$false.*profileOverride=\$false.*preferencesRestored=\$true.*trusted=\$false/s);
  assert.match(body('Get-QGLaunchRuntime'), /Get-FileHash/);
});

test('static: wizard has a verified destination page, explicit run opt-out and successful exit', () => {
  const wizard = body('Invoke-QGWizard');
  for (const term of ['/D=', 'ValuePattern', 'Install', 'TogglePattern', 'ToggleState', 'Finish', 'WaitForExit', 'ExitCode', 'completed=$true']) assert(wizard.includes(term), term);
  assert(wizard.indexOf('ValuePattern') < wizard.indexOf('TogglePattern'));
  assert(wizard.indexOf('ToggleState') < wizard.lastIndexOf('Finish'));
  assert(wizard.indexOf('ExitCode') < wizard.indexOf('completed=$true'));
  for (const term of ['AutomationElement', 'AutomationId', 'ProcessId', 'IsOffscreen', 'IsEnabled', 'InvokePattern', 'Test-QGLaunchIdentity', 'StartTime', 'HasExited']) assert(source().includes(term), term);
});
