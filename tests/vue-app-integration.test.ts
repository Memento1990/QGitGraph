import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compileScript, compileTemplate, parse, registerTS } from '@vue/compiler-sfc';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { createRenderer, nextTick, ssrContextKey, type Component, type ComponentInternalInstance, type VNode } from 'vue';
import AppSfc from '../src/App.vue';
import RepositoryOpenDialog from '../src/components/RepositoryOpenDialog.vue';
import RepositorySidebar from '../src/components/RepositorySidebar.vue';
import RepositoryMenu from '../src/components/RepositoryMenu.vue';
import HistoryPanel from '../src/components/HistoryPanel.vue';
import HistoryQueryDialog from '../src/components/HistoryQueryDialog.vue';
import LocalChangesPanel from '../src/components/LocalChangesPanel.vue';
import ActionDialog from '../src/components/ActionDialog.vue';
import SettingsDialog from '../src/components/SettingsDialog.vue';
import CommitInspector from '../src/components/CommitInspector.vue';
import MetadataDialog from '../src/components/MetadataDialog.vue';
import DiffPanel from '../src/components/DiffPanel.vue';
import SizeHandle from '../src/components/SizeHandle.vue';
import { defaultState, type ChangedFile, type Commit, type CommitDetail, type DiffResult, type ExternalSession, type Host, type PersistedState, type Repository, type RepositorySnapshot } from '../src/shared/protocol';
import { initI18n } from '../src/lib/i18n';
import type { LocalChangesController } from '../src/controllers/local-changes';
import type { ActionsController } from '../src/controllers/actions';
import type { HistoryController } from '../src/controllers/history';

// frontend-architecture.test.ts checks the entire source tree, including unreferenced files.

// Automated, fixtures-only integration: real App/SFC setup, lifecycle, templates and controllers.
// No DesktopHost, native/Git process, browser DOM business adapter, or private root state edits.
// Only Reka's browser/portal primitives are replaced. They never fabricate business state/results.
vi.mock('reka-ui', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { defineComponent, h, inject, provide } = await import('vue');
  const primitive = (tag: string) => defineComponent({ inheritAttrs: false, setup: (_, { attrs, slots }) => () => h(tag, attrs, slots.default?.()) });
  const portal = defineComponent({ inheritAttrs: false, props: ['forceMount'], setup: (_, { slots }) => () => slots.default?.() });
  const menuOpen = Symbol('fixture-reka-menu-open');
  return {
    ...actual,
    DialogRoot: defineComponent({ inheritAttrs: false, props: { open: Boolean }, emits: ['update:open'], setup: (props, { slots }) => () => props.open ? slots.default?.() : null }),
    DialogPortal: portal, DialogContent: primitive('section'), DialogOverlay: primitive('aside'),
    DialogTitle: primitive('h2'), DialogDescription: primitive('p'), DialogClose: primitive('button'),
    DropdownMenuRoot: defineComponent({ inheritAttrs: false, props: { open: Boolean }, emits: ['update:open'], setup: (props, { slots }) => { provide(menuOpen, () => props.open); return () => slots.default?.(); } }),
    DropdownMenuPortal: portal,
    DropdownMenuContent: defineComponent({ inheritAttrs: false, setup: (_, { attrs, slots }) => { const open = inject<() => boolean>(menuOpen)!; return () => open() ? h('div', attrs, slots.default?.()) : null; } }),
    DropdownMenuSub: portal, DropdownMenuSubContent: primitive('div'), DropdownMenuSubTrigger: primitive('button'),
    DropdownMenuTrigger: primitive('span'), DropdownMenuItem: primitive('button'), DropdownMenuLabel: primitive('div'),
    DropdownMenuSeparator: primitive('hr'), DropdownMenuGroup: primitive('div'),
    TreeRoot: defineComponent({
      props: ['items', 'expanded', 'getKey', 'getChildren'],
      setup: (props, { attrs, slots }) => () => {
        const flattenItems: unknown[] = [];
        const flatten = (items: unknown[], level = 1) => { for (const value of items) {
          const key = props.getKey(value), expanded = props.expanded.includes(key);
          flattenItems.push({ _id: key, value, level, bind: { value, level, expanded } });
          if (expanded) flatten(props.getChildren(value) ?? [], level + 1);
        } };
        flatten(props.items); return h('ul', attrs, slots.default?.({ flattenItems }));
      },
    }),
    TreeItem: defineComponent({ props: ['value', 'level', 'expanded'], setup: (props, { attrs, slots }) => () => h('li', { ...attrs, role: 'treeitem' }, slots.default?.({ isExpanded: props.expanded })) }),
  };
});

// Like vue-settings.test.ts: retain Vite's real SFC script setup and compile client templates
// for the custom renderer (Vitest's node SFC transform otherwise supplies SSR templates).
registerTS(() => ts);
const componentModules = import.meta.glob('../src/components/**/*.vue', { eager: true, import: 'default' });
function clientTemplate(component: Component, relative: string): Component {
  const filename = fileURLToPath(new URL(relative, import.meta.url));
  const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename });
  if (!descriptor.template) return component;
  const script = compileScript(descriptor, { id: filename, fs: { fileExists: existsSync, readFile: path => readFileSync(path, 'utf8') } });
  const result = compileTemplate({ source: descriptor.template.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings, mode: 'function' } });
  if (result.errors.length) throw new Error(`${relative}: ${String(result.errors[0])}`);
  const target = component as { render?: unknown; ssrRender?: unknown };
  target.render = new Function('Vue', ts.transpileModule(result.code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText)(Vue);
  delete target.ssrRender; return component;
}
for (const [path, component] of Object.entries(componentModules)) clientTemplate(component as Component, path);
const App = clientTemplate(AppSfc, '../src/App.vue');

// Host-node APIs serve Vue directives, refs and measured UI lifecycle only. Business inputs travel
// through actual component-emitted callbacks or rendered native control handlers, never state edits.
class RenderNode {
  props: Record<string, any> = {};
  children: RenderNode[] = [];
  parent: RenderNode | null = null;
  style: Record<string, any> = {};
  listeners = new Map<string, ((event: any) => void)[]>();
  scrollTop = 0; scrollLeft = 0; clientHeight = 500; clientWidth = 1100;
  value: any = ''; checked = false; selected = false; composing = false;
  selectionStart = 0; selectionEnd = 0; selectionDirection = 'none';
  constructor(readonly type: string, public text = '') {}
  get parentElement() { return this.parent; }
  get tagName() { return this.type.toUpperCase(); }
  get options() { return descendants(this).filter(item => item.type === 'option'); }
  get dataset() { return Object.fromEntries(Object.entries(this.props).filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, char: string) => char.toUpperCase()), value])); }
  get textContent(): string { return this.text + this.children.filter(child => child.type !== '#comment').map(child => child.textContent).join(''); }
  getBoundingClientRect() { return { top: 0, bottom: this.clientHeight, left: 0, right: this.clientWidth, width: this.clientWidth, height: this.clientHeight }; }
  addEventListener(name: string, handler: (event: any) => void) { this.listeners.set(name, [...this.listeners.get(name) ?? [], handler]); }
  removeEventListener(name: string, handler: (event: any) => void) { this.listeners.set(name, this.listeners.get(name)?.filter(item => item !== handler) ?? []); }
  setAttribute(name: string, value: unknown) { this.props[name] = value; }
  removeAttribute(name: string) { delete this.props[name]; }
  contains(child: RenderNode) { return descendants(this).includes(child); }
  appendChild(child: RenderNode) { insert(child, this); return child; }
  matches(selector: string): boolean { return selector.split(',').some(part => {
    const value = part.trim();
    if (value.startsWith('.')) return String(this.props.class ?? '').split(/\s+/).includes(value.slice(1));
    if (value.startsWith('#')) return this.props.id === value.slice(1);
    const attribute = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(value);
    if (attribute) return attribute[1] in this.props && (attribute[2] === undefined || this.props[attribute[1]] === attribute[2]);
    return this.type === value;
  }); }
  closest(selector: string): RenderNode | null { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
  querySelectorAll(selector: string) { return descendants(this).filter(item => item !== this && item.matches(selector)); }
  querySelector<T = RenderNode>(selector: string): T | null { return (this.querySelectorAll(selector)[0] ?? null) as T | null; }
  getRootNode() { return globalThis.document; }
  setSelectionRange(start: number, end: number, direction: string) { this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction; }
  focus() {} select() {} click() { fire(this, 'click'); }
}
function descendants(root: RenderNode): RenderNode[] { return [root, ...root.children.flatMap(descendants)]; }
function insert(target: RenderNode, parent: RenderNode, anchor: RenderNode | null = null) {
  if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1);
  target.parent = parent;
  const index = anchor ? parent.children.indexOf(anchor) : -1;
  if (index < 0) parent.children.push(target); else parent.children.splice(index, 0, target);
}
const renderer = createRenderer<RenderNode, RenderNode>({
  createElement: type => new RenderNode(type), createText: text => new RenderNode('#text', text), createComment: text => new RenderNode('#comment', text),
  setText: (node, text) => { node.text = text; }, setElementText: (node, text) => { node.children = []; node.text = text; },
  patchProp: (node, key, _, value) => { node.props[key] = value; if (key === 'style') node.style = { ...node.style, ...value }; if (key === 'value') node.value = value; },
  parentNode: node => node.parent, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  insert, remove: node => { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); node.parent = null; },
});
function find(root: RenderNode, selector: string): RenderNode {
  const found = descendants(root).find(item => item.matches(selector));
  if (!found) throw new Error(`Missing rendered ${selector}`); return found;
}
function withProp(root: RenderNode, key: string, value: unknown): RenderNode { const found = descendants(root).find(item => item.props[key] === value); if (!found) throw new Error(`Missing ${key}=${String(value)}`); return found; }
function fire(target: RenderNode, kind: string, patch: Record<string, unknown> = {}) {
  const event = { target, currentTarget: target, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...patch };
  const name = `on${kind[0].toUpperCase()}${kind.slice(1)}`, handlers = target.props[name];
  for (const handler of Array.isArray(handlers) ? handlers : handlers ? [handlers] : []) handler(event);
  for (const handler of target.listeners.get(kind) ?? []) handler(event);
}
async function click(target: RenderNode) { expect(target.props.disabled, 'cannot activate a disabled control').not.toBe(true); fire(target, 'click'); await settle(); }
async function input(target: RenderNode, value: string) { target.value = value; fire(target, 'input'); await settle(); }
async function editSetting(root: RenderNode, key: string, value: string) { const target = withProp(root, 'data-setting', key); target.value = value; fire(target, target.type === 'select' ? 'change' : 'input'); await settle(); }
async function settle() { for (let index = 0; index < 24; index++) { await Promise.resolve(); await nextTick(); } }
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

const ROOT = 'D:/VueRootFixtures', A = `${ROOT}/alpha`, B = `${ROOT}/beta`;
const oid = (char: string) => char.repeat(40);
function repository(path = A): Repository { return { id: path === A ? 'fixture-alpha' : 'fixture-beta', path, name: path === A ? 'Alpha fixture' : 'Beta fixture', gitDir: `${path}/.git`, commonDir: `${path}/.git`, head: oid(path === A ? 'a' : 'b'), branch: path === A ? 'alpha-main' : 'beta-main', trusted: true, bare: false }; }
function changed(path: string, patch: Partial<ChangedFile> = {}): ChangedFile { return { path, oldPath: null, status: ' M', additions: 1, deletions: 1, staged: false, unstaged: true, ...patch }; }
const files = () => [changed('src/partial.ts', { status: 'MM', staged: true }), changed('new.txt', { status: '??' })];
function snapshot(repo = repository(), list = files()): RepositorySnapshot { return {
  repository: repo, fingerprint: `fixture-snapshot:${repo.id}`, working: { files: list, head: repo.head, branch: repo.branch, ahead: 0, behind: 0, conflicts: 0, operation: null, upstream: 'origin/main', trackingKnown: true },
  refs: [{ name: repo.branch!, fullName: `refs/heads/${repo.branch}`, oid: repo.head!, current: true, kind: 'branch', upstream: 'origin/main', subject: '' }],
  stashes: [], remotes: [{ name: 'origin', fetchUrl: 'https://example.test/fixture.git', pushUrl: 'https://example.test/fixture.git' }],
}; }
function commit(id = oid('a'), subject = 'Literal alpha history'): Commit { return { oid: id, parents: [], author: 'Fixture author', email: 'fixture@example.test', authoredAt: 1, committedAt: 2, subject, refs: [] }; }
function detail(id = oid('a'), subject = 'Literal alpha detail'): CommitDetail { return { commit: commit(id, subject), body: 'Literal fixture detail body', committer: 'Fixture', committerEmail: 'fixture@example.test', signature: { status: '', signer: '', key: '' }, base: null, files: [changed('src/partial.ts')] }; }
const patch: DiffResult = { patch: 'diff --git a/src/partial.ts b/src/partial.ts\n--- a/src/partial.ts\n+++ b/src/partial.ts\n@@ -1 +1 @@\n-fixture before\n+fixture after\n', binary: false, truncated: false, oldContent: null, newContent: null };
function controlledFakeHost(saved = defaultState()) {
  const observations = new Map([[repository(A).id, snapshot(repository(A))], [repository(B).id, snapshot(repository(B), [changed('beta-only.txt')])]]);
  const persisted: PersistedState[] = [];
  let changeListener: ((id: string) => void) | undefined;
  const unlistenRepository = vi.fn(), unlistenExternal = vi.fn();
  const methods = {
    loadState: vi.fn<Host['loadState']>().mockImplementation(async () => structuredClone(saved)),
    diagnostics: vi.fn<Host['diagnostics']>().mockResolvedValue({ appVersion: '0.3.0', gitVersion: 'fixture-only', gitPath: null, platform: 'fixture', hostMode: 'desktop' }),
    saveState: vi.fn<Host['saveState']>().mockImplementation(async state => { persisted.push(structuredClone(state)); }),
    openRepository: vi.fn<Host['openRepository']>().mockImplementation(async path => repository(path)),
    deactivateRepository: vi.fn<NonNullable<Host['deactivateRepository']>>().mockResolvedValue(undefined),
    pickRepository: vi.fn<Host['pickRepository']>().mockResolvedValue(null),
    snapshot: vi.fn<Host['snapshot']>().mockImplementation(async id => structuredClone(observations.get(id)!)),
    history: vi.fn<Host['history']>().mockImplementation(async query => ({ commits: query.repoId === repository(A).id ? [commit(), commit(oid('c'), 'Second loaded fixture')] : [commit(oid('b'), 'Literal beta history')], hasMore: false })),
    commitDetail: vi.fn<Host['commitDetail']>().mockImplementation(async (_, id) => detail(id)),
    compare: vi.fn<Host['compare']>().mockResolvedValue([changed('src/partial.ts')]),
    diff: vi.fn<Host['diff']>().mockResolvedValue(patch),
    submodules: vi.fn<Host['submodules']>().mockResolvedValue([]),
    discoverRepositories: vi.fn<Host['discoverRepositories']>().mockResolvedValue({ root: ROOT, repositories: [A, B].map(path => ({ path, components: [path.split('/').at(-1)!], marker: 'git-directory' })), complete: true, limit: null, warnings: [], directories: 2, entries: 2 }),
    probeRepository: vi.fn<NonNullable<Host['probeRepository']>>().mockImplementation(async item => ({ path: item.path, branch: null, head: null, trusted: false, bare: false, changes: null, staged: null, unstaged: null, untracked: null, ahead: null, behind: null, upstream: null })),
    action: vi.fn<Host['action']>().mockResolvedValue({ output: 'Literal fixture action result', operation: null }),
    repoConfig: vi.fn<Host['repoConfig']>().mockResolvedValue({ userName: 'Fixture', userEmail: 'fixture@example.test', globalUserName: '', globalUserEmail: '', signingKey: '', signCommits: false }),
    cancel: vi.fn<Host['cancel']>().mockResolvedValue(undefined),
    externalDiff: vi.fn<Host['externalDiff']>().mockResolvedValue(undefined),
    openEditor: vi.fn<Host['openEditor']>().mockResolvedValue(undefined), openTerminal: vi.fn<Host['openTerminal']>().mockResolvedValue(undefined),
    trustRepository: vi.fn<Host['trustRepository']>(),
    onRepositoryChanged: vi.fn<Host['onRepositoryChanged']>().mockImplementation(async callback => { changeListener = callback; return unlistenRepository; }),
    onExternalSession: vi.fn<Host['onExternalSession']>().mockImplementation(async (_callback: (session: ExternalSession) => void) => unlistenExternal),
  };
  // Unsupported capabilities remain absent, not permissive success-returning mocks.
  return { host: methods as unknown as Host, methods, observations, persisted, unlistenRepository, unlistenExternal, emitChange: (id: string) => changeListener?.(id) };
}
function componentNodes(instance: ComponentInternalInstance | null): VNode[] {
  if (!instance) return [];
  const visit = (vnode: VNode): VNode[] => [vnode, ...(vnode.component ? visit(vnode.component.subTree) : Array.isArray(vnode.children) ? vnode.children.filter((child): child is VNode => Boolean(child && typeof child === 'object' && '__v_isVNode' in child)).flatMap(visit) : [])];
  return visit(instance.subTree);
}
const mounted: { unmount(): void }[] = [];
function mount(fake = controlledFakeHost()) {
  const root = new RenderNode('root'), app = renderer.createApp(App, { host: fake.host });
  const warnings: string[] = [];
  app.config.warnHandler = message => warnings.push(message); app.provide(ssrContextKey, {}); app.mount(root);
  const handle = { unmount: () => { app.unmount(); expect.soft(warnings).toEqual([]); } }; mounted.push(handle);
  const component = (target: Component, choose: (node: VNode) => boolean = () => true): VNode => {
    const found = componentNodes(app._instance).find(vnode => vnode.type === target && choose(vnode));
    if (!found) throw new Error(`Missing mounted component ${(target as { __name?: string }).__name}`); return found;
  };
  const emit = (target: Component, event: string, ...args: unknown[]) => {
    const handler = component(target).props?.[event]; if (typeof handler !== 'function') throw new Error(`Missing emitted callback ${event}`); return handler(...args);
  };
  return { ...fake, root, app, warnings, component, emit, unmount: handle.unmount };
}
type Fixture = ReturnType<typeof mount>;
async function open(fixture: Fixture, path = A) { await fixture.emit(RepositoryOpenDialog, 'onRequest', { mode: 'repository', path, depth: 0 }); await settle(); }
function local(fixture: Fixture): LocalChangesController { return fixture.component(LocalChangesPanel).props!.controller; }
function actions(fixture: Fixture): ActionsController { return fixture.component(ActionDialog).props!.controller; }
function shell(fixture: Fixture) { return find(fixture.root, '.app-shell'); }
function localColumn(fixture: Fixture) { return find(fixture.root, '.local-column'); }
function sidebarWidth(fixture: Fixture): string { return find(fixture.root, '.sidebar-panel').style.width; }
function sidebarState(width = 384, collapsed = false): PersistedState {
  const saved = defaultState(); saved.directoryScope = { root: ROOT, depth: 0, width, collapsed, collapsedPaths: [] }; return saved;
}
function row(fixture: Fixture, group: string, path: string): RenderNode { const found = descendants(fixture.root).find(item => item.type === 'li' && item.props['data-group'] === group && item.props['data-path'] === path); if (!found) throw new Error(`Missing local row ${group}/${path}`); return found; }

