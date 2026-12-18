#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, statfs, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { PROJECT, isMain, parseArgs, samePath, sha256 } from './lib/run.mjs';
import { advance, classify, isDigest, retentionInputs, validateApproval } from './lib/retention.mjs';

const root = join(PROJECT, 'artifacts');
const guid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const encode = value => JSON.stringify(value, null, 2);
const local = path => relative(PROJECT, path).split(sep).join('/');
const missing = async path => lstat(path).then(() => false, error => { if (error.code !== 'ENOENT') throw error; return true; });
async function inspect(path, directory = false) {
  const stat = await lstat(path, { bigint: true });
  assert(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n), '拒绝链接或非普通文件：' + local(path));
  assert(samePath(path, await realpath(path)), '链接路径：' + local(path));
  return stat;
}
async function digest(path) {
  await inspect(path);
  const h = createHash('sha256');
  for await (const bytes of createReadStream(path)) h.update(bytes);
  return h.digest('hex');
}
async function read(path) {
  assert((await inspect(path)).size <= 8388608n);
  return JSON.parse(await readFile(path, 'utf8'));
}
async function entries(name) {
  const path = join(root, name);
  if (await missing(path)) return [];
  await inspect(path, true);
  return (await readdir(path)).sort();
}
async function save(file, value) { await writeFile(file, encode(value), { flag: 'wx' }); }

// 仅为新建的开发构建目录签发清单。失败、陌生文件或缺少清单时不回收。
const buildPath = key => /^dist\/(index\.html|assets\/[a-zA-Z0-9_.-]+\.(css|js|woff2|svg|png))$/.test(key);
export async function recordBuild(id) {
  assert(guid.test(id));
  const dir = join(root, 'checks', id);
  const files = [];
  for (const name of ['dist', 'dist/assets']) {
    const path = join(dir, name); await inspect(path, true);
    for (const file of (await readdir(path)).sort()) {
      if (name === 'dist' && file === 'assets') continue;
      const key = name + '/' + file;
      assert(buildPath(key), '陌生构建文件：' + key);
      files.push({ key, sha256: await digest(join(dir, key)) });
    }
  }
  await save(join(dir, 'build.json'), { id, files });
}
export async function verifiedRun(id, expectedHash) {
  assert(guid.test(id));
  const dir = join(root, 'sandbox', id);
  for (const name of ['', 'output']) await inspect(join(dir, name), true);
  const file = join(dir, 'receipts.json');
  assert(isDigest(expectedHash) && await digest(file) === expectedHash, '收据哈希不匹配');
  const receipt = await read(file);
  assert(receipt.id === id && receipt.mode === 'release' && receipt.scope === 'final' && receipt.status === 'passed');
  assert(isDigest(receipt.binary) && isDigest(receipt.before));
  assert(guid.test(receipt.inputId));
  const input = join(root, 'sandbox', receipt.inputId, 'input');
  await inspect(input, true);
  const inputs = join(input, 'inputs.json');
  assert(isDigest(receipt.inputs) && receipt.inputs === await digest(inputs));
  const inputManifest = await read(inputs);
  for (const [name, pin] of [['before.json',receipt.beforeSource], ['project.json',receipt.source]]) {
    const file = join(input, name);
    assert(isDigest(pin) && pin === await digest(file));
    assert.equal(inputManifest.filter(item => item.folder === 'QGInput' && item.name === name && item.sha256 === pin).length, 1);
  }
  const reports = new Map();
  const { checkReportSet, reportLimit, verifyReports } = await import('./lib/sandbox.mjs');
  const names = receipt.reports.map(item => item.name);
  checkReportSet(names, 'final', 'passed');
  assert.deepEqual((await readdir(join(dir, 'output'))).sort(), [...names].sort(), '回传清单与实际文件不一致');
  for (const item of receipt.reports) {
    assert(/^[a-z0-9-]+\.(json|png|log)$/.test(item.name) && !reports.has(item.name));
    const path = join(dir, 'output', item.name);
    const stat = await inspect(path);
    assert(stat.size === BigInt(item.bytes) && stat.size <= BigInt(reportLimit(item.name)));
    const bytes = await readFile(path);
    assert.equal(sha256(bytes), item.sha256, '报告已变化：' + item.name);
    reports.set(item.name, bytes);
  }
  const done = JSON.parse(reports.get('done.json').toString('utf8').replace(/^﻿/, ''));
  assert.equal(done.status, 'passed');
  assert.equal(done.inputs, receipt.inputs);
  await verifyReports(reports, receipt, 'passed');
  const source = await readFile(join(input, 'project.json'));
  assert.equal(sha256(source), receipt.source);
  return { receipt, inputs: inputManifest, reports, files: JSON.parse(source) };
}

