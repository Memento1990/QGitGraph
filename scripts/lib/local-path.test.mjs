import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 as path } from 'node:path';
import * as source from './guest-source.mjs';
import * as sandbox from './sandbox.mjs';
import * as ux from './ux-evidence.mjs';

const id = '11223344-1111-4222-8333-123456789abc', prior = '99001122-4444-4555-8666-987654321def';
const project = 'D:\\Build Area\\project', base = path.join(project, 'artifacts/sandbox');
const work = path.join(base, id, 'work'), input = path.join(base, prior, 'input');
const src = path.join(work, 'src'), tmp = path.join(work, 'tmp'), output = path.join(base, id, 'output');
const env = { QG_SANDBOX_RUN_ID: id, QG_LOCAL_WORK: work, QG_LOCAL_INPUT: input, TEMP: tmp, TMP: tmp, TMPDIR: tmp };
const runner = path.join(src, 'scripts/lib/sandbox.mjs'), checker = path.join(input, 'guest-source.mjs');

test('pure: local run binds the actual source copy and independent input checker, including reused inputs', () => {
  const layout = source.localPaths(env, runner);
  assert.deepEqual(layout, { work, input, src, tmp, output });
  assert.deepEqual(source.localPaths(env, checker, true), layout);
  const current = path.join(base, id, 'input');
  assert.equal(source.localPaths({ ...env, QG_LOCAL_INPUT: current }, path.join(current, 'guest-source.mjs'), true).input, current);
  for (const other of [path.join(project, 'scripts/lib/sandbox.mjs'), runner.replace(id, prior), checker]) {
    assert.throws(() => source.localPaths(env, other), /Local L3/);
  }
  assert.throws(() => source.localPaths(env, checker.replace(prior, id), true), /Local L3/);
  assert.throws(() => source.localPaths(env, path.join(src, 'scripts/lib/guest-source.mjs'), true), /Local L3/);
});

test('pure: local run cannot fall back to a system temp directory or an alternate run, root or input', () => {
  for (const key of Object.keys(env)) assert.throws(() => source.localPaths({ ...env, [key]: undefined }, runner), /Local L3/);
  for (const patch of [{ QG_SANDBOX_RUN_ID: prior }, { QG_SANDBOX_RUN_ID: '-'.repeat(36) },
    { QG_LOCAL_WORK: project }, { QG_LOCAL_WORK: work.replace(id, prior) }, { QG_LOCAL_WORK: 'C:\\Windows\\Temp' },
    { TEMP: 'C:\\Windows\\Temp' }, { TMPDIR: work }, { TMP: tmp.replace(id, prior) },
    { QG_LOCAL_INPUT: input.replace('project', 'other') }, { QG_LOCAL_INPUT: input.replace(prior, 'x') }, { QG_LOCAL_INPUT: output }]) {
    assert.throws(() => source.localPaths({ ...env, ...patch }, runner), /Local L3/);
  }
  for (const root of ['C:\\Windows\\Temp', 'D:\\project\\sandbox', '\\\\remote\\share\\artifacts\\sandbox', '\\\\?\\D:\\artifacts\\sandbox']) {
    const change = value => value.replace(base, root);
    assert.throws(() => source.localPaths(Object.fromEntries(Object.entries(env).map(([k,v]) => [k, change(v)])), change(runner)), /Local L3/);
  }
});

test('pure: local paths reject lexical traversal, alias components and device names before normalization', () => {
  for (const value of ['relative', 'D:tmp', '/tmp', `${work}/../work/tmp`, `${work}/./tmp`, `${work}/tmp./child`,
    `${work}/tmp /child`, `${tmp}:data`, `${tmp}/aux.txt`, `${tmp}/NUL`, `${tmp}/COM1.log`, `${tmp}/bad*`]) {
    assert.throws(() => source.localPath(value), /Local L3/);
  }
  assert.equal(source.localPath(`${work}/tmp`), tmp);
  assert.throws(() => source.localPaths({ ...env, QG_LOCAL_INPUT: `${input}/../input` }, runner), /Local L3/);
  assert.throws(() => source.localPaths({ ...env, QG_LOCAL_WORK: `${work}/../work` }, runner), /Local L3/);
});

test('pure: source names must not resolve to Windows devices or aliases', () => {
  const files = ['package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json', 'vite.config.ts'].map(name => ({ name, bytes: 1, sha256: '0'.repeat(64) }));
  for (const name of ['src/NUL', 'a/aux.txt', 'src/COM1.ts', 'src/../x', 'src/.git/config', 'a./b']) {
    assert.throws(() => source.checkSource([...files, { ...files[0], name }], false));
  }
});

test('pure: only this run’s reports can reach its sibling output; test copies stay within tmp', () => {
  const layout = source.localPaths(env, runner), reports = path.join(work, 'reports');
  const inputs = sandbox.reportInputs(layout, reports, output);
  assert.equal(inputs['graph-report.json'], path.join(src, 'artifacts/graph/report.json'));
  assert.equal(inputs['performance-report.json'], path.join(src, 'artifacts/performance/performance-report.json'));
  assert.equal(inputs['rust-unit.log'], path.join(reports, 'rust/rust-unit.log'));
  assert.deepEqual(sandbox.reportInputs(layout, path.join(tmp, 'a'), path.join(tmp, 'a/out')), {});
  for (const [from, to] of [[tmp, output], [path.join(tmp, 'a'), output], [reports, input], [reports, output.replace(id, prior)],
    [reports, `${output}/../output`], [reports, `${output}2`], [reports, path.join(output, 'nested')], [reports, path.join(tmp, 'out')],
    [path.join(tmp, 'a'), path.join(work, 'src/out')], [reports.replace(id, prior), output]]) {
    assert.throws(() => sandbox.reportInputs(layout, from, to), /Local L3/);
  }
});

test('pure: Git and desktop executables use only the controller’s fixed local locations', () => {
  const git = { git: true }, app = { application: true };
  for (const [name, role] of [['git/cmd/git.exe', git], ['tools/tauri-driver.exe', {}], ['tools/msedgedriver.exe', {}],
    ['target-binary/release/qgitgraph.exe', app], ['target-before/release/qgitgraph.exe', app], ['install-fresh/qgitgraph.exe', app], ['install-upgrade/qgitgraph.exe', app]]) {
    assert.equal(ux.localExecutable(work, `${work}/${name}`, role), path.join(work, name));
  }
  for (const [file, role] of [['C:/Program Files/Git/cmd/git.exe', git], [`${work}/tools/git.exe`, git], [`${work}/git/cmd/git.exe`, {}],
    [`${work}/tmp/qgitgraph.exe`, app], [`${work}/tools/../git/cmd/git.exe`, git], [`${work.replace(id, prior)}/tools/tauri-driver.exe`, {}]]) {
    assert.throws(() => ux.localExecutable(work, file, role), /Local L3/);
  }
});

test('pure: archive candidates are separate from Git worktrees and constrained to this run', () => {
  const { isolatedAuditParent } = source;
  const base = path.join('C:/TestUser', 'Local');
  const paths = source.localPaths(env, runner);
  assert.equal(isolatedAuditParent(base, paths), path.join(base, 'Temp'));
  for (const dir of [project, src, work, tmp, input, output, 'C:/', 'C:/Local/../Local', '//server/share', '']) {
    assert.throws(() => isolatedAuditParent(dir, paths));
  }
});