function eventTarget() {
  const target = new EventTarget();
  return Object.assign(target, { addEventListener: vi.fn(target.addEventListener.bind(target)), removeEventListener: vi.fn(target.removeEventListener.bind(target)) });
}
function documentPointer(type: 'pointermove' | 'pointerup' | 'pointercancel', pointerId: number, clientX: number) {
  documentEvents.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX }));
}
let windowEvents: ReturnType<typeof eventTarget> & { innerWidth: number };
let documentEvents: ReturnType<typeof eventTarget> & { documentElement: { dataset: Record<string, string>; classList: { toggle: ReturnType<typeof vi.fn> } } };
let media: { matches: boolean; addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> };
beforeEach(() => {
  initI18n('en', []); vi.useFakeTimers();
  documentEvents = Object.assign(eventTarget(), { documentElement: { dataset: {}, classList: { toggle: vi.fn() } } });
  media = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  windowEvents = Object.assign(eventTarget(), { innerWidth: 1280 });
  vi.stubGlobal('window', windowEvents);
  vi.stubGlobal('document', documentEvents); vi.stubGlobal('matchMedia', vi.fn(() => media));
  vi.stubGlobal('navigator', { languages: ['en-US'], language: 'en-US' }); vi.stubGlobal('Element', RenderNode); vi.stubGlobal('Document', class {}); vi.stubGlobal('ShadowRoot', class {});
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Root fixture must not perform network requests'); }));
});
afterEach(async () => { for (const app of mounted.splice(0)) app.unmount(); await settle(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); initI18n('en', []); });

