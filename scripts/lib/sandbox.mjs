import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { checkedLocalPaths, checkLocalDirectory, localPath } from './guest-source.mjs';
import { dirname, join, sep } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';

// 不输出异常原文、堆栈、参数、文件路径、仓库数据或 WebDriver 跟踪。
export function failureMarker(error) {
  const msg = String(error?.message ?? '');
  const category = /timed out|timeout/i.test(msg) ? 'timeout' : error?.code === 'ERR_ASSERTION' ? 'assertion'
    : /Selector must identify/.test(msg) ? 'selector' : /not interactable|intercepted/.test(msg) ? 'interaction'
      : /stale element/.test(msg) ? 'stale' : /session|driver/i.test(msg) ? 'driver' : 'other';
  const frames = [...String(error?.stack ?? '').replaceAll(String.fromCharCode(92), '/').matchAll(/[/](test-vue-desktop|desktop|ux-flow|ux-evidence|sandbox|benchmark-release|benchmark-stats|run|release)[.]mjs:([0-9]{1,4}):([0-9]{1,4})/g)];
  const loc = frames.find(frame => !['run', 'desktop'].includes(frame[1])) ?? frames[0];
  return [category, ...(loc ? loc.slice(1) : ['unknown', 0, 0])].join(':');
}

const message = 'Local L3 requires a directory in this run.';

export function assertFixtureDirectory(directory) {
  const paths = checkedLocalPaths(fileURLToPath(import.meta.url)), full = localPath(directory);
  assert(full.toLowerCase().startsWith(paths.work.toLowerCase() + sep), message);
  checkLocalDirectory(full, true);
  return paths;
}

const rustKinds = ['rust-unit', 'rust-integration'];
const integrationReports = ['frontend.json', ...rustKinds.flatMap(kind => [`${kind}.json`, `${kind}.log`])];
export const uxNames = Object.freeze(['dark', 'light'].flatMap(theme => Array.from({ length: 20 }, (_, i) => `ux-${String(i + 1).padStart(2, '0')}-${theme}.png`)));
const uxReports = ['ux-index.json', ...uxNames];
const scopedReports = {
  scripts: ['scripts.json'],
  integration: ['release-build.json', ...integrationReports],
  desktop: ['release-build.json', 'graph-report.json'],
  ux: ['release-build.json', 'graph-report.json', ...uxReports],
  performance: ['release-build.json', 'performance-report.json'],
  installation: ['release-build.json', 'installation-report.json'],
};
scopedReports.final = [...new Set(Object.values(scopedReports).flat())];
const compareBuilds = scope => scope === 'performance' || scope === 'final';
const toolSteps = ['version', 'compiler', 'git-version', 'node-version'];
export const isSandboxReport = name => name === 'done.json' || scopedReports.final.includes(name);
export const reportLimit = name => (uxNames.includes(name) ? 8 : ['ux-index.json', 'release-build.json', 'installation-report.json', 'done.json'].includes(name) ? 1 : 32) * 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const parse = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const releaseArgs = Object.freeze(['build', '--release', '--locked', '--offline', '--manifest-path', 'src-tauri/Cargo.toml', '--bin', 'qgitgraph', '--features', 'tauri/custom-protocol']);

function requiredReports(scope) {
  assert(typeof scope === 'string' && Object.hasOwn(scopedReports, scope), 'Unknown sandbox scope');
  return scopedReports[scope];
}

export function checkReportSet(names, scope, status) {
  const required = requiredReports(scope);
  assert(['passed', 'failed', 'blocked'].includes(status));
  assert(Array.isArray(names) && names.includes('done.json') && new Set(names).size === names.length);
  assert(names.every(name => name === 'done.json' || required.includes(name)), 'Unexpected report for sandbox scope');
  if (status === 'passed') assert.equal(names.length, required.length + 1, 'Incomplete report set');
  if (names.length > 1 && scope !== 'scripts') assert(names.includes('release-build.json'), 'Missing release build');
  for (const kind of rustKinds) assert.equal(names.includes(`${kind}.json`), names.includes(`${kind}.log`), 'Unpaired Rust evidence');
  if (uxReports.some(name => names.includes(name))) assert([...uxReports, 'graph-report.json'].every(name => names.includes(name)), 'Partial UX export');
}

