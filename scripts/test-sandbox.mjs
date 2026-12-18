#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PROJECT, inside, samePath, sha256 } from './lib/run.mjs';
import { assertPublicSourcePath, SOURCE_ENTRIES } from './lib/source-archive.mjs';
import { comparisonInput } from './retention.mjs';
import { plain, regular, git, workingFiles } from './lib/validation-source.mjs';
import { validationPlan, matchesInput, validateInputFiles, logicChecks } from './lib/validation-plan.mjs';
import { baseline, tree, checkSource } from './lib/guest-source.mjs';
import { reportLimit, isSandboxReport, checkReportSet, verifyReports } from './lib/sandbox.mjs';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('npm run check:diagnose -- logic|scripts|integration|desktop|ux|performance|installation [--root-cause <根因> --fix <修复>]');
  console.log('npm run check:release 仅最终单轮完整验收。无参数和未知专项不会启动全量。');
  process.exit(0);
}
const plan = validationPlan(args);
const { scope, mode, cause } = plan;
const scriptsOnly = scope === 'scripts';
if (!plan.instance) {
  for (const params of logicChecks) execFileSync(process.execPath, params, { cwd: PROJECT, stdio: 'inherit', windowsHide: true });
  process.exit(0);
}
assert.equal(process.platform, 'win32');
const { assertFinalAllowed, recordOutcome, validateCause } = await import('./lib/failure-gate.mjs');
if (cause) validateCause(cause);
const artifacts = join(PROJECT, 'artifacts'), base = join(artifacts, 'sandbox');
const id = randomUUID(), run = join(base, id), output = join(run, 'output');
const save = (file, value) => writeFileSync(file, value, { flag: 'wx' });
const kits = {}, manifest = [];
// 保留既有输入和收据协议；工具位置只传给本轮子进程，不写入公开证据。
plain(base);
const source = workingFiles(), sourceHash = sha256(JSON.stringify(source));
if (scope === 'final') {
  await assertFinalAllowed(sourceHash);
  const proof = join(base, 'l2', sourceHash + '.json');
  assert(lstatSync(proof, { throwIfNoEntry: false }), '当前源码尚无 L2 通过记录，请先执行 npm run check:dev');
  plain(join(base, 'l2')); regular(proof, 1024);
  assert.deepEqual(JSON.parse(readFileSync(proof, 'utf8')), { level: 'dev', status: 'passed', source: sourceHash });
}
const tools = join(base, 'tools.json');
regular(tools, 64 * 1024);
const required = new Set(['node.exe', 'VCRUNTIME140.dll', 'git.tar', 'deps.tar']);
if (!scriptsOnly) for (const name of ['rust.tar', 'vc.tar', 'sdk.tar', 'registry.tar', 'MSVCP140.dll', 'VCRUNTIME140_1.dll']) required.add(name);
if (!scriptsOnly && scope !== 'integration') for (const name of ['msedgedriver.exe', 'tauri-driver.exe', 'web.tar']) required.add(name);
if (plan.install) for (const name of ['nsis.tar', 'QGitGraph_0.2.2_x64-setup.exe']) required.add(name);
for (const { directory, files } of JSON.parse(readFileSync(tools, 'utf8'))) {
  const host = resolve(artifacts, directory), folder = `QGKit${Object.keys(kits).length}`;
  assert(inside(artifacts, host) && !samePath(base, host) && !inside(host, base) && !inside(base, host));
  const selected = Object.keys(files).filter(name => required.has(name));
  if (!selected.length) continue;
  plain(host);
  assert.deepEqual(readdirSync(host).sort(), selected.sort(), '工具映射必须为仅含已审核输入的专用目录。');
  for (const name of selected) {
    assert(/^[a-f0-9]{64}$/.test(files[name]));
    regular(join(host, name));
    const digest = createHash('sha256');
    for await (const bytes of createReadStream(join(host, name))) digest.update(bytes);
    assert.equal(digest.digest('hex'), files[name], `离线工具哈希不符：${name}`);
    if (name.endsWith('-setup.exe')) assert.equal(files[name], 'b53d44b5e7ec18558b9fda58ae66fcc030159ad787c16f86a896f656c5ef4ff5');
    manifest.push({ folder, name, sha256: files[name] });
    required.delete(name);
  }
  kits[folder] = host;
}
assert.equal(required.size, 0, `缺少离线工具：${[...required].join(', ')}`);

