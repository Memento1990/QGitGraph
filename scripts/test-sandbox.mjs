#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PROJECT, inside, samePath, sha256 } from './lib/run.mjs';
import { assertPublicSourcePath, SOURCE_ENTRIES } from './lib/source-archive.mjs';
import { isSandboxReport } from './lib/sandbox.mjs';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('node scripts/test-sandbox.mjs [--scripts-only]\nWindows Sandbox 离线测试；工具清单：artifacts/sandbox/tools.json。');
  process.exit(0);
}
assert(process.platform === 'win32' && (args.length === 0 || args.length === 1 && args[0] === '--scripts-only'));
const scriptsOnly = args.length === 1;
const artifacts = join(PROJECT, 'artifacts'), base = join(artifacts, 'sandbox');
const id = randomUUID(), run = join(base, id), input = join(run, 'input'), output = join(run, 'output');
const save = (file, value) => writeFileSync(file, value, { flag: 'wx' });
function plain(directory) {
  assert(inside(PROJECT, directory) && samePath(realpathSync.native(directory), directory));
  for (let p = directory; !samePath(p, PROJECT); p = dirname(p)) {
    const stat = lstatSync(p);
    assert(stat.isDirectory() && !stat.isSymbolicLink(), '不允许映射链接或重定向目录。');
  }
}
function regular(file, maxBytes = Infinity) {
  const stat = lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= maxBytes, '只允许有界普通文件。');
}
const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const mappings = [], manifest = [];
function mapDirectory(host, folder, readOnly) {
  plain(host);
  mappings.push(`<MappedFolder><HostFolder>${xml(host)}</HostFolder><SandboxFolder>C:\\${folder}</SandboxFolder><ReadOnly>${readOnly}</ReadOnly></MappedFolder>`);
}

// 工具目录只读复用，不把整个项目、artifacts 或用户目录映射给来宾。
plain(base);
const tools = join(base, 'tools.json');
regular(tools, 64 * 1024);
const required = new Set(['node.exe', 'VCRUNTIME140.dll', 'git.tar', 'deps.tar']);
if (!scriptsOnly) for (const name of ['rust.tar', 'vc.tar', 'sdk.tar', 'registry.tar', 'MSVCP140.dll', 'VCRUNTIME140_1.dll', 'msedgedriver.exe', 'tauri-driver.exe', 'web.tar']) required.add(name);
for (const { directory, files } of JSON.parse(readFileSync(tools, 'utf8'))) {
  const host = resolve(artifacts, directory), folder = `QGKit${mappings.length}`;
  assert(inside(artifacts, host) && !samePath(base, host) && !inside(host, base) && !inside(base, host));
  const selected = Object.keys(files).filter(name => required.has(name));
  if (!selected.length) continue;
  plain(host);
  for (const file of readdirSync(host)) { assert(file.toLowerCase() !== '.git'); regular(join(host, file)); }
  for (const name of selected) {
    assert(/^[a-f0-9]{64}$/.test(files[name]));
    regular(join(host, name));
    manifest.push({ folder, name, sha256: files[name] });
    required.delete(name);
  }
  mapDirectory(host, folder, true);
}
assert.equal(required.size, 0, `缺少离线工具：${[...required].join(', ')}`);

const git = args => execFileSync('git', args, { cwd: PROJECT, encoding: 'utf8', windowsHide: true });
const names = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_ENTRIES])
  .split('\0').filter(name => name && lstatSync(join(PROJECT, name), { throwIfNoEntry: false }));
