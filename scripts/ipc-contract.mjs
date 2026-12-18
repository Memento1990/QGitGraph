// node scripts/ipc-contract.mjs [--static]. No generated files, app or Git fixtures.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(resolve(root, path), 'utf8');
const casesFile = join(root, 'src-tauri/tests/ipc/cases.ts');
const rustRoot = 'src-tauri/src';
const host = read('src/host/index.ts');
const native = read(`${rustRoot}/commands.rs`);
const registration = read(`${rustRoot}/lib.rs`);
const contract = read('src-tauri/tests/ipc/contract.rs');
const flags = process.argv.slice(2);
assert(flags.length === 0 || flags.length === 1 && flags[0] === '--static', 'expected [--static]');

function sameNames(expected, names, source) {
  assert.deepEqual([...names].sort(), [...expected].sort(), source);
}
function register(source) {
  const handlers = [...source.matchAll(/tauri::generate_handler!\s*\[([^\]]*)\]/g)];
  assert.equal(handlers.length, 1, 'expected one invoke handler');
  return handlers[0][1].split(',').map(x => x.trim()).filter(Boolean).map(x => {
    assert.match(x, /^commands::\w+$/);
    return x.slice('commands::'.length);
  });
}
function desktop(source) {
  const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const cls = file.statements.find(node => ts.isClassDeclaration(node) && node.name.text === 'DesktopHost');
  const methods = new Map();
  for (const method of cls.members) {
    function visit(node) {
      if (ts.isCallExpression(node) && node.expression.getText() === 'this.invoke') {
        const [name] = node.arguments;
        assert(ts.isStringLiteral(name), 'dynamic invoke names require review');
        assert(!methods.has(name.text), `duplicate invoke ${name.text}`);
        methods.set(name.text, { method: method.name.getText(), type: node.typeArguments[0].getText() });
      }
      ts.forEachChild(node, visit);
    }
    visit(method);
  }
  return methods;
}
const compact = s => s.replace(/\s+/g, '').replace(/,$/, '');
function rustSignatures(source, isProduct) {
  const pattern = isProduct
    ? /#\[tauri::command\]\s*pub\s+(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)\s*(?:->\s*([^{}]+))?\s*\{/g
    : /^\s*(\w+)\s*\(([^()]*)\)\s*->\s*([^{}]+?)\s*\{/gm;
  const signatures = new Map();
  for (const [, name, inputs, output = '()'] of source.matchAll(pattern)) {
    assert(!signatures.has(name), `duplicate ${name}`);
    const args = compact(inputs).replace(/(?:state:State<'_,AppState>|app:AppHandle),?/g, '');
    const type = compact(output).replace(/^Result<(.+)>$/, '$1').replace(/^(?:state|crate::performance)::/, '');
    signatures.set(name, { args, type });
  }
  return signatures;
}
function tsOutput(type) {
  if (type.startsWith('Vec<')) return tsOutput(type.slice(4, -1)) + '[]';
  if (type.startsWith('Option<')) return tsOutput(type.slice(7, -1)) + '|null';
  return ({ '()': 'void', bool: 'boolean', String: 'string', PerformanceData: 'NativePerformanceData' })[type] ?? type;
}
const table = rustSignatures(contract.split('contracts! {')[1].split('#[tokio::test]')[0], false);
assert.equal(table.size, 41, 'baseline IPC-01..41');
const names = [...table.keys()];
function audit(lib, commands, desktopSource) {
  const methods = desktop(desktopSource);
  const defined = rustSignatures(commands, true);
  sameNames(names, register(lib), 'generate_handler');
  sameNames(names, defined.keys(), 'native commands');
  sameNames(names, methods.keys(), 'DesktopHost invokes');
  for (const [name, signature] of defined) {
    assert.deepEqual(signature, table.get(name), `Rust signature ${name}`);
    assert.equal(compact(methods.get(name).type), tsOutput(signature.type), `TS result ${name}`);
  }
  return methods;
}
// An extra command outside commands.rs must fail even if not registered yet.
const attrs = /#\s*\[\s*tauri\s*::\s*command\b/g;
const sources = readdirSync(join(root, rustRoot), { recursive: true }).filter(path => path.endsWith('.rs'));
assert.equal(sources.reduce((n, path) => n + (read(join(rustRoot, path)).match(attrs)?.length ?? 0), 0), 41, '#[tauri::command] count');
const methods = audit(registration, native, host);
assert.throws(() => audit(registration.replace('commands::get_refs,', ''), native, host), /generate_handler/);
assert.throws(() => audit(registration.replace('commands::get_refs,', 'commands::extra, commands::get_refs,'), native, host), /generate_handler/);
assert.throws(() => audit(registration, native + '\n#[tauri::command] pub fn extra() {}', host), /native commands/);
assert.throws(() => audit(registration, native, host.replace("'get_refs'", "'renamed'")), /DesktopHost invokes/);
assert.throws(() => audit(registration, native.replace('depth: usize', 'depth: String'), host), /Rust signature discover_repositories/);
assert.throws(() => audit(registration, native, host.replace('invoke<HistoryPage>', 'invoke<GitRef[]>')), /TS result get_history/);

// Compile the exact TypeScript sources in memory. Only the core transport is
// replaced. The allowlist prevents accidentally loading a product entry point.
const modules = new Map();
const allowed = new Set([casesFile, ...['host/index', 'lib/status', 'lib/performance', 'shared/protocol'].map(path => join(root, `src/${path}.ts`))]);
let transport;
function load(file) {
  assert(allowed.has(file), `unreviewed import: ${file}`);
  if (modules.has(file)) return modules.get(file);
  const exports = {};
  modules.set(file, exports);
  const { outputText } = ts.transpileModule(read(file), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } });
  compileFunction(outputText, ['exports', 'require'], { filename: file })(exports, id => {
    if (id === 'node:assert/strict') return assert;
    if (id === '@tauri-apps/api/core') return { invoke: (name, args = {}) => transport(name, args) };
    const local = resolve(dirname(file), id);
    return load(allowed.has(local + '.ts') ? local + '.ts' : join(local, 'index.ts'));
  });
  return exports;
}
const { cases } = load(casesFile);
const calls = [];
for (const sample of cases) {
  let count = 0;
  transport = (name, args) => {
    assert.equal(name, sample.name);
    calls.push(JSON.parse(JSON.stringify({ name, args, case: sample.case })));
    count++;
    // diagnostics adds hostMode; no synthetic result is evidence of a response.
    return {};
  };
  await sample.invoke();
  assert.equal(count, 1, sample.name);
}
sameNames(names, new Set(cases.filter(c => !c.error).map(c => c.name)), 'representative successes');

// The outer names come from Rust parameters; nested DTO keys are checked even
// when serde would silently ignore a misspelled optional property.
const camel = s => s.replace(/_(.)/g, (_, c) => c.toUpperCase());
const model = read(`${rustRoot}/model.rs`);
function fields(type) {
  const body = model.match(new RegExp(`pub struct ${type} \{([^}]*)\}`))?.[1];
  if (!body) return null;
  return [...body.matchAll(/pub (\w+): ([^,\n]+)/g)].map(([, key, value]) => [camel(key), value]);
}
function shape(value, entries, path) {
  assert(value && typeof value === 'object' && !Array.isArray(value), path);
  const keys = new Map(entries);
  for (const key of Object.keys(value)) assert(keys.has(key), `unknown ${path}.${key}`);
  for (const [key, type] of keys) {
    const item = value[key], optional = type.startsWith('Option<');
    if (optional && item == null) continue;
    const inner = optional ? type.slice(7, -1) : type;
    const name = `${path}.${key}`;
    assert(item != null, `missing ${name}`);
    if (inner === 'String') assert.equal(typeof item, 'string', name);
    if (inner === 'bool') assert.equal(typeof item, 'boolean', name);
    if (['usize', 'u32'].includes(inner)) assert(Number.isSafeInteger(item) && item >= 0, name);
    if (inner.startsWith('Vec<')) assert(Array.isArray(item), name);
    const nested = fields(inner);
    if (nested) shape(item, nested, name);
  }
}
function checkCall(call) {
  const args = table.get(call.name).args;
  const entries = args ? args.split(',').map(pair => pair.split(':')) : [];
  shape(call.args, entries.map(([key, type]) => [camel(key), type]), call.name);
}
for (const [i, call] of calls.entries()) {
  if (cases[i].error !== 'INVALID_ARGS') checkCall(call);
}
const sample = calls.find(call => call.name === 'get_history');
assert.throws(() => checkCall({ ...sample, args: { query: { ...sample.args.query, limit: '2' } } }), /limit/);
assert.throws(() => checkCall({ ...sample, args: { query: { ...sample.args.query, renamed: false } } }), /renamed/);

// Contextually type each original Rust JSON literal against DesktopHost, not a
// hand-written TS response schema. Fresh literals check extra fields recursively.
const virtual = join(dirname(casesFile), 'responses.ts');
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, types: ['node'] };
function checkTypes(lines) {
  const source = ["import type { DesktopHost } from '../../../src/host';",
    "import type { AppError } from '../../../src/shared/protocol';", ...lines].join('\n');
  const compiler = ts.createCompilerHost(options);
  const getSource = compiler.getSourceFile.bind(compiler);
  compiler.getSourceFile = (file, ...args) => resolve(file) === virtual
    ? ts.createSourceFile(file, source, options.target, true) : getSource(file, ...args);
  const program = ts.createProgram([casesFile, virtual], options, compiler);
  const errors = ts.getPreEmitDiagnostics(program);
  if (errors.length) throw new Error(ts.formatDiagnostics(errors, compiler));
}
function typed(name, value, failed = false) {
  const { method, type } = methods.get(name);
  const target = failed ? 'AppError' : type === 'void' ? 'null' : `Awaited<ReturnType<DesktopHost['${method}']>>`;
  return `(${JSON.stringify(value)}) satisfies ${target}; // ${name}`;
}
checkTypes([
  '// @ts-expect-error Wrong nested scalar type must fail',
  typed('get_history', { commits: [], hasMore: 'false' }),
  '// @ts-expect-error A malformed error cannot be delivered as AppError',
  typed('get_snapshot', { code: 0, message: 'bad' }, true),
]);
console.log(`IPC static: ${names.length} registrations, ${calls.length} DesktopHost calls, drift controls passed`);

