import assert from 'node:assert/strict';
import test from 'node:test';
import { safeTests, checkPlan } from '../check.mjs';

test('宿主拒绝未审查、新增、子目录或冒用安全名称的测试', () => {
  assert.deepEqual(safeTests(['tests/graph.test.ts']), ['tests/graph.test.ts']);
  for (const name of ['tests/unknown.test.ts', 'tests/folder/graph.test.ts', '../graph.test.ts', 'tests/graph.test.ts.old']) {
    assert.throws(() => safeTests([name]), /未审查/);
  }
});
test('宿主快速验证不得执行集成测试、沙箱、安装器、裸 cargo test', () => {
  const list = ['tests/graph.test.ts', 'tests/vue-diff-controller.test.ts'];
  assert.throws(() => checkPlan('release', list));
  const plan = checkPlan('fast', list, ['tests/graph.test.ts']);
  assert.ok(plan.flat().includes('tests/graph.test.ts'));
  assert.ok(!plan.flat().includes('tests/vue-diff-controller.test.ts'));
  assert.throws(() => checkPlan('fast', list, ['--help']));
  for (const cmd of checkPlan('dev', list)) {
    assert.doesNotMatch(cmd.join(' '), /test-sandbox|test-installer|--all-targets.*test|--tests\b/);
    if (cmd[0] === 'cargo' && cmd[1] === 'test') {
      assert.ok(cmd.includes('--lib') && cmd.includes('--offline') && cmd.includes('git::parse::tests::'));
    }
  }
});
