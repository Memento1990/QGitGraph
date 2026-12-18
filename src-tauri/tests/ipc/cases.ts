import assert from 'node:assert/strict';
import { DesktopHost } from '../../../src/host';
import { defaultState, type DiffQuery, type HistoryQuery, type RepositorySnapshot } from '../../../src/shared/protocol';
import { deriveStatus } from '../../../src/lib/status';

// These are real calls, including default arguments, omission of undefined and
// exceptions. The driver intercepts only @tauri-apps/api/core.invoke.
const host = new DesktopHost();
const root = 'contract', repo = 'contract/demo', id = 'ipc-01';
const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
const request = { repoId: repo, requestId: id };
const diff: DiffQuery = { ...request, base: 'HEAD', target: 'WORKTREE', oldPath: '旧 文件', path: '新 文件', context: 5, encoding: 'utf-8' };
const history: HistoryQuery = { ...request, offset: 0, limit: 2, search: '中文', searchMode: 'message', order: 'date',
  scope: { kind: 'refs', refs: ['refs/heads/功能'] }, markHeadAncestry: true, firstParent: false };
const status = (snapshot: Pick<RepositorySnapshot, 'repository'> & { working: RepositorySnapshot['working'] | null }, stale = false) =>
  deriveStatus({ ...snapshot, workingStale: stale, history: { loaded: 0, visible: 0, hasMore: false, loading: false, ready: false } });

function success<T>(name: string, invoke: () => Promise<T>, check?: (value: T) => void, variant = 'normal') {
  return { name, invoke, check, case: variant };
}
function failure(name: string, invoke: () => Promise<unknown>, variant: string, error: string) {
  return { name, invoke, case: variant, error };
}