function checkContext(context, status) {
  const { id, mode, scope, binary, before, beforeSource, installer } = context;
  const required = requiredReports(scope);
  assert.equal(mode, scope === 'final' ? 'release' : 'diagnostic');
  assert(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id));
  assert(hash(context.inputs) && hash(context.source));
  if (context.status !== undefined) assert.equal(context.status, status);
  if (compareBuilds(scope)) assert(hash(beforeSource) && beforeSource !== context.source);
  else assert.equal(beforeSource, undefined);
  for (const [value, applicable] of [[binary, scope !== 'scripts'], [before, compareBuilds(scope)], [installer, required.includes('installation-report.json')]]) {
    if (!applicable) assert.equal(value, undefined);
    else if (status === 'passed' || value !== undefined) assert(hash(value));
  }
  if (before !== undefined) assert.notEqual(before, binary);
  return { mode, scope, runId: id };
}

export function checkBuild(build, context) {
  assert(requiredReports(context.scope).includes('release-build.json'));
  assert.equal(build.runId, context.id);
  const sources = [['binary', context.source]];
  if (compareBuilds(context.scope)) {
    assert(context.binary !== context.before && context.source !== context.beforeSource, 'A and B must be distinct');
    sources.push(['before', context.beforeSource]);
  } else assert(build.before === undefined && context.before === undefined && context.beforeSource === undefined);
  assert(hash(context.inputs) && build.inputs === context.inputs);
  assert.deepEqual(build.args, releaseArgs);
  for (const [key, source] of sources) {
    const exe = build[key];
    assert(hash(source) && exe.source === source && hash(context[key]) && exe.sha256 === context[key]);
    assert(Number.isSafeInteger(exe.bytes) && exe.bytes > 0 && Number.isFinite(exe.modified) && exe.modified > 0);
  }
}

// Only WebDriver RGB/RGBA PNG, not an arbitrary file with a PNG signature.
export function checkFrame(bytes, entry) {
  assert(bytes.length <= reportLimit(entry.name) && bytes.length === entry.bytes && digest(bytes) === entry.sha256);
  assert(bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
  const chunks = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset), end = offset + 8 + length;
    assert(end + 4 <= bytes.length && crc32(bytes.subarray(offset + 4, end)) === bytes.readUInt32BE(end));
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (offset === 8) {
      assert(type === 'IHDR' && length === 13 && bytes[24] === 8 && [2, 6].includes(bytes[25]) && bytes.readUIntBE(26, 3) === 0);
      assert.equal(bytes.readUInt32BE(16), entry.width); assert.equal(bytes.readUInt32BE(20), entry.height);
      assert(entry.width >= 1200 && entry.width <= 2560 && entry.height >= 650 && entry.height <= 1600);
    } else if (type === 'IDAT') chunks.push(bytes.subarray(offset + 8, end));
    else if (type === 'IEND') {
      assert(length === 0 && end + 4 === bytes.length && chunks.length > 0);
      const stride = 1 + entry.width * (bytes[25] === 2 ? 3 : 4), size = stride * entry.height;
      const data = Buffer.concat(chunks), frame = inflateSync(data, { maxOutputLength: size, info: true });
      assert(frame.buffer.length === size && frame.engine.bytesWritten === data.length);
      for (let i = 0; i < size; i += stride) assert(frame.buffer[i] <= 4);
      return;
    } else assert(!chunks.length && ((type === 'sRGB' && length === 1) || (type === 'gAMA' && length === 4) || (type === 'cHRM' && length === 32)), 'Unexpected PNG data');
    offset = end + 4;
  }
  assert.fail('Incomplete PNG');
}

export function checkBindings(report, context, compare = false) {
  assert.equal(report.runId, context.id);
  assert(hash(context.binary) && report.binary?.sha256 === context.binary, 'Wrong candidate');
  if (compare) assert(hash(context.before) && report.before?.sha256 === context.before, 'Wrong baseline');
  assert(['passed', 'failed', 'blocked'].includes(report.status));
}

export function checkInstallation(data) {
  assert.equal(data.kind, 'installer');
  if (data.status !== 'passed') return;
  assert(hash(data.installer?.sha256) && data.cleanup === 'passed');
  assert.deepEqual(data.results.map(item => item.label), ['fresh', 'upgrade']);
  for (const item of data.results) {
    assert(item.status === 'passed' && item.installed === data.binary.sha256 && Number.isSafeInteger(item.shortcuts) && item.shortcuts >= 1 && item.registration === true && item.ui === true && item.uninstalled === true);
    if (item.label === 'upgrade') assert(item.from === '0.2.2' && hash(item.configBefore) && item.configBefore === item.configAfter && item.preferences === true);
  }
}

