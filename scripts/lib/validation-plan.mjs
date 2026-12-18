import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

const diagnostics = ['logic', 'scripts', 'integration', 'desktop', 'ux', 'performance', 'installation'];
export function validationPlan(argv) {
  const [command, name, ...options] = argv;
  let scope, cause;
  if (command === '--final' && argv.length === 1) scope = 'final';
  else if (command === '--scripts-only' && argv.length === 1) scope = 'scripts';
  else {
    assert(command === '--diagnose' && diagnostics.includes(name), '必须指定 --final 或 --diagnose 及有效专项');
    scope = name;
    if (options.length) {
      assert(scope !== 'logic' && options.length === 4 && options[0] === '--root-cause' && options[2] === '--fix', '专项根因和修复必须同时指定');
      cause = { root: options[1], fix: options[3] };
    }
  }
  return { scope, cause, mode: scope === 'final' ? 'release' : 'diagnostic', instance: scope !== 'logic',
    compare: ['final','performance'].includes(scope), install: ['final','installation'].includes(scope) };
}

const inputNames = ['project.json', 'project.tar', 'run.ps1', 'guest-source.mjs'];
export function matchesInput(wanted, receipt, entries) {
  if (receipt.source !== wanted.source || receipt.beforeSource !== wanted.beforeSource || !Array.isArray(entries)) return false;
  const files = [...inputNames];
  if (wanted.beforeSource) files.push('before.json', 'before.tar');
  if (wanted.promoted) files.push('promoted.sha256');
  return isDeepStrictEqual(entries.filter(e => e.folder !== 'QGInput'), wanted.tools)
    && isDeepStrictEqual(entries.filter(e => e.folder === 'QGInput').map(e => e.name).sort(), files.sort())
    && entries.find(e => e.name === 'project.json')?.sha256 === wanted.source
    && entries.find(e => e.name === 'before.json')?.sha256 === wanted.beforeSource;
}

export function validateInputFiles(entries, actual, digest) {
  const inputs = entries.filter(item => item.folder === 'QGInput');
  const allowed = new Set([...inputNames, 'before.json', 'before.tar', 'promoted.sha256']);
  assert.deepEqual([...actual].sort(), ['inputs.json', ...inputs.map(item => item.name)].sort(), '复用目录内容不完整或有额外文件');
  for (const { name, sha256 } of inputs) {
    assert(allowed.delete(name), '输入名称不允许或重复');
    assert(/^[a-f0-9]{64}$/.test(sha256) && digest(name) === sha256, '只读输入已变化：' + name);
  }
}

// 宿主逻辑诊断只运行逐项审查过的文件；混合文件限已审查的纯测试分组。
export const logicChecks = [
  ['--test', 'scripts/lib/check.test.mjs', 'scripts/lib/retention.test.mjs', 'scripts/lib/validation-plan.test.mjs',
    'scripts/lib/benchmark-release.test.mjs', 'scripts/lib/failure-gate.test.mjs', 'scripts/lib/guest-scope.test.mjs', 'scripts/lib/final-evidence.test.mjs',
    'scripts/lib/local-path.test.mjs', 'scripts/lib/normal-launch.test.mjs'],
  ['--test', '--test-name-pattern=^pure:', 'scripts/lib/sandbox.test.mjs', 'scripts/lib/diagnostic-reports.test.mjs'],
  ['--test', '--test-name-pattern=release entry points default|Vue full report requires|Vue full rejects|Vue release evidence strictly', 'scripts/lib/helpers.test.mjs'],
];
