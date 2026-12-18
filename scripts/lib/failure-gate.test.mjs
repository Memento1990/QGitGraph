import assert from 'node:assert/strict';
import test from 'node:test';
import { checkGatePath, checkedRun, replayGate, requireFinal, validateCause } from './failure-gate.mjs';
import { sha256 } from './run.mjs';
import { uxNames } from './sandbox.mjs';

const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
const fix = { root: '视口恢复后尺寸错误', fix: '等待目标视口稳定再采样' };
const integration = ['vitest', 'rust-tests', 'ipc-contract', 'rustfmt', 'clippy'];
const files = {
  scripts: ['scripts.json'], desktop: ['graph-report.json'], ux: ['graph-report.json', 'ux-index.json', ...uxNames],
  performance: ['performance-report.json'], installation: ['installation-report.json'],
  integration: ['frontend.json', 'rust-unit.json', 'rust-unit.log', 'rust-integration.json', 'rust-integration.log'],
};
const bytes = data => Buffer.from(JSON.stringify(data));
function run(n, scope, status = 'failed', { source = a, stage, cause, old, done = {} } = {}) {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const mode = scope === 'final' ? 'release' : 'diagnostic';
  stage ??= scope === 'ux' ? 'desktop' : scope === 'final' ? 'performance' : scope;
  const stamp = { id, inputs: c, mode, ...(!old && { scope }), status, stage };
  const steps = scope === 'integration' ? integration : stage === 'installation' ? [] : [stage];
  const report = { ...stamp, start: new Date(n * 1000).toISOString(), source: 'automated-test', remainingProcesses: 0, exportCode: 0, exportStage: 'returned',
    results: steps.map(name => ({ name, exit: status === 'passed' ? 0 : 1 })), ...done };
  const names = status !== 'passed' ? [] : [...(scope === 'scripts' ? [] : ['release-build.json']), ...files[scope]];
  if (status === 'passed' && scope === 'installation') report.installer = c;
  const reports = [...names, 'done.json'].map(name => {
    const data = name === 'done.json' ? bytes(report) : bytes(name);
    return { name, bytes: data.length, sha256: sha256(data) };
  });
  const receipt = { ...stamp, source, reports, ...(report.installer && { installer: report.installer }),
    ...(cause && { causeHash: sha256(bytes([cause.root.trim(), cause.fix.trim()])) }) };
  return { receipt, done: report, cause };
}
const verify = ({ receipt, done }) => checkedRun(receipt.id, bytes(receipt), bytes(done));
// Simulate the signed input and the append-only host journal entirely in memory.
function history(...items) {
  const runs = [], journal = new Map();
  for (const item of items) {
    runs.push(verify(item));
    if (item.receipt.scope) {
      const { next } = replayGate(runs, journal, item);
      journal.set(next.name, next.text);
    }
  }
  return { runs, journal, status: replayGate(runs, journal).status };
}

test('LV-04: source changes, unrelated successes and changed error coordinates cannot reset two failures', () => {
  const first = run(1, 'final', 'failed', { done: { performanceCheck: 'timeout:benchmark-release:1:2' } });
  const unrelated = run(2, 'scripts', 'passed', { cause: fix });
  const second = run(3, 'performance', 'blocked', { source: b, done: { performanceCheck: 'assertion:benchmark-stats:42:9' } });
  assert.doesNotThrow(() => requireFinal(history(first, unrelated).status, b));
  const locked = history(first, unrelated, second, run(4, 'desktop', 'passed', { cause: fix }), run(5, 'performance', 'passed')).status;
  assert.equal(locked.blocked, true);
  assert.equal(locked.failures[0].count, 2);
  for (const source of [a, b, c]) assert.throws(() => requireFinal(locked, source), /--diagnose performance.*assertion:benchmark-stats:42:9.*根因.*修复/);
  assert.throws(() => requireFinal(history().status, 'not a hash'));
});

test('LV-04: the same verified diagnostic breaks a single streak; after lock the explained fix is source-bound', () => {
  const one = run(1, 'desktop'), two = run(3, 'final', 'failed', { stage: 'desktop' });
  assert.equal(history(one, run(2, 'desktop', 'passed'), two).status.failures[0].count, 1);
  const failed = run(4, 'desktop', 'failed', { cause: fix });
  assert.equal(history(one, two, failed).status.blocked, true);
  const pass = run(5, 'desktop', 'passed', { cause: fix, source: b });
  const state = history(one, two, failed, pass).status;
  assert.equal(state.blocked, false);
  assert.doesNotThrow(() => requireFinal(state, b));
  assert.throws(() => requireFinal(state, a), /desktop/);
  assert.throws(() => history(one, two, run(4, 'final')), /desktop/);
});

test('LV-04: UX and integration need their own proof, and independent locks clear separately', () => {
  const ux = run(1, 'final', 'failed', { stage: 'desktop', done: { desktopCheck: 'timeout:ux-flow:42:1' } });
  const items = [ux, run(2, 'final', 'failed', { stage: 'ipc-contract' }), run(3, 'ux'), run(4, 'integration', 'failed', { stage: 'rust-tests' }),
    run(5, 'desktop', 'passed', { cause: fix }), run(6, 'scripts', 'passed', { cause: fix })];
  assert.deepEqual(history(...items).status.failures.map(f => f.scope).sort(), ['integration', 'ux']);
  items.push(run(7, 'ux', 'passed', { cause: fix }));
  assert.throws(() => requireFinal(history(...items).status, a), /--diagnose integration/);
  items.push(run(8, 'integration', 'passed', { cause: fix }));
  assert.doesNotThrow(() => requireFinal(history(...items).status, a));
});