function expectedSteps(scope) {
  const steps = ['source-project-source', 'source-project-deps'];
  if (scope === 'scripts') return [...steps, 'scripts'];
  const compare = compareBuilds(scope);
  if (compare) steps.push('source-before-source', 'source-before-deps');
  steps.push(...toolSteps);
  if (compare) steps.push('types-before', 'vite-before', 'notices-before', 'release-before', 'source-before-built');
  steps.push('types-binary', 'vite-binary', 'notices-binary', 'release-binary', 'source-project-built');
  if (scope === 'final' || scope === 'integration') steps.push('vitest', ...(scope === 'final' ? ['scripts'] : []), 'rust-tests', 'ipc-contract', 'rustfmt', 'clippy');
  if (['desktop', 'ux', 'final'].includes(scope)) steps.push('desktop');
  if (compare) steps.push('performance');
  // SourceCheck runs once after compilation and again after exercising the program.
  steps.push('source-project-built');
  if (compare) steps.push('source-before-built');
  return steps;
}

// The guest writes done last, after export and process checks. Never accept just the payload on the host.
export async function verifyReports(reports, context, status) {
  const validation = checkContext(context, status);
  const { scope } = context;
  checkReportSet([...reports.keys()], scope, status);
  const done = parse(reports.get('done.json'));
  for (const key of ['id', 'mode', 'scope', 'inputs', 'binary', 'before', 'installer']) assert.equal(done[key], context[key], `Mismatched ${key}`);
  assert.equal(done.source, 'automated-test'); assert.equal(done.status, status);
  if (context.stage !== undefined) assert.equal(done.stage, context.stage);
  const steps = expectedSteps(scope), passed = status === 'passed';
  assert(Array.isArray(done.results) && done.results.length <= steps.length);
  for (const [i, result] of done.results.entries()) {
    assert.equal(result.name, steps[i], `Expected ${steps[i]}`);
    if (passed || i < done.results.length - 1) assert.equal(result.exit, 0, `Missing successful ${steps[i]}`);
  }
  if (passed) {
    assert.equal(done.results.length, steps.length, 'Incomplete sandbox steps');
    assert.equal(done.stage, scope === 'final' ? 'installation' : scope === 'ux' ? 'desktop' : scope);
    assert(done.remainingProcesses === 0 && done.exportCode === 0 && done.exportStage === 'returned' && !done.exportError);
    if (reports.has('graph-report.json')) assert.equal(done.preDesktopProcesses, 0);
    if (reports.has('installation-report.json')) {
      assert.equal(done.evergreenCheck, 'Valid');
      assert(done.evergreenSetup === 'existing' && done.evergreenExit === undefined, 'Local verification cannot install a runtime');
      assert(done.existingProfile === false && done.elevated === false, 'Clean standard user required');
    }
    if (!['scripts', 'integration'].includes(scope)) assert(done.webSig === 'Valid' && done.edgeSig === 'Valid' && typeof done.version === 'string' && done.version.trim());
  }
  await verifyPayload(reports, context, status, validation);
}

