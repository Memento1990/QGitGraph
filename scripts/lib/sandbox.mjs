import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace = 'C:/QG';
const message = 'Test repositories require a private Windows Sandbox directory under C:/QG.';

export function assertFixtureDirectory(directory) {
  assert(process.platform === 'win32' && userInfo().username.toLowerCase() === 'wdagutilityaccount', message);
  const root = resolve(workspace), full = resolve(directory);
  const marker = join(root, '.fixture-run'), id = process.env.QG_SANDBOX_RUN_ID;
  assert(id && /^[a-f0-9-]{36}$/.test(id) && lstatSync(marker, { throwIfNoEntry: false })?.isFile() && readFileSync(marker, 'utf8') === id, message);
  assert(full.toLowerCase().startsWith(root.toLowerCase() + sep) && !full.slice(2).includes(':'), message);
  // 先检查已存在的祖先，避免在映射或重定向的目录下留下半成品。
  for (let p = full; ; p = dirname(p)) {
    const info = lstatSync(p, { throwIfNoEntry: false });
    if (info) assert(info.isDirectory() && !info.isSymbolicLink() && realpathSync.native(p).toLowerCase() === p.toLowerCase(), message);
    if (p.toLowerCase() === root.toLowerCase()) { assert(info, message); break; }
  }
}

const reports = ['frontend.json', 'graph-report.json', 'scripts.json', 'rust-unit.json', 'rust-integration.json'];
export function isSandboxReport(name) {
  return reports.includes(name) || ['rust-unit.log', 'rust-integration.log', 'done.json'].includes(name);
}

// 只读取固定的一级文件名。Rust 发行验证还要求与报告摘要一致的原始命令日志。
export async function collectReports(source, target, inputs = {}) {
  assertFixtureDirectory(source);
  if (resolve(target).toLowerCase() !== resolve('C:/QGOutput').toLowerCase()) assertFixtureDirectory(target);
  const dest = await lstat(target);
  assert(dest.isDirectory() && !dest.isSymbolicLink() && (await readdir(target)).length === 0, 'Expected empty report directory without links.');

  const selected = new Map();
  async function check(name) {
    const file = inputs[name] ?? join(source, name);
    assertFixtureDirectory(dirname(file));
    const info = await lstat(file);
    assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= 32 * 1024 * 1024, 'Invalid report file or link.');
    const bytes = await readFile(file);
    selected.set(name, bytes);
    return bytes;
  }
  for (const name of reports) {
    if (!lstatSync(inputs[name] ?? join(source, name), { throwIfNoEntry: false })) continue;
    const data = JSON.parse((await check(name)).toString('utf8').replace(/^\uFEFF/, ''));
    if (name === 'graph-report.json') {
      assert.equal(data.kind, 'vue-desktop');
      // 场景对象包含提交、Diff 和界面快照，宿主只需要判定结果。
      for (const result of data.results) delete result.observed;
      delete data.processes;
      if (data.cleanup?.stopped) data.cleanup.stopped = data.cleanup.stopped.length;
      selected.set(name, JSON.stringify(data, null, 2));
    }
    if (name === 'rust-unit.json' || name === 'rust-integration.json') {
      const log = name.replace('.json', '.log');
      assert.equal(data.log?.path, log);
      assert.equal(createHash('sha256').update(await check(log)).digest('hex'), data.log.sha256);
    }
  }
  for (const [name, bytes] of selected) await writeFile(join(target, name), bytes, { flag: 'wx' });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inputs = { 'graph-report.json': 'C:/QG/src/artifacts/graph/report.json' };
  for (const kind of ['unit', 'integration']) for (const extension of ['json', 'log']) {
    const file = 'rust-' + kind + '.' + extension;
    inputs[file] = join('C:/QG/reports/rust', file);
  }
  await collectReports('C:/QG/reports', 'C:/QGOutput', inputs);
}