// 以不可覆盖的连续验收记录为准，不从文件时间或版本名推断基线。
async function history() {
  let active = [];
  const runs = [];
  for (const name of await entries('baselines')) {
    assert.equal(name, String(runs.length + 1).padStart(8, '0') + '.json', '基线记录缺失或异常');
    const record = await read(join(root, 'baselines', name));
    assert(record.visual === 'passed' && isDigest(record.receipt));
    const run = await verifiedRun(record.id, record.receipt);
    const next = advance(active, { ...run.receipt, checked: true, visual: record.visual });
    assert.notDeepEqual(next, active, '重复晋升');
    active = next; runs.push({ receipt: run.receipt, inputs: run.inputs });
  }
  return { active, runs };
}
async function promote(id, receiptHash, visual) {
  assert(visual, '须先实际完成全部关键截图视觉验收');
  const { active, runs } = await history();
  const { receipt, inputs } = await verifiedRun(id, receiptHash);
  for (const name of ['project.tar', 'before.tar', 'project.json', 'before.json']) {
    const item = inputs.find(entry => entry.folder === 'QGInput' && entry.name === name);
    assert(item && isDigest(item.sha256));
    assert.equal(await digest(join(root, 'sandbox', receipt.inputId, 'input', name)), item.sha256);
    if (name.endsWith('.json')) assert.equal(item.sha256, name.startsWith('before') ? receipt.beforeSource : receipt.source);
  }
  assert.notDeepEqual(advance(active, { ...receipt, checked: true, visual: 'passed' }), active);
  const path = join(root, 'baselines');
  if (await missing(path)) await mkdir(path);
  await inspect(path, true);
  await save(join(path, String(runs.length + 1).padStart(8, '0') + '.json'), { id, receipt: receiptHash, visual: 'passed' });
}
// 后续对比只使用上一有效节点的宿主输入，绝不读取来宾回传的可执行材料。
export async function comparisonInput() {
  const { active, runs } = await history();
  if (!runs.length) return null;
  const { receipt, inputs } = runs.at(-1);
  const dir = join(root, 'sandbox', receipt.inputId, 'input');
  const load = async name => {
    const pins = inputs.filter(item => item.folder === 'QGInput' && item.name === name);
    assert(pins.length === 1 && isDigest(pins[0].sha256));
    const path = join(dir, name);
    await inspect(path);
    const bytes = await readFile(path);
    assert.equal(sha256(bytes), pins[0].sha256, '复测材料已变化：' + name);
    return bytes;
  };
  const files = JSON.parse((await load('project.json')).toString('utf8'));
  assert.equal(sha256(JSON.stringify(files)), active.at(-1), '已验收来源与基线清单不符');
  return { files, bytes: await load('project.tar') };
}
function windows(action, files) {
  assert.equal(process.platform, 'win32');
  const output = execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-File', join(PROJECT, 'scripts/lib/retention-windows.ps1'), action],
    { input: JSON.stringify(files), encoding: 'utf8', cwd: PROJECT, windowsHide: true });
  return JSON.parse(output.trim());
}
const freeSpace = async () => { const stat = await statfs(root); return stat.bavail * stat.bsize; };
export async function preview() {
  if (await missing(root)) return { candidates: [], keep: [], paths: [], bytes: 0 };
  await inspect(root, true);
  const { active, runs } = await history();
  const candidates = [], keep = [], checked = new Set();
  const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', 'artifacts', 'release'], { cwd: PROJECT, encoding: 'utf8' }).split(String.fromCharCode(0)).map(s => s.toLowerCase()));
  const consider = async (file, hash, kind, sources = []) => {
    const path = local(file);
    if (await missing(file)) {
      assert(kind !== 'input' || !sources.some(source => active.includes(source)), '有效基线材料缺失：' + path);
      return;
    }
    let stat;
    try { stat = await inspect(file); } catch {
      keep.push({ path, reason: '无法验证文件身份或含链接' }); return;
    }
    const identity = stat.dev + ':' + stat.ino;
    const reason = classify({ kind, sources, owned: true, complete: true, tracked: tracked.has(path.toLowerCase()), shared: checked.has(identity), links: Number(stat.nlink), free: true, matched: isDigest(hash) && hash === await digest(file) }, active);
    checked.add(identity);
    const item = { path, sha256: hash, bytes: Number(stat.size), identity, changed: String(stat.ctimeNs) };
    if (reason === '候选') candidates.push(item); else keep.push({ ...item, reason });
  };
  for (const id of await entries('checks')) {
    if (!guid.test(id)) continue;
    const dir = join(root, 'checks', id);
    await inspect(dir, true);
    if (await missing(join(dir, 'build.json'))) { keep.push({ path: local(dir), reason: '缺少构建清单' }); continue; }
    const manifest = await read(join(dir, 'build.json'));
    assert.equal(manifest.id, id);
    for (const item of manifest.files) {
      assert(buildPath(item.key));
      await consider(join(dir, item.key), item.sha256, 'cache');
    }
  }
  const archives = retentionInputs(runs);
  const protectedInputs = new Set();
  for (const id of await entries('sandbox')) {
    if (!guid.test(id)) continue;
    const file = join(root, 'sandbox', id, 'receipts.json');
    if (await missing(file)) continue;
    const receipt = await read(file);
    if (receipt.status !== 'passed' || (receipt.mode === 'release' && !runs.some(r => r.receipt.id === id))) protectedInputs.add(receipt.inputId ?? id);
  }
  keep.push({ path: 'artifacts/sandbox/failure-gate/', reason: '连续失败与专项解除记录' });
  // 不得因为新副本占用、篡改或丢失而误删仅存的旧副本。
  for (const item of archives.filter(item => item.kind === 'input')) {
    assert.equal(await digest(join(root, 'sandbox', item.id, 'input', item.name)), item.sha256, '有效基线材料已变动');
  }
  for (const item of archives) {
    if (protectedInputs.has(item.id)) {
      keep.push({ path: 'artifacts/sandbox/' + item.id + '/input/' + item.name, reason: '仍被未解决运行引用' });
      continue;
    }
    await consider(join(root, 'sandbox', item.id, 'input', item.name), item.sha256, item.kind, item.sources);
  }
  for (const name of await entries('sandbox')) if (guid.test(name) && !runs.some(r => r.receipt.id === name)) keep.push({ path: 'artifacts/sandbox/' + name, reason: '非已验收基线，保留' });
  for (const name of await entries('')) if (!['sandbox', 'checks'].includes(name)) keep.push({ path: 'artifacts/' + name, reason: '保护或未登记' });
  keep.push({ path: 'release/', reason: '完整交付物，不依据日期推断发布状态' });
  const ready = candidates.length ? windows('Preview', candidates) : [];
  const eligible = candidates.filter(c => ready.includes(c.path));
  for (const item of candidates) if (!ready.includes(item.path)) keep.push({ ...item, reason: '占用或重解析点' });
  const hash = sha256(encode({ active, eligible, keep }));
  return { hash, active, paths: eligible.map(c => c.path), candidates: eligible, bytes: eligible.reduce((n, c) => n + c.bytes, 0), keep };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2), { values: ['promote', 'receipt', 'apply'], flags: ['visual-passed'] });
  assert(!args.apply || !args.promote);
  if (args.promote) await promote(args.promote, args.receipt, args['visual-passed']);
  const plan = await preview();
  if (args.apply) {
    validateApproval({ hash: args.apply, paths: plan.paths }, plan);
    const before = await freeSpace();
    const removed = windows('Apply', plan.candidates);
    assert.deepEqual(removed, plan.paths);
    for (const path of removed) assert(await missing(join(PROJECT, path)));
    const after = await preview();
    assert.deepEqual(plan.active, after.active);
    assert.deepEqual(plan.keep, after.keep, '保留项已变化，需要复核');
    console.log(encode({ removed, before, after: await freeSpace(), pending: after.paths }));
  } else console.log(encode(plan));
}