// Check the envelope before reusing the program's own validators. Do not change the returned bytes or their source.
async function verifyPayload(reports, context, status, validation) {
  const passed = status === 'passed';
  const get = name => {
    const { validation: stamp, ...data } = parse(reports.get(name));
    assert.deepEqual(stamp, validation, `Unbound ${name}`);
    if (data.runId !== undefined) assert.equal(data.runId, context.id);
    if (data.source !== undefined) assert.equal(data.source, 'automated-test');
    if (passed && data.status !== undefined) assert.equal(data.status, 'passed');
    if (!compareBuilds(context.scope)) assert(data.before === undefined && data.beforeSource === undefined);
    return data;
  };
  if (reports.has('scripts.json')) {
    const counts = get('scripts.json');
    if (passed) assert(Number.isSafeInteger(counts.tests) && counts.tests > 0 && counts.pass === counts.tests && counts.fail === 0 && counts.skipped === 0);
  }
  if (!reports.has('release-build.json')) return;
  const build = get('release-build.json'); checkBuild(build, context);
  assert([build.os, ...toolSteps.map(name => build.tools[name])].every(value => typeof value === 'string' && value.trim()));
  const { validateReleaseReport, validateRustEvidence } = await import('./release.mjs');
  if (reports.has('frontend.json')) {
    const report = get('frontend.json');
    if (passed) {
      const frontend = validateReleaseReport(report, 'frontend');
      assert(frontend.pending === 0 && frontend.passed === frontend.total);
    }
  }
  for (const kind of rustKinds) {
    if (!reports.has(`${kind}.json`)) continue;
    const report = get(`${kind}.json`), log = reports.get(`${kind}.log`);
    assert.equal(report.kind, kind); assert.equal(report.log.path, `${kind}.log`); assert.equal(digest(log), report.log.sha256);
    if (passed) assert.equal(validateRustEvidence(report, log.toString('utf8')), validateReleaseReport(report, kind).passed);
  }
  const program = { binary: build.binary, binaryModifiedAt: build.binary.modified };
  if (reports.has('graph-report.json')) {
    const graph = get('graph-report.json');
    checkBindings(graph, context);
    assert(graph.kind === 'vue-desktop' && graph.source === 'automated-test' && graph.suite === 'full');
    assert.equal(graph.binary.bytes, build.binary.bytes);
    if (context.scope === 'desktop') assert.equal(graph.themes, undefined);
    if (passed || graph.status === 'passed' || reports.has('ux-index.json')) {
      if (context.scope !== 'desktop') {
        assert(reports.has('ux-index.json'));
        assert.deepEqual(graph.themes, ['dark', 'light'].map(theme => ({ theme, status: 'passed' })));
      }
      validateReleaseReport(graph, 'vue-desktop', program);
    }
  }
  if (reports.has('performance-report.json')) {
    const report = get('performance-report.json');
    checkBindings(report, context, true);
    assert(report.kind === 'benchmark-release' && report.source === 'automated-test');
    assert.equal(report.before.bytes, build.before.bytes); assert.equal(report.binary.bytes, build.binary.bytes);
    if (report.status === 'passed') {
      assert(Date.parse(report.startedAt) >= Math.max(build.before.modified, build.binary.modified) - 1000);
      await checkPerformance(report);
    }
  }
  if (reports.has('installation-report.json')) {
    const report = get('installation-report.json');
    checkBindings(report, context);
    assert.equal(report.source, 'automated-test'); assert.equal(report.installer?.sha256, context.installer);
    checkInstallation(report);
    if (report.status === 'passed') {
      assert.equal(report.evergreenCheck, 'Valid');
      assert.equal(report.wizard?.completed, true);
      assert.equal(report.wizard.installer, context.installer);
      assert.equal(report.reinstall?.preserved, true);
      assert.equal(report.reinstall.uninstalled, true);
      assert.deepEqual(report.normalLaunch?.map(entry => entry.phase), ['fresh', 'upgrade', 'reinstall']);
      const previous = report.previousLaunch;
      assert(previous?.phase === 'previous' && previous.binary === 'c6df936601ae2464cfbae0383cf4762f65f6c4b02d553c7e036c4ea7fd496259');
      for (const entry of [previous, ...report.normalLaunch]) {
        assert((entry === previous || entry.binary === context.binary) && entry.shortcut === true && entry.driver === false && entry.profileOverride === false);
        assert(hash(entry.runtime) && entry.runtimeVerified === true && entry.preferencesRestored === true && entry.trusted === false);
      }
      validateReleaseReport(report, 'installer', { ...program, installer: { sha256: context.installer } });
    }
  }
  if (reports.has('ux-index.json')) {
    const index = get('ux-index.json'); checkBindings(index, context);
    const { uxIndex } = await import('./ux-evidence.mjs');
    const entries = index.files.map(({ name, sha256, width, height, bytes }) => ({ name, sha256, width, height, bytes }));
    assert.deepEqual(index, uxIndex(context.id, context.binary, entries));
    for (const file of index.files) checkFrame(reports.get(file.name), file);
  }
}

export async function checkPerformance(report) {
  const { compareRound, verdict, COUNT } = await import('./benchmark-stats.mjs');
  assert(report.kind === 'benchmark-release' && report.source === 'automated-test' && report.integrity === 'passed' && report.cleanup === 'passed');
  assert(hash(report.fixture?.sha256) && report.before.sha256 !== report.binary.sha256);
  assert([1, 2].includes(report.rounds.length));
  const summaries = report.rounds.map((round, i) => {
    assert(round.number === i + 1 && round.rows.length === COUNT * 4);
    const summary = compareRound(round.rows);
    assert.deepEqual(summary, round.summary);
    for (const key of ['before', 'binary']) {
      const { idle, scroll, input } = round.resources[key];
      assert(Number.isSafeInteger(idle.count) && idle.count >= 2 && Number.isFinite(idle.windowMs) && idle.windowMs >= 60000);
      assert(Number.isFinite(idle.oneCoreCpuPercent) && idle.oneCoreCpuPercent >= 0 && idle.privateBytes.p50 > 0 && idle.privateBytes.p95 >= idle.privateBytes.p50);
      for (const sample of [scroll, input]) assert(sample.count > 0 && sample.count === sample.samplesMs.length && sample.windowMs > 0 && sample.samplesMs.every(ms => Number.isFinite(ms) && ms >= 0));
    }
    return summary;
  });
  assert.equal(summaries.length, verdict(summaries[0]) === 'retest' ? 2 : 1);
  assert.equal(verdict(...summaries), 'passed');
}

