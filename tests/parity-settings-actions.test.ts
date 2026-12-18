import { describe, expect, it, vi } from 'vitest';
import type { Host, RepositorySnapshot, AppSettings } from '../src/shared/protocol';
import { DEFAULT_SETTINGS } from '../src/shared/protocol';
import { ACTION_GROUPS, ACTION_LABELS, createActionsController, actionPreflight, signingValue, splitRemoteBranch } from '../src/controllers/actions';
import { resolveText } from '../src/lib/i18n';

function context() {
  const settings: AppSettings = structuredClone(DEFAULT_SETTINGS);
  const snapshot: RepositorySnapshot = {
  repository: { id: 'repo', name: 'repo', path: 'D:/repo', gitDir: 'D:/repo/.git', commonDir: 'D:/repo/.git', head: '1'.repeat(40), branch: 'main', bare: false, trusted: true },
  fingerprint: 'fixture',
  refs: [{ name: 'main', fullName: 'refs/heads/main', oid: '1'.repeat(40), kind: 'branch', upstream: 'origin/main', current: true, subject: '' }],
  remotes: [{ name: 'origin', fetchUrl: 'https://example.com/a/b', pushUrl: 'https://example.com/a/b' }], stashes: [],
  working: { files: [], branch: 'main', ahead: 0, behind: 0, conflicts: 0, operation: null },
  };
  const execute = vi.fn(), error = vi.fn();
  const deps = { host: { action: execute } as unknown as Host, getGeneration: () => 1, getSettings: () => settings,
    getSnapshot: () => snapshot, getRepository: () => snapshot.repository, onRefresh: vi.fn(), onError: error };
  return { ...snapshot, settings, execute, error, deps, actions: createActionsController(deps) };
}

describe('settings action dialog public contracts', () => {
  it('distinguishes follow-Git from explicit sign and no-sign instead of coercing to boolean', () => {
    expect(signingValue('git')).toBeUndefined(); expect(signingValue('sign')).toBe(true); expect(signingValue('no-sign')).toBe(false);
  });
  it('exposes every new remote action with labels and settings groups', () => {
    for (const kind of ['remote-branch-delete', 'fetch-into', 'checkout-remote'] as const) { expect(ACTION_LABELS[kind]).toBeTruthy(); expect(ACTION_GROUPS.some(group => group.kinds.includes(kind))).toBe(true); }
    for (const kind of ['branch-create', 'branch-delete', 'tag-create', 'tag-delete'] as const) expect(context().actions.bind(kind).kind).toBe(kind);
  });
  it('splits remote branches using the longest configured remote prefix rather than the first slash', () => {
    const remotes = [ { name: 'company', fetchUrl: '', pushUrl: '' }, { name: 'company/team', fetchUrl: '', pushUrl: '' } ];
    expect(splitRemoteBranch('refs/remotes/company/team/feature/a', { remotes })).toEqual({ remote: 'company/team', branch: 'feature/a' });
    expect(splitRemoteBranch('company/feature/a', { remotes })).toEqual({ remote: 'company', branch: 'feature/a' });
    expect(splitRemoteBranch('unknown/main', { remotes })).toBeNull();
  });
  it('surfaces clear read-only and operation preflight failures without attempting mutations', async () => {
    const value = context(); value.repository.bare = true; const { actions, execute, error } = value;
    await actions.show('merge'); expect(error).toHaveBeenCalledOnce(); expect(String(error.mock.calls[0][0])).toContain('bare repository'); expect(execute).not.toHaveBeenCalled();
    value.repository.bare = false; value.working!.operation = 'rebase'; expect(resolveText(actionPreflight('merge', value.deps)!)).toContain('already in progress');
    value.working!.conflicts = 1; expect(resolveText(actionPreflight('continue', value.deps)!)).toContain('Resolve every conflict');
    value.working!.operation = null; expect(resolveText(actionPreflight('abort', value.deps)!)).toContain('No merge');
  });
  it('keeps menu visibility as presentation only and emits stable action ids', () => {
    const { actions, settings } = context();
    expect(actions.available.find(item => item.kind === 'branch-create')?.kind).toBe('branch-create');
    settings.hiddenActions = ['branch-create']; expect(actions.available.some(item => item.kind === 'branch-create')).toBe(false);
    expect(actions.available.some(item => item.kind === 'merge')).toBe(true);
  });
});
