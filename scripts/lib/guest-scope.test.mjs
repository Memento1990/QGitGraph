import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Read source only. Never dot-source PowerShell, import guest entry points or create a fixture.
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const guest = read('./sandbox-guest.ps1'), install = read('./guest-install.ps1'), ui = read('./guest-install-ui.mjs');
const scopes = ['final', 'scripts', 'desktop', 'ux', 'performance', 'installation', 'integration'];
function section(source, start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert(from >= 0 && to > from, `Missing ${start} ... ${end}`);
  return source.slice(from, to);
}

test('pure: guest requires an exact explicit scope and omits absent context hashes', () => {
  const params = section(guest, 'param(', '$ErrorActionPreference');
  assert(params.includes(`[Parameter(Mandatory=$true)][ValidateSet('${scopes.join("','")}',IgnoreCase=$false)][string]$Scope`));
  assert(!/ScriptsOnly|scripts-only|\$Scope\s*=/i.test(guest));
  assert(guest.includes("$mode=if($Scope -eq 'final'){'release'}else{'diagnostic'}"));
  assert.equal(guest.split('mode=$mode;scope=$Scope;').length - 1, 2);
  const context = section(guest, '$context=@{', '"$work/context.json"');
  assert(context.includes("if ($compare) {$context.beforeSource=$hashes['before.json']}"));
  assert(context.includes("foreach ($key in @('binary','before','installer')) {if ($s[$key]) {$context[$key]=$s[$key]}}"));
});

test('pure: only final and performance consume A; all real scopes build and bind Release B', () => {
  assert(guest.includes("$compare=$Scope -in @('final','performance')"));
  const build = section(guest, "if ($Scope -ne 'scripts') {", '"$reports/release-build.json"');
  assert(build.includes("$sources=@('project')"));
  const comparison = section(build, 'if ($compare) {', '\n    }');
  for (const step of ["Unpack 'before'", "SourceCheck 'before' 'source'", "SourceCheck 'before' 'deps'", "$sources=@('before','project')"]) assert(comparison.includes(step), step);
  for (const step of ['foreach($which in $sources)', "'build','--release','--locked','--offline'", "'tauri/custom-protocol'", 'Run "release-$key"', '$build[$key]=@{source=$hashes["$which.json"];sha256=$s[$key]']) assert(build.includes(step), step);
  assert(!build.includes('host-tests'));
  assert(guest.includes("if ($compare) {SourceCheck 'before' 'built'}"));
  assert(guest.includes('if ($compare) {Check ((Get-FileHash $before).Hash -ieq $s.before)'));
});

test('pure: scopes select only their required stages, with the full final sequence intact', () => {
  const stages = section(guest, '"$reports/release-build.json"', "$s.status='passed'");
  const gates = [
    ["if ($Scope -in @('final','integration')) {", ["Run 'vitest'"]],
    ["if ($Scope -in @('final','scripts')) {", ["Run 'scripts'", 'scripts.json']],
    ["if ($Scope -in @('final','integration')) {", ["Run 'rust-tests'", "Run 'ipc-contract'", "Run 'rustfmt'", "Run 'clippy'"]],
    ["if ($Scope -notin @('scripts','integration')) {", ["Unpack 'web'", "$paths['tauri-driver.exe'],$paths['msedgedriver.exe']", "'Microsoft signatures'", "'driver mismatch'", "'--git',$git"]],
    ["if ($Scope -in @('final','desktop','ux')) {", ["'scripts/test-vue-desktop.mjs','--suite','full'", "if ($Scope -in @('final','ux')) {$desktopArgs+='--ux'}", "Run 'desktop'"]],
    ['if ($compare) {', ["Run 'performance'", "'scripts/benchmark-release.mjs','--before',$before"]],
    ["if ($Scope -ne 'scripts') {", ["SourceCheck 'project' 'built'", 'Record $Scope']],
    ["if ($Scope -in @('final','installation')) {", ["Record 'installation'", 'guest-install.ps1', 'installation-report.json', "'changed installer'", "'installation failed'"]],
  ];
  let rest = stages;
  for (const [gate, required] of gates) {
    const body = section(rest, `\n  ${gate}`, '\n  }');
    for (const step of required) {
      assert(body.includes(step), step);
      assert.equal(stages.split(step).length - 1, 1, step);
    }
    rest = rest.slice(rest.indexOf(body) + body.length);
  }
  assert.equal(stages.split("'--ux'").length - 1, 1);
});

test('pure: every scope checks isolation, an empty destination, zero processes and exclusive receipts', () => {
  const order = ['NOT_LOCAL_INSTANCE', 'offline dependencies', 'input manifest', 'nonempty output', "Unpack 'git'", "SourceCheck 'project' 'deps'", "$s.status='passed'", "$s.remainingProcesses=$running.Count", 'guest process cleanup incomplete', 'guest-export.mjs', 'report export failed', '[IO.FileMode]::CreateNew'];
  let at = -1;
  for (const step of order) { const next = guest.indexOf(step, at + 1); assert(next > at, step); at = next; }
  assert(!/Stop-Process\s+-Name|\.Exception\.Message|ScriptStackTrace/i.test(guest + install));
});

