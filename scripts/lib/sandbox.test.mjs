import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { checkSource } from './guest-source.mjs';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createRun, sha256 } from './run.mjs';
import * as sandbox from './sandbox.mjs';
import { assertFixtureDirectory, collectReports } from './sandbox.mjs';

async function temporary(work) {
  assertFixtureDirectory(tmpdir());
  const root = await mkdtemp(join(tmpdir(), 'qg-boundary-'));
  try { await work(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('fixture runs reject traversal before creating files', () => temporary(async root => {
  const target = `${root}/../${basename(root)}/test-should-not-start`;
  await assert.rejects(createRun(target, 'vue-desktop'), /Local L3/);
  await assert.rejects(access(target), { code: 'ENOENT' });
}));

test('fixture roots reject original sources, foreign runs and redirected parents', () => temporary(async root => {
  const { work, input, output } = assertFixtureDirectory(root);
  const run = process.env.QG_SANDBOX_RUN_ID;
  try {
    delete process.env.QG_SANDBOX_RUN_ID;
    assert.throws(() => assertFixtureDirectory(root), /Local L3/);
  } finally { process.env.QG_SANDBOX_RUN_ID = run; }
  const project = dirname(dirname(dirname(dirname(work))));
  for (const path of [work, project, input, output, `${work}/../work/tmp`, `${work}-other`, '//server/share/test']) {
    assert.throws(() => assertFixtureDirectory(path), /Local L3/);
  }
  const alias = join(root, 'alias'), actual = join(root, 'actual');
  await mkdir(actual); await symlink(actual, alias, 'junction');
  await assert.rejects(createRun(join(alias, 'never-created'), 'resources'), /Local L3/);
  assert.deepEqual(await readdir(actual), []);
}));

function guestBuild(scope) {
  const context = { id: process.env.QG_SANDBOX_RUN_ID, mode: 'diagnostic', scope, status: 'failed', inputs: '1'.repeat(64), source: '2'.repeat(64), binary: '3'.repeat(64) };
  const build = { runId: context.id, inputs: context.inputs, args: sandbox.releaseArgs, binary: { source: context.source, sha256: context.binary, bytes: 100, modified: 1 },
    os: 'Windows', tools: { version: 'cargo', compiler: 'rustc', 'git-version': 'git', 'node-version': 'node' } };
  return { context, build };
}

test('only explicitly named reports cross the boundary, never fixtures, snapshots or links', () => temporary(async root => {
  const source = join(root, 'reports'), target = join(root, 'out');
  const { context, build } = guestBuild('desktop');
  await mkdir(source); await mkdir(target);
  await mkdir(join(source, 'fixtures', 'repo', '.git'), { recursive: true });
  await writeFile(join(source, 'fixtures', 'repo', '.git', 'HEAD'), 'ref: refs/heads/main');
  for (const name of ['vue-fixtures.json','repository-after.json','state.json','process-ownership.json','input.tar','unexpected.log','screenshot.png','scripts.json']) await writeFile(join(source, name), '{}');
  await writeFile(join(source, 'release-build.json'), JSON.stringify(build));
  await writeFile(join(source, 'graph-report.json'), JSON.stringify({ kind: 'vue-desktop', runId: context.id, source: 'automated-test', suite: 'full', status: 'failed',
    binary: build.binary, results: [{ status: 'passed', observed: { diff: 'fixture text' } }] }));
  await collectReports(source, target, {}, context);
  assert.deepEqual((await readdir(target)).sort(), ['graph-report.json', 'release-build.json']);
  const graph = JSON.parse(await readFile(join(target, 'graph-report.json'), 'utf8'));
  assert.deepEqual(graph.results, [{ status: 'passed' }]);
  assert.deepEqual(graph.validation, { mode: 'diagnostic', scope: 'desktop', runId: context.id });
  await assert.rejects(collectReports(source, target, {}, context), /empty|EEXIST/);
  const alias = join(root, 'link'); await symlink(source, alias, 'junction');
  const second = join(root, 'empty'); await mkdir(second);
  await assert.rejects(collectReports(alias, second, {}, context), /Local L3|link/);
  assert.deepEqual(await readdir(second), []);
}));

test('refuses changed Rust logs before copying any report', () => temporary(async root => {
  const target = join(root, 'out'); await mkdir(target);
  const { context, build } = guestBuild('integration');
  await writeFile(join(root, 'release-build.json'), JSON.stringify(build));
  await writeFile(join(root, 'frontend.json'), '{}');
  await writeFile(join(root, 'rust-unit.json'), JSON.stringify({ kind: 'rust-unit', log: { path: 'rust-unit.log', sha256: '0'.repeat(64) } }));
  await writeFile(join(root, 'rust-unit.log'), 'changed');
  await assert.rejects(collectReports(root, target, {}, context), /equal/);
  assert.deepEqual(await readdir(target), []);
}));

test('pure: release boundary accepts only the fixed report set and exactly two themes', () => {
  const names = Array.from({ length: 20 }, (_, i) => ['dark', 'light'].map(theme => `ux-${String(i + 1).padStart(2, '0')}-${theme}.png`)).flat();
  for (const name of [...names, 'ux-index.json', 'performance-report.json', 'release-build.json', 'installation-report.json']) assert(sandbox.isSandboxReport(name), name);
  for (const name of ['ux-00-dark.png', 'ux-21-light.png', 'ux-1-dark.png', 'ux-02-light.png.zip', '../ux-02-light.png', 'ux/ux-02-light.png', 'trace.json', 'report.json', 'QGitGraph.exe', 'run.ps1']) assert(!sandbox.isSandboxReport(name), name);
  assert.deepEqual([...sandbox.uxNames].sort(), names.sort());
});

test('pure: only explicit scopes can authorize sandbox evidence, never legacy flags', () => {
  const scripts = ['scripts.json', 'done.json'];
  sandbox.checkReportSet(scripts, 'scripts', 'passed');
  for (const scope of [true, false, null, undefined, 'scripts-only', 'release', 'constructor', ['scripts']]) {
    assert.throws(() => sandbox.checkReportSet(['done.json'], scope, 'failed'));
  }
  assert.throws(() => sandbox.checkReportSet(scripts, 'final', 'passed'));
  assert.throws(() => sandbox.checkReportSet(['done.json', 'ux-03-light.png'], 'final', 'blocked'));
  assert.throws(() => sandbox.checkReportSet(['done.json', 'profile.json'], 'final', 'failed'));
  assert.throws(() => sandbox.checkReportSet(['done.json', 'performance-report.json'], 'scripts', 'failed'));
});

test('pure: release build binds both sources, release outputs, tools, flags and run', () => {
  const hash = c => c.repeat(64), id = '3f348906-32e2-4a6f-9e6a-122423fae232';
  const context = { id, mode: 'release', scope: 'final', inputs: hash('1'), source: hash('2'), beforeSource: hash('3'), binary: hash('4'), before: hash('5') };
  const build = { runId: id, inputs: context.inputs, args: [...sandbox.releaseArgs], before: { source: context.beforeSource, sha256: context.before, bytes: 100, modified: 1 }, binary: { source: context.source, sha256: context.binary, bytes: 101, modified: 2 } };
  sandbox.checkBuild(build, context);
  for (const patch of [{ runId: 'stale' }, { inputs: hash('7') }, { args: build.args.filter(v => v !== '--release') }, { args: [...build.args, '--features', 'host-tests'] }, { before: build.binary }, { binary: { ...build.binary, source: context.beforeSource } }]) assert.throws(() => sandbox.checkBuild({ ...build, ...patch }, context));
});

test('pure: refuse alternate sources, redirects and stale A fingerprints', () => {
  const files = ['package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json', 'vite.config.ts'].map(name => ({ name, bytes: 1, sha256: '0'.repeat(64) }));
  checkSource(files, false);
  assert.throws(() => checkSource(files, true), /A-01/);
  for (const name of ['.GiT/index', 'src/../a', 'src/a:stream', 'src/.git/config', 'src' + String.fromCharCode(92) + 'a', 'PACKAGE.json']) {
    assert.throws(() => checkSource([...files, { ...files[0], name }], false));
  }
});

test('pure: refuse stale, swapped or unbound UX and benchmark hashes', () => {
  const context = { id: 'run', before: 'a'.repeat(64), binary: 'b'.repeat(64) };
  const report = { runId: context.id, before: { sha256: context.before }, binary: { sha256: context.binary }, status: 'passed' };
  sandbox.checkBindings(report, context, true);
  for (const patch of [{ runId: 'old' }, { binary: report.before }, { before: report.binary }, { status: 'unmeasured' }]) {
    assert.throws(() => sandbox.checkBindings({ ...report, ...patch }, context, true));
  }
});

test('pure: PNG must decode, match dimensions, length, CRC and hash, with no extra data', () => {
  const width = 1200, height = 650, header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const chunk = (type, content = Buffer.alloc(0)) => {
    const bytes = Buffer.alloc(content.length + 12); bytes.writeUInt32BE(content.length); bytes.write(type, 4); content.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4); return bytes;
  };
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc(height * (3 * width + 1)))), chunk('IEND')]);
  const entry = bytes => ({ name: 'ux-01-dark.png', width, height, bytes: bytes.length, sha256: sha256(bytes) });
  sandbox.checkFrame(png, entry(png));
  for (const patch of [{ width: width + 1 }, { height: height - 1 }, { bytes: png.length - 1 }, { sha256: 'a'.repeat(64) }]) assert.throws(() => sandbox.checkFrame(png, { ...entry(png), ...patch }));
  const bad = Buffer.from(png); bad[50] ^= 1;
  for (const bytes of [bad, png.subarray(0, -12), Buffer.concat([png, Buffer.from('hidden')]), Buffer.concat([png.subarray(0, 33), chunk('tEXt'), png.subarray(33)])]) {
    assert.throws(() => sandbox.checkFrame(bytes, entry(bytes)));
  }
});

