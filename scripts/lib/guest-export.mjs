// 独立入口避免顶层 await 经 release → run → sandbox 等待自身完成。
import assert from 'node:assert/strict';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertFixtureDirectory, collectReports, failureMarker, reportInputs } from './sandbox.mjs';

try {
  const reports = join(process.env.QG_LOCAL_WORK, 'reports');
  const paths = assertFixtureDirectory(reports);
  const inputs = reportInputs(paths, reports, paths.output);
  const file = join(paths.work, 'context.json'), stat = await lstat(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 4096);
  const context = JSON.parse(await readFile(file, 'utf8'));
  await collectReports(reports, paths.output, inputs, context);
} catch (error) {
  console.log('QG_DIAG=' + failureMarker(error));
  process.exitCode = 1;
}
