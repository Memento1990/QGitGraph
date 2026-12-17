import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalChangesController } from '../src/controllers/local-changes';
import { initI18n, resolveText } from '../src/lib/i18n';
import { localChangeKey } from '../src/lib/local-changes';
import { DEFAULT_SETTINGS, type ChangedFile, type Repository, type RepositorySnapshot } from '../src/shared/protocol';
import LocalChangesPanel from '../src/components/LocalChangesPanel.vue';

function repository(id = 'A'): Repository { return { id, name: id, path: `D:/test/${id}`, gitDir: `D:/test/${id}/.git`, commonDir: `D:/test/${id}/.git`, head: '1'.repeat(40), branch: 'main', trusted: true, bare: false }; }
function file(path: string, status: string, staged: boolean, unstaged: boolean, oldPath: string | null = null): ChangedFile {
  return { path, oldPath, status, staged, unstaged, additions: 1, deletions: 1 };
}
function fixture(files = [file('both.txt', 'MM', true, true), file('staged.txt', 'M.', true, false), file('working.txt', '.M', false, true), file(' new name.txt ', '?', false, true)]) {
  const context = { repo: repository(), generation: 1, error: null as unknown,
    settings: structuredClone(DEFAULT_SETTINGS), snapshot: null as RepositorySnapshot | null };
  context.snapshot = { repository: { ...context.repo }, fingerprint: 'snapshot-1', refs: [], remotes: [], stashes: [],
    working: { files, branch: 'main', operation: null, conflicts: 0, ahead: 0, behind: 0 } };
  const local = createLocalChangesController({ getRepository: () => context.repo, getGeneration: () => context.generation,
    getSnapshot: () => context.snapshot, getSettings: () => context.settings, getError: () => context.error });
  function activate(id: string): void {
    context.repo = repository(id); context.generation++; context.snapshot = { ...structuredClone(context.snapshot!), repository: { ...context.repo } }; local.update();
  }
  return { local, context, activate };
}
afterEach(() => { initI18n('en'); vi.restoreAllMocks(); });

