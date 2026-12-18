import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { compareRound, STAGES } from './benchmark-stats.mjs';
import { RUST_INTEGRATION_TARGETS, VUE_DESKTOP_FULL_REQUIRED, validateReleaseReport, validateFinalReport } from './release.mjs';
import { sha256 } from './run.mjs';
import * as sandbox from './sandbox.mjs';
import { uxIndex } from './ux-evidence.mjs';

const build = 'release-build.json', graph = 'graph-report.json', perf = 'performance-report.json', install = 'installation-report.json';
const scopes = {
  scripts: ['scripts.json'], desktop: [build, graph], ux: [build, graph, 'ux-index.json', ...sandbox.uxNames],
  performance: [build, perf], installation: [build, install],
  integration: [build, 'frontend.json', 'rust-unit.json', 'rust-unit.log', 'rust-integration.json', 'rust-integration.log'],
};
scopes.final = [...new Set(Object.values(scopes).flat())];
const id = '63f57ffd-afcb-4f1b-94ca-769b7ce33701', inputs = '1'.repeat(64), source = '2'.repeat(64);
const binary = { sha256: '3'.repeat(64), bytes: 101 }, before = { sha256: '4'.repeat(64), bytes: 100 };
const installer = { sha256: '5'.repeat(64), bytes: 110 }, beforeSource = '6'.repeat(64);
const times = { startedAt: '2026-12-17T01:00:00Z', finishedAt: '2026-12-17T01:01:30Z' };
const automated = { schemaVersion: 1, runId: id, status: 'passed', source: 'automated-test', ...times, binary };
const encode = data => Buffer.from(JSON.stringify(data));
const read = (reports, name) => JSON.parse(reports.get(name));
const replace = (reports, name, change) => new Map(reports).set(name, encode({ ...read(reports, name), ...change }));

// One synthetic in-memory frame; no screenshots or guest files are read.
function frame() {
  const chunk = (type, bytes = Buffer.alloc(0)) => {
    const data = Buffer.alloc(bytes.length + 12); data.writeUInt32BE(bytes.length); data.write(type, 4); bytes.copy(data, 8);
    data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4); return data;
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1200); header.writeUInt32BE(650, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc(650 * 3601))), chunk('IEND')]);
}