test('pure: an installer receipt needs both real lifecycles and unchanged synthetic config', () => {
  const hash = 'a'.repeat(64), fresh = { label: 'fresh', status: 'passed', installed: hash, shortcuts: 1, registration: true, ui: true, uninstalled: true };
  const upgrade = { ...fresh, label: 'upgrade', from: '0.2.2', configBefore: hash, configAfter: hash, preferences: true };
  const report = { kind: 'installer', status: 'passed', installer: { sha256: hash }, binary: { sha256: hash }, cleanup: 'passed', results: [fresh, upgrade] };
  sandbox.checkInstallation(report);
  for (const results of [[], [fresh], [fresh, { ...upgrade, configAfter: 'b'.repeat(64) }], [{ ...fresh, ui: false }, upgrade], [fresh, { ...upgrade, uninstalled: false }]]) {
    assert.throws(() => sandbox.checkInstallation({ ...report, results }));
  }
});

test('pure: recompute benchmark evidence; reject missing samples or fabricated summary', async () => {
  const { compareRound, STAGES } = await import('./benchmark-stats.mjs');
  const rows = ['before', 'binary'].flatMap(version => ['cold', 'warm'].flatMap(cache => Array.from({ length: 20 }, (_, index) => ({ version, cache, index, timings: Object.fromEntries(STAGES.map(key => [key, 100])) }))));
  const sample = { count: 1, samplesMs: [50], windowMs: 100 }, resources = { scroll: sample, input: sample, idle: { windowMs: 60000, count: 2, privateBytes: { p50: 100, p95: 120 }, oneCoreCpuPercent: 1 } };
  const round = { rows, number: 1, resources: { before: resources, binary: resources }, summary: compareRound(rows) };
  const report = { kind: 'benchmark-release', source: 'automated-test', integrity: 'passed', cleanup: 'passed', before: { sha256: 'a'.repeat(64) }, binary: { sha256: 'b'.repeat(64) }, fixture: { sha256: 'c'.repeat(64) }, rounds: [round] };
  await sandbox.checkPerformance(report);
  for (const patch of [{ rows: rows.slice(1) }, { summary: { complete: true, breaches: [] } }, { resources: {} }]) await assert.rejects(sandbox.checkPerformance({ ...report, rounds: [{ ...round, ...patch }] }));
  for (const key of ['before', 'binary']) {
    const short = { ...resources, idle: { ...resources.idle, windowMs: 59999 } };
    await assert.rejects(sandbox.checkPerformance({ ...report, rounds: [{ ...round, resources: { ...round.resources, [key]: short } }] }));
  }
});

