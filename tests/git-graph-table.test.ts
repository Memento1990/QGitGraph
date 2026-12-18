import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compileScript, compileTemplate, parse, registerTS } from '@vue/compiler-sfc';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Vue from 'vue';
import { createRenderer, h, nextTick, shallowReactive, shallowRef, ssrContextKey, type Component } from 'vue';
import HistoryPanel from '../src/components/HistoryPanel.vue';
import SizeHandle from '../src/components/SizeHandle.vue';
import { initI18n } from '../src/lib/i18n';
import { HistoryLayoutCache } from '../src/lib/performance-models';
import { DEFAULT_SETTINGS, type AppSettings, type ChangedFile, type Commit, type GitRef, type WorkingState } from '../src/shared/protocol';

// Vitest uses SSR templates in node. Keep the actual SFC setup and compile the client
// templates, as in vue-app-integration.test.ts, to dispatch events through Vue.
registerTS(() => ts);
function client(component: Component, path: string) {
  const filename = fileURLToPath(new URL(path, import.meta.url));
  const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename });
  const script = compileScript(descriptor, { id: filename, fs: { fileExists: existsSync, readFile: file => readFileSync(file, 'utf8') } });
  const result = compileTemplate({ filename, id: filename, source: descriptor.template!.content, compilerOptions: { bindingMetadata: script.bindings, mode: 'function' } });
  if (result.errors.length) throw new Error(String(result.errors[0]));
  const target = component as { render?: unknown; ssrRender?: unknown };
  target.render = new Function('Vue', ts.transpileModule(result.code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText)(Vue);
  delete target.ssrRender;
}
for (const [path, component] of Object.entries(import.meta.glob('../src/components/ui/**/*.vue', { eager: true, import: 'default' }))) client(component as Component, path);
client(HistoryPanel, '../src/components/HistoryPanel.vue');
client(SizeHandle, '../src/components/SizeHandle.vue');

class ElementNode {
  props: Record<string, any> = {};
  parent: ElementNode | null = null;
  children: ElementNode[] = [];
  value = ''; scrollTop = 0; scrollLeft = 0; clientHeight = 500; clientWidth = 1100;
  constructor(readonly type: string, public text = '') {}
  get content(): string { return this.text + this.children.filter(child => child.type !== '#comment').map(child => child.content).join(''); }
  get nodes(): ElementNode[] { return [this, ...this.children.flatMap(child => child.nodes)]; }
  addEventListener() {}
  getRootNode() { return globalThis.document; }
  focus = vi.fn();
  closest(selector: string) { return selector.split(',').includes(this.type) ? this : null; }
  all(name: string) { return this.nodes.filter(node => String(node.props.class ?? '').split(/\s+/).includes(name)); }
  find(name: string) { const item = this.all(name)[0]; if (!item) throw Error(`Missing .${name}`); return item; }
  label(value: string) { const item = this.nodes.find(node => node.props['aria-label'] === value); if (!item) throw Error(`Missing ${value}`); return item; }
  async fire(name: string, extra: Record<string, unknown> = {}) {
    const event = { target: this, currentTarget: this, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra };
    for (let node: ElementNode | null = this; node; node = node.parent) {
      const handlers = node.props[`on${name}`];
      for (const handler of Array.isArray(handlers) ? handlers : handlers ? [handlers] : []) handler(event);
      if (event.stopPropagation.mock.calls.length) break;
    }
    await nextTick();
  }
}
const renderer = createRenderer<ElementNode, ElementNode>({
  createElement: type => new ElementNode(type), createText: text => new ElementNode('#text', text), createComment: text => new ElementNode('#comment', text),
  setText: (node, value) => { node.text = value; }, setElementText: (node, value) => { node.text = value; node.children = []; },
  patchProp: (node, key, _, value) => { node.props[key] = value; if (key === 'value') node.value = value; },
  parentNode: node => node.parent, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  insert(node, parent, anchor) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent; const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index < 0) parent.children.push(node); else parent.children.splice(index, 0, node);
  },
  remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); node.parent = null; },
});
const apps: { unmount(): void }[] = [];
beforeEach(() => { initI18n('en', []); vi.stubGlobal('Element', ElementNode); vi.stubGlobal('Document', class {}); vi.stubGlobal('ShadowRoot', class {}); vi.stubGlobal('document', { querySelector: () => null, removeEventListener: vi.fn() }); });
afterEach(() => { for (const app of apps.splice(0)) app.unmount(); vi.unstubAllGlobals(); });
const oid = (id: string) => id.repeat(40);
const commit = (id: string, patch: Partial<Commit> = {}): Commit => ({ oid: oid(id), parents: [], refs: [], subject: `Subject ${id}`, author: 'Writer', email: 'writer@example.test', authoredAt: 1704067200, committedAt: 1704240000, ...patch });
const file = (path: string, status: string): ChangedFile => ({ path, status, oldPath: null, staged: status === 'MM', unstaged: true, additions: null, deletions: null });
const working = (files: ChangedFile[], head: string | null = oid('b')): WorkingState => ({ files, head, branch: null, operation: null, conflicts: 0, ahead: 0, behind: 0 });
const settings = (patch: Partial<AppSettings> = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), ...patch });
function mount(extra: Record<string, unknown> = {}) {
  const root = new ElementNode('root'), panel = shallowRef<InstanceType<typeof HistoryPanel>>();
  const events = { onSelect: vi.fn(), onCompare: vi.fn(), onOpenWorking: vi.fn(), onQuery: vi.fn(), onPreferences: vi.fn(), onRefContext: vi.fn(), onContainment: vi.fn(), onContext: vi.fn() };
  const input = shallowReactive<Record<string, any>>({ commits: [commit('a'), commit('b')], settings: settings(), ...events, ...extra });
  const app = renderer.createApp({ render: () => h(HistoryPanel as Component, { ...input, ref: panel }) });
  app.provide(ssrContextKey, {}); app.mount(root); apps.push(app);
  return { root, panel, input, ...events };
}

