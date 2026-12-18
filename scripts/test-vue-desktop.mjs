#!/usr/bin/env node
import assert from 'node:assert/strict';
import { assertFixtureDirectory, failureMarker } from './lib/sandbox.mjs';
import { mkdir, readFile, realpath, rename, lstat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PROJECT, assertSameSnapshot, createRun, errorInfo, fingerprint, git, gitExecutable, inside, isMain, json, parseArgs, powershell, readJson, required, samePath, until } from './lib/run.mjs';
import { archiveDesktop, BlockedError, monitorOwnedProcesses, OwnedProcesses, startDesktop } from './lib/desktop.mjs';
import { repositorySnapshot } from './lib/fixtures.mjs';
import { createUxEvidence, guestExecutable, measurementRect, measurementViewport, restoreViewport } from './lib/ux-evidence.mjs';

export const RUN_BUDGET_MS = 600_000;
export const ROOT_KINDS = Object.freeze(['directory-root', 'submodules-root', 'tags-root', 'stashes-root']);
export const SUITES = Object.freeze(['smoke', 'actions', 'full']);
// Full retains an independent fixed release contract, including controlled
// negative scenarios. Narrow diagnostics never remove labels from this list.
export const PENDING_FULL_SCENARIOS = Object.freeze([]);
export const REQUIRED_LABELS = Object.freeze({
  smoke: Object.freeze(['actual-native-startup-and-profile-gate', 'vue-native-boot-isolated-profile', 'repository-open-dialog-real-path-and-read-only', 'trust-dialog-explicit-repository-confirmation', 'history-commit-parent-diff-old-new-unified-split', 'worktree-inspect-index-and-working-diff', 'directory-four-root-current-repository-navigation', 'settings-deep-global-repository-language-theme-state', 'sidebar-real-separator-keyboard-and-collapse', 'native-titlebar-actual-maximize-restore-minimize', 'native-profile-reopen-restores-settings-trust-sidebar', 'native-titlebar-close-actual-window-exit']),
  actions: Object.freeze(['graph-parent-child-shortcuts', 'graph-head-and-stash-navigation', 'graph-restore-history-diff']),
  full: Object.freeze(['binary-diff-explicit-no-text', 'repository-open-error-explicit-and-cancel-no-write', 'in-flight-diff-cancel-observed-not-inferred', 'native-review-only-successfully-loaded-files', 'native-diff-read-error-and-retry', ...PENDING_FULL_SCENARIOS]),
});
export const FULL_REQUIRED_SCENARIOS = Object.freeze([...REQUIRED_LABELS.smoke, ...REQUIRED_LABELS.actions, ...REQUIRED_LABELS.full]);
export function requiredLabels(suite) { assert(SUITES.includes(suite)); return [...REQUIRED_LABELS.smoke, ...(suite !== 'smoke' ? REQUIRED_LABELS.actions : []), ...(suite === 'full' ? REQUIRED_LABELS.full : [])]; }
export function coverageFor(suite, results, { assisted = false } = {}) {
  const required = requiredLabels(suite), grouped = new Map();
  for (const result of results) { const values = grouped.get(result.label) ?? []; values.push(result); grouped.set(result.label, values); }
  const missing = required.filter(label => !grouped.has(label));
  const blocked = required.filter(label => grouped.get(label)?.some(result => result.status === 'blocked'));
  if (assisted) blocked.push('default-local-preview-layout-without-assisted-resize');
  const failed = required.filter(label => grouped.get(label)?.some(result => result.status === 'failed'));
  const duplicates = [...grouped].filter(([, values]) => values.length !== 1).map(([label]) => label);
  return { required, missing, blocked, failed, duplicates };
}
export const SCOPE = 'Actual Vue desktop only. No repository argument. Only new run-owned fixtures, profile, HOME and WebView2. Read-only browsing with explicit native UI trust; post-seal Git is read-only except one SHA-checked, exclusively restored missing-blob fixture. Cleanup uses exact PID plus creation time. Evidence is automated-test, never manual acceptance. No download, install or publication.';
export const SELECTORS = Object.freeze({
  open: '.native-titlebar .breadcrumb', openForm: '[role="dialog"] .open-form', openMode: '.open-form select', openPath: '.open-form .path-input input', openDepth: '.open-form input[type="number"]', openSubmit: '.open-form button[type="submit"]',
  trust: '.repository-commandbar .trust-chip', settings: '.native-titlebar button[aria-label="Open global settings"]', refresh: '.repository-commandbar button[aria-label="Refresh current repository"]',
  // A has direct buttons; B groups the same two controls in a tablist.
  historyTab: '.workbench-tabs > button:first-child, .workbench-tabs [role="tablist"] > [role="tab"]:first-child',
  localTab: '.workbench-tabs > button:nth-child(2), .workbench-tabs [role="tablist"] > [role="tab"]:nth-child(2)',
  history: '.hp-list', inspector: '.ci-panel', parent: '.ci-parent-select select', fileView: '.ci-view select', diff: '.dp-panel', mode: '.dp-toolbar label:first-child select',
  local: '[data-testid="local-changes-panel"]', separator: '.sidebar-separator',
  settingsDialog: '[data-settings-dialog]', settingsSave: '[data-settings-dialog] [data-action="save-settings"]', settingsClose: '[data-settings-dialog] [data-action="close-settings"]',
  minimize: '.native-window-buttons button[aria-label="Minimize window"]', maximize: '.native-window-buttons button[aria-label="Maximize or restore window"]', close: '.native-window-buttons .close',
});
const css = value => JSON.stringify(String(value));
export const localFile = (group, path) => `.ch-file-row[data-group=${css(group)}][data-path=${css(path)}]`;
export const commitRow = oid => `[id=${css(`history-row-${oid}`)}]`;
export const fileRow = path => `.ci-panel [id=${css(`file-tree-${encodeURIComponent(`file:${path}`)}`)}]`;
const KEY = Object.freeze({ enter: '\uE007', escape: '\uE00C', right: '\uE014', left: '\uE012', down: '\uE015', end: '\uE010' });

// Observation-only code. All changes are clicks/keys/options through real WebDriver.
export const READ_VUE_DOM = `
const visible=e=>!!e&&!e.hidden&&e.getClientRects().length>0&&getComputedStyle(e).display!=='none'&&getComputedStyle(e).visibility!=='hidden';
const text=e=>e?.textContent.trim()??null;
const box=e=>{if(!visible(e))return null;const r=e.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
const control=e=>({label:e.getAttribute('aria-label'),disabled:e.disabled,visible:visible(e),box:box(e)});
const shell=document.querySelector('.app-shell'),local=document.querySelector('[data-testid="local-changes-panel"]'),ci=document.querySelector('.ci-panel'),dp=[...document.querySelectorAll('.dp-panel')].find(visible),dialog=[...document.querySelectorAll('[role="dialog"]')].filter(visible),settings=document.querySelector('[data-settings-dialog]'),sep=document.querySelector('.sidebar-separator');
return {locale:document.documentElement.lang,theme:document.documentElement.dataset.theme,viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio,scrollWidth:document.documentElement.scrollWidth},
 shell:shell?{path:shell.dataset.repoPath,head:shell.dataset.repoHead,task:shell.dataset.taskState,sequence:shell.dataset.taskSequence,profile:shell.dataset.configDirectory,mode:shell.dataset.hostMode,generation:shell.dataset.openGeneration}:null,
 errors:[...document.querySelectorAll('.notice-strip.error[role=alert],.ch-error[role=alert],.hp-error[role=alert],.ci-state[role=alert],.dp-state[role=alert],[role=dialog] [role=alert]')].filter(visible).map(text),
 roots:[...document.querySelectorAll('.repository-tree .root-row')].map(e=>({kind:e.dataset.nodeKind,level:e.getAttribute('aria-level'),expanded:e.getAttribute('aria-expanded'),context:e.querySelector('.root-context')?.title??null,count:text(e.querySelector('.node-count')),box:box(e)})),
 repositories:[...document.querySelectorAll('.repository-row')].map(e=>({path:e.dataset.repositoryPath,current:e.getAttribute('aria-current'),branch:text(e.querySelector('.branch-button span')),branchControl:control(e.querySelector('.branch-button')),box:box(e)})),
 sidebar:box(document.querySelector('.repository-sidebar')),main:box(document.querySelector('.main-workspace')),separator:sep?{box:box(sep),role:sep.getAttribute('role'),value:sep.getAttribute('aria-valuenow'),min:sep.getAttribute('aria-valuemin'),max:sep.getAttribute('aria-valuemax'),focused:document.activeElement===sep}:null,
 trust:{trusted:document.querySelector('.trust-chip')?.classList.contains('trusted')??false},
 history:{visible:visible(document.querySelector('.hp-list')),busy:document.querySelector('.hp-list')?.getAttribute('aria-busy'),rows:[...document.querySelectorAll('.hp-row')].map(e=>({oid:e.id.replace('history-row-',''),selected:e.getAttribute('aria-selected')==='true'}))},
 inspector:{visible:visible(ci),busy:ci?.getAttribute('aria-busy'),oids:[...ci?.querySelectorAll('.ci-oid')??[]].map(text),parent:ci?.querySelector('.ci-parent-select select')?.value??null,parents:[...ci?.querySelectorAll('.ci-parent-select option')??[]].map(e=>e.value),files:[...ci?.querySelectorAll('.ft-row')??[]].map(e=>({id:e.id,title:e.title,selected:e.getAttribute('aria-selected')})),reviewed:[...ci?.querySelectorAll('.ft-row')??[]].filter(e=>e.querySelector('.ft-reviewed')).map(e=>e.title),footer:text(ci?.querySelector('.ci-footer'))},
 diff:{visible:!!dp,path:text(dp?.querySelector('.dp-identity strong')),target:text(dp?.querySelector('.dp-target')),group:text(dp?.querySelector('.dp-target > span:last-child')),mode:dp?.querySelector('.dp-toolbar label:first-child select')?.value??null,busy:dp?.querySelector('.dp-viewport')?.getAttribute('aria-busy'),code:[...dp?.querySelectorAll('.dp-code')??[]].map(text),state:text(dp?.querySelector('.dp-state')),warning:[...dp?.querySelectorAll('.dp-warning')??[]].map(text),split:dp?.classList.contains('is-split')??false},
 local:{visible:visible(local),busy:local?.getAttribute('aria-busy'),inline:!!local?.closest('.repository-sidebar'),hasWriter:!!local?.querySelector('textarea,.ch-file-action,.ch-group-action,[data-action="commit-staged"]'),
 groups:[...local?.querySelectorAll('.ch-group')??[]].map(e=>({id:e.dataset.group,count:Number(text(e.querySelector('.ch-group-count'))),expanded:e.querySelector('.ch-group-toggle')?.getAttribute('aria-expanded')})),filesBox:box(local?.querySelector('.ch-files')),files:[...local?.querySelectorAll('.ch-file-row')??[]].filter(visible).map(e=>({group:e.dataset.group,path:e.dataset.path,selected:e.classList.contains('ch-file-row--selected')}))},
 dialogs:dialog.map(e=>({title:text(e.querySelector('h2')),text:text(e)})),
 settings:{visible:visible(settings),values:Object.fromEntries([...settings?.querySelectorAll('[data-setting]')??[]].map(e=>[e.dataset.setting,e.type==='checkbox'?e.checked:e.value])),sections:[...settings?.querySelectorAll('[data-section]')??[]].map(e=>e.dataset.section),scope:settings?.querySelector('[data-setting-scope]')?.value,saveDisabled:settings?.querySelector('[data-action="save-settings"]')?.disabled,profile:text(settings?.querySelector('[data-config-directory]'))},
 titlebar:{box:box(document.querySelector('.native-titlebar')),buttons:[...document.querySelectorAll('.native-window-buttons button')].map(control)}};`;

