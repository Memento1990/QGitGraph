import type { AppSettings, DiffQuery, DiffResult, Host, Repository, WorkingState } from '../shared/protocol';
import { errorText, numberText } from '../lib/format';
import {
  groupLocalChanges, localChangesLayout, localChangesWindow, localDiffQuery, localFileLabel, localFileStatus,
  LOCAL_VIRTUAL_THRESHOLD,
  type LocalChangeEntry, type LocalChangeGroup, type LocalChangeLayout, type LocalChangeLayoutRow, type LocalChangesGroup, type LocalChangesPosition,
} from '../lib/local-changes';
import { Requests } from '../lib/state';
import { m } from '../i18n/local-changes';
import { m as history } from '../i18n/history';
import { button, contextMenu, disposeBindings, el, empty, loading, resizer, setAttribute, setText } from './dom';
import { DiffView, type LoadedContent } from './diff-view';
import { icon } from './icons';
import './local-changes.css';

export type { LocalChangesPosition } from '../lib/local-changes';
export interface LocalChangesContext {
  repo: Repository | null; working: WorkingState | null; settings: AppSettings;
  busy: boolean; loading: boolean; error?: unknown; listSize?: number; generation?: number;
}
export interface LocalChangesCallbacks {
  context: () => LocalChangesContext;
  error: (error: unknown) => void; copy: (text: string) => void;
  position: (next: LocalChangesPosition) => void; close: () => void;
  listSize?: (next: number, final: boolean) => void;
  settings?: (patch: Partial<AppSettings>) => void; changed?: () => void;
}
interface RowElement {
  element: HTMLDivElement; item: LocalChangeLayoutRow;
  state?: HTMLSpanElement; name?: HTMLSpanElement; directory?: HTMLSpanElement;
  toggle?: HTMLButtonElement; count?: HTMLSpanElement;
}
interface PlacementViewport {
  repoId: string; ownerGeneration?: number; filesTop: number; filesLeft: number; frames: number;
}
type DiffStatus = 'idle' | 'loading' | 'ready' | 'error' | 'cancelled';
let paneSequence = 0;

/** Independent working-tree surface. It never writes through Host or changes a history selection. */
export class LocalChangesPane {
  readonly element = el('section', 'local-changes local-changes-pane local-panel');
  /** The repository sidebar and workspace share this list node. */
  readonly listElement = el('section', 'local-changes-list-surface');
  /** The preview is independent of the list surface and may be mounted separately by the owner. */
  readonly previewElement = el('section', 'local-changes-preview');
  private readonly id = `local-changes-${++paneSequence}`;
  private readonly headingTitle = el('strong', 'local-changes-title', m('title'));
  private readonly headingCount = el('span', 'local-changes-count count-badge');
  private readonly listNotice = el('div', 'local-changes-notice');
  private readonly viewport = el('div', 'local-changes-files local-file-list');
  private readonly rowsElement = el('div', 'local-changes-rows');
  private readonly placeholder = el('div', 'local-changes-empty');
  private readonly previewPath = el('span', 'local-changes-preview-path mono');
  private readonly previewState = el('span', 'local-changes-file-state file-state');
  private readonly previewScope = el('span', 'local-changes-preview-scope diff-scope-tag');
  private readonly diffContainer = el('div', 'local-changes-diff-container');
  private readonly moveButton: HTMLButtonElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly splitter: HTMLElement;
  private readonly diffView: DiffView;
  private readonly requests: Requests;
  private readonly rows = new Map<string, RowElement>();
  private readonly collapsed = new Set<LocalChangeGroup>();
  private readonly observer: ResizeObserver;
  private groups: LocalChangesGroup[] = groupLocalChanges(null);
  private entries = new Map<string, LocalChangeEntry>();
  private layout: LocalChangeLayout = { rows: [], height: 0, files: 0 };
  private rowPositions = new Map<string, number>();
  private filePositions = new Map<string, number>();
  private groupPositions: number[] = [];
  private placement: LocalChangesPosition = 'workspace';
  private listSize = 225;
  private repoId = '';
  private working: WorkingState | null | undefined;
  private repoHead: string | null = null;
  private encoding = '';
  private generation = 0;
  private ownerGeneration: number | undefined;
  private viewVersion = 0;
  private contentVersion = 0;
  private selectedKey: string | null = null;
  private activeKey: string | null = null;
  private diffKey = '';
  private diffStatus: DiffStatus = 'idle';
  private diffPending: Promise<void> | null = null;
  private result: DiffResult | null = null;
  private sideContents: Partial<Record<'old' | 'new', LoadedContent>> = {};
  private contentPending: { side: 'old' | 'new'; promise: Promise<LoadedContent> } | null = null;
  private localDiffView: AppSettings['diffView'] | undefined;
  private placementViewport: PlacementViewport | null = null;
  private placementFrame = 0;
  private frame = 0;
  private nextRowId = 0;
  private destroyed = false;

