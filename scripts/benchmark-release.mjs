#!/usr/bin/env node
import assert from 'node:assert/strict';
import { release } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertFixtureDirectory, failureMarker } from './lib/sandbox.mjs';
import { PROJECT, assertSameSnapshot, createRun, fingerprint, gitText, isMain, json, parseArgs, powershell, readJson, required, samePath, sha256, until } from './lib/run.mjs';
import { BlockedError, OwnedProcesses, startDesktop } from './lib/desktop.mjs';
import { repositorySnapshot } from './lib/fixtures.mjs';
import { COUNT, compareRound, idleSummary, verdict } from './lib/benchmark-stats.mjs';
import { guestExecutable, measurementViewport } from './lib/ux-evidence.mjs';
import { assertResourceReadOnlyProfile, resourceProcessGroups } from './measure-resources.mjs';
import { SELECTORS, assertRootContract, commitRow, createVueFixtures, fileRow, selectOption } from './test-vue-desktop.mjs';

const inputs = ['before', 'binary', 'driver', 'tauri-driver', 'git'];
export function parseBenchmarkOptions(argv) {
  const values = [...inputs, 'output'];
  const options = parseArgs(argv, { values, flags: ['help'] });
  return options.help ? options : required(options, values);
}

// Hidden graph and inspector nodes survive tab changes. Require a real hit target.
export const READ_BENCHMARK = `
const s=document.querySelector('.app-shell'); if(!s || !s.dataset.configDirectory) return null;
const find=selector=>document.querySelector(selector);
const visible=e=>!!e && !!e.getClientRects().length && getComputedStyle(e).visibility==='visible';
const hit=e=>{if(!visible(e)) return false;const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));};
const ready=e=>visible(e)&&e.getAttribute('aria-busy')==='false';
const [graph,read,side]=arguments, list=find('.hp-list'), inspector=find('.ci-panel'), diff=find('.diff-workspace .dp-panel');
const open=find('.native-titlebar .breadcrumb'), search=find('#history-search');
return {shell:{profile:s.dataset.configDirectory,mode:s.dataset.hostMode,task:s.dataset.taskState,sequence:s.dataset.taskSequence,path:s.dataset.repoPath,head:s.dataset.repoHead},
 errors:[...document.querySelectorAll('[role=alert]')].some(e=>visible(e)&&!!e.textContent.trim()),trusted:!!find('.trust-chip.trusted'),readOnly:visible(find('.trust-chip:not(.trusted)')),
 dialog:[...document.querySelectorAll('[role=dialog]')].some(visible),interactive:hit(open)&&!open.disabled,
 viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio,theme:document.documentElement.dataset.theme,lang:document.documentElement.lang},
 graph:ready(list)&&hit(find(graph)),selected:find(graph)?.closest('.hp-row')?.getAttribute('aria-selected')==='true',
 oid:inspector?.querySelector('.ci-oid')?.textContent.trim(),files:ready(inspector)&&hit(find(read))&&hit(find(side)),
 path:diff?.querySelector('.dp-identity strong')?.textContent.trim(),code:ready(diff?.querySelector('.dp-viewport'))?[...diff.querySelectorAll('.dp-code')].filter(hit).map(e=>e.textContent):[],
 metadata:[...document.querySelectorAll('.root-row')].slice(1).map(e=>e.querySelector('.node-count')?.textContent.trim()),
 scroll:list?.scrollTop,search:search?.value,rows:find('.hp-count')?.textContent.trim(),empty:visible(find('.hp-empty'))};`;

// 两版默认主窗口均为 1280×820；必须等语言、主题和实际视口一起生效才停止启动计时。
export function startupReady(viewport) {
  return viewport.width === 1280 && viewport.height === 820 && viewport.dpr > 0 && viewport.lang === 'en' && viewport.theme === 'dark';
}

const policy = {
  minimumValid: COUNT, clock: 'performance.now, ms; WebDriver dispatch to first observed usable DOM (10ms poll + transport)',
  startup: 'POST /session to interactive, idle empty desktop with exact profile, 1280x820 default viewport, dark theme and English locale',
  open: 'submit exact fixture to first unobstructed clickable merge graph row, not merely idle',
  select: 'merge graph click to matching OID and both visible clickable files',
  firstDiff: 'read.txt click to matching non-busy visible diff text', switchFile: 'side.txt click after returning to history to different path and expected visible text',
  refresh: 'refresh click to advanced task sequence, idle (including metadata), restored graph and submodule/tag/stash counts',
  cold: 'new process + empty profile/WebView2, not cold disk', warm: 'new process reusing profile/WebView2 after repository close; reopen after primer; prime selection and both diffs in the same active repository generation',
  quantiles: 'linear interpolation (n-1)*p; p50 >10% or p95 >20%, same percentile also >50ms; repeat whole matrix once, fail only recurring cell/percentile',
  resources: 'observational only; one-core CPU and private bytes of owned application and descendants including WebView2, excluding drivers; counter deltas only between sightings of same PID + creation time',
};

