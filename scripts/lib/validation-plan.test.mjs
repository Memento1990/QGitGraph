import assert from 'node:assert/strict';
import test from 'node:test';
import { validationPlan, matchesInput, validateInputFiles } from './validation-plan.mjs';

const diagnostic = name => validationPlan(['--diagnose', name]);
test('仅显式最终命令能选择全套；错误参数不能退回全套', () => {
  for (const args of [[], ['--diagnose'], ['--diagnose', 'final'], ['--diagnose', 'desktop', '--final'], ['--final', 'ux'], ['--final', '--cause', 'x'], ['--diagnose', '../ux'], ['--diagnose', 'installation', '--fix', 'example']]) {
    assert.throws(() => validationPlan(args), JSON.stringify(args));
  }
  assert.equal(validationPlan(['--scripts-only']).scope, 'scripts');
  assert.equal(validationPlan(['--final']).mode, 'release');
  assert.equal(diagnostic('logic').instance, false);
  for (const scope of ['scripts', 'integration', 'desktop', 'ux', 'performance', 'installation']) {
    const plan = diagnostic(scope);
    assert.equal(plan.scope, scope); assert.equal(plan.mode, 'diagnostic'); assert(plan.instance);
    assert.equal(plan.compare, scope === 'performance');
    assert.equal(plan.install, scope === 'installation');
  }
  const final = validationPlan(['--final']);
  assert(final.compare && final.install && final.instance);
});

test('同源、同基线和同工具才可复用；不能从来宾回传路径取输入', () => {
  const hash = 'a'.repeat(64), other = 'b'.repeat(64);
  const tools = [{ name: 'git.tar', folder: 'QGKit0', sha256: hash }];
  const wanted = { source: hash, beforeSource: other, tools, promoted: false };
  const entries = [...tools, ...['project.json','project.tar','before.json','before.tar','run.ps1','guest-source.mjs'].map(name => ({ folder: 'QGInput', name, sha256: name === 'before.json' ? other : hash }))];
  const info = { source: hash, beforeSource: other };
  assert(matchesInput(wanted, info, entries));
  for (const change of [{source: other}, {beforeSource: undefined}, {promoted: true}, {tools: [{ ...tools[0], sha256: other }]}]) assert(!matchesInput({ ...wanted, ...change }, info, entries));
  assert(!matchesInput(wanted, info, [...entries, { ...tools[0], folder: 'QGOutput' }]));
  assert(!matchesInput(wanted, info, [...entries, entries.at(-1)]));
  const files = entries.slice(1).map(e => e.name).concat('inputs.json');
  assert.doesNotThrow(() => validateInputFiles(entries, files, name => name === 'before.json' ? other : hash));
  assert.throws(() => validateInputFiles(entries, files, () => other));
  assert.throws(() => validateInputFiles(entries, [...files, 'unexpected'], () => hash));
  assert.throws(() => validateInputFiles([...entries, {folder:'QGInput',name:'../output',sha256:hash}], files, () => hash));
});

test('宿主纯逻辑检查不启动来宾，最终入口先核查停跑记录和同源 L2', async () => {
  const { readFile } = await import('node:fs/promises');
  const { logicChecks } = await import('./validation-plan.mjs');
  for (const args of logicChecks) {
    assert.equal(args[0], '--test');
    assert(args.slice(1).every(a => a.startsWith('--test-name-pattern=') || a.startsWith('scripts/lib/') && a.endsWith('.test.mjs')));
  }
  const entry = await readFile(new URL('../test-sandbox.mjs', import.meta.url), 'utf8');
  const run = entry.indexOf('mkdirSync(run)');
  for (const key of ['await assertFinalAllowed(sourceHash)', 'L2 通过记录', 'validateInputFiles(entries', 'if (!plan.instance)']) {
    assert(entry.indexOf(key) >= 0 && entry.indexOf(key) < run);
  }
  assert(entry.includes('QG_LOCAL_INPUT: input') && entry.includes('mkdirSync(output)'));
  assert(entry.includes('await recordOutcome(receipt, result, cause)'));
});

test('送测来源在暂存前后按同一文件名顺序生成，清理与本地运行互斥', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = file => readFile(new URL(file, import.meta.url), 'utf8');
  assert((await read('./validation-source.mjs')).includes('filter(Boolean).sort()'));
  for (const file of ['./retention-windows.ps1', './sandbox-guest.ps1']) {
    const source = await read(file);
    assert(source.includes('QGitGraph.LocalValidation') && source.includes('WaitOne(0)') && source.includes('ReleaseMutex()'));
  }
});