describe('real Vue App root integration (controlled Host fixtures, not native execution)', () => {
  it('keeps tab keyboard focus, selection and the live history viewport together', async () => {
    const f = mount(); await settle(); await open(f);
    const list = find(f.root, '[role="tablist"]'), [graph, local] = list.querySelectorAll('[role="tab"]');
    const viewport = find(f.root, '.hp-list'), focus = vi.spyOn(local, 'focus');
    expect(graph.props['aria-selected']).toBe(true); expect(local.props.tabindex).toBe(-1);
    fire(list, 'keydown', { target: graph, key: 'ArrowRight', isComposing: true }); expect(focus).not.toHaveBeenCalled();
    fire(list, 'keydown', { target: graph, key: 'ArrowRight' }); await settle();
    expect(focus).toHaveBeenCalledOnce(); expect(local.props['aria-selected']).toBe(true); expect(local.props.tabindex).toBe(0);
    fire(list, 'keydown', { target: local, key: 'Home' }); await settle();
    expect(graph.props['aria-selected']).toBe(true); expect(find(f.root, '.hp-list')).toBe(viewport);
    expect(f.methods.history).toHaveBeenCalledOnce();
  });
  it('retains the search field, IME draft, keyed ref, viewport and raw paths during a locale change', async () => {
    const f = mount(); await settle(); await open(f);
    const search = find(f.root, '#history-search'), row = find(f.root, '.hp-row'), list = find(f.root, '.hp-list');
    const label = find(f.root, '.hp-ref'), calls = f.methods.history.mock.calls.length;
    list.scrollTop = 12; list.scrollLeft = 7; search.selectionStart = 1;
    fire(search, 'compositionstart'); await input(search, '中文'); await vi.advanceTimersByTimeAsync(210);
    expect(f.component(HistoryPanel).props!.query.search).toBe('');
    fire(search, 'compositionend'); await vi.advanceTimersByTimeAsync(210); await settle();
    expect(f.component(HistoryPanel).props!.query.search).toBe('中文');
    await input(search, ''); await vi.advanceTimersByTimeAsync(210); await settle();
    const restored = find(f.root, '.hp-row'), refLabel = find(f.root, '.hp-ref');
    expect(row.props.id).toBe(restored.props.id); expect(label.props.title).toBe(refLabel.props.title);
    const before = search.props.placeholder;
    initI18n('zh-CN', []); await settle();
    expect(find(f.root, '#history-search')).toBe(search); expect(search.props.placeholder).not.toBe(before);
    expect(find(f.root, '.hp-row')).toBe(restored); expect(find(f.root, '.hp-ref')).toBe(refLabel);
    expect(find(f.root, '.hp-list')).toBe(list); expect(shell(f).props['data-repo-path']).toBe(A);
    expect(f.methods.history).toHaveBeenCalledTimes(calls); expect(f.methods.action).not.toHaveBeenCalled();
  });
  it('keeps one localized footer, never reports unknown upstream counts as zero and does not replace a pending read on locale change', async () => {
    const f = mount(); await settle(); const pending = deferred<RepositorySnapshot>();
    f.methods.snapshot.mockReturnValueOnce(pending.promise); const opening = open(f); await settle();
    const footer = find(f.root, '.statusbar'), live = find(f.root, '.notice-strip');
    expect(footer.textContent).toContain('Working state unknown'); expect(live.props.role).toBe('status');
    initI18n('zh-CN', []); await settle(); expect(find(f.root, '.notice-strip')).toBe(live);
    expect(find(f.root, '.statusbar')).toBe(footer); expect(f.root.querySelectorAll('footer').filter(item => item === footer)).toHaveLength(1);
    expect(f.methods.snapshot).toHaveBeenCalledOnce(); expect(f.methods.history).toHaveBeenCalledOnce();
    const data = snapshot(); data.working.trackingKnown = false; pending.resolve(data); await opening;
    expect(footer.textContent).not.toContain('↑0 ↓0'); expect(f.methods.action).not.toHaveBeenCalled();
  });
  it('keeps a pending local selection and raw file identity through a locale change without another read', async () => {
    const f = mount(); await settle(); await open(f); await f.emit(HistoryPanel, 'onOpenWorking'); await settle();
    const file = find(row(f, 'unstaged', 'src/partial.ts'), '.ch-file-main');
    const pending = deferred<DiffResult>(); f.methods.diff.mockReturnValueOnce(pending.promise); await click(file);
    const title = file.props['aria-label']; initI18n('zh-CN', []); await settle();
    expect(find(row(f, 'unstaged', 'src/partial.ts'), '.ch-file-main')).toBe(file);
    expect(file.props['aria-label']).not.toBe(title); expect(file.props['aria-label']).toContain('src/partial.ts');
    expect(local(f).state.selected?.path).toBe('src/partial.ts'); expect(f.methods.diff).toHaveBeenCalledOnce();
    pending.resolve(patch); await settle(); expect(f.methods.action).not.toHaveBeenCalled();
  });
  it('preserves text, numeric v-model and native select changes through the actual open form', async () => {
    const f = mount(); await settle(); f.emit(RepositoryOpenDialog, 'onUpdate:open', true); await settle();
    const form = find(f.root, '.open-form'), inputs = form.querySelectorAll('input');
    const select = find(form, 'select'); expect(select.props['data-slot']).toBe('native-select');
    select.value = 'repository'; fire(select, 'change'); await settle(); expect(form.querySelectorAll('input')).toHaveLength(1);
    select.value = 'directory'; fire(select, 'change'); await settle();
    const depth = find(form, '[type="number"]'); await input(depth, '3'); await input(inputs[0], ROOT);
    expect(find(form, '[type="submit"]').props.disabled).toBe(false);
    fire(form, 'submit'); await settle();
    expect(f.methods.discoverRepositories).toHaveBeenCalledExactlyOnceWith(ROOT, 3, expect.any(String));
    expect(f.methods.openRepository).not.toHaveBeenCalled(); expect(f.methods.trustRepository).not.toHaveBeenCalled();
  });
  it('runs root setup/mounted/unmount, initializes exactly once and never invents a repository or starts network requests or writes', async () => {
    const f = mount(); await settle();
    expect(f.methods.loadState).toHaveBeenCalledOnce(); expect(f.methods.diagnostics).toHaveBeenCalledOnce();
    expect(f.methods.onRepositoryChanged).toHaveBeenCalledOnce(); expect(f.methods.onExternalSession).toHaveBeenCalledOnce();
    expect(f.methods.openRepository).not.toHaveBeenCalled(); expect(f.methods.snapshot).not.toHaveBeenCalled();
    expect(shell(f).props['data-repo-id']).toBe(''); expect(shell(f).props['data-task-state']).toBe('idle');
    expect(f.root.textContent).toContain('Open repository / directory'); expect(documentEvents.documentElement.dataset.theme).toBe('dark');
    expect(fetch).not.toHaveBeenCalled();
    for (const method of [f.methods.saveState, f.methods.action, f.methods.externalDiff, f.methods.openEditor, f.methods.openTerminal, f.methods.trustRepository]) expect(method).not.toHaveBeenCalled();
    expect(f.warnings.filter(message => /recursive|undefined|invalid prop/i.test(message))).toEqual([]);
    f.unmount(); await settle();
    expect(documentEvents.removeEventListener).toHaveBeenCalledWith('keydown', expect.any(Function));
    expect(media.removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    expect(f.unlistenRepository).toHaveBeenCalledOnce(); expect(f.unlistenExternal).toHaveBeenCalledOnce();
    expect(f.methods.deactivateRepository).toHaveBeenCalledOnce(); mounted.splice(mounted.length - 1, 1);
  });

  it('renders the sidebar as a fixed-pixel aside beside the main remainder and a real SizeHandle (state contract, not geometry)', async () => {
    const f = mount(); await settle();
    expect(find(f.root, '.shell-split').type).toBe('div');
    expect(find(f.root, '.sidebar-panel').type).toBe('aside');
    expect(sidebarWidth(f)).toBe('340px');
    expect(find(f.root, '.main-workspace').type).toBe('section');
    const separator = find(f.root, '.sidebar-separator');
    expect(separator.props).toMatchObject({ role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-valuemin': 300, 'aria-valuemax': 640, 'aria-valuenow': 340 });
    expect(f.component(SizeHandle, node => node.props!.class === 'sidebar-separator').component!.props).toMatchObject({ modelValue: 340, min: 300, max: 640, owner: '' });
    for (const selector of ['.shell-split', '.sidebar-panel', '.main-workspace']) {
      expect(find(f.root, selector).props).not.toHaveProperty('onResize');
      expect(find(f.root, selector).props).not.toHaveProperty('default-size');
      expect(find(f.root, selector).props).not.toHaveProperty('size-unit');
    }
  });

  it('keeps sidebar384 unchanged across 1280→1455→1280 without a window layout listener or resize persistence callback', async () => {
    const f = mount(controlledFakeHost(sidebarState())); await settle(); await vi.advanceTimersByTimeAsync(241); await settle();
    const aside = find(f.root, '.sidebar-panel'), separator = find(f.root, '.sidebar-separator');
    const savedBefore = f.methods.saveState.mock.calls.length;
    expect(sidebarWidth(f)).toBe('384px');
    expect(windowEvents.addEventListener.mock.calls.filter(([name]) => name === 'resize')).toEqual([]);
    for (const width of [1455, 1280]) {
      windowEvents.innerWidth = width; windowEvents.dispatchEvent(new Event('resize')); await settle();
      expect(find(f.root, '.sidebar-panel')).toBe(aside); expect(find(f.root, '.sidebar-separator')).toBe(separator);
      expect(sidebarWidth(f)).toBe('384px'); expect(separator.props['aria-valuenow']).toBe(384);
    }
    await vi.advanceTimersByTimeAsync(241); await settle();
    expect(f.methods.saveState).toHaveBeenCalledTimes(savedBefore);
    expect(f.persisted.every(state => state.directoryScope?.width === 384)).toBe(true);
  });

  it('restores the same aside width after asynchronous state and directory loading without saving a boot340 layout callback', async () => {
    const saved = sidebarState(), fake = controlledFakeHost(saved);
    const loading = deferred<PersistedState>(), scanning = deferred<Awaited<ReturnType<Host['discoverRepositories']>>>();
    fake.methods.loadState.mockReturnValueOnce(loading.promise);
    fake.methods.discoverRepositories.mockReturnValueOnce(scanning.promise);
    const f = mount(fake), aside = find(f.root, '.sidebar-panel'); await settle();
    expect(sidebarWidth(f)).toBe('340px'); expect(f.methods.saveState).not.toHaveBeenCalled();
    loading.resolve(structuredClone(saved)); await settle();
    expect(f.methods.discoverRepositories).toHaveBeenCalledExactlyOnceWith(ROOT, 0, expect.any(String));
    expect(sidebarWidth(f)).toBe('340px'); expect(f.methods.saveState).not.toHaveBeenCalled();
    scanning.resolve({ root: ROOT, repositories: [], complete: true, limit: null, warnings: [], directories: 1, entries: 0 }); await settle();
    expect(find(f.root, '.sidebar-panel')).toBe(aside); expect(sidebarWidth(f)).toBe('384px');
    expect(find(f.root, '.sidebar-separator').props['aria-valuenow']).toBe(384);
    expect(f.methods.saveState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(241); await settle();
    // Directory restoration queues its own persisted scope; no size watcher writes 340 back.
    expect(f.persisted.length).toBeGreaterThan(0);
    expect(f.persisted.every(state => state.directoryScope?.width === 384)).toBe(true);
  });

  it('persists only actual SizeHandle keyboard updates with the real step, shift step and300/640 bounds', async () => {
    const f = mount(controlledFakeHost(sidebarState())); await settle(); await vi.advanceTimersByTimeAsync(241); await settle();
    const separator = find(f.root, '.sidebar-separator'), savedBefore = f.methods.saveState.mock.calls.length;
    fire(separator, 'keydown', { key: 'Escape' }); await settle(); await vi.advanceTimersByTimeAsync(241); await settle();
    expect(sidebarWidth(f)).toBe('384px'); expect(f.methods.saveState).toHaveBeenCalledTimes(savedBefore);
    for (const [key, shiftKey, expected] of [['ArrowRight', false, 392], ['ArrowLeft', true, 352], ['Home', false, 300], ['ArrowLeft', false, 300], ['End', false, 640], ['ArrowRight', false, 640]] as const) {
      fire(separator, 'keydown', { key, shiftKey }); await settle();
      expect(sidebarWidth(f)).toBe(`${expected}px`); expect(separator.props['aria-valuenow']).toBe(expected);
      await vi.advanceTimersByTimeAsync(241); await settle();
      expect(f.persisted.at(-1)!.directoryScope?.width).toBe(expected);
    }
    expect(f.persisted.some(state => state.directoryScope?.width === 340)).toBe(false);
  });

  it('handles real SizeHandle pointer events through document listeners with rounding, clamps and cleanup after release', async () => {
    const f = mount(controlledFakeHost(sidebarState())); await settle(); await vi.advanceTimersByTimeAsync(241); await settle();
    const separator = find(f.root, '.sidebar-separator');
    const focus = vi.spyOn(separator, 'focus');
    fire(separator, 'pointerdown', { button: 0, pointerId: 17, clientX: 100 }); await settle();
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    const registrations = documentEvents.addEventListener.mock.calls.filter(([name]) => ['pointermove', 'pointerup', 'pointercancel'].includes(name));
    expect(registrations.map(([name]) => name)).toEqual(['pointermove', 'pointerup', 'pointercancel']);
    documentPointer('pointermove', 18, 400); await settle(); expect(sidebarWidth(f)).toBe('384px');
    documentPointer('pointermove', 17, 228.6); await settle(); expect(sidebarWidth(f)).toBe('513px');
    documentPointer('pointermove', 17, 1000); await settle(); expect(sidebarWidth(f)).toBe('640px');
    documentPointer('pointermove', 17, -1000); await settle(); expect(sidebarWidth(f)).toBe('300px');
    documentPointer('pointerup', 17, 228.6); await settle(); expect(sidebarWidth(f)).toBe('513px');
    for (const [name, handler] of registrations) expect(documentEvents.removeEventListener).toHaveBeenCalledWith(name, handler);
    documentPointer('pointermove', 17, 500); await settle(); expect(sidebarWidth(f)).toBe('513px');
    await vi.advanceTimersByTimeAsync(241); await settle();
    expect(f.persisted.at(-1)!.directoryScope?.width).toBe(513);
    expect(f.persisted.some(state => state.directoryScope?.width === 340)).toBe(false);
  });

  it('restarts the same controlled profile at384px without writing the boot340 default to disk', async () => {
    let profile = sidebarState();
    const fake = controlledFakeHost(profile), firstLoad = deferred<PersistedState>(), secondLoad = deferred<PersistedState>();
    fake.methods.loadState.mockReset().mockReturnValueOnce(firstLoad.promise).mockReturnValueOnce(secondLoad.promise);
    fake.methods.saveState.mockImplementation(async state => { profile = structuredClone(state); fake.persisted.push(structuredClone(state)); });
    const first = mount(fake); await settle(); expect(sidebarWidth(first)).toBe('340px');
    firstLoad.resolve(structuredClone(profile)); await settle(); expect(sidebarWidth(first)).toBe('384px');
    await vi.advanceTimersByTimeAsync(241); await settle(); expect(profile.directoryScope?.width).toBe(384);
    first.unmount(); mounted.splice(mounted.length - 1, 1); await settle(); expect(profile.directoryScope?.width).toBe(384);
    const second = mount(fake); await settle(); expect(sidebarWidth(second)).toBe('340px');
    expect(profile.directoryScope?.width).toBe(384);
    secondLoad.resolve(structuredClone(profile)); await settle(); await vi.advanceTimersByTimeAsync(241); await settle();
    expect(fake.methods.loadState).toHaveBeenCalledTimes(2); expect(sidebarWidth(second)).toBe('384px');
    expect(profile.directoryScope?.width).toBe(384); expect(fake.persisted.length).toBeGreaterThan(1);
    expect(fake.persisted.every(state => state.directoryScope?.width === 384)).toBe(true);
  });

  it('keeps the saved width through collapsed startup, reopening and collapse during a live SizeHandle drag', async () => {
    const f = mount(controlledFakeHost(sidebarState(384, true))); await settle(); await vi.advanceTimersByTimeAsync(241); await settle();
    expect(descendants(f.root).some(node => node.matches('.sidebar-panel') || node.matches('.sidebar-separator'))).toBe(false);
    await click(withProp(f.root, 'aria-label', 'Expand repository navigation'));
    expect(sidebarWidth(f)).toBe('384px');
    expect(f.component(SizeHandle, node => node.props!.class === 'sidebar-separator').component!.props.owner).toBe(ROOT);
    const separator = find(f.root, '.sidebar-separator'); fire(separator, 'keydown', { key: 'ArrowRight' }); await settle();
    expect(sidebarWidth(f)).toBe('392px');
    fire(separator, 'pointerdown', { button: 0, pointerId: 23, clientX: 100 }); await settle();
    const registrations = documentEvents.addEventListener.mock.calls.filter(([name]) => ['pointermove', 'pointerup', 'pointercancel'].includes(name));
    await click(withProp(f.root, 'aria-label', 'Collapse repository navigation'));
    for (const [name, handler] of registrations) expect(documentEvents.removeEventListener).toHaveBeenCalledWith(name, handler);
    documentPointer('pointermove', 23, 500); await settle(); await vi.advanceTimersByTimeAsync(241); await settle();
    expect(f.persisted.at(-1)!.directoryScope).toMatchObject({ width: 392, collapsed: true });
    await click(withProp(f.root, 'aria-label', 'Expand repository navigation')); await vi.advanceTimersByTimeAsync(241); await settle();
    expect(sidebarWidth(f)).toBe('392px'); expect(find(f.root, '.sidebar-separator').props['aria-valuenow']).toBe(392);
    expect(f.persisted.at(-1)!.directoryScope).toMatchObject({ width: 392, collapsed: false });
    expect(f.persisted.some(state => state.directoryScope?.width === 340)).toBe(false);
  });

  it('discards a cancelled snapshot even after another activation returns the same repository id', async () => {
    const f = mount(); await settle(); const waiting = deferred<RepositorySnapshot>();
    f.methods.snapshot.mockReturnValueOnce(waiting.promise);
    const obsolete = f.emit(RepositoryOpenDialog, 'onRequest', { mode: 'repository', path: A, depth: 0 }); await settle();
    const generation = shell(f).props['data-open-generation'];
    await f.emit(RepositoryOpenDialog, 'onCancel'); await settle(); await open(f, B); await open(f, A);
    expect(shell(f).props['data-open-generation']).toBeGreaterThan(generation);
    waiting.resolve(snapshot(repository(A), [changed('OBSOLETE-SNAPSHOT.txt')])); await obsolete; await settle();
    expect(local(f).state.groups.flatMap(group => group.entries).map(entry => entry.file.path)).not.toContain('OBSOLETE-SNAPSHOT.txt');
    expect(f.root.textContent).not.toContain('OBSOLETE-SNAPSHOT.txt');
    expect(shell(f).props['data-task-state']).toBe('idle'); expect(f.methods.cancel).toHaveBeenCalled();
  });

  it('does not run a cross-repository tool when its requested open fails or is superseded', async () => {
    const f = mount(); await settle(); await open(f);
    f.methods.openRepository.mockRejectedValueOnce(new Error('Fixture Beta open refused'));
    await f.emit(RepositorySidebar, 'onAction', { kind: 'terminal', repoPath: B }); await settle();
    expect(f.methods.openTerminal).not.toHaveBeenCalled(); expect(f.root.textContent).toContain('Fixture Beta open refused');
    const waiting = deferred<Repository>(); f.methods.openRepository.mockReturnValueOnce(waiting.promise);
    const obsolete = f.emit(RepositorySidebar, 'onAction', { kind: 'terminal', repoPath: B }); await settle();
    await open(f, A); waiting.resolve(repository(B)); await obsolete; await settle();
    expect(shell(f).props['data-repo-id']).toBe(repository(A).id); expect(f.methods.openTerminal).not.toHaveBeenCalled();
  });

  it('waits for the actual snapshot, unwraps nested root refs and keeps the graph visible on the first valid snapshot', async () => {
    const f = mount(), waiting = deferred<RepositorySnapshot>(); await settle();
    const idleSequence = shell(f).props['data-task-sequence'];
    f.methods.snapshot.mockReturnValueOnce(waiting.promise);
    const opening = f.emit(RepositoryOpenDialog, 'onRequest', { mode: 'repository', path: A, depth: 0 }); await settle();
    expect(f.methods.history).toHaveBeenCalledOnce(); expect(shell(f).props['data-repo-id']).toBe(repository(A).id);
    expect(shell(f).props['data-task-state']).toBe('running'); expect(local(f).state.snapshot).toBeNull();
    const readingSequence = shell(f).props['data-task-sequence'];
    expect(readingSequence).toBeGreaterThan(idleSequence);
    await settle();
    expect(shell(f).props['data-task-state']).toBe('running'); expect(shell(f).props['data-task-sequence']).toBe(readingSequence);
    expect(f.root.textContent).toContain('Working state unknown');
    waiting.resolve(snapshot()); await opening; await settle();
    expect(f.component(RepositorySidebar).props!.refs).toEqual(snapshot().refs);
    expect(f.component(HistoryPanel).props!.commits).toHaveLength(2);
    expect(f.component(HistoryPanel).props!.settings).toMatchObject({ theme: 'dark', rowHeight: 28 });
    expect(local(f).state.groups.map(group => [group.id, group.entries.map(entry => entry.file.path)])).toEqual([
      ['staged', ['src/partial.ts']], ['unstaged', ['src/partial.ts']], ['untracked', ['new.txt']],
    ]);
    expect(shell(f).props['data-task-state']).toBe('idle');
    expect(shell(f).props['data-task-sequence']).toBeGreaterThan(readingSequence);
    expect(f.methods.action).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(localColumn(f).style.display, 'a dirty snapshot must not crowd out the graph').toBe('none');
    expect(f.methods.diff).not.toHaveBeenCalled();
  });

  it('routes partially staged and untracked rows to actual HEAD→INDEX / INDEX→WORKTREE Host diffs', async () => {
    const f = mount(); await settle();
    Object.assign(f.observations.get(repository(A).id)!.working.files[0], { status: 'RM', oldPath: 'src/original.ts' });
    await open(f); await f.emit(HistoryPanel, 'onOpenWorking'); await settle();
    expect(localColumn(f).style.display).not.toBe('none');
    const panel = withProp(f.root, 'data-testid', 'local-changes-panel');
    expect(descendants(panel).some(node => node.type === 'textarea' || node.type === 'form' || node.props['data-action'])).toBe(false);
    expect(find(row(f, 'staged', 'src/partial.ts'), '.ch-file-status').textContent).toBe('R');
    expect(find(row(f, 'unstaged', 'src/partial.ts'), '.ch-file-status').textContent).toBe('M');
    await click(find(row(f, 'staged', 'src/partial.ts'), '.ch-file-open'));
    expect(f.methods.diff.mock.calls.at(-1)![0]).toMatchObject({ repoId: repository(A).id, base: repository(A).head, target: 'INDEX', staged: true, path: 'src/partial.ts' });
    expect(f.methods.diff.mock.calls.at(-1)![0].oldPath).toBe('src/original.ts');
    expect(f.component(DiffPanel).props!.controller.state.status).toBe('ready');
    expect(f.root.textContent).toContain('fixture after');
    await click(find(row(f, 'unstaged', 'src/partial.ts'), '.ch-file-open'));
    expect(f.methods.diff.mock.calls.at(-1)![0]).toMatchObject({ repoId: repository(A).id, base: 'INDEX', target: 'WORKTREE', staged: false, path: 'src/partial.ts' });
    expect(f.methods.diff.mock.calls.at(-1)![0].oldPath).toBeUndefined();
    await click(find(row(f, 'untracked', 'new.txt'), '.ch-file-main'));
    expect(f.methods.diff.mock.calls.at(-1)![0]).toMatchObject({ repoId: repository(A).id, base: 'ROOT', target: 'WORKTREE', path: 'new.txt' });
    expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('uses the requested working side for external tools without invoking Git actions or opening history', async () => {
    const f = mount(); await settle();
    Object.assign(f.observations.get(repository(A).id)!.working.files[0], { status: 'RM', oldPath: 'src/original.ts' });
    await open(f); await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
    async function tool(group: string, label: string) {
      fire(find(row(f, group, 'src/partial.ts'), '.ch-file-main'), 'contextmenu'); await settle();
      const menu = find(f.root, '.native-dialog'); expect(menu.textContent).not.toContain('Toggle reviewed status');
      await click(menu.querySelectorAll('button').find(node => node.textContent.includes(label))!);
    }
    await tool('staged', 'External diff tool');
    expect(f.methods.externalDiff.mock.calls[0][0]).toMatchObject({ repoId: repository(A).id, base: repository(A).head, target: 'INDEX', oldPath: 'src/original.ts' });
    await tool('unstaged', 'External diff tool');
    expect(f.methods.externalDiff.mock.calls[1][0]).toMatchObject({ base: 'INDEX', target: 'WORKTREE', path: 'src/partial.ts' });
    expect(f.methods.externalDiff.mock.calls[1][0]).not.toHaveProperty('oldPath');
    await tool('unstaged', 'Open working file in editor');
    expect(f.methods.openEditor).toHaveBeenCalledExactlyOnceWith(repository(A).id, 'src/partial.ts');
    expect(f.methods.action).not.toHaveBeenCalled(); expect(f.methods.diff).not.toHaveBeenCalled(); expect(f.methods.commitDetail).not.toHaveBeenCalled();
  });

  it('refreshes an open working diff and clears it when the chosen side vanishes', async () => {
    const f = mount(); await settle(); await open(f); await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
    await click(find(row(f, 'staged', 'src/partial.ts'), '.ch-file-main'));
    const observation = f.observations.get(repository(A).id)!;
    observation.repository.head = observation.working.head = oid('e');
    await click(withProp(f.root, 'aria-label', 'Refresh current repository'));
    expect(f.methods.diff.mock.calls.at(-1)![0]).toMatchObject({ base: oid('e'), target: 'INDEX' });
    observation.working.files = [changed('src/partial.ts')];
    await click(withProp(f.root, 'aria-label', 'Refresh current repository'));
    expect(local(f).state.selected).toBeNull(); expect(f.root.querySelector('.local-preview')).toBeNull();
    expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('toggles the same repository without reopening, preserves the user choice on refresh and returns to the graph on activation', async () => {
    const f = mount(); await settle(); await open(f);
    await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
    const before = localColumn(f).style.display, generation = shell(f).props['data-open-generation'];
    await f.emit(RepositorySidebar, 'onSelect', A); await settle();
    expect(localColumn(f).style.display === 'none').toBe(before !== 'none');
    expect(shell(f).props['data-open-generation']).toBe(generation); expect(f.methods.openRepository).toHaveBeenCalledOnce();
    expect(localColumn(f).style.display).toBe('none');
    const choice = localColumn(f).style.display;
    await click(withProp(f.root, 'aria-label', 'Refresh current repository'));
    expect(localColumn(f).style.display).toBe(choice);
    await f.emit(RepositorySidebar, 'onSelect', B); await settle();
    expect(localColumn(f).style.display).toBe('none');
    await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
    expect(row(f, 'unstaged', 'beta-only.txt')).toBeDefined();
    await f.emit(RepositorySidebar, 'onSelect', A); await settle();
    expect(localColumn(f).style.display).toBe('none'); expect(f.methods.action).not.toHaveBeenCalled();
    expect(local(f).state.selected).toBeNull();
  });

  it('invalidates late detail and diff results across A→B→A even though A has the same repository id', async () => {
    const f = mount(); await settle(); await open(f);
    const oldGeneration = shell(f).props['data-open-generation'], lateDetail = deferred<CommitDetail>();
    f.methods.commitDetail.mockReturnValueOnce(lateDetail.promise);
    f.emit(HistoryPanel, 'onSelect', commit(), true); await settle();
    await f.emit(RepositorySidebar, 'onSelect', B); await settle(); await f.emit(RepositorySidebar, 'onSelect', A); await settle();
    expect(shell(f).props['data-open-generation']).toBeGreaterThan(oldGeneration);
    lateDetail.resolve(detail(oid('a'), 'OBSOLETE DETAIL MUST NOT RENDER')); await settle();
    expect(f.root.textContent).not.toContain('OBSOLETE DETAIL MUST NOT RENDER');
    const lateDiff = deferred<DiffResult>(); f.methods.diff.mockReturnValueOnce(lateDiff.promise);
    await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
    await click(find(row(f, 'unstaged', 'src/partial.ts'), '.ch-file-open'));
    await f.emit(RepositorySidebar, 'onSelect', B); await settle(); await f.emit(RepositorySidebar, 'onSelect', A); await settle();
    lateDiff.resolve({ ...patch, patch: patch.patch.replace('fixture after', 'OBSOLETE DIFF MUST NOT RENDER') }); await settle();
    expect(f.root.textContent).not.toContain('OBSOLETE DIFF MUST NOT RENDER'); expect(local(f).state.selected).toBeNull();
    expect(f.methods.cancel).toHaveBeenCalled();
  });

  it('keeps write busy through the real result and post-write snapshot and blocks navigation until both settle', async () => {
    const f = mount(); await settle(); await open(f);
    const writing = deferred<Awaited<ReturnType<Host['action']>>>(), refreshing = deferred<RepositorySnapshot>();
    f.methods.action.mockReturnValueOnce(writing.promise);
    await f.emit(RepositorySidebar, 'onAction', { kind: 'commit', repoPath: A }); await settle();
    const controller = actions(f); expect(controller.state.kind).toBe('commit');
    await controller.setValue('message', 'Explicit follow-up'); await controller.submit();
    expect(controller.state.phase).toBe('confirm'); expect(f.methods.action).not.toHaveBeenCalled();
    const submission = controller.confirm(); await settle();
    expect(f.methods.action).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'commit', mode: 'follow-up', repoId: repository(A).id }));
    expect(shell(f).props['data-action-busy']).toBe(true);
    expect(shell(f).props['data-task-state']).toBe('running');
    const writingSequence = shell(f).props['data-task-sequence'];
    expect(withProp(f.root, 'aria-label', 'Refresh current repository').props.disabled).toBe(true);
    expect(f.root.textContent).not.toContain('Literal fixture write result');
    await f.emit(RepositorySidebar, 'onSelect', B); await f.emit(RepositorySidebar, 'onAction', { kind: 'terminal', repoPath: B }); await settle();
    expect(f.methods.openRepository).toHaveBeenCalledOnce(); expect(f.methods.openTerminal).not.toHaveBeenCalled();
    f.methods.snapshot.mockReturnValueOnce(refreshing.promise); writing.resolve({ output: 'Literal fixture write result', operation: null }); await settle();
    expect(shell(f).props['data-action-busy']).toBe(true); expect(f.root.textContent).not.toContain('Literal fixture write result');
    expect(shell(f).props['data-task-state']).toBe('running'); expect(shell(f).props['data-task-sequence']).toBe(writingSequence);
    const historyRefresh = deferred<Awaited<ReturnType<Host['history']>>>();
    f.methods.history.mockReturnValueOnce(historyRefresh.promise);
    refreshing.resolve(snapshot()); await settle();
    expect(shell(f).props['data-action-busy']).toBe(true); expect(f.root.textContent).not.toContain('Literal fixture write result');
    historyRefresh.resolve({ commits: [commit()], hasMore: false }); await submission; await settle();
    expect(shell(f).props['data-action-busy']).toBe(false); expect(f.root.textContent).toContain('Literal fixture write result');
    expect(shell(f).props['data-task-state']).toBe('idle'); expect(shell(f).props['data-task-sequence']).toBeGreaterThan(writingSequence);
    await f.emit(RepositorySidebar, 'onSelect', B); await settle(); expect(shell(f).props['data-repo-id']).toBe(repository(B).id);
  });

  it('binds menu actions to the actual target and only opens upstream setup on explicit request', async () => {
    const f = mount(); await settle(); await open(f);
    f.observations.get(repository(B).id)!.working.upstream = null;
    await f.emit(RepositorySidebar, 'onAction', { kind: 'settings', repoPath: B }); await settle();
    expect(shell(f).props['data-repo-id']).toBe(repository(B).id);
    expect(f.component(SettingsDialog).props).toMatchObject({ open: true, scope: 'repository', repo: { id: repository(B).id } });
    f.emit(SettingsDialog, 'onUpdate:open', false); await settle();
    const menu = f.component(RepositoryMenu, vnode => vnode.component!.props.repoPath === B);
    await menu.props!.onAction({ kind: 'terminal', repoPath: B }); await settle();
    expect(f.methods.openTerminal).toHaveBeenCalledExactlyOnceWith(repository(B).id);
    const bar = find(f.root, '.repository-commandbar');
    expect(bar.textContent).not.toContain('Sync changes');
    expect(descendants(bar).some(node => node.type === 'button' && node.textContent.startsWith('Commit'))).toBe(false);
    expect(actions(f).state.open).toBe(false);
    await menu.props!.onAction({ kind: 'set-upstream', repoPath: B }); await settle();
    expect(actions(f).state.kind).toBe('set-upstream'); expect(actions(f).state.binding?.repoId).toBe(repository(B).id);
    expect(f.methods.action).not.toHaveBeenCalled();
    expect(f.root.textContent).not.toContain('Operation completed and refreshed.');
  });

  it('saves global and replacement repo preferences through real dialog controls and retains a retryable failed draft', async () => {
    const saved = defaultState(); saved.repoSettings[repository(A).id] = { rowHeight: 31 };
    const f = mount(controlledFakeHost(saved)); await settle(); await open(f);
    await click(withProp(f.root, 'aria-label', 'Open global settings'));
    await editSetting(f.root, 'theme', 'light');
    f.methods.saveState.mockRejectedValueOnce(new Error('Fixture persistence unavailable'));
    await click(withProp(f.root, 'data-action', 'save-settings'));
    expect(f.root.textContent).toContain('Fixture persistence unavailable');
    expect(withProp(f.root, 'data-setting', 'theme').props.value).toBe('light');
    expect(withProp(f.root, 'data-action', 'save-settings').props.disabled).toBe(false);
    expect(documentEvents.documentElement.dataset.theme).toBe('light');
    await click(withProp(f.root, 'data-action', 'save-settings'));
    expect(f.component(SettingsDialog).component!.props.saveError).toBe(''); expect(f.persisted.at(-1)!.settings.theme).toBe('light');
    f.emit(SettingsDialog, 'onUpdate:open', false); await settle();
    await f.emit(RepositorySidebar, 'onAction', { kind: 'settings', repoPath: A }); await settle();
    expect(f.component(SettingsDialog).props!.scope).toBe('repository');
    const inherit = withProp(f.root, 'data-inherit-setting', 'rowHeight'); await click(inherit);
    await editSetting(f.root, 'theme', 'dark');
    f.methods.saveState.mockRejectedValueOnce(new Error('Fixture repository save refused'));
    await click(withProp(f.root, 'data-action', 'save-settings'));
    expect(f.component(SettingsDialog).component!.props.saveError).toBe('Fixture repository save refused');
    expect(withProp(f.root, 'data-setting', 'theme').props.value).toBe('dark');
    expect(withProp(f.root, 'data-action', 'save-settings').props.disabled).toBe(false);
    await click(withProp(f.root, 'data-action', 'save-settings'));
    expect(f.component(SettingsDialog).component!.props.saveError).toBe('');
    expect(f.persisted.at(-1)!.repoSettings[repository(A).id]).toEqual({ theme: 'dark' });
    expect(f.persisted.at(-1)!.settings.theme).toBe('light'); expect(documentEvents.documentElement.dataset.theme).toBe('dark');
    expect(f.methods.history).toHaveBeenCalledOnce(); expect(f.methods.snapshot).toHaveBeenCalledOnce();
  });

  async function graphKey(key: string, options: Record<string, unknown> = {}) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...options });
    if (options.element) Object.defineProperty(event, 'target', { value: options.element });
    documentEvents.dispatchEvent(event); await settle(); return event.defaultPrevented;
  }

  it('Git Graph: hover waits for intent, reuses the same snapshot and ignores a late result after switching', async () => {
    const f = mount(); await settle(); const lookup = vi.fn<Host['containment']>(); f.host.containment = lookup;
    const late = deferred<Awaited<ReturnType<Host['containment']>>>();
    lookup.mockResolvedValueOnce({ oid: oid('a'), head: true, refs: [{ ...snapshot().refs[0], name: 'visible-in-main' }] }).mockReturnValueOnce(late.promise);
    await open(f); const first = find(f.root, '.hp-row');
    fire(first, 'pointerenter'); await vi.advanceTimersByTimeAsync(90); fire(first, 'pointerleave');
    await vi.advanceTimersByTimeAsync(600); expect(lookup).not.toHaveBeenCalled();
    fire(first, 'pointerenter'); await vi.advanceTimersByTimeAsync(600); await settle();
    expect(lookup).toHaveBeenCalledWith(repository(A).id, oid('a'), expect.any(String));
    expect(find(f.root, '[role="tooltip"]').textContent).toContain('visible-in-main');
    fire(first, 'pointerleave'); await settle(); expect(f.root.querySelector('[role="tooltip"]')).toBeNull();
    fire(first, 'pointerenter'); await vi.advanceTimersByTimeAsync(600); await settle(); expect(lookup).toHaveBeenCalledOnce();
    const next = withProp(f.root, 'id', 'history-row-' + oid('c'));
    fire(first, 'pointerleave'); fire(next, 'pointerenter'); await vi.advanceTimersByTimeAsync(600); await settle();
    expect(lookup).toHaveBeenCalledTimes(2); await open(f, B);
    expect(f.methods.cancel).toHaveBeenCalledWith(lookup.mock.calls[1][2]);
    late.resolve({ oid: oid('c'), head: false, refs: [] }); await settle();
    expect(f.root.querySelector('[role="tooltip"]')).toBeNull(); expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('Git Graph: author images are opt-in, hashed once per normalized address and lazy', async () => {
    const digest = vi.fn(async () => new Uint8Array(32).fill(171).buffer);
    vi.stubGlobal('crypto', { subtle: { digest }, randomUUID: () => 'avatar-test' });
    const f = mount(); await settle(); await open(f);
    expect(digest).not.toHaveBeenCalled(); expect(f.root.querySelector('img')).toBeNull();
    const saved = defaultState(); saved.settings.avatars = true;
    const other = mount(controlledFakeHost(saved)); await settle();
    other.methods.history.mockResolvedValue({ commits: [{ ...commit(), email: '  Writer@Example.test ' }, { ...commit(oid('b')), email: 'writer@example.test' }, { ...commit(oid('c')), email: '' }], hasMore: false });
    await open(other); await settle();
    const images = other.root.querySelectorAll('img'); expect(images).toHaveLength(2);
    expect(digest).toHaveBeenCalledOnce(); expect(digest).toHaveBeenCalledWith('SHA-256', new TextEncoder().encode('writer@example.test'));
    for (const image of images) {
      expect(image.props.src).toBe('https://www.gravatar.com/avatar/' + 'ab'.repeat(32) + '?s=32&d=identicon');
      expect(image.props.loading).toBe('lazy'); expect(image.props.referrerpolicy).toBe('no-referrer');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('Git Graph: new profiles use an inline inspector and explicit layouts survive', async () => {
    expect(defaultState().settings.detailPosition).toBe('inline');
    for (const position of ['inline', 'right', 'bottom'] as const) {
      const saved = defaultState(); saved.settings.detailPosition = position;
      const f = mount(controlledFakeHost(saved)); await settle(); await open(f);
      await click(find(f.root, '.hp-row'));
      const panel = find(f.root, '.ci-panel');
      expect(Boolean(panel.closest('.hp-inline-inspector'))).toBe(position === 'inline');
      expect(Boolean(panel.closest('.detail-host'))).toBe(position !== 'inline');
      expect(find(f.root, '.history-split').matches('.' + position)).toBe(true);
      expect(f.component(CommitInspector).props!.settings.detailPosition).toBe(position);
    }
  });

  it('Git Graph: scrollToHead centers on first open without fetching details or overriding a saved view', async () => {
    const saved = defaultState(); saved.settings.scrollToHead = true; saved.settings.showUncommitted = false;
    const f = mount(controlledFakeHost(saved)); await settle();
    const rows = Array.from({ length: 85 }, (_, i) => commit(i.toString(16).padStart(40, '0'))); rows[42] = commit();
    f.methods.history.mockResolvedValue({ commits: rows, hasMore: false }); await open(f);
    const list = find(f.root, '.hp-list');
    expect(f.component(HistoryPanel).props!.selected).toBe(oid('a'));
    expect(list.scrollTop).toBe(42 * 28 - (list.clientHeight - 28) / 2);
    expect(f.methods.commitDetail).not.toHaveBeenCalled(); expect(f.methods.history).toHaveBeenCalledOnce();
    list.scrollTop = 392; fire(list, 'scroll'); await settle(); await open(f, B); await open(f);
    expect(find(f.root, '.hp-list').scrollTop).toBe(392);
    expect(f.methods.commitDetail).not.toHaveBeenCalled();
  });

  it('Git Graph: autoCenterDetails only centers when the non-inline detail setting is enabled', async () => {
    for (const enabled of [true, false]) {
      const saved = defaultState(); saved.settings.detailPosition = 'right'; saved.settings.showUncommitted = false; saved.settings.autoCenterDetails = enabled;
      const f = mount(controlledFakeHost(saved)); await settle();
      const rows = Array.from({ length: 50 }, (_, i) => commit(i.toString(16).padStart(40, '0')));
      f.methods.history.mockResolvedValue({ commits: rows, hasMore: false }); await open(f);
      const list = find(f.root, '.hp-list'); await click(withProp(f.root, 'id', 'history-row-' + rows[15].oid));
      expect(list.scrollTop).toBe(enabled ? 15 * 28 - (list.clientHeight - 28) / 2 : 0);
      expect(f.methods.history).toHaveBeenCalledOnce();
    }
  });

  it('Git Graph: custom find and refresh bindings replace defaults and keep F5', async () => {
    const saved = defaultState();
    saved.settings.shortcuts = { find: 'Ctrl+Shift+F', refresh: 'Alt+R', head: 'Ctrl+H', stash: 'Ctrl+S' };
    const f = mount(controlledFakeHost(saved)); await settle(); await open(f);
    const search = find(f.root, '#history-search'), focus = vi.spyOn(search, 'focus'), select = vi.spyOn(search, 'select');
    expect(await graphKey('f', { ctrlKey: true })).toBe(false);
    expect(await graphKey('F', { metaKey: true, shiftKey: true })).toBe(true);
    expect(focus).toHaveBeenCalledOnce(); expect(select).toHaveBeenCalledOnce();
    const reads = f.methods.snapshot.mock.calls.length;
    expect(await graphKey('r', { ctrlKey: true })).toBe(false);
    expect(await graphKey('r', { altKey: true })).toBe(true);
    expect(f.methods.snapshot).toHaveBeenCalledTimes(reads + 1);
    expect(await graphKey('F5')).toBe(true); expect(f.methods.snapshot).toHaveBeenCalledTimes(reads + 2);
  });

  it('Git Graph: center a visible HEAD without resetting scope or rereading history', async () => {
    const f = mount(); await settle();
    const rows = Array.from({ length: 75 }, (_, i) => commit(i.toString(16).padStart(40, '0'))); rows[45] = commit();
    f.methods.history.mockResolvedValue({ commits: rows, hasMore: true }); await open(f);
    await f.emit(HistoryPanel, 'onQuery', { scope: { kind: 'head' } }); await settle();
    const reads = f.methods.history.mock.calls.length, list = find(f.root, '.hp-list');
    expect(await graphKey('h', { ctrlKey: true })).toBe(true);
    expect(f.component(HistoryPanel).props!.selected).toBe(oid('a'));
    expect(f.component(HistoryPanel).props!.query.scope).toEqual({ kind: 'head' });
    expect(find(f.root, '.hp-list').props['aria-activedescendant']).toBe('history-row-' + oid('a'));
    expect(list.scrollTop).toBe((45 + 1) * 28 - (list.clientHeight - 28) / 2);
    expect(f.methods.history).toHaveBeenCalledTimes(reads);
  });

  it('Git Graph: cycles the current repository stashes in stash order without a Git write', async () => {
    const f = mount(); await settle();
    f.observations.get(repository().id)!.stashes = ['d','c'].map((key, i) => ({ selector: 'stash@{' + i + '}', oid: oid(key), message: 'stash ' + i, timestamp: 2 - i }));
    f.methods.history.mockResolvedValue({ commits: [commit(),commit(oid('c')),commit(oid('d'))], hasMore: false }); await open(f);
    for (const key of ['d','c','d']) {
      expect(await graphKey('s', { ctrlKey: true })).toBe(true);
      expect(f.component(HistoryPanel).props!.selected).toBe(oid(key));
      expect(f.component(CommitInspector).props!.controller.state.detail.commit.oid).toBe(oid(key));
      expect(f.methods.commitDetail.mock.calls.filter(([, id]) => id === oid(key))).toHaveLength(1);
    }
    expect(f.methods.action).not.toHaveBeenCalled();
    await open(f, B); await graphKey('s', { ctrlKey: true });
    expect(f.component(HistoryPanel).props!.selected).toBeNull();
    expect(f.root.textContent).toMatch(/no stashes/i);
  });

  it('Git Graph: editable targets, IME and open dialogs keep their own key events', async () => {
    const f = mount(); await settle(); await open(f);
    const reads = f.methods.snapshot.mock.calls.length;
    for (const options of [{ keyCode: 229 }, { isComposing: true }, { element: find(f.root, '#history-search') }, { shiftKey: true }]) {
      expect(await graphKey('r', { ctrlKey: true, ...options })).toBe(false);
    }
    expect(await graphKey(',', { ctrlKey: true })).toBe(true);
    expect(await graphKey('r', { ctrlKey: true })).toBe(false);
    expect(f.methods.snapshot).toHaveBeenCalledTimes(reads);
  });

  it('Git Graph: copies the selected full OID without intercepting text selection', async () => {
    const f = mount(); await settle(); await open(f);
    const copy = vi.fn<Host['copy']>().mockResolvedValue(undefined); f.host.copy = copy;
    await click(withProp(f.root, 'id', 'history-row-' + oid('c')));
    const list = find(f.root, '.hp-list');
    Object.assign(windowEvents, { getSelection: () => ({ isCollapsed: false, toString: () => 'selected text' }) });
    expect(await graphKey('c', { ctrlKey: true, element: list })).toBe(false); expect(copy).not.toHaveBeenCalled();
    Object.assign(windowEvents, { getSelection: () => null });
    expect(await graphKey('c', { ctrlKey: true, element: list })).toBe(true); expect(copy).toHaveBeenCalledWith(oid('c'));
  });

  it('Git Graph: branch menu applies the explicit command order and never re-enables hidden actions', async () => {
    const saved = defaultState(); saved.settings.contextActions = { branch: ['rebase', 'push', 'merge'] }; saved.settings.hiddenActions = ['push'];
    const f = mount(controlledFakeHost(saved)); await settle(); await open(f);
    const ref = { ...snapshot().refs[0], current: false, name: 'topic/work', fullName: 'refs/heads/topic/work' };
    await f.emit(HistoryPanel, 'onRefContext', { ref, commit: commit(), event: {} }); await settle();
    const items = descendants(find(f.root, '.native-dialog')).filter(node => node.props['data-graph-action']);
    expect(items.map(item => item.props['data-graph-action'])).toEqual(['rebase', 'merge']);
    await click(items[1]);
    expect(actions(f).state.kind).toBe('merge'); expect(actions(f).state.values.target).toBe(ref.fullName);
    expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('Git Graph: remote pull uses the longest remote prefix and preserves the nested branch name', async () => {
    const f = mount(); await settle(); const snap = f.observations.get(repository().id)!;
    snap.remotes.push({ ...snap.remotes[0], name: 'origin/team' });
    const ref = { ...snap.refs[0], kind: 'remote' as const, current: false, name: 'origin/team/fix/a', fullName: 'refs/remotes/origin/team/fix/a' };
    snap.refs.push(ref); await open(f);
    await f.emit(HistoryPanel, 'onRefContext', { ref, commit: commit(), event: {} }); await settle();
    await click(withProp(f.root, 'data-graph-action', 'pull'));
    expect(actions(f).state.kind).toBe('pull'); expect(actions(f).state.values).toMatchObject({ remote: 'origin/team', branch: 'fix/a' });
    expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('Git Graph: the stash row routes branch creation to its selector, not a revision or the first stash', async () => {
    const f = mount(); await settle(); const snap = f.observations.get(repository().id)!;
    snap.stashes = ['c','d'].map((v,i)=>({selector:'stash@{'+i+'}',oid:oid(v),message:v,timestamp:i})); await open(f);
    await f.emit(HistoryPanel, 'onContext', { commit: { ...commit(oid('d')), nodeKind: 'stash' }, event: {} }); await settle();
    await click(withProp(f.root, 'data-graph-action', 'stash-branch'));
    expect(actions(f).state.kind).toBe('stash-branch'); expect(actions(f).state.values.target).toBe('stash@{1}');
    expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('Git Graph: tag actions use the short tag name rather than duplicating the refs/tags prefix', async () => {
    const f = mount(); await settle(); const snap = f.observations.get(repository().id)!;
    const tag = { ...snap.refs[0], kind:'tag' as const, current:false, name:'release/1', fullName:'refs/tags/release/1' };
    snap.refs.push(tag); await open(f);
    await f.emit(HistoryPanel, 'onRefContext', { ref: tag, commit: commit(), event: {} }); await settle();
    await click(withProp(f.root, 'data-graph-action', 'tag-push'));
    expect(actions(f).state.values.target).toBe('release/1'); expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('Git Graph: commit context comparison selects the target and reopens details', async () => {
    const f = mount(); await settle(); await open(f);
    const menu = async (key: string, label: string) => {
      await f.emit(HistoryPanel, 'onContext', { commit: commit(oid(key)), event: {} }); await settle();
      await click(descendants(f.root).find(n => n.type === 'button' && n.textContent === label)!);
    };
    await menu('a', 'Set comparison base'); await menu('c', 'Compare with base');
    expect(f.methods.compare).toHaveBeenCalledOnce();
    expect(f.component(HistoryPanel).props!.selected).toBe(oid('c'));
    expect(f.component(CommitInspector).props!.controller.state.selection).toMatchObject({ kind: 'compare', base: oid('a'), target: oid('c') });
  });

  it('history parity: navigates real first and alternate parents and children, not adjacent rows', async () => {
    const f = mount(); await settle();
    const merge = { ...commit(), parents: [oid('c'), oid('d')] };
    f.methods.history.mockResolvedValue({ commits: [merge, commit(oid('b')), commit(oid('c')), commit(oid('d'))], hasMore: false });
    f.methods.commitDetail.mockImplementation(async (_, id) => id === merge.oid ? { ...detail(), commit: merge, base: merge.parents[0] } : detail(id));
    await open(f); await click(find(f.root, '.hp-row'));
    const list = find(f.root, '.hp-list');
    for (const guard of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { defaultPrevented: true }, { target: find(f.root, '#inspector-file-filter') }]) {
      fire(list, 'keydown', { key: 'ArrowDown', ctrlKey: true, ...guard });
    }
    expect(f.methods.commitDetail).toHaveBeenCalledOnce();
    for (const [key, modifier, shiftKey, expected] of [
      ['ArrowDown', 'ctrlKey', false, 'c'], ['ArrowUp', 'metaKey', false, 'a'],
      ['ArrowDown', 'metaKey', true, 'd'], ['ArrowUp', 'ctrlKey', true, 'a'], ['ArrowUp', 'ctrlKey', false, 'a'],
    ] as const) {
      const preventDefault = vi.fn(); fire(list, 'keydown', { key, [modifier]: true, shiftKey, preventDefault }); await settle();
      expect(f.component(HistoryPanel).props!.selected).toBe(oid(expected)); expect(preventDefault).toHaveBeenCalledOnce();
      expect(f.component(CommitInspector).props!.controller.state.selected).toBe(oid(expected));
    }
    fire(list, 'keydown', { key: 'ArrowDown' }); await settle();
    expect(f.component(HistoryPanel).props!.selected).toBe(oid('b')); expect(f.methods.history).toHaveBeenCalledOnce();
  });

  it('history parity: asks before following one of several matching children', async () => {
    const f = mount(); await settle();
    f.methods.history.mockResolvedValue({ commits: [commit(), ...['c', 'd'].map(id => ({ ...commit(oid(id), `child ${id}`), parents: [oid('a')] }))], hasMore: false });
    await open(f); await click(find(f.root, '.hp-row')); fire(find(f.root, '.hp-list'), 'keydown', { key: 'ArrowUp', ctrlKey: true }); await settle();
    expect(f.component(HistoryPanel).props!.selected).toBe(oid('a'));
    const dialog = find(f.root, '.native-dialog'); expect(dialog.textContent).toContain('child c');
    await click(dialog.querySelectorAll('button').find(node => node.textContent.includes('child d'))!);
    expect(f.component(HistoryPanel).props!.selected).toBe(oid('d')); expect(f.methods.history).toHaveBeenCalledOnce();
  });

  it('history parity: restores graph, offscreen selection, inspector and file axes without reopening an inactive diff', async () => {
    const f = mount(); await settle();
    const commits = Array.from({ length: 120 }, (_, i) => commit(i.toString(16).padStart(40, '0')));
    const files = Array.from({ length: 60 }, (_, i) => changed(`item-${i.toString().padStart(2, '0')}.ts`));
    f.methods.history.mockResolvedValue({ commits, hasMore: false });
    f.methods.commitDetail.mockImplementation(async (_, id) => ({ ...detail(id), body: 'long body\n'.repeat(30), files }));
    await open(f); await click(find(f.root, '.hp-row')); await click(withProp(find(f.root, '.ci-message'), 'aria-expanded', false));
    expect(withProp(find(f.root, '.ci-message'), 'aria-expanded', true).textContent).toContain('Collapse full message');
    await input(find(f.root, '#inspector-file-filter'), 'item-'); await click(withProp(f.root, 'title', 'item-12.ts'));
    await click(find(find(f.root, '.workbench-tabs'), 'button'));
    const scroll = (selector: string, top: number, left = 0) => { const node = find(f.root, selector); node.scrollTop = top; node.scrollLeft = left; fire(node, 'scroll'); };
    scroll('.hp-list', 917.5, 38); scroll('.ft-viewport', 221, 17); scroll('.ci-metadata', 62); await settle();
    await open(f, B);
    expect.soft(find(f.root, '.hp-list')).toMatchObject({ scrollTop: 0, scrollLeft: 0 });
    expect(f.component(HistoryPanel).props!.selected).toBeNull(); expect(f.root.querySelector('.ci-panel')).toBeNull();
    await click(find(f.root, '.hp-row')); scroll('.hp-list', 127, 8); await settle(); await open(f);
    expect(f.component(HistoryPanel).props!.selected).toBe(commits[0].oid);
    expect.soft(find(f.root, '.hp-list')).toMatchObject({ scrollTop: 917.5, scrollLeft: 38 });
    expect(f.root.querySelector('.ci-metadata')?.scrollTop).toBe(62);
    expect(find(f.root, '.ft-viewport')).toMatchObject({ scrollTop: 221, scrollLeft: 17 });
    expect(find(f.root, '#inspector-file-filter').value).toBe('item-'); expect(find(f.root, '.ci-message-text').props.class).not.toContain('collapsed');
    expect(withProp(f.root, 'title', 'item-12.ts').props['aria-selected']).toBe(true);
    expect(f.root.querySelector('.dp-panel')).toBeNull(); expect(f.methods.diff).toHaveBeenCalledOnce();
    expect(f.methods.history).toHaveBeenCalledTimes(3); expect(f.methods.commitDetail).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(600);
    expect(f.persisted.at(-1)!.views[repository(A).id]).toMatchObject({ scrollTop: 917.5, scrollLeft: 38, detail: { path: 'item-12.ts', filesScrollTop: 221, filesScrollLeft: 17, scrollTop: 62, fullMessage: true } });
    expect(f.persisted.at(-1)!.views[repository(B).id]).toMatchObject({ scrollTop: 127, scrollLeft: 8 });
  });

  it('history parity: restores only the active historical document and its exact diff axes and mode', async () => {
    const f = mount(); await settle();
    const lines = Array.from({ length: 80 }, (_, i) => `line ${i} ${'x'.repeat(100)}`);
    f.methods.diff.mockResolvedValue({ ...patch, patch: `@@ -1,80 +1,80 @@\n-${lines.join('\n-')}\n+${lines.join('\n+')}\n` });
    await open(f); await click(find(f.root, '.hp-row')); await click(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts'));
    const mode = find(find(f.root, '.dp-toolbar'), 'select'); mode.value = 'split'; fire(mode, 'change'); await settle();
    const viewport = find(f.root, '.dp-viewport');
    expect(parseFloat(find(viewport, '.dp-canvas').style.height)).toBeGreaterThan(641 + viewport.clientHeight);
    viewport.scrollTop = 641; viewport.scrollLeft = 19; fire(viewport, 'scroll'); await settle();
    expect(find(f.root, '.dp-side-head').style.minWidth).toBe(find(viewport, '.dp-canvas').style.minWidth);
    expect(find(f.root, '.dp-side-clip').scrollLeft).toBe(19);
    await open(f, B); expect(f.root.querySelector('.dp-panel')).toBeNull();
    await open(f); expect(f.methods.diff).toHaveBeenCalledTimes(2);
    expect(f.methods.diff.mock.calls[1][0]).toMatchObject({ repoId: repository(A).id, target: oid('a'), path: 'src/partial.ts' });
    expect(find(f.root, '.dp-viewport')).toMatchObject({ scrollTop: 641, scrollLeft: 19 }); expect(find(f.root, '.dp-panel').props.class).toContain('is-split');
    expect(find(f.root, '.dp-side-clip').scrollLeft).toBe(19);
    expect(f.component(CommitInspector).props!.controller.state.documents).toHaveLength(1);
  });

  it('history parity: never scans the history array or saves per scroll and flushes the last position', async () => {
    const f = mount(); await settle();
    f.methods.history.mockResolvedValue({ commits: Array.from({ length: 500 }, (_, i) => commit(i.toString(16).padStart(40, '0'))), hasMore: false });
    await open(f); const list = find(f.root, '.hp-list'); fire(list, 'keydown', { key: 'End' }); await settle(); await vi.advanceTimersByTimeAsync(600);
    const commits = f.component(HistoryPanel).props!.commits as Commit[], scan = vi.spyOn(commits, 'findIndex');
    f.methods.saveState.mockClear();
    for (let i = 1; i <= 20; i++) { list.scrollTop = 37 * i; fire(list, 'scroll'); await nextTick(); }
    expect.soft(scan).not.toHaveBeenCalled(); scan.mockRestore();
    expect(f.methods.saveState).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(600);
    expect(f.methods.saveState).toHaveBeenCalledOnce(); expect(f.persisted.at(-1)!.views[repository(A).id].scrollTop).toBe(740);
    expect(f.methods.history).toHaveBeenCalledOnce(); expect(f.methods.commitDetail).toHaveBeenCalledOnce(); expect(f.methods.diff).not.toHaveBeenCalled();
    expect(f.component(HistoryPanel).props!.commits).toBe(commits);
  });

  it('history parity: only marks an active review after a successful matching editor open, never a failed or superseded one', async () => {
    const f = mount(); await settle(); await open(f); await click(find(f.root, '.hp-row'));
    const history = f.component(CommitInspector).props!.controller as HistoryController;
    await click(find(find(f.root, '.ci-actions'), 'button'));
    async function editor() {
      fire(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts'), 'contextmenu'); await settle();
      await click(find(f.root, '.native-dialog').querySelectorAll('button').find(node => node.textContent.includes('Open working file in editor'))!);
    }
    f.methods.openEditor.mockRejectedValueOnce(new Error('Editor failed')); await editor(); expect(history.state.review.reviewed.size).toBe(0);
    const late = deferred<void>(); f.methods.openEditor.mockReturnValueOnce(late.promise); await editor();
    await open(f, B); await open(f); expect(history.state.review.active).toBe(true);
    late.resolve(); await settle(); expect(history.state.review.reviewed.size).toBe(0);
    const pending = deferred<void>(); f.methods.openEditor.mockReturnValueOnce(pending.promise); await editor();
    expect(history.state.review.reviewed.size).toBe(0); pending.resolve(); await settle();
    expect(history.state.review.reviewed.has('src/partial.ts')).toBe(true); expect(f.methods.diff).not.toHaveBeenCalled();
    expect(f.methods.openEditor).toHaveBeenCalledTimes(3);
  });

  it('history parity: does not apply a delayed search or parent navigation to the next repository', async () => {
    const f = mount(); await settle();
    const parent = oid('d');
    f.methods.commitDetail.mockResolvedValueOnce({ ...detail(), commit: { ...commit(), parents: [parent] }, base: parent });
    f.methods.history.mockResolvedValueOnce({ commits: [commit()], hasMore: true });
    await open(f); await click(find(f.root, '.hp-row'));
    const page = deferred<Awaited<ReturnType<Host['history']>>>(); f.methods.history.mockReturnValueOnce(page.promise);
    await click(find(find(f.root, '.ci-parents'), 'button')); await input(find(f.root, '#history-search'), 'alpha only');
    await open(f, B); page.resolve({ commits: [commit(parent)], hasMore: false }); await vi.advanceTimersByTimeAsync(400); await settle();
    expect.soft(f.component(HistoryPanel).props!.query.search).toBe('');
    expect.soft(find(f.root, '#history-search').value).toBe('');
    expect(f.methods.commitDetail.mock.calls.map(call => call[0])).toEqual([repository(A).id]); expect(f.root.querySelector('.ci-panel')).toBeNull();
  });

  it('history parity: restores a comparison target, but a new selection beats the late restored comparison', async () => {
    const f = mount(); await settle(); await open(f); await click(find(f.root, '.hp-row'));
    fire(withProp(f.root, 'id', `history-row-${oid('c')}`), 'click', { shiftKey: true }); await settle();
    await click(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts')); await open(f, B);
    const comparison = deferred<ChangedFile[]>(); f.methods.compare.mockReturnValueOnce(comparison.promise); await open(f);
    expect.soft(f.component(HistoryPanel).props!.selected).toBe(oid('c')); expect.soft(f.methods.compare).toHaveBeenCalledTimes(2);
    await click(find(f.root, '.hp-row')); comparison.resolve([changed('src/partial.ts')]); await settle();
    expect(f.component(CommitInspector).props!.controller.state.selection).toEqual({ kind: 'commit', oid: oid('a') });
    expect(f.root.querySelector('.dp-panel')).toBeNull(); expect(f.methods.diff).toHaveBeenCalledOnce();
  });

  it('history parity: a fresh scroll supersedes pending restoration while the snapshot is delayed', async () => {
    const saved = defaultState(); saved.views[repository(A).id] = { scope: { kind: 'all' }, search: '', searchMode: 'all', queryMode: 'filter', order: 'date',
      scrollTop: 645, scrollLeft: 21, selected: oid('a'), detail: { selection: { kind: 'commit', oid: oid('a') }, path: 'src/partial.ts' } };
    const f = mount(controlledFakeHost(saved)), gate = deferred<RepositorySnapshot>(); await settle();
    f.methods.snapshot.mockReturnValueOnce(gate.promise); const opening = open(f); await settle();
    const list = find(f.root, '.hp-list'); list.scrollTop = 66; list.scrollLeft = 19; fire(list, 'scroll'); await settle();
    gate.resolve(snapshot()); await opening;
    expect(f.component(HistoryPanel).props!.selected).toBeNull(); expect(list).toMatchObject({ scrollTop: 66, scrollLeft: 19 });
    expect(f.methods.commitDetail).not.toHaveBeenCalled(); expect(f.methods.diff).not.toHaveBeenCalled();
  });

  it('history parity: preserves the current reading when a replacement repository fails to open', async () => {
    const f = mount(); await settle(); await open(f); await click(find(f.root, '.hp-row'));
    const list = find(f.root, '.hp-list'); list.scrollTop = 81; list.scrollLeft = 19; fire(list, 'scroll');
    await click(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts'));
    f.methods.openRepository.mockRejectedValueOnce(new Error('unavailable')); await open(f, B);
    expect(shell(f).props['data-repo-id']).toBe(repository(A).id); expect(f.root.querySelector('.dp-viewport')).not.toBeNull();
    expect(list).toMatchObject({ scrollTop: 81, scrollLeft: 19 }); expect(f.methods.diff).toHaveBeenCalledOnce();
  });

  it('history parity: does not rescan diff changes or replace the patch rows while scrolling', async () => {
    const f = mount(); await settle(); await open(f); await click(find(f.root, '.hp-row')); await click(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts'));
    const viewport = find(f.root, '.dp-viewport'), history = f.component(CommitInspector).props!.controller as HistoryController;
    const rows = history.diff.state.rows, scan = vi.spyOn(rows.changes!, 'findIndex');
    for (let i = 1; i <= 12; i++) { viewport.scrollTop = i; fire(viewport, 'scroll'); await nextTick(); }
    expect.soft(scan).not.toHaveBeenCalled(); scan.mockRestore(); expect(history.diff.state.rows).toBe(rows); expect(f.methods.diff).toHaveBeenCalledOnce();
  });

  it('history parity: restores an exact saved parent and offscreen file after restart without replaying the previous document over a new tab', async () => {
    const saved = defaultState(), parent = oid('d'), files = [changed('a.ts'), changed('b.ts')];
    saved.views[repository(A).id] = { scope: { kind: 'head' }, search: '', searchMode: 'all', queryMode: 'filter', order: 'topo',
      scrollTop: 220, scrollLeft: 11, selected: oid('a'), detail: { selection: { kind: 'commit', oid: oid('a'), parent }, path: 'b.ts', filesScrollTop: 32, filesScrollLeft: 13 },
      filter: { diffMode: 'split', diffScrollTop: '21', diffScrollLeft: '7' } };
    const f = mount(controlledFakeHost(saved)); await settle();
    const mergeDetail = { ...detail(), commit: { ...commit(), parents: [oid('c'), parent] }, base: parent, files };
    f.methods.commitDetail.mockResolvedValue(mergeDetail); await open(f);
    expect(f.methods.commitDetail).toHaveBeenCalledExactlyOnceWith(repository(A).id, oid('a'), expect.any(String), parent);
    expect(f.methods.diff.mock.calls[0][0]).toMatchObject({ base: parent, target: oid('a'), path: 'b.ts' });
    expect(find(f.root, '.dp-viewport')).toMatchObject({ scrollTop: 21, scrollLeft: 7 });
    await open(f, B); const gate = deferred<CommitDetail>(); f.methods.commitDetail.mockReturnValueOnce(gate.promise); await open(f);
    await click(find(f.root, '.workbench-tabs').querySelectorAll('button')[1]); gate.resolve(mergeDetail); await settle();
    expect(find(f.root, '.workbench-tabs').querySelectorAll('button')[1].props.class).toContain('active');
    expect(f.root.querySelector('.dp-panel')).toBeNull(); expect(f.methods.diff).toHaveBeenCalledOnce();
  });

  it('history parity: does not resume a superseded review on another selection', async () => {
    const f = mount(); await settle(); await open(f);
    const pending = deferred<CommitDetail>(); f.methods.commitDetail.mockReturnValueOnce(pending.promise);
    const start = f.emit(MetadataDialog, 'onResumeReview', { repoId: repository(A).id, selection: { kind: 'commit', oid: oid('a') } }); await settle();
    await click(withProp(f.root, 'id', `history-row-${oid('c')}`)); pending.resolve(detail()); await start; await settle();
    expect(f.component(CommitInspector).props!.controller.state.review.active).toBe(false);
  });

  it('history parity: horizontal scroll and restoration do not request another native page', async () => {
    const f = mount(); await settle(); const page = { commits: [commit()], hasMore: true };
    f.methods.history.mockResolvedValue(page); await open(f);
    const list = find(f.root, '.hp-list'); list.scrollLeft = 32; fire(list, 'scroll'); await settle();
    expect.soft(f.methods.history).toHaveBeenCalledOnce(); await open(f, B); await open(f);
    expect(list.scrollLeft).toBe(32); fire(list, 'scroll'); await settle();
    expect(f.methods.history).toHaveBeenCalledTimes(3);
  });

  it('history parity: keeps collapsed folders with the per-repository file position', async () => {
    const f = mount(); await settle(); f.methods.commitDetail.mockImplementation(async (_, id) => ({ ...detail(id), files: [changed('folder/a.ts'), changed('other.ts')] }));
    await open(f); await click(find(f.root, '.hp-row')); await click(withProp(f.root, 'title', 'folder'));
    expect(withProp(f.root, 'title', 'folder').props['aria-expanded']).toBe(false);
    await open(f, B); await click(find(f.root, '.hp-row')); expect(withProp(f.root, 'title', 'folder').props['aria-expanded']).toBe(true);
    await open(f); expect(withProp(f.root, 'title', 'folder').props['aria-expanded']).toBe(false);
    expect(f.methods.diff).not.toHaveBeenCalled();
  });

  it('history parity: a new query wins over a pending file restore', async () => {
    const f = mount(); await settle(); await open(f); await click(find(f.root, '.hp-row')); await click(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts'));
    await open(f, B); const pending = deferred<CommitDetail>(); f.methods.commitDetail.mockReturnValueOnce(pending.promise); await open(f);
    await f.emit(HistoryQueryDialog, 'onApply', { search: 'Second loaded', queryMode: 'filter' }); await settle();
    pending.resolve(detail()); await settle(); expect(f.root.querySelector('.dp-panel')).toBeNull(); expect(f.methods.diff).toHaveBeenCalledOnce();
  });

  it('distinguishes loaded filter from native full-history search and binds selection to the real inspector', async () => {
    const f = mount(); await settle(); await open(f);
    f.emit(HistoryPanel, 'onSelect', commit(), true); await settle();
    expect(f.component(CommitInspector).props!.controller.state.selected).toBe(oid('a'));
    const history = f.component(CommitInspector).props!.controller as HistoryController;
    expect(history.state.detail?.body).toBe('Literal fixture detail body');
    const reads = f.methods.history.mock.calls.length;
    f.emit(HistoryQueryDialog, 'onApply', { scope: { kind: 'all' }, search: 'Second loaded', searchMode: 'message', queryMode: 'filter', filter: {} }); await settle();
    expect(f.methods.history).toHaveBeenCalledTimes(reads);
    expect(f.component(HistoryPanel).props!.commits.map((item: Commit) => item.oid)).toEqual([oid('c')]);
    f.emit(HistoryQueryDialog, 'onApply', { scope: { kind: 'all' }, search: 'Full fixture search', searchMode: 'author', queryMode: 'search', filter: {} }); await settle();
    expect(f.methods.history.mock.calls.at(-1)![0]).toMatchObject({ search: 'Full fixture search', searchMode: 'author', offset: 0 });
    expect(f.component(HistoryPanel).props!.query.queryMode).toBe('search');
    expect(f.component(HistoryPanel).props!.commits).toHaveLength(2);
  });
});

describe('migrated presentation and navigation contracts', () => {
  it('keeps invalid advanced filters and live validation across a locale change', async () => {
    const f = mount(); await settle(); await open(f);
    await click(f.root.querySelectorAll('button').find(item => item.textContent.includes('Scope and query'))!);
    const form = find(f.root, '.query-form'); await click(find(find(form, '[data-slot="disclosure"]'), 'button'));
    const [from, to] = form.querySelectorAll('[type="date"]'), search = find(form, '[type="search"]');
    await input(search, 'Apply / 搜索'); await input(from, '2026-02-01'); await input(to, '2026-01-01');
    fire(form, 'submit'); await settle(); search.setSelectionRange(1, 4, 'forward');
    expect(find(form, '[role="alert"]').textContent).toBe('Start date must not be after the end date.');
    initI18n('zh-CN', []); await settle();
    expect(find(form, '[role="alert"]').textContent).toBe('起始日期不能晚于结束日期。');
    expect(find(form, '[type="search"]')).toBe(search); expect(search).toMatchObject({ value: 'Apply / 搜索', selectionStart: 1, selectionEnd: 4 });
    expect(from.value).toBe('2026-02-01'); expect(to.value).toBe('2026-01-01'); expect(f.methods.history).toHaveBeenCalledOnce();
    expect(f.component(HistoryPanel).props!.query.search).toBe(''); expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('windows large mixed local groups and moves keyboard focus without a preview', async () => {
    const f = mount(); await settle(); const files = Array.from({ length: 500 }, (_, i) => changed('目录/' + i + '.ts'));
    files[0] = changed('both', { staged: true, status: 'MM' }); files[499] = changed('last', { status: '??' });
    f.observations.get(repository().id)!.working.files = files;
    await open(f); await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
    const list = find(f.root, '.ch-files'), first = find(row(f, 'staged', 'both'), '.ch-file-open');
    expect(list.querySelectorAll('.ch-file-row').length).toBeLessThan(40);
    const focus = vi.spyOn(RenderNode.prototype, 'focus');
    try {
      fire(list, 'keydown', { target: first, key: 'End', isComposing: true }); await settle(); expect(focus).not.toHaveBeenCalled();
      fire(list, 'keydown', { target: first, key: 'End' }); await settle();
      const last = find(row(f, 'untracked', 'last'), '.ch-file-open'); expect(Vue.toRaw(focus.mock.contexts.at(-1)) === last).toBe(true);
      expect(list.scrollTop).toBeGreaterThan(10000); expect(list.querySelectorAll('.ch-file-row').length).toBeLessThan(40);
      fire(list, 'keydown', { target: last, key: 'ArrowUp' }); await settle();
      const previous = find(row(f, 'unstaged', '目录/498.ts'), '.ch-file-open'); expect(Vue.toRaw(focus.mock.contexts.at(-1)) === previous).toBe(true);
      const label = previous.props['aria-label']; initI18n('zh-CN', []); await settle();
      expect(find(row(f, 'unstaged', '目录/498.ts'), '.ch-file-open')).toBe(previous); expect(previous.props['aria-label']).not.toBe(label);
      fire(list, 'keydown', { target: previous, key: 'Home' }); await settle();
      expect(Vue.toRaw(focus.mock.contexts.at(-1)) === find(row(f, 'staged', 'both'), '.ch-file-open')).toBe(true);
      list.scrollTop = 34 * 260; fire(list, 'scroll'); await settle();
      expect(row(f, 'unstaged', '目录/260.ts').props['aria-setsize']).toBe(499); expect(list.querySelectorAll('.ch-file-row').length).toBeLessThan(40);
      await click(list.querySelectorAll('.ch-group-toggle')[1]); expect(list.querySelectorAll('.ch-file-row').length).toBe(2);
      expect(f.methods.diff).not.toHaveBeenCalled(); expect(f.methods.action).not.toHaveBeenCalled();
      await open(f, B); expect(find(f.root, '.ch-files').scrollTop).toBe(0);
    } finally { focus.mockRestore(); }
  });

  it('moves one local list between sidebar and workspace without losing file, scroll or preview', async () => {
    const saved = defaultState(); saved.settings.localChangesPosition = 'inline';
    const f = mount(controlledFakeHost(saved)); await settle(); await open(f);
    await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
    const list = find(f.root, '.ch-files'), file = find(row(f, 'staged', 'src/partial.ts'), '.ch-file-open');
    expect(list.closest('.repository-sidebar')).not.toBeNull(); await click(file); list.scrollTop = 17; list.scrollLeft = 3; fire(list, 'scroll');
    for (const label of ['Collapse repository navigation', 'Expand repository navigation']) {
      await click(withProp(f.root, 'aria-label', label));
      expect(f.root.querySelectorAll('.ch-files')).toHaveLength(1); expect(find(f.root, '.ch-files')).toBe(list);
      expect(list.closest(label.startsWith('Collapse') ? '.local-column' : '.repository-sidebar')).not.toBeNull();
      expect(list).toMatchObject({ scrollTop: 17, scrollLeft: 3 }); expect(file.props['aria-pressed']).toBe(true);
      expect(find(f.root, '.dp-viewport').textContent).toContain('fixture after');
    }
    expect(f.methods.diff).toHaveBeenCalledOnce(); expect(f.methods.action).not.toHaveBeenCalled();
  });
});

describe('migrated historical reading and locale contracts', () => {
  it('windows changed files, keeps keyboard focus mounted, and opens only on explicit Enter', async () => {
    const f = mount(); await settle(); const data = detail();
    data.files = Array.from({ length: 1500 }, (_, i) => changed('src/' + i + '.ts')); data.body = 'Literal Commit / 提交\n'.repeat(40);
    f.methods.commitDetail.mockResolvedValueOnce(data); await open(f); await click(find(f.root, '.hp-row'));
    const tree = find(f.root, '.ft-viewport'); tree.clientHeight = 300;
    expect(tree.querySelectorAll('.ft-row').length).toBeLessThan(40); expect(f.methods.diff).not.toHaveBeenCalled();
    fire(tree, 'keydown', { key: 'End' }); await settle();
    const last = withProp(tree, 'id', tree.props['aria-activedescendant']); expect(last.props.title).toBe('src/1499.ts');
    expect(tree.querySelectorAll('.ft-row').length).toBeLessThan(40); expect(f.methods.diff).not.toHaveBeenCalled();
    await click(find(find(f.root, '.ci-message'), 'button')); const top = tree.scrollTop;
    initI18n('zh-CN', []); await settle(); expect(find(f.root, '.ft-viewport')).toBe(tree);
    expect(tree.props['aria-label']).toBe('变更文件'); expect(tree.scrollTop).toBe(top); expect(withProp(tree, 'id', tree.props['aria-activedescendant']) === last).toBe(true);
    expect(find(f.root, '.ci-message').textContent).toContain('收起完整说明');
    fire(tree, 'keydown', { key: 'Enter' }); await settle();
    expect(f.methods.diff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'src/1499.ts' }));
    expect(find(f.root, '.dp-navigation').textContent).toContain('1500 / 1500'); expect(f.methods.commitDetail).toHaveBeenCalledOnce();
  });

  it('relabels mounted patch rows and navigation without rebuilding, fetching, or losing the source anchor', async () => {
    const f = mount(); await settle(); await open(f); await click(find(f.root, '.hp-row'));
    const lines = Array.from({ length: 400 }, (_, i) => '-line ' + i);
    f.methods.diff.mockResolvedValueOnce({ ...patch, patch: '@@ -1,401 +1,1 @@\n-before\n+after\n' + lines.join('\n') + '\n' });
    await click(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts'));
    const viewport = find(f.root, '.dp-viewport'), toolbar = find(f.root, '.dp-toolbar'), mode = find(toolbar, 'select');
    const controller = (f.component(CommitInspector).props!.controller as HistoryController).diff;
    viewport.scrollTop = 1180; viewport.scrollLeft = 19; fire(viewport, 'scroll'); await settle();
    const rows = controller.state.rows, anchor = controller.state.reading.anchor!, code = find(viewport, '.dp-code');
    expect(anchor.old).toBeGreaterThan(1); expect(viewport.querySelectorAll('.dp-line').length).toBeLessThan(55);
    expect(toolbar.textContent).toContain('Next change'); initI18n('zh-CN', []); await settle();
    expect(toolbar.textContent).toContain('下一处'); expect(find(toolbar, 'select')).toBe(mode); expect(find(viewport, '.dp-code')).toBe(code);
    expect(controller.state.rows).toBe(rows); expect(viewport).toMatchObject({ scrollTop: 1180, scrollLeft: 19 });
    mode.value = 'split'; fire(mode, 'change'); await settle(); fire(viewport, 'scroll');
    expect(controller.state.reading.anchor).toMatchObject({ old: anchor.old, next: anchor.next, offset: anchor.offset });
    expect(viewport.scrollLeft).toBe(19); expect(f.methods.diff).toHaveBeenCalledOnce(); expect(f.methods.action).not.toHaveBeenCalled();
  });
});

describe('migrated active-task and language boundaries', () => {
  it('uses the browser language fallback and updates document lang without persisting a repository override', async () => {
    vi.stubGlobal('navigator', { languages: [], language: 'zh-CN' }); initI18n('system');
    expect(document.documentElement.lang).toBe('zh-CN');
    const saved = defaultState(); saved.repoSettings[repository().id] = { theme: 'light' };
    const f = mount(controlledFakeHost(saved)); await settle(); await open(f);
    const search = find(f.root, '#history-search'); await f.emit(SettingsDialog, 'onSave', { scope: 'global', patch: { language: 'en' } }); await settle();
    expect(document.documentElement.lang).toBe('en'); expect(find(f.root, '#history-search')).toBe(search);
    expect(f.persisted.at(-1)?.settings.language).toBe('en'); expect(f.persisted.at(-1)?.repoSettings).toEqual(saved.repoSettings);
    expect(f.methods.snapshot).toHaveBeenCalledOnce(); expect(f.methods.history).toHaveBeenCalledOnce();
  });

  it('keeps a pending scan, depth and literal path intact and cancels only the original request', async () => {
    const f = mount(); await settle(); f.emit(RepositoryOpenDialog, 'onUpdate:open', true); await settle();
    const scan = deferred<Awaited<ReturnType<Host['discoverRepositories']>>>(); f.methods.discoverRepositories.mockReturnValueOnce(scan.promise);
    const form = find(f.root, '.open-form'), path = find(form, 'input'), depth = find(form, '[type="number"]');
    await input(path, ROOT); await input(depth, '3'); fire(form, 'submit'); await settle();
    const cancel = form.querySelectorAll('button').find(item => item.textContent === 'Cancel read')!;
    initI18n('zh-CN', []); await settle(); expect(cancel.textContent).toBe('取消读取');
    expect(find(form, 'input')).toBe(path); expect(path.value).toBe(ROOT); expect(Number(depth.value)).toBe(3);
    expect(f.methods.discoverRepositories).toHaveBeenCalledExactlyOnceWith(ROOT, 3, expect.any(String));
    await click(cancel); expect(f.methods.cancel).toHaveBeenCalledExactlyOnceWith(f.methods.discoverRepositories.mock.calls[0][2]);
    scan.resolve({ root: ROOT, repositories: [{ path: A, components: ['alpha'], marker: 'git-directory' }], complete: true, limit: null, warnings: [], directories: 1, entries: 1 }); await settle();
    expect(f.methods.openRepository).not.toHaveBeenCalled(); expect(f.methods.trustRepository).not.toHaveBeenCalled();
  });

  it('preserves a follow-up draft, explicit no-sign and bound cancellation while changing locale', async () => {
    const f = mount(); await settle(); await open(f); const writing = deferred<Awaited<ReturnType<Host['action']>>>();
    f.methods.action.mockReturnValueOnce(writing.promise); await f.emit(RepositorySidebar, 'onAction', { kind: 'commit', repoPath: A }); await settle();
    const message = find(f.root, 'textarea'), signature = find(f.root, '[name="signaturePolicy"]');
    await input(message, 'Apply / 保存 {raw}'); signature.value = 'no-sign'; fire(signature, 'change'); await settle();
    message.setSelectionRange(2, 6, 'forward'); const controller = actions(f), binding = controller.state.binding;
    initI18n('zh-CN', []); await settle(); expect(find(f.root, 'textarea')).toBe(message); expect(message.selectionStart).toBe(2);
    expect(controller.state.values).toMatchObject({ message: 'Apply / 保存 {raw}', signaturePolicy: 'no-sign' }); expect(controller.state.binding).toBe(binding);
    expect(f.methods.action).not.toHaveBeenCalled(); expect(f.methods.snapshot).toHaveBeenCalledOnce();
    await controller.submit(); const pending = controller.confirm(); await settle();
    expect(f.methods.action).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'commit', mode: 'follow-up', force: true, sign: false, message: 'Apply / 保存 {raw}' }));
    const cancel = find(find(f.root, '.workflow-footer'), 'button'), label = cancel.textContent;
    initI18n('en', []); await settle(); expect(find(find(f.root, '.workflow-footer'), 'button')).toBe(cancel); expect(cancel.textContent).not.toBe(label);
    await click(cancel); expect(f.methods.cancel).toHaveBeenCalledWith(f.methods.action.mock.calls[0][0].requestId);
    writing.resolve({ output: 'late', operation: null }); await pending; await settle(); expect(controller.state.result?.status).not.toBe('completed');
    expect(f.methods.action).toHaveBeenCalledOnce();
  });

  it('keeps the footer scoped to the active branch and routes only the live history cancellation', async () => {
    const f = mount(); await settle(); const page = deferred<Awaited<ReturnType<Host['history']>>>();
    f.methods.history.mockReturnValueOnce(page.promise); const opening = open(f); await settle();
    const footer = find(f.root, '.statusbar'), notice = find(f.root, '.notice-strip');
    expect(footer.textContent).toContain('alpha-main'); expect(footer.textContent).toContain('2 changes · 1 staged · 1 unstaged · 1 untracked');
    expect(footer.textContent).toContain('origin/main · ↑0 ↓0'); expect(footer.textContent).toContain('0 loaded commits');
    await click(find(notice, 'button')); expect(f.methods.cancel).toHaveBeenCalledExactlyOnceWith(f.methods.history.mock.calls[0][0].requestId);
    page.resolve({ commits: [commit()], hasMore: false }); await opening; expect(footer.textContent).toContain('0 loaded commits');
    await open(f, B); expect(footer.textContent).not.toContain('alpha-main'); expect(footer.textContent).toContain('beta-main');
    expect(footer.textContent).toContain('1 loaded commits'); await click(find(footer, 'button')); expect(localColumn(f).style.display).not.toBe('none');
    expect(f.methods.action).not.toHaveBeenCalled();
  });
});

describe('migrated trust and raw metadata boundaries', () => {
  it.each([false, true])('invalidates old trust confirmation and ignores late completion after A-B-A (failure: %s)', async failed => {
    const f = mount(); await settle();
    const pending = deferred<Awaited<ReturnType<NonNullable<Host['setRepositoryTrust']>>>>();
    const trust = vi.fn<NonNullable<Host['setRepositoryTrust']>>().mockReturnValueOnce(pending.promise);
    f.host.trustState = vi.fn(async () => ({ version: 1 as const, rules: [], repositories: [] })); f.host.setRepositoryTrust = trust;
    await open(f); await click(find(f.root, '.statusbar').querySelectorAll('button').at(-1)!);
    const button = (title: string) => find(f.root, '.native-dialog').querySelectorAll('button').find(item => item.textContent === title)!;
    await click(button('Deny this repository')); const stale = button('Confirm rule');
    await open(f, B); await open(f); fire(stale, 'click'); await settle(); expect(trust).not.toHaveBeenCalled();
    await click(button('Deny this repository')); await click(button('Confirm rule'));
    expect(trust).toHaveBeenCalledExactlyOnceWith(repository().id, 'deny'); await open(f, B); await open(f);
    const reads = f.methods.snapshot.mock.calls.length;
    if (failed) pending.reject(new Error('Obsolete fixture trust error'));
    else pending.resolve({ version: 1, rules: [], repositories: [{ repoId: repository().id, path: A, trusted: false, source: 'repository-deny', rulePath: A, epoch: 1 }] });
    await settle(); expect(f.methods.snapshot).toHaveBeenCalledTimes(reads); expect(shell(f).props['data-repo-path']).toBe(A);
    expect(f.root.textContent).not.toContain('Obsolete fixture trust error'); expect(find(f.root, '.statusbar').textContent).toContain('Trusted');
    expect(f.methods.action).not.toHaveBeenCalled(); expect(f.methods.trustRepository).not.toHaveBeenCalled();
  });

  it('relabels an open tag without rereading or translating user data and signature output', async () => {
    const f = mount(); await settle(); const snap = f.observations.get(repository().id)!;
    const tag = { ...snap.refs[0], kind: 'tag' as const, current: false, name: 'Tag / 保存', fullName: 'refs/tags/Tag / 保存' };
    const message = 'Apply / 保存 {name}'; snap.refs.push(tag);
    f.host.tagDetail = vi.fn<Host['tagDetail']>().mockResolvedValue({ name: tag.name, ref: tag.fullName, oid: oid('d'), targetOid: tag.oid,
      targetType: 'commit', annotated: true, tagger: 'Author / 作者', email: 'test@example.test', timestamp: 2, message, signature: { signer: 'Signer 文', key: 'key', status: 'G' } });
    f.host.verify = vi.fn<Host['verify']>().mockResolvedValue({ kind: 'tag', oid: oid('d'), status: 'valid', signer: 'Signer 文', key: 'key', output: 'Raw / 校验 {raw}' });
    await open(f); await f.emit(HistoryPanel, 'onRefContext', { ref: tag, commit: commit(), event: {} }); await settle();
    await click(f.root.querySelectorAll('button').find(item => item.textContent.includes('Metadata and signature'))!);
    const dialog = find(f.root, '.native-dialog'), raw = find(dialog, 'pre'); expect(dialog.textContent).toContain('Annotated');
    await click(dialog.querySelectorAll('button').find(item => item.textContent === 'Verify signature')!);
    initI18n('zh-CN', []); await settle(); expect(find(dialog, 'pre')).toBe(raw); expect(raw.textContent).toBe(message);
    for (const text of ['附注标签', '标签详情', tag.name, 'Signer 文', 'Raw / 校验 {raw}']) expect(dialog.textContent).toContain(text);
    expect(f.host.tagDetail).toHaveBeenCalledExactlyOnceWith(repository().id, tag.fullName, expect.any(String));
    expect(f.host.verify).toHaveBeenCalledOnce(); expect(f.methods.action).not.toHaveBeenCalled();
  });

  it('translates detail errors and lazy side controls in place without retrying or substituting text', async () => {
    const f = mount(); await settle(); await open(f);
    f.methods.commitDetail.mockRejectedValueOnce({ code: 'GIT_FAILED', message: 'fatal: 保存 {raw}', detail: 'literal / details' });
    await click(find(f.root, '.hp-row')); const error = find(f.root, '.ci-state');
    expect(error.textContent).toContain('Commit read failed'); initI18n('zh-CN', []); await settle();
    expect(error.textContent).toContain('读取提交失败'); expect(error.textContent).toContain('fatal: 保存 {raw}'); expect(error.textContent).toContain('literal / details');
    expect(f.methods.commitDetail).toHaveBeenCalledOnce(); await click(find(error, 'button'));
    const read = deferred<DiffResult>(); f.host.fileContent = vi.fn<NonNullable<Host['fileContent']>>().mockReturnValueOnce(read.promise);
    await click(withProp(find(f.root, '.ci-panel'), 'title', 'src/partial.ts'));
    const mode = find(find(f.root, '.dp-toolbar'), 'select'); mode.value = 'old'; fire(mode, 'change'); await settle();
    const viewport = find(f.root, '.dp-viewport'); expect(viewport.props['aria-busy']).toBe(true);
    initI18n('en', []); await settle(); expect(viewport.textContent).toContain('Reading file content'); expect(f.host.fileContent).toHaveBeenCalledOnce();
    read.resolve({ ...patch, binary: true, newContent: 'never show opposite file' }); await settle();
    expect(viewport.textContent).toContain('Binary content'); expect(viewport.textContent).not.toContain('never show opposite file');
    initI18n('zh-CN', []); await settle(); expect(viewport.textContent).toContain('二进制内容'); expect(f.host.fileContent).toHaveBeenCalledOnce();
    expect(f.methods.commitDetail).toHaveBeenCalledTimes(2); expect(f.methods.diff).toHaveBeenCalledOnce();
  });
});

it('keeps row and ref nodes across selection, inline layout, paging and locale changes without auto-reading a patch', async () => {
  const f = mount(); await settle();
  f.methods.history.mockResolvedValueOnce({ commits: [commit(), commit(oid('c'))], hasMore: true }).mockResolvedValueOnce({ commits: [commit(oid('e'))], hasMore: false });
  await open(f); const ref = find(f.root, '.hp-ref'), row = find(f.root, '.hp-row');
  await click(row); expect(find(f.root, '.hp-row') === row).toBe(true); expect(find(f.root, '.hp-ref') === ref).toBe(true);
  await f.emit(HistoryPanel, 'onLoadMore'); await settle(); initI18n('zh-CN', []); await settle();
  expect(f.component(HistoryPanel).props!.commits).toHaveLength(3); expect(find(f.root, '.hp-row') === row).toBe(true);
  expect(find(f.root, '.hp-ref') === ref).toBe(true); expect(f.methods.history).toHaveBeenCalledTimes(2); expect(f.methods.diff).not.toHaveBeenCalled();
});

it('retains the active observation as stale on error, preserving literal diagnostics and withholding clean claims', async () => {
  const f = mount(); await settle(); await open(f); const footer = find(f.root, '.statusbar');
  f.methods.snapshot.mockRejectedValueOnce({ code: 'GIT_FAILED', message: 'fatal: Apply / 保存 {raw}', detail: 'native fixture' });
  await click(find(f.root, '.refresh-button'));
  expect(footer.textContent).toContain('State is stale'); expect(footer.textContent).toContain('2 changes');
  const alert = find(f.root, '[role="alert"]'); initI18n('zh-CN', []); await settle();
  expect(footer.textContent).toContain('状态已陈旧'); expect(alert.textContent).toContain('fatal: Apply / 保存 {raw}');
  expect(f.methods.snapshot).toHaveBeenCalledTimes(2); expect(f.methods.openRepository).toHaveBeenCalledOnce();
  expect(f.methods.trustRepository).not.toHaveBeenCalled(); expect(f.methods.action).not.toHaveBeenCalled();
});

it('renders real partial scan warnings, preserves user disclosure and never silently substitutes recents', async () => {
  const saved = defaultState(); saved.recent = [{ path: B, name: 'Beta fixture' }]; const f = mount(controlledFakeHost(saved)); await settle();
  const data = { root: ROOT, repositories: [], complete: false, limit: 'entries', entries: 1, directories: 1, warnings: [{ code: 'io', count: 2 }] };
  f.methods.discoverRepositories.mockResolvedValueOnce(data); await f.emit(RepositoryOpenDialog, 'onRequest', { mode: 'directory', path: ROOT, depth: 2 }); await settle();
  const status = find(f.root, '.scan-status'), toggle = find(status, 'button'); expect(status.textContent).toContain('Partial scan.');
  expect(toggle.props['aria-expanded']).toBe(true); await click(toggle); initI18n('zh-CN', []); await settle();
  expect(status.textContent).toContain('扫描未完成'); expect(toggle.props['aria-expanded']).toBe(false); expect(status.textContent).toContain('文件系统条目');
  expect(f.root.querySelectorAll('.repository-row').length).toBe(0); expect(f.methods.openRepository).not.toHaveBeenCalled();
  expect(f.methods.discoverRepositories).toHaveBeenCalledOnce();
});

it('cancels superseded local previews, ignores a late side and re-reads the same status on explicit refresh', async () => {
  const f = mount(); await settle(); await open(f); await click(withProp(f.root, 'aria-label', 'Toggle local changes'));
  const stale = deferred<DiffResult>(), side = deferred<DiffResult>();
  f.methods.diff.mockReturnValueOnce(stale.promise); f.host.fileContent = vi.fn<NonNullable<Host['fileContent']>>().mockReturnValueOnce(side.promise);
  await click(find(row(f, 'staged', 'src/partial.ts'), '.ch-file-open'));
  const file = find(row(f, 'unstaged', 'src/partial.ts'), '.ch-file-open'); await click(file);
  expect(f.methods.cancel).toHaveBeenCalledWith(f.methods.diff.mock.calls[0][0].requestId);
  stale.resolve({ ...patch, patch: patch.patch.replace('fixture after', 'obsolete content') }); await settle();
  expect(find(f.root, '.dp-viewport').textContent).toContain('fixture after'); expect(f.root.textContent).not.toContain('obsolete content');
  const mode = find(find(f.root, '.dp-toolbar'), 'select'); mode.value = 'new'; fire(mode, 'change'); await settle();
  expect(f.host.fileContent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: 'WORKTREE' }), 'new');
  await click(find(row(f, 'untracked', 'new.txt'), '.ch-file-open')); side.resolve({ ...patch, newContent: 'obsolete side' }); await settle();
  expect(f.root.textContent).not.toContain('obsolete side'); expect(f.methods.diff).toHaveBeenCalledTimes(3);
  await click(withProp(f.root, 'aria-label', 'Refresh current repository'));
  expect(f.methods.diff).toHaveBeenCalledTimes(4); expect(f.methods.diff.mock.calls.at(-1)![0]).toMatchObject({ path: 'new.txt', base: 'ROOT', target: 'WORKTREE' });
  expect(f.methods.commitDetail).not.toHaveBeenCalled(); expect(f.methods.action).not.toHaveBeenCalled();
});

it('keeps repository row identity, scroll and action isolation when refreshing or localizing the active tree', async () => {
  const f = mount(controlledFakeHost(sidebarState())); await settle(); await f.emit(RepositorySidebar, 'onSelect', A); await settle();
  const tree = find(f.root, '.tree-scroll'), item = withProp(tree, 'data-repository-path', A), refresh = find(item, '.refresh-button');
  const branch = find(item, '.branch-button'), label = branch.props['aria-label']; tree.scrollTop = 45;
  expect(item.props['aria-current']).toBe('true'); expect(label).toContain('alpha-main');
  await click(refresh); initI18n('zh-CN', []); await settle();
  expect(withProp(tree, 'data-repository-path', A) === item).toBe(true); expect(find(item, '.branch-button') === branch).toBe(true);
  expect(branch.props['aria-label']).not.toBe(label); expect(branch.props['aria-label']).toContain('alpha-main'); expect(tree.scrollTop).toBe(45);
  expect(f.methods.snapshot).toHaveBeenCalledTimes(2); expect(f.methods.openRepository).toHaveBeenCalledOnce();
  expect(localColumn(f).style.display).toBe('none'); expect(f.methods.action).not.toHaveBeenCalled();
});

it('first branch picker open uses the repository supplied in the same Vue update and never writes on dismissal', async () => {
  const f = mount(controlledFakeHost(sidebarState())); await settle();
  await f.emit(RepositorySidebar, 'onSelect', A); await settle();
  const trigger = find(withProp(f.root, 'data-repository-path', A), '.branch-button');
  await click(trigger); await settle();
  const picker = find(f.root, '.branch-picker');
  expect(find(picker, '.ref-option').textContent).toContain('alpha-main');
  await click(find(picker, '.icon-button')); await settle();
  expect(f.root.querySelector('.branch-picker')).toBeNull();
  expect(f.methods.action).not.toHaveBeenCalled(); expect(f.methods.trustRepository).not.toHaveBeenCalled();
});

it('does not announce a cancelled scan on direct open, including after a scan error', async () => {
  const f = mount(); await settle(); await open(f);
  expect(f.root.querySelector('.scan-status')).toBeNull();
  f.methods.discoverRepositories.mockRejectedValueOnce({ code: 'SCAN_FAILED', message: 'scan failure' });
  await f.emit(RepositoryOpenDialog, 'onRequest', { mode: 'directory', path: ROOT, depth: 1 }); await settle();
  expect(find(f.root, '.scan-status').textContent).toContain('scan failure');
  await open(f, B); expect(f.root.querySelector('.scan-status')).toBeNull();
  expect(f.methods.discoverRepositories).toHaveBeenCalledOnce();
});
