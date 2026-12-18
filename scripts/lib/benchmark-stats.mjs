import assert from 'node:assert/strict';
import { percentile } from './metrics.mjs';

export const STAGES = Object.freeze(['startup', 'open', 'select', 'firstDiff', 'switchFile', 'refresh']);
export const COUNT = 20;
const versions = ['before', 'binary'], caches = ['cold', 'warm'];
const quantiles = values => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95) });

export function exceeds(a, b, key) {
  assert(['p50', 'p95'].includes(key) && [a, b].every(x => Number.isFinite(x) && x > 0));
  return b - a > 50 && b * 100 > a * (key === 'p50' ? 110 : 120);
}

// Each row belongs to just one version, one iteration, one cache state and one round.
export function compareRound(rows) {
  const seen = new Set(), cells = [], breaches = [];
  for (const { version, cache, index } of rows) {
    const id = `${version}/${cache}/${index}`;
    assert(versions.includes(version) && caches.includes(cache) && Number.isSafeInteger(index) && index >= 0 && index < COUNT && !seen.has(id));
    seen.add(id);
  }
  let complete = true;
  for (const cache of caches) for (const stage of STAGES) {
    const cell = { cache, stage };
    for (const version of versions) {
      const group = rows.filter(row => row.version === version && row.cache === cache);
      const values = group.filter(row => row.failedStage !== stage).map(row => row.timings[stage]).filter(x => Number.isFinite(x) && x > 0);
      const failures = group.filter(row => row.failedStage === stage || Object.hasOwn(row.timings, stage) && !(Number.isFinite(row.timings[stage]) && row.timings[stage] > 0)).length;
      cell[version] = { valid: values.length, failures, missing: Math.max(0, COUNT - values.length - failures), ...quantiles(values) };
    }
    if (Math.min(cell.before.valid, cell.binary.valid) < COUNT) complete = false;
    else for (const key of ['p50', 'p95']) {
      const a = cell.before[key], b = cell.binary[key];
      cell[key] = { deltaMs: b - a, deltaPercent: (b - a) * 100 / a, exceeded: exceeds(a, b, key) };
      if (cell[key].exceeded) breaches.push(`${cache}.${stage}.${key}`);
    }
    cells.push(cell);
  }
  return { complete, cells, breaches };
}

export function verdict(first, repeat) {
  if (!first.complete || repeat && !repeat.complete) return 'blocked';
  if (!first.breaches.length) return 'passed';
  if (!repeat) return 'retest';
  return first.breaches.some(key => repeat.breaches.includes(key)) ? 'failed' : 'passed';
}

export function idleSummary(samples) {
  assert(samples.length >= 2);
  const last = new Map(), bytes = [];
  let cpu = 0, previous = -Infinity;
  for (const { ms, processes } of samples) {
    assert(Number.isFinite(ms) && ms > previous && processes.length); previous = ms;
    let total = 0;
    for (const { pid, creationTime, cpuSeconds, privateBytes } of processes) {
      const id = `${pid}:${creationTime}`, prior = last.get(id) ?? cpuSeconds;
      assert(Number.isFinite(cpuSeconds) && cpuSeconds >= prior && Number.isFinite(privateBytes) && privateBytes >= 0);
      cpu += cpuSeconds - prior; last.set(id, cpuSeconds); total += privateBytes;
    }
    bytes.push(total);
  }
  const windowMs = previous - samples[0].ms;
  return { count: samples.length, windowMs, oneCoreCpuPercent: 100000 * cpu / windowMs, privateBytes: quantiles(bytes) };
}
