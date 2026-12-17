import { shallowReactive } from 'vue';
import type { ChangedFile, DiffQuery, Repository, RepositorySnapshot } from '../shared/protocol';
import { m } from '../i18n/local-changes';
import { defineMessages, type Localizable } from '../lib/i18n';
import {
  groupLocalChanges, localChangeKey, localDiffQuery, type LocalChangeEntry, type LocalChangeGroup, type LocalChangesGroup,
} from '../lib/local-changes';
import {
  actionSnapshotMatches, captureActionSnapshot, type ActionBinding, type ActionControllerDeps, type ActionSnapshotCapture,
} from './actions';

export type LocalChangesControllerDeps = Pick<ActionControllerDeps, 'getRepository' | 'getGeneration' | 'getSnapshot' | 'getSettings' | 'getError'>;
export interface LocalSelection { key: string; group: LocalChangeGroup; path: string }
export interface LocalDiffSelection {
  file: ChangedFile; group: LocalChangeGroup; base: string | null; target: string; staged: boolean; query: DiffQuery;
}
export interface LocalChangesControllerState {
  binding: ActionBinding | null; snapshot: RepositorySnapshot | null;
  groups: LocalChangesGroup[]; selected: LocalSelection | null; collapsed: ReadonlySet<LocalChangeGroup>;
}
export const localControllerMessages = defineMessages('vue.local-changes', {
  localOnly: 'Read-only', root: 'Repository root', trust: 'This repository is read-only until explicitly trusted.',
  blocked: 'The working-tree status is unavailable. It is not known to be clean.',
}, {
  localOnly: '只读', root: '仓库根目录', trust: '此仓库尚未明确信任，仅可读取。',
  blocked: '工作区状态不可用，不能认定仓库干净。',
});
export function createLocalChangesController(deps: LocalChangesControllerDeps) {
  const state = shallowReactive<LocalChangesControllerState>({
    binding: null, snapshot: null, groups: groupLocalChanges(null), selected: null, collapsed: new Set(),
  });
  let displayed: ActionSnapshotCapture | null = null;
  /** Call from the root's snapshot/activation watcher; does not fetch, mount, or mutate owner DTOs. */
  function update(): void {
    const next = captureActionSnapshot(deps), repo = deps.getRepository();
    const ownerChanged = state.binding?.repoId !== next?.binding.repoId || state.binding?.path !== next?.binding.path
      || state.binding?.generation !== next?.binding.generation;
    const snapshotChanged = displayed?.snapshot !== next?.snapshot || displayed?.signature !== next?.signature;
    if (ownerChanged) { state.selected = null; state.collapsed = new Set(); }
    displayed = next; state.binding = next?.binding ?? null; state.snapshot = next?.snapshot ?? null;
    if (ownerChanged || snapshotChanged) {
      state.groups = groupLocalChanges(repo && !repo.bare ? next?.snapshot.working ?? null : null);
      if (state.selected && !entry(state.selected.group, state.selected.path)) state.selected = null;
    }
  }
  function entry(group: LocalChangeGroup, path: string): LocalChangeEntry | undefined {
    return state.groups.find(value => value.id === group)?.entries.find(value => value.file.path === path);
  }
  function stale(): boolean { return Boolean(displayed && !actionSnapshotMatches(deps, displayed)); }
  function preview(group: LocalChangeGroup, path: string): LocalDiffSelection | null {
    if (!displayed || deps.getError?.() || stale()) return null;
    const selected = entry(group, path), repo = deps.getRepository();
    if (!selected || !repo || repo.bare) return null;
    const query = localDiffQuery(repo, selected, deps.getSettings());
    // Downstream diff readers also consult file.oldPath. Only pass a rename on the side that owns it.
    const file = { ...selected.file, oldPath: query.oldPath ?? null };
    return { file, group, base: query.base, target: query.target, staged: Boolean(query.staged), query };
  }
  function select(group: LocalChangeGroup, path: string): LocalDiffSelection | null {
    const value = preview(group, path);
    if (value) state.selected = { key: localChangeKey(group, path), group, path };
    return value;
  }
  function toggleGroup(group: LocalChangeGroup): void {
    const collapsed = new Set(state.collapsed);
    if (collapsed.has(group)) collapsed.delete(group); else collapsed.add(group);
    state.collapsed = collapsed;
  }
  function ariaLabel(group: LocalChangeGroup, path: string): Localizable {
    return m('filePreview', { path, group: m(group) });
  }
  update();
  return {
    state: state as Readonly<LocalChangesControllerState>, update, preview, select, toggleGroup, ariaLabel,
    get repository(): Repository | null { return deps.getRepository(); },
    get blocked(): boolean { return !state.snapshot || Boolean(deps.getError?.()); },
    get stale(): boolean { return stale(); },
  };
}
export type LocalChangesController = ReturnType<typeof createLocalChangesController>;