function baselineFiles() {
  assert.equal(git(['rev-parse', `${baseline}^{tree}`]).toString().trim(), tree);
  const entries = git(['ls-tree', '-r', '-z', baseline, '--', ...SOURCE_ENTRIES]).toString('utf8').split('\0').filter(Boolean).map(record => {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(record);
    assert(match, 'A 不允许链接或子模块。');
    return { name: assertPublicSourcePath(match[2]), oid: match[1] };
  });
  const data = git(['cat-file', '--batch'], entries.map(entry => entry.oid).join('\n') + '\n');
  let offset = 0;
  const files = entries.map(({ name, oid }) => {
    const end = data.indexOf(10, offset), header = data.toString('ascii', offset, end);
    const bytes = Number(header.split(' ')[2]);
    assert.equal(header, `${oid} blob ${bytes}`);
    offset = end + 1 + bytes;
    assert.equal(data[offset], 10);
    const digest = sha256(data.subarray(end + 1, offset)); offset++;
    return { name, bytes, sha256: digest };
  });
  assert.equal(offset, data.length);
  checkSource(files, true);
  return files;
}
const promoted = plan.compare ? await comparisonInput() : null;
const before = plan.compare ? (promoted?.files ?? baselineFiles()) : undefined;
if (promoted) {
  checkSource(before, false);
  for (const { name } of before) assertPublicSourcePath(name);
  assert.notEqual(sha256(JSON.stringify(before)), sha256(JSON.stringify(source)), '基线和候选源完全相同');
}
const beforeSource = before && sha256(JSON.stringify(before));
const wanted = { source: sourceHash, beforeSource, tools: [...manifest], promoted: !!promoted };
const runName = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// 只复用主控已签收且逐字节复核的宿主输入，不重用旧输出、来宾程序或运行目录。
function reusableInput() {
  for (const candidate of readdirSync(base).filter(name => runName.test(name))) {
    const dir = join(base, candidate), file = join(dir, 'receipts.json');
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    plain(dir); regular(file, 1024 * 1024);
    const prior = JSON.parse(readFileSync(file, 'utf8'));
    if (prior.id !== candidate || prior.source !== sourceHash || prior.beforeSource !== beforeSource || !prior.scope) continue;
    assert(runName.test(prior.inputId));
    const folder = join(base, prior.inputId, 'input'), list = join(folder, 'inputs.json');
    plain(folder); regular(list, 1024 * 1024);
    const bytes = readFileSync(list);
    assert.equal(sha256(bytes), prior.inputs, '复用输入清单已变化');
    const entries = JSON.parse(bytes);
    if (!matchesInput(wanted, prior, entries)) continue;
    const names = readdirSync(folder);
    if (!names.includes('project.tar') || before && !names.includes('before.tar')) continue;
    validateInputFiles(entries, names, name => {
      const file = join(folder, name); regular(file, 64 * 1024 * 1024);
      return sha256(readFileSync(file));
    });
    for (const [name, script] of [['run.ps1', 'sandbox-guest.ps1'], ['guest-source.mjs', 'guest-source.mjs']]) {
      assert.equal(entries.find(item => item.name === name).sha256, source.find(item => item.name === 'scripts/lib/' + script).sha256);
    }
    return { inputId: prior.inputId, entries };
  }
}
const reuse = reusableInput(), inputId = reuse?.inputId ?? id;
const input = join(base, inputId, 'input');
function addInput(name, bytes) {
  save(join(input, name), bytes);
  manifest.push({ folder: 'QGInput', name, sha256: sha256(bytes) });
}
mkdirSync(run); mkdirSync(output);
if (reuse) {
  manifest.push(...reuse.entries.filter(item => item.folder === 'QGInput'));
} else {
  mkdirSync(input);
  if (before) {
    addInput('before.json', JSON.stringify(before));
    if (promoted) addInput('promoted.sha256', sha256(JSON.stringify(before)));
    addInput('before.tar', promoted?.bytes ?? git(['archive', '--format=tar', baseline, '--', ...SOURCE_ENTRIES]));
  }
  const list = join(run, 'source.lst'), archive = join(input, 'project.tar');
  addInput('project.json', JSON.stringify(source));
  save(list, source.map(item => item.name).join('\n') + '\n');
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-cf', archive, '-C', PROJECT, '-T', list], { windowsHide: true });
  manifest.push({ folder: 'QGInput', name: 'project.tar', sha256: sha256(readFileSync(archive)) });
  for (const [name, script] of [['run.ps1', 'sandbox-guest.ps1'], ['guest-source.mjs', 'guest-source.mjs']]) {
    const file = `scripts/lib/${script}`, bytes = readFileSync(join(PROJECT, file));
    assert.equal(sha256(bytes), source.find(item => item.name === file)?.sha256);
    addInput(name, bytes);
  }
  save(join(input, 'inputs.json'), JSON.stringify(manifest));
}
assert.deepEqual(workingFiles(), source, '准备期间源码已变动。');
const inputs = JSON.stringify(manifest);
assert.equal(sha256(readFileSync(join(input, 'inputs.json'))), sha256(inputs));
const bootstrap = join(input, 'run.ps1');
assert.equal(sha256(readFileSync(bootstrap)), manifest.find(item => item.name === 'run.ps1').sha256);
const work = join(run, 'work');
console.log(JSON.stringify({ id, mode, scope, inputId, source: sourceHash, reused: !!reuse, environment: 'local' }));
// 不继承 Git 重定向、运行时覆盖、凭据或 Node 启动钩子。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|SystemDrive|WINDIR|ComSpec|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|PATHEXT|ProgramData|ProgramFiles|ProgramFiles[(]x86[)]|ProgramW6432|USERPROFILE|USERNAME|LOCALAPPDATA|APPDATA|TEMP|TMP|PUBLIC|ALLUSERSPROFILE)$/i.test(key)));
const system = join(process.env.SystemRoot, 'System32');
const powershell = join(system, 'WindowsPowerShell/v1.0');
execFileSync(join(powershell, 'powershell.exe'), ['-NoProfile','-NonInteractive','-File',bootstrap,
  '-RunId', id, '-ManifestHash', sha256(inputs), '-Scope', scope], { windowsHide: true, stdio: 'inherit',
  env: { ...env, PATH: [system, process.env.SystemRoot, powershell, join(system,'Wbem')].join(';'),
    QG_LOCAL_WORK: work, QG_LOCAL_INPUT: input, QG_LOCAL_KITS: JSON.stringify(kits), QG_SANDBOX_RUN_ID: id } });