  constructor(private readonly host: Pick<Host, 'cancel' | 'diff' | 'diffPatch' | 'fileContent' | 'openEditor' | 'openSnapshot' | 'externalDiff'>, private readonly callbacks: LocalChangesCallbacks) {
    this.requests = new Requests(requestId => host.cancel(requestId));
    setAttribute(this.element, 'aria-label', m('title')); setAttribute(this.listElement, 'aria-label', m('title')); setAttribute(this.previewElement, 'aria-label', m('previewTitle'));
    this.moveButton = button(m('moveSidebar'), () => {
      if (!this.destroyed) callbacks.position(this.placement === 'workspace' ? 'sidebar' : 'workspace');
    }, 'sidebar', '', true);
    this.moveButton.dataset.action = 'move-local-changes';
    const close = button(m('close'), () => { if (!this.destroyed) callbacks.close(); }, 'close', '', true); close.dataset.action = 'close-local-changes';
    const header = el('header', 'local-changes-heading panel-heading', icon('file'), this.headingTitle, this.headingCount, el('span', 'spacer'), this.moveButton, close);
    const cancelRestore = (): void => this.cancelPlacement();
    this.viewport.addEventListener('pointerdown', cancelRestore);
    this.viewport.addEventListener('wheel', cancelRestore, { passive: true });
    this.viewport.addEventListener('keydown', cancelRestore);
    this.listNotice.hidden = true; this.listNotice.setAttribute('role', 'status'); this.listNotice.setAttribute('aria-live', 'polite');
    this.viewport.tabIndex = 0; this.viewport.setAttribute('role', 'tree'); setAttribute(this.viewport, 'aria-label', m('fileList')); setAttribute(this.viewport, 'title', m('keyboardHint'));
    this.viewport.addEventListener('keydown', event => this.listKeydown(event));
    this.viewport.addEventListener('scroll', () => { this.scheduleRows(); this.callbacks.changed?.(); });
    this.viewport.append(this.rowsElement, this.placeholder); this.listElement.append(this.listNotice, this.viewport);
    this.copyButton = button(m('copyPath'), () => { const entry = this.currentEntry(); if (entry) callbacks.copy(entry.file.path); }, 'copy', '', true);
    this.copyButton.dataset.action = 'copy-local-file-path'; this.copyButton.hidden = true;
    const previewHeading = el('header', 'local-changes-diff-heading local-diff-heading', this.previewState, this.previewPath, el('span', 'spacer'), this.previewScope, this.copyButton);
    setAttribute(previewHeading, 'aria-label', m('selectedPath'));
    this.diffView = new DiffView(view => {
      if (this.callbacks.settings) this.callbacks.settings({ diffView: view }); else this.localDiffView = view;
      if (this.result && this.diffStatus === 'ready') this.diffView.set(this.result, this.diffSettings(), false);
      this.callbacks.changed?.();
    }, text => callbacks.copy(text));
    this.diffView.element.addEventListener('scroll', () => this.callbacks.changed?.(), true);
    this.previewElement.append(previewHeading, this.diffContainer);
    this.splitter = resizer('horizontal', () => this.listSize, (next, final) => {
      this.listSize = next; this.applyListSize(); this.callbacks.listSize?.(next, final); this.callbacks.changed?.();
    }, 70, () => Math.min(500, Math.max(140, this.element.clientHeight - 150)), false, m('resizeList'));
    this.splitter.classList.add('local-changes-list-resizer'); this.splitter.dataset.action = 'resize-local-file-list';
    this.element.append(header, this.listElement, this.splitter, this.previewElement);
    this.observer = new ResizeObserver(() => {
      this.restorePlacement(); this.schedulePlacement(); this.scheduleRows();
    });
    this.observer.observe(this.viewport);
    this.applyListSize(); this.applyPlacement(); this.renderEmptyPreview();
  }

