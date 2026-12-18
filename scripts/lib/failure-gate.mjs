import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isDigest } from './retention.mjs';
import { PROJECT, samePath, sha256 } from './run.mjs';
import { checkReportSet, reportLimit } from './sandbox.mjs';

const base = join(PROJECT, 'artifacts', 'sandbox'), store = join(base, 'failure-gate');
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const integration = ['vitest', 'rust-tests', 'ipc-contract', 'rustfmt', 'clippy'];
const steps = { scripts: ['scripts'], integration, desktop: ['desktop'], ux: ['desktop'], performance: ['performance'], installation: [] };
const parse = data => JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
const hash = data => sha256(JSON.stringify(data));

export function validateCause(cause) {
  const valid = text => typeof text === 'string' && !/[\x00-\x1f\x7f\u2028\u2029]/.test(text) && text.trim().length >= 4 && text.trim().length <= 500;
  assert(valid(cause?.root) && valid(cause.fix) && cause.root.trim() !== cause.fix.trim(), '专项须分别说明具体根因与修复（各 4–500 字，单行）');
  return { root: cause.root.trim(), fix: cause.fix.trim() };
}

// Only signed receipts qualify. The old release runner had no scope and may only seed the history.
export function checkedRun(id, receiptBytes, doneBytes) {
  const receipt = parse(receiptBytes), done = parse(doneBytes);
  const { mode, scope, status, stage, reports } = receipt;
  assert(guid.test(id) && receipt.id === id && isDigest(receipt.source) && isDigest(receipt.inputs), '收据身份异常');
  const old = scope === undefined;
  assert(old || scope === 'final' || Object.hasOwn(steps, scope), '专项类型不明');
  assert.equal(mode, old || scope === 'final' ? 'release' : 'diagnostic');
  checkReportSet(reports.map(item => item.name), scope ?? 'final', status);
  const pin = reports.find(item => item.name === 'done.json');
  assert(pin.bytes === doneBytes.length && pin.sha256 === sha256(doneBytes), 'done.json 摘要不符');
  for (const key of ['id', 'mode', 'scope', 'status', 'stage', 'inputs', 'binary', 'before', 'installer']) {
    assert(done[key] === receipt[key], '收据与完成报告不一致：' + key);
  }
  assert(done.source === 'automated-test' && typeof done.start === 'string' && Number.isFinite(Date.parse(done.start)), '缺少运行开始时间');
  assert(typeof stage === 'string' && /^[a-z0-9-]{1,64}$/.test(stage) && Array.isArray(done.results), '完成报告缺少阶段或结果');
  if (status === 'passed') {
    assert(done.remainingProcesses === 0 && done.exportCode === 0 && done.exportStage === 'returned' && !done.exportError, '专项清理或导出未通过');
    assert(done.results.every(step => step.exit === 0), '存在未通过步骤');
    assert.equal(stage, mode === 'release' ? 'installation' : scope === 'ux' ? 'desktop' : scope);
    for (const name of mode === 'release' ? ['scripts', ...integration, 'desktop', 'performance'] : steps[scope]) {
      assert.equal(done.results.filter(step => step.name === name).length, 1, '缺少或重复专项步骤：' + name);
    }
    if (stage === 'installation') assert(isDigest(done.installer), '缺少安装包摘要');
  }
  return { receipt, done, old, digest: sha256(receiptBytes) };
}

// Use the failed domain, never the run name, source, line number or free-form error text.
function domain({ scope }, done) {
  const stage = done.results.find(step => step.exit !== 0)?.name ?? done.stage;
  if (stage === 'desktop') return scope === 'ux' || /:ux-(flow|evidence):/.test(done.desktopCheck) ? 'ux' : 'desktop';
  if (integration.includes(stage)) return 'integration';
  if (Object.hasOwn(steps, stage)) return stage;
  if (/-before(?:-|$)/.test(stage)) return 'performance';
  if (/(-binary$|^source-project-built$|^(version|compiler|node-version|git-version|webview|unpack-(web|rust|vc|sdk|registry))$)/.test(stage)) return 'desktop';
  if (/^(boot|isolation|unpack-(project|deps|git)|source-project-(source|deps))$/.test(stage)) return 'scripts';
  assert(Object.hasOwn(steps, scope), '未知失败阶段，拒绝放行：' + done.stage);
  return scope;
}