assert.deepEqual(workingFiles(), source, '运行期间来源变化，不签收');

// 只读取预期的一级文件，不执行回传内容。
plain(output);
const reports = new Map();
for (const name of readdirSync(output)) {
  assert(isSandboxReport(name), '未授权的回传项。');
  const file = join(output, name);
  regular(file, reportLimit(name));
  reports.set(name, readFileSync(file));
}
const result = JSON.parse(reports.get('done.json').toString('utf8'));
assert.equal(result.id, id);
assert.equal(result.inputs, sha256(inputs));
assert.equal(result.mode, mode); assert.equal(result.scope, scope);
const context = { id, inputId, mode, scope, source: sourceHash,
  beforeSource, inputs: sha256(inputs), binary: result.binary, before: result.before, installer: result.installer };
checkReportSet([...reports.keys()], scope, result.status);
await verifyReports(reports, context, result.status);
const receipts = [...reports].map(([name, bytes]) => ({ name, sha256: sha256(bytes), bytes: bytes.length }));
const receipt = { ...context, status: result.status, stage: result.stage, reports: receipts,
  ...(cause ? { causeHash: sha256(JSON.stringify([cause.root.trim(), cause.fix.trim()])) } : {}) };
save(join(run, 'receipts.json'), JSON.stringify(receipt, null, 2));
await recordOutcome(receipt, result, cause);
console.log(JSON.stringify({ id, mode, scope, status: result.status, stage: result.stage, reports: receipts.map(item => item.name) }));
if (result.status !== 'passed') process.exitCode = result.status === 'blocked' ? 2 : 1;
