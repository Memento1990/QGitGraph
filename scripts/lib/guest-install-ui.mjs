import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { assertFixtureDirectory } from './sandbox.mjs';
import { createRun, fingerprint, json, readJson, samePath } from './run.mjs';
import { OwnedProcesses, startDesktop } from './desktop.mjs';
import { readVersion, verifyNotices } from './release.mjs';
import { guestExecutable } from './ux-evidence.mjs';

async function smoke(scenario, expected) {
  assert(['fresh', 'upgrade', 'seed'].includes(scenario) && /^[a-f0-9]{64}$/.test(expected));
  const work = process.env.QG_LOCAL_WORK, source = join(work, 'src');
  const location = join(work, scenario === 'fresh' ? 'install-fresh' : 'install-upgrade');
  assertFixtureDirectory(location);
  const binary = join(location, 'qgitgraph.exe');
  const output = join(work, scenario === 'seed' ? 'seed' : `smoke-${scenario}`);
  const run = await createRun(output, 'installation');
  const git = await guestExecutable(join(work, 'git/cmd/git.exe'), { git: true });
  if (scenario !== 'upgrade') {
    const stateFile = join(run.profileDirectory, 'state.json'), state = await readJson(stateFile);
    Object.assign(state.settings, { language: 'en', theme: 'dark', gitPath: git.path });
    if (scenario === 'seed') state.settings.diffView = 'split';
    await json(stateFile, state);
    if (scenario === 'seed') return;
  } else {
    // Inspect the very same profile whose bytes were checked before and after NSIS /UPDATE.
    run.profileDirectory = join(work, 'seed/profile');
    assertFixtureDirectory(run.profileDirectory);
    run.manifest.profileDirectory = run.profileDirectory;
    run.manifest.webviewDataDirectory = join(run.profileDirectory, 'webview2');
    assertFixtureDirectory(run.manifest.webviewDataDirectory);
  }
  const { version, productName, identifier } = await readVersion(source);
  assert.equal(productName, 'QGitGraph'); assert.equal(identifier, 'app.qgitgraph.desktop');
  assert.equal((await guestExecutable(binary, { application: true })).sha256, expected);
  assert.equal((await lstat(binary)).nlink, 1);
  const notices = await verifyNotices(location);
  assert.equal(notices.manifestSha256, (await fingerprint(join(source, 'notices/manifest.json'))).sha256);
  assert.equal((await fingerprint(join(location, 'LICENSE'))).sha256, (await fingerprint(join(source, 'LICENSE'))).sha256);
  assert.equal((await readJson(join(source, 'package-lock.json'))).version, version);
  const owned = new OwnedProcesses(run);
  try {
    const wd = await startDesktop(run, { binary, driver: join(work, 'tools/msedgedriver.exe'), 'tauri-driver': join(work, 'tools/tauri-driver.exe') }, owned);
    assert.equal(run.manifest.binary.sha256, expected);
    assert.equal((await owned.snapshot()).filter(process => samePath(process.executable, binary)).length, 1);
    await wd.wait('installed desktop ready', `
      const shell = document.querySelector('.app-shell'), toggle = document.querySelector('.native-titlebar button[aria-label="Toggle theme"]');
      return shell?.dataset.hostMode === 'desktop' && shell.dataset.taskState === 'idle' && shell.dataset.repoPath === '' &&
        document.documentElement.lang === 'en' && document.documentElement.dataset.theme === 'dark' &&
        !!toggle?.getClientRects().length && !toggle.disabled;`);
    const state = await readJson(join(run.profileDirectory, 'state.json'));
    assert.deepEqual(state.trusted, []); assert.equal(state.lastRepo, null);
    assert.equal(state.settings.language, 'en'); assert(samePath(state.settings.gitPath, git.path));
    if (scenario === 'upgrade') assert.equal(state.settings.diffView, 'split');
    await wd.click('.native-titlebar button[aria-label="Toggle theme"]');
    await wd.wait('installed app responds', 'return document.documentElement.dataset.theme === "light"');
    await wd.idle('installed theme saved');
    await wd.call('DELETE', wd.prefix, undefined, 15000);
  } finally {
    const cleanup = await owned.cleanup();
    assert(!cleanup.remaining.length && !cleanup.errors.length);
  }
}

// The caller records a fixed failure code, never raw WebDriver replies, paths or configuration.
try { await smoke(...process.argv.slice(2)); } catch { process.exitCode = 1; }
