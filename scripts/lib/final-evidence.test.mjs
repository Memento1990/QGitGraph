import assert from 'node:assert/strict';
import test from 'node:test';
import { createReleaseEvidenceIndex, parseEvidenceIndexArgs } from '../release-evidence-index.mjs';
import * as release from './release.mjs';

const runId = '1db107a9-a846-4349-8514-f792e901b221';
const validation = { mode: 'release', scope: 'final', runId };
const binary = { sha256: 'b'.repeat(64), bytes: 123 };
const context = { runId, binary, binaryModifiedAt: Date.parse('2026-01-01T00:00:00Z') };

test('final index rejects legacy paths, pre-upgrade approval and mixed evidence before reading any reports', async () => {
  const index = { schemaVersion: 2, runId, receiptSha256: 'a'.repeat(64) };
  const reports = [{ kind: 'frontend', path: 'other/frontend.json', sha256: 'c'.repeat(64) }];
  for (const invalid of [{ schemaVersion: 1, reports: [] }, { ...index, reports }, { ...index, validation: { mode: 'diagnostic' } },
    { ...index, status: 'qualified-for-resource-and-local-upgrade-validation' }, { ...index, runId: '../other' }, { ...index, receiptSha256: '' }]) {
    await assert.rejects(release.validateReleaseEvidenceIndex(invalid), /final sandbox receipt/);
  }
  await assert.rejects(createReleaseEvidenceIndex({ reports }), /final sandbox receipt/);
  assert.equal(parseEvidenceIndexArgs(['--run', runId, '--receipt', index.receiptSha256]).run, runId);
});

test('only final, same-run JSON counts for release; diagnostics can still evaluate the actual business checks', () => {
  const frontend = { validation, success: true, testResults: [{ status: 'passed' }], numTotalTests: 1, numPassedTests: 1, numFailedTests: 0 };
  assert.equal(release.validateFinalReport(frontend, 'frontend', context).passed, 1);
  const { validation: stamp, ...raw } = frontend;
  assert.equal(release.validateReleaseReport(raw, 'frontend').passed, 1);
  assert.throws(() => release.validateFinalReport(raw, 'frontend', context), /final run/);
  assert.throws(() => release.validateFinalReport({ ...frontend, validation: { ...stamp, runId: 'another' } }, 'frontend', context), /final run/);
  for (const invalid of [null, {}, { ...stamp, mode: 'diagnostic' }, { ...stamp, scope: 'integration' }]) {
    const report = { ...frontend, validation: invalid };
    assert.throws(() => release.validateReleaseReport(report, 'frontend'), /final run/);
    assert.throws(() => release.validateFinalReport(report, 'frontend', context), /final run/);
  }
});

test('final resource summary uses actual benchmark windows, never a legacy report, policy value or merged short samples', () => {
  const round = (windowMs, count = 2) => ({ resources: { binary: { idle: { windowMs, count } } } });
  const report = { schemaVersion: 1, kind: 'benchmark-release', status: 'passed', source: 'automated-test', validation, runId, binary,
    startedAt: '2026-01-01T00:01:00Z', finishedAt: '2026-01-01T00:06:00Z', integrity: 'passed', cleanup: 'passed', rounds: [round(61000, 4)] };
  const summary = patch => release.validateFinalReport({ ...report, ...patch }, 'resources', context);
  assert.deepEqual(summary().resources, [{ sampleCount: 4, idleWindowMs: 61000 }]);
  for (const rounds of [[], [round(0)], [round(60000, 1)], [round(30000), round(30000)], [round(60000), round(59999)], [round('60000')], [round(310000)]]) {
    assert.throws(() => summary({ rounds }));
  }
  for (const patch of [{ kind: 'resources' }, { binary: { ...binary, sha256: 'c'.repeat(64) } }, { integrity: 'failed' }, { status: 'blocked' },
    { startedAt: '2025-12-31T23:59:00Z' }, { validation: { ...validation, mode: 'diagnostic' } }]) assert.throws(() => summary(patch));
});

test('source archive must contain exactly the accepted names, lengths and hashes regardless of input order', () => {
  const files = ['src/b.ts', 'src/a.ts'].map(name => ({ name, bytes: 1, sha256: '1'.repeat(64) }));
  const archive = files.map(({ name: path, ...rest }) => ({ path, ...rest })).reverse();
  release.assertReleaseSource(files, archive);
  for (const change of [{ path: 'src/c.ts' }, { bytes: 2 }, { sha256: '2'.repeat(64) }]) {
    assert.throws(() => release.assertReleaseSource(files, [{ ...archive[0], ...change }, archive[1]]));
  }
  assert.throws(() => release.assertReleaseSource(files, archive.slice(1)));
  assert.throws(() => release.assertReleaseSource(files, [...archive, archive[0]]));
});