function evidence(scope) {
  const required = scopes[scope], mode = scope === 'final' ? 'release' : 'diagnostic';
  const context = { id, inputs, source, mode, scope }, reports = new Map();
  const add = (name, data) => reports.set(name, encode({ ...data, validation: { mode, scope, runId: id } }));
  const done = { id, inputs, mode, scope, status: 'passed', source: 'automated-test', remainingProcesses: 0, exportCode: 0, exportStage: 'returned',
    stage: { scripts: 'scripts', desktop: 'desktop', ux: 'desktop', performance: 'performance', installation: 'installation', integration: 'integration', final: 'installation' }[scope] };
  const steps = ['source-project-source', 'source-project-deps'];
  if (required.includes(build)) {
    done.binary = context.binary = binary.sha256;
    if (scope !== 'integration') Object.assign(done, { webSig: 'Valid', edgeSig: 'Valid', version: '1' });
    const tools = { version: 'cargo', compiler: 'rustc', 'git-version': 'git', 'node-version': 'node' };
    const data = { runId: id, inputs, args: sandbox.releaseArgs, os: 'Windows', tools, binary: { ...binary, source, modified: 2 } };
    if (required.includes(perf)) {
      done.before = context.before = before.sha256; context.beforeSource = beforeSource;
      data.before = { ...before, source: beforeSource, modified: 1 };
      steps.push('source-before-source', 'source-before-deps');
    }
    steps.push(...Object.keys(tools));
    if (data.before) steps.push('types-before', 'vite-before', 'notices-before', 'release-before', 'source-before-built');
    steps.push('types-binary', 'vite-binary', 'notices-binary', 'release-binary', 'source-project-built');
    add(build, data);
  }
  if (required.includes('scripts.json')) add('scripts.json', { tests: 1, pass: 1, skipped: 0, fail: 0 });
  if (scope === 'scripts') steps.push('scripts');
  if (required.includes('frontend.json')) {
    steps.push('vitest', ...(scope === 'final' ? ['scripts'] : []), 'rust-tests', 'ipc-contract', 'rustfmt', 'clippy');
    add('frontend.json', { success: true, testResults: [{}], numPassedTests: 1, numFailedTests: 0, numTotalTests: 1 });
    for (const kind of ['rust-unit', 'rust-integration']) {
      const targets = kind === 'rust-unit' ? ['lib'] : RUST_INTEGRATION_TARGETS;
      const args = kind === 'rust-unit' ? ['--lib'] : ['--features', 'host-tests', ...targets.flatMap(t => ['--test', t])];
      const log = Buffer.from(targets.map(t => `Running ${t} (${t}-123.exe)\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 filtered out;`).join('\n'));
      reports.set(`${kind}.log`, log);
      add(`${kind}.json`, { schemaVersion: 1, kind, status: 'passed', ...times, counts: { passed: targets.length },
        command: { program: 'cargo', args: ['test', ...args], exitCode: 0 }, log: { path: `${kind}.log`, sha256: sha256(log) } });
    }
  }
  if (required.includes(graph)) {
    done.preDesktopProcesses = 0;
    steps.push('desktop');
    const data = { ...automated, kind: 'vue-desktop', suite: 'full', assisted: false,
      results: VUE_DESKTOP_FULL_REQUIRED.map(label => ({ label, ...times, source: 'automated-test', status: 'passed' })),
      coverage: { required: VUE_DESKTOP_FULL_REQUIRED, missing: [], failed: [], blocked: [], duplicates: [] },
      integrity: { status: 'passed', repositories: ['alpha'] }, cleanup: { remaining: [], errors: [] }, cleanupErrors: [] };
    if (required.includes('ux-index.json')) {
      data.themes = ['dark', 'light'].map(theme => ({ theme, status: 'passed' }));
      const png = frame();
      for (const name of sandbox.uxNames) reports.set(name, png);
      add('ux-index.json', uxIndex(id, binary.sha256, sandbox.uxNames.map(name => ({ name, width: 1200, height: 650, sha256: sha256(png), bytes: png.length }))));
    }
    add(graph, data);
  }
  if (required.includes(perf)) {
    steps.push('performance');
    const rows = ['before', 'binary'].flatMap(version => ['cold', 'warm'].flatMap(cache => Array.from({ length: 20 }, (_, index) => ({ version, cache, index, timings: Object.fromEntries(STAGES.map(key => [key, 100])) }))));
    const sample = { count: 1, samplesMs: [50], windowMs: 100 };
    const resources = { scroll: sample, input: sample, idle: { windowMs: 60000, count: 2, privateBytes: { p50: 100, p95: 120 }, oneCoreCpuPercent: 1 } };
    add(perf, { ...automated, before, kind: 'benchmark-release', integrity: 'passed', cleanup: 'passed', fixture: { sha256: inputs },
      rounds: [{ rows, number: 1, resources: { before: resources, binary: resources }, summary: compareRound(rows) }] });
  }
  if (required.includes(build)) steps.push('source-project-built');
  if (required.includes(perf)) steps.push('source-before-built');
  if (required.includes(install)) {
    done.elevated = done.existingProfile = false; done.evergreenCheck = 'Valid'; done.evergreenSetup = 'existing';
    done.installer = context.installer = installer.sha256;
    const fresh = { label: 'fresh', status: 'passed', installed: binary.sha256, shortcuts: 1, registration: true, ui: true, uninstalled: true };
    const normalLaunch = ['fresh','upgrade','reinstall'].map(phase => ({ phase, binary: binary.sha256, shortcut: true, driver: false, profileOverride: false,
      runtime: inputs, runtimeVerified: true, preferencesRestored: true, trusted: false }));
    const previousLaunch = { ...normalLaunch[0], phase: 'previous', binary: 'c6df936601ae2464cfbae0383cf4762f65f6c4b02d553c7e036c4ea7fd496259' };
    add(install, { ...automated, previousLaunch, normalLaunch, wizard: { completed: true, installer: installer.sha256 }, reinstall: { preserved: true, uninstalled: true }, kind: 'installer', installer, evergreenCheck: 'Valid', cleanup: 'passed', results: [fresh, { ...fresh, label: 'upgrade', from: '0.2.2', configBefore: inputs, configAfter: inputs, preferences: true }] });
  }
  done.results = steps.map(name => ({ name, exit: 0 })); reports.set('done.json', encode(done));
  return { reports, context };
}

