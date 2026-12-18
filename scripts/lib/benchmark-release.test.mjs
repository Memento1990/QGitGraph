import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { PROJECT } from './run.mjs';
import { parseOptions } from '../test-vue-desktop.mjs';
import { parseBenchmarkOptions, READ_BENCHMARK } from '../benchmark-release.mjs';
import { compareRound, exceeds, verdict, idleSummary, STAGES } from './benchmark-stats.mjs';
import { uxIndex, uxName, pngSize } from './ux-evidence.mjs';

const args = ['--binary', 'b', '--driver', 'd', '--output', join(PROJECT, 'artifacts/unused')];
test('strict fixture-only interfaces; no filtered or assisted UX', () => {
  assert.equal(parseOptions([...args, '--ux']).suite, 'full');
  for (const invalid of [['--only', 'window'], ['--suite', 'smoke'], ['--expand-local-list']]) assert.throws(() => parseOptions([...args, '--ux', ...invalid]));
  const full = [...args, '--before', 'a', '--tauri-driver', 't', '--git', 'g'];
  assert.equal(parseBenchmarkOptions(full).before, 'a');
  for (const invalid of [args, [...full, '--samples', '1'], [...full, '--repo', 'private'], [...full, '--before', 'a']]) assert.throws(() => parseBenchmarkOptions(invalid));
  new Function(READ_BENCHMARK);
  assert(!/__TAURI__|dispatchEvent|\.click\(|\.scrollTop\s*=(?!=)|localStorage/.test(READ_BENCHMARK));
});

test('P-02 uses strict relative AND absolute limits, without rounding', () => {
  for (const [p, threshold] of [['p50', 1100], ['p95', 1200]]) {
    assert(!exceeds(1000, threshold, p)); assert(!exceeds(100, 150, p));
    assert(!exceeds(100, 145, p)); assert(!exceeds(2000, 2070, p));
    assert(exceeds(1000, threshold + 0.01, p)); assert(exceeds(100, 150.01, p));
    assert(!exceeds(200, 100, p));
  }
});
function rows() {
  return ['before', 'binary'].flatMap(version => ['cold', 'warm'].flatMap(cache => Array.from({ length: 20 }, (_, index) => ({
    version, cache, index, timings: Object.fromEntries(STAGES.map(key => [key, 1000])),
  }))));
}
function slow(cache, n = 20) {
  const samples = rows();
  for (const row of samples) if (row.version === 'binary' && row.cache === cache && row.index < n) row.timings.open = 1300;
  return compareRound(samples);
}
test('independent cells, no pooled percentile or borrowed repeat', () => {
  assert.equal(STAGES.length, 6); const normal = compareRound(rows());
  assert.equal(verdict(normal), 'passed'); assert.equal(normal.cells.length, 12);
  const cold = slow('cold', 2); assert.deepEqual(cold.breaches, ['cold.open.p95']);
  assert.equal(verdict(cold), 'retest'); assert.equal(verdict(cold, slow('cold')), 'failed');
  assert.equal(verdict(cold, normal), 'passed'); assert.equal(verdict(cold, slow('warm')), 'passed');
  const otherQuantile = rows();
  for (const row of otherQuantile) if (row.version === 'binary' && row.cache === 'cold') row.timings.open = 1150;
  assert.equal(verdict(cold, compareRound(otherQuantile)), 'passed');
});
test('missing, invalid, failed or duplicate samples cannot certify either round', () => {
  const incomplete = compareRound(rows().slice(1));
  assert.equal(verdict(incomplete), 'blocked'); assert.equal(verdict(slow('cold'), incomplete), 'blocked');
  const samples = rows(); samples[0].timings.open = NaN;
  const cell = compareRound(samples).cells.find(item => item.cache === 'cold' && item.stage === 'open');
  assert.equal(cell.before.valid, 19); assert.equal(cell.before.failures, 1); assert.equal(cell.binary.valid, 20);
  assert.equal(verdict(compareRound(samples)), 'blocked');
  samples[0].timings.open = 100; samples[0].failedStage = 'open';
  assert.equal(verdict(compareRound(samples)), 'blocked');
  samples[0].index = 20; assert.throws(() => compareRound(samples));
  samples[0] = samples[1]; assert.throws(() => compareRound(samples));
});
test('P-03 idle uses exact process lifetime, private bytes and actual wall interval', () => {
  const p = (pid, creationTime, cpuSeconds) => ({ pid, creationTime, cpuSeconds, privateBytes: 1024 });
  const samples = [{ ms: 300, processes: [p(1,'a',1),p(2,'b',2)] }, { ms: 2300, processes: [p(1,'a',1.25),p(2,'c',5)] }];
  const summary = idleSummary(samples); assert.equal(summary.oneCoreCpuPercent, 12.5); assert.equal(summary.privateBytes.p95, 2048); assert.equal(summary.windowMs, 2000);
  assert.throws(() => idleSummary(samples.slice(1)));
});

test('V-02 exact names, run and binary binding; no substitution or undersized frame', () => {
  const runId = '11111111-1111-4111-8111-111111111111', hash = 'a'.repeat(64);
  const files = ['dark', 'light'].flatMap(theme => Array.from({ length: 20 }, (_, i) => ({ name: uxName(i+1, theme), sha256: hash, width: 1455, height: 950, bytes: 1344 })));
  assert.equal(files[0].name, 'ux-01-dark.png'); assert.equal(files.at(-1).name, 'ux-20-light.png');
  const index = uxIndex(runId, hash, files); assert.equal(index.runId, runId); assert.equal(index.binary.sha256, hash); assert.equal(index.status, 'passed');
  for (const entries of [files.slice(1), [...files, files[0]], [files[1], ...files.slice(1)], ...[{ bytes: 8388609 }, { width: 1000 }, { height: 951 }, { sha256: '' }, { name: '../ux-01-dark.png' }].map(change => [{ ...files[0], ...change }, ...files.slice(1)])]) assert.throws(() => uxIndex(runId, hash, entries));
  assert.throws(() => uxIndex('', hash, files)); assert.throws(() => uxIndex(runId, 'bad', files));
  assert.throws(() => uxName(21, 'light')); assert.throws(() => uxName(1, 'system'));
  assert.throws(() => pngSize(Buffer.alloc(80)));
});

test('all twenty real capture points exist once, using the WebView screenshot endpoint only', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = file => readFile(new URL(file, import.meta.url), 'utf8');
  const source = await read('../test-vue-desktop.mjs') + await read('./ux-flow.mjs');
  const ids = [...source.matchAll(/await capture[(]([0-9]+)/g)].map(match => Number(match[1]));
  assert.deepEqual(ids.sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  const evidence = await read('./ux-evidence.mjs');
  assert(evidence.includes("wd.call('GET', `${wd.prefix}/screenshot`)"));
  assert(!/CopyFromScreen|PrintWindow|native-snapshot|dispatchEvent|__TAURI__/.test(source + evidence));
});

test('legacy suite migration: no second desktop launch path and no lost metadata checks', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  const flow = readFileSync(join(PROJECT, 'scripts/lib/ux-flow.mjs'), 'utf8');
  for (const detail of ['complete tag annotation', 'named scope', 'scope restored', 'Inline details']) assert(flow.includes(detail));
  assert.equal(existsSync(join(PROJECT, 'scripts/test-desktop.mjs')), false);
});

test('a wide startup frame is not a settled measurement viewport', async () => {
  const { measurementViewport } = await import('./ux-evidence.mjs');
  assert(!measurementViewport({ width: 1280, height: 820, dpr: 1 }));
  assert(!measurementViewport({ width: 1455, height: 820, dpr: 1 }));
  assert(measurementViewport({ width: 1455, height: 950, dpr: 1 }));
  assert(!measurementViewport({ width: 1455, height: 950, dpr: 0 }));
});

test('viewport restore corrects a maximized window whose first rect update was ignored', async () => {
  const { restoreViewport } = await import('./ux-evidence.mjs');
  let calls = 0;
  const wd = { prefix: '/session/test', call: async (method, where, size) => {
    assert.equal(method, 'POST'); assert.equal(where, '/session/test/window/rect');
    assert.deepEqual(size, { width: 1455, height: 950 }); calls++;
  } };
  await restoreViewport(wd, async () => ({ width: calls < 2 ? 1920 : 1455, height: calls < 2 ? 1080 : 950, dpr: 1 }));
  assert.equal(calls, 2);
});

test('cancel observes a matching busy patch and a native button before clicking; misses are never accepted', async () => {
  const { cancelVisiblePatch } = await import('../test-vue-desktop.mjs');
  const active = { path: 'a', busy: 'true', button: { 'element-6066-11e4-a52e-4f735466cecf': 'native-element' } };
  const clicked = [];
  for (const view of [null, { ...active, path: 'b' }, { ...active, busy: 'false' }, { ...active, button: null }, active]) {
    const wd = { script: async () => view, clickElement: async id => clicked.push(id) };
    assert.equal(await cancelVisiblePatch(wd, 'a'), view === active);
  }
  assert.deepEqual(clicked, ['native-element']);
});

test('startup timing ends only after default viewport, profile theme and locale are ready', async () => {
  const { startupReady } = await import('../benchmark-release.mjs');
  const settled = { width:1280, height:820, dpr:1, theme:'dark', lang:'en' };
  assert(startupReady(settled));
  for (const patch of [{width:0}, {height:950}, {lang:'zh-CN'}, {theme:'light'}, {dpr:0}]) assert(!startupReady({...settled, ...patch}));
});

test('visual review regressions are guarded by the native workbench checks', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../test-vue-desktop.mjs', import.meta.url), 'utf8');
  assert(app.includes('Direct open must not report a cancelled or incomplete directory scan.'));
  assert(app.includes('heading.getBoundingClientRect().left - body.getBoundingClientRect().left'));
});