export const cases = [
  success('diagnostics', () => host.diagnostics(), v => { assert.equal(v.hostMode, 'desktop'); assert.equal(v.gitPath, null); }),
  success('get_performance_data', () => host.getPerformanceData(), v => assert.equal(v.spans[0].durationMs, 0.5)),
  success('load_state', () => host.loadState(), v => assert.deepEqual(v, defaultState())),
  success('save_state', () => host.saveState(defaultState())),
  success('pick_repository', () => host.pickRepository(), v => assert.equal(v, null)),
  success('pick_repository', () => host.pickRepository('directory'), v => assert.equal(v, root), 'directory'),
  success('open_repository', () => host.openRepository(repo, id, root), v => {
    assert.equal(v.id, repo); assert.equal(status({ repository: v, working: null }).working.kind, 'unknown');
  }),
  success('probe_repository', () => host.probeRepository({ path: repo, marker: 'git-file', components: ['demo'] }, root, id), v => {
    assert.equal(v.changes, null); assert.equal(v.ahead, null); assert.equal(v.trusted, false);
  }),
  success('deactivate_repository', () => host.deactivateRepository()),
  success('trust_repository', () => host.trustRepository(repo, false)),
  success('get_trust_state', () => host.trustState(), v => assert.equal(v.repositories[0].epoch, 7)),
  success('set_directory_trust', () => host.setDirectoryTrust(root, false)),
  success('set_repository_trust', () => host.setRepositoryTrust(repo, 'deny'), v => assert.equal(v.repositories[0].source, 'repository-deny')),
  // @ts-expect-error Both TS and native serde must reject an unknown decision.
  failure('set_repository_trust', () => host.setRepositoryTrust(repo, 'force'), 'enum', 'INVALID_ARGS'),
  success('discover_repositories', () => host.discoverRepositories(root, 2, id), v => assert.equal(v.repositories[0].marker, 'git-file')),
  success('get_refs', () => host.refs(repo, id), v => assert.deepEqual(v.map(ref => ref.kind), ['branch', 'tag'])),
  success('get_working_state', () => host.workingState(repo, id)),
  success('get_commit_detail', () => host.commitDetail(repo, a, id, b), v => assert.equal(v.base, b)),
  success('compare_commits', () => host.compare({ ...request, base: null, target: a }), v => {
    assert.deepEqual([v[0].oldPath, v[0].path, v[1].additions], [diff.oldPath, diff.path, null]);
  }),
  success('get_stashes', () => host.stashes(repo, id)),
  success('get_remotes', () => host.remotes(repo, id)),
  success('get_repo_config', () => host.repoConfig(repo, id)),
  success('cancel_request', () => host.cancel(id)),
  success('open_terminal', () => host.openTerminal(repo)),
  success('open_editor', () => host.openEditor(repo, diff.path)),
  success('external_diff', () => host.externalDiff(diff)),
  success('open_url', () => host.openUrl('https://example.invalid/')),
  success('copy_text', () => host.copy('中文\n\t')),
  success('export_config', () => host.exportConfig(null), v => assert.equal(v, false)),
  success('import_config', () => host.importConfig(), v => assert.equal(v?.settings.theme, 'light')),
  success('import_config', () => host.importConfig(), v => assert.equal(v, null), 'empty'),
  success('get_tag_detail', () => host.tagDetail(repo, 'refs/tags/v1', id), v => assert.equal(v.ref, 'refs/tags/v1')),
  success('get_stash_detail', () => host.stashDetail(repo, 'stash@{0}', id)),
  success('get_containment', () => host.containment(repo, a, id)),
  success('get_submodules', () => host.submodules(repo, id)),
  success('verify_signature', () => host.verify({ ...request, kind: 'commit', target: a })),
  success('archive_ref', () => host.archive({ ...request, target: a, format: 'zip', prefix: 'demo/' })),
  success('open_snapshot', () => host.openSnapshot(diff, 'new')),

  // CT-01: absence of status, unknown tracking and bare repositories are not clean evidence.
  success('get_snapshot', () => host.snapshot(repo, id), v => {
    assert.equal(status(v).working.kind, 'changed'); assert.equal(status(v).tracking.ahead, 2);
    assert.equal(status(v, true).working.stale, true); assert.match(v.fingerprint, /^v1-[0-9a-f]{16}$/);
  }),
  success('get_snapshot', () => host.snapshot(repo, id), v => assert.equal(status(v).working.kind, 'clean'), 'empty'),
  success('get_snapshot', () => host.snapshot(repo, id), v => {
    assert.equal(status(v).tracking.ahead, null); assert.equal(v.working.trackingKnown, false);
  }, 'unknown'),
  success('get_snapshot', () => host.snapshot(repo, id), v => assert.equal(status(v).working.kind, 'conflict'), 'conflict'),
  success('get_snapshot', () => host.snapshot(repo, id), v => assert.equal(status(v).working.kind, 'bare'), 'bare'),
  failure('get_snapshot', () => host.snapshot(repo, id), 'stale', 'STALE_INDEX'),
  failure('get_snapshot', () => host.snapshot(repo, id), 'unavailable', 'GIT'),

  // CT-02: page boundary, parent order, peeled tags, special characters and empty success.
  success('get_history', () => host.history(history), v => {
    assert.deepEqual(v.commits.map(row => row.oid), [a, b]); assert.equal(v.hasMore, true);
    assert.deepEqual(v.commits[0].parents, [b, c]); assert.deepEqual(v.commits[0].graphParents, [c]);
    assert.deepEqual(v.commits[0].refs.map(ref => ref.fullName), ['refs/heads/功能', 'refs/tags/v1']);
    assert.equal(v.commits[0].subject, "合并\t'中文' \u{1F680}");
  }),
  success('get_history', () => host.history({ ...history, offset: 2 }), v => {
    assert.deepEqual(v.commits.map(row => row.oid), [c]); assert.equal(v.hasMore, false);
  }, 'last'),
  success('get_history', () => host.history({ ...history, offset: 3 }), v => assert.deepEqual(v, { commits: [], hasMore: false }), 'empty'),
  failure('get_history', () => host.history({ ...history, limit: 0 }), 'range', 'ARGUMENT'),
  failure('get_history', () => host.history(history), 'cancelled', 'CANCELLED'),

  // CT-03: oldPath belongs to the base, staged targets INDEX, lazy reads return one side only.
  success('get_diff', () => host.diff(diff), v => assert.deepEqual([v.oldContent, v.newContent], [diff.oldPath, diff.path])),
  success('get_diff', () => host.diff(diff), v => assert.deepEqual([v.oldContent, v.newContent], [diff.oldPath, null]), 'deleted'),
  success('get_diff', () => host.diff(diff), v => assert.deepEqual([v.binary, v.oldContent, v.newContent], [true, null, null]), 'binary'),
  success('get_diff_patch', () => host.diffPatch({ ...diff, staged: true }), v => {
    assert.deepEqual([v.patch, v.oldContent, v.newContent], ['HEAD..INDEX', null, null]);
  }, 'staged'),
  success('get_diff_patch', () => host.diffPatch(diff), v => assert.equal(v.truncated, true), 'truncated'),
  success('get_file_content', () => host.fileContent({ ...diff, base: 'INDEX' }, 'old'), v => {
    assert.deepEqual([v.patch, v.oldContent, v.newContent], ['', `INDEX:${diff.oldPath}`, null]);
  }, 'old'),
  success('get_file_content', () => host.fileContent({ ...diff, base: 'INDEX' }, 'new'), v => {
    assert.deepEqual([v.patch, v.oldContent, v.newContent], ['', null, `WORKTREE:${diff.path}`]);
  }, 'new'),
  failure('get_diff', () => host.diff({ ...diff, context: 10001 }), 'context', 'ARGUMENT'),
  // @ts-expect-error Missing required field must also fail Rust deserialization.
  failure('get_diff', () => host.diff({ ...diff, path: undefined }), 'missing', 'INVALID_ARGS'),

  // CT-04/05: production preflight only; failures must reject, never resolve to an empty success.
  success('git_action', () => host.action({ ...request, kind: 'branch-create', name: 'feature/中文', checkoutAfter: false }),
    v => assert.equal(v.output, 'feature/中文')),
  success('git_action', () => host.action({ ...request, kind: 'fetch', prune: false }), v => assert.equal(v.output, ''), 'empty'),
  failure('git_action', () => host.action({ ...request, kind: 'branch-create' }), 'missing', 'INVALID_ACTION'),
  failure('git_action', () => host.action({ ...request, kind: 'reset', mode: 'invalid', target: a }), 'enum', 'INVALID_ACTION'),
  failure('git_action', () => host.action({ ...request, kind: 'fetch', pruneTags: true, prune: false }), 'conflict', 'INVALID_ACTION'),
  failure('git_action', () => host.action({ ...request, kind: 'branch-create', name: 'feature' }), 'untrusted', 'UNTRUSTED'),
  failure('git_action', () => host.action({ ...request, kind: 'reset', mode: 'hard', target: a }), 'confirmation', 'CONFIRMATION_REQUIRED'),
];