  /** New real snapshots invalidate local previews, even when paths/counts are unchanged. No mutable diff cache exists. */
  update(force = false): void {
    if (this.destroyed) return;
    const context = this.callbacks.context(), repo = context.repo;
    const nextRepo = repo?.id ?? '', repoChanged = this.repoId !== nextRepo;
    const ownerChanged = repoChanged || this.ownerGeneration !== context.generation;
    const snapshotChanged = force || ownerChanged || this.working !== context.working || this.repoHead !== (repo?.head ?? null);
    const queryChanged = this.encoding !== context.settings.encoding;
    if (ownerChanged) this.cancelPlacement();
    if (repoChanged) {
      this.repoId = nextRepo; this.selectedKey = null; this.activeKey = null; this.collapsed.clear();
      this.viewport.scrollTop = 0; this.viewport.scrollLeft = 0;
    }
    // Workspace visibility belongs to the owner; update() must not reopen a closed panel.
    this.listElement.hidden = false; this.previewElement.hidden = false;
    this.element.dataset.repo = nextRepo; this.listElement.dataset.repo = nextRepo; this.previewElement.dataset.repo = nextRepo;
    this.working = context.working; this.repoHead = repo?.head ?? null; this.encoding = context.settings.encoding; this.ownerGeneration = context.generation;
    if (typeof context.listSize === 'number' && Number.isFinite(context.listSize)) this.listSize = Math.max(70, Math.min(500, context.listSize));
    this.applyListSize();
    if (snapshotChanged) {
      const selectedPath = this.currentEntry()?.file.path;
      this.generation++;
      this.groups = groupLocalChanges(repo && !repo.bare ? context.working : null);
      this.entries = new Map(this.groups.flatMap(group => group.entries.map(entry => [entry.key, entry] as const)));
      if (!this.selectedKey || !this.entries.has(this.selectedKey)) {
        const counterpart = selectedPath ? this.groups.flatMap(group => group.entries).find(entry => entry.file.path === selectedPath) : undefined;
        this.selectedKey = counterpart?.key ?? this.groups[1].entries[0]?.key ?? this.groups[0].entries[0]?.key ?? this.groups[2].entries[0]?.key ?? null;
      }
      if (!this.activeKey || !this.entries.has(this.activeKey) && !this.layout.rows.some(row => row.key === this.activeKey && !row.entry)) this.activeKey = this.selectedKey;
      this.prepareLayout();
    }
    this.updatePresentation(); this.renderRows(); this.renderPreviewHeading();
    const selected = this.currentEntry();
    if (!repo || repo.bare || !selected) { this.resetDiff(); this.renderEmptyPreview(); return; }
    if (snapshotChanged || queryChanged || force || this.diffStatus === 'idle') void this.selectEntry(selected, true);
    else if (this.result && this.diffStatus === 'ready') this.diffView.set(this.result, this.diffSettings(), false);
  }

  /** Presentation-only localization: DOM bindings update in place, without requests or focus changes. */
  updateLocale(): void { if (!this.destroyed) this.diffView.updateLocale(); }
  /** Does not invoke position(): the owner calls this after applying its placement state. */
  setPlacement(position: LocalChangesPosition, mount?: HTMLElement): void {
    if (this.destroyed) return;
    const focus = document.activeElement as HTMLElement | null, ownsFocus = Boolean(focus && this.listElement.contains(focus));
    const target = mount ?? (position === 'workspace' ? this.element : undefined);
    const moving = position !== this.placement || Boolean(target && this.listElement.parentElement !== target);
    if (moving) {
      this.restorePlacement();
      this.placementViewport ??= {
        repoId: this.repoId, ownerGeneration: this.ownerGeneration,
        filesTop: this.viewport.scrollTop, filesLeft: this.viewport.scrollLeft, frames: 2,
      };
    }
    this.placement = position; this.applyPlacement();
    if (target && this.listElement.parentElement !== target) {
      if (target === this.element) target.insertBefore(this.listElement, this.splitter); else target.append(this.listElement);
    }
    if (ownsFocus && focus?.isConnected && document.activeElement !== focus) focus.focus({ preventScroll: true });
    this.restorePlacement();
    if (moving) {
      const captured = this.placementViewport;
      // The owner mounts the list in the tree after this method returns.
      queueMicrotask(() => { if (captured && this.placementViewport === captured) this.restorePlacement(); });
      this.schedulePlacement();
    }
    this.scheduleRows();
  }

