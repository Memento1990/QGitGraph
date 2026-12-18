import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, classify, validateApproval } from './retention.mjs';

const source = letter => letter.repeat(64);
const step = (a, b, status = 'passed') => ({ beforeSource: source(a), source: source(b), status, mode: 'release', scope: 'final', checked: true, visual: 'passed' });
const ab = advance([], step('a', 'b'));
const bc = advance(ab, step('b', 'c'));
const record = { owned: true, complete: true, kind: 'input', sources: [source('a')], free: true, matched: true, links: 1 };
test('仅在 B/C 验收通过后淘汰 A，不能按名称、日期、重试或未知节点切换', () => {
  assert.deepEqual(ab, ['a', 'b'].map(source));
  assert.deepEqual(bc, ['b', 'c'].map(source));
  for (const status of ['failed', 'blocked', 'unknown']) assert.deepEqual(advance(ab, step('b', 'c', status)), ab);
  for (const change of [{ checked: false }, { mode: 'scripts-only' }, { mode: 'diagnostic' }, { scope: 'performance' }, { scope: undefined }, { visual: 'pending' }]) assert.deepEqual(advance(ab, { ...step('b','c'), ...change }), ab);
  assert.throws(() => advance(ab, step('a', 'c')));
  assert.throws(() => advance(ab, step('b', 'a')));
  assert.deepEqual(advance(ab, step('a', 'b')), ab);
});
test('两代基线、共享输入、未解决证据、硬链接与未知所有权均保留', () => {
  assert.equal(classify(record, ab), '当前或上一基线');
  assert.equal(classify(record, bc), '候选');
  assert.equal(classify({ ...record, kind: 'comparison', sources: ab }, bc), '候选');
  assert.equal(classify({ ...record, kind: 'comparison', sources: bc }, bc), '当前或上一基线');
  for (const change of [{ sources: ab }, { shared: true }, { pinned: true }, { owned: false }, { free: false }, { matched: false }, { complete: false }, { links: 2 }, { reparse: true }, { tracked: true }, { kind: 'backup' }, { kind: 'report' }, { kind: 'release' }, { kind: 'failure' }]) {
    assert.notEqual(classify({ ...record, ...change }, bc), '候选');
  }
  assert.notEqual(classify(record, []), '候选');
});
test('变动和部分清理后的旧授权都不能复用', () => {
  const approved = { hash: source('a'), paths: ['one', 'two'] };
  validateApproval(approved, structuredClone(approved));
  for (const change of [{ hash: source('b') }, { paths: ['one'] }, { paths: ['two', 'one'] }, { paths: [] }]) {
    assert.throws(() => validateApproval(approved, { ...approved, ...change }));
  }
});

test('不允许无效证据、失败或缺少视觉签收覆盖已有基线', () => {
  assert.throws(() => advance(ab, { ...step('b','c'), source: 'not-a-hash' }));
  assert.throws(() => advance(ab, step('b', 'b')));
  assert.deepEqual(advance(ab, { ...step('b','c'), visual: undefined }), ab);
  assert.notEqual(classify({ ...record, sources: ['x'] }, bc), '候选');
  assert.notEqual(classify({ ...record, kind: 'cache', complete: false }, bc), '候选');
});

test('不能晋升残缺或重复的历史节点', () => {
  for (const invalid of [[source('a')], [source('a'),source('a')]]) assert.throws(() => advance(invalid, step('a','b')));
});

test('滚动后只保留新一轮两份独立基线，不再保留上一轮的 B 副本', async () => {
  const { retentionInputs } = await import('./retention.mjs');
  const runs = [{ receipt: step('a','b'), inputs: inputsFor('a','b') }, { receipt: step('b','c'), inputs: inputsFor('b','c') }];
  function inputsFor(a,b) { return [{ folder: 'QGInput', name: 'before.tar', sha256: source(a) }, { folder: 'QGInput', name: 'project.tar', sha256: source(b) }]; }
  const selection = retentionInputs(runs);
  assert.deepEqual(selection.map(r => classify({ ...record, ...r }, bc)), ['候选','候选','当前或上一基线','当前或上一基线']);
  assert.throws(() => retentionInputs([{ ...runs[1], inputs: [] }]));
  assert.throws(() => retentionInputs([{ ...runs[1], inputs: [...runs[1].inputs, runs[1].inputs[0]] }]));
});