if (!flags.length) {
  // Only this exact ignored pure test. No discovery of arbitrary tests or binaries.
  const run = spawnSync('cargo', ['test', '--manifest-path', 'src-tauri/Cargo.toml', '--locked', '--offline',
    '--lib', '--', '--ignored', '--exact', 'ipc_contract::desktop_wire', '--nocapture'],
  { cwd: root, windowsHide: true, shell: false, input: JSON.stringify(calls), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr + run.stdout);
  const rows = [...run.stdout.matchAll(/IPC_JSON:([^\r\n]+)/g)];
  assert.equal(rows.length, 1, 'Rust wire test did not produce exactly one response batch');
  const replies = JSON.parse(rows[0][1]);
  assert.equal(replies.length, calls.length);
  const lines = [];
  for (const [i, { name, result }] of replies.entries()) {
    const test = cases[i], call = calls[i];
    const label = `${call.name}/${call.case}`;
    assert.equal(name, call.name, label);
    const key = test.error ? 'Err' : 'Ok';
    assert.deepEqual(Object.keys(result), [key], `${label}: ${JSON.stringify(result)}`);
    const value = result[key];
    lines.push(typed(name, value, Boolean(test.error)));
    let consumed = 0;
    transport = (command, args) => {
      assert.equal(command, name); assert.deepEqual(JSON.parse(JSON.stringify(args)), call.args);
      consumed++;
      if (key === 'Err') return Promise.reject(value);
      return value;
    };
    if (test.error) {
      assert.equal(value.code, test.error, label);
      assert(value.message.length > 0, label);
      assert.equal(value.detail, test.error === 'GIT' ? 'status unavailable' : null, label);
      await assert.rejects(test.invoke(), error => error === value, label);
    } else {
      const actual = await test.invoke();
      test.check?.(actual);
    }
    assert.equal(consumed, 1, label);
  }
  checkTypes(lines);
  console.log(`IPC wire: ${replies.length} Rust serde replies consumed and typed, CT-01..05 passed`);
}