function reason(done) {
  const marker = /^(timeout|assertion|selector|interaction|stale|driver|other):(test-vue-desktop|desktop|ux-flow|ux-evidence|sandbox|benchmark-release|benchmark-stats|run|release|unknown):[0-9]{1,4}:[0-9]{1,4}$/;
  const check = [done.desktopCheck, done.performanceCheck, done.exportCheck].find(value => typeof value === 'string' && marker.test(value));
  if (check) return check;
  if (typeof done.installReason === 'string' && /^(missing-pinned-nsis|existing-tauri-cache|invalid-nsis-kit|unsupported-installer|stale-bundle|offline-bundle-unavailable|missing-installer|evergreen-runtime|evergreen-input|evergreen-setup|evergreen-exit|evergreen-changed|evergreen-recheck|existing-profile|elevated-token|no-registered-evergreen|no-signed-evergreen|existing-install|existing-install-location|existing-registration-or-shortcut|running-application|missing-pinned-0\.2\.2|old-installer-hash|install-previous|install-candidate|installed-hash|registration-mismatch|shortcut-target|unexpected-payload|installed-ui-or-license|changed-preferences|uninstall|cleanup|preflight)$/.test(done.installReason)) return done.installReason;
  if (done.remainingProcesses > 0) return '进程未清理';
  if (done.exportError) return '报告导出失败';
  return done.status;
}

export function requireFinal({ failures, verified }, source) {
  assert(isDigest(source), '需要 B 源码清单 SHA-256');
  const reasons = failures.filter(item => item.count >= 2).map(item => `--diagnose ${item.scope}（连续 ${item.count} 次失败或受阻，上次 ${item.stage}: ${item.reason}）`);
  for (const item of verified) if (item.source !== source) reasons.push(`--diagnose ${item.scope}（修复尚未在当前 B 源码验证）`);
  assert(!reasons.length, `LV-04 暂停全量：${reasons.join('；')}。须记录根因 --root-cause 和修复 --fix，且对应专项验证通过。`);
}

function summarize(events) {
  const failures = new Map(), verified = new Map();
  const status = () => ({ blocked: [...failures.values()].some(item => item.count >= 2), failures: [...failures.values()], verified: [...verified.values()] });
  let start = -Infinity;
  for (const { receipt, done, old, cause } of events) {
    assert(Date.parse(done.start) > start, 'LV-04 运行顺序重复或倒退，拒绝使用旧证据');
    start = Date.parse(done.start);
    const { id, source, scope, stage, mode } = receipt;
    const failed = receipt.status === 'passed' ? null : domain(receipt, done);
    if (mode === 'release') {
      if (!old) requireFinal(status(), source);
      // A later release can prove earlier steps even if a subsequent step failed.
      for (const [key, names] of Object.entries(steps)) {
        if (key === failed || (names.length ? !names.every(name => done.results.some(r => r.name === name && r.exit === 0)) : failed)) continue;
        failures.delete(key); verified.delete(key);
      }
    } else if (!failed) {
      const count = failures.get(scope)?.count ?? 0;
      if (cause && (count >= 2 || verified.has(scope))) verified.set(scope, { scope, id, source });
      if (count < 2 || cause) failures.delete(scope);
    }
    if (failed) {
      const count = (failures.get(failed)?.count ?? 0) + 1;
      failures.set(failed, { scope: failed, count, id, stage, status: receipt.status, reason: reason(done) });
      if (count >= 2) verified.delete(failed);
    }
  }
  return status();
}