test('pure: desktop failure evidence contains only category and reviewed source coordinates', () => {
  const detail = sandbox.failureMarker({ message: 'Timed out waiting for private example/path', stack: 'Error: private text\n    at a (file:///tmp/ux-flow.mjs:65:24)' });
  assert.equal(detail, 'timeout:ux-flow:65:24');
  assert.equal(sandbox.failureMarker({ message: 'Timed out', stack: 'file:///tmp/run.mjs:201:2 file:///tmp/ux-flow.mjs:58:9' }), 'timeout:ux-flow:58:9');
  assert.equal(sandbox.failureMarker({ message: 'private', stack: 'file:///tmp/other.mjs:8:1' }), 'other:unknown:0:0');
  assert.equal(sandbox.failureMarker({ code: 'ERR_ASSERTION', stack: 'file:///src/scripts/lib/sandbox.mjs:71:5' }), 'assertion:sandbox:71:5');
});

test('pure: guest cleanup blocks on residual processes and only exports fixed classifications', async () => {
  const guest = await readFile(new URL('./sandbox-guest.ps1', import.meta.url), 'utf8');
  assert(guest.includes("Check ($running.Count -eq 0) 'guest process cleanup incomplete'"));
  assert(guest.includes("else {'unclassified'}"));
  assert(!guest.includes('Stop-Process -Name'));
  assert(!guest.includes('$s.remainingKinds=$running'));
});

test('pure: report export cannot await its own module through release/run and UX helpers', async () => {
  const source = await readFile(new URL('./sandbox.mjs', import.meta.url), 'utf8');
  assert(!source.includes('await collectReports('));
  const launcher = await readFile(new URL('./guest-export.mjs', import.meta.url), 'utf8');
  assert(launcher.includes('await collectReports('));
  const install = await readFile(new URL('./guest-install.ps1', import.meta.url), 'utf8');
  assert(install.includes('bundle --bundles nsis --no-binary-patching'));
});

test('pure: guest omits the optional compiler helper before compilation, with no process-name termination', async () => {
  const guest = await readFile(new URL('./sandbox-guest.ps1', import.meta.url), 'utf8');
  assert(guest.includes('--exclude=bin/Hostx64/x64/vctip.exe'));
  assert(guest.includes('unexpected-compiler-helper'));
  assert(!guest.includes('Stop-Process -Name'));
});
