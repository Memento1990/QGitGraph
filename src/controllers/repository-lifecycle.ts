import type { Host, Repository } from '../shared/protocol';
import type { Requests } from '../lib/requests';
import type { WorkspaceRepositoryState } from './workspace';

/** Only the native host transfers the watcher. Keep the last readable surface until open succeeds. */
export function createRepositoryLifecycle(host: Host, repo: WorkspaceRepositoryState, requests: Requests,
  report: (issue: unknown) => void, disposed: () => boolean) {
  let deactivation: Promise<boolean> | undefined;
  function current(generation: number, target: Repository): boolean {
    return !disposed() && generation === repo.generation && target.id === repo.current?.id && target.path === repo.current.path;
  }
  function cancelOpen(): void {
    requests.cancel('open'); repo.loading = false; repo.openingPath = null;
  }
  async function open(path: string, scopeRoot?: string): Promise<Repository | null> {
    const request = requests.begin('open');
    repo.loading = true; repo.openingPath = path;
    try {
      if (deactivation && !await deactivation) {
        throw { code: 'DEACTIVATION_FAILED', message: 'The previous repository watcher could not be deactivated. Retry closing it before opening another repository.' };
      }
      if (!request.current()) return null;
      const opened = await host.openRepository(path, request.id, scopeRoot);
      return request.current() ? opened : null;
    } catch (issue) {
      if (request.current()) throw issue;
      return null;
    } finally {
      if (request.finish()) { repo.loading = false; repo.openingPath = null; }
    }
  }
  function deactivate(): Promise<boolean> {
    const previous = deactivation;
    deactivation = (async () => {
      if (previous) await previous;
      const request = requests.begin('deactivate');
      try {
        if (!host.deactivateRepository) throw { code: 'HOST_UNSUPPORTED', message: 'This host cannot deactivate the active repository watcher.' };
        await host.deactivateRepository(request.id); return true;
      } catch (issue) { if (request.current()) report(issue); return false; }
      finally { request.finish(); }
    })();
    return deactivation;
  }
  async function dispose(): Promise<void> {
    if (deactivation) await deactivation;
    await host.deactivateRepository?.();
  }
  return { open, cancelOpen, current, deactivate, dispose };
}