test('LV-04: installation uses its recorded stage without a process result; prerequisite failures keep their own domain', () => {
  const install = [run(1, 'final', 'blocked', { stage: 'installation' }), run(2, 'installation')];
  assert.throws(() => requireFinal(history(...install).status, b), /--diagnose installation/);
  assert.doesNotThrow(() => requireFinal(history(...install, run(3, 'installation', 'passed', { cause: fix })).status, a));
  const builds = history(run(1, 'performance', 'failed', { stage: 'release-binary' }), run(2, 'final', 'failed', { stage: 'types-binary' }));
  assert.throws(() => requireFinal(builds.status, b), /--diagnose desktop/);
});

test('LV-04: import orders old signed releases by report start and clears only actually successful steps', () => {
  const old = (n, stage, results) => run(n, 'final', 'failed', { stage, old: true, done: results ? { results } : {} });
  const first = old(1, 'desktop'), second = old(2, 'desktop');
  const third = old(3, 'performance', [{ name: 'desktop', exit: 0 }, { name: 'performance', exit: 1 }]);
  assert.equal(history(second, first).status.blocked, true);
  const state = history(third, first, second).status;
  assert.deepEqual(state.failures.map(f => [f.scope, f.count]), [['performance', 1]]);
  assert.equal(history(third, first, second, run(4, 'performance')).status.blocked, true);
  assert.equal(history(first, second, old(3, 'installation')).status.blocked, true);
  const sameStart = old(4, 'performance');
  sameStart.done.start = first.done.start;
  sameStart.receipt.reports[0].sha256 = sha256(bytes(sameStart.done));
  assert.throws(() => history(sameStart, first), /顺序/);
});

test('LV-04: stale successful diagnostics cannot clear a later lock; arbitrary guest text stays off the console', () => {
  const late = run(3, 'installation', 'failed', { done: { installReason: 'missing-pinned-nsis' } });
  const unsafe = run(2, 'installation', 'failed', { done: { installReason: 'private/untrusted\ntext' } });
  assert.throws(() => history(unsafe, late, run(1, 'installation', 'passed', { cause: fix })), /顺序/);
  const state = history(run(1, 'installation'), unsafe).status;
  assert(!JSON.stringify(state).includes('private'));
  assert.throws(() => requireFinal(history(unsafe, late).status, a), /installation.*missing-pinned-nsis/);
});

test('LV-04: neither arbitrary text nor invalid, swapped or incomplete evidence authorizes a pass', () => {
  for (const cause of [{}, { root: '    ', fix: fix.fix }, { root: '故障内容', fix: '故障内容' }, { ...fix, fix: 'missing\nproof' }, { ...fix, root: 'x'.repeat(501) }]) {
    assert.throws(() => validateCause(cause));
  }
  assert.throws(() => history(run(1, 'final', 'failed', { cause: fix })));
  for (const done of [{ results: [] }, { results: [{ name: 'desktop', exit: 1 }] }, { remainingProcesses: 1 }, { exportStage: 'report-check' }, { scope: 'ux' }, { id: 'other' }]) {
    assert.throws(() => history(run(1, 'desktop', 'passed', { cause: fix, done })));
  }
  const item = run(1, 'performance', 'passed', { cause: fix });
  assert.throws(() => verify({ ...item, done: { ...item.done, stage: 'other' } }));
  assert.throws(() => history({ ...item, cause: { ...fix, root: '其他无关原因' } }));
  const partial = structuredClone(item); partial.receipt.reports.shift();
  assert.throws(() => verify(partial));
  const duplicate = structuredClone(item); duplicate.receipt.reports.push(duplicate.receipt.reports.at(-1));
  assert.throws(() => verify(duplicate));
});

test('LV-04: missing, duplicate, rearranged, altered records and changed pins fail closed', () => {
  const item = run(2, 'scripts');
  const { runs, journal } = history(run(1, 'final', 'failed', { old: true }), item, run(3, 'scripts', 'passed', { cause: fix }));
  const [[first, text], [last, end]] = journal;
  for (const bad of [new Map(), new Map([[first, text]]), new Map([[last, end]]), new Map(journal).set(last, end.replace(fix.root, '不同诊断')), new Map(journal).set('other', text), new Map([[first, end], [last, text]])]) {
    assert.throws(() => replayGate(runs, bad));
  }
  assert.throws(() => replayGate(runs.slice(1), journal));
  assert.throws(() => replayGate([...runs, runs[1]], journal));
  assert.throws(() => replayGate(runs, journal, item));
  assert.throws(() => replayGate([runs[0], verify(run(2, 'scripts', 'failed', { source: b })), runs[2]], journal));
});

test('LV-04: host directory and file checks reject redirected paths, symlinks, hard links and oversized files', () => {
  const stat = { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, size: 10, nlink: 1 };
  checkGatePath(stat, true, 10);
  for (const patch of [{ isSymbolicLink: () => true }, { nlink: 2 }, { size: 11 }, { isFile: () => false }]) {
    assert.throws(() => checkGatePath({ ...stat, ...patch }, true, 10));
  }
  assert.throws(() => checkGatePath(stat, false, 10));
  assert.throws(() => checkGatePath({ ...stat, isDirectory: () => true, isSymbolicLink: () => true }, true));
});
