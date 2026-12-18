import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

// Also shipped by itself in the pinned input. Never load project code to validate either tree.
const { basename, dirname, join, resolve } = win32;
const message = 'Local L3 requires a verified, run-owned Windows workspace.';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const component = part => part && !/[. ]$|[\x00-\x1f:*?"<>|\\]/.test(part) && !/^(?:\.git$|(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$))/i.test(part);

// Check the raw components before join/resolve can erase traversal or a Win32 alias.
export function localPath(value) {
  assert(typeof value === 'string' && /^[a-z]:[\\/]/i.test(value) && value.slice(3).split(/[\\/]/).every(component), message);
  return win32.normalize(value);
}

export function localPaths(env, entry, fromInput = false) {
  const work = localPath(env.QG_LOCAL_WORK), input = localPath(env.QG_LOCAL_INPUT);
  const id = env.QG_SANDBOX_RUN_ID, base = dirname(dirname(work)), inputId = basename(dirname(input));
  assert(uuid.test(id) && uuid.test(inputId) && /\\artifacts\\sandbox$/i.test(base), message);
  assert(same(work, join(base, id, 'work')) && same(input, join(base, inputId, 'input')), message);
  const src = join(work, 'src'), tmp = join(work, 'tmp');
  assert(same(localPath(entry), fromInput ? join(input, 'guest-source.mjs') : join(src, 'scripts/lib/sandbox.mjs')), message);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert(same(localPath(env[key]), tmp), message);
  return { work, input, src, tmp, output: join(base, id, 'output') };
}

// Only synthetic, non-Git archive candidates need a parent outside the checkout.
export function isolatedAuditParent(local, paths) {
  const dir = localPath(local), project = dirname(dirname(dirname(dirname(paths.work))));
  const relative = win32.relative(project, dir);
  assert(win32.isAbsolute(relative) || relative.startsWith('..' + win32.sep), message);
  return join(dir, 'Temp');
}

// Inspect ancestors first; the last components of a new fixture may not exist yet.
export function checkLocalDirectory(directory, allowMissing = false) {
  const parents = [];
  for (let p = directory; p !== dirname(p); p = dirname(p)) parents.push(p);
  for (const p of parents.reverse()) {
    const info = lstatSync(p, { throwIfNoEntry: false });
    if (!info && allowMissing) return;
    assert(info?.isDirectory() && !info.isSymbolicLink() && same(realpathSync.native(p), p), message);
  }
}

function regular(file) {
  const info = lstatSync(file);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && same(realpathSync.native(file), file), message);
  return info;
}

export function checkedLocalPaths(entry, fromInput = false) {
  assert(process.platform === 'win32', message);
  const paths = localPaths(process.env, entry, fromInput);
  for (const folder of [paths.src, paths.tmp, paths.input, dirname(entry)]) checkLocalDirectory(folder);
  regular(entry);
  assert(!lstatSync(join(paths.src, '.git'), { throwIfNoEntry: false }), message);
  const barrier = join(paths.work, '.git'), expected = 'not-a-repository:' + process.env.QG_SANDBOX_RUN_ID;
  assert(regular(barrier).size === expected.length && readFileSync(barrier, 'ascii') === expected, message);
  const marker = join(paths.work, '.fixture-run');
  assert(regular(marker).size === 36 && readFileSync(marker, 'utf8') === process.env.QG_SANDBOX_RUN_ID, message);
  return paths;
}