// The single-theme desktop runner also records raw observations, paths and exception details.
function redactGraph(data) {
  assert.equal(data.kind, 'vue-desktop');
  for (const result of data.results) delete result.observed;
  for (const item of [data, data.integrity, ...data.results]) {
    for (const key of ['error', 'captureError']) if (item?.[key]) item[key] = failureMarker(item[key]);
  }
  if (data.binary) delete data.binary.path;
  delete data.processes;
  if (data.cleanup?.stopped) data.cleanup.stopped = data.cleanup.stopped.length;
  if (data.status !== 'passed') {
    for (const key of ['remaining', 'errors']) if (data.cleanup?.[key]) data.cleanup[key] = data.cleanup[key].length;
    if (data.cleanupErrors) data.cleanupErrors = data.cleanupErrors.length;
  }
}

// The guest can stamp raw reports once, never re-label a previously exported report.
export async function prepareReports(raw, context) {
  const validation = checkContext(context, context.status);
  checkReportSet([...raw.keys(), 'done.json'], context.scope, context.status);
  const reports = new Map(raw);
  for (const [name, bytes] of raw) {
    if (!name.endsWith('.json')) continue;
    const data = parse(bytes);
    assert(data && typeof data === 'object' && !Array.isArray(data) && !Object.hasOwn(data, 'validation'), 'Expected original report');
    if (name === 'graph-report.json') redactGraph(data);
    data.validation = validation;
    const marked = Buffer.from(JSON.stringify(data));
    assert(marked.length <= reportLimit(name));
    reports.set(name, marked);
  }
  await verifyPayload(reports, context, context.status, validation);
  return reports;
}

// Only the real reports directory can export to output. Boundary tests copy entirely within tmp.
export function reportInputs({ work, src, tmp, output }, source, target) {
  const from = localPath(source).toLowerCase(), to = localPath(target).toLowerCase();
  if (from.startsWith(tmp.toLowerCase() + sep) && to.startsWith(tmp.toLowerCase() + sep)) return {};
  assert(from === join(work, 'reports').toLowerCase() && to === output.toLowerCase(), message);
  const inputs = { 'graph-report.json': join(src, 'artifacts/graph/report.json'),
    'performance-report.json': join(src, 'artifacts/performance/performance-report.json') };
  for (const kind of rustKinds) for (const ext of ['json', 'log']) {
    const name = `${kind}.${ext}`;
    inputs[name] = join(source, 'rust', name);
  }
  return inputs;
}

// 只读取固定的一级文件名。Rust 发行验证还要求与报告摘要一致的原始命令日志。
export async function collectReports(source, target, inputs, context) {
  const paths = assertFixtureDirectory(source);
  assert.equal(context.id, process.env.QG_SANDBOX_RUN_ID);
  const fixed = reportInputs(paths, source, target);
  assert.deepEqual(inputs, fixed, message);
  checkLocalDirectory(source); checkLocalDirectory(target);
  const dest = await lstat(target);
  assert(dest.isDirectory() && !dest.isSymbolicLink() && (await readdir(target)).length === 0, 'Expected empty report directory without links.');

  const selected = new Map(), required = requiredReports(context.scope);
  const pathFor = name => fixed[name] ?? join(source, name);
  async function check(name, file = pathFor(name)) {
    checkLocalDirectory(dirname(file));
    const info = await lstat(file);
    assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= reportLimit(name) && realpathSync.native(file).toLowerCase() === file.toLowerCase(), 'Invalid report file or link.');
    const bytes = await readFile(file);
    assert.equal(bytes.length, info.size);
    selected.set(name, bytes);
  }
  for (const name of required) {
    if (uxReports.includes(name)) continue;
    checkLocalDirectory(dirname(pathFor(name)), true);
    if (!lstatSync(pathFor(name), { throwIfNoEntry: false })) continue;
    await check(name);
  }
  if (required.includes('ux-index.json') && selected.has('graph-report.json') && parse(selected.get('graph-report.json')).status === 'passed') {
    const ux = join(dirname(pathFor('graph-report.json')), 'ux');
    assertFixtureDirectory(ux);
    assert.deepEqual((await readdir(ux)).sort(), [...uxReports].sort(), 'Unexpected/partial UX directory');
    for (const name of uxReports) await check(name, join(ux, name));
  }
  const reports = await prepareReports(selected, context);
  checkLocalDirectory(target);
  for (const [name, bytes] of reports) await writeFile(join(target, name), bytes, { flag: 'wx' });
}