test('pure: report sets accept exactly their own evidence and always require done', async () => {
  for (const [scope, files] of Object.entries(scopes)) {
    const names = [...files, 'done.json'];
    sandbox.checkReportSet(names, scope, 'passed');
    for (const skip of names) assert.throws(() => sandbox.checkReportSet(names.filter(name => name !== skip), scope, 'passed'));
    for (const extra of [...scopes.final, 'unknown.json']) assert.throws(() => sandbox.checkReportSet([...names, extra], scope, 'failed'));
    const { reports, context } = evidence(scope);
    await sandbox.verifyReports(reports, context, 'passed');
    for (const skip of names) {
      const partial = new Map(reports); partial.delete(skip);
      await assert.rejects(sandbox.verifyReports(partial, context, 'passed'));
    }
  }
});

test('pure: export stamps original JSON once, preserves logs and frames, and round-trips through host verification', async () => {
  for (const scope of Object.keys(scopes)) {
    const { reports, context } = evidence(scope);
    const raw = new Map(reports); raw.delete('done.json');
    for (const [name] of raw) {
      if (!name.endsWith('.json')) continue;
      const report = read(raw, name); delete report.validation;
      if (name === graph) {
        report.binary.path = 'private path'; report.processes = ['private ledger'];
        report.results[0].observed = { diff: 'private diff' };
      }
      raw.set(name, encode(report));
    }
    const guest = { ...context, status: 'passed' };
    const emitted = await sandbox.prepareReports(raw, guest);
    for (const [name, bytes] of emitted) {
      if (!name.endsWith('.json')) assert.equal(bytes, raw.get(name));
      else assert.deepEqual(read(emitted, name), read(reports, name));
    }
    await assert.rejects(sandbox.prepareReports(emitted, guest));
    emitted.set('done.json', reports.get('done.json'));
    await sandbox.verifyReports(emitted, context, 'passed');
  }
});

test('pure: integration requires real passed frontend and Rust reports with intact matching logs', async () => {
  const { reports, context } = evidence('integration');
  const reject = changed => assert.rejects(sandbox.verifyReports(changed, context, 'passed'));
  for (const patch of [{ success: false }, { numPassedTests: 0 }, { numPendingTests: 1 }, { numTotalTests: 2 }]) await reject(replace(reports, 'frontend.json', patch));
  for (const kind of ['rust-unit', 'rust-integration']) {
    const log = `${kind}.log`, json = `${kind}.json`;
    await reject(new Map(reports).set(log, Buffer.from('changed')));
    const zero = Buffer.from('test result: ok. 0 passed; 0 failed; 0 ignored; 0 filtered out;');
    await reject(replace(reports, json, { log: { path: log, sha256: sha256(zero) } }).set(log, zero));
    await reject(replace(reports, json, { counts: { passed: 0 } }));
    await reject(replace(reports, json, { validation: { mode: 'release', scope: 'final', runId: id } }));
    assert.throws(() => sandbox.checkReportSet(['done.json', build, log], 'integration', 'failed'));
  }
});

