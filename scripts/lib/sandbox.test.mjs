import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRun } from './run.mjs';
import { assertFixtureDirectory, collectReports } from './sandbox.mjs';

async function temporary(work) {
  assertFixtureDirectory(tmpdir());
  const root = await mkdtemp(join(tmpdir(), 'qg-boundary-'));
  try { await work(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('fixture runs reject a path outside the private guest workspace before creating files', async () => {
  const target = 'C:/QG-not-the-workspace/test-should-not-start';
  await assert.rejects(createRun(target, 'vue-desktop'), /Sandbox/);
  await assert.rejects(access(target), { code: 'ENOENT' });
});

test('fixture roots reject host mappings, foreign paths and redirected parents', () => temporary(async root => {
  assertFixtureDirectory(root);
  const run = process.env.QG_SANDBOX_RUN_ID;
  try {
    delete process.env.QG_SANDBOX_RUN_ID;
    assert.throws(() => assertFixtureDirectory(root), /Sandbox/);
  } finally { process.env.QG_SANDBOX_RUN_ID = run; }
  for (const path of ['C:/QGOutput/fixtures', 'C:/QGInput/fixtures', 'C:/QG/../QGOutput/workspace', 'D:/repo', '//server/share/test']) {
    assert.throws(() => assertFixtureDirectory(path), /Sandbox/);
  }
  const alias = join(root, 'alias');
  await symlink('C:/QGOutput', alias, 'junction');
  await assert.rejects(createRun(join(alias, 'never-created'), 'resources'), /Sandbox/);
}));

test('only explicitly named reports cross the boundary, never fixtures, snapshots or links', () => temporary(async root => {
  const source = join(root, 'reports'), target = join(root, 'out');
  await mkdir(source); await mkdir(target);
  await mkdir(join(source, 'fixtures', 'repo', '.git'), { recursive: true });
  await writeFile(join(source, 'fixtures', 'repo', '.git', 'HEAD'), 'ref: refs/heads/main');
  for (const name of ['vue-fixtures.json','repository-after.json','state.json','process-ownership.json','input.tar','unexpected.log','screenshot.png']) await writeFile(join(source, name), '{}');
  await writeFile(join(source, 'graph-report.json'), JSON.stringify({ kind: 'vue-desktop', results: [{ status: 'passed', observed: { diff: 'fixture text' } }] }));
  await collectReports(source, target);
  assert.deepEqual(await readdir(target), ['graph-report.json']);
  assert.deepEqual(JSON.parse(await readFile(join(target, 'graph-report.json'), 'utf8')), { kind: 'vue-desktop', results: [{ status: 'passed' }] });
  await assert.rejects(collectReports(source, target), /empty|EEXIST/);
  const alias = join(root, 'link'); await symlink(source, alias, 'junction');
  const second = join(root, 'empty'); await mkdir(second);
  await assert.rejects(collectReports(alias, second), /Sandbox|link/);
  assert.deepEqual(await readdir(second), []);
}));

test('refuses changed Rust logs before copying any report', () => temporary(async root => {
  const target = join(root, 'out'); await mkdir(target);
  await writeFile(join(root, 'frontend.json'), '{}');
  await writeFile(join(root, 'rust-unit.json'), JSON.stringify({ log: { path: 'rust-unit.log', sha256: '0'.repeat(64) } }));
  await writeFile(join(root, 'rust-unit.log'), 'changed');
  await assert.rejects(collectReports(root, target), /equal/);
  assert.deepEqual(await readdir(target), []);
}));