describe('formal history graph and table', () => {
  it('connects a clickable worktree to the detached snapshot HEAD, not the first commit, and follows HEAD refreshes including unborn HEAD', async () => {
    const files = [file('partial', 'MM'), file('new', '??')];
    const f = mount({ head: oid('a'), working: working(files), selected: oid('a'), inlineDetails: true, inlineHeight: 200 });
    const button = f.root.find('hp-working'), rows = f.root.all('hp-row');
    expect(button.type).toBe('button'); expect(button.content).toContain('2 changed'); expect(button.content).toContain('1 untracked');
    expect(button.nodes.find(node => node.type === 'path')?.props['stroke-dasharray']).toBeTruthy();
    const lane = button.find('hp-node').props.cx;
    expect(button.find('hp-node').props.fill).toBe('var(--panel)');
    expect(rows[0].find('hp-node').props.cx).not.toBe(lane); expect(rows[1].find('hp-node').props.cx).toBe(lane);
    expect(rows[0].all('hp-head')).toHaveLength(0); expect(rows[1].find('hp-head').content).toBe('HEAD');
    expect(f.panel.value!.indexOf(oid('a'))).toBe(0); expect(rows[0].props.style.top).toBe('28px');
    expect(f.root.find('hp-inline-inspector').props.style.top).toBe('56px'); expect(rows[1].props.style.top).toBe('256px');
    await button.fire('Click', { ctrlKey: true }); expect(f.onOpenWorking).toHaveBeenCalledOnce();
    expect(f.onCompare).not.toHaveBeenCalled(); expect(f.onSelect).not.toHaveBeenCalled();
    f.input.working = working(files, oid('a')); f.input.settings = settings({ uncommittedStyle: 'filled', showUntracked: false }); await nextTick();
    expect(rows[0].find('hp-head').content).toBe('HEAD'); expect(rows[0].find('hp-node').props.cx).toBe(lane);
    expect(button.content).toContain('1 changed'); expect(button.content).not.toContain('untracked');
    expect(button.find('hp-node').props.fill).toBe(DEFAULT_SETTINGS.graphColors[0]);
    f.input.working = working(files, null); f.input.commits = []; await nextTick();
    expect(f.root.all('hp-head')).toHaveLength(0); expect(f.root.find('hp-working').nodes.some(node => node.type === 'path')).toBe(false);
    expect(f.root.all('hp-empty')).toHaveLength(0);
  });

  it('removes the reserved lane as well as the row when untracked files are hidden, without disturbing tracked submodules or the snapshot', async () => {
    const commits = [commit('a'), commit('b')], files = [file('one', '?'), file('two', '??')];
    const graph = new HistoryLayoutCache().prepare({ commits, visible: commits, topologyRevision: 1, workingHead: oid('b') });
    const f = mount({ commits, graph, working: working(files), head: oid('b') });
    const first = f.root.find('hp-row'), originalLane = f.root.find('hp-working').find('hp-node').props.cx;
    expect(first.find('hp-node').props.cx).not.toBe(originalLane);
    f.input.settings = settings({ showUntracked: false }); await nextTick();
    expect(f.root.all('hp-working')).toHaveLength(0); expect(first.props.style.top).toBe('0px');
    expect(first.find('hp-node').props.cx).toBe(originalLane); expect(files).toHaveLength(2);
    f.input.working = working([{ ...file('sub', ' M'), submodule: { commitChanged: false, modified: false, untracked: true } }]); await nextTick();
    expect(f.root.find('hp-working').content).toContain('1 changed');
    f.input.settings = settings({ showUncommitted: false }); await nextTick(); expect(f.root.all('hp-working')).toHaveLength(0);
    f.input.settings = settings(); f.input.working = working([]); await nextTick(); expect(f.root.all('hp-working')).toHaveLength(0);
    f.input.working = null; await nextTick(); expect(f.root.all('hp-working')).toHaveLength(0);
  });

  it('keeps hidden-ancestor projection when a search, filter or explicit scope excludes the worktree', async () => {
    const allCommits = [commit('a', { parents: [oid('c')] }), commit('c', { parents: [oid('b')] }), commit('b')];
    const commits = [allCommits[0], allCommits[2]];
    const graph = new HistoryLayoutCache().prepare({ commits: allCommits, visible: commits, topologyRevision: 1, workingHead: oid('b') });
    const f = mount({ commits, allCommits, graph, working: working([file('dirty', ' M')]) });
    for (const query of [{ search: 'subject' }, { filter: { author: 'Writer' } }, { scope: { kind: 'refs', refs: ['refs/heads/topic'] } }]) {
      f.input.query = query; await nextTick();
      expect(f.root.all('hp-working')).toHaveLength(0);
      const rows = f.root.all('hp-row');
      expect(rows[1].find('hp-node').props.cx).toBe(rows[0].find('hp-node').props.cx);
      expect(rows[1].find('hp-graph').nodes.some(node => node.type === 'path')).toBe(true);
    }
    f.input.query = { scope: { kind: 'head' } }; await nextTick(); expect(f.root.all('hp-working')).toHaveLength(1);
  });

  it('changes columns, date source, format and widths through narrow patches; sends sorting to the existing history query', async () => {
    const f = mount({ settings: settings({ dateFormat: 'iso-date' }) });
    await f.root.find('hp-display-toggle').fire('Click');
    for (const key of ['date', 'author', 'commit'] as const) {
      const checkbox = f.root.find('hp-display').nodes.find(node => node.props['data-column'] === key)!;
      expect(checkbox.props['aria-checked']).toBe(true); await checkbox.fire('Click'); expect(f.onPreferences).toHaveBeenLastCalledWith({ columns: { [key]: false } });
      f.input.settings = settings({ columns: { ...DEFAULT_SETTINGS.columns, [key]: false } }); await nextTick();
      expect(f.root.find('hp-row').all({ date: 'hp-time', author: 'hp-author', commit: 'hp-hash' }[key])).toHaveLength(0);
      expect(f.root.find('hp-columns').nodes.some(node => node.props['data-column'] === key)).toBe(false);
    }
    await f.root.label('Date source').fire('Change', { target: { value: 'committer' } }); expect(f.onPreferences).toHaveBeenLastCalledWith({ dateSource: 'committer' });
    await f.root.label('Date format').fire('Change', { target: { value: 'iso' } }); expect(f.onPreferences).toHaveBeenLastCalledWith({ dateFormat: 'iso' });
    f.input.settings = settings({ dateFormat: 'iso', dateSource: 'committer' }); await nextTick();
    expect(f.root.find('hp-time').content).toBe('2024-01-03 00:00:00');
    await f.root.label('Resize graph').fire('Keydown', { key: 'ArrowRight' });
    expect(f.onPreferences).toHaveBeenLastCalledWith({ columnWidths: { graph: DEFAULT_SETTINGS.columnWidths.graph + 8 } });
    expect(f.onQuery).not.toHaveBeenCalled(); await f.root.label('History order').fire('Change', { target: { value: 'author-date' } });
    expect(f.onQuery).toHaveBeenCalledExactlyOnceWith({ order: 'author-date' });
  });

  it('groups only matching visible upstream labels, keeps independent reference menus and opens actual containment for the selected OID', async () => {
    const ref = (kind: GitRef['kind'], name: string, upstream: string | null = null): GitRef => ({ name, fullName: `refs/${kind === 'branch' ? 'heads' : `${kind}s`}/${name}`, kind, upstream, current: false, oid: oid('a'), subject: '' });
    const refs = [ref('branch', 'topic', 'origin/topic'), ref('remote', 'origin/topic'), ref('remote', 'origin/HEAD'), ref('tag', 'v1'), ref('stash', 'stash@{0}')];
    const f = mount({ commits: [commit('a', { refs }), commit('b')], selected: oid('b'), settings: settings({ labelAlignment: 'right' }) });
    const group = f.root.find('hp-combined'); expect(group.all('hp-ref').map(node => node.content)).toEqual(['topic', 'origin/topic']);
    expect(f.root.find('hp-message').props.class).toContain('labels-right'); expect(f.root.all('hp-ref')).toHaveLength(4);
    await group.all('hp-ref')[1].fire('Keydown', { key: 'ArrowDown' });
    expect(f.onRefContext).toHaveBeenCalledWith(expect.objectContaining({ ref: refs[1] })); expect(f.onSelect).not.toHaveBeenCalled();
    await f.root.find('hp-containment').fire('Click'); expect(f.onContainment).toHaveBeenCalledExactlyOnceWith(oid('b'));
    await f.root.find('hp-list').fire('Keydown', { key: 'F10', shiftKey: true });
    expect(f.onContext).toHaveBeenCalledWith(expect.objectContaining({ commit: expect.objectContaining({ oid: oid('b') }) }));
    f.input.settings = settings({ showRemoteHeads: true, combineLabels: false, showTags: false, showStashes: false, labelAlignment: 'branches' }); await nextTick();
    expect(f.root.all('hp-ref').map(node => node.content)).toEqual(['topic', 'origin/topic', 'origin/HEAD']);
    expect(f.root.all('hp-combined')).toHaveLength(0); expect(f.root.find('hp-message').props.class).toContain('labels-branches');
    f.input.settings = settings({ showRemotes: false }); await nextTick(); expect(f.root.all('hp-ref').map(node => node.content)).toEqual(['topic', 'v1', 'stash@{0}']);
  });

  it('renders semantic merge, stash, non-ancestor and HEAD marks, and virtualizes with a worktree without changing commit navigation', async () => {
    const commits = [commit('a', { parents: [oid('b'), oid('c')] }), commit('b', { nodeKind: 'stash', inHead: false }), commit('c'),
      ...Array.from({ length: 200 }, (_, i) => commit('d', { oid: i.toString(16).padStart(40, '0') }))];
    const f = mount({ commits, working: working([file('dirty', ' M')], oid('a')), settings: settings({ muteNonAncestors: true, graphColors: ['#123456'], graphStyle: 'angular' }) });
    const rows = f.root.all('hp-row'); expect(rows.length).toBeLessThan(40);
    expect(rows[0].find('hp-node').props.fill).toBe('var(--panel)'); expect(rows[0].find('hp-head-ring').props.stroke).toBe('#123456');
    expect(rows[0].find('hp-graph').props.style.opacity).toBe(0.65); expect(rows[1].find('hp-graph').props.style.opacity).toBe(0.35);
    expect(rows[1].find('hp-node').type).toBe('polygon');
    const list = f.root.find('hp-list'); await list.fire('Keydown', { key: 'End' });
    expect(f.onSelect).toHaveBeenCalledWith(commits.at(-1), true); expect(f.root.all('hp-working')).toHaveLength(0);
    expect(list.scrollTop).toBe((commits.length + 1) * 28 - list.clientHeight); expect(f.root.all('hp-row').length).toBeLessThan(40);
  });
});