  clear(): void {
    if (this.destroyed) return;
    this.cancelPlacement(); this.generation++; this.requests.cancelAll(); this.resetDiff(); this.repoId = ''; this.working = undefined;
    this.groups = groupLocalChanges(null); this.entries.clear(); this.selectedKey = null; this.activeKey = null; this.collapsed.clear(); this.prepareLayout(); this.renderRows();
    this.element.hidden = true; this.listElement.hidden = true; this.previewElement.hidden = true;
  }
  dispose(): void {
    if (this.destroyed) return;
    this.destroyed = true; this.cancelPlacement(); this.generation++; this.viewVersion++; this.requests.cancelAll(); this.observer.disconnect(); cancelAnimationFrame(this.frame);
    this.diffView.destroy(); this.rows.clear(); this.entries.clear(); this.sideContents = {}; this.contentPending = null; this.diffPending = null; this.result = null;
    disposeBindings(this.listElement); disposeBindings(this.previewElement); disposeBindings(this.element);
    this.listElement.remove(); this.previewElement.remove(); this.element.remove();
  }
  destroy(): void { this.dispose(); }

  private cancelPlacement(): void {
    this.placementViewport = null; cancelAnimationFrame(this.placementFrame); this.placementFrame = 0;
  }
  private restorePlacement(): void {
    const saved = this.placementViewport; if (!saved) return;
    const context = this.callbacks.context();
    if (this.destroyed || this.repoId !== saved.repoId || context.repo?.id !== saved.repoId || context.generation !== saved.ownerGeneration) { this.cancelPlacement(); return; }
    this.viewport.scrollTop = saved.filesTop; this.viewport.scrollLeft = saved.filesLeft;
  }
  private schedulePlacement(): void {
    if (this.destroyed || !this.placementViewport || this.placementFrame) return;
    this.placementFrame = requestAnimationFrame(() => {
      this.placementFrame = 0;
      const saved = this.placementViewport; if (!saved) return;
      this.restorePlacement();
      if (this.placementViewport !== saved) return;
      if (--saved.frames > 0) this.schedulePlacement();
      else this.placementViewport = null;
    });
  }
  private applyPlacement(): void {
    for (const element of [this.element, this.listElement, this.previewElement]) element.dataset.placement = this.placement;
    this.splitter.hidden = this.placement === 'sidebar';
    setText(this.headingTitle, this.placement === 'sidebar' ? m('previewTitle') : m('title'));
    setAttribute(this.moveButton, 'title', this.placement === 'workspace' ? m('moveSidebar') : m('moveWorkspace'));
    setAttribute(this.moveButton, 'aria-label', this.placement === 'workspace' ? m('moveSidebar') : m('moveWorkspace'));
  }
  private applyListSize(): void {
    this.listElement.style.setProperty('--local-list-size', `${this.listSize}px`);
    this.element.style.setProperty('--local-list-size', `${this.listSize}px`);
    this.splitter?.setAttribute('aria-valuenow', String(Math.round(this.listSize)));
  }
  private updatePresentation(): void {
    const context = this.callbacks.context(), repo = context.repo;
    this.headingCount.hidden = !repo || repo.bare || !context.working;
    if (!this.headingCount.hidden) { setText(this.headingCount, numberText(context.working!.files.length)); setAttribute(this.headingCount, 'title', m('changed', { count: numberText(context.working!.files.length) })); }
    this.viewport.setAttribute('aria-busy', String(context.loading)); this.element.dataset.busy = String(context.busy);
    this.listNotice.hidden = !context.loading && !context.error;
    if (context.error) setText(this.listNotice, m('stale'));
    else if (context.loading) setText(this.listNotice, context.working ? m('refreshing') : m('loading'));
    this.placeholder.hidden = this.layout.files > 0;
    if (!this.placeholder.hidden) {
      const [title, hint] = this.emptyLabels();
      this.placeholder.replaceChildren(empty(title, hint));
      if (context.error) this.placeholder.append(el('pre', 'local-changes-raw-error', errorText(context.error)));
    }
  }
  private emptyLabels(): [Parameters<typeof empty>[0], Parameters<typeof empty>[1]] {
    const context = this.callbacks.context();
    if (!context.repo) return [m('noRepository'), m('chooseRepository')];
    if (context.repo.bare) return [m('bare'), m('bareHint')];
    if (context.error) return [m('failed'), m('stale')];
    if (context.loading) return [context.working ? m('refreshing') : m('loading'), undefined];
    if (!context.working) return [m('unknown'), m('unknownHint')];
    return [m('clean'), m('cleanHint')];
  }
  private prepareLayout(): void {
    if (this.activeKey && !this.entries.has(this.activeKey) && !this.activeKey.startsWith('group:')) this.activeKey = this.selectedKey;
    this.layout = localChangesLayout(this.groups, this.collapsed);
    this.rowPositions = new Map(this.layout.rows.map((row, index) => [row.key, index]));
    this.filePositions = new Map(this.groups.flatMap(group => group.entries.map((entry, index) => [entry.key, index + 1] as const)));
    this.groupPositions = this.layout.rows.flatMap((row, index) => row.entry ? [] : [index]);
    if (this.activeKey && !this.rowPositions.has(this.activeKey)) {
      const group = this.entries.get(this.activeKey)?.group; this.activeKey = group ? `group:${group}` : this.selectedKey;
    }
  }
  private scheduleRows(): void { if (!this.destroyed && !this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.renderRows(); }); }
  private renderRows(): void {
    if (this.destroyed) return;
    const virtual = this.layout.files >= LOCAL_VIRTUAL_THRESHOLD;
    this.viewport.classList.toggle('is-virtual', virtual); this.rowsElement.style.height = `${this.layout.height}px`;
    const range = virtual ? localChangesWindow(this.layout.rows, this.viewport.scrollTop, this.viewport.clientHeight || this.listSize) : { first: 0, last: this.layout.rows.length };
    const indexes = new Set<number>(); for (let index = range.first; index < range.last; index++) indexes.add(index);
    const active = this.activeKey ? this.rowPositions.get(this.activeKey) : undefined; if (active !== undefined) indexes.add(active);
    const focused = document.activeElement as HTMLElement | null;
    for (const row of this.rows.values()) if (focused && row.element.contains(focused)) { const index = this.rowPositions.get(row.item.key); if (index !== undefined) indexes.add(index); }
    // Keep the current group heading visible in a virtual window, without mounting its whole group.
    if (virtual) for (const index of this.groupPositions) {
      const row = this.layout.rows[index]; if (row.top <= this.viewport.scrollTop && row.end > this.viewport.scrollTop) { indexes.add(index); break; }
    }
    const items = [...indexes].sort((a, b) => a - b).map(index => this.layout.rows[index]);
    const wanted = new Set(items.map(item => item.key));
    for (const [key, row] of this.rows) if (!wanted.has(key)) { disposeBindings(row.element); row.element.remove(); this.rows.delete(key); }
    for (let index = 0; index < items.length; index++) {
      const item = items[index]; let row = this.rows.get(item.key);
      if (!row) { row = this.createRow(item); this.rows.set(item.key, row); }
      row.item = item; this.updateRow(row, virtual);
      if (this.rowsElement.children[index] !== row.element) this.rowsElement.insertBefore(row.element, this.rowsElement.children[index] ?? null);
    }
    const activeRow = this.activeKey ? this.rows.get(this.activeKey) : undefined;
    if (activeRow) this.viewport.setAttribute('aria-activedescendant', activeRow.element.id); else this.viewport.removeAttribute('aria-activedescendant');
    if (focused && focused !== document.activeElement && focused.isConnected) focused.focus({ preventScroll: true });
  }
  private createRow(item: LocalChangeLayoutRow): RowElement {
    const element = el('div', item.entry ? 'local-changes-file changed-file' : 'local-changes-group change-group-heading');
    element.id = `${this.id}-row-${++this.nextRowId}`; element.setAttribute('role', 'treeitem'); element.tabIndex = -1;
    const row: RowElement = { element, item };
    element.dataset.group = item.group; element.dataset.fileGroup = item.group;
    if (item.entry) {
      row.state = el('span', 'local-changes-file-state file-state'); row.state.setAttribute('aria-hidden', 'true');
      row.name = el('span', 'local-changes-file-name file-name'); row.directory = el('span', 'local-changes-file-directory file-directory');
      element.append(row.state, row.name, row.directory);
      element.addEventListener('contextmenu', event => {
        event.preventDefault(); event.stopPropagation();
        if (row.item.entry) this.fileMenu(row.item.entry, event.clientX, event.clientY);
      });
      element.addEventListener('click', event => {
        if (this.destroyed || event.button > 0 || (event.target as Element).closest('button')) return;
        this.activeKey = row.item.key; this.viewport.focus({ preventScroll: true }); if (row.item.entry) void this.selectEntry(row.item.entry);
      });
    } else {
      row.toggle = button(m('collapseGroup', { group: m(item.group) }), () => this.toggleGroup(row.item.group), 'down', 'local-changes-group-toggle', true);
      row.name = el('strong'); row.count = el('span', 'local-changes-count count-badge');
      element.append(row.toggle, row.name, row.count);
      element.addEventListener('click', event => { if (!this.destroyed && !(event.target as Element).closest('button')) this.toggleGroup(row.item.group); });
    }
    return row;
  }
  private updateRow(row: RowElement, virtual: boolean): void {
    const { item, element } = row;
    element.style.position = 'absolute'; element.style.height = `${item.height}px`;
    const pinnedTop = virtual && !item.entry ? Math.max(item.top, Math.min(this.viewport.scrollTop, item.end - item.height)) : item.top;
    element.style.top = `${pinnedTop}px`;
    if (item.entry) {
      const file = item.entry.file, slash = file.path.lastIndexOf('/'), status = localFileStatus(item.entry);
      element.dataset.path = file.path; element.dataset.file = file.path;
      element.classList.toggle('selected', this.selectedKey === item.key); element.setAttribute('aria-selected', String(this.selectedKey === item.key));
      element.setAttribute('aria-level', '2'); element.setAttribute('aria-setsize', String(item.count));
      element.setAttribute('aria-posinset', String(this.filePositions.get(item.key) ?? 1));
      setAttribute(element, 'aria-label', m('filePreview', { path: file.path, group: m(item.group) }));
      setAttribute(element, 'title', m('filePreview', { path: localFileLabel(item.entry), group: m(item.group === 'staged' ? 'scopeStaged' : item.group === 'unstaged' ? 'scopeUnstaged' : 'scopeUntracked') }));
      setText(row.state!, status); row.state!.classList.toggle('added', status === 'A' || item.group === 'untracked'); row.state!.classList.toggle('deleted', status === 'D');
      setText(row.name!, file.path.slice(slash + 1)); setText(row.directory!, slash >= 0 ? file.path.slice(0, slash) : '');
    } else {
      const expanded = !this.collapsed.has(item.group); element.setAttribute('aria-expanded', String(expanded)); element.setAttribute('aria-level', '1');
      setText(row.name!, m(item.group)); setText(row.count!, numberText(item.count));
      setAttribute(row.toggle!, 'title', m(expanded ? 'collapseGroup' : 'expandGroup', { group: m(item.group) })); setAttribute(row.toggle!, 'aria-label', m(expanded ? 'collapseGroup' : 'expandGroup', { group: m(item.group) })); row.toggle!.setAttribute('aria-expanded', String(expanded));
      element.classList.toggle('is-collapsed', !expanded);
    }
  }
  private fileMenu(entry: LocalChangeEntry, x: number, y: number): void {
    const { repo, generation, working } = this.callbacks.context();
    if (this.destroyed || !repo || repo.id !== this.repoId || this.entries.get(entry.key) !== entry) return;
    const status = localFileStatus(entry);
    const open = async (kind: 'editor' | 'old' | 'new' | 'external'): Promise<void> => {
      const current = this.callbacks.context();
      if (this.destroyed || !current.repo?.trusted || current.repo.id !== repo.id || current.generation !== generation || current.working !== working || this.entries.get(entry.key) !== entry) return;
      const request = this.requests.begin('file-tool'), query = localDiffQuery(current.repo, entry, current.settings, request.id);
      try {
        if (kind === 'editor') await this.host.openEditor(repo.id, query.path);
        else if (kind === 'external') await this.host.externalDiff(query);
        else await this.host.openSnapshot(query, kind);
      } catch (error) { if (request.current()) this.callbacks.error(error); }
      finally { request.finish(); }
    };
    contextMenu([
      { label: history('files.openWorking'), icon: 'editor', dataAction: 'local-open-editor', disabled: !repo.trusted || status === 'D', action: () => void open('editor') },
      { label: history('files.openOld'), icon: 'file', disabled: !repo.trusted || status === 'A' || status === '?', action: () => void open('old') },
      { label: history('files.openNew'), icon: 'file', disabled: !repo.trusted || status === 'D', action: () => void open('new') },
      { label: history('files.externalDiff'), icon: 'external', dataAction: 'local-external-diff', disabled: !repo.trusted, action: () => void open('external') },
      { label: history('files.copyPath'), icon: 'copy', action: () => this.callbacks.copy(entry.file.path) },
    ], { x, y }, this.viewport);
  }
  private toggleGroup(group: LocalChangeGroup): void {
    if (this.destroyed) return;
    if (this.collapsed.has(group)) this.collapsed.delete(group); else this.collapsed.add(group);
    this.activeKey = `group:${group}`; this.prepareLayout(); this.renderRows(); this.callbacks.changed?.();
  }
  private listKeydown(event: KeyboardEvent): void {
    if (this.destroyed || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || (event.target as Element).closest('button,input,textarea,select')) return;
    let index = this.activeKey ? this.rowPositions.get(this.activeKey) ?? 0 : 0;
    const current = this.layout.rows[index]; if (!current) return;
    if (current.entry && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); event.stopPropagation(); const rect = this.rows.get(current.key)?.element.getBoundingClientRect();
      if (rect) this.fileMenu(current.entry, rect.left, rect.bottom);
      return;
    }
    if (event.key === 'ArrowDown') index = Math.min(this.layout.rows.length - 1, index + 1);
    else if (event.key === 'ArrowUp') index = Math.max(0, index - 1);
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = this.layout.rows.length - 1;
    else if ((event.key === 'Enter' || event.key === ' ') && current.entry) { event.preventDefault(); event.stopPropagation(); void this.selectEntry(current.entry); return; }
    else if ((event.key === 'Enter' || event.key === ' ') && !current.entry) { event.preventDefault(); event.stopPropagation(); this.toggleGroup(current.group); return; }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); if (!current.entry && !this.collapsed.has(current.group)) this.toggleGroup(current.group); else { this.activeKey = `group:${current.group}`; this.revealActive(); } return; }
    else if (event.key === 'ArrowRight' && !current.entry) { event.preventDefault(); event.stopPropagation(); if (this.collapsed.has(current.group)) this.toggleGroup(current.group); else { this.activeKey = this.layout.rows[Math.min(index + 1, this.layout.rows.length - 1)].key; this.revealActive(); } return; }
    else return;
    event.preventDefault(); event.stopPropagation(); const next = this.layout.rows[index]; this.activeKey = next.key;
    if (next.entry) void this.selectEntry(next.entry); this.revealActive();
  }
  private revealActive(): void {
    const position = this.activeKey ? this.rowPositions.get(this.activeKey) : undefined, row = position === undefined ? undefined : this.layout.rows[position]; if (!row) return;
    if (row.top < this.viewport.scrollTop) this.viewport.scrollTop = row.top;
    else if (row.top + row.height > this.viewport.scrollTop + this.viewport.clientHeight) this.viewport.scrollTop = Math.max(0, row.top + row.height - this.viewport.clientHeight);
    this.renderRows();
  }
  private currentEntry(): LocalChangeEntry | undefined { return this.selectedKey ? this.entries.get(this.selectedKey) : undefined; }
  private diffSettings(): AppSettings { const settings = this.callbacks.context().settings; return this.localDiffView ? { ...settings, diffView: this.localDiffView } : settings; }
  private renderPreviewHeading(): void {
    const entry = this.currentEntry(); this.previewState.hidden = !entry; this.previewScope.hidden = !entry; this.copyButton.hidden = !entry;
    if (!entry) { setText(this.previewPath, m('chooseFile')); setText(this.previewState, ''); setText(this.previewScope, ''); this.previewPath.removeAttribute('title'); return; }
    const path = localFileLabel(entry);
    setText(this.previewPath, path); setAttribute(this.previewPath, 'title', path); setText(this.previewState, localFileStatus(entry));
    setText(this.previewScope, m(entry.group === 'staged' ? 'scopeStaged' : entry.group === 'unstaged' ? 'scopeUnstaged' : 'scopeUntracked'));
    this.previewElement.dataset.path = entry.file.path; this.previewElement.dataset.group = entry.group;
  }
  private renderEmptyPreview(): void {
    this.renderPreviewHeading();
    delete this.previewElement.dataset.path; delete this.previewElement.dataset.group;
    const labels = this.layout.files ? [m('chooseFile'), m('chooseFileHint')] as const : this.emptyLabels(); this.diffContainer.replaceChildren(empty(labels[0], labels[1]));
  }
  private resetDiff(): void {
    this.requests.cancel('diff'); this.cancelContent(); this.viewVersion++; this.diffStatus = 'idle'; this.diffKey = ''; this.diffPending = null; this.result = null; this.sideContents = {};
    this.diffView.clear(); this.diffView.clearCache();
  }
  private async selectEntry(entry: LocalChangeEntry, force = false): Promise<void> {
    const context = this.callbacks.context(), repo = context.repo;
    if (this.destroyed || !repo || repo.id !== this.repoId || !this.entries.has(entry.key)) return;
    const query = localDiffQuery(repo, entry, context.settings), key = JSON.stringify([this.generation, entry.key, query]);
    const same = this.selectedKey === entry.key && this.diffKey === key;
    this.selectedKey = entry.key; this.activeKey = entry.key; this.renderRows(); this.renderPreviewHeading();
    if (same && !force && this.diffStatus === 'loading' && this.diffPending) return this.diffPending;
    if (same && !force && this.diffStatus === 'ready') return;
    this.resetDiff(); this.diffKey = key; this.diffStatus = 'loading';
    const version = this.viewVersion, generation = this.generation;
    const pending = this.loadDiff(query, key, entry.key, version, generation); this.diffPending = pending;
    const finish = (): void => { if (this.diffPending === pending) this.diffPending = null; }; void pending.then(finish, finish); return pending;
  }
  private viewCurrent(repoId: string, key: string, entryKey: string, version: number, generation: number): boolean {
    const context = this.callbacks.context();
    return !this.destroyed && this.repoId === repoId && context.repo?.id === repoId && context.repo.head === this.repoHead && context.generation === this.ownerGeneration && context.working === this.working && context.settings.encoding === this.encoding && this.diffKey === key && this.selectedKey === entryKey && this.viewVersion === version && this.generation === generation;
  }
  private async loadDiff(query: DiffQuery, key: string, entryKey: string, version: number, generation: number): Promise<void> {
    const request = this.requests.begin('diff'); query.requestId = request.id;
    const current = (): boolean => this.viewCurrent(query.repoId, key, entryKey, version, generation) && request.current();
    this.diffContainer.replaceChildren(loading(m('loadingDiff'), () => {
      if (!current()) return;
      this.resetDiff(); this.diffStatus = 'cancelled';
      this.diffContainer.replaceChildren(empty(m('cancelledDiff')), button(m('retry'), () => { const entry = this.currentEntry(); if (entry) void this.selectEntry(entry); }, 'refresh'));
    }));
    try {
      const legacy = !this.host.diffPatch, result = await (this.host.diffPatch ? this.host.diffPatch(query) : this.host.diff(query));
      if (!current()) return;
      this.result = result; this.diffStatus = 'ready';
      if (legacy) for (const side of ['old', 'new'] as const) this.sideContents[side] = { content: side === 'old' ? result.oldContent : result.newContent, binary: result.binary, truncated: result.truncated };
      this.diffContainer.replaceChildren(this.diffView.element);
      this.diffView.updateLocale();
      this.diffView.set(result, this.diffSettings(), true, {
        ensureContent: side => this.ensureContent(side, query, key, entryKey, result, version, generation),
        cancelContent: () => this.cancelContent(),
      });
      this.callbacks.changed?.();
    } catch (error) {
      if (!current()) return;
      this.diffStatus = 'error'; this.diffContainer.replaceChildren(el('div', 'inline-error', errorText(error), button(m('retry'), () => { const entry = this.currentEntry(); if (entry) void this.selectEntry(entry); }, 'refresh'))); this.callbacks.error(error);
    } finally { request.finish(); }
  }
  private cancelContent(): void { this.contentVersion++; this.requests.cancel('content'); this.contentPending = null; }
  private ensureContent(side: 'old' | 'new', query: DiffQuery, key: string, entryKey: string, patch: DiffResult, version: number, generation: number): Promise<LoadedContent> {
    if (!this.viewCurrent(query.repoId, key, entryKey, version, generation) || this.result !== patch) return Promise.reject(Object.assign(new Error(), { code: 'CANCELLED' }));
    const loaded = this.sideContents[side]; if (loaded) return Promise.resolve(loaded);
    if (this.contentPending?.side === side) return this.contentPending.promise;
    this.cancelContent(); const contentVersion = this.contentVersion;
    const promise = this.loadContent(side, query, key, entryKey, patch, version, generation, contentVersion); this.contentPending = { side, promise };
    const finish = (): void => { if (this.contentPending?.promise === promise) this.contentPending = null; }; void promise.then(finish, finish); return promise;
  }
  private async loadContent(side: 'old' | 'new', query: DiffQuery, key: string, entryKey: string, patch: DiffResult, version: number, generation: number, contentVersion: number): Promise<LoadedContent> {
    const request = this.requests.begin('content');
    try {
      const contentQuery = { ...query, requestId: request.id }, result = await (this.host.fileContent ? this.host.fileContent(contentQuery, side) : this.host.diff(contentQuery));
      if (!request.current() || !this.viewCurrent(query.repoId, key, entryKey, version, generation) || this.result !== patch || this.contentVersion !== contentVersion) throw Object.assign(new Error(), { code: 'CANCELLED' });
      const content = { content: side === 'old' ? result.oldContent : result.newContent, binary: result.binary, truncated: result.truncated };
      this.sideContents[side] = content; return content;
    } finally { request.finish(); }
  }
}