// Rebuild every record from its host receipt. The independent set of scoped receipts detects
// truncation (including deletion of the entire journal); the first record pins the old history.
export function replayGate(runs, journal, pending) {
  const ids = new Map(runs.map(run => [run.receipt.id, run]));
  assert.equal(ids.size, runs.length, '重复运行 ID');
  const events = runs.filter(run => run.old).sort((a, b) => Date.parse(a.done.start) - Date.parse(b.done.start));
  let previous = hash(events.map(run => run.digest)), next;
  for (const run of events) ids.delete(run.receipt.id);
  assert.equal(ids.size, journal.size + (pending ? 1 : 0), 'LV-04 门禁记录或收据缺失、重复');
  for (let i = 0; i < journal.size + (pending ? 1 : 0); i++) {
    const name = String(i + 1).padStart(8, '0') + '.json', adding = i === journal.size;
    const text = journal.get(name);
    assert(adding || typeof text === 'string', 'LV-04 门禁记录不连续');
    const entry = adding ? pending : parse(text), id = adding ? pending.receipt.id : entry.id;
    const run = ids.get(id);
    assert(run && ids.delete(id), 'LV-04 收据缺失或重复签收');
    if (adding) {
      assert(isDeepStrictEqual(run.receipt, parse(JSON.stringify(pending.receipt))) && isDeepStrictEqual(run.done, pending.done), '签收内容与宿主运行记录不一致');
    }
    const cause = entry.cause === undefined ? undefined : validateCause(entry.cause);
    assert(!cause || run.receipt.mode === 'diagnostic', '仅专项可说明根因和修复');
    assert(run.receipt.causeHash === (cause && hash([cause.root, cause.fix])), '专项根因或修复与签收摘要不一致');
    const canonical = JSON.stringify({ id, receipt: run.digest, previous, cause });
    if (adding) next = { name, text: canonical };
    else assert(text === canonical, 'LV-04 记录、收据或顺序已变化');
    previous = sha256(canonical);
    events.push({ ...run, cause });
  }
  return { status: summarize(events), next };
}

export function checkGatePath(stat, direct, limit) {
  assert(direct && !stat.isSymbolicLink() && (limit === undefined ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= limit),
    'LV-04 拒绝链接、重定向、非普通或超限记录');
}
async function inspect(path, limit) {
  const info = await lstat(path);
  checkGatePath(info, samePath(path, await realpath(path)), limit);
}
async function read(path, limit) {
  await inspect(path, limit);
  return readFile(path);
}
const exists = path => lstat(path).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });

async function load(pending) {
  for (const dir of [PROJECT, join(PROJECT, 'artifacts'), base]) await inspect(dir);
  const runs = [], journal = new Map();
  for (const id of (await readdir(base)).filter(name => guid.test(name))) {
    const dir = join(base, id), file = join(dir, 'receipts.json');
    await inspect(dir);
    if (!await exists(file)) continue; // No host receipt: never inspect this guest's output.
    const bytes = await read(file, 65536), receipt = parse(bytes);
    if (receipt.scope === undefined && !(receipt.mode === 'release' && ['passed', 'failed', 'blocked'].includes(receipt.status))) continue;
    const output = join(dir, 'output');
    await inspect(output);
    const run = checkedRun(id, bytes, await read(join(output, 'done.json'), reportLimit('done.json')));
    if (!run.old && receipt.status === 'passed' && receipt.mode === 'diagnostic') {
      // The host already verified payloads at signing. Recheck their byte commitments before crediting them.
      for (const item of receipt.reports) {
        if (item.name === 'done.json') continue;
        const evidence = await read(join(output, item.name), reportLimit(item.name));
        assert(evidence.length === item.bytes && sha256(evidence) === item.sha256, '专项证据已变化：' + item.name);
      }
    }
    runs.push(run);
  }
  const initialized = await exists(store);
  if (initialized) {
    await inspect(store);
    for (const name of await readdir(store)) {
      assert(/^\d{8}\.json$/.test(name), 'LV-04 门禁目录存在陌生记录');
      journal.set(name, (await read(join(store, name), 8192)).toString('utf8'));
    }
    assert(journal.size, 'LV-04 门禁记录丢失');
  }
  const { status, next } = replayGate(runs, journal, pending);
  if (next) {
    if (!initialized) await mkdir(store, { mode: 0o700 });
    await inspect(store);
    await writeFile(join(store, next.name), next.text, { flag: 'wx', mode: 0o600, flush: true });
  }
  return status;
}

export async function gateStatus() { return load(); }
export async function assertFinalAllowed(source) { requireFinal(await gateStatus(), source); }
export async function recordOutcome(receipt, done, cause) { return load({ receipt, done, cause }); }