export function parseOptions(argv) {
  const options = parseArgs(argv, { values: ['binary', 'driver', 'output', 'git', 'tauri-driver', 'suite', 'only'], flags: ['help', 'expand-local-list', 'ux'] });
  if (options.help) return options;
  required(options, ['binary', 'driver', 'output']);
  options.suite ??= options.ux ? 'full' : 'smoke';
  if (options.ux) assert(options.suite === 'full' && !options.only && !options['expand-local-list'], '--ux requires the unfiltered, unassisted full suite.');
  assert(SUITES.includes(options.suite), '--suite must be smoke, actions or full.');
  if (options.only) {
    assert.equal(options.suite, 'full', '--only diagnostics retain the full suite contract; missing scenarios are not passed.');
    assert(['faults', 'window', 'reopen'].includes(options.only), '--only must be faults, window or reopen.');
  }
  assertLocalOutput(options.output);
  return options;
}
export function assertLocalOutput(directory) {
  assert(inside(join(PROJECT, 'artifacts'), resolve(directory)), 'Raw native evidence/profile must stay in a new ignored artifacts subdirectory.');
  return resolve(directory);
}
export function assertRootContract(view, profile, previous) {
  assert(view.shell, 'Actual Vue .app-shell diagnostics are required.');
  assert.equal(view.shell.mode, 'desktop', 'Never accept browser/demo mode.');
  assert(samePath(view.shell.profile, profile), 'Native profile must exactly match the run-owned profile.');
  assert(['idle', 'running', 'created', 'loading'].includes(view.shell.task), 'Unknown/missing task-state contract.');
  assert(/^\d+$/.test(view.shell.sequence ?? ''), 'task-sequence must be a nonnegative integer, not missing/empty/NaN.');
  const sequence = Number(view.shell.sequence);
  assert(Number.isSafeInteger(sequence));
  if (previous !== undefined) assert(sequence >= previous, 'task-sequence regressed within the native session.');
  return sequence;
}
export function assertWideLayout(view) {
  assert(view.viewport.width >= 1200 && view.viewport.height >= 650, 'This suite only accepts an actual native wide viewport.');
  assert(view.viewport.scrollWidth <= view.viewport.width + 2, 'Root document horizontally overflows.');
  assert(view.sidebar && view.sidebar.width >= 298 && view.sidebar.width <= 642, 'Actual sidebar escaped its 300–640px budget.');
  assert(view.main && view.main.width >= 498, 'Actual main workspace must retain at least 500px.');
  assert(view.titlebar.box && Math.abs(view.titlebar.box.width - view.viewport.width) <= 2);
  return { viewport: view.viewport, sidebar: view.sidebar, main: view.main, titlebar: view.titlebar.box };
}
export function assertFourRoots(view, repository) {
  assert.deepEqual(view.roots.map(item => item.kind), ROOT_KINDS, 'Exactly four sibling roots in canonical order; no branch root.');
  assert(view.roots.every(item => item.level === '1' && item.box), 'All four roots must be actual visible peers.');
  if (repository) for (const item of view.roots.slice(1)) assert(samePath(item.context, repository), 'Submodules/tags/stashes must follow the current repository.');
  assert.equal(view.repositories.filter(item => item.current === 'true').length, repository ? 1 : 0);
}
export function assertGroups(view, facts) {
  assert(view.local.visible, 'Actual local changes panel must be visible.');
  assert.deepEqual(view.local.groups.map(item => item.id), ['staged', 'unstaged', 'untracked']);
  for (const group of view.local.groups) {
    assert.equal(group.count, facts[group.id].length, `${group.id}: count must come from Git, never old suite/demo counts.`);
    if (group.expanded === 'true') assert.deepEqual(view.local.files.filter(item => item.group === group.id).map(item => item.path).sort(), [...facts[group.id]].sort());
  }
}
function assertSameObjectEntry(left, right) {
  assert.equal(left.dev, right.dev); assert.equal(left.ino, right.ino); assert.equal(left.size, right.size);
}
export function resultStatus(results) {
  if (!results.length || results.some(result => !['passed', 'failed', 'blocked'].includes(result.status))) return 'failed';
  if (results.some(result => result.status === 'failed')) return 'failed';
  return results.some(result => result.status === 'blocked') ? 'blocked' : 'passed';
}
// 只观察真实按钮，走 WebDriver 元素点击；不注入事件、不修改应用状态。
export async function cancelVisiblePatch(wd, path) {
  const view = await wd.script(`const panel = [...document.querySelectorAll('.dp-panel')].find(e => e.getClientRects().length);
    if (!panel) return null;
    const cancel = [...panel.querySelectorAll('.dp-state button')].find(e => e.getClientRects().length && e.textContent.trim() === 'Cancel' && !e.disabled);
    return {path:panel.querySelector('.dp-identity strong')?.textContent.trim(), busy:panel.querySelector('.dp-viewport')?.getAttribute('aria-busy'), button:cancel ?? null};`);
  if (!view || view.path !== path || view.busy !== 'true' || !view.button) return false;
  const button = view.button['element-6066-11e4-a52e-4f735466cecf'];
  if (!button) return false;
  try { await wd.clickElement(button); }
  catch (error) { if (/stale element|no such element/.test(error.message)) return false; throw error; }
  return true;
}
export async function selectOption(wd, selector, value) {
  await wd.click(selector);
  await wd.click(`${selector} > option[value=${css(value)}]`);
}