test('pure: receipt provenance, stage, ordered checks and successful cleanup are mandatory', async () => {
  for (const scope of Object.keys(scopes)) {
    const { reports, context } = evidence(scope), { results } = read(reports, 'done.json');
    const reject = patch => assert.rejects(sandbox.verifyReports(replace(reports, 'done.json', patch), context, 'passed'));
    for (const patch of [{ source: 'manual' }, { id: 'other' }, { inputs: source }, { mode: 'scripts-only' }, { scope: undefined }, { stage: 'boot' }, { status: 'blocked' },
      { remainingProcesses: 1 }, { exportCode: 1 }, { exportStage: 'report-check' }, { results: [...results, { name: 'unexpected', exit: 0 }] }]) await reject(patch);
    if (!['scripts', 'integration'].includes(scope)) for (const patch of [{ webSig: 'Unknown' }, { edgeSig: undefined }, { version: '' }, { binary: before.sha256 }]) await reject(patch);
    if (reports.has(graph)) await reject({ preDesktopProcesses: 1 });
    if (reports.has(install)) {
      await reject({ evergreenCheck: 'UnknownError' });
      await reject({ evergreenSetup: 'provisioned', evergreenExit: 1 });
      await reject({ evergreenSetup: 'unknown' });
      await reject({ evergreenSetup: 'provisioned', evergreenExit: undefined });
    }
    for (const [i, entry] of results.entries()) {
      await reject({ results: results.toSpliced(i, 1) });
      await reject({ results: results.toSpliced(i, 1, { ...entry, exit: 1 }) });
      await reject({ results: results.toSpliced(i, 0, entry) });
    }
  }
});

test('pure: legacy, mismatched or repurposed diagnostic JSON cannot complete a final run', async () => {
  const { reports, context } = evidence('final');
  for (const patch of [{ scope: undefined }, { mode: 'diagnostic' }, { status: 'failed' }, { source: inputs }, { beforeSource: source }]) {
    await assert.rejects(sandbox.verifyReports(reports, { ...context, ...patch }, 'passed'));
  }
  for (const name of scopes.final.filter(name => name.endsWith('.json'))) {
    const stamp = read(reports, name).validation;
    for (const validation of [undefined, { ...stamp, runId: 'stale' }, { ...stamp, mode: 'diagnostic', scope: 'ux' }]) {
      await assert.rejects(sandbox.verifyReports(replace(reports, name, { validation }), context, 'passed'));
    }
  }
  for (const [scope, name] of [['scripts', 'scripts.json'], ['desktop', graph], ['ux', graph], ['performance', perf], ['installation', install]]) {
    const diagnostic = evidence(scope);
    await assert.rejects(sandbox.verifyReports(new Map(reports).set(name, diagnostic.reports.get(name)), context, 'passed'));
    await assert.rejects(sandbox.verifyReports(diagnostic.reports, { ...diagnostic.context, mode: 'release' }, 'passed'));
  }
});

test('pure: standalone diagnostic reports are not eligible for release even with the same program and run ID', () => {
  const context = { binary, installer, binaryModifiedAt: 2, runId: id }, final = evidence('final');
  for (const [scope, file, kind] of [['integration', 'frontend.json', 'frontend'], ['integration', 'rust-unit.json', 'rust-unit'],
    ['desktop', graph, 'vue-desktop'], ['ux', graph, 'vue-desktop'], ['installation', install, 'installer'], ['performance', perf, 'resources']]) {
    const report = read(evidence(scope).reports, file);
    assert.throws(() => validateReleaseReport(report, kind, context), /final run/);
    assert.throws(() => validateFinalReport(report, kind, context), /final run/);
    assert.equal(validateFinalReport(read(final.reports, file), kind, context).status, 'passed');
  }
});

