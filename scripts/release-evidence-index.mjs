#!/usr/bin/env node
import assert from 'node:assert/strict';
import { lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PROJECT, fingerprint, inside, isMain, parseArgs } from './lib/run.mjs';
import { requiredReleaseKinds, validateReleaseEvidenceIndex } from './lib/release.mjs';

export function parseEvidenceIndexArgs(argv) {
  const options = parseArgs(argv, { values: ['run', 'receipt', 'output', 'desktop-kind', 'binary', 'installer'], flags: ['help'] });
  options['desktop-kind'] ??= 'vue-desktop'; requiredReleaseKinds(options['desktop-kind']);
  return options;
}
export async function createReleaseEvidenceIndex({ runId, receiptSha256, output, desktopKind = 'vue-desktop', binary, installer, ...extra } = {}) {
  assert(runId && receiptSha256 && !Object.keys(extra).length, 'Specify one final sandbox receipt with --run and --receipt, not individual reports.');
  assert(binary && installer, 'Vue release evidence indexing requires the actual --binary and --installer.');
  const index = { schemaVersion: 2, runId, receiptSha256 };
  await validateReleaseEvidenceIndex(index, { binary: await fingerprint(binary), installer: await fingerprint(installer), binaryModifiedAt: (await lstat(binary)).mtimeMs, desktopKind });
  const run = join(PROJECT, 'artifacts/sandbox', runId);
  const target = resolve(output ?? join(run, 'evidence-index.json'));
  assert(!inside(join(run, 'output'), target), 'Do not change the sandbox output set.');
  await writeFile(target, JSON.stringify(index, null, 2), { flag: 'wx' });
  return index;
}
export async function main(argv = process.argv.slice(2)) {
  const options = parseEvidenceIndexArgs(argv);
  if (options.help) {
    console.log('node scripts/release-evidence-index.mjs --run <sandbox-id> --receipt <receipts.json SHA-256> --binary <exe> --installer <setup.exe> [--output <new-index.json>] [--desktop-kind vue-desktop]\nRechecks one complete final run in artifacts/sandbox/<id>. No diagnostic, pre-upgrade or individual reports.');
    return;
  }
  const index = await createReleaseEvidenceIndex({ runId: options.run, receiptSha256: options.receipt, output: options.output, desktopKind: options['desktop-kind'], binary: options.binary, installer: options.installer });
  console.log(JSON.stringify({ status: 'qualified-local-release-evidence', ...index, output: resolve(options.output ?? join(PROJECT, 'artifacts/sandbox', index.runId, 'evidence-index.json')) }));
}
if (isMain(import.meta.url)) await main();