export async function createVueFixtures(run, check = () => {}, { full = false, extended = false } = {}) {
  assertFixtureDirectory(run.output);
  const workspace = join(run.output, 'fixtures'); await mkdir(workspace);
  await json(join(workspace, '.fixture-owner.json'), { runId: run.manifest.runId, source: 'automated-test' });
  const root = join(workspace, 'Vue workspace 中文'); await mkdir(root);
  const alpha = join(root, 'Alpha 中文'), bravo = join(root, 'Bravo'), moduleSource = join(workspace, 'module-source');
  let sealed = false, clock = 0;
  const setup = (path, args, options) => { check(); assert(!sealed && (samePath(workspace, path) || inside(workspace, path))); return git(run, path, args, options); };
  const text = (path, args) => setup(path, args).stdout.toString('utf8').trim();
  const write = async (repo, path, bytes) => { assert(!sealed && inside(workspace, repo)); await mkdir(dirname(join(repo, path)), { recursive: true }); await writeFile(join(repo, path), bytes); };
  const configure = path => { for (const [key, value] of [['user.name', 'Vue desktop fixture'], ['user.email', 'vue@example.invalid'], ['core.hooksPath', run.manifest.git.hooksDirectory], ['core.autocrlf', 'false'], ['core.longpaths', 'true'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['credential.helper', ''], ['protocol.allow', 'never'], ['protocol.file.allow', 'always']]) setup(path, ['config', '--local', key, value]); };
  const init = async path => { await mkdir(path); setup(path, ['init', '-b', 'main', `--template=${run.manifest.git.templateDirectory}`]); configure(path); };
  const commit = (path, message) => { setup(path, ['add', '--all']); const date = new Date(Date.UTC(2026, 0, 4, 8, clock++)).toISOString(); setup(path, ['commit', '--quiet', '-m', message], { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }); return text(path, ['rev-parse', 'HEAD']); };
  await init(moduleSource); await write(moduleSource, 'module.txt', 'Real local module.\n'); commit(moduleSource, 'Module initial');
  await init(alpha); setup(alpha, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', moduleSource, 'module']); configure(join(alpha, 'module'));
  const readPath = 'read.txt', overlap = 'overlap 中文.txt', keep = 'keep.txt', untracked = 'delete me 中文.txt';
  const body = extended ? Array.from({ length: 100 }, (_, i) => `Line ${i} — long comparison context 中文`).join(String.fromCharCode(10)) : '';
  const oldText = 'FIRST PARENT real Git text\nLine two context\n' + body, newText = 'MERGED real Git text\nLine two context\n' + body;
  await write(alpha, readPath, 'BASE real Git text\nLine two context\n'); await write(alpha, overlap, 'HEAD original bytes\n'); await write(alpha, keep, 'HEAD keep bytes\n'); await write(alpha, 'binary.bin', Buffer.from([0, 1, 2, 3])); commit(alpha, 'Base real history');
  if (extended) for (let i = 0; i < 56; i++) { await write(alpha, 'pages.txt', `Revision ${i}`); commit(alpha, `Pagination ${i} · 中文 history sample with a long subject for graph row alignment`); }
  setup(alpha, ['checkout', '-b', 'feature-parent']); await write(alpha, 'side.txt', 'Second parent independent file\n'); const parent2 = commit(alpha, 'Feature second parent');
  setup(alpha, ['checkout', 'main']); await write(alpha, readPath, oldText); const parent1 = commit(alpha, 'Main first parent');
  setup(alpha, ['merge', '--no-ff', '--no-commit', 'feature-parent']);
  if (extended && full) for (const file of ['zz-cancel.txt', 'zz-retry.txt', 'zz-retry2.txt']) {
    await write(alpha, file, Array.from({ length: 65000 }, (_, i) => file + ' ' + i + ' uncached cancellation read for the owned fixture').join(String.fromCharCode(10)));
  }
  await write(alpha, readPath, newText); await write(alpha, 'binary.bin', Buffer.from([0, 4, 5, 6])); const review = commit(alpha, 'Merge actual two-parent review');
  setup(alpha, ['tag', '-a', 'vue-fixture-tag', '-m', 'Fixture annotated tag', '-m', 'Tag detail and review metadata.'], { env: { GIT_COMMITTER_DATE: '2026-01-04T10:00:00Z' } }); await write(alpha, 'stash.txt', 'Real stash content\n'); setup(alpha, ['add', '--', 'stash.txt']); setup(alpha, ['stash', 'push', '-m', 'Owned native Vue stash']);
  await write(alpha, overlap, 'INDEX independently staged bytes\n'); setup(alpha, ['add', '--', overlap]); await write(alpha, overlap, 'WORKTREE independently unstaged bytes\n'); await write(alpha, keep, 'WORKTREE keep bytes\n'); await write(alpha, untracked, 'Only owned deletion target\n');
  const stashOid = text(alpha, ['rev-parse', 'refs/stash']);
  await init(bravo); await write(bravo, 'clean.txt', 'Independent clean repository\n'); const bravoHead = commit(bravo, 'Bravo initial');
  const repositories = { alpha, bravo, moduleSource, module: join(alpha, 'module') };
  let readFault;
  if (full) {
    const fault = join(workspace, 'fault-read'); await init(fault);
    await write(fault, 'fault.txt', 'Original dedicated read-error blob'); commit(fault, 'Fault baseline');
    await write(fault, 'fault.txt', 'Dedicated missing-object diff target\n'); const faultReview = commit(fault, 'Dedicated fault review');
    const faultOid = text(fault, ['rev-parse', 'HEAD:fault.txt']);
    repositories.fault = fault;
    readFault = { path: fault, review: faultReview, oid: faultOid, looseObject: join(fault, '.git/objects', faultOid.slice(0, 2), faultOid.slice(2)) };
  }
  sealed = true; run.vueRepositories = Object.values(repositories); run.vueFixtureRoot = workspace;
  const snapshots = {};
  for (const [name, path] of Object.entries(repositories)) {
    const snapshot = await repositorySnapshot(run, path);
    for (const identity of [snapshot.identity.path, snapshot.identity.gitDir, await realpath(resolve(path, readOwned(run, path, ['rev-parse', '--git-common-dir']).toString('utf8').trim()))]) assert(inside(workspace, identity), 'Fixture Git identity escaped this new run.');
    if (extended) snapshot.configSha256 = (await fingerprint(join(snapshot.identity.gitDir, 'config'))).sha256;
    snapshots[name] = snapshot;
  }
  const fixture = { schemaVersion: 1, source: 'automated-test', runId: run.manifest.runId, workspace, root: await realpath(root), repositories, review, parent1, parent2, bravoHead, readPath, oldText, newText, overlap, keep, untracked, stashOid, readFault, snapshots };
  await json(join(run.output, 'vue-fixtures.json'), fixture); return fixture;
}
function readOwned(run, path, args) {
  assert(run.vueRepositories?.some(item => samePath(item, path)), 'Git read is not one of this runner\'s exact owned repositories.');
  assert(['rev-parse', 'show', 'diff', 'diff-tree', 'ls-files', 'status', 'for-each-ref', 'log', 'config'].includes(args[0]), 'Post-seal Git must be an explicit read.');
  if (args[0] === 'config') assert(args[1] === '--get', 'Config reads only after sealing.');
  return git(run, path, args).stdout;
}
function gitFacts(run, path) {
  const names = args => readOwned(run, path, args).toString('utf8').split('\0').filter(Boolean).sort();
  return { staged: names(['diff', '--cached', '--name-only', '-z']), unstaged: names(['diff', '--name-only', '-z']), untracked: names(['ls-files', '--others', '--exclude-standard', '-z']) };
}

// Exact owned application identities only. This probe never manipulates windows.
export const NATIVE_WINDOW_PROBE = `param([string]$OwnershipFile,[string]$Binary)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class QGVueWindow { [StructLayout(LayoutKind.Sequential)] public struct RECT { public int left,top,right,bottom; } [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out RECT r); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,System.Text.StringBuilder t,int n); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h,System.Text.StringBuilder t,int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p,IntPtr l); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint p); delegate bool EnumProc(IntPtr h,IntPtr l); public static long[] ForPid(uint pid) { var a=new System.Collections.Generic.List<long>(); EnumWindows((h,l)=>{uint p;GetWindowThreadProcessId(h,out p);if(p==pid)a.Add(h.ToInt64());return true;},IntPtr.Zero);return a.ToArray(); } }'
$ownership=Get-Content -LiteralPath $OwnershipFile -Raw | ConvertFrom-Json
$items=@();$seen=@{}
foreach($expected in @($ownership.roots)+@($ownership.known)) {
 if(!$expected -or !$expected.executable -or ![string]::Equals([IO.Path]::GetFullPath($expected.executable),[IO.Path]::GetFullPath($Binary),[StringComparison]::OrdinalIgnoreCase)){continue}
 $key=[string]$expected.pid+':'+[string]$expected.creationTime;if($seen.ContainsKey($key)){continue};$seen[$key]=$true
 $actual=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$expected.pid) -ErrorAction SilentlyContinue
 if(!$actual -or $actual.CreationDate.ToUniversalTime().ToString('o') -ne [string]$expected.creationTime){continue}
 foreach($handle in [QGVueWindow]::ForPid([uint32]$expected.pid)) {
 $window=[IntPtr]$handle;if(![QGVueWindow]::IsWindowVisible($window)){continue}
 $rect=New-Object QGVueWindow+RECT;$null=[QGVueWindow]::GetWindowRect($window,[ref]$rect)
 $title=New-Object Text.StringBuilder 1024;$null=[QGVueWindow]::GetWindowText($window,$title,1024)
 $class=New-Object Text.StringBuilder 1024;$null=[QGVueWindow]::GetClassName($window,$class,1024)
 $items+= [pscustomobject]@{pid=[int]$expected.pid;creationTime=$expected.creationTime;handle=$handle;title=$title.ToString();class=$class.ToString();minimized=[QGVueWindow]::IsIconic($window);maximized=[QGVueWindow]::IsZoomed($window);rect=[pscustomobject]@{left=$rect.left;top=$rect.top;width=$rect.right-$rect.left;height=$rect.bottom-$rect.top}}
 }
}
ConvertTo-Json -InputObject @($items) -Depth 10 -Compress
`;

export async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv);
  if (options.help) { console.log('node scripts/test-vue-desktop.mjs --binary <supplied-vue.exe> --driver <verified-msedgedriver.exe> --output <new-artifacts-run> [--suite smoke|actions|full] [--ux] [--git <exe>] [--tauri-driver <exe>] [--only faults|window|reopen]\nReal native Windows WebDriver, fresh fixtures/profile only; no real repository argument. smoke: boot/open/trust/history/Diff/local/navigation/settings/language/theme/sidebar/window/reopen. actions adds graph navigation, stash and repository reading restoration. full adds binary, error and cancellation negatives. Exit 0 passed, 1 failed, 2 blocked; automated-test evidence is never manual acceptance. No download/install/build.'); return; }
  if (!options.ux) return runSuite(options);
  let binary;
  options['tauri-driver'] ??= join(process.env.QG_LOCAL_WORK, 'tools/tauri-driver.exe'); options.git ??= join(process.env.QG_LOCAL_WORK, 'git/cmd/git.exe');
  try {
    assertFixtureDirectory(PROJECT); assertFixtureDirectory(options.output);
    binary = await guestExecutable(options.binary, { application: true });
    for (const key of ['driver', 'tauri-driver', 'git']) options[key] = (await guestExecutable(options[key], { git: key === 'git' })).path;
  } catch { throw new BlockedError('UX requires the isolated Windows Sandbox and verified local Release tools.'); }
  const run = await createRun(resolve(options.output), 'vue-desktop');
  const evidence = await createUxEvidence(run.output, binary);
  const reports = [];
  for (const theme of ['dark', 'light']) {
    const current = await runSuite({ ...options, output: join(run.output, theme) }, { theme, evidence, binary });
    reports.push(current);
    if (current.status !== 'passed') break;
  }
  const status = resultStatus(reports), first = reports[0];
  const results = first.results.filter(r => FULL_REQUIRED_SCENARIOS.includes(r.label)).map(({ label, source, startedAt }) => {
    const steps = reports.map(r => r.results.find(step => step.label === label)).filter(Boolean);
    return { label, source, startedAt, finishedAt: steps.at(-1).finishedAt, status: steps.length === 2 || steps[0].status !== 'passed' ? resultStatus(steps) : 'blocked' };
  });
  if (status === 'passed') { assert.equal(reports.length, 2); await evidence.finish(); }
  const report = { schemaVersion: 1, kind: 'vue-desktop', runId: process.env.QG_SANDBOX_RUN_ID, startedAt: run.manifest.startedAt, finishedAt: new Date().toISOString(), source: 'automated-test', status,
    suite: 'full', scenarioFilter: null, assisted: false, binary: { sha256: binary.sha256, bytes: binary.bytes }, results, coverage: coverageFor('full', results),
    integrity: { status: reports.every(r => r.integrity?.status === 'passed') ? 'passed' : 'failed', repositories: reports.flatMap(r => r.integrity?.repositories?.map(name => `${r.vue.theme}/${name}`) ?? []) },
    cleanup: { remaining: reports.flatMap(r => r.cleanup?.remaining ?? []), errors: reports.flatMap(r => r.cleanup?.errors ?? []) }, cleanupErrors: reports.flatMap(r => r.cleanupErrors),
    themes: reports.map(r => ({ theme: r.vue.theme, status: r.status, problem: r.results.find(s => s.status !== 'passed')?.label })), limitations: [...first.vue.limitations, 'Visual inspection and manual acceptance remain outstanding.'] };
  await json(join(run.output, 'report.json'), report);
  run.manifest.status = status; await run.save();
  return report;
}