const source = names.map(name => {
  assertPublicSourcePath(name);
  const file = join(PROJECT, name);
  assert(samePath(realpathSync.native(file), file));
  regular(file, 8 * 1024 * 1024);
  return { name, sha256: sha256(readFileSync(file)) };
});
assert(names.includes('scripts/lib/sandbox.mjs') && names.includes('scripts/lib/sandbox-guest.ps1'));
mkdirSync(run); mkdirSync(input); mkdirSync(output);
mapDirectory(input, 'QGInput', true);
mapDirectory(output, 'QGOutput', false);
const list = join(run, 'source.lst'), archive = join(input, 'project.tar');
save(list, names.join('\n') + '\n');
execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-cf', archive, '-C', PROJECT, '-T', list], { windowsHide: true });
assert(source.every(item => sha256(readFileSync(join(PROJECT, item.name))) === item.sha256), '准备期间源码已变动。');
manifest.push({ folder: 'QGInput', name: 'project.tar', sha256: sha256(readFileSync(archive)) });
const inputs = JSON.stringify(manifest);
save(join(input, 'inputs.json'), inputs);
copyFileSync(join(PROJECT, 'scripts/lib/sandbox-guest.ps1'), join(input, 'run.ps1'));
const config = join(run, 'run.wsb');
save(config, `<Configuration>
  <Networking>Disable</Networking><ClipboardRedirection>Disable</ClipboardRedirection>
  <VGpu>Disable</VGpu><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection>
  <MemoryInMB>${scriptsOnly ? 4096 : 8192}</MemoryInMB>
  <MappedFolders>${mappings.join('\n')}</MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\QGInput\\run.ps1 -RunId ${id} -ManifestHash ${sha256(inputs)}${scriptsOnly ? ' -ScriptsOnly' : ''}</Command></LogonCommand>
</Configuration>`);
console.log(`Windows Sandbox: ${id}`);
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
  $ErrorActionPreference='Stop'
  if (@(Get-Process -Name WindowsSandbox,WindowsSandboxClient,WindowsSandboxRemoteSession -ErrorAction SilentlyContinue).Count) {throw '已有沙箱运行，不干扰现有会话。'}
  $exe=Join-Path $env:SystemRoot 'System32/WindowsSandbox.exe'
  $sig=Get-AuthenticodeSignature $exe
  if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation' -or (Get-FileHash $env:QG_CONFIG).Hash -ine $env:QG_CONFIG_HASH) {throw '请检查沙箱启动器签名和配置。'}
  $p=Start-Process -FilePath $exe -ArgumentList ('"'+$env:QG_CONFIG+'"') -PassThru -WindowStyle Minimized
  $clock=[Diagnostics.Stopwatch]::StartNew()
  while (!(Test-Path -LiteralPath $env:QG_DONE)) {
    if ($clock.Elapsed.TotalSeconds -gt 1200 -or ($p.HasExited -and $p.ExitCode -ne 0)) {throw '未收到来宾报告，停止验证。'}
    Start-Sleep -Milliseconds 1000
  }
  if (!$p.WaitForExit(45000)) {throw '来宾尚未退出，不读取未完成的输出。'}
`], { env: { ...process.env, QG_CONFIG: config, QG_CONFIG_HASH: sha256(readFileSync(config)), QG_DONE: join(output, 'done.json') }, windowsHide: true });

// 宿主不执行来宾文件，不使用报告内的路径，只读取预期的一级文件。
plain(output);
const receipts = readdirSync(output).map(name => {
  assert(isSandboxReport(name), `未授权的回传项：${name}`);
  const file = join(output, name);
  regular(file, 32 * 1024 * 1024);
  return { name, sha256: sha256(readFileSync(file)) };
});
const result = JSON.parse(readFileSync(join(output, 'done.json'), 'utf8'));
assert.equal(result.id, id);
save(join(run, 'receipts.json'), JSON.stringify({ id, source: sha256(JSON.stringify(source)), reports: receipts }, null, 2));
console.log(JSON.stringify({ id, status: result.status, stage: result.stage, reports: receipts.map(item => item.name) }));
if (result.status !== 'passed') process.exitCode = 1;
else {
  const expected = ['done.json', 'scripts.json'];
  if (!scriptsOnly) expected.push('frontend.json', 'graph-report.json', 'rust-integration.json', 'rust-integration.log', 'rust-unit.json', 'rust-unit.log');
  assert.deepEqual(receipts.map(item => item.name).sort(), expected.sort(), '缺少完整回归所需的报告。');
}