export const baseline = 'aa65385cb62a708248e16b906e73c2e0c07d953f';
export const tree = '38a0b5736b66c35b2adf8346a979676706a178de';
const pins = {
  'package.json': '46c45e7a70dad18ac762f5219f81cc79b62db3ec20e2b11095e5869717880641',
  'package-lock.json': 'a94597fa2511cde009686c8dcbc8a177046d3ea79ee58e0f12123962143f1b06',
  'src-tauri/Cargo.toml': 'f66b9c2a0a60704f868f610d4d8be5fd216631d5d38a68bee1760049c1f60f69',
  'src-tauri/Cargo.lock': 'ab0fa7a40ae8c58c8813cd2c8c0396fcf2c4bd7e02f38f9da423d94f1683a78c',
  'src-tauri/tauri.conf.json': '6a373c593dace5442420cd7cf24dfa307c39f4c5ac5bc1d22545dcdf6db63295',
  'vite.config.ts': '6e9e33fdd3f7705d3c93ea106b01936f894b8378e9d23e087641355e74cb8a24',
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function checkSource(files, before) {
  const names = new Set();
  for (const { name, bytes, sha256 } of files) {
    assert(name && !name.startsWith('-') && name.split('/').every(component));
    assert(!names.has(name.toLowerCase()), 'duplicate source path'); names.add(name.toLowerCase());
    assert(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= 8 * 1024 * 1024 && /^[a-f0-9]{64}$/.test(sha256));
  }
  for (const [name, expected] of Object.entries(pins)) {
    const file = files.find(item => item.name === name);
    assert(file, `missing source: ${name}`);
    if (before) assert.equal(file.sha256, expected, `A-01: ${name}`);
  }
}

// Executed from the hash-pinned input, independently of both extracted trees.
export function verifySource(root, files, before, phase) {
  checkSource(files, before);
  const remaining = new Map(files.map(file => [file.name, file]));
  function walk(prefix) {
    const folder = join(root, prefix);
    assert.equal(realpathSync.native(folder).toLowerCase(), resolve(folder).toLowerCase());
    for (const name of readdirSync(folder)) {
      const relative = prefix + name, file = join(root, relative), stat = lstatSync(file);
      assert(!stat.isSymbolicLink() && name.toLowerCase() !== '.git', 'source redirect or repository');
      if ((phase !== 'source' && relative === 'node_modules') || (phase === 'built' && ['dist', 'artifacts', 'src-tauri/gen'].includes(relative))) {
        assert(stat.isDirectory() && same(realpathSync.native(file), file), message); continue;
      }
      if (stat.isDirectory()) { walk(`${relative}/`); continue; }
      const expected = remaining.get(relative);
      assert(expected && stat.isFile() && stat.nlink === 1 && stat.size === expected.bytes, `unexpected source: ${relative}`);
      assert.equal(hash(readFileSync(file)), expected.sha256, `changed source: ${relative}`);
      remaining.delete(relative);
    }
  }
  walk(''); assert.equal(remaining.size, 0, 'missing source files');
  if (phase === 'source') return;
  const json = name => {
    const file = join(root, name);
    checkLocalDirectory(dirname(file)); regular(file);
    return JSON.parse(readFileSync(file, 'utf8'));
  };
  const lock = json('package-lock.json').packages, installed = json('node_modules/.package-lock.json').packages;
  for (const [name, entry] of Object.entries(installed)) {
    assert(name.startsWith('node_modules/') && name.split('/').every(component));
    assert(lock[name]?.integrity && lock[name].integrity === entry.integrity && lock[name].version === entry.version, 'offline dependency lock mismatch');
    assert.equal(json(`${name}/package.json`).version, entry.version, 'installed version mismatch');
  }
  for (const [name, entry] of Object.entries(lock)) if (name && !entry.optional) assert(Object.hasOwn(installed, name), 'missing locked dependency');
}

if (process.argv[1] && basename(process.argv[1]).toLowerCase() === 'guest-source.mjs') {
  const [which, phase] = process.argv.slice(2);
  assert(['before', 'project'].includes(which) && ['source', 'deps', 'built'].includes(phase));
  const entry = fileURLToPath(import.meta.url), { work, src, input } = checkedLocalPaths(entry, true);
  assert(same(localPath(process.argv[1]), entry), message);
  const before = which === 'before', root = before ? join(work, 'before') : src;
  checkLocalDirectory(root);
  const manifest = join(input, `${which}.json`), promotion = join(input, 'promoted.sha256');
  regular(manifest);
  const bytes = readFileSync(manifest);
  const promoted = before && lstatSync(promotion, { throwIfNoEntry: false });
  if (promoted) assert(regular(promotion).size === 64 && hash(bytes) === readFileSync(promotion, 'utf8'));
  verifySource(root, JSON.parse(bytes), before && !promoted, phase);
}