async function runSuite(options, ux) {
  const run = await createRun(resolve(options.output), 'vue-desktop'), owned = new OwnedProcesses(run), controller = new AbortController();
  if (ux) {
    const file = join(run.profileDirectory, 'state.json'), state = await readJson(file);
    Object.assign(state.settings, { theme: ux.theme, gitPath: resolve(options.git), initialLoad: 40, autoLoad: false });
    await json(file, state);
  }
  const deadline = Date.now() + RUN_BUDGET_MS, mutations = [], transitions = [], cleanupErrors = [];
  let wd, monitor, fixture, accepted, failure, lastSequence;
  const timer = setTimeout(() => controller.abort(new BlockedError('Vue desktop ten-minute work budget expired; remaining scenarios are not passed.')), RUN_BUDGET_MS); timer.unref();
  const interrupt = () => controller.abort(new Error('Interrupted; partial evidence is retained.'));
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  run.manifest.vue = { suite: options.suite, theme: ux?.theme, ...(options.only ? { scenarioFilter: options.only } : {}), source: 'automated-test', scope: SCOPE, workBudgetMs: RUN_BUDGET_MS, mutations, transitions, limitations: ['Integration evidence only unless caller independently identifies this binary as final.', 'No manual acceptance assessment is made.', 'No external URL/network remote/native file picker/editor/terminal is exercised.'] };
  function check() { controller.signal.throwIfAborted(); monitor?.check(); }
  async function observe({ allowErrors = false } = {}) {
    check(); const view = await wd.script(READ_VUE_DOM); lastSequence = assertRootContract(view, run.profileDirectory, lastSequence);
    if (!allowErrors) assert.deepEqual(view.errors, [], 'Actual Vue UI error.');
    const signature = JSON.stringify([view.shell, view.trust, view.inspector.oids, view.inspector.busy, view.diff.path, view.diff.mode, view.local.busy]);
    if (transitions.length < 500 && transitions.at(-1)?.signature !== signature) transitions.push({ at: new Date().toISOString(), signature, shell: view.shell, errors: view.errors });
    return view;
  }
  const wait = (label, predicate, timeout = 25_000, observationOptions) => until(label, async () => { const view = await observe(observationOptions); return predicate(view) ? view : false; }, { timeout: Math.max(1, Math.min(timeout, deadline - Date.now())), interval: 100, signal: controller.signal });
  async function capture(n, allowErrors = false) {
    if (!ux) return;
    const view = await wait('settled evidence viewport', v => measurementViewport(v.viewport) && v.theme === ux.theme, 10000, { allowErrors });
    assertWideLayout(view);
    assert(!view.shell.path || run.vueRepositories.some(path => samePath(path, view.shell.path)));
    await ux.evidence.capture(wd, n, ux.theme, view);
  }
  async function archive(name, options) { const view = await observe(options); await json(join(run.output, `evidence/${name}-observed.json`), view); const evidence = await archiveDesktop(run, wd, name); assert.deepEqual(evidence.errors, [], 'Actual evidence must be complete.'); return view; }
  async function step(label, work, { allowBlocked = false, continueOnFailure = false } = {}) {
    if (options.only) {
      const allowed = ['actual-native-startup-and-profile-gate', 'vue-native-boot-isolated-profile'];
      if (options.only === 'window') allowed.push('native-titlebar-actual-maximize-restore-minimize');
      if (options.only === 'reopen') allowed.push('repository-open-dialog-real-path-and-read-only', 'trust-dialog-explicit-repository-confirmation', 'directory-four-root-current-repository-navigation', 'settings-deep-global-repository-language-theme-state', 'sidebar-real-separator-keyboard-and-collapse', 'native-profile-reopen-restores-settings-trust-sidebar', 'native-titlebar-close-actual-window-exit');
      if (options.only === 'faults') allowed.push('native-diff-read-error-and-retry');
      if (!allowed.includes(label)) return;
    }
    const result = { label, source: 'automated-test', status: 'running', startedAt: new Date().toISOString() }; run.manifest.results.push(result); await run.save();
    try { check(); result.observed = await work(); check(); result.status = 'passed'; console.log(`PASS ${label}`); return result.observed; }
    catch (error) {
      if (ux) console.log('QG_DIAG=' + failureMarker(error));
      result.status = error instanceof BlockedError ? 'blocked' : 'failed'; result.error = errorInfo(error); console.error(`${result.status.toUpperCase()} ${label}: ${error.message}`);
      if (wd?.sessionId) {
        try { const view = await wd.script(READ_VUE_DOM); await json(join(run.output, `evidence/failure-${label}-observed.json`), view); await archiveDesktop(run, wd, `failure-${label}`); }
        catch (captureError) { result.captureError = errorInfo(captureError); }
      }
      if (!(allowBlocked && error instanceof BlockedError) && !continueOnFailure) throw error;
    }
    finally { result.finishedAt = new Date().toISOString(); await run.save(); }
  }
  async function open(path, mode = 'repository', depth = 0) {
    if (mode === 'repository') assert(run.vueRepositories.some(item => samePath(item, path)), 'Open UI accepts this run\'s exact fixtures only.');
    else assert(samePath(path, fixture.root), 'Directory UI accepts this run\'s exact fixture discovery root only.');
    await wd.click(SELECTORS.open); await wait('real repository open dialog', view => view.dialogs.some(dialog => /Open repository or directory/.test(dialog.title ?? '')), 10_000, { allowErrors: true });
    await selectOption(wd, SELECTORS.openMode, mode); await wd.fill(SELECTORS.openPath, path); if (mode === 'directory') await wd.fill(SELECTORS.openDepth, String(depth));
    const before = (await observe({ allowErrors: true })).shell.sequence; await wd.click(SELECTORS.openSubmit);
    return wait('actual fixture open and native refresh', view => {
      // The previous verified negative read error can remain rendered while
      // this request is running. Only its terminal state is new evidence.
      if (view.shell.task !== 'idle') return false;
      assert.deepEqual(view.errors, [], 'New repository open finished with a real error.');
      return !view.dialogs.length && Number(view.shell.sequence) > Number(before) && (mode === 'directory' || samePath(view.shell.path, path));
    }, 45_000, { allowErrors: true });
  }
  async function trust(path) {
    assert(run.vueRepositories.some(item => samePath(item, path)), 'Never trust a non-fixture repository.');
    const before = await observe(); assert(samePath(before.shell.path, path)); assert.equal(before.trust.trusted, false, 'A newly opened repository must initially be read-only.');
    await wd.click(SELECTORS.trust); await wait('real native trust dialog', view => view.dialogs.some(dialog => /Directory and repository trust/.test(dialog.title ?? '')));
    await wd.clickText('[role="dialog"] .trust-actions button', 'Trust only this repository'); await wait('explicit trust scope review', view => view.dialogs.some(dialog => dialog.text.includes(path) && dialog.text.includes('Confirm trust scope')));
    await wd.clickText('[role="dialog"] footer button', 'Confirm rule'); await wait('actual native trust granted and refreshed', view => view.trust.trusted && view.shell.task === 'idle');
    await wd.click('[role="dialog"] .trust-header button[aria-label="Close"]'); await wait('trust dialog closed', view => !view.dialogs.length); return archive(`trust-${mutations.length}`);
  }
  async function historyTab() { await wd.click(SELECTORS.historyTab); return wait('history is visible', view => view.history.visible); }
  async function localTab() { await wd.click(SELECTORS.localTab); return wait('actual local panel visible', view => view.local.visible && view.shell.task === 'idle'); }
  async function selectCommit(oid) {
    await historyTab(); const current = await observe();
    if (current.inspector.visible && current.inspector.busy === 'false' && current.inspector.oids.includes(oid)) return current;
    if (current.inspector.visible) { await wd.click('.ci-panel button[aria-label="Close commit inspector"]'); await wait('previous inspector closed', view => !view.inspector.visible); }
    await wd.click(commitRow(oid) + (ux ? ' .hp-graph' : '')); return wait('actual selected commit detail', view => view.inspector.visible && view.inspector.busy === 'false' && view.inspector.oids.includes(oid));
  }
  async function openFile(path) { await selectOption(wd, SELECTORS.fileView, 'list'); await wd.click(fileRow(path)); return wait('real historical diff loaded', view => view.diff.visible && view.diff.path === path && view.diff.busy === 'false' && (view.diff.code.length > 0 || !!view.diff.state)); }
  async function mode(value, expected) { await selectOption(wd, SELECTORS.mode, value); return wait('actual diff mode/content', view => view.diff.mode === value && view.diff.busy === 'false' && (!expected || view.diff.code.join('\n').includes(expected))); }
  async function openSettings(scope = 'global') { await wd.click(SELECTORS.settings); await wait('actual settings dialog', view => view.settings.visible); if (scope !== (await observe()).settings.scope) await selectOption(wd, '[data-setting-scope]', scope); }
  async function editSettings(section, fields) { await wd.click(`[data-settings-dialog] [data-section=${css(section)}]`); for (const [key, value] of Object.entries(fields)) { const selector = `[data-settings-dialog] [data-setting=${css(key)}]`; const current = (await observe()).settings.values[key]; if (current === value) continue; if (typeof value === 'boolean') await wd.click(selector); else if (await wd.script('return document.querySelector(arguments[0])?.tagName === "SELECT";', [selector])) await selectOption(wd, selector, String(value)); else await wd.fill(selector, String(value)); } }
  async function saveSettings() { await wd.click(SELECTORS.settingsSave); await wait('settings save completed', view => view.settings.saveDisabled === true); await wd.click(SELECTORS.settingsClose); return wait('settings closed', view => !view.settings.visible); }
  async function dismissExpectedErrors() {
    const view = await observe({ allowErrors: true });
    if (view.errors.length) {
      const canDismiss = await wd.script('const e=document.querySelector(".notice-strip.error button[aria-label=\\"Dismiss error\\"]");return !!e&&!!e.getClientRects().length;');
      if (canDismiss) await wd.click('.notice-strip.error button[aria-label="Dismiss error"]');
    }
  }
  async function nativeDrag(selector, dx, dy) {
    const bounds = await wd.script('const e=document.querySelector(arguments[0]);if(!e||!e.getClientRects().length)return null;const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};', [selector]);
    assert(bounds, 'Real native drag handle must be visible.');
    try { await wd.call('POST', `${wd.prefix}/actions`, { actions: [{ type: 'pointer', id: 'vue-owned-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', duration: 0, origin: 'viewport', x: Math.round(bounds.x), y: Math.round(bounds.y) }, { type: 'pointerDown', button: 0 }, { type: 'pointerMove', duration: 400, origin: 'viewport', x: Math.round(bounds.x + dx), y: Math.round(bounds.y + dy) }, { type: 'pointerUp', button: 0 }] }] }); }
    finally { await wd.call('DELETE', `${wd.prefix}/actions`); }
  }
  async function nativeWindow() { await owned.snapshot(); const windows = JSON.parse(powershell(join(run.output, 'native-window-probe.ps1'), [owned.file, run.manifest.binary.path])); assert(Array.isArray(windows)); (run.manifest.nativeWindows ??= []).push({ at: new Date().toISOString(), windows }); await json(join(run.output, 'native-window-observations.json'), run.manifest.nativeWindows); return windows.filter(window => window.title === 'QGitGraph' && window.class === 'Tauri Window'); }
  try {
    // Fingerprint even failed setup, before launching anything or touching fixtures.
    run.manifest.binary = await fingerprint(options.binary); await run.save();
    if (process.platform !== 'win32') throw new BlockedError('Actual Windows native desktop is required; no emulated pass.');
    run.gitBinary = gitExecutable(options.git); run.manifest.git.executable = run.gitBinary;
    fixture = await createVueFixtures(run, check, { full: options.suite === 'full', extended: !!ux }); accepted = structuredClone(fixture.snapshots); await writeFile(join(run.output, 'native-window-probe.ps1'), NATIVE_WINDOW_PROBE, { flag: 'wx' });
    await step('actual-native-startup-and-profile-gate', async () => {
      try { wd = await startDesktop(run, options, owned); } catch (error) { if (!ux) throw error; throw new BlockedError(`UX driver startup unavailable: ${error.message}`); }
      if (ux) assert.equal(run.manifest.binary.sha256, ux.binary.sha256);
      monitor = monitorOwnedProcesses(owned);
      const originalCall = wd.call.bind(wd); wd.call = (method, path, body, timeout = 20_000) => { check(); return originalCall(method, path, body, Math.max(1, Math.min(timeout, 45_000, deadline - Date.now()))); };
      return { sessionId: wd.sessionId, nativeProfile: run.manifest.profileVerified, binarySha256: run.manifest.binary.sha256 };
    });
    await step('vue-native-boot-isolated-profile', async () => { const view = await observe(); assert.equal(view.shell.path, ''); assert.equal(view.shell.task, 'idle'); assert.equal(view.locale, 'en'); assert(view.titlebar.box && view.titlebar.buttons.length === 3); assert.equal(await wd.script('return !!document.querySelector(".usage-recorder") || [...document.querySelectorAll("body *")].some(e=>/^(?:Usage log|使用日志)$/.test(e.textContent.trim()));'), false, 'Retired recorder and usage-log entry nodes must not exist, even hidden.'); const saved = await readJson(join(run.profileDirectory, 'state.json')); assert.deepEqual(saved.trusted, []); assert.equal(saved.lastRepo, null); await wd.call('POST', `${wd.prefix}/window/rect`, { width: 1455, height: 950 }); const resized = await wait('actual native wide layout settles', view => measurementViewport(view.viewport) && !!view.sidebar && !!view.main); assertWideLayout(resized); await capture(1); return archive('01-boot'); });
    await step('repository-open-dialog-real-path-and-read-only', async () => { const view = await open(fixture.repositories.alpha); assert.equal(view.shell.head, fixture.review); assert.equal(view.trust.trusted, false); assertFourRoots(view, fixture.repositories.alpha);
      assert.equal(await wd.script('return !!document.querySelector(".scan-status");'), false, 'Direct open must not report a cancelled or incomplete directory scan.');
      await localTab(); assert.equal((await observe()).local.hasWriter, false); return archive('02-open-read-only'); });
    await step('trust-dialog-explicit-repository-confirmation', () => trust(fixture.repositories.alpha));
    await step('history-commit-parent-diff-old-new-unified-split', async () => {
      await selectCommit(fixture.review); let view = await observe(); assert.deepEqual(view.inspector.parents, [fixture.parent1, fixture.parent2]);
      await selectOption(wd, SELECTORS.parent, fixture.parent2); await wait('second parent selected', view => view.inspector.parent === fixture.parent2 && view.inspector.busy === 'false');
      await selectOption(wd, SELECTORS.parent, fixture.parent1); await wait('first parent selected', view => view.inspector.parent === fixture.parent1 && view.inspector.busy === 'false');
      await openFile(fixture.readPath); await mode('old', fixture.oldText.split('\n')[0]); await archive('03-diff-old'); await mode('new', fixture.newText.split('\n')[0]); await archive('04-diff-new');
      if (ux) {
        await wd.click('.dp-viewport'); await wd.keys([String.fromCharCode(0xe00f)]);
        await wd.wait('full text actually scrolled', 'return document.querySelector(".dp-viewport").scrollTop>0;');
        await wd.keys([String.fromCharCode(0xe011)]); await wd.wait('top of diff', 'return document.querySelector(".dp-viewport").scrollTop===0;');
      }
      await mode('unified', fixture.newText.split('\n')[0]); await archive('05-diff-unified'); view = await mode('split', fixture.newText.split('\n')[0]); assert(view.diff.split); return archive('06-diff-split');
    });
    await step('worktree-inspect-index-and-working-diff', async () => {
      await historyTab(); await wd.click('.hp-working'); await wait('working node opens changes', view => view.local.visible);
      assertGroups(await observe(), gitFacts(run, fixture.repositories.alpha)); const observations = [];
      for (const [group, expected, absent] of [['staged', 'INDEX independently staged bytes', 'WORKTREE independently unstaged bytes'], ['unstaged', 'WORKTREE independently unstaged bytes', 'HEAD original bytes']]) {
        await wd.click(`${localFile(group, fixture.overlap)} .ch-file-open`);
        const view = await wait('local real group/path diff', view => view.diff.path === fixture.overlap && view.diff.busy === 'false' && view.diff.code.length > 0 && view.diff.group === group);
        assert(view.local.files.some(item => item.group === group && item.path === fixture.overlap && item.selected)); assert(view.diff.code.join('\n').includes(expected)); assert(!view.diff.code.join('\n').includes(absent)); observations.push({ group, target: view.diff.target, code: view.diff.code });
        if (options['expand-local-list'] && group === 'staged') {
          await archive('local-default-layout-before-assisted-resize');
          await nativeDrag('.size-handle[aria-label="Resize local file list"]', 0, 320);
          await wait('real local list expanded with native pointer drag', view => view.local.filesBox?.height >= 120);
          run.manifest.vue.assistedLocalResize = { source: 'automated-test', reason: 'Explicit investigation flag: default list layout failed in an earlier run; native pointer drag on the actual separator enables remaining coverage. Not a repaired-default-layout pass.' };
          run.manifest.vue.limitations.push('Assisted local-list resize was used; default local preview layout is not passed by this run.');
        }
      }
      const view = await observe(); assert.equal(view.local.hasWriter, false); assertSameSnapshot(accepted.alpha, await repositorySnapshot(run, fixture.repositories.alpha));
      if (ux) {
        await wd.wait('visible local split headings line up with the corresponding body columns', `
          const panel = [...document.querySelectorAll('.dp-panel.is-split')].find(e => e.getClientRects().length);
          const heading = panel?.querySelector('.dp-side-head span+span'), body = panel?.querySelector('.dp-half+.dp-half');
          return !!heading && !!body && Math.abs(heading.getBoundingClientRect().left - body.getBoundingClientRect().left) < 1;
        `);
      }
      await capture(11); return { observations, evidence: await archive('07-local-group-path') };
    });
    await step('directory-four-root-current-repository-navigation', async () => { await open(fixture.root, 'directory', 1); let view = await observe(); assertFourRoots(view, fixture.repositories.alpha); assert(view.repositories.some(item => samePath(item.path, fixture.repositories.bravo))); await wd.click(`.repository-row[data-repository-path=${css(fixture.repositories.bravo)}] .repository-name`); view = await wait('Bravo actual activation', view => samePath(view.shell.path, fixture.repositories.bravo) && view.shell.head === fixture.bravoHead && view.shell.task === 'idle'); assertFourRoots(view, fixture.repositories.bravo); await wd.click(`.repository-row[data-repository-path=${css(fixture.repositories.alpha)}] .repository-name`); view = await wait('Alpha actual reactivation', view => samePath(view.shell.path, fixture.repositories.alpha) && view.shell.task === 'idle'); assertFourRoots(view, fixture.repositories.alpha); assert(view.repositories.find(item => item.current === 'true').branchControl.visible); return archive('08-four-root-navigation'); });
    if (ux) {
      const { exerciseWorkbench } = await import('./lib/ux-flow.mjs');
      await step('ux-workbench-interactions', () => exerciseWorkbench({ wd, fixture, capture, wait, observe, historyTab, selectCommit, openSettings, editSettings, saveSettings, nativeDrag, theme: ux.theme }));
    }
    await step('settings-deep-global-repository-language-theme-state', async () => {
      await openSettings(); const initial = await observe(); assert.deepEqual(initial.settings.sections, ['appearance', 'history', 'files', 'messages', 'tools', 'defaults', 'shortcuts', 'columns', 'about']);
      await editSettings('appearance', { theme: 'dark', language: 'en', localChangesPosition: 'middle', detailPosition: 'bottom' }); await editSettings('defaults', { 'dialogDefaults.pullMode': 'merge', 'dialogDefaults.resetMode': 'keep' }); await editSettings('shortcuts', { 'shortcuts.find': 'Ctrl+Shift+F' }); await editSettings('tools', { discoveryDepth: 2 }); await saveSettings(); await wait('actual dark layout', view => view.theme === 'dark'); assertWideLayout(await observe()); await archive('09-settings-dark');
      await openSettings(); await editSettings('appearance', { theme: 'light', language: 'zh-CN' }); await saveSettings(); const light = await wait('actual zh-CN and light applied', view => view.theme === 'light' && view.locale === 'zh-CN'); assertFourRoots(light, fixture.repositories.alpha); assertWideLayout(light); await archive('10-settings-light-zh');
      await wd.click('.native-titlebar button[aria-label="打开全局设置"]'); await wait('Chinese settings available', view => view.settings.visible); await editSettings('appearance', { language: 'en' }); await saveSettings(); await wait('English language reapplied', view => view.locale === 'en');
      await openSettings('repository'); await editSettings('appearance', { diffView: 'split' }); await saveSettings();
      await openSettings(); await editSettings('appearance', { localChangesPosition: 'inline' }); await saveSettings(); await localTab(); const inline = await wait('actual inline local panel', view => view.local.visible && view.local.inline); assertGroups(inline, gitFacts(run, fixture.repositories.alpha)); await archive('10-inline-local-light');
      await openSettings(); await editSettings('appearance', { localChangesPosition: 'middle' }); await saveSettings(); await wait('actual middle local panel', view => view.local.visible && !view.local.inline);
      await openSettings(); await wd.click('[data-section="about"]'); const about = await wait('native settings diagnostics profile', view => samePath(view.settings.profile, run.profileDirectory)); await wd.click(SELECTORS.settingsClose);
      const state = await readJson(join(run.profileDirectory, 'state.json')); assert.equal(state.settings.language, 'en'); assert.equal(state.settings.theme, 'light'); assert.equal(state.settings.dialogDefaults.resetMode, 'keep'); assert.equal(state.settings.shortcuts.find, 'Ctrl+Shift+F'); assert.equal(state.settings.discoveryDepth, 2); assert.equal(state.repoSettings[about.shell.path ? (await wd.script('return document.querySelector(".app-shell").dataset.repoId;')) : ''].diffView, 'split');
      if (ux?.theme === 'dark') { await wd.click('.native-titlebar button[aria-label="Toggle theme"]'); await wait('dark UX theme restored', v => v.theme === 'dark'); }
      return { settings: state.settings, diagnosticsProfile: about.settings.profile };
    });
    await step('sidebar-real-separator-keyboard-and-collapse', async () => { const before = await observe(); await wd.click(SELECTORS.separator); await wd.keys([KEY.right, KEY.right, KEY.right]); const resized = await wait('real sidebar width changed', view => Math.abs(view.sidebar.width - before.sidebar.width) > 2); await wd.click('.native-titlebar button[aria-label="Collapse repository navigation"]'); await wait('sidebar actually collapsed', view => !view.sidebar); await wd.click('.native-titlebar button[aria-label="Expand repository navigation"]'); const after = await wait('sidebar actually reopened', view => !!view.sidebar); assert(Math.abs(after.sidebar.width - resized.sidebar.width) <= 3); return { before: before.sidebar, resized: resized.sidebar, after: after.sidebar, evidence: await archive('11-sidebar-reopen') }; }, { continueOnFailure: true });
    if (options.suite !== 'smoke') {
      const selected = (view, oid) => view.shell.task === 'idle' && view.history.rows.some(row => row.oid === oid && row.selected) && view.inspector.busy === 'false';
      await step('graph-parent-child-shortcuts', async () => {
        await selectCommit(fixture.review);
        if (!await wd.script('return document.activeElement === document.querySelector(".hp-list")')) {
          // 点击图道而非可能覆盖行中心的引用按钮，等待详情稳定再切回。
          await wd.click(commitRow(fixture.parent1) + ' .hp-graph');
          await wait('first parent before refocus', view => selected(view, fixture.parent1) && view.inspector.oids.includes(fixture.parent1));
          await wd.click(commitRow(fixture.review) + ' .hp-graph');
          await wait('merge focused', view => selected(view, fixture.review) && view.inspector.oids.includes(fixture.review));
        }
        assert(await wd.script('return document.activeElement === document.querySelector(".hp-list")'), 'Commit list must own keyboard focus.');
        await wd.chord(String.fromCharCode(0xe009), KEY.down);
        await wait('first parent', view => selected(view, fixture.parent1));
        await wd.chord(String.fromCharCode(0xe009), String.fromCharCode(0xe013));
        await wait('merge child', view => selected(view, fixture.review)); return archive('12-topology');
      });
      await step('graph-head-and-stash-navigation', async () => {
        await wd.chord(String.fromCharCode(0xe009), 's'); await wait('stash in graph', view => selected(view, fixture.stashOid));
        await wd.chord(String.fromCharCode(0xe009), 'h'); await wait('HEAD in graph', view => selected(view, fixture.review));
        return archive('13-head');
      });
      await step('graph-restore-history-diff', async () => {
        await openFile(fixture.readPath); await mode('split', fixture.newText.split(String.fromCharCode(10))[0]);
        await open(fixture.repositories.bravo); await wait('second repository', view => view.shell.head === fixture.bravoHead);
        await open(fixture.repositories.alpha);
        const restored = await wait('restored merge Diff', view => selected(view, fixture.review) && view.diff.path === fixture.readPath && view.diff.busy === 'false' && view.diff.split);
        assert(restored.diff.code.join(' ').includes(fixture.newText.split(String.fromCharCode(10))[0]));
        await historyTab(); await wait('explicit history keeps file', view => selected(view, fixture.review) && !view.diff.visible && view.inspector.files.some(file => file.title === fixture.readPath && file.selected === 'true'));
        return archive('14-restored-history');
      });
    }
    if (options.suite === 'full') {
      await step('binary-diff-explicit-no-text', async () => { await open(fixture.repositories.alpha); await selectCommit(fixture.review); await openFile('binary.bin'); const view = await wait('explicit binary diff state', view => /二进制|binary/i.test(view.diff.state ?? '')); assert.equal(view.diff.code.length, 0); await capture(10); return archive('14-binary'); });
      await step('repository-open-error-explicit-and-cancel-no-write', async () => { const before = await observe(); await wd.click(SELECTORS.open); await selectOption(wd, SELECTORS.openMode, 'repository'); await wd.fill(SELECTORS.openPath, join(fixture.workspace, 'does-not-exist')); await wd.click(SELECTORS.openSubmit); const error = await wait('actual invalid repository error', view => view.errors.length > 0 && view.shell.task === 'idle', 25_000, { allowErrors: true }); assert(samePath(error.shell.path, before.shell.path)); await capture(2, true); await archive('15-open-error', { allowErrors: true }); await wd.keys([KEY.escape]); if ((await observe({ allowErrors: true })).errors.length) await wd.click('.notice-strip.error button[aria-label="Dismiss error"]'); await wait('explicit error dismissed', view => !view.errors.length); await wd.click(SELECTORS.open); await wd.fill(SELECTORS.openPath, fixture.repositories.bravo); await wd.keys([KEY.escape]); const after = await wait('open dialog cancelled before action', view => !view.dialogs.length); assert.equal(after.shell.path, before.shell.path); return { errors: error.errors, unchangedPath: after.shell.path }; });
      await step('in-flight-diff-cancel-observed-not-inferred', async () => {
        await selectCommit(fixture.review); await selectOption(wd, SELECTORS.fileView, 'list');
        for (const path of ux ? ['zz-cancel.txt', 'zz-retry.txt', 'zz-retry2.txt'] : [fixture.readPath]) {
          await wd.click(fileRow(path));
          if (await cancelVisiblePatch(wd, path)) {
            const cancelled = await wait('actual diff cancelled state', view => view.diff.path === path && view.diff.busy === 'false' && /取消|cancel/i.test(view.diff.state ?? ''));
            return { state: cancelled.diff.state };
          }
          await historyTab();
        }
        throw new BlockedError('All uncached patches finished before an in-flight cancellation could be observed.');
      }, { allowBlocked: true });
      await step('native-review-only-successfully-loaded-files', async () => {
        await selectCommit(fixture.review); await selectOption(wd, SELECTORS.fileView, 'list');
        await wd.clickText('.ci-actions button', 'Start review');
        await wait('review explicitly active with no inferred marks', view => /Reviewing/.test(view.inspector.footer) && view.inspector.reviewed.length === 0);
        await openFile('binary.bin'); await wait('binary read visible', view => /binary/i.test(view.diff.state ?? ''));
        await historyTab(); let view = await observe(); assert.equal(view.inspector.reviewed.length, 0, 'Binary/unloaded text must not be auto-reviewed.');
        await openFile(fixture.readPath); await mode('unified', fixture.newText.split('\n')[0]); await historyTab();
        view = await wait('only successful real text diff reviewed', view => view.inspector.reviewed.length === 1 && view.inspector.reviewed[0] === fixture.readPath);
        await wd.clickText('.ci-actions button', 'End review'); return archive('14-review-success-only');
      });
      await step('native-diff-read-error-and-retry', async () => {
        const target = fixture.readFault; await open(target.path); await trust(target.path); await selectCommit(target.review); await selectOption(wd, SELECTORS.fileView, 'list');
        const before = await repositorySnapshot(run, target.path); assertSameSnapshot(accepted.fault, before);
        const object = await fingerprint(target.looseObject), objectIdentity = await lstat(target.looseObject); assert(inside(before.identity.gitDir, target.looseObject));
        const quarantine = join(run.output, 'quarantined-loose-blob'); await mkdir(quarantine); const stored = join(quarantine, 'owned-blob');
        const event = { label: 'harness-fault-quarantine-loose-blob', actor: 'harness', source: 'automated-test', at: new Date().toISOString(), repositoryIdentity: before.identity, object, status: 'pending' }; mutations.push(event);
        await rename(target.looseObject, stored); assertSameObjectEntry(objectIdentity, await lstat(stored)); event.status = 'quarantined'; await json(join(run.output, 'accepted-mutations.json'), mutations);
        let error;
        try {
          await wd.click(fileRow('fault.txt'));
          error = await wait('actual missing blob diff error', view => view.diff.visible && view.diff.path === 'fault.txt' && view.diff.busy === 'false' && view.errors.length > 0, 25_000, { allowErrors: true });
          assert.equal(error.diff.code.length, 0);
          assert(error.errors.some(message => /bad object|bad blob|unable to read|could not read|missing|does not exist|not a valid object|invalid object|object.*not found|couldn't resolve|unable to resolve/i.test(message)), 'The observed failure must identify the deliberately missing owned object, not any arbitrary UI error.');
          assert(error.errors.some(message => message.includes(target.oid)), 'Missing-object error must reference this exact quarantined blob OID.');
          if (ux) assert.equal(error.inspector.reviewed.length, 0); await capture(18, true); await archive('negative-missing-blob', { allowErrors: true });
        } finally {
          assertSameObjectEntry(objectIdentity, await lstat(stored));
          assert.equal((await fingerprint(stored)).sha256, object.sha256, 'Quarantine changed; refuse restoration over unknown bytes.');
          let absent = false; try { await lstat(target.looseObject); } catch (error) { if (error.code === 'ENOENT') absent = true; else throw error; }
          assert(absent, 'The original object path appeared concurrently; retain quarantine and never overwrite it.');
          // Copy with an exclusive create instead of rename-overwrite: a racing
          // writer can never have its object replaced by the recovery path.
          await writeFile(target.looseObject, await readFile(stored), { flag: 'wx' }); event.status = 'restored-exclusive'; event.restoredAt = new Date().toISOString();
          assert.equal((await fingerprint(target.looseObject)).sha256, object.sha256); await json(join(run.output, 'accepted-mutations.json'), mutations);
        }
        await wd.clickText('.dp-state button', 'Retry');
        await wait('real diff retry succeeds after exact object restoration', view => view.diff.path === 'fault.txt' && view.diff.busy === 'false' && view.diff.code.join('\n').includes('Dedicated missing-object diff target'), 25_000, { allowErrors: true });
        await dismissExpectedErrors(); assertSameSnapshot(before, await repositorySnapshot(run, target.path)); return { expectedError: error.errors, restoredObjectSha256: object.sha256, evidence: await archive('negative-missing-blob-retry') };
      });
    }
    await step('native-titlebar-actual-maximize-restore-minimize', async () => {
      await wd.call('POST', `${wd.prefix}/window/rect`, { width: 1455, height: 950 }); let windows = await nativeWindow(); assert.equal(windows.length, 1); assert.equal(windows[0].maximized, false); const baseline = windows[0];
      await wd.click(SELECTORS.maximize); const maximized = await until('native IsZoomed after titlebar maximize', async () => { const items = await nativeWindow(); return items.length === 1 && items[0].maximized ? items[0] : false; }, { timeout: 12_000 });
      await wd.click(SELECTORS.maximize); const restored = await until('native IsZoomed after titlebar restore', async () => { const items = await nativeWindow(); return items.length === 1 && !items[0].maximized ? items[0] : false; }, { timeout: 12_000 }); assert(Math.abs(restored.rect.width - baseline.rect.width) <= 2);
      if (ux) {
        await wd.call('POST', wd.prefix + '/window/rect', measurementRect);
        const previous = (await wait('native viewport restored', v => measurementViewport(v.viewport))).sidebar.width;
        await nativeDrag(SELECTORS.separator, 36, 0); await wait('sidebar drag', v => v.sidebar.width > previous + 8);
        await capture(17);
      }
      await archive('16-window-restored'); await wd.click(SELECTORS.minimize); const minimized = await until('native IsIconic after titlebar minimize', async () => { const items = await nativeWindow(); return items.length === 1 && items[0].minimized ? items[0] : false; }, { timeout: 12_000 });
      await wd.call('POST', `${wd.prefix}/window/maximize`, {}); await wd.call('POST', `${wd.prefix}/window/rect`, { width: 1455, height: 950 }); const returned = await until('native window restored by driver', async () => { const items = await nativeWindow(); return items.length === 1 && !items[0].minimized ? items[0] : false; }, { timeout: 12_000 }); return { baseline, maximized, restored, minimized, returned };
    });
    await step('native-profile-reopen-restores-settings-trust-sidebar', async () => {
      // Persist the actual directory/sidebar owner before restart. A single
      // repository intentionally has no directory-scope width preference.
      await open(fixture.repositories.alpha); await open(fixture.root, 'directory', 1);
      // Establish a measured user-chosen width for this exact directory owner,
      // then require the persisted file to contain that same pixel width before
      // deleting the session. A scope default alone is not resize evidence.
      await wd.click(SELECTORS.separator); await wd.keys([KEY.right]);
      if (ux) await selectCommit(fixture.review);
      const baselineView = await observe();
      await until('actual directory sidebar width flushed before restart', async () => { const state = await readJson(join(run.profileDirectory, 'state.json')); return samePath(state.directoryScope?.root, fixture.root) && Math.abs(state.directoryScope.width - baselineView.sidebar.width) <= 3 ? state : false; }, { timeout: 10_000 });
      if (ux) await until('selection and theme flushed', async () => {
        const state = await readJson(join(run.profileDirectory, 'state.json'));
        return state.settings.theme === ux.theme && Object.values(state.views).some(view => view.selected === fixture.review);
      });
      await restoreViewport(wd, async () => (await observe()).viewport);
      const before = await wait('stable viewport before restart', v => measurementViewport(v.viewport)); const beforeNativeRect = await wd.call('GET', `${wd.prefix}/window/rect`); await archive('17-before-reopen');
      const oldSession = { ...run.manifest.session, closedAt: new Date().toISOString() };
      await wd.call('DELETE', wd.prefix); wd.sessionId = null; run.manifest.session = null; (run.manifest.sessions ??= []).push(oldSession); lastSequence = undefined; await run.save();
      const session = await wd.call('POST', '/session', { capabilities: { alwaysMatch: { 'tauri:options': { application: run.manifest.binary.path, args: [`--profile-dir=${run.profileDirectory}`], webviewOptions: { userDataFolder: run.manifest.webviewDataDirectory } } } } }, 90_000); wd.sessionId = session.sessionId; assert(wd.sessionId); assert.notEqual(wd.sessionId, oldSession.id); run.manifest.session = { id: wd.sessionId, endpoint: wd.endpoint, capabilities: session.capabilities, createdAt: new Date().toISOString(), restartedFrom: oldSession.id, args: oldSession.args, webviewOptions: oldSession.webviewOptions }; await owned.snapshot(); await run.save();
      await wd.call('POST', `${wd.prefix}/window/rect`, { width: beforeNativeRect.width, height: beforeNativeRect.height, x: beforeNativeRect.x, y: beforeNativeRect.y });
      await restoreViewport(wd, () => wd.script('return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio}'));
      const after = await wait('same native isolated profile reopened', view => view.shell.task === 'idle' && samePath(view.shell.path, before.shell.path) && measurementViewport(view.viewport), 60_000); assert.equal(after.theme, ux?.theme ?? 'light'); assert.equal(after.locale, 'en'); assert.equal(after.trust.trusted, true); assert.equal(after.viewport.width, before.viewport.width, 'Restart width comparison requires the same real viewport.'); assert.equal(after.viewport.height, before.viewport.height); assert.equal(after.viewport.dpr, before.viewport.dpr, 'Restart width comparison requires the same real DPI.'); if (before.sidebar && after.sidebar) assert(Math.abs(after.sidebar.width - before.sidebar.width) <= 3); assertFourRoots(after, after.shell.path); assert.equal((await fingerprint(options.binary)).sha256, run.manifest.binary.sha256); if (ux) {
        await wait('restored selected commit', v => v.history.rows.some(item => item.oid === fixture.review && item.selected));
        await capture(20); await archive('18-reopened'); const bravo = await open(fixture.repositories.bravo); assert.equal(bravo.trust.trusted, false); return { restoredSelection: fixture.review, unconfirmedRepositoryReadOnly: true };
      }
      return archive('18-reopened');
    }, { continueOnFailure: true });
    await step('native-titlebar-close-actual-window-exit', async () => { await wd.click(SELECTORS.close); const exited = await until('owned application native window actually closed', async () => (await nativeWindow()).length === 0, { timeout: 15_000 }); return { nativeWindowClosed: exited, source: 'automated-test' }; });
  } catch (error) { if (ux) console.log('QG_DIAG=' + failureMarker(error)); failure = error; run.manifest.error = errorInfo(error); run.manifest.status = error instanceof BlockedError ? 'blocked' : 'failed'; }
  finally {
    wd ??= run.webDriver;
    // Failure evidence is captured before cleanup, including startDesktop failures.
    // This preserves the actual session rather than inventing a missing screenshot.
    if (wd?.sessionId && (failure || options.only)) {
      try { await archiveDesktop(run, wd, 'failure'); } catch (error) { cleanupErrors.push({ phase: 'archive', ...errorInfo(error) }); }
    }
    if (wd?.sessionId) { try { await wd.call('DELETE', wd.prefix, undefined, 12_000); if (run.manifest.session) run.manifest.session.closedAt = new Date().toISOString(); } catch (error) { run.manifest.sessionCloseError = errorInfo(error); } wd.sessionId = null; }
    if (monitor) try { await monitor.stop(); } catch (error) { cleanupErrors.push({ phase: 'monitor', ...errorInfo(error) }); }
    try { run.manifest.cleanup = await owned.cleanup(); if (run.manifest.cleanup.remaining?.length || run.manifest.cleanup.errors?.length) throw new Error('Exact owned process cleanup was incomplete.'); } catch (error) { cleanupErrors.push({ phase: 'owned-cleanup', ...errorInfo(error) }); }
    if (fixture) {
      const after = {};
      try { for (const [name, path] of Object.entries(fixture.repositories)) after[name] = await repositorySnapshot(run, path); await json(join(run.output, 'repository-after.json'), after); for (const name of Object.keys(accepted)) { assertSameSnapshot(accepted[name], after[name], `final integrity ${name}`); if (ux) assert.equal((await fingerprint(join(after[name].identity.gitDir, 'config'))).sha256, accepted[name].configSha256); } run.manifest.integrity = { status: 'passed', repositories: Object.keys(after), acceptedMutations: mutations.length }; }
      catch (error) { run.manifest.integrity = { status: 'failed', error: errorInfo(error) }; run.manifest.status = 'failed'; }
    }
    clearTimeout(timer); process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    run.manifest.cleanupErrors = cleanupErrors; if (cleanupErrors.length) run.manifest.status = 'failed';
    run.manifest.coverage = coverageFor(options.suite, run.manifest.results, { assisted: Boolean(run.manifest.vue.assistedLocalResize) });
    if (run.manifest.status === 'running') run.manifest.status = resultStatus(run.manifest.results);
    if (run.manifest.status === 'passed' && (run.manifest.coverage.missing.length || run.manifest.coverage.duplicates.length || run.manifest.coverage.failed.length)) run.manifest.status = 'failed';
    if (run.manifest.status === 'passed' && run.manifest.coverage.blocked.length) run.manifest.status = 'blocked';
    run.manifest.finishedAt = new Date().toISOString(); await run.save();
    await json(join(run.output, 'report.json'), { schemaVersion: 1, kind: 'vue-desktop', runId: process.env.QG_SANDBOX_RUN_ID, startedAt: run.manifest.startedAt, finishedAt: run.manifest.finishedAt, source: 'automated-test', status: run.manifest.status, suite: options.suite, scenarioFilter: options.only ?? null, assisted: Boolean(run.manifest.vue.assistedLocalResize), coverage: run.manifest.coverage, binary: run.manifest.binary, results: run.manifest.results, integrity: run.manifest.integrity, cleanup: run.manifest.cleanup, cleanupErrors, limitations: run.manifest.vue.limitations, error: run.manifest.error });
    console.log(`${run.manifest.status.toUpperCase()} ${join(run.output, 'report.json')}`); process.exitCode = run.manifest.status === 'passed' ? 0 : run.manifest.status === 'blocked' ? 2 : 1;
  }
  return run.manifest;
}
if (isMain(import.meta.url)) main().catch(error => { console.log('QG_DIAG=' + failureMarker(error)); console.error(error.stack ?? error); process.exitCode = error instanceof BlockedError ? 2 : 1; });
