#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { preview, recordBuild } from './retention.mjs';
import { PROJECT, isMain, sha256 } from './lib/run.mjs';
import { logicChecks } from './lib/validation-plan.mjs';
import { workingFiles, plain, regular } from './lib/validation-source.mjs';

// 新文件必须核对依赖与副作用后才能进入宿主集合。仅传过滤字符串可能意外匹配其他测试。
const approved = new Set(`
  frontend-architecture history-render-models
  diff directory-scope-state format git-graph-table
  graph-wide-performance graph i18n
  local-changes message parity-settings-actions parity-settings-state
  performance-models performance providers repository-model repository-summaries
  state status-model ui-parity-model
  vue-actions-controller vue-app-integration vue-diff-controller vue-history-controller vue-local-changes-controller
  vue-message vue-navigation vue-settings vue-workspace-controller
`.trim().split(/\s+/).map(name => 'tests/' + name + '.test.ts'));
export function safeTests(files) {
  assert(files.length, '没有宿主安全测试');
  for (const file of files) assert(approved.has(file), '未审查的宿主测试：' + file);
  return files;
}
const cargo = ['--manifest-path', 'src-tauri/Cargo.toml', '--locked', '--offline'];
export function checkPlan(level, files, selections = []) {
  assert(['fast', 'dev'].includes(level));
  safeTests(files);
  const dev = level === 'dev';
  assert(!dev || !selections.length, 'L2 不可过滤');
  const tests = selections.length ? safeTests(selections) : files;
  assert(tests.every(f => files.includes(f)), '指定用例不在已核验集合');
  const commands = [
    [process.execPath, 'node_modules/vue-tsc/bin/vue-tsc.js', '--noEmit'],
    [process.execPath, 'node_modules/vitest/vitest.mjs', 'run', '--no-cache', '--maxWorkers=3', '--minWorkers=1', ...tests],
    ...(dev ? logicChecks.map(args => [process.execPath, ...args]) : [[process.execPath, '--test', 'scripts/lib/check.test.mjs', 'scripts/lib/validation-plan.test.mjs']]),
    [process.execPath, 'scripts/ipc-contract.mjs', ...(dev ? [] : ['--static'])],
    ['cargo', 'check', ...cargo, '--lib'],
  ];
  if (dev) commands.push(
    [process.execPath, 'node_modules/vite/bin/vite.js', 'build', '--outDir', 'artifacts/checks/' + crypto.randomUUID() + '/dist'],
    ['cargo', 'fmt', '--manifest-path', 'src-tauri/Cargo.toml', '--', '--check'],
    ['cargo', 'clippy', ...cargo, '--features', 'host-tests', '--all-targets', '--', '-D', 'warnings'],
    ['cargo', 'test', ...cargo, '--lib', '--', 'git::parse::tests::', 'performance::tests::'],
  );
  return commands;
}
if (isMain(import.meta.url)) {
  const [level, ...args] = process.argv.slice(2);
  const files = readdirSync(join(PROJECT, 'tests'), { recursive: true }).map(f => 'tests/' + f.split(sep).join('/')).filter(f => f.endsWith('.test.ts')).sort();
  const plan = checkPlan(level, files, args);
  const source = level === 'dev' ? sha256(JSON.stringify(workingFiles())) : null;
  let build;
  for (const [cmd, ...params] of plan) {
    console.log('[%s] %s %s', level, cmd === process.execPath ? 'node' : cmd, params.join(' '));
    const rustTests = cmd === 'cargo' && params[0] === 'test';
    const run = spawnSync(cmd, params, { cwd: PROJECT, encoding: 'utf8', stdio: rustTests ? ['ignore', 'pipe', 'inherit'] : 'inherit', shell: false, windowsHide: true, env: { ...process.env, CARGO_NET_OFFLINE: 'true' } });
    if (run.error) throw run.error;
    if (rustTests) {
      process.stdout.write(run.stdout || '');
      if (run.status === 0) {
        for (const suite of ['git::parse::tests::', 'performance::tests::']) assert(run.stdout.includes('test ' + suite), '未执行 Rust 测试组：' + suite);
      }
    }
    if (run.status !== 0) { process.exitCode = run.status || 1; break; }
    if (params.includes('--outDir')) build = params.at(-1).split('/')[2];
  }
  if (level === 'dev') {
    if (build && !process.exitCode) {
      assert.equal(sha256(JSON.stringify(workingFiles())), source, 'L2 期间源码已变动，请重新验证');
      await recordBuild(build);
      const base = join(PROJECT, 'artifacts', 'sandbox');
      plain(join(PROJECT, 'artifacts'));
      for (const folder of [base, join(base, 'l2')]) {
        if (!lstatSync(folder, { throwIfNoEntry: false })) mkdirSync(folder);
        plain(folder);
      }
      const proof = join(base, 'l2', source + '.json');
      const bytes = JSON.stringify({ level: 'dev', status: 'passed', source });
      if (!lstatSync(proof, { throwIfNoEntry: false })) writeFileSync(proof, bytes, { flag: 'wx' });
      regular(proof, 1024); assert.equal(readFileSync(proof, 'utf8'), bytes);
    }
    const report = await preview();
    console.log('清理预览（不删除）：', JSON.stringify({ files: report.paths, bytes: report.bytes, retained: report.keep.length, hash: report.hash }));
  }
}
