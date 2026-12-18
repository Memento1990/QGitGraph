import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { localPath } from './guest-source.mjs';
import { assertFixtureDirectory, checkFrame } from './sandbox.mjs';
import { BlockedError } from './desktop.mjs';
import { fingerprint, samePath, sha256, until } from './run.mjs';

// 初始 1280×820 本身也是宽屏，不能把它误当作缩放完成后的截图或性能样本。
export const measurementRect = Object.freeze({ width: 1455, height: 950 });
export function measurementViewport({ width, height, dpr }) {
  return width === measurementRect.width && height === measurementRect.height && Number.isFinite(dpr) && dpr > 0;
}
// 最小化后的首个窗口请求可能只恢复窗口，不应用尺寸。读到真实稳定视口再采集，不裁切图片。
export async function restoreViewport(wd, observe) {
  let stable = 0;
  return until('stable measurement viewport', async () => {
    const view = await observe();
    if (measurementViewport(view)) return ++stable >= 2 ? view : false;
    stable = 0;
    await wd.call('POST', wd.prefix + '/window/rect', measurementRect);
    return false;
  }, { interval: 160, timeout: 10000 });
}
const themes = ['dark', 'light'];
const limit = 8 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{64}$/;
export function uxName(n, theme) {
  assert(Number.isInteger(n) && n >= 1 && n <= 20 && themes.includes(theme));
  return `ux-${String(n).padStart(2, '0')}-${theme}.png`;
}
const names = themes.flatMap(theme => Array.from({ length: 20 }, (_, index) => uxName(index + 1, theme)));
function dimensions(width, height) {
  assert(Number.isInteger(width) && width >= 1200 && width <= 2560 && Number.isInteger(height) && height >= 650 && height <= 1600, 'Wide WebView PNG required.');
}
export function pngSize(bytes) {
  assert(bytes.length > 45 && bytes.length <= limit && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452');
  assert.equal(bytes.subarray(-12).toString('hex'), '0000000049454e44ae426082');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  dimensions(width, height); return { width, height };
}
export function uxIndex(runId, sha256, files) {
  assert(/^[0-9a-f-]{36}$/.test(runId) && hashPattern.test(sha256));
  assert.deepEqual(files.map(file => file.name).sort(), [...names].sort());
  for (const file of files) {
    dimensions(file.width, file.height);
    assert(file.width === files[0].width && file.height === files[0].height, 'WebView frame size changed.');
    assert(Number.isSafeInteger(file.bytes) && file.bytes > 45 && file.bytes <= limit && hashPattern.test(file.sha256));
  }
  return { schemaVersion: 1, kind: 'ux-index', runId, binary: { sha256 }, status: 'passed', files, visualReview: 'not-performed' };
}

export function localExecutable(work, input, { git = false, application = false } = {}) {
  const path = localPath(input);
  const names = git ? ['git/cmd/git.exe'] : application ? ['target-binary/release/qgitgraph.exe', 'target-before/release/qgitgraph.exe',
    'install-fresh/qgitgraph.exe', 'install-upgrade/qgitgraph.exe'] : ['tools/msedgedriver.exe', 'tools/tauri-driver.exe'];
  assert(!(git && application) && names.some(name => samePath(path, join(work, name))), 'Local L3 executable required.');
  return path;
}

// The launcher verifies provenance. Also reject redirected inputs and console-subsystem debug builds.
export async function guestExecutable(input, { git = false, application = false } = {}) {
  const { work } = assertFixtureDirectory(dirname(localPath(input)));
  const path = localExecutable(work, input, { git, application });
  const info = await lstat(path);
  assert(/\.exe$/i.test(path) && info.isFile() && !info.isSymbolicLink() && samePath(await realpath(path), path));
  if (application) {
    const data = await readFile(path), pe = data.readUInt32LE(60);
    if (data.toString('ascii', 0, 2) !== 'MZ' || data.readUInt32LE(pe) !== 0x4550 || data.readUInt16LE(pe + 24 + 68) !== 2 || /[\\/]debug[\\/]/i.test(path)) throw new BlockedError('Expected a Windows GUI Release binary.');
    return { path, bytes: data.length, sha256: sha256(data) };
  }
  return fingerprint(path);
}

export async function createUxEvidence(output, binary) {
  const { src } = assertFixtureDirectory(output);
  assert(samePath(output, join(src, 'artifacts/graph')), 'Local L3 graph output required.');
  const dir = join(output, 'ux'), files = [], runId = process.env.QG_SANDBOX_RUN_ID;
  assertFixtureDirectory(dir); await mkdir(dir);
  return {
    async capture(wd, n, theme, view) {
      const name = uxName(n, theme);
      assert.equal(view.theme, theme); assert.equal(view.shell.mode, 'desktop');
      assert(measurementViewport(view.viewport), 'WebView has not settled at the requested dimensions.');
      assertFixtureDirectory(dir);
      const encoded = await wd.call('GET', `${wd.prefix}/screenshot`);
      assert(typeof encoded === 'string' && encoded.length <= Math.ceil(limit / 3) * 4);
      const png = Buffer.from(encoded, 'base64'), { width, height } = pngSize(png);
      const { width: w, height: h, dpr } = view.viewport;
      assert([1, dpr].some(scale => Math.abs(width - w * scale) <= 1 && Math.abs(height - h * scale) <= 1), 'Not the application viewport.');
      assert.equal(await wd.script('return document.documentElement.dataset.theme;'), theme);
      const entry = { name, width, height, bytes: png.length, sha256: sha256(png) };
      checkFrame(png, entry);
      await writeFile(join(dir, name), png, { flag: 'wx' }); files.push(entry);
    },
    async finish() {
      assertFixtureDirectory(dir); assert.equal(process.env.QG_SANDBOX_RUN_ID, runId);
      assert.deepEqual((await readdir(dir)).sort(), [...names].sort());
      assert.equal((await fingerprint(binary.path)).sha256, binary.sha256);
      const index = uxIndex(runId, binary.sha256, files.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)));
      for (const file of files) {
        const path = join(dir, file.name), stat = await lstat(path);
        assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size === file.bytes);
        assert.equal((await fingerprint(path)).sha256, file.sha256);
      }
      await writeFile(join(dir, 'ux-index.json'), JSON.stringify(index, null, 2), { flag: 'wx' });
    },
  };
}