async function resourceWindow(wd, owned, binary, read, wait, signal) {
  const observations = {};
  for (const kind of ['scroll', 'input']) {
    const start = performance.now(), samplesMs = [];
    for (let i = 0; i < 6; i++) {
      const even = i % 2 === 0, query = even ? 'Merge actual two-parent review' : '';
      const t = performance.now();
      if (kind === 'scroll') {
        const at = await wd.script('const r=document.querySelector(".hp-list").getBoundingClientRect();return {x:Math.round(r.left+80),y:Math.round(r.top+90)};');
        await wd.call('POST', `${wd.prefix}/actions`, { actions: [{ type: 'wheel', id: 'history-wheel', actions: [{ type: 'scroll', origin: 'viewport', ...at, deltaX: 0, deltaY: even ? 420 : -420, duration: 100 }] }] });
        await wait('history scroll', v => even ? v.scroll > 0 : v.scroll === 0);
      } else {
        await wd.fill('#history-search', query);
        await wait('filtered history', v => v.search === query && !v.empty && (even ? v.rows === '1' : Number(v.rows) > 1));
      }
      samplesMs.push(performance.now() - t);
    }
    observations[kind] = { count: samplesMs.length, windowMs: performance.now() - start, samplesMs };
  }
  const application = (await owned.snapshot()).find(item => samePath(item.executable, binary.path));
  assert(application);
  const idle = await wait('idle before metrics', v => v.graph && v.shell.task === 'idle');
  const samples = [], start = performance.now();
  do {
    if (samples.length) await delay(5000, undefined, { signal });
    const sample = JSON.parse(powershell(join(PROJECT, 'scripts/lib/windows-processes.ps1'), ['-Action', 'Metrics', '-InputFile', owned.file]));
    const { appProcesses } = resourceProcessGroups(sample, binary, application);
    if (!appProcesses.some(p => /[\\/]msedgewebview2\.exe$/i.test(p.executable))) throw new BlockedError('Missing WebView2 metrics.');
    samples.push({ ms: performance.now() - start, processes: appProcesses });
  } while (samples.at(-1).ms - samples[0].ms < 60000);
  const after = await read(); assert.equal(after.shell.task, 'idle'); assert.equal(after.shell.sequence, idle.shell.sequence);
  return { ...observations, idle: idleSummary(samples) };
}