test('pure: diagnostics verify original program identity, actual samples and coverage', async () => {
  for (const [scope, name, patches] of [
    ['scripts', 'scripts.json', [{ tests: 0, pass: 0 }, { tests: '1', pass: '1' }, { fail: 1 }, { skipped: 1 }]],
    ['desktop', graph, [{ suite: 'smoke' }, { results: [] }, { themes: [] }, { assisted: true }, { binary: { ...binary, bytes: 1 } }]],
    ['ux', graph, [{ themes: undefined }, { themes: [{ theme: 'dark', status: 'passed' }] }]],
    ['performance', perf, [{ rounds: [] }, { before: binary }, { before: { ...before, bytes: 1 } }]],
    ['installation', install, [{ installer: binary }, { evergreenCheck: 'NotTrusted' }, { cleanup: 'failed' }, { results: [] }]],
  ]) {
    const { reports, context } = evidence(scope);
    const reject = (name, patch) => assert.rejects(sandbox.verifyReports(replace(reports, name, patch), context, 'passed'));
    for (const patch of patches) await reject(name, patch);
    if (scope === 'scripts') continue;
    for (const patch of [{ runId: 'stale' }, { source: 'manual' }, { binary: before }, { status: 'blocked' }]) await reject(name, patch);
    for (const patch of [{ runId: 'old' }, { inputs: source }, { args: [] }, { binary: { ...binary, modified: 1, source: beforeSource } }]) await reject(build, patch);
    if (scope !== 'performance') {
      await reject(build, { before: { ...before, modified: 1, source: beforeSource } });
      await assert.rejects(sandbox.verifyReports(replace(reports, 'done.json', { before: before.sha256 }), { ...context, before: before.sha256, beforeSource }, 'passed'));
    }
  }
});

test('pure: a failed desktop may return redacted diagnostics but never stale or mislabeled evidence', async () => {
  const { reports, context } = evidence('desktop');
  const { validation, ...original } = read(reports, graph), { validation: buildStamp, ...release } = read(reports, build);
  assert.deepEqual(buildStamp, validation);
  const error = { message: 'Timed out: private', stack: 'private' };
  const data = { ...original, status: 'failed', error, cleanupErrors: [error], cleanup: { stopped: [error], remaining: [error], errors: [error] },
    integrity: { status: 'failed', error }, results: [{ label: 'test', error, captureError: error, observed: 'private' }] };
  const guest = { ...context, status: 'failed' }, raw = new Map([[build, encode(release)], [graph, encode(data)]]);
  const returned = await sandbox.prepareReports(raw, guest);
  assert(!returned.get(graph).toString().includes('private'));
  assert.equal(read(returned, graph).error, 'timeout:unknown:0:0');
  const done = read(reports, 'done.json'); done.status = 'failed'; done.results.pop(); done.results.at(-1).exit = 1;
  returned.set('done.json', encode(done));
  await sandbox.verifyReports(returned, context, 'failed');
  for (const change of [{ runId: 'other' }, { binary: before }, { validation }]) {
    await assert.rejects(sandbox.prepareReports(replace(raw, graph, change), guest));
  }
});

test('pure: failed and blocked exports can retain a bound done alone, not unmarked or mixed evidence', async () => {
  for (const status of ['failed', 'blocked']) {
    const { reports, context } = evidence('scripts');
    const failed = replace(reports, 'done.json', { status, stage: 'isolation', results: [] });
    failed.delete('scripts.json');
    await sandbox.verifyReports(failed, context, status);
    await assert.rejects(sandbox.verifyReports(new Map(), context, status));
    await assert.rejects(sandbox.verifyReports(failed, context, 'passed'));
    await assert.rejects(sandbox.verifyReports(new Map(failed).set('scripts.json', encode({ tests: 1 })), context, status));
    await assert.rejects(sandbox.verifyReports(new Map(failed).set(graph, encode({})), context, status));
  }
});

test('pure: local final rejects provisioned runtimes, driver-only launches and absent reinstall or wizard evidence', async () => {
  for(const scope of ['installation','final']) {
    const { reports, context } = evidence(scope);
    const reject = (name,patch) => assert.rejects(sandbox.verifyReports(replace(reports,name,patch),context,'passed'));
    await reject('done.json',{existingProfile:true});
    await reject('done.json',{elevated:true});
    await reject('done.json',{evergreenSetup:'provisioned',evergreenExit:0});
    for(const key of ['normalLaunch','previousLaunch','reinstall','wizard']) await reject(install,{[key]:undefined});
  }
});
