import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PROJECT, inside, samePath, sha256 } from './run.mjs';
import { assertPublicSourcePath, SOURCE_ENTRIES } from './source-archive.mjs';
import { checkSource } from './guest-source.mjs';

export function plain(directory) {
  assert(inside(PROJECT, directory) && samePath(realpathSync.native(directory), directory));
  for (let p = directory; !samePath(p, PROJECT); p = dirname(p)) {
    const stat = lstatSync(p);
    assert(stat.isDirectory() && !stat.isSymbolicLink(), '不允许映射链接或重定向目录。');
  }
}
export function regular(file, maxBytes = Infinity) {
  const stat = lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= maxBytes, '只允许有界普通文件。');
}
export const git = (args, stdin) => execFileSync('git', ['--no-replace-objects', '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', ...args],
  { cwd: PROJECT, input: stdin, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } });
export function workingFiles() {
  const names = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_ENTRIES]).toString('utf8').split('\0').filter(Boolean).sort();
  const files = [];
  for (const name of names) {
    assertPublicSourcePath(name);
    const file = join(PROJECT, name);
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    assert(samePath(realpathSync.native(file), file));
    regular(file, 8 * 1024 * 1024);
    const bytes = readFileSync(file);
    files.push({ name, bytes: bytes.length, sha256: sha256(bytes) });
  }
  checkSource(files, false);
  return files;
}