describe('local Vue state, whole-file groups and controlled preview', () => {
  it('exposes only file selection and group controls, without a write or sync API', () => {
    const { local } = fixture();
    for (const key of ['stage', 'unstage', 'stageAll', 'discard', 'deleteUntracked', 'commit', 'sync', 'setDraft', 'request', 'confirm']) expect(local).not.toHaveProperty(key);
  });

  it('keeps untrusted file lists read-only, rather than hiding them as an unknown snapshot', async () => {
    const { local, context } = fixture(); context.repo.trusted = false;
    const html = await renderToString(createSSRApp({ render: () => h(LocalChangesPanel, { controller: local }) }));
    expect(local.stale).toBe(false); expect(html).toContain('both.txt');
    expect(html).toContain('read-only'); expect(html).not.toContain('data-action=');
    expect(local.select('unstaged', 'both.txt')?.target).toBe('WORKTREE');
  });

  it('masks both visual and aria stale counts when status is blocked', async () => {
    const { local, context } = fixture(); context.error = { code: 'UNTRUSTED_FILTER', message: 'Cannot read working state' };
    const html = await renderToString(createSSRApp({ render: () => h(LocalChangesPanel, { controller: local }) }));
    expect(html).toContain('aria-label="Working tree status is not loaded"'); expect(html).not.toContain('4 changed files');
    expect(html).not.toContain('ch-file-row'); expect(html).toContain('not known to be clean');
    expect(local.select('staged', 'both.txt')).toBeNull();
  });

  it('uses distinct path counts rather than transport row count', async () => {
    const changed = file('duplicate.txt', 'MM', true, true), { local } = fixture([changed, { ...changed }]);
    const html = await renderToString(createSSRApp({ render: () => h(LocalChangesPanel, { controller: local }) }));
    expect(html).toContain('aria-label="1 changed files"');
  });

  it('keeps one mixed path in two distinct group+path entries', () => {
    const { local } = fixture();
    expect(local.state.groups.map(group => group.entries.length)).toEqual([2, 2, 1]);
    expect(local.state.groups[0].entries[0].key).toBe(localChangeKey('staged', 'both.txt'));
    expect(local.state.groups[1].entries[0].key).toBe(localChangeKey('unstaged', 'both.txt'));
    expect(local.state.groups[0].entries[0].file).toBe(local.state.groups[1].entries[0].file);
    expect(local.select('staged', 'both.txt')).toMatchObject({ base: '1'.repeat(40), target: 'INDEX', staged: true });
    expect(local.state.selected).toMatchObject({ group: 'staged', path: 'both.txt' });
    expect(local.select('unstaged', 'both.txt')).toMatchObject({ base: 'INDEX', target: 'WORKTREE', staged: false });
    expect(local.state.selected).toMatchObject({ group: 'unstaged', path: 'both.txt' });
    expect(local.select('untracked', ' new name.txt ')).toMatchObject({ base: 'ROOT', target: 'WORKTREE', staged: false });
  });

  it('preserves rename comparison direction and does not confuse index oldPath with unstaged content', () => {
    const { local } = fixture([file('new.txt', 'RM', true, true, 'old.txt')]);
    expect(local.select('staged', 'new.txt')!.query).toMatchObject({ oldPath: 'old.txt', target: 'INDEX' });
    expect(local.select('unstaged', 'new.txt')!.query).not.toHaveProperty('oldPath');
    expect(local.select('unstaged', 'new.txt')!.file.oldPath).toBeNull();
    expect(local.select('staged', 'new.txt')!.file.oldPath).toBe('old.txt');
  });

  it('resets collapsed groups and selections on activation and rejects a stale snapshot', () => {
    const { local, context, activate } = fixture(); local.select('staged', 'both.txt'); local.toggleGroup('staged');
    activate('B'); expect(local.state.selected).toBeNull(); expect(local.state.collapsed.size).toBe(0);
    activate('A'); context.generation++;
    expect(local.select('staged', 'both.txt')).toBeNull(); local.update();
    context.snapshot!.working.files = []; expect(local.stale).toBe(true);
    expect(local.select('staged', 'both.txt')).toBeNull(); local.update(); expect(local.stale).toBe(false);
  });

  it('localizes every group/path preview label for mixed entries without label collision', () => {
    const { local } = fixture();
    const staged = local.ariaLabel('staged', 'both.txt'), unstaged = local.ariaLabel('unstaged', 'both.txt');
    expect(resolveText(staged, 'en')).not.toBe(resolveText(unstaged, 'en'));
    expect(resolveText(staged, 'en')).toContain('Staged changes'); expect(resolveText(unstaged, 'zh-CN')).toContain('更改');
  });

  it('invalidates vanished selections when a new real snapshot is applied', () => {
    const { local, context } = fixture(); local.select('unstaged', 'both.txt');
    context.snapshot = { ...structuredClone(context.snapshot!), fingerprint: 'new', working: { ...context.snapshot!.working, files: [] } }; local.update();
    expect(local.state.selected).toBeNull(); expect(local.state.groups.flatMap(group => group.entries)).toHaveLength(0);
  });

  it('renders the three read-only groups with literal paths, localized previews and no write controls', async () => {
    const { local } = fixture(); initI18n('zh-CN');
    const html = await renderToString(createSSRApp({ render: () => h(LocalChangesPanel, { controller: local }) }));
    expect(html).toContain('data-testid="local-changes-panel"'); expect(html).toContain('只读');
    for (const group of ['staged', 'unstaged', 'untracked']) expect(html).toContain(`data-group="${group}"`);
    expect(html).toContain('data-path=" new name.txt "'); expect(html).toContain('ch-file-main');
    expect(html).toContain('已暂存的更改'); expect(html).toContain('未暂存的更改');
    expect(html).not.toMatch(/<form|<textarea|data-action=|ch-file-action|ch-group-action/);
  });
});