test('pure: Evergreen requires a genuine registered, version-matched Microsoft runtime, not the driver copy', () => {
  const runtime = section(install, "'no-registered-evergreen'", "foreach ($phase in @('fresh','upgrade'))");
  for (const step of ['HKLM:', 'WOW6432Node', 'HKCU:', 'GetValue(\'pv\')', '${env:ProgramFiles(x86)}', '$env:ProgramFiles', '$env:LOCALAPPDATA', 'EdgeWebView\\Application\\$pv\\msedgewebview2.exe', 'MicrosoftSignature $browser', 'VersionInfo.ProductVersion', "'no-signed-evergreen'", "'runtime-missing'", "'version-mismatch'"]) assert(runtime.includes(step), step);
  assert(!/QG[\\/]runtime|New-ItemProperty|Set-ItemProperty|Import-Certificate|StatusMessage/.test(runtime));
  for (const value of ['runtime-missing', 'version-mismatch', 'publisher-mismatch', 'signature-error', 'NotSigned', 'NotTrusted', 'HashMismatch', 'UnknownError']) assert(guest.includes(`'${value}'`), value);
  assert(guest.includes('$s.evergreenCheck=$install.evergreenCheck'));
});

test('pure: installer refuses missing prerequisites and only starts the verified, isolated installed UI', () => {
  const preflight = section(install, "'missing-pinned-nsis'", "foreach ($phase in @('fresh','upgrade'))");
  for (const step of ["'missing-pinned-0.2.2'", "'old-installer-hash'", 'bundle --bundles nsis --no-binary-patching', "'missing-installer'", "'no-registered-evergreen'", "'no-signed-evergreen'"]) assert(preflight.includes(step), step);
  assert(!/New-ItemProperty|Set-ItemProperty|Remove-Item|\/install\b/i.test(install.replace('/install.ps1', '')));
  for (const step of ['InspectInstall $path $oldHash', "Smoke 'seed'", '$item.configAfter -eq $item.configBefore', 'Smoke $phase', 'Remove-QGOwnedInstall $witness', 'NoExisting $path -After', 'Stop-QGOwned $ledger']) assert(install.includes(step), step);
  for (const step of ['assertFixtureDirectory(location)', 'guestExecutable(binary, { application: true })', 'await verifyNotices(location)', 'await startDesktop(', 'await owned.cleanup()']) assert(ui.includes(step), step);
  const ready = section(ui, 'await wd.wait(', 'await wd.click(');
  for (const step of ['dataset.hostMode', 'document.documentElement.lang', 'dataset.theme', 'Toggle theme']) assert(ready.includes(step), step);
  assert(!ui.includes('console.error('));
});

test('pure: local L3 never starts Windows Sandbox, provisions Evergreen, edits machine policy or shuts down', () => {
  const host = read('../test-sandbox.mjs'), runtime = read('./guest-evergreen.ps1');
  for (const text of [guest,host,runtime]) {
    assert(!/WindowsSandbox|WDAGUtilityAccount|shutdown[.]exe|New-ItemProperty|Set-ItemProperty|Import-Certificate|RuntimeInstallerX64|Get-NetAdapter/i.test(text));
  }
  assert(!/Start-Process|Remove-Item|Invoke-WebRequest|Stop-Process/i.test(runtime));
  for (const item of ['Read-Evergreen','MicrosoftSignature','0x8664','ProductVersion','runtime-missing','registration-missing',"evergreenSetup='existing'"]) assert(runtime.includes(item), item);
  assert(host.includes('QG_LOCAL_WORK') && host.includes('QG_LOCAL_INPUT'));
  assert(guest.includes('QG_LOCAL_WORK') && guest.includes('QG_LOCAL_INPUT'));
  const prep = section(guest, "if ($Scope -in @('final','installation')) {", "Run 'version'");
  assert(prep.includes('guest-evergreen.ps1') && prep.includes('local-preflight.ps1'));
});

test('pure: controlled desktop uses a per-process fixed runtime, never a system override', () => {
  const code = read('./desktop.mjs');
  assert(code.includes('WEBVIEW2_BROWSER_EXECUTABLE_FOLDER') && code.includes('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'));
  assert(code.includes('QG_LOCAL_WORK') && !guest.includes('HKLM:'));
});

test('pure: local installation fails closed before any writes when the user already has state or an elevated token', () => {
  const pre = read('./local-preflight.ps1');
  for(const k of ['ApplicationData','LocalApplicationData','app.qgitgraph.desktop','IsInRole','Administrator','Get-QGProductRegistrations','Get-QGProductShortcuts','existing-profile','elevated-token']) assert(pre.includes(k),k);
  assert(!/Start-Process|New-Item|Set-Item|Remove-Item|Move-Item|Copy-Item|Get-Content|Get-ChildItem/.test(pre));
  assert(install.includes('local-preflight.ps1') && install.indexOf('local-preflight.ps1') < install.indexOf('Invoke-QGProgram'));
  assert(!install.includes('WDAGUtilityAccount'));
});

test('pure: local lifecycle needs a real wizard, system launch, old state and verified reinstall', () => {
  for (const phrase of ['Invoke-QGWizard $installer','Invoke-QGNormalLaunch $path $oldHash','Invoke-QGNormalLaunch $path $BinaryHash','normalLaunch','reinstall','ApplicationData','beforeReinstall','configBefore','configAfter']) assert(install.includes(phrase),phrase);
  assert(!install.includes('$cache="$env:LOCALAPPDATA'));
  assert(install.includes('Assert-OwnedProfile') && install.includes('InspectInstall $path $BinaryHash'));
});

test('pure: local Git discovery must stop before reaching the checkout even after Git filters its environment', () => {
  const barrier = guest.indexOf('"$work/.git"');
  assert(barrier > guest.indexOf('nonempty output') && barrier < guest.indexOf("Unpack 'project'"), 'missing physical discovery boundary');
  assert(guest.includes('not-a-repository:') && guest.includes('discovery boundary'));
  assert(guest.includes('GIT_CEILING_DIRECTORIES'));
});