async function session({ report, fixture, owned, wd, signal }, profile, binary, row, observations) {
  const repo = fixture.repositories.alpha, graph = `${commitRow(fixture.review)} .hp-graph`, first = fileRow(fixture.readPath), second = fileRow('side.txt');
  let sequence;
  async function read() {
    signal.throwIfAborted();
    const v = await wd.script(READ_BENCHMARK, [graph, first, second]);
    if (!v) return null;
    sequence = assertRootContract(v, profile.profileDirectory, sequence);
    assert(!v.errors && !v.trusted && (!v.shell.path || samePath(v.shell.path, repo)), 'Expected only the untrusted fixture and no errors.');
    return v;
  }
  const wait = (label, predicate) => until(label, async () => { const v = await read(); return v && predicate(v) ? v : false; }, { interval: 10, timeout: 45000, signal });
  const empty = v => v.interactive && !v.dialog && !v.shell.path && v.shell.task === 'idle';
  const active = v => !v.dialog && v.readOnly && samePath(v.shell.path, repo) && v.shell.head === fixture.review;
  const ready = v => active(v) && v.graph && v.shell.task === 'idle' && v.metadata.length === 3 && v.metadata.every(n => n === '1');
  const history = async () => { await wd.click(SELECTORS.historyTab); await wait('history', v => v.graph && !v.path); };
  async function timed(stage, action, condition, record = true) {
    signal.throwIfAborted();
    const start = performance.now();
    try {
      await action(); const result = await wait(stage, condition);
      if (record) row.timings[stage] = performance.now() - start;
      return result;
    } catch (error) { if (record) row.failedStage = stage; throw error; }
  }
  const boot = await timed('startup', async () => {
    const launched = await wd.call('POST', '/session', { capabilities: { alwaysMatch: { 'tauri:options': { application: binary.path, args: [`--profile-dir=${profile.profileDirectory}`], webviewOptions: { userDataFolder: profile.manifest.webviewDataDirectory } } } } }, 90000);
    wd.sessionId = launched.sessionId; assert(wd.sessionId);
  }, v => empty(v) && startupReady(v.viewport));
  report.bootViewport ??= boot.viewport; assert.deepEqual(boot.viewport, report.bootViewport);
  const processes = await owned.snapshot(); assert.equal(processes.filter(item => samePath(item.executable, binary.path)).length, 1);
  const webview = processes.find(item => /[\\/]msedgewebview2\.exe$/i.test(item.executable));
  if (!webview) throw new BlockedError('Expected owned WebView2.');
  const runtime = { sha256: (await fingerprint(webview.executable)).sha256, version: await wd.script('return navigator.userAgent.match(/Edg\\/([0-9.]+)/)?.[1] ?? null;') };
  assert(runtime.version); report.webview ??= runtime; assert.deepEqual(runtime, report.webview);
  await wd.call('POST', `${wd.prefix}/window/rect`, { width: 1455, height: 950 });
  const wide = await wait('wide app', v => empty(v) && measurementViewport(v.viewport));
  report.viewport ??= wide.viewport; assert.deepEqual(wide.viewport, report.viewport);
  assert.equal(wide.viewport.theme, 'dark'); assert.equal(wide.viewport.lang, 'en');
  async function traverse(record) {
    await wd.click(SELECTORS.open); await wait('open dialog', v => v.dialog);
    await selectOption(wd, SELECTORS.openMode, 'repository'); await wd.fill(SELECTORS.openPath, repo);
    const submit = await wd.find(SELECTORS.openSubmit), prior = sequence;
    await timed('open', () => wd.clickElement(submit), v => active(v) && v.graph && sequence > prior, record);
    await wait('all metadata loaded', ready);
    assert(!await wd.script('return !!document.querySelector(".ci-panel,.diff-workspace");'), 'Unexpected restored inspector.');
    const click = async (stage, selector, condition, measured) => {
      const element = await wd.find(selector);
      return timed(stage, () => wd.clickElement(element), v => active(v) && condition(v), measured);
    };
    async function inspect(measured) {
      await click('select', graph, v => v.selected && v.oid === fixture.review && v.files, measured);
      await click('firstDiff', first, v => v.path === fixture.readPath && v.code.some(text => text.includes('MERGED real Git text')), measured);
      await history(); await wait('second file available', v => v.files && v.oid === fixture.review);
      await click('switchFile', second, v => v.path === 'side.txt' && v.code.some(text => text.includes('Second parent independent file')), measured);
      await history(); await wd.click('.ci-panel button[aria-label="Close commit inspector"]');
      await wait('inspector closed', v => ready(v) && !v.files);
    }
    // Closing a repository clears application-level patch and detail caches.
    if (record && row.cache === 'warm') await inspect(false);
    await inspect(record);
    const before = await wait('settled before refresh', ready);
    await click('refresh', SELECTORS.refresh, v => ready(v) && Number(v.shell.sequence) > Number(before.shell.sequence), record);
    if (record && observations) observations[row.version] = await resourceWindow(wd, owned, binary, read, wait, signal);
    await wd.click('.native-titlebar button[aria-label="Open command palette"]');
    await wd.clickText('[role="dialog"] .command-list button', 'Close current repository'); await wait('close fixture', empty);
    await until('persisted clean close', async () => (await readJson(join(profile.profileDirectory, 'state.json'))).lastRepo === null, { signal });
    await assertResourceReadOnlyProfile(profile);
  }
  if (row.cache === 'warm') await traverse(false);
  await traverse(true);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseBenchmarkOptions(argv);
  if (options.help) { console.log(`node scripts/benchmark-release.mjs ${inputs.map(k => `--${k} <exe>`).join(' ')} --output <new guest directory>`); return; }
  try { assertFixtureDirectory(options.output); assertFixtureDirectory(PROJECT); }
  catch { throw new BlockedError('A verified local work directory is required.'); }
  const run = await createRun(resolve(options.output), 'benchmark-release'), owned = new OwnedProcesses(run);
  const report = { schemaVersion: 1, kind: 'benchmark-release', source: 'automated-test', runId: process.env.QG_SANDBOX_RUN_ID, status: 'blocked', startedAt: run.manifest.startedAt,
    policy, platform: { windows: release(), arch: process.arch, node: process.version, storage: 'guest-local', wsl: 'not-run', unc: 'not-run' }, rounds: [] };
  const controller = new AbortController(), { signal } = controller, interrupt = () => controller.abort();
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  const tools = {}; let fixture, phase = 'tools';
  async function close(wd) {
    if (!wd?.sessionId) return;
    await owned.snapshot(); await wd.call('DELETE', wd.prefix, undefined, 15000); wd.sessionId = null;
    await until('measured app and owned WebView2 exit', async () => !(await owned.snapshot()).some(item =>
      [tools.before, tools.binary].some(b => samePath(item.executable, b.path)) ||
      item.executable?.toLowerCase().endsWith('msedgewebview2.exe')), { timeout: 15000 });
  }
  try {
    for (const key of inputs) {
      const file = await guestExecutable(options[key], { git: key === 'git', application: ['before', 'binary'].includes(key) });
      options[key] = file.path; tools[key] = file; report[key] = { sha256: file.sha256, bytes: file.bytes };
    }
    assert.notEqual(report.before.sha256, report.binary.sha256, 'A and B must be distinct.');
    run.gitBinary = options.git; report.git.version = gitText(run, run.output, ['--version']); signal.throwIfAborted();
    phase = 'driver';
    const wd = await startDesktop(run, options, owned); report.driver.version = run.manifest.driver.version;
    assert.equal(run.manifest.driver.sha256, report.driver.sha256); assert.equal(run.manifest.tauriDriver.sha256, report['tauri-driver'].sha256);
    await close(wd); // Discard bootstrap; all measured starts have identical boundaries.
    phase = 'fixture'; signal.throwIfAborted();
    fixture = await createVueFixtures(run, () => signal.throwIfAborted(), { extended: true });
    report.fixture = { sha256: sha256(JSON.stringify(fixture.snapshots)), commits: Number(gitText(run, fixture.repositories.alpha, ['rev-list', '--count', 'HEAD'])) };
    async function measureRound(number) {
      const round = { number, resources: {}, rows: [] }; report.rounds.push(round);
      try {
        for (let index = 0; index < COUNT; index++) for (const version of index % 2 ? ['binary', 'before'] : ['before', 'binary']) {
          signal.throwIfAborted(); phase = 'profile';
          const profile = await createRun(join(run.output, `r${number}-${index}-${version}`), 'benchmark-profile');
          const stateFile = join(profile.profileDirectory, 'state.json'), state = await readJson(stateFile);
          Object.assign(state.settings, { theme: 'dark', gitPath: options.git, detailPosition: 'bottom', fileView: 'list' }); await json(stateFile, state);
          for (const cache of ['cold', 'warm']) {
            const row = { version, index, cache, timings: {} }; round.rows.push(row); phase = 'session';
            try { await session({ report, fixture, owned, wd, signal }, profile, tools[version], row, index === COUNT - 1 && cache === 'warm' ? round.resources : null); }
            finally { await close(wd); }
          }
        }
      } finally { round.summary = compareRound(round.rows); }
      return round.summary;
    }
    const first = await measureRound(1);
    const repeat = verdict(first) === 'retest' ? await measureRound(2) : undefined;
    phase = 'fingerprints';
    for (const file of Object.values(tools)) assert.equal((await fingerprint(file.path)).sha256, file.sha256);
    report.status = verdict(first, repeat);
  } catch (error) {
    report.status = phase === 'fingerprints' || phase === 'session' && error.code === 'ERR_ASSERTION' ? 'failed' : 'blocked';
    console.log('QG_DIAG=' + failureMarker(error));
    report.problem = { phase, reason: signal.aborted ? 'cancelled' : error.code === 'ERR_ASSERTION' ? 'contract mismatch' : 'measurement unavailable' };
    run.manifest.problem = { phase, message: error.message };
  } finally {
    try { await close(run.webDriver); } catch { report.status = 'failed'; report.sessionCleanup = 'failed'; }
    try {
      const cleanup = await owned.cleanup(); assert(!cleanup.remaining.length && !cleanup.errors.length); report.cleanup = 'passed';
    } catch { report.cleanup = report.status = 'failed'; }
    if (fixture) try {
      for (const [key, path] of Object.entries(fixture.repositories)) {
        const snapshot = await repositorySnapshot(run, path); assertSameSnapshot(fixture.snapshots[key], snapshot);
        assert.equal((await fingerprint(join(snapshot.identity.gitDir, 'config'))).sha256, fixture.snapshots[key].configSha256);
      }
      report.integrity = 'passed';
    } catch { report.integrity = report.status = 'failed'; }
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    if (signal.aborted && report.status === 'passed') report.status = 'blocked';
    report.finishedAt = new Date().toISOString(); run.manifest.status = report.status;
    await json(join(run.output, 'performance-report.json'), report); await run.save();
  }
  console.log(`${report.status.toUpperCase()} performance-report.json`);
  process.exitCode = report.status === 'passed' ? 0 : report.status === 'blocked' ? 2 : 1;
  return report;
}
if (isMain(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = error instanceof BlockedError ? 2 : 1; });
